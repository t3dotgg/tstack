import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleBrief } from "./brief.ts";
import {  CheckerRunawayError, runChecker } from "./checker.ts";
import { initializeRun } from "./driver.ts";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server, type FakeT3Server } from "./fake_t3.ts";
import {
  appendNextJournalEntry,
  
  
  replayJournal,
  type ArbiterRulingRecord,
  
} from "./journal.ts";
import { defaultLockPath, loadLockFile } from "./lock.ts";
import { buildReviewFixFeedback, prepareDetachedResume } from "./pipeline.ts";
import {
  
  getBuilderReplyOutputSchema,
  getKeyOracleArbitrationOutputSchema,
  
  
  type ReviewerOutput,
} from "./schemas.ts";
import {
  
  
  McpClient,
  
  
  
  
} from "./t3.ts";
import {
  approveReviewOut,
  commitFile,
  initGitRepo,
  makeFakeMergeRunner,
  noContractKeyOut,
  runGit,
  withPipelineScenario,
  type PipelineScenario,
} from "./test_helpers/pipeline_scenario.ts";

let tmpDir = "";
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "fullsend-review-arbiter-test-"));
});
afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

type Finding = ReviewerOutput["findings"][number];
type ToolHooks = { readonly onBeforeForward?: () => void };
type ToolCaller = {
  readonly supportsBeforeForwardHook?: true;
  callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>, hooks?: ToolHooks): Promise<T>;
};

const makeFinding = (
  id: string,
  severity: Finding["severity"],
  category: string,
  summary: string,
  extra: Partial<Pick<Finding, "file" | "line" | "claim_challenged">> = {},
): Finding => ({ id, severity, category, file: extra.file ?? "README.md", line: extra.line ?? 1, summary, claim_challenged: extra.claim_challenged ?? null });

const catchError = async (fn: () => Promise<unknown>): Promise<unknown> => {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err;
  }
};

function makeVirtualClock(startMs = 1_800_000_000_000) {
  let nowMs = startMs;
  return { now: () => nowMs, advance: (ms: number) => { nowMs += ms; }, sleep: async (ms: number) => { nowMs += ms; } };
}

function makeDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function interceptClient(
  base: Pick<McpClient, "callTool">,
  onCall: (name: string, args: Record<string, unknown>, hooks?: ToolHooks) => Promise<unknown> | undefined,
  supportsBeforeForwardHook?: true,
): ToolCaller {
  return {
    ...(supportsBeforeForwardHook ? { supportsBeforeForwardHook: true as const } : {}),
    async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>, hooks?: ToolHooks): Promise<T> {
      const hit = onCall(name, args, hooks);
      return hit !== undefined ? ((await hit) as T) : base.callTool<T>(name, args, hooks);
    },
  };
}

