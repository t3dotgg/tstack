import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJournalFile, replayJournal } from "./journal.ts";
import { ShellGateRecorder, type PipelineOptions } from "./pipeline.ts";
import {
  classifyGateRefusal, evaluateStatusCheckRollup, fetchOriginBaseBranch, GateMergeRunner, GhPrClient, GitHubApiError,
  MergeBaseFetchRequiredError, MergeBaseUpdateRequiredError, MergeChecksNotReadyError, MergeOwnerActionError,
  MergePrecheckRefusedError, parseGateCheckJson, resolveEffectiveDiffBase,
  type GateCheckItem, type MergePrResult, type PrChecksSnapshot, type PrClient, type RepoChecksPolicy,
} from "./pr.ts";
import { runPreflight } from "./preflight.ts";
import { runReviewLoop } from "./stages.ts";
import { McpClient } from "./t3.ts";
import {
  approveReviewOut, cleanIntegrityScanner, commitFile, FakePrClient, InMemoryIssueFiler, noContractKeyOut,
  REAL_GATE_PATH, runGit, withPipelineScenario, writeFakeGh, type PipelineScenario, type PipelineScenarioOptions,
} from "./test_helpers/pipeline_scenario.ts";

const MERGE_SHA_F = "f".repeat(40);
const NO_CI_POLICY: RepoChecksPolicy = { requiredChecks: [], requiredPolicyResolved: true, actionsEnabled: false, activeWorkflowCount: 0 };
type GhExecRes = { exitCode: number; stdout: string; stderr: string };

const httpOk = (body: unknown, headers = ""): GhExecRes => ({
  exitCode: 0,
  stdout: `HTTP/2.0 200 OK\r\n${headers ? `${headers}\r\n` : ""}\r\n${typeof body === "string" ? body : JSON.stringify(body)}`,
  stderr: "",
});
const httpErr = (code: number, status: string, body: unknown, stderr = ""): GhExecRes => ({
  exitCode: 1,
  stdout: `HTTP/2.0 ${code} ${status}\r\n\r\n${typeof body === "string" ? body : JSON.stringify(body)}`,
  stderr,
});
const BRANCH_NOT_PROTECTED = httpErr(404, "Not Found", { message: "Branch not protected" }, "gh: Branch not protected (HTTP 404)");
const FORBIDDEN_INTEGRATION = httpErr(403, "Forbidden", { message: "Resource not accessible by integration" });

interface PolicyStubSpec {
  readonly rules?: GhExecRes;
  readonly rulesPage2?: GhExecRes;
  readonly protection?: GhExecRes;
  readonly branchMeta?: { readonly path: string; readonly res: GhExecRes };
  readonly actions?: GhExecRes;
  readonly checkRuns?: GhExecRes;
  readonly prView?: unknown;
  readonly graphql?: GhExecRes;
  readonly fallback?: GhExecRes;
}

const makePolicyClient = (spec: PolicyStubSpec): GhPrClient =>
  new GhPrClient({
    runGh: (args) => {
      if (args[0] === "pr" && args[1] === "view" && spec.prView !== undefined) {
        return { exitCode: 0, stdout: JSON.stringify(spec.prView), stderr: "" };
      }
      const ep = args[2] ?? "";
      if (args[0] === "api" && ep === "graphql" && spec.graphql) return spec.graphql;
      if (ep.includes("page=2") && spec.rulesPage2) return spec.rulesPage2;
      if (ep.includes("/rules/branches/")) return spec.rules ?? httpOk([]);
      if (ep.includes("/protection/required_status_checks")) return spec.protection ?? BRANCH_NOT_PROTECTED;
      if (spec.branchMeta && ep === spec.branchMeta.path) return spec.branchMeta.res;
      if (ep.includes("/check-runs") && spec.checkRuns) return spec.checkRuns;
      if (ep.includes("/actions/permissions") && spec.actions) return spec.actions;
      return spec.fallback ?? httpOk({ enabled: false });
    },
  });

const gqlStatusContext = (oid: string, context: string, state: string, isRequired: boolean) =>
  httpOk({
    data: { repository: { pullRequest: { commits: { nodes: [{
      commit: { oid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: "StatusContext", context, state, isRequired }] } } },
    }] } } } },
  });

const greenCi = (headSha: string): PrChecksSnapshot =>
  evaluateStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], headSha, headSha, { mergeStateStatus: "CLEAN" });
const pendingCheck = (headSha: string, name: string): PrChecksSnapshot =>
  evaluateStatusCheckRollup([{ name, status: "IN_PROGRESS", conclusion: null }], headSha, headSha, { mergeStateStatus: "BLOCKED" });

function makeFixedPrClient(headSha: string, prNumber = 7, defaultGreen = false): PrClient {
  const openPr = (repo: string, num: number) => ({ number: num, url: `https://github.com/${repo}/pull/${num}`, state: "OPEN" as const, headSha });
  return {
    ...new FakePrClient(),
    findExistingPr: async () => null,
    createPr: async (input) => openPr(input.repo, prNumber),
    updatePr: async (input) => openPr(input.repo, input.number),
    getPr: async (query) => openPr(query.repo, query.number),
    getChecksPolicy: async () => NO_CI_POLICY,
    getCheckRuns: async (q) => (defaultGreen ? greenCi(q.headSha) : evaluateStatusCheckRollup([], q.headSha, q.headSha, { requiredChecks: q.requiredChecks })),
  };
}

interface VirtualClock { now: number; readonly sleeps: number[]; }
interface CiCaseOpts {
  readonly name: string;
  readonly repoSlug?: string;
  readonly startClock: number;
  readonly prClient?: (clock: VirtualClock, base: PrClient) => Partial<PrClient>;
  readonly onSleep?: (ms: number, clock: VirtualClock) => void;
  readonly mergePr?: (clock: VirtualClock) => Promise<MergePrResult>;
  readonly forbidMerge?: string;
  readonly onCheckpoint?: PipelineOptions["onCheckpoint"];
  readonly ciPollIntervalMs?: number;
  readonly ciTimeoutMs?: number;
}

const makeApproveHandler = (getBase: () => string, getHead: () => string) => (args: Record<string, unknown>) => {
  const title = String(args.title ?? "");
  if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut();
  if (title.includes("reviewer")) return approveReviewOut(getBase(), getHead());
  throw new Error(`Unexpected checker title: ${title}`);
};

async function withApproveScenario(
  tmpDir: string,
  name: string,
  opts: Omit<PipelineScenarioOptions, "fakeT3"> & { readonly getBase?: (s: PipelineScenario) => string; readonly getHead?: (s: PipelineScenario) => string },
  fn: (s: PipelineScenario) => Promise<void>,
) {
  let ref!: PipelineScenario;
  await withPipelineScenario(tmpDir, name, {
    ...opts,
    fakeT3: { outputHandler: makeApproveHandler(() => (opts.getBase ? opts.getBase(ref) : ref.baseSha), () => (opts.getHead ? opts.getHead(ref) : ref.headSha)) },
  }, async (s) => {
    ref = s;
    await fn(s);
  });
}

async function withCiWaitFixture(
  tmpDir: string,
  name: string,
  opts: { readonly branch: string; readonly prNumber?: number; readonly defaultGreen?: boolean },
  fn: (runCase: (c: CiCaseOpts) => Promise<{ finalState: Awaited<ReturnType<PipelineScenario["run"]>>; init: ReturnType<PipelineScenario["initRun"]>; clock: VirtualClock }>) => Promise<void>,
) {
  await withApproveScenario(tmpDir, name, { branch: opts.branch, initialCommit: { file: "doc.md", content: `${name}\n`, message: name } }, async (s) => {
    await fn(async (c) => {
      const stateDir = join(s.caseDir, `state-${c.name}`);
      const init = s.initRun({ requestBytes: Buffer.from(`CI case: ${c.name}.\n`, "utf8"), repoSlug: c.repoSlug ?? `BrettHamlin/${c.name}`, stateDir, mode: "full" });
      const clock: VirtualClock = { now: c.startClock, sleeps: [] };
      const baseClient = makeFixedPrClient(s.headSha, opts.prNumber ?? 7, opts.defaultGreen ?? false);
      const finalState = await s.run({
        stateDir,
        issueFiler: new InMemoryIssueFiler(),
        prClient: { ...baseClient, ...(c.prClient?.(clock, baseClient) ?? {}) },
        mergeRunner: {
          async mergePr() {
            if (c.mergePr) return c.mergePr(clock);
            if (c.forbidMerge) throw new Error(c.forbidMerge);
            return { merged: true, mergeCommitSha: MERGE_SHA_F, method: "merge", alreadyMerged: false };
          },
        },
        buildRunner: () => ({ headSha: s.headSha, branch: opts.branch, baseBranch: "main" }),
        nowMsFn: () => clock.now,
        sleepMsFn: async (ms) => { clock.sleeps.push(ms); c.onSleep?.(ms, clock); clock.now += ms; },
        onCheckpoint: c.onCheckpoint,
        ciPollIntervalMs: c.ciPollIntervalMs ?? 1_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: c.ciTimeoutMs ?? 600_000,
      }, init.runId);
      return { finalState, init, clock };
    });
  });
}

