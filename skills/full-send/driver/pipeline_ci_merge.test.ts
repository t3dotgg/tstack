import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {  replayJournal } from "./journal.ts";
import { ShellGateRecorder, type PipelineOptions } from "./pipeline.ts";
import {
  classifyGateRefusal, evaluateStatusCheckRollup, fetchOriginBaseBranch, GateMergeRunner, GhPrClient, 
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
  });

  describe("CI wait grace window, GitHub API retries, pre-merge revalidation, and deadlines", () => {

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
  });
});