async function withMcpClient<T>(fake: FakeT3Server, fn: (client: McpClient) => Promise<T>): Promise<T> {
  const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
  await client.initialize();
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

type SchemaObj = Record<string, Record<string, unknown>>;
const schemaProp = (schema: Record<string, unknown>, key: string) => (schema.properties as SchemaObj)[key]!;
const schemaItemProps = (prop: Record<string, unknown>) => (prop.items as { properties: Record<string, Record<string, unknown>> }).properties;
const schemaAnyOf = (prop: Record<string, unknown>) =>
  (prop.items as { anyOf: Array<{ properties: Record<string, Record<string, unknown>> }> }).anyOf;

function injectReviewerTimeout(
  fake: FakeT3Server,
  clock: ReturnType<typeof makeVirtualClock>,
  remaining: number,
  predicate: (title: string) => boolean,
) {
  fake.injectFault("t3_thread_wait", {
    kind: "wait_timeout",
    remaining,
    match: (args, thread) => {
      if (!thread || !predicate(thread.title)) return false;
      clock.advance(Number(args.timeoutMs ?? 25));
      return true;
    },
  });
}

async function withDocsScenario<T>(
  name: string,
  opts: {
    readonly branch: string;
    readonly projectId: string;
    readonly mergeSha: string;
    readonly request: string;
    readonly repoSlug?: string;
    readonly initialCommit?: { readonly file: string; readonly content: string; readonly message: string };
    readonly readmeVersions?: ReadonlyArray<string>;
    readonly keyReason?: string;
    readonly onReviewer?: (msg: string, ctx: { base: string; shas: string[]; head: string }) => unknown;
    readonly onIntegrity?: () => unknown;
    readonly fallback?: unknown;
  },
  fn: (ctx: {
    readonly s: PipelineScenario;
    readonly init: ReturnType<PipelineScenario["initRun"]>;
    readonly shas: string[];
    readonly mergeRunner: ReturnType<typeof makeFakeMergeRunner>;
    readonly mergeCalls: () => number;
  }) => Promise<T>,
): Promise<T> {
  let ref!: PipelineScenario;
  const shas: string[] = [];
  let mergeCount = 0;
  return withPipelineScenario(
    tmpDir,
    name,
    {
      branch: opts.branch,
      projectId: opts.projectId,
      mergeSha: opts.mergeSha,
      ...(opts.initialCommit ? { initialCommit: opts.initialCommit } : {}),
      fakeT3: {
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut(opts.keyReason ?? "Docs-only edit.");
          if (title.startsWith("fullsend-build-")) {
            if (opts.readmeVersions?.length) {
              runGit(["reset", "--hard", shas[0]!], ref.repoDir);
              return { claims: ["Initial"], grade_runner: null };
            }
            return { head_sha: ref.headSha, branch: opts.branch, claims: ["Updated README"], grade_runner: null };
          }
          if (title.includes("integrity_judge") && opts.onIntegrity) return opts.onIntegrity();
          if (title.includes("reviewer")) {
            return opts.onReviewer ? opts.onReviewer(msg, { base: ref.baseSha, shas, head: ref.headSha }) : approveReviewOut(ref.baseSha, ref.headSha);
          }
          return opts.fallback ?? {};
        },
      },
    },
    async (s) => {
      ref = s;
      for (const v of opts.readmeVersions ?? []) shas.push(s.commit("README.md", `${v}\n`, v));
      const init = s.initRun({
        requestBytes: Buffer.from(opts.request, "utf8"),
        ...(opts.repoSlug ? { repoSlug: opts.repoSlug } : {}),
        mode: "full",
      });
      const mergeRunner = makeFakeMergeRunner(s.prClient, opts.mergeSha, () => { mergeCount += 1; });
      return fn({ s, init, shas, mergeRunner, mergeCalls: () => mergeCount });
    },
  );
}

async function createCheckerHarness(name: string) {
  const repoDir = join(tmpDir, name, "repo");
  const stateDir = join(tmpDir, name, "state");
  const baseSha = initGitRepo(repoDir);
  runGit(["checkout", "-b", "feat/fix-h"], repoDir);
  const sha1 = commitFile(repoDir, "app.ts", "export const ok = true;\n", "initial change");
  const { lock } = loadLockFile();
  const validReviewerOut = approveReviewOut(baseSha, sha1);
  const fake = startFakeT3Server({ requireRegisteredProject: true });
  fake.setDefaultOutput(validReviewerOut);
  const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
  await client.initialize();
  const init = initializeRun({ requestBytes: Buffer.from("Update README prose.\n", "utf8"), repoRoot: repoDir, stateDir, mcpUrl: fake.mcpUrl, lockPath: undefined, mode: "full" });
  return {
    repoDir, baseSha, sha1, lock, fake, client, init, validReviewerOut,
    cid: (briefId: string) => `fullsend:${init.runId}:checker:reviewer:${briefId}`,
    runReviewer: (briefId: string, overrides: Partial<Parameters<typeof runChecker>[0]> = {}) =>
      runChecker({
        runId: init.runId, runDir: init.runPaths.runDir, repoRoot: repoDir, role: "reviewer", commitSha: sha1, baseSha,
        brief: assembleBrief({ runDir: init.runPaths.runDir, expectedRequestSha256: init.requestSha256, role: "reviewer", briefId, baseSha, headSha: sha1 }),
        lock, capabilities: DEFAULT_FAKE_CAPABILITIES, client, ...overrides,
      }),
    checkerRec: (id: string) => replayJournal(init.runPaths.journalPath).state.checkers[id],
    threadSends: () => fake.calls.filter((c) => c.toolName === "t3_thread_send"),
    injectNoOutput: (
      tool: "t3_thread_launch" | "t3_thread_send",
      opts: {
        readonly assistantMessage?: string;
        readonly submissions?: ReadonlyArray<{ readonly status: "completed" | "failed"; readonly output: unknown; readonly toolOutput?: unknown }>;
        readonly match?: (args: Record<string, unknown>, thread?: { readonly title: string }) => boolean;
      } = {},
    ) => {
      fake.injectFault(tool, {
        kind: "activity_submissions", submissions: opts.submissions ?? [], clearOutput: true,
        assistantMessage: opts.assistantMessage ?? "Turn ended without output.", ...(opts.match ? { match: opts.match } : {}),
      });
    },
    async close() { await client.close(); fake.stop(); },
  };
}