function clonePeer(bareRemoteDir: string, caseDir: string): string {
  const peerDir = join(caseDir, "peer");
  runGit(["clone", bareRemoteDir, peerDir], caseDir);
  runGit(["config", "user.name", "peer"], peerDir);
  runGit(["config", "user.email", "peer@example.invalid"], peerDir);
  return peerDir;
}

function pushPeerCommit(peerDir: string, filename: string, content: string, message: string): string {
  const sha = commitFile(peerDir, filename, content, message);
  runGit(["push", "origin", "main"], peerDir);
  return sha;
}

const gitCatFileExit = (repoDir: string, sha: string): number =>
  Bun.spawnSync(["git", "-C", repoDir, "cat-file", "-e", `${sha}^{commit}`]).exitCode;

const gitCommitParents = (repoDir: string, sha: string): string[] =>
  runGit(["rev-list", "--parents", "-n", "1", sha], repoDir).trim().split(/\s+/u);

describe("CI wait, policy resolution, GitHub API retry, pre-merge revalidation, and base-drift recovery", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-ci-merge-"));
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("CI check policy resolution, app identity, and rollup evaluation", () => {
    test("enforces required-check app identity, SKIPPED semantics, and completed-failure precedence", () => {
      const head = "a".repeat(40);
      const gatePass = [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }];

      // Spoofed check from wrong app does NOT satisfy integrationId-bound required check; exact app passes.
      const spoofed = evaluateStatusCheckRollup(gatePass, head, head, {
        requiredChecks: [{ context: "gate", integrationId: 15368 }],
        checkRunsWithApp: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS", appId: 99999 }],
      });
      expect(spoofed.state).toBe("pending");
      expect(spoofed.missingRequiredChecks).toEqual(["gate (app 15368)"]);

      const authentic = evaluateStatusCheckRollup(gatePass, head, head, {
        requiredChecks: [{ context: "gate", integrationId: 15368 }],
        checkRunsWithApp: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS", appId: 15368 }],
      });
      expect(authentic.state).toBe("green");

      // GitHub treats SKIPPED as passing for required checks; absent required checks remain pending.
      const requiredSkipped = evaluateStatusCheckRollup([{ name: "gate", status: "COMPLETED", conclusion: "SKIPPED" }], head, head, {
        requiredChecks: [{ context: "gate", integrationId: null }],
      });
      expect(requiredSkipped.state).toBe("green");

      const requiredMissing = evaluateStatusCheckRollup([], head, head, {
        requiredChecks: [{ context: "gate", integrationId: null }],
      });
      expect(requiredMissing.state).toBe("pending");
      expect(requiredMissing.missingRequiredChecks).toEqual(["gate"]);

      // Completed failure MUST NOT be masked as pending by a missing required check when no check is pending.
      const failedWithMissingRequired = evaluateStatusCheckRollup([{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }], head, head, {
        requiredChecks: [{ context: "gate", integrationId: null }],
      });
      expect(failedWithMissingRequired.state).toBe("failed");
      expect(failedWithMissingRequired.failingChecks).toEqual(["lint (FAILURE)"]);
      expect(failedWithMissingRequired.missingRequiredChecks).toEqual(["gate"]);

      // Even with empty statusCheckRollup, a completed failure in checkRunsWithApp MUST NOT be masked as pending.
      const emptyRollupFailedApp = evaluateStatusCheckRollup([], head, head, {
        requiredChecks: [
          { context: "lint", integrationId: 15368 },
          { context: "gate", integrationId: 15368 },
        ],
        checkRunsWithApp: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE", appId: 15368 }],
      });
      expect(emptyRollupFailedApp.state).toBe("failed");
      expect(emptyRollupFailedApp.failingChecks).toEqual(["lint (app 15368) (REQUIRED_FAILED)"]);
      expect(emptyRollupFailedApp.missingRequiredChecks).toEqual(["gate (app 15368)"]);

      // App A CheckRun + App A StatusContext(isRequired=true) with PR BLOCKED -> App B MUST stay missing.
      const crossAppBlocked = evaluateStatusCheckRollup(
        [
          { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
          { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
        ],
        head,
        head,
        {
          mergeStateStatus: "BLOCKED",
          requiredChecks: [
            { context: "ci", integrationId: 12345 },
            { context: "ci", integrationId: 67890 },
          ],
          checkRunsWithApp: [
            { name: "ci", status: "COMPLETED", conclusion: "SUCCESS", appId: 12345, kind: "check_run" },
            { name: "ci", status: "COMPLETED", conclusion: "SUCCESS", appId: null, isRequired: true, kind: "status_context" },
          ],
        },
      );
      expect(crossAppBlocked.state).toBe("pending");
      expect(crossAppBlocked.missingRequiredChecks).toEqual(["ci (app 67890)"]);
    });

    test("resolves branch rulesets, protection fallbacks, pagination, and app-bound StatusContext", async () => {
      const head = "a".repeat(40);
      const queryFor = (repo: string) => ({ repo, baseBranch: "main", headSha: head });

      // Definitive unprotected vs ambiguous 404.
      const unprotectedPolicy = await makePolicyClient({ actions: httpOk({ enabled: false }), fallback: httpOk({}) }).getChecksPolicy(
        queryFor("BrettHamlin/no-ci"),
      );
      expect(unprotectedPolicy.requiredPolicyResolved).toBe(true);
      expect(unprotectedPolicy.requiredChecks).toEqual([]);
      expect(unprotectedPolicy.actionsEnabled).toBe(false);
      expect(unprotectedPolicy.activeWorkflowCount).toBe(0);

      const ambiguousPolicy = await makePolicyClient({
        protection: httpErr(404, "Not Found", { message: "Not Found" }, "gh: Not Found (HTTP 404)"),
        fallback: httpOk({}),
      }).getChecksPolicy(queryFor("BrettHamlin/private-no-perm"));
      expect(ambiguousPolicy.requiredPolicyResolved).toBe(false);

      // Ruleset required checks with integrationId + check-runs verification.
      const rulesetClient = makePolicyClient({
        prView: { headRefOid: head, statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] },
        rules: httpOk([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci", integration_id: 15368 }] } }]),
        checkRuns: httpOk({ check_runs: [{ name: "ci", status: "completed", conclusion: "success", app: { id: 15368 } }] }),
        fallback: httpOk({ enabled: true, workflows: [] }),
      });
      const rulesetPolicy = await rulesetClient.getChecksPolicy(queryFor("BrettHamlin/ruleset-repo"));
      expect(rulesetPolicy.requiredPolicyResolved).toBe(true);
      expect(rulesetPolicy.requiredChecks).toEqual([{ context: "ci", integrationId: 15368 }]);
      const rulesetSnap = await rulesetClient.getCheckRuns({
        repo: "BrettHamlin/ruleset-repo",
        number: 1,
        headSha: head,
        requiredChecks: rulesetPolicy.requiredChecks,
      });
      expect(rulesetSnap.state).toBe("green");

      // App-bound required StatusContext resolved via GraphQL isRequired(pullRequestNumber); one context cannot satisfy two apps.
      const statusCtxClient = makePolicyClient({
        prView: {
          headRefOid: head,
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ __typename: "StatusContext", context: "ci/app-status", state: "SUCCESS" }],
        },
        checkRuns: httpOk({ check_runs: [] }),
        graphql: gqlStatusContext(head, "ci/app-status", "SUCCESS", true),
        fallback: httpOk({}),
      });
      const statusCtxSnap = await statusCtxClient.getCheckRuns({
        repo: "BrettHamlin/status-ctx",
        number: 5,
        headSha: head,
        requiredChecks: [{ context: "ci/app-status", integrationId: 12345 }],
      });
      expect(statusCtxSnap.state).toBe("green");
      const dualAppStatusSnap = await statusCtxClient.getCheckRuns({
        repo: "BrettHamlin/status-ctx",
        number: 5,
        headSha: head,
        requiredChecks: [
          { context: "ci/app-status", integrationId: 12345 },
          { context: "ci/app-status", integrationId: 67890 },
        ],
      });
      expect(dualAppStatusSnap.state).toBe("pending");
      expect(dualAppStatusSnap.missingRequiredChecks).toEqual(["ci/app-status (app 67890)"]);

      // Paginated rulesets collect page 2 required checks & org `workflows` rules; failing page 2 keeps policy unresolved.
      const page2Link = 'Link: <https://api.github.com/repos/BrettHamlin/paged/rules/branches/main?per_page=100&page=2>; rel="next"';
      const pagedPolicy = await makePolicyClient({
        rules: httpOk([{ type: "workflows", parameters: { workflows: [{ path: ".github/workflows/org.yml", repository_id: 1 }] } }], page2Link),
        rulesPage2: httpOk([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "page2-check", integration_id: 15368 }] } }]),
      }).getChecksPolicy(queryFor("BrettHamlin/paged"));
      expect(pagedPolicy.requiredPolicyResolved).toBe(true);
      expect(pagedPolicy.requiredChecks).toEqual([{ context: "page2-check", integrationId: 15368 }]);
      expect(pagedPolicy.requiredWorkflowCount).toBe(1);

      // Fine-grained token 403 fallback on /protection: protected=false resolves []; protected=true stays unresolved.
      const branchMetaPolicy = await makePolicyClient({
        protection: FORBIDDEN_INTEGRATION,
        branchMeta: { path: "repos/BrettHamlin/fg/branches/main", res: httpOk({ name: "main", protected: false }) },
      }).getChecksPolicy(queryFor("BrettHamlin/fg"));
      expect(branchMetaPolicy.requiredPolicyResolved).toBe(true);
      expect(branchMetaPolicy.requiredChecks).toEqual([]);

      const protectedBranchPolicy = await makePolicyClient({
        protection: FORBIDDEN_INTEGRATION,
        branchMeta: {
          path: "repos/BrettHamlin/fg-prot/branches/main",
          res: httpOk({ name: "main", protected: true, protection: { enabled: true, required_status_checks: { contexts: ["ci"] } } }),
        },
      }).getChecksPolicy(queryFor("BrettHamlin/fg-prot"));
      expect(protectedBranchPolicy.requiredPolicyResolved).toBe(false);

      const brokenPage2Policy = await makePolicyClient({
        rules: httpOk([], page2Link),
        rulesPage2: httpErr(403, "Forbidden", { message: "Resource not accessible" }, "HTTP 403"),
      }).getChecksPolicy(queryFor("BrettHamlin/paged"));
      expect(brokenPage2Policy.requiredPolicyResolved).toBe(false);
    });
  });

  describe("CI wait grace window, GitHub API retries, pre-merge revalidation, and deadlines", () => {
    test("waits for head observation and grace window with no CI, blocks unresolved policy, and stops on late failing check", async () => {
      const otherHead = "b".repeat(40);
      await withCiWaitFixture(tmpDir, "fix-f-empty-checks", { branch: "feat/fix-f-empty" }, async (runCase) => {
        // 1. Grace timer MUST NOT start before headObserved and MUST NOT pass before emptyChecksGraceMs.
        let headLagPolls = 0;
        let gracePassClockAtMerge = -1;
        const noCi = await runCase({
          name: "no-ci",
          repoSlug: "BrettHamlin/no-ci-repo",
          startClock: 1_000_000,
          prClient: () => ({
            getCheckRuns: async (q) => {
              headLagPolls += 1;
              return headLagPolls === 1
                ? evaluateStatusCheckRollup([], q.headSha, otherHead)
                : evaluateStatusCheckRollup([], q.headSha, q.headSha, { requiredChecks: q.requiredChecks });
            },
          }),
          mergePr: async (clock) => {
            gracePassClockAtMerge = clock.now;
            return { merged: true, mergeCommitSha: MERGE_SHA_F, method: "merge", alreadyMerged: false };
          },
          ciPollIntervalMs: 20_000,
          ciTimeoutMs: 1_800_000,
        });
        expect(noCi.finalState.status).toBe("completed");
        expect(noCi.finalState.merge?.mergeCommitSha).toBe(MERGE_SHA_F);
        expect(noCi.clock.sleeps).toEqual([20_000, 20_000, 20_000, 20_000]);
        expect(gracePassClockAtMerge).toBe(1_080_000);
        expect(headLagPolls).toBe(6);

        // 2. Unresolved required-check policy (403/ambiguous 404) MUST NOT pass empty checks.
        const unknown = await runCase({
          name: "unknown-policy",
          startClock: 2_000_000,
          prClient: () => ({
            getChecksPolicy: async () => ({ requiredChecks: [], requiredPolicyResolved: false, diagnostic: "branch protection ambiguous 404" }),
            getCheckRuns: async (q) => evaluateStatusCheckRollup([], q.headSha, q.headSha),
          }),
          forbidMerge: "must not merge when required-check policy is unresolved",
          ciPollIntervalMs: 30_000,
          ciTimeoutMs: 120_000,
        });
        expect(unknown.finalState.status).toBe("stopped");
        expect(unknown.finalState.runStopped?.stopReason).toBe("ci_wait_timeout");
        expect(unknown.finalState.runStopped?.question).toContain("required-check policy unresolved");
        expect(unknown.clock.now).toBe(2_120_000);

        // 3. Late failing check appearing right before merge is caught by pre-merge recheck.
        let lateCheckActive = false;
        let mergeCalled = false;
        const late = await runCase({
          name: "late-check",
          repoSlug: "BrettHamlin/late-check-repo",
          startClock: 3_000_000,
          prClient: () => ({
            getCheckRuns: async (q) =>
              lateCheckActive
                ? evaluateStatusCheckRollup([{ name: "external-bot", status: "COMPLETED", conclusion: "FAILURE" }], q.headSha, q.headSha)
                : evaluateStatusCheckRollup([], q.headSha, q.headSha),
          }),
          mergePr: async () => {
            mergeCalled = true;
            throw new Error("must not merge when pre-merge recheck sees failing check");
          },
          onCheckpoint: (pt) => {
            if (pt === "after_stage:ci_wait") lateCheckActive = true;
          },
          ciPollIntervalMs: 30_000,
        });
        expect(mergeCalled).toBe(false);
        expect(late.finalState.status).toBe("stopped");
        expect(late.finalState.runStopped?.stopReason).toBe("merge_checks_not_ready");
        expect(late.finalState.runStopped?.stage).toBe("merge");
        expect(late.finalState.runStopped?.errorName).toBe("MergeChecksNotReadyError");
        expect(late.finalState.runStopped?.error).toBe(
          "gate merge refused PR #7 because CI checks are not ready: FAIL checks: failing: external-bot (FAILURE)",
        );
        expect(parseJournalFile(late.init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);
      });
    });

    test("retries transient GitHub API errors with bounded backoff, revalidates pending pre-merge checks, and respects org workflows", async () => {
      await withCiWaitFixture(tmpDir, "fix-f-reval-checks", { branch: "feat/fix-f-empty" }, async (runCase) => {
        // 1a. Transient GitHub API 429 recovers after exponential backoff.
        let transientFails = 0;
        const retryOk = await runCase({
          name: "gh-retry-ok",
          startClock: 4_000_000,
          prClient: () => ({
            getChecksPolicy: async () => {
              if (transientFails < 2) {
                transientFails += 1;
                throw new GitHubApiError("HTTP 429 API rate limit exceeded", 429);
              }
              return { requiredChecks: [], requiredPolicyResolved: false, diagnostic: "403 classic protection" };
            },
            getCheckRuns: async (q) => greenCi(q.headSha),
          }),
        });
        expect(retryOk.finalState.status).toBe("completed");
        expect(retryOk.finalState.merge?.mergeCommitSha).toBe(MERGE_SHA_F);
        expect(retryOk.clock.sleeps).toEqual([2_000, 4_000]);

        // 1b. Persistent GitHub API 503 stops cleanly once 5 attempts are exhausted.
        let retryFailAttempts = 0;
        const retryFail = await runCase({
          name: "gh-retry-fail",
          startClock: 4_500_000,
          prClient: () => ({
            getChecksPolicy: async () => {
              retryFailAttempts += 1;
              throw new GitHubApiError("HTTP 503 Service Unavailable", 503);
            },
          }),
          forbidMerge: "must not merge after GitHub API retries are exhausted",
        });
        expect(retryFail.finalState.status).toBe("stopped");
        expect(retryFail.finalState.runStopped?.stopReason).toBe("github_api_error");
        expect(retryFail.finalState.runStopped?.question).toContain("HTTP 503 Service Unavailable");
        expect(retryFailAttempts).toBe(5);
        expect(retryFail.clock.sleeps).toEqual([2_000, 4_000, 8_000, 16_000]);

        // 2. Pre-merge pending check returns to ci_wait -> fresh green revalidation -> merge.
        const revalTimeline: string[] = [];
        let inPreMerge = false;
        let preMergePendingInjected = false;
        let rewaitPendingInjected = false;
        const reval = await runCase({
          name: "premerge-reval",
          repoSlug: "BrettHamlin/reval-repo",
          startClock: 5_000_000,
          prClient: (clock) => ({
            getCheckRuns: async (q) => {
              if (inPreMerge && !preMergePendingInjected) {
                preMergePendingInjected = true;
                revalTimeline.push(`reval:pending@${clock.now}`);
                return pendingCheck(q.headSha, "late-check");
              }
              if (preMergePendingInjected && !rewaitPendingInjected) {
                rewaitPendingInjected = true;
                revalTimeline.push(`rewait:pending@${clock.now}`);
                return pendingCheck(q.headSha, "late-check");
              }
              revalTimeline.push(`${inPreMerge ? "reval:green" : "ci:green"}@${clock.now}`);
              return greenCi(q.headSha);
            },
          }),
          mergePr: async (clock) => {
            revalTimeline.push(`merge@${clock.now}`);
            return { merged: true, mergeCommitSha: MERGE_SHA_F, method: "merge", alreadyMerged: false };
          },
          onCheckpoint: (pt) => {
            if (pt === "before_stage:merge") inPreMerge = true;
            if (pt === "before_stage:ci_wait") inPreMerge = false;
            if (pt === "after_stage:ci_wait" && preMergePendingInjected) inPreMerge = true;
          },
          onSleep: (ms) => revalTimeline.push(`sleep:${ms}`),
          ciTimeoutMs: 60_000,
        });
        expect(reval.finalState.status).toBe("completed");
        expect(reval.finalState.merge?.mergeCommitSha).toBe(MERGE_SHA_F);
        expect(revalTimeline).toEqual([
          "ci:green@5000000",
          "reval:pending@5000000",
          "sleep:1000",
          "rewait:pending@5001000",
          "sleep:1000",
          "ci:green@5002000",
          "reval:green@5002000",
          "merge@5002000",
        ]);

        // 3. Org `workflows` ruleset (requiredWorkflowCount > 0) blocks empty rollup pass after grace window.
        const orgWf = await runCase({
          name: "org-wf",
          repoSlug: "BrettHamlin/org-wf-repo",
          startClock: 6_000_000,
          prClient: () => ({
            getChecksPolicy: async () => ({
              requiredChecks: [],
              requiredPolicyResolved: true,
              requiredWorkflowCount: 1,
              actionsEnabled: true,
              activeWorkflowCount: 1,
            }),
            getCheckRuns: async (q) => evaluateStatusCheckRollup([], q.headSha, q.headSha),
          }),
          forbidMerge: "must not merge empty rollup when org workflows rule is active",
          ciPollIntervalMs: 30_000,
          ciTimeoutMs: 120_000,
        });
        expect(orgWf.finalState.status).toBe("stopped");
        expect(orgWf.finalState.runStopped?.stopReason).toBe("ci_wait_timeout");
        expect(orgWf.finalState.runStopped?.question).toContain("required org workflow(s)");
      });
    });

    test("enforces shared CI and pre-merge revalidation deadline boundaries", async () => {
      await withCiWaitFixture(
        tmpDir,
        "fix-f-deadlines",
        { branch: "feat/fix-f-deadlines", prNumber: 9, defaultGreen: true },
        async (runCase) => {
          // 1. Repeated pre-merge pending / ci_wait green oscillation stops at shared revalidation deadline.
          let oscInMerge = false;
          const osc = await runCase({
            name: "osc",
            repoSlug: "BrettHamlin/osc-repo",
            startClock: 5_000_000,
            prClient: (_clock, base) => ({
              getCheckRuns: async (q) => (oscInMerge ? pendingCheck(q.headSha, "flapping") : base.getCheckRuns(q)),
            }),
            forbidMerge: "must not merge while pre-merge revalidation oscillates pending",
            onCheckpoint: (pt) => {
              if (pt === "before_stage:merge" || pt === "after_stage:ci_wait") oscInMerge = true;
              if (pt === "before_stage:ci_wait") oscInMerge = false;
            },
            ciPollIntervalMs: 10_000,
            ciTimeoutMs: 30_000,
          });
          expect(osc.finalState.status).toBe("stopped");
          expect(osc.finalState.runStopped?.stopReason).toBe("ci_wait_timeout");
          expect(osc.clock.now).toBe(5_030_000);

          // 2. Pre-merge recheck finishing after shared deadline stops instead of merging.
          let slowInMerge = false;
          let slowRevalCount = 0;
          const slow = await runCase({
            name: "late-finish",
            repoSlug: "BrettHamlin/slow-reval",
            startClock: 5_500_000,
            prClient: (clock, base) => ({
              getCheckRuns: async (q) => {
                if (slowInMerge) {
                  slowRevalCount += 1;
                  if (slowRevalCount === 1) return pendingCheck(q.headSha, "late");
                  clock.now += 15_000;
                }
                return base.getCheckRuns(q);
              },
            }),
            forbidMerge: "must not merge when pre-merge check finishes past revalidation deadline",
            onCheckpoint: (pt) => {
              if (pt === "before_stage:merge" || pt === "after_stage:ci_wait") slowInMerge = true;
              if (pt === "before_stage:ci_wait") slowInMerge = false;
            },
            ciPollIntervalMs: 10_000,
            ciTimeoutMs: 20_000,
          });
          expect(slow.finalState.status).toBe("stopped");
          expect(slow.finalState.runStopped?.stopReason).toBe("ci_wait_timeout");
          expect(slow.clock.now).toBe(5_525_000);

          // 3. Policy lookup returning at deadline stops with zero getCheckRuns calls.
          let slowPolCheckCalls = 0;
          const slowPol = await runCase({
            name: "slow-policy",
            startClock: 7_000_000,
            prClient: (clock, base) => ({
              getChecksPolicy: async () => {
                clock.now += 10_000;
                return NO_CI_POLICY;
              },
              getCheckRuns: async (q) => {
                slowPolCheckCalls += 1;
                return base.getCheckRuns(q);
              },
            }),
            forbidMerge: "must not merge when policy lookup returns at deadline",
            ciTimeoutMs: 10_000,
          });
          expect(slowPol.finalState.status).toBe("stopped");
          expect(slowPol.finalState.runStopped?.stopReason).toBe("ci_wait_timeout");
          expect(slowPolCheckCalls).toBe(0);

          // 4. Revalidation check returning at shared deadline stops with zero merge-reentry getPr calls.
          let inMergeStage = false;
          let sawPreMergePending = false;
          let mergeGetPrCalls = 0;
          const reentry = await runCase({
            name: "reentry-deadline",
            repoSlug: "BrettHamlin/reentry-dl",
            startClock: 8_000_000,
            prClient: (clock, base) => ({
              getPr: async (q) => {
                if (inMergeStage) mergeGetPrCalls += 1;
                return base.getPr(q);
              },
              getCheckRuns: async (q) => {
                if (inMergeStage && !sawPreMergePending) {
                  sawPreMergePending = true;
                  return pendingCheck(q.headSha, "late");
                }
                if (sawPreMergePending) clock.now = 8_010_000;
                return base.getCheckRuns(q);
              },
            }),
            forbidMerge: "must not merge when revalidation check returns at shared deadline",
            onCheckpoint: (pt) => {
              if (pt === "before_stage:merge") inMergeStage = true;
            },
            ciTimeoutMs: 10_000,
          });
          expect(reentry.finalState.status).toBe("stopped");
          expect(reentry.finalState.runStopped?.stopReason).toBe("ci_wait_timeout");
          expect(mergeGetPrCalls).toBe(2);
        },
      );
    });
  });

  describe("base-drift recovery and structured gate refusal routing", () => {
    test("fetches moved remote base before receipts and before real gate merge", async () => {
      const mergeSha = "abababababababababababababababababababab";
      await withApproveScenario(
        tmpDir,
        "fb2-moved-base-real-gate",
        {
          bareRemote: true,
          branch: "feat/fb2-moved-base",
          initialCommit: { file: "app.ts", content: "export const answer = 42;\n", message: "update answer" },
        },
        async (s) => {
          const peerDir = clonePeer(s.bareRemoteDir!, s.caseDir);
          const fakeBinDir = join(s.caseDir, "bin");
          mkdirSync(fakeBinDir, { recursive: true });
          const gh = writeFakeGh({
            caseDir: fakeBinDir,
            scriptFilename: "gh",
            prNumber: 88,
            branch: "feat/fb2-moved-base",
            baseSha: s.baseSha,
            headSha: s.headSha,
            mergeSha,
            strictMergeArgs: false,
          });
          writeFileSync(
            gh.fakeGhPath,
            readFileSync(gh.fakeGhPath, "utf8").replace(
              "\n    print(json.dumps([]))\n",
              '\n    if any("/protection/required_status_checks" in a for a in args):\n        print(json.dumps({"contexts": ["ci"]}))\n        sys.exit(0)\n    print(json.dumps([]))\n',
            ),
            { mode: 0o755 },
          );
          const gateEnv = { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ""}` };

          s.initRun({ requestBytes: Buffer.from("Update answer constant to 42.\n", "utf8"), mode: "full" });
          const prClient = new GhPrClient({ ghBin: gh.fakeGhPath });
          const mergeEvents: string[] = [];
          let baseSha2 = "";
          let baseSha3 = "";
          const realGateRecorder = new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: gateEnv });

          const finalState = await s.run({
            env: gateEnv,
            gatePath: REAL_GATE_PATH,
            prClient,
            pushBranch: undefined,
            proofRunner: undefined,
            sweepRunner: undefined,
            fetchBase: (r, b, e, o) => {
              const res = fetchOriginBaseBranch(r, b, e, o);
              if (res.attempted && res.ok) mergeEvents.push("fetch");
              return res;
            },
            mergeRunner: new GateMergeRunner({
              prClient,
              gatePath: REAL_GATE_PATH,
              execCmd: (cmd, cwd) => {
                if (cmd.includes("merge")) mergeEvents.push("gate_merge");
                const proc = Bun.spawnSync([...cmd], { cwd, env: gateEnv, stdout: "pipe", stderr: "pipe" });
                return { exitCode: proc.exitCode, stdout: proc.stdout.toString("utf8"), stderr: proc.stderr.toString("utf8") };
              },
              fetchBase: (r, b) => {
                const res = fetchOriginBaseBranch(r, b, gateEnv);
                if (res.attempted && res.ok) mergeEvents.push("gate_merge_fetch");
                return res;
              },
            }),
            gateRecorder: {
              recordAll: (ctx) => {
                mergeEvents.push("record_receipts");
                const out = realGateRecorder.recordAll(ctx);
                // Advance remote `main` a SECOND time after receipts so `gate merge` itself must fetch `baseSha3`.
                baseSha3 = pushPeerCommit(peerDir, "other2.ts", "export const other2 = 2;\n", "second parallel PR merged");
                expect(gitCatFileExit(s.repoDir, baseSha3)).not.toBe(0);
                gh.updateDb({ baseSha: baseSha3 });
                return out;
              },
            },
            onCheckpoint: (pt) => {
              if (pt === "after_stage:build") {
                baseSha2 = pushPeerCommit(peerDir, "other.ts", "export const other = 1;\n", "parallel PR merged to main");
                expect(gitCatFileExit(s.repoDir, baseSha2)).not.toBe(0);
                gh.updateDb({ baseSha: baseSha2 });
              }
            },
            buildRunner: () => ({ headSha: s.headSha, branch: "feat/fb2-moved-base", baseBranch: "main" }),
            ciPollIntervalMs: 1,
          });

          expect(finalState.status).toBe("completed");
          expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
          expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
          const firstReceiptIdx = mergeEvents.indexOf("record_receipts");
          const firstMergeIdx = mergeEvents.indexOf("gate_merge");
          expect(firstReceiptIdx).toBeGreaterThan(0);
          expect(mergeEvents.slice(0, firstReceiptIdx)).toContain("fetch");
          expect(firstMergeIdx).toBeGreaterThan(firstReceiptIdx);
          expect(mergeEvents.slice(firstReceiptIdx + 1, firstMergeIdx).some((e) => e === "fetch" || e === "gate_merge_fetch")).toBe(true);
          expect(gitCatFileExit(s.repoDir, baseSha2)).toBe(0);
          expect(gitCatFileExit(s.repoDir, baseSha3)).toBe(0);
        },
      );
    });

    test("classifies structured gate check --json refusals and preserves transient pending checks", async () => {
      const checksSample: GateCheckItem[] = [
        { name: "clean", status: "PASS", detail: "working tree clean" },
        { name: "threads", status: "FAIL", detail: "unresolved: app.ts:10" },
      ];
      expect(parseGateCheckJson(JSON.stringify({ ok: false, checks: checksSample }))).toEqual(checksSample);

      const prUrl = "https://github.com/BrettHamlin/tstack/pull/9";
      const refuse = (checks: ReadonlyArray<GateCheckItem>, extra?: { rawDetail?: string; prUrl?: string }) =>
        classifyGateRefusal({ checks, rawDetail: extra?.rawDetail ?? "GATE FAIL", prNumber: 9, prUrl: extra?.prUrl, method: "merge" });

      const fetchErr = refuse(
        [{ name: "integrity", status: "FAIL", detail: "fetch the PR base (abc): run `git fetch origin main`" }],
        { prUrl },
      );
      expect(fetchErr).toBeInstanceOf(MergeBaseFetchRequiredError);

      const threadsErr = refuse([{ name: "threads", status: "FAIL", detail: "unresolved: app.ts:10" }], { prUrl });
      expect(threadsErr).toBeInstanceOf(MergeOwnerActionError);
      expect((threadsErr as MergeOwnerActionError).stopReason).toBe("merge_unresolved_threads");

      // Both `reviews` (CHANGES_REQUESTED) and `merge_state` (missing approval) -> `merge_blocked_reviews`.
      const reviewsErr = refuse([
        { name: "reviews", status: "FAIL", detail: "changes requested by alice" },
        { name: "merge_state", status: "FAIL", detail: "mergeStateStatus BLOCKED: a required approval is missing (reviewDecision CHANGES_REQUESTED); ask the user" },
      ]);
      expect(reviewsErr).toBeInstanceOf(MergeOwnerActionError);
      expect((reviewsErr as MergeOwnerActionError).stopReason).toBe("merge_blocked_reviews");

      const methodErr = refuse([{ name: "merge_state", status: "PASS", detail: "mergeStateStatus CLEAN" }], {
        rawDetail: "gate: gh pr merge failed: GraphQL: Merge commits are not allowed on this repository.",
      });
      expect((methodErr as MergeOwnerActionError).stopReason).toBe("merge_method_not_allowed");

      const dirtyErr = refuse([{ name: "merge_state", status: "FAIL", detail: "mergeStateStatus DIRTY: resolve the conflicts" }]);
      expect(dirtyErr).toBeInstanceOf(MergeBaseUpdateRequiredError);
      expect((dirtyErr as MergeBaseUpdateRequiredError).mergeState).toBe("DIRTY");

      // Transient pending checks cleared between `gate merge` and `gate check --json` stays MergeChecksNotReadyError.
      const transientPrClient = new FakePrClient();
      const transientSha = "1".repeat(40);
      transientPrClient.pr = { number: 55, url: "https://github.com/BrettHamlin/tstack/pull/55", state: "OPEN", headSha: transientSha, baseRefName: "main" };
      const transientGateRunner = new GateMergeRunner({
        prClient: transientPrClient,
        execCmd: (cmd) =>
          cmd.includes("merge")
            ? { exitCode: 1, stdout: "PASS clean: working tree clean\nFAIL checks: still running: ci\nGATE FAIL\n", stderr: "gate: not merging\n" }
            : {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  checks: [
                    { name: "clean", status: "PASS", detail: "working tree clean" },
                    { name: "checks", status: "PASS", detail: "1 check(s) finished, none failing" },
                  ],
                }),
                stderr: "",
              },
      });
      let transientCaught: unknown;
      try {
        await transientGateRunner.mergePr({ repo: "BrettHamlin/tstack", prNumber: 55, headSha: transientSha, method: "merge", repoRoot: tmpDir });
      } catch (e) {
        transientCaught = e;
      }
      expect(transientCaught).toBeInstanceOf(MergeChecksNotReadyError);
      expect((transientCaught as MergeChecksNotReadyError).isDefinitiveFailure).toBe(false);
    });

    test("recovers from BEHIND via base merge, re-verifies and re-reviews, stops on unresolved threads, and merges on resume", async () => {
      const mergeSha = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";
      let baseSha1 = "";
      let currentHead = "";
      let runJournalPath = "";
      let repoDirRef = "";
      const reviewedPairs: Array<[string, string]> = [];
      const timeline: string[] = [];

      await withPipelineScenario(
        tmpDir,
        "fb2-gate-routing",
        {
          bareRemote: true,
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut("Simple update.");
              if (title.includes("reviewer")) {
                const jState = replayJournal(runJournalPath).state;
                expect(jState.proofs.filter((p) => p.headSha === currentHead && p.passed).length).toBeGreaterThan(0);
                expect(jState.sweeps.filter((sw) => sw.headSha === currentHead && sw.status === "passed").length).toBeGreaterThan(0);
                expect(
                  jState.integrityRuns.filter((i) => i.headSha === currentHead && (i.status === "clean" || i.status === "passed")).length,
                ).toBeGreaterThan(0);
                const effectiveBase = resolveEffectiveDiffBase(repoDirRef, "main", currentHead, baseSha1);
                reviewedPairs.push([effectiveBase, currentHead]);
                timeline.push(`review:${effectiveBase}:${currentHead}`);
                return approveReviewOut(effectiveBase, currentHead);
              }
              throw new Error(`Unexpected checker title: ${title}`);
            },
          },
        },
        async (s) => {
          repoDirRef = s.repoDir;
          baseSha1 = s.commit("checkpoints.json", `${JSON.stringify({ sweep_paths: ["app.ts"] })}\n`, "add sweep checkpoints contract");
          runGit(["push", "origin", "main"], s.repoDir);
          s.checkout("feat/fb2-behind");
          const headSha1 = s.commit("app.ts", "export const answer = 42;\n", "initial feature");
          currentHead = headSha1;

          const peerDir = clonePeer(s.bareRemoteDir!, s.caseDir);
          let baseSha2 = "";
          let peerPushed = false;
          let updatedHead = "";
          let gateMergeAttempt = 0;
          let threadsResolved = false;

          const sweepLogPath = join(s.caseDir, "sweep-heads.log");
          const fakeSweepGatePath = join(s.caseDir, "fake-sweep-gate.py");
          writeFileSync(
            fakeSweepGatePath,
            "#!/usr/bin/env python3\nimport subprocess, sys\nargs = sys.argv[1:]\nassert args[:2] == ['record', 'sweep'], f'unexpected args: {args}'\nsubprocess.run(args[args.index('--new-cmd') + 1], shell=True, check=True)\n",
            { mode: 0o700 },
          );

          const init = s.initRun({
            requestBytes: Buffer.from("Update answer to 42.\n", "utf8"),
            baseSha: baseSha1,
            sweepConfig: { dir: join(s.caseDir, "sweep"), newCmd: `git rev-parse HEAD >> ${JSON.stringify(sweepLogPath)}` },
            mode: "full",
          });
          runJournalPath = init.runPaths.journalPath;

          const gateMergeRunner = new GateMergeRunner({
            prClient: s.prClient,
            fetchBase: (r, b) => fetchOriginBaseBranch(r, b),
            execCmd: (cmd) => {
              if (cmd.includes("merge")) {
                gateMergeAttempt += 1;
                timeline.push(`gate_merge:${gateMergeAttempt}:${currentHead}`);
                if (gateMergeAttempt === 1 || !threadsResolved) return { exitCode: 1, stdout: "GATE FAIL\n", stderr: "gate: not merging\n" };
                s.prClient.pr = { ...s.prClient.pr!, state: "MERGED", headSha: currentHead, mergeCommitSha: mergeSha };
                return { exitCode: 0, stdout: "gate: merge requested\n", stderr: "" };
              }
              if (cmd.includes("check") && cmd.includes("--json")) {
                const checks =
                  gateMergeAttempt === 1
                    ? [
                        { name: "clean", status: "PASS", detail: "working tree clean" },
                        { name: "merge_state", status: "FAIL", detail: "mergeStateStatus BEHIND: rebase onto the base branch, then prove and record again" },
                      ]
                    : [{ name: "threads", status: "FAIL", detail: "unresolved: app.ts:1" }];
                return { exitCode: 1, stdout: JSON.stringify({ ok: false, checks }), stderr: "" };
              }
              throw new Error(`Unexpected cmd: ${cmd.join(" ")}`);
            },
          });

          const runOverrides: Partial<PipelineOptions> = {
            mergeRunner: gateMergeRunner,
            sweepRunner: undefined,
            gatePath: fakeSweepGatePath,
            onCheckpoint: (pt) => {
              if (pt === "after_stage:build" && !peerPushed) {
                peerPushed = true;
                baseSha2 = pushPeerCommit(peerDir, "peer.ts", "export const peer = 2;\n", "base moved");
              }
              if (pt === "after_stage:proof" || pt === "after_stage:sweep" || pt === "after_stage:integrity") {
                timeline.push(`${pt}:${currentHead}`);
              }
            },
            buildRunner: () => ({ headSha: headSha1, branch: "feat/fb2-behind", baseBranch: "main" }),
            fixRunner: (fixCtx) => {
              expect(fixCtx.stage).toBe("merge");
              expect(fixCtx.feedback).toContain("BEHIND");
              expect(fixCtx.feedback).toContain("Merge `origin/main` into branch `feat/fb2-behind`");
              runGit(["merge", "--no-edit", "origin/main"], s.repoDir);
              currentHead = runGit(["rev-parse", "HEAD"], s.repoDir);
              updatedHead = currentHead;
              return { headSha: currentHead };
            },
            ciPollIntervalMs: 1,
          };

          const stoppedOnThreads = await s.run(runOverrides);
          expect(stoppedOnThreads.runStopped?.error).toBeUndefined();
          expect(stoppedOnThreads.status).toBe("stopped");
          expect(stoppedOnThreads.runStopped?.stopReason).toBe("merge_unresolved_threads");
          expect(stoppedOnThreads.mergeBaseUpdateCount).toBe(1);
          expect(updatedHead).toBeTruthy();
          expect(updatedHead).not.toBe(headSha1);
          expect(gitCommitParents(s.repoDir, updatedHead)).toEqual([updatedHead, headSha1, baseSha2]);
          expect(reviewedPairs).toEqual([
            [baseSha1, headSha1],
            [baseSha2, updatedHead],
          ]);
          const idxProof = timeline.indexOf(`after_stage:proof:${updatedHead}`);
          const idxSweep = timeline.indexOf(`after_stage:sweep:${updatedHead}`);
          const idxIntegrity = timeline.indexOf(`after_stage:integrity:${updatedHead}`);
          const idxReview = timeline.indexOf(`review:${baseSha2}:${updatedHead}`);
          const idxGateRetry = timeline.indexOf(`gate_merge:2:${updatedHead}`);
          expect(idxProof).toBeGreaterThan(-1);
          expect(idxSweep).toBeGreaterThan(idxProof);
          expect(idxIntegrity).toBeGreaterThan(idxSweep);
          expect(idxReview).toBeGreaterThan(idxIntegrity);
          expect(idxGateRetry).toBeGreaterThan(idxReview);
          expect(readFileSync(sweepLogPath, "utf8").trim().split("\n")).toEqual([headSha1, updatedHead]);

          // Owner resolves the thread and resumes -> merges cleanly on updatedHead.
          threadsResolved = true;
          const completed = await s.run(runOverrides);
          expect(completed.status).toBe("completed");
          expect(completed.merge?.mergeCommitSha).toBe(mergeSha);
        },
      );
    });

    test("invalidates stale review and receipts when remote base fast-forwards to an ancestor on the same head", async () => {
      const reviewedPairs: Array<[string, string]> = [];
      let ffHead = "";

      await withApproveScenario(
        tmpDir,
        "fb2-ff-same-head",
        {
          bareRemote: true,
          branch: "feat/ff-same-head",
          getBase: (s) => {
            const eff = resolveEffectiveDiffBase(s.repoDir, "main", ffHead, s.baseSha);
            reviewedPairs.push([eff, ffHead]);
            return eff;
          },
          getHead: () => ffHead,
        },
        async (s) => {
          const ffBase1 = s.baseSha;
          const ffMid = s.commit("shared.ts", "export const shared = 1;\n", "shared ancestor commit");
          ffHead = s.commit("feat.ts", "export const feat = 2;\n", "feature tip commit");

          s.initRun({ requestBytes: Buffer.from("Feature tip update.\n", "utf8"), mode: "full" });
          const recordedByBase: string[] = [];
          const realShellRecorder = new ShellGateRecorder();
          let mergeAttempt = 0;

          const runOverrides: Partial<PipelineOptions> = {
            gateRecorder: {
              recordAll: (ctx) => {
                const approved = ctx.state.reviewLoop?.approved;
                const approvedBase =
                  (approved ? ctx.state.reviewLoop?.rounds.find((r) => r.round === approved.round)?.baseSha : undefined) ||
                  ctx.state.reviewLoop?.baseSha ||
                  ctx.baseSha;
                if (resolveEffectiveDiffBase(ctx.repoRoot, ctx.baseBranch, ctx.headSha, ctx.baseSha) !== approvedBase) {
                  return realShellRecorder.recordAll(ctx);
                }
                recordedByBase.push(`${approvedBase}:${ctx.headSha}`);
                if (approvedBase === ffBase1) {
                  runGit(["push", "origin", `${ffMid}:refs/heads/main`], s.repoDir);
                  runGit(["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"], s.repoDir);
                }
                return ["proof", "answer-key", "sweep", "integrity", "review"];
              },
            },
            mergeRunner: {
              mergePr: async () => {
                mergeAttempt += 1;
                if (mergeAttempt === 1) throw new MergePrecheckRefusedError(101, "base moved after receipts were certified");
                return { merged: true, mergeCommitSha: "a".repeat(40), method: "merge" as const, alreadyMerged: false };
              },
            },
            buildRunner: () => ({ headSha: ffHead, branch: "feat/ff-same-head", baseBranch: "main" }),
            ciPollIntervalMs: 1,
            waitPollTimeoutMs: 15,
          };

          // Run 1: approves [ffBase1, ffHead], records receipts keyed by (ffHead, ffBase1), then base moves to ffMid.
          const stoppedAfterReceipts = await s.run(runOverrides);
          expect(stoppedAfterReceipts.status).toBe("stopped");
          expect(stoppedAfterReceipts.runStopped?.stopReason).toBe("merge_precheck_refused");
          expect(stoppedAfterReceipts.gateReceipts?.key).toBe(`${ffHead}:${ffBase1}`);
          expect(recordedByBase).toEqual([`${ffBase1}:${ffHead}`]);

          // Run 2: starts round 2 on [ffMid, ffHead] and stalls mid-round.
          s.fake.injectFault("t3_thread_wait", {
            kind: "stalled_on_approval",
            pendingRequestCount: 1,
            remaining: 1,
            match: (_args, thread) => Boolean(thread?.title.includes("reviewer")),
          });
          const stalledMidRound2 = await s.run(runOverrides);
          expect(stalledMidRound2.status).toBe("stopped");
          expect(stalledMidRound2.runStopped?.stopReason).toBe("stalled_on_approval");
          const round2InFlight = stalledMidRound2.reviewLoop?.rounds.find((r) => r.round === 2);
          expect(round2InFlight?.status).toBe("started");
          expect(round2InFlight?.headSha).toBe(ffHead);
          expect(round2InFlight?.baseSha).toBe(ffMid);

          // Run 3: owner approves pending prompt -> resumes round 2 on (ffHead, ffMid), re-records receipts, and merges.
          s.fake.setThreadState(stalledMidRound2.runStopped!.threadId!, { pendingRequestCount: 0, status: "completed" });
          const completed = await s.run(runOverrides);
          expect(completed.runStopped).toBeUndefined();
          expect(completed.status).toBe("completed");
          expect(completed.reviewLoop?.rounds.length).toBe(2);
          expect(reviewedPairs).toEqual([
            [ffBase1, ffHead],
            [ffMid, ffHead],
          ]);
          expect(recordedByBase).toEqual([`${ffBase1}:${ffHead}`, `${ffMid}:${ffHead}`]);
          expect(completed.gateReceipts?.key).toBe(`${ffHead}:${ffMid}`);
          expect(completed.gateReceipts?.baseSha).toBe(ffMid);
        },
      );
    });

    test("advances an in-flight review round when resumed with a newer replacement head", async () => {
      const supReviewedHeads: string[] = [];
      let supBase = "";
      let supHead1 = "";
      await withPipelineScenario(
        tmpDir,
        "fb2-superseded-started-head",
        {
          branch: "feat/superseded-head",
          fakeT3: {
            requireRegisteredProject: false,
            outputHandler: (args) => {
              const h = String(args.message ?? "").match(/Head commit: `([0-9a-f]{40})`/u)?.[1] ?? supHead1;
              supReviewedHeads.push(h);
              return approveReviewOut(supBase, h);
            },
          },
        },
        async (s) => {
          supBase = s.baseSha;
          supHead1 = s.commit("s.ts", "export const s = 1;\n", "sup head 1");
          const supHead2 = s.commit("s.ts", "export const s = 2;\n", "sup head 2");
          const init = s.initRun({ requestBytes: Buffer.from("Update s.\n", "utf8"), mode: "full" });
          const client = new McpClient({ mcpUrl: s.fake.mcpUrl, token: s.fake.token });
          const preflight = await runPreflight({ client, lockPath: join(process.cwd(), "skills/full-send/driver/lock.json") });
          const baseArgs = {
            runId: init.runId,
            runDir: init.runPaths.runDir,
            requestPath: init.runPaths.requestPath,
            journalPath: init.runPaths.journalPath,
            repoRoot: s.repoDir,
            baseSha: supBase,
            expectedRequestSha256: init.requestSha256,
            lock: preflight.lock!,
            capabilities: preflight.capabilities!,
            client,
            waitPollTimeoutMs: 15,
          };

          s.fake.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1, remaining: 1 });
          let stalledOnHead1 = false;
          try {
            await runReviewLoop({ ...baseArgs, headSha: supHead1 });
          } catch (e) {
            stalledOnHead1 = e instanceof Error && e.name === "ThreadStalledError";
          }
          expect(stalledOnHead1).toBe(true);

          const supRes = await runReviewLoop({ ...baseArgs, headSha: supHead2 });
          expect(supRes.status).toBe("approved");
          if (supRes.status !== "approved") throw new Error("expected approved");
          expect(supRes.headSha).toBe(supHead2);
          expect(supRes.roundsUsed).toBe(2);
          expect(supReviewedHeads.at(-1)).toBe(supHead2);
        },
      );
    });

    test("routes org-workflow BEHIND PRs in ci_wait to base merge instead of timing out", async () => {
      let orgCurrentHead = "";
      await withApproveScenario(
        tmpDir,
        "fb2-org-workflow-behind",
        {
          bareRemote: true,
          branch: "feat/org-behind",
          initialCommit: { file: "org.ts", content: "export const org = 1;\n", message: "org feature" },
          mergeSha: "a".repeat(40),
          getBase: (s) => resolveEffectiveDiffBase(s.repoDir, "main", orgCurrentHead, s.baseSha),
          getHead: () => orgCurrentHead,
        },
        async (s) => {
          const orgHead1 = s.headSha;
          orgCurrentHead = orgHead1;
          const orgBase2 = pushPeerCommit(clonePeer(s.bareRemoteDir!, s.caseDir), "upstream.ts", "export const upstream = 2;\n", "upstream move");

          let orgMergedHead = "";
          s.prClient.getChecksPolicy = async () => ({ requiredChecks: [{ context: "ci" }], requiredPolicyResolved: true, requiredWorkflowCount: 1 });
          s.prClient.checkResponder = ({ headSha: qHead }) => ({
            headSha: qHead,
            state: "green",
            checks: [{ name: "ci", status: "completed", conclusion: "success" }],
            failingChecks: [],
            mergeStateStatus: qHead === orgHead1 ? "BEHIND" : "CLEAN",
            summary: qHead === orgHead1 ? "1 check passed (BEHIND)" : "1 check passed (CLEAN)",
          });

          s.initRun({ requestBytes: Buffer.from("Org workflow update.\n", "utf8"), mode: "full" });
          const orgCompleted = await s.run({
            buildRunner: () => ({ headSha: orgHead1, branch: "feat/org-behind", baseBranch: "main" }),
            fixRunner: (fixCtx) => {
              expect(fixCtx.stage).toBe("merge");
              expect(fixCtx.feedback).toContain("Merge `origin/main` into branch `feat/org-behind`");
              runGit(["merge", "--no-edit", "origin/main"], s.repoDir);
              orgCurrentHead = runGit(["rev-parse", "HEAD"], s.repoDir);
              orgMergedHead = orgCurrentHead;
              return { headSha: orgCurrentHead };
            },
            integrityScanner: cleanIntegrityScanner(),
            ciPollIntervalMs: 1,
            ciTimeoutMs: 50,
          });

          expect(orgCompleted.runStopped).toBeUndefined();
          expect(orgCompleted.status).toBe("completed");
          expect(orgCompleted.mergeBaseUpdateCount).toBe(1);
          expect(orgMergedHead).toBeTruthy();
          expect(gitCommitParents(s.repoDir, orgMergedHead)).toEqual([orgMergedHead, orgHead1, orgBase2]);
        },
      );
    });

    test("routes a BEHIND PR waiting on a required check added to the base to base merge instead of timing out", async () => {
      let curHead = "";
      await withApproveScenario(
        tmpDir,
        "behind-missing-required",
        {
          bareRemote: true,
          branch: "feat/behind-missing",
          initialCommit: { file: "f.ts", content: "export const f = 1;\n", message: "feature" },
          mergeSha: "b".repeat(40),
          getBase: (s) => resolveEffectiveDiffBase(s.repoDir, "main", curHead, s.baseSha),
          getHead: () => curHead,
        },
        async (s) => {
          const head1 = s.headSha;
          curHead = head1;
          pushPeerCommit(clonePeer(s.bareRemoteDir!, s.caseDir), "ci.yml", "new required check\n", "require a new check");
          s.prClient.getChecksPolicy = async () => ({ requiredChecks: [{ context: "ci" }, { context: "new-required" }], requiredPolicyResolved: true, requiredWorkflowCount: 0 });
          s.prClient.checkResponder = ({ headSha: qHead }) =>
            qHead === head1
              ? {
                  headSha: qHead,
                  state: "pending",
                  checks: [{ name: "ci", status: "completed", conclusion: "success" }],
                  failingChecks: [],
                  missingRequiredChecks: ["new-required"],
                  mergeStateStatus: "BEHIND",
                  summary: "Waiting for required status check(s): new-required.",
                }
              : {
                  headSha: qHead,
                  state: "green",
                  checks: [
                    { name: "ci", status: "completed", conclusion: "success" },
                    { name: "new-required", status: "completed", conclusion: "success" },
                  ],
                  failingChecks: [],
                  mergeStateStatus: "CLEAN",
                  summary: "2 checks passed (CLEAN)",
                };

          s.initRun({ requestBytes: Buffer.from("Behind with a new required check.\n", "utf8"), mode: "full" });
          const done = await s.run({
            buildRunner: () => ({ headSha: head1, branch: "feat/behind-missing", baseBranch: "main" }),
            fixRunner: () => {
              runGit(["merge", "--no-edit", "origin/main"], s.repoDir);
              curHead = runGit(["rev-parse", "HEAD"], s.repoDir);
              return { headSha: curHead };
            },
            integrityScanner: cleanIntegrityScanner(),
            ciPollIntervalMs: 1,
            ciTimeoutMs: 50,
          });

          expect({ stopped: done.runStopped, status: done.status, updates: done.mergeBaseUpdateCount }).toEqual({ stopped: undefined, status: "completed", updates: 1 });
        },
      );
    });

    test("re-records gate receipts after resumed green ci_wait before merge_recorded and passes real gate record e2e", async () => {
      await withApproveScenario(
        tmpDir,
        "issue-105-merge-resume-receipts",
        {
          branch: "feat/issue-105-receipts",
          initialCommit: { file: "feature.ts", content: "export const feature = 105;\n", message: "issue 105 feature" },
          mergeSha: MERGE_SHA_F,
        },
        async (s) => {
          const backdatedSec = Math.floor(Date.now() / 1000) - 60;
          const backdatedIso = new Date(backdatedSec * 1000).toISOString();
          const backdatedEnv = {
            ...process.env,
            GIT_AUTHOR_DATE: backdatedIso,
            GIT_COMMITTER_DATE: backdatedIso,
          };
          const prDriverRepo = join(s.caseDir, "pr-driver-repo");
          mkdirSync(join(prDriverRepo, "skills", "full-send", "driver"), { recursive: true });
          copyFileSync(
            join(process.cwd(), "skills", "full-send", "driver", "lock.json"),
            join(prDriverRepo, "skills", "full-send", "driver", "lock.json"),
          );
          const runGitWithEnv = (args: string[], cwd: string) => {
            const res = Bun.spawnSync(["git", ...args], { cwd, env: backdatedEnv, stdout: "pipe", stderr: "pipe" });
            if (res.exitCode !== 0) {
              throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
            }
            return res.stdout.toString("utf8").trim();
          };
          runGitWithEnv(["init", "-b", "feat/issue-105-e2e"], prDriverRepo);
          runGitWithEnv(["config", "user.name", "Test User"], prDriverRepo);
          runGitWithEnv(["config", "user.email", "test@example.com"], prDriverRepo);
          runGitWithEnv(["add", "skills/full-send/driver/lock.json"], prDriverRepo);
          runGitWithEnv(["commit", "-m", "frozen driver checkout"], prDriverRepo);
          const frozenDriverRepo = join(s.caseDir, "frozen-driver-repo");
          runGitWithEnv(["clone", "-q", prDriverRepo, frozenDriverRepo], s.caseDir);
          runGitWithEnv(["checkout", "-q", "--detach", "HEAD"], frozenDriverRepo);
          utimesSync(join(frozenDriverRepo, ".git", "HEAD"), backdatedSec, backdatedSec);
          const frozenLockPath = join(frozenDriverRepo, "skills", "full-send", "driver", "lock.json");

          let now = 1_000;
          let receiptRecordCalls = 0;
          let mergeAttempt = 0;
          let ciPhase: "initial_green" | "pending_timeout" | "resumed_green" = "initial_green";

          s.prClient.getChecksPolicy = async () => ({
            requiredChecks: [{ context: "ci" }],
            requiredPolicyResolved: true,
          });
          s.prClient.checkResponder = ({ headSha: qHead }) =>
            ciPhase === "pending_timeout"
              ? {
                  headSha: qHead,
                  state: "pending",
                  checks: [{ name: "ci", status: "in_progress", conclusion: null }],
                  failingChecks: [],
                  mergeStateStatus: "BLOCKED",
                  summary: "ci still running",
                }
              : {
                  headSha: qHead,
                  state: "green",
                  checks: [{ name: "ci", status: "completed", conclusion: "success" }],
                  failingChecks: [],
                  mergeStateStatus: "CLEAN",
                  summary: "1 check passed",
                };

          const init = s.initRun({
            requestBytes: Buffer.from("Re-record gate receipts after resumed green CI.\n", "utf8"),
            mode: "full",
            lockPath: frozenLockPath,
          });

          const runOverrides: Partial<PipelineOptions> = {
            buildRunner: () => ({ headSha: s.headSha, branch: "feat/issue-105-receipts", baseBranch: "main" }),
            gateRecorder: {
              recordAll: () => {
                receiptRecordCalls += 1;
                return ["proof", "answer-key", "sweep", "integrity", "review"];
              },
            },
            mergeRunner: {
              async mergePr(input) {
                mergeAttempt += 1;
                if (mergeAttempt === 1) {
                  ciPhase = "pending_timeout";
                  throw new MergeChecksNotReadyError(input.prNumber, "FAIL checks: ci still running");
                }
                if (mergeAttempt === 2) {
                  throw new MergePrecheckRefusedError(
                    input.prNumber,
                    "Post https://api.github.com/graphql: net/http: TLS handshake timeout",
                  );
                }
                return s.mergeRunner.mergePr(input);
              },
            },
            nowMsFn: () => now,
            sleepMsFn: async (ms) => {
              now += ms;
            },
            ciPollIntervalMs: 10,
            ciTimeoutMs: 25,
          };

          // Run 1: initial green ci_wait -> gate_receipts_recorded -> merge checks pending -> ci_wait_timeout stop.
          const stoppedOnCi = await s.run(runOverrides);
          expect(stoppedOnCi.status).toBe("stopped");
          expect(stoppedOnCi.runStopped?.stopReason).toBe("ci_wait_timeout");
          expect(receiptRecordCalls).toBe(1);

          // Run 2 (resume): ci_wait re-verifies green on the same head -> fresh gate_receipts_recorded -> transient TLS refusal.
          ciPhase = "resumed_green";
          const stoppedOnTls = await s.run(runOverrides);
          expect(stoppedOnTls.status).toBe("stopped");
          expect(stoppedOnTls.runStopped?.stopReason).toBe("merge_precheck_refused");

          // Run 3 (resume): no newer ci_wait ran -> remains idempotent (no redundant receipt re-record) and merges cleanly.
          const completed = await s.run(runOverrides);
          expect(completed.runStopped).toBeUndefined();
          expect(completed.status).toBe("completed");
          expect(completed.merge?.mergeCommitSha).toBe(MERGE_SHA_F);

          const e2eProc = Bun.spawnSync(
            ["python3", REAL_GATE_PATH, "record", "e2e", "--run-dir", init.runPaths.runDir],
            { cwd: prDriverRepo, stdout: "pipe", stderr: "pipe" },
          );
          expect(e2eProc.stderr.toString("utf8")).toBe("");
          expect(e2eProc.exitCode).toBe(0);

          expect(receiptRecordCalls).toBe(2);
          const entries = parseJournalFile(init.runPaths.journalPath).entries;
          const latestGreenCi = entries
            .filter(
              (e) =>
                e.type === "ci_check_recorded" &&
                e.stage === "ci_wait" &&
                (e.payload as { status?: string }).status === "green",
            )
            .at(-1);
          const gateRecEntries = entries.filter((e) => e.type === "gate_receipts_recorded" && e.stage === "merge");
          const latestGateRec = gateRecEntries.at(-1);
          const latestDispatch = entries
            .filter(
              (e) =>
                e.type === "merge_progress" &&
                e.stage === "merge" &&
                (e.payload as { phase?: string }).phase === "merge_dispatched",
            )
            .at(-1);
          const mergeRecorded = entries.find((e) => e.type === "merge_recorded" && e.stage === "merge");
          expect(gateRecEntries.length).toBe(2);
          expect(latestGreenCi).toBeDefined();
          expect(latestGateRec).toBeDefined();
          expect(latestDispatch).toBeDefined();
          expect(mergeRecorded).toBeDefined();
          expect(latestGateRec!.seq).toBeGreaterThan(latestGreenCi!.seq);
          expect(latestDispatch!.seq).toBeGreaterThan(latestGateRec!.seq);
          expect(mergeRecorded!.seq).toBeGreaterThan(latestDispatch!.seq);
        },
      );
    });
  });
});