type CheckerHarness = Awaited<ReturnType<typeof createCheckerHarness>>;
async function withCheckerHarness<T>(name: string, fn: (h: CheckerHarness) => Promise<T>): Promise<T> {
  const h = await createCheckerHarness(name);
  try { return await fn(h); } finally { await h.close(); }
}

describe("review runaway caps, deferred cleanup, and lock TOCTOU", () => {
  test("interrupts runaway reviewer twice, stops with checker_runaway, and resumes cleanly to merge", async () => {
    const mergeSha = "d".repeat(40);
    const clock = makeVirtualClock();
    await withDocsScenario(
      "fix-d-pipeline-runaway",
      {
        branch: "feat/fixd-runaway",
        projectId: "proj-fixd",
        mergeSha,
        request: "Update README wording.\n",
        initialCommit: { file: "README.md", content: "docs update for fix d\n", message: "docs update" },
      },
      async ({ s, mergeRunner, mergeCalls }) => {
        injectReviewerTimeout(s.fake, clock, 100, (t) => t.includes("reviewer"));
        const opts = { mergeRunner, waitPollTimeoutMs: 25, checkerNoProgressTimeoutMs: 60, checkerWallTimeoutMs: 120, nowMsFn: clock.now, sleepMsFn: clock.sleep };

        const stopped = await s.run(opts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stage).toBe("review");
        expect(stopped.runStopped?.stopReason).toBe("checker_runaway");
        const reviewerThreads = s.fake.launchedThreads.filter((t) => t.title.includes("reviewer"));
        expect(reviewerThreads).toHaveLength(2);
        expect(stopped.runStopped?.question).toMatch(/Checker 'reviewer' hit runaway cap twice/u);
        expect(stopped.runStopped?.question).toContain(`attempt 2: no-progress cap on thread '${reviewerThreads[1]!.threadId}'`);
        expect(s.fake.interruptedThreads.map((i) => ({ threadId: i.threadId, stop: i.stop }))).toEqual([
          { threadId: reviewerThreads[0]!.threadId, stop: true },
          { threadId: reviewerThreads[1]!.threadId, stop: true },
        ]);
        expect([...s.fake.projects.keys()]).toEqual(["proj-fixd"]);
        expect(mergeCalls()).toBe(0);

        s.fake.clearFaults();
        const resumed = await s.run(opts);
        expect(resumed.status).toBe("completed");
        expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
        expect(mergeCalls()).toBe(1);
        expect(resumed.stopResumptions.map((r) => r.stopReason)).toEqual(["checker_runaway"]);
        expect(s.fake.launchedThreads.filter((t) => t.title.includes("reviewer"))).toHaveLength(3);
      },
    );
  });

  test("preserves failed cleanup project until t3_project_list confirms absence and treats confirmed deletion as terminal", async () => {
    const mergeSha = "d".repeat(40);
    const clock = makeVirtualClock();
    let failedFirstDelete = false;
    await withDocsScenario(
      "fix-d-s5-cleanup-uncertain",
      {
        branch: "feat/fixd-runaway",
        projectId: "proj-fixd",
        mergeSha,
        request: "Update README with deferred capped cleanup.\n",
        initialCommit: { file: "README.md", content: "docs update for fix d\n", message: "docs update" },
      },
      async ({ s, init, mergeRunner, mergeCalls }) => {
        injectReviewerTimeout(s.fake, clock, 50, (t) => t.includes("reviewer") && !t.endsWith("-a2"));
        const reviewerCount = () => s.fake.launchedThreads.filter((t) => t.title.includes("reviewer")).length;

        await withMcpClient(s.fake, async (rawMcp) => {
          const flakyDeleteMcp = interceptClient(rawMcp, (name, args) => {
            if (name === "t3_project_delete" && !failedFirstDelete) {
              const pid = String(args.projectId ?? "");
              if (s.fake.launchedThreads.some((t) => t.projectId === pid && t.title.includes("reviewer"))) {
                failedFirstDelete = true;
                return Promise.reject(new Error("transient delete outage on capped attempt 1"));
              }
            }
            return undefined;
          });

          const stoppedUncertain = await s.run({
            client: flakyDeleteMcp,
            mergeRunner,
            waitPollTimeoutMs: 25,
            checkerNoProgressTimeoutMs: 60,
            checkerWallTimeoutMs: 120,
            nowMsFn: clock.now,
            sleepMsFn: clock.sleep,
          });
          expect(stoppedUncertain.status).toBe("stopped");
          expect(stoppedUncertain.runStopped?.stopReason).toBe("checker_cleanup_uncertain");
          expect(stoppedUncertain.completedStages).not.toContain("review");
          expect(mergeCalls()).toBe(0);
          expect(reviewerCount()).toBe(1);
          expect(s.fake.projects.size).toBe(2);
          const strandedRec = Object.values(replayJournal(init.runPaths.journalPath).state.checkers).find((c) => c.status === "capped")!;
          expect(strandedRec.cleanedUp).toBe(false);
          expect(strandedRec.projectPreserved).toBe(true);
          expect(existsSync(strandedRec.checkoutDir!)).toBe(true);

          const callsBeforeStop2 = s.fake.calls.length;
          const stoppedAgain = await s.run({ client: rawMcp, mergeRunner });
          expect(stoppedAgain.status).toBe("stopped");
          expect(stoppedAgain.runStopped?.stopReason).toBe("checker_cleanup_uncertain");
          expect(mergeCalls()).toBe(0);
          expect(reviewerCount()).toBe(1);
          expect(s.fake.calls.slice(callsBeforeStop2).filter((c) => c.toolName === "t3_project_delete" && c.args.projectId === strandedRec.projectId)).toEqual([]);
          expect(s.fake.projects.has(strandedRec.projectId!)).toBe(true);
          expect(existsSync(strandedRec.checkoutDir!)).toBe(true);

          await rawMcp.callTool("t3_project_delete", { projectId: strandedRec.projectId!, force: true });
          let pListHeld = false;
          const pListStarted = makeDeferred();
          const pListGate = makeDeferred();
          let pStateDuringHeldList: { checkoutExists: boolean; cleanedUp: boolean | undefined; reviewerLaunches: number; merges: number } | undefined;
          const heldListMcp = interceptClient(rawMcp, (name, args) => {
            if (name !== "t3_project_list" || pListHeld) return undefined;
            pListHeld = true;
            return (async () => {
              pListStarted.resolve();
              await pListGate.promise;
              pStateDuringHeldList = {
                checkoutExists: existsSync(strandedRec.checkoutDir!),
                cleanedUp: replayJournal(init.runPaths.journalPath).state.checkers[strandedRec.clientRequestId]?.cleanedUp,
                reviewerLaunches: reviewerCount(),
                merges: mergeCalls(),
              };
              return rawMcp.callTool(name, args);
            })();
          });

          const doneS5Promise = s.run({ client: heldListMcp, mergeRunner });
          await pListStarted.promise;
          await Promise.resolve();
          expect(existsSync(strandedRec.checkoutDir!)).toBe(true);
          expect(replayJournal(init.runPaths.journalPath).state.checkers[strandedRec.clientRequestId]?.cleanedUp).toBe(false);
          expect(reviewerCount()).toBe(1);
          expect(mergeCalls()).toBe(0);
          pListGate.resolve();
          const doneS5 = await doneS5Promise;
          expect(pStateDuringHeldList).toEqual({ checkoutExists: true, cleanedUp: false, reviewerLaunches: 1, merges: 0 });
          expect(existsSync(strandedRec.checkoutDir!)).toBe(false);
          expect(reviewerCount()).toBe(2);
          expect(doneS5.status).toBe("completed");
          expect(mergeCalls()).toBe(1);
          expect([...s.fake.projects.keys()]).toEqual(["proj-fixd"]);
          const cleanedRec = doneS5.checkers[strandedRec.clientRequestId]!;
          expect(cleanedRec.cleanedUp).toBe(true);

          const basePayload = {
            role: cleanedRec.role, briefId: cleanedRec.briefId, briefSha256: cleanedRec.briefSha256,
            requestSha256: cleanedRec.requestSha256 ?? "", baseSha: cleanedRec.baseSha ?? s.baseSha, commitSha: cleanedRec.commitSha,
            clientRequestId: cleanedRec.clientRequestId, projectId: cleanedRec.projectId, checkoutDir: cleanedRec.checkoutDir, modelSelection: cleanedRec.modelSelection,
          };
          appendNextJournalEntry(init.runPaths.journalPath, {
            runId: init.runId, type: "checker_capped", stage: "review", transitionId: `${init.runId}:checker:capped:failed-int-after-delete`,
            payload: { ...basePayload, threadId: cleanedRec.threadId, attempt: 1, capKind: "no_progress", elapsedMs: 60, capMs: 60, interrupted: false, interruptError: "thread already deleted with project", error: "capped" },
          });
          appendNextJournalEntry(init.runPaths.journalPath, {
            runId: init.runId, type: "checker_cleaned_up", stage: "review", transitionId: `${init.runId}:checker:cleaned:terminal`, payload: basePayload,
          });
          const prep = prepareDetachedResume(init.runId, s.stateDir);
          expect(prep.ready).toBe(false);
          expect(prep.state.checkers[cleanedRec.clientRequestId]?.interrupted).toBe(false);
          expect(prep.state.checkers[cleanedRec.clientRequestId]?.cleanedUp).toBe(true);
        });
      },
    );
  });

  test("rejects lock file mutated before preflight and swapped back during orchestrator_capabilities (TOCTOU)", async () => {
    await withPipelineScenario(
      tmpDir,
      "fix-d-toctou-lock",
      { branch: "feat/fixd-toctou", initialCommit: { file: "README.md", content: "toctou\n", message: "toctou" }, projectId: "proj-fixd-toctou" },
      async (s) => {
        const tempLockPath = join(s.caseDir, "toctou-lock.json");
        const goodLockText = readFileSync(defaultLockPath(), "utf8");
        const { lockSha256 } = loadLockFile();
        const mutatedObj = JSON.parse(goodLockText) as Record<string, unknown>;
        ((mutatedObj.roles as Record<string, Record<string, unknown>>).reviewer!).timeoutMs = 123_456;
        writeFileSync(tempLockPath, `${JSON.stringify(mutatedObj, null, 2)}\n`, "utf8");

        const init = s.initRun({ requestBytes: Buffer.from("TOCTOU lock check.\n", "utf8"), lockPath: tempLockPath, mode: "full" });
        appendNextJournalEntry(init.runPaths.journalPath, {
          runId: init.runId,
          type: "transition_completed",
          stage: "preflight",
          transitionId: `${init.runId}:preflight:1`,
          payload: { lockPath: tempLockPath, lockSha256 },
        });
        await withMcpClient(s.fake, async (rawMcp) => {
          const toctouClient = interceptClient(rawMcp, (name) => {
            if (name === "orchestrator_capabilities") writeFileSync(tempLockPath, goodLockText, "utf8");
            return undefined;
          });
          await expect(s.run({ client: toctouClient })).rejects.toThrow(/Lock file digest changed since preflight/u);
        });
      },
    );
  });
});

describe("category general-rule policy and auto-downgrade", () => {
});

describe("checker_no_output repair, fresh-thread retry, and wall/idle boundaries", () => {

  test("reports mixed no_output attempt 1 + capped attempt 2 accurately in CheckerRunawayError", async () => {
    await withCheckerHarness("fixh-1c-r2-mixed", async (h) => {
      const clock = makeVirtualClock(90_000);
      h.injectNoOutput("t3_thread_launch", {
        assistantMessage: "Mixed attempt 1 missed output.",
        match: (args) => String(args.title ?? "").includes("fixh-mixed-noout-then-cap") && !String(args.title ?? "").endsWith("-a2"),
      });
      h.injectNoOutput("t3_thread_send", { assistantMessage: "Mixed attempt 1 repair missed output." });
      h.fake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        remaining: 100,
        match: (args, thread) => {
          if (!(thread?.title.includes("fixh-mixed-noout-then-cap") && thread.title.endsWith("-a2"))) return false;
          clock.advance(Number(args.timeoutMs ?? 25));
          return true;
        },
      });

      const mixedErr = await catchError(() =>
        h.runReviewer("fixh-mixed-noout-then-cap", { waitPollTimeoutMs: 25, noProgressTimeoutMs: 60, wallTimeoutMs: 120, now: clock.now, sleep: clock.sleep }),
      );
      expect(mixedErr).toBeInstanceOf(CheckerRunawayError);
      const reMixed = mixedErr as CheckerRunawayError;
      expect(reMixed.firstAttemptOutcome).toBe("no_output");
      expect(reMixed.firstCapKind).toBeUndefined();
      expect(reMixed.question).toContain("attempt 1: no accepted output");
      expect(reMixed.question).toContain("attempt 1's failed project was preserved for inspection");
      expect(reMixed.question).not.toContain("hit runaway cap twice");
      const mixedRec1 = h.checkerRec(h.cid("fixh-mixed-noout-then-cap"))!;
      expect(h.fake.projects.has(mixedRec1.projectId!)).toBe(true);
    });
  });
});

describe("arbiter ruling forwarding and ID-constrained builder/oracle schemas", () => {
  test("constrains exact IDs and blocker actions in schemas and labels category-downgraded upheld rulings non-mandatory", () => {
    const mixedSchema = getBuilderReplyOutputSchema([
      { id: "B1", severity: "blocker" },
      { id: "B2", severity: "blocker" },
      { id: "N1", severity: "nit" },
    ]);
    expect(JSON.stringify(mixedSchema)).not.toContain('"pattern"');
    const mixedResp = schemaProp(mixedSchema, "responses");
    expect(mixedResp.minItems).toBe(3);
    expect(mixedResp.maxItems).toBe(3);
    const anyOfBranches = schemaAnyOf(mixedResp);
    expect(anyOfBranches.length).toBe(2);
    expect(anyOfBranches[0]!.properties.finding_id!.enum).toEqual(["B1", "B2"]);
    expect(anyOfBranches[0]!.properties.action!.enum).toEqual(["fix", "dispute"]);
    expect(anyOfBranches[1]!.properties.finding_id!.enum).toEqual(["N1"]);
    expect(anyOfBranches[1]!.properties.action!.enum).toEqual(["fix", "dispute", "decline"]);

    const blockerOnlyResp = schemaProp(getBuilderReplyOutputSchema([{ id: "B1 ", severity: "blocker" }]), "responses");
    expect(blockerOnlyResp.minItems).toBe(1);
    expect(blockerOnlyResp.maxItems).toBe(1);
    const blockerOnlyProps = schemaItemProps(blockerOnlyResp);
    expect(blockerOnlyProps.finding_id!.enum).toEqual(["B1 "]);
    expect(blockerOnlyProps.action!.enum).toEqual(["fix", "dispute"]);

    const oracleArbSchema = getKeyOracleArbitrationOutputSchema(["D-1111111111", "D-2222222222 "]);
    expect(JSON.stringify(oracleArbSchema)).not.toContain('"pattern"');
    const oracleRulings = schemaProp(oracleArbSchema, "rulings");
    expect(oracleRulings.minItems).toBe(2);
    expect(oracleRulings.maxItems).toBe(2);
    expect(schemaItemProps(oracleRulings).id!.enum).toEqual(["D-1111111111", "D-2222222222 "]);

    const downgradedFeedback = buildReviewFixFeedback({
      runId: "run-downgrade-test",
      baseSha: "0".repeat(40),
      round: 2,
      headSha: "a".repeat(40),
      reviewOutput: {
        verdict: "CHANGES",
        reviewed_base: "b".repeat(40),
        reviewed_head: "a".repeat(40),
        findings: [
          makeFinding("B3", "blocker", "naming-style", "Prefer explicit name", { file: "app.ts", line: 2 }),
          makeFinding("N1", "nit", "comment-clarity", "Clarify JSDoc comment", { file: "app.ts", line: 1 }),
        ],
      },
      responses: [
        { finding_id: "B3", action: "dispute", reason: "Style preference." },
        { finding_id: "N1", action: "fix", reason: "Will update doc." },
      ],
      disputeResolution: {
        action: "fix",
        fixFindingIds: [],
        rulings: [
          {
            findingId: "B3",
            findingKey: "naming-style:app.ts:2",
            outcome: "upheld",
            decision: "Optional rename.",
            reason: "Downgraded by category policy after repeated naming disputes.",
          } as ArbiterRulingRecord,
        ],
      },
    });
    expect(downgradedFeedback).toBe(
      [
        `Address review round 2 findings on ${"a".repeat(40)}.`,
        "",
        "Agreed findings to fix:",
        "- [N1] (nit) app.ts:1: Clarify JSDoc comment (planned fix: Will update doc.)",
        "",
        "Arbiter-downgraded findings (non-mandatory — fix optional):",
        "- [B3] Arbiter upheld but downgraded to non-mandatory (fix optional): Downgraded by category policy after repeated naming disputes. | Decision: Optional rename.",
      ].join("\n"),
    );
  });
});
