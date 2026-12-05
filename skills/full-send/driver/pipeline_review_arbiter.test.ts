import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFindingKey, findUpheldRulingOnHead } from "./arbiter.ts";
import { assembleBrief } from "./brief.ts";
import { CHECKER_NO_OUTPUT_REPAIR_PROMPT, CheckerRunawayError, runChecker } from "./checker.ts";
import { initializeRun } from "./driver.ts";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server, type FakeT3Server } from "./fake_t3.ts";
import {
  appendNextJournalEntry,
  applyCategoryGeneralRulePolicy,
  parseJournalFile,
  replayJournal,
  type ArbiterRulingRecord,
  type JournalEventType,
} from "./journal.ts";
import { defaultLockPath, loadLockFile } from "./lock.ts";
import { buildReviewFixFeedback, prepareDetachedResume } from "./pipeline.ts";
import { runPreflight } from "./preflight.ts";
import {
  CheckerOutputValidationError,
  getBuilderReplyOutputSchema,
  getKeyOracleArbitrationOutputSchema,
  normalizeCategorySlug,
  validateCheckerOutput,
  type ReviewerOutput,
} from "./schemas.ts";
import { resolveOracleDisagreementsWithArbiter } from "./stages.ts";
import {
  CheckerCapExceededError,
  classifyThreadInspectionIdleState,
  McpClient,
  ThreadStalledError,
  TokenExpiredError,
  WaitAbortedError,
  waitWithStallDetection,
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

const changesReview = (reviewed_base: string, reviewed_head: string, findings: ReadonlyArray<unknown>) => ({
  verdict: "CHANGES" as const,
  reviewed_base,
  reviewed_head,
  findings,
});

const makeArbiterOut = (ruling: "uphold" | "dismiss", agrees_with: "reviewer" | "builder", category: string, decision: string, reason: string) => ({
  ruling,
  agrees_with,
  category,
  precedent_establishes_reading: false,
  precedent_cited: null,
  reversible: true,
  decision,
  reason,
});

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

function makeWallGuard(startMs: number, capMs: number) {
  let nowMs = startMs;
  let pendingCb: (() => void) | undefined;
  const scheduledDelays: number[] = [];
  return {
    now: () => nowMs,
    scheduledDelays,
    scheduleTimer: (cb: () => void, delayMs: number) => {
      scheduledDelays.push(delayMs);
      if (delayMs === capMs) pendingCb = cb;
      return () => { if (pendingCb === cb) pendingCb = undefined; };
    },
    hangUntilCap: <T>() => new Promise<T>(() => { queueMicrotask(() => { nowMs = startMs + capMs; pendingCb?.(); }); }),
  };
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

const truncated2KB = (msg: string): string => `${msg.slice(0, 2048 - Buffer.byteLength("\n...[truncated]", "utf8"))}\n...[truncated]`;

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

const WALL_BASE_OPTS = { untilOutput: true, failFastOnIdleMissingOutput: true, timeoutMs: 10_000 } as const;
const wallRunOpts = (wall: ReturnType<typeof makeWallGuard>, client: ToolCaller) => ({
  client, wallTimeoutMs: 400, noProgressTimeoutMs: 5_000, now: wall.now, scheduleTimer: wall.scheduleTimer,
});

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
  test("validates/normalizes category slugs, handles prototype/exempt slugs, and ignores downgraded upheld rulings", () => {
    expect(normalizeCategorySlug("  GitHub_Rate Limit!! ")).toBe("github-rate-limit");
    const protoPolicy = applyCategoryGeneralRulePolicy({
      priorCounts: {},
      alreadyTriggered: [],
      items: [
        ...["C1", "C2", "C3", "C4"].map((id) => ({ id, category: "constructor", blocking: true, originalSeverity: "blocker" })),
        ...["M1", "M2", "M3", "M4"].map((id) => ({ id, category: "missing-general-rule", blocking: true, originalSeverity: "blocker" })),
      ],
    });
    expect(protoPolicy.counts["constructor"]).toBe(4);
    expect(protoPolicy.newlyTriggered).toEqual([{ category: "constructor", count: 3 }]);
    expect(protoPolicy.downgraded.map((d) => d.findingId)).toEqual(["C4"]);
    expect(protoPolicy.triggeredCategories).toEqual(["constructor"]);

    const { lock: defaultLock } = loadLockFile();
    const baseHex = "a".repeat(40);
    const headHex = "b".repeat(40);
    const rev = (finding: unknown) => changesReview(baseHex, headHex, [finding]);

    expect(() => validateCheckerOutput("reviewer", rev({ id: "F1", severity: "blocker", file: "a.ts", line: 1, summary: "x", claim_challenged: null }))).toThrow(CheckerOutputValidationError);
    expect(() => validateCheckerOutput("reviewer", rev(makeFinding("F1", "blocker", "!!!", "x", { file: "a.ts" })))).toThrow(CheckerOutputValidationError);
    expect(() => validateCheckerOutput("reviewer", rev(makeFinding("F1", "blocker", "a".repeat(65), "x", { file: "a.ts" })))).toThrow(CheckerOutputValidationError);
    expect(() => validateCheckerOutput("integrity_judge", { verdict: "PASS", rulings: [{ flag_id: "T-1", ruling: "KEEP", reason: "ok" }] })).toThrow(CheckerOutputValidationError);
    expect(() =>
      validateCheckerOutput("arbiter", {
        ruling: "dismiss",
        agrees_with: "builder",
        precedent_establishes_reading: false,
        precedent_cited: null,
        reversible: true,
        decision: "keep",
        reason: "ok",
      }),
    ).toThrow(CheckerOutputValidationError);

    expect(validateCheckerOutput("reviewer", rev(makeFinding("F1", "blocker", "  GitHub_Rate Limit  ", "handle 429", { file: "a.ts" }))).findings[0]!.category).toBe("github-rate-limit");
    expect(
      validateCheckerOutput("integrity_judge", {
        verdict: "CHANGES",
        rulings: [{ flag_id: "T-1", ruling: "REPLACE", rule: "R2", category: "GitHub Rate Limit", reason: "check retry", alternative: "Assert exact retry backoff delays." }],
      }).rulings[0]!.category,
    ).toBe("github-rate-limit");
    expect(validateCheckerOutput("arbiter", makeArbiterOut("dismiss", "builder", "GitHub_Rate_Limit", "generalize", "covered")).category).toBe("github-rate-limit");

    const dgFinding = makeFinding("U1", "blocker", "other", "same finding", { file: "a.ts" });
    const upheldRec: ArbiterRulingRecord = {
      round: 1, headSha: headHex, findingId: "U1", findingKey: computeFindingKey(dgFinding), finding: dgFinding,
      builderReason: "dispute", arbiterProvider: defaultLock.roles.arbiter.provider, arbiterModel: defaultLock.roles.arbiter.model,
      arbiterFamily: defaultLock.roles.arbiter.family, builderFamily: defaultLock.roles.builder.family, reviewerFamily: defaultLock.roles.reviewer.family,
      briefId: "b1", briefSha256: "c".repeat(64), clientRequestId: "cid-u1", ruling: "uphold", agreesWith: "reviewer",
      category: "retry-edge", precedentEstablishesReading: false, precedentCited: null, reversible: true, decision: "fix",
      reason: "upheld", outcome: "upheld", recordedSeq: 5, recordedAt: "2026-12-04T00:00:00.000Z",
    };
    expect(findUpheldRulingOnHead(dgFinding, headHex, [upheldRec], [])).toEqual(upheldRec);
    expect(
      findUpheldRulingOnHead(dgFinding, headHex, [upheldRec], [
        { category: "retry-edge", count: 4, stage: "arbiter", round: 1, findingId: "U1", originalSeverity: "uphold", downgradedSeverity: "nit", recordedSeq: 6, recordedAt: "2026-12-04T00:00:00.000Z" },
      ]),
    ).toBeUndefined();
  });

  test("counts findings across integrity and review rounds, triggers general rule at 3, verifies next round, and downgrades 4th blocker", async () => {
    const mergeSha = "e".repeat(40);
    const reviewerBriefs: string[] = [];
    const replyGeneralRuleInstructions: Array<string | undefined> = [];
    const fixFeedbacks: string[] = [];
    let integrityCalls = 0;
    let reviewCalls = 0;
    let fixCalls = 0;

    await withDocsScenario(
      "fix-g-same-outcome-one-rule",
      {
        branch: "feat/fixg-category-rule",
        projectId: "proj-fixg",
        mergeSha,
        request: "Handle GitHub API errors consistently.\n",
        readmeVersions: ["v1", "v2", "v3", "v4"],
        onIntegrity: () => {
          integrityCalls += 1;
          return integrityCalls === 1
            ? { verdict: "CHANGES", rulings: [{ flag_id: "T-0001", ruling: "REPLACE", rule: "R2", category: "GitHub Rate Limit", reason: "Retry test for 429 missing backoff check.", alternative: "Assert exact exponential backoff intervals for 429 retries." }] }
            : { verdict: "PASS", rulings: [{ flag_id: "T-0001", ruling: "KEEP", rule: "R7", category: "test-integrity", reason: "Clean.", alternative: null }] };
        },
        onReviewer: (msg, { base, shas }) => {
          reviewCalls += 1;
          reviewerBriefs.push(msg);
          const rounds: Array<[string, Finding]> = [
            [shas[1]!, makeFinding("RL-2", "blocker", "github_rate_limit", "Secondary 403 rate-limit response unhandled.")],
            [shas[2]!, makeFinding("RL-3", "blocker", "github-rate-limit", "Retry-After header missing on 429.")],
            [shas[3]!, makeFinding("RL-4", "blocker", "GITHUB-RATE-LIMIT", "Another edge-case retry status code.")],
          ];
          const [reviewedHead, finding] = rounds[Math.min(reviewCalls - 1, 2)]!;
          return changesReview(base, reviewedHead, [finding]);
        },
      },
      async ({ s, shas, mergeRunner, mergeCalls }) => {
        const done = await s.run({
          mergeRunner,
          integrityScanner: ({ headSha }) => ({ flags: headSha === shas[0] ? [{ id: "T-0001", summary: "retry test check" }] : [] }),
          requestBuilderReply: (ctx) => {
            replyGeneralRuleInstructions.push(ctx.generalRuleInstruction);
            return { responses: ctx.reviewOutput.findings.map((f) => ({ finding_id: f.id, action: "fix" as const, reason: "Fixing finding." })) };
          },
          fixRunner: (fixCtx) => {
            fixCalls += 1;
            fixFeedbacks.push(fixCtx.feedback);
            return { headSha: shas[fixCalls]!, claims: [`Fix ${fixCalls}`] };
          },
        });

        expect(done.status).toBe("completed");
        expect(done.merge?.mergeCommitSha).toBe(mergeSha);
        expect(mergeCalls()).toBe(1);
        expect(reviewCalls).toBe(3);
        expect(replyGeneralRuleInstructions[0]).toBeUndefined();
        expect(replyGeneralRuleInstructions[1]).toContain("'github-rate-limit'");
        expect(replyGeneralRuleInstructions[1]).toContain("ONE general rule");
        expect(replyGeneralRuleInstructions[1]).toContain("one code path and one test");
        expect(fixFeedbacks[2]).toContain("'github-rate-limit'");
        expect(fixFeedbacks[2]).toContain("ONE general rule");
        expect(fixFeedbacks[2]).toContain("one code path and one test");
        expect(reviewerBriefs[0]).not.toContain("### General Rule Verification (Required)");
        expect(reviewerBriefs[1]).not.toContain("### General Rule Verification (Required)");
        expect(reviewerBriefs[2]).toContain("### General Rule Verification (Required)");
        expect(reviewerBriefs[2]).toContain("`github-rate-limit`");
        expect(reviewerBriefs[2]).toContain("Verify that the code implements ONE general rule (one code path and one test)");
        expect(reviewerBriefs[2]).toContain("missing-general-rule");
        expect(done.categoryFindingCounts["github-rate-limit"]).toBe(4);
        expect(done.generalRuleCategories).toEqual(["github-rate-limit"]);
        expect(done.downgradedFindings).toHaveLength(1);
        expect(done.downgradedFindings[0]).toMatchObject({
          category: "github-rate-limit", count: 4, stage: "review", round: 3, findingId: "RL-4", originalSeverity: "blocker", downgradedSeverity: "nit",
        });
        expect(done.reviewLoop?.approved?.clearedByCategoryDowngrade).toBe(true);
        expect(done.reviewLoop?.approved?.downgradedFindingIds).toEqual(["RL-4"]);
      },
    );
  });

  test("prevents premature approval on 3 nits + 1 downgraded blocker and never downgrades missing-general-rule blockers", async () => {
    let skipReviewCalls = 0;
    let skipFixCalls = 0;
    const skipFixFeedbacks: string[] = [];

    await withDocsScenario(
      "fix-g-skip-blocked",
      {
        branch: "feat/fixg-skip",
        projectId: "proj-fixg-skip",
        mergeSha: "e".repeat(40),
        request: "Handle retry errors with one general rule.\n",
        readmeVersions: ["v1", "v2", "v3"],
        onReviewer: (_msg, { base, shas }) => {
          skipReviewCalls += 1;
          return skipReviewCalls === 1
            ? changesReview(base, shas[0]!, [
                makeFinding("S1", "nit", "retry-edge", "case 1"),
                makeFinding("S2", "nit", "retry-edge", "case 2"),
                makeFinding("S3", "nit", "retry-edge", "case 3"),
                makeFinding("S4", "blocker", "retry-edge", "case 4"),
              ])
            : changesReview(base, skipReviewCalls === 2 ? shas[1]! : shas[2]!, [
                makeFinding(`S-DG-${skipReviewCalls}`, "blocker", "retry-edge", "extra edge"),
                makeFinding(`S-SKIP-${skipReviewCalls}-A`, "blocker", "missing-general-rule", "Builder skipped general rule (A)."),
                makeFinding(`S-SKIP-${skipReviewCalls}-B`, "blocker", "missing-general-rule", "Builder skipped general rule (B)."),
                makeFinding(`S-SKIP-${skipReviewCalls}-C`, "blocker", "missing-general-rule", "Builder skipped general rule (C)."),
              ]);
        },
      },
      async ({ s, shas, mergeRunner, mergeCalls }) => {
        const skipStopped = await s.run({
          mergeRunner,
          requestBuilderReply: (ctx) => ({
            responses: ctx.reviewOutput.findings.map((f) => ({
              finding_id: f.id,
              action: f.severity === "nit" ? ("decline" as const) : ("fix" as const),
              reason: f.severity === "nit" ? "Auto-downgraded nit." : "Fixing.",
            })),
          }),
          fixRunner: (fixCtx) => {
            skipFixCalls += 1;
            skipFixFeedbacks.push(fixCtx.feedback);
            return { headSha: shas[skipFixCalls]!, claims: [`SkipFix ${skipFixCalls}`] };
          },
        });

        expect(skipStopped.status).toBe("stopped");
        expect(skipStopped.runStopped?.stopReason).toBe("review_round_limit_reached");
        expect(mergeCalls()).toBe(0);
        expect(skipReviewCalls).toBe(3);
        expect(skipFixFeedbacks[0]).toContain("'retry-edge'");
        expect(skipFixFeedbacks[0]).toContain("one code path and one test");
        expect(skipStopped.downgradedFindings.map((d) => d.findingId)).toEqual(["S4", "S-DG-2", "S-DG-3"]);
      },
    );
  });

  test("blocks round-1 APPROVE with 3 nits in one category until general-rule fix and round-2 verification", async () => {
    let approveNitReviews = 0;
    let approveNitFixes = 0;
    const approveNitFeedbacks: string[] = [];
    const approveNitBriefs: string[] = [];

    await withDocsScenario(
      "fix-g-approve-3nits",
      {
        branch: "feat/fixg-nits",
        projectId: "proj-fixg-nits",
        mergeSha: "e".repeat(40),
        request: "Clean up error handling.\n",
        readmeVersions: ["v1", "v2"],
        keyReason: "Docs-only.",
        onReviewer: (msg, { base, shas }) => {
          approveNitReviews += 1;
          approveNitBriefs.push(msg);
          return approveNitReviews === 1
            ? {
                verdict: "APPROVE",
                reviewed_base: base,
                reviewed_head: shas[0]!,
                findings: [makeFinding("N1", "nit", "nit-cat", "n1"), makeFinding("N2", "nit", "nit-cat", "n2"), makeFinding("N3", "nit", "nit-cat", "n3")],
              }
            : approveReviewOut(base, shas[1]!);
        },
      },
      async ({ s, shas }) => {
        const nitDone = await s.run({
          requestBuilderReply: (ctx) => ({
            responses: ctx.reviewOutput.findings.map((f) => ({ finding_id: f.id, action: "decline" as const, reason: "Nit." })),
          }),
          fixRunner: (fixCtx) => {
            approveNitFixes += 1;
            approveNitFeedbacks.push(fixCtx.feedback);
            return { headSha: shas[1]!, claims: ["General rule applied"] };
          },
        });

        expect(nitDone.status).toBe("completed");
        expect(approveNitReviews).toBe(2);
        expect(approveNitFixes).toBe(1);
        expect(approveNitFeedbacks[0]).toContain("'nit-cat'");
        expect(approveNitFeedbacks[0]).toContain("one code path and one test");
        expect(approveNitBriefs[1]).toContain("### General Rule Verification (Required)");
        expect(approveNitBriefs[1]).toContain("`nit-cat`");
        expect(approveNitBriefs[1]).toContain("Verify that the code implements ONE general rule (one code path and one test)");
      },
    );
  });
});

describe("checker_no_output repair, fresh-thread retry, and wall/idle boundaries", () => {
  const longLaunchAssistantMsg = `Launch-turn prose without submit: ${"L".repeat(3500)} LAUNCH_END`;
  const longAssistantMsg = `Repair-turn prose without submit: ${"M".repeat(3500)} REPAIR_END`;
  const schemaErrFromT3 = "Output did not match schema: /findings/0/category must be string   \n";

  test("sends 1 repair turn with verbatim T3 schema rejection error (preserving trailing whitespace)", async () => {
    await withCheckerHarness("fixh-1a-repair-ok", async (h) => {
      h.injectNoOutput("t3_thread_launch", {
        submissions: [
          {
            status: "completed",
            output: { verdict: "APPROVE" },
            toolOutput: { content: [{ type: "text", text: JSON.stringify({ code: "invalid_request", message: schemaErrFromT3 }) }] },
          },
        ],
        assistantMessage: "I tried submitting but T3 rejected my JSON.",
      });
      h.fake.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "completed" });

      const repairedRes = await h.runReviewer("fixh-repair-ok");
      expect(repairedRes.clientRequestId).toBe(h.cid("fixh-repair-ok"));
      expect(repairedRes.output).toEqual(h.validReviewerOut);
      const repairSends = h.threadSends();
      expect(repairSends).toHaveLength(1);
      expect(repairSends[0]!.args.threadId).toBe(repairedRes.threadId);
      expect(repairSends[0]!.args.message).toBe(
        `${CHECKER_NO_OUTPUT_REPAIR_PROMPT}\n\nRejected submission validation error:\n<<<\n${schemaErrFromT3}\n>>>`,
      );
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("accepts valid T3 output receipt on interrupted terminal status without repair", async () => {
    await withCheckerHarness("fixh-1a-r2-interrupted", async (h) => {
      h.fake.injectFault("t3_thread_wait", { kind: "invalid_output", status: "interrupted", output: h.validReviewerOut });
      const res = await h.runReviewer("fixh-interrupted-receipt");
      expect(res.output).toEqual(h.validReviewerOut);
      expect(h.threadSends().length).toBe(0);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("recovers committed repair runId after ambiguous 502 drop without duplicate send or retry", async () => {
    await withCheckerHarness("fixh-1a-r2b-ambig-repair", async (h) => {
      h.injectNoOutput("t3_thread_launch", { assistantMessage: "Initial turn ended without output." });
      h.fake.injectFault("t3_thread_send", { kind: "drop_after_send", status: 502, message: "dropped reply after repair committed" });
      const res = await h.runReviewer("fixh-ambig-repair-send");
      const expectedCid = h.cid("fixh-ambig-repair-send");
      expect(res.clientRequestId).toBe(expectedCid);
      expect(res.output).toEqual(h.validReviewerOut);
      expect(h.fake.launchedThreads.length).toBe(1);
      const sends = h.threadSends();
      expect(sends).toHaveLength(1);
      expect(sends[0]!.args.clientRequestId).toBe(`${expectedCid}:no-output-repair`);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("recovers committed repair across MCP session reauth with zero duplicate send", async () => {
    await withCheckerHarness("fixh-1a-r3a-cross-session", async (h) => {
      h.injectNoOutput("t3_thread_launch", { assistantMessage: "Initial turn ended without output before reauth." });
      const dropClient = interceptClient(
        h.client,
        (name, args, hooks) =>
          name !== "t3_thread_send"
            ? undefined
            : h.client.callTool(name, args, hooks).then(() => {
                throw new TokenExpiredError("MCP token expired before repair reply arrived", { rpcName: "t3_thread_send" });
              }),
        true,
      );

      const crossErr = await catchError(() => h.runReviewer("fixh-cross-session-repair", { client: dropClient }));
      expect(crossErr).toBeInstanceOf(TokenExpiredError);
      const crossCid = h.cid("fixh-cross-session-repair");
      const preRec = h.checkerRec(crossCid)!;
      expect(preRec.repairDispatched).toBe(true);
      expect(preRec.repairClientRequestId).toBe(`${crossCid}:no-output-repair`);
      expect(preRec.repairRunId).toBeUndefined();

      await withMcpClient(h.fake, async (freshClient) => {
        const crossRes = await h.runReviewer("fixh-cross-session-repair", { client: freshClient });
        expect(crossRes.clientRequestId).toBe(crossCid);
        expect(crossRes.output).toEqual(h.validReviewerOut);
      });
      const sends = h.threadSends();
      expect(sends).toHaveLength(1);
      expect(sends[0]!.args.clientRequestId).toBe(`${crossCid}:no-output-repair`);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("refuses duplicate repair send when earlier session send is still in flight until delivery lands", async () => {
    await withCheckerHarness("fixh-1a-r3a2-inflight", async (h) => {
      h.injectNoOutput("t3_thread_launch", { assistantMessage: "Initial turn ended without output before in-flight repair." });
      let deferredSendArgs: Record<string, unknown> | undefined;
      const inFlightClient = interceptClient(
        h.client,
        (name, args, hooks) => {
          if (name !== "t3_thread_send") return undefined;
          hooks?.onBeforeForward?.();
          deferredSendArgs = structuredClone(args);
          return Promise.reject(new TokenExpiredError("reauth needed while repair send still in flight", { rpcName: "t3_thread_send" }));
        },
        true,
      );

      const err1 = await catchError(() => h.runReviewer("fixh-inflight-reauth-repair", { client: inFlightClient }));
      expect(err1).toBeInstanceOf(TokenExpiredError);
      expect(deferredSendArgs).toBeDefined();

      const err2 = await withMcpClient(h.fake, (c) => catchError(() => h.runReviewer("fixh-inflight-reauth-repair", { client: c })));
      expect(err2).toBeInstanceOf(ThreadStalledError);
      expect(h.threadSends().length).toBe(0);

      await h.client.callTool("t3_thread_send", deferredSendArgs!);
      const res = await withMcpClient(h.fake, (c) => h.runReviewer("fixh-inflight-reauth-repair", { client: c }));
      expect(res.output).toEqual(h.validReviewerOut);
      expect(h.threadSends().length).toBe(1);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("enforces abort before forwarding repair and leaves attempt resumable if final diagnostic read aborts", async () => {
    await withCheckerHarness("fixh-1a-r3b-abort", async (h) => {
      h.injectNoOutput("t3_thread_launch", { assistantMessage: "Turn ended without output before init abort." });
      const initAbortCtrl = new AbortController();
      const delayedInitClient = interceptClient(
        h.client,
        (name, args, hooks) => {
          if (name === "t3_thread_send") initAbortCtrl.abort();
          hooks?.onBeforeForward?.();
          return h.client.callTool(name, args);
        },
        true,
      );

      const initAbortErr = await catchError(() =>
        h.runReviewer("fixh-before-forward-abort", { client: delayedInitClient, signal: initAbortCtrl.signal }),
      );
      expect(initAbortErr).toBeInstanceOf(WaitAbortedError);
      expect(h.threadSends().length).toBe(0);
      const cid1 = h.cid("fixh-before-forward-abort");
      expect(h.checkerRec(cid1)!.repairDispatched).toBe(false);

      h.injectNoOutput("t3_thread_send", { assistantMessage: "Repair also missed output." });
      const finalDiagAbortCtrl = new AbortController();
      let seenRepairSend = false;
      const finalDiagAbortClient = interceptClient(h.client, (name, args) => {
        if (name === "t3_thread_send") seenRepairSend = true;
        if (seenRepairSend && name === "t3_thread_read" && args.view === "messages") finalDiagAbortCtrl.abort();
        return undefined;
      });
      const finalDiagAbortErr = await catchError(() =>
        h.runReviewer("fixh-before-forward-abort", { client: finalDiagAbortClient, signal: finalDiagAbortCtrl.signal }),
      );
      expect(finalDiagAbortErr).toBeInstanceOf(WaitAbortedError);
      const afterAbortRec = h.checkerRec(cid1)!;
      expect(afterAbortRec.status).toBe("started");
      expect(afterAbortRec.repairRunId).toBeTruthy();

      const done = await h.runReviewer("fixh-before-forward-abort");
      expect(done.clientRequestId).toBe(`${cid1}:cap-retry-2`);
      expect(done.output).toEqual(h.validReviewerOut);
      const failedRec = h.checkerRec(cid1)!;
      expect(failedRec.status).toBe("no_output");
      expect(h.fake.projects.has(failedRec.projectId!)).toBe(true);
    });
  });

  test("raises no_progress cap when post-timeout inspection shows a running continuation", async () => {
    let contNow = 70_000;
    let contPoll = 0;
    const contClient: ToolCaller = {
      async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
        if (name === "t3_thread_wait") {
          contPoll += 1;
          contNow += 120;
          const isCont = args.untilOutput === false;
          return { threadId: "t-cont", runId: isCont ? "run-cont-2" : "run-cont-1", status: isCont ? "running" : "completed", timedOut: true, output: null } as unknown as T;
        }
        const active = contPoll > 2;
        const runId = active ? "run-cont-2" : "run-cont-1";
        const status = active ? "running" : "completed";
        return {
          thread: { threadId: "t-cont", status, activeRunId: active ? runId : null, latestRunId: runId, itemCount: 2, pendingRequestCount: 0 },
          recentRuns: [{ runId, status }],
        } as unknown as T;
      },
    };
    const contErr = await catchError(() =>
      waitWithStallDetection(contClient, { ...WALL_BASE_OPTS, threadId: "t-cont", runId: "run-cont-1", pollCapMs: 50, noProgressTimeoutMs: 100, wallTimeoutMs: 1_000, now: () => contNow }),
    );
    expect(contErr).toBeInstanceOf(CheckerCapExceededError);
    expect((contErr as CheckerCapExceededError).capKind).toBe("no_progress");
  });

  test("treats failed or status-less inspection as unknown rather than idle", async () => {
    expect(classifyThreadInspectionIdleState({ inspected: false, pendingRequestCount: 0 })).toBe("unknown");
    expect(classifyThreadInspectionIdleState({ inspected: true, pendingRequestCount: 0 })).toBe("unknown");
    expect(classifyThreadInspectionIdleState({ inspected: true, pendingRequestCount: 0, activeRunId: "r-active", threadStatus: "completed" })).toBe("active");
    expect(classifyThreadInspectionIdleState({ inspected: true, pendingRequestCount: 0, threadStatus: "completed" })).toBe("idle");

    const synErr = await catchError(() =>
      waitWithStallDetection(
        {
          async callTool<T = Record<string, unknown>>(name: string): Promise<T> {
            if (name === "t3_thread_wait") return { threadId: "t-fi-syn", runId: "r-fi-syn", status: "completed", timedOut: true, output: null } as unknown as T;
            throw new Error("transient t3_thread_read failure");
          },
        },
        { ...WALL_BASE_OPTS, threadId: "t-fi-syn", runId: "r-fi-syn", pollCapMs: 50, pollBackoffMs: 0, sleep: async () => undefined },
      ),
    );
    expect(synErr).toBeInstanceOf(ThreadStalledError);
    expect((synErr as ThreadStalledError).stopReason).toBe("wait_timeout");
    expect((synErr as ThreadStalledError).idleMissingOutput).toBe(false);

    await withCheckerHarness("fixh-1a-r3c2-unknown-not-idle", async (h) => {
      let failInspNow = 10_000;
      let failInspPoll = 0;
      const failInspRes = await waitWithStallDetection(
        {
          async callTool<T = Record<string, unknown>>(name: string): Promise<T> {
            if (name === "t3_thread_wait") {
              failInspPoll += 1;
              failInspNow += 50;
              return (failInspPoll === 1
                ? { threadId: "t-fi", runId: "r-fi", status: "completed", timedOut: true, output: null }
                : { threadId: "t-fi", runId: "r-fi", status: "completed", timedOut: false, output: h.validReviewerOut }) as unknown as T;
            }
            throw new Error("transient t3_thread_read failure");
          },
        },
        { ...WALL_BASE_OPTS, threadId: "t-fi", runId: "r-fi", pollCapMs: 50, pollBackoffMs: 0, now: () => failInspNow, sleep: async () => undefined },
      );
      expect(failInspPoll).toBe(2);
      expect(failInspRes.output).toEqual(h.validReviewerOut);

      const slClient = interceptClient(h.client, (name, args) => {
        if (name === "t3_thread_wait") return Promise.resolve({ threadId: String(args.threadId), runId: String(args.runId ?? "r-sl"), timedOut: false, output: null });
        if (name === "t3_thread_read") return Promise.resolve({ thread: { threadId: String(args.threadId), pendingRequestCount: 0 } });
        return undefined;
      });
      const slErr = await catchError(() => h.runReviewer("fixh-statusless-wait-reply", { client: slClient }));
      expect(slErr).toBeInstanceOf(ThreadStalledError);
      expect((slErr as ThreadStalledError).idleMissingOutput).toBe(false);
      expect(h.threadSends().length).toBe(0);
    });
  });

  test("preserves dispatch lastProgressAtMs on first baselinePending poll", async () => {
    let bpNow = 80_000;
    const bpProgressEvents: Array<{ itemCount: number; observedAtMs: number }> = [];
    const bpErr = await catchError(() =>
      waitWithStallDetection(
        {
          async callTool<T = Record<string, unknown>>(name: string): Promise<T> {
            if (name === "t3_thread_wait") {
              bpNow += 60;
              return { threadId: "t-bp", runId: "run-repair", status: "running", timedOut: true, output: null } as unknown as T;
            }
            return {
              thread: { threadId: "t-bp", status: "running", activeRunId: "run-repair", latestRunId: "run-repair", itemCount: 7, pendingRequestCount: 0 },
              recentRuns: [{ runId: "run-repair", status: "running" }],
            } as unknown as T;
          },
        },
        {
          ...WALL_BASE_OPTS,
          threadId: "t-bp",
          runId: "run-repair",
          pollCapMs: 60,
          noProgressTimeoutMs: 100,
          wallTimeoutMs: 1_000,
          initialWaitStartMs: 80_000,
          initialLastProgressAtMs: 80_000,
          baselinePending: true,
          onProgress: (info) => bpProgressEvents.push(info),
          now: () => bpNow,
        },
      ),
    );
    expect(bpErr).toBeInstanceOf(CheckerCapExceededError);
    expect((bpErr as CheckerCapExceededError).capKind).toBe("no_progress");
    expect(bpProgressEvents).toEqual([{ itemCount: 7, observedAtMs: 80_000 }]);
  });

  test("bounds held-open repair baseline read by exact wall cap and persists repairBaselinePending", async () => {
    await withCheckerHarness("fixh-1a-r3d2-wall-baseline", async (h) => {
      h.injectNoOutput("t3_thread_launch", {
        assistantMessage: "No output before wall-bounded baseline read.",
        match: (args) => !String(args.title ?? "").endsWith("-a2"),
      });
      const wall = makeWallGuard(100_000, 400);
      let repairSent = false;
      let baselineHung = false;
      const wbClient = interceptClient(h.client, (name) => {
        if (name === "t3_thread_send") repairSent = true;
        if (repairSent && !baselineHung && name === "t3_thread_read") {
          baselineHung = true;
          return wall.hangUntilCap();
        }
        return undefined;
      });

      const res = await h.runReviewer("fixh-wall-baseline-read", wallRunOpts(wall, wbClient));
      expect(baselineHung).toBe(true);
      expect(wall.scheduledDelays).toContain(400);
      const cid1 = h.cid("fixh-wall-baseline-read");
      expect(res.clientRequestId).toBe(`${cid1}:cap-retry-2`);
      expect(res.output).toEqual(h.validReviewerOut);
      const rec1 = h.checkerRec(cid1)!;
      expect(rec1.status).toBe("capped");
      expect(rec1.capKind).toBe("wall_timeout");
      expect(rec1.capLimitMs).toBe(400);
      expect(rec1.capElapsedMs).toBe(400);
      expect(rec1.repairBaselinePending).toBe(true);
      expect(h.fake.interruptedThreads.map((i) => i.threadId)).toEqual([rec1.threadId!]);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("bounds post-repair diagnostic assistant-message read by remaining wall cap", async () => {
    await withCheckerHarness("fixh-1a-r3d3-wall-post-diag", async (h) => {
      h.injectNoOutput("t3_thread_launch", { assistantMessage: "Initial miss.", match: (args) => !String(args.title ?? "").endsWith("-a2") });
      h.injectNoOutput("t3_thread_send", { assistantMessage: "Repair miss." });
      const wall = makeWallGuard(200_000, 400);
      let repairSent = false;
      let baselineDone = false;
      let diagHung = false;
      const wdClient = interceptClient(h.client, (name, args) => {
        if (name === "t3_thread_send") repairSent = true;
        if (repairSent && name === "t3_thread_read" && args.view === "messages") {
          if (!baselineDone) {
            baselineDone = true;
            return undefined;
          }
          if (!diagHung) {
            diagHung = true;
            return wall.hangUntilCap();
          }
        }
        return undefined;
      });

      const res = await h.runReviewer("fixh-wall-post-repair-diag", wallRunOpts(wall, wdClient));
      expect(diagHung).toBe(true);
      const cid1 = h.cid("fixh-wall-post-repair-diag");
      expect(res.clientRequestId).toBe(`${cid1}:cap-retry-2`);
      expect(res.output).toEqual(h.validReviewerOut);
      const rec1 = h.checkerRec(cid1)!;
      expect(rec1.status).toBe("capped");
      expect(rec1.capKind).toBe("wall_timeout");
      expect(h.fake.interruptedThreads.map((i) => i.threadId)).toEqual([rec1.threadId!]);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("bounds outer failure-handler diagnostic read by remaining stage wall budget", async () => {
    await withCheckerHarness("fixh-1a-r3d4-outer-diag", async (h) => {
      const wall = makeWallGuard(300_000, 400);
      let waitFailed = false;
      let diagHung = false;
      const ofClient = interceptClient(h.client, (name) => {
        if (name === "t3_thread_wait" && !waitFailed) {
          waitFailed = true;
          return Promise.reject(new Error("Simulated permanent provider error before outer diagnostic read"));
        }
        if (waitFailed && !diagHung && name === "t3_thread_read") {
          diagHung = true;
          return wall.hangUntilCap();
        }
        return undefined;
      });

      const res = await h.runReviewer("fixh-outer-fail-diag-wall", wallRunOpts(wall, ofClient));
      expect(diagHung).toBe(true);
      const cid1 = h.cid("fixh-outer-fail-diag-wall");
      expect(res.clientRequestId).toBe(`${cid1}:cap-retry-2`);
      expect(res.output).toEqual(h.validReviewerOut);
      const rec1 = h.checkerRec(cid1)!;
      expect(rec1.status).toBe("capped");
      expect(rec1.capKind).toBe("wall_timeout");
      expect(h.fake.interruptedThreads.map((i) => i.threadId)).toEqual([rec1.threadId!]);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("fetches with untilOutput=false on completed idle no-progress deadline and enters repair", async () => {
    await withCheckerHarness("fixh-1a-r2c-deadline-no-output", async (h) => {
      h.injectNoOutput("t3_thread_launch", { assistantMessage: "Deadline turn ended without output." });
      let dlNow = 50_000;
      const dlWaitUntilOutputs: boolean[] = [];
      let firstWaitDone = false;
      const dlClient = interceptClient(h.client, (name, args) => {
        if (name !== "t3_thread_wait" || firstWaitDone) return undefined;
        dlWaitUntilOutputs.push(Boolean(args.untilOutput));
        if (args.untilOutput === true) {
          dlNow += 120;
          return Promise.resolve({ threadId: String(args.threadId), runId: String(args.runId ?? "run-1"), status: "completed", timedOut: true, output: null });
        }
        firstWaitDone = true;
        return Promise.resolve({ threadId: String(args.threadId), runId: String(args.runId ?? "run-1"), status: "completed", timedOut: false, output: null });
      });

      const dlRes = await h.runReviewer("fixh-deadline-completed-no-output", {
        client: dlClient,
        waitPollTimeoutMs: 50,
        noProgressTimeoutMs: 100,
        wallTimeoutMs: 1_000,
        now: () => dlNow,
      });
      expect(dlWaitUntilOutputs).toEqual([true, true, false]);
      expect(h.fake.launchedThreads).toHaveLength(1);
      const repairSends = h.threadSends();
      expect(repairSends).toHaveLength(1);
      expect(repairSends[0]!.args.threadId).toBe(h.fake.launchedThreads[0]!.threadId);
      expect(repairSends[0]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
      expect(dlRes.clientRequestId).toBe(h.cid("fixh-deadline-completed-no-output"));
      expect(dlRes.output).toEqual(h.validReviewerOut);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("preserves failed attempt-1 project with <=2KB assistant message and completes on fresh attempt-2 retry", async () => {
    await withCheckerHarness("fixh-1b-retry-ok", async (h) => {
      const expectedTruncated = truncated2KB(longAssistantMsg);
      h.injectNoOutput("t3_thread_launch", { assistantMessage: longLaunchAssistantMsg, match: (args) => !String(args.title ?? "").endsWith("-a2") });
      h.injectNoOutput("t3_thread_send", { assistantMessage: longAssistantMsg });

      const retryOkRes = await h.runReviewer("fixh-retry-ok");
      const cid1b = h.cid("fixh-retry-ok");
      expect(h.fake.launchedThreads).toHaveLength(2);
      const sends1b = h.threadSends();
      expect(sends1b).toHaveLength(1);
      expect(sends1b[0]!.args.threadId).toBe(h.fake.launchedThreads[0]!.threadId);
      expect(sends1b[0]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
      expect(retryOkRes.clientRequestId).toBe(`${cid1b}:cap-retry-2`);
      expect(retryOkRes.output).toEqual(h.validReviewerOut);

      const attempt1Rec = h.checkerRec(cid1b)!;
      const attempt2Rec = h.checkerRec(`${cid1b}:cap-retry-2`)!;
      expect(attempt1Rec.status).toBe("no_output");
      expect(attempt1Rec.projectPreserved).toBe(true);
      expect(attempt1Rec.cleanedUp).toBe(false);
      expect(h.fake.projects.has(attempt1Rec.projectId!)).toBe(true);
      expect(existsSync(attempt1Rec.checkoutDir!)).toBe(true);
      expect(attempt1Rec.lastAssistantMessage).toBe(expectedTruncated);
      expect(Buffer.byteLength(attempt1Rec.lastAssistantMessage!, "utf8")).toBeLessThanOrEqual(2048);
      expect(attempt2Rec.status).toBe("completed");
      expect(attempt2Rec.cleanedUp).toBe(true);
      expect(h.fake.projects.has(attempt2Rec.projectId!)).toBe(false);
    });
  });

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

  test("stops pipeline with checker_no_output after two failed attempts, preserves both projects, and resumes cleanly to merge", async () => {
    let keyWriterBLaunches = 0;
    await withDocsScenario(
      "fix-h-pipeline-no-output",
      {
        branch: "feat/fix-h",
        projectId: "proj-fix-h",
        mergeSha: "d".repeat(40),
        request: "Update README wording.\n",
        repoSlug: "BrettHamlin/test-repo",
        initialCommit: { file: "app.ts", content: "export const ok = true;\n", message: "initial change" },
        keyReason: "Docs-only change.",
        fallback: { status: "ready" },
      },
      async ({ s, init, mergeRunner, mergeCalls }) => {
        s.fake.injectFault("t3_thread_launch", {
          kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: longLaunchAssistantMsg,
          match: (args) => { const isB = String(args.title ?? "").includes("key_writer_b"); if (isB) keyWriterBLaunches += 1; return isB; },
        });
        s.fake.injectFault("t3_thread_send", {
          kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: longAssistantMsg,
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_b")),
        });
        const commonOpts = { mergeRunner, buildRunner: () => ({ headSha: s.headSha, branch: "feat/fix-h", claims: ["Updated README wording"] }) };

        const stopped = await s.run(commonOpts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("checker_no_output");
        expect(mergeCalls()).toBe(0);
        expect(keyWriterBLaunches).toBe(2);

        const expectedTruncPipe = truncated2KB(longAssistantMsg);
        const bThreads = s.fake.launchedThreads.filter((t) => t.title.includes("key_writer_b"));
        expect(bThreads).toHaveLength(2);
        const repairSendsB = s.fake.calls.filter(
          (c) => c.toolName === "t3_thread_send" && String(c.args.clientRequestId ?? "").includes(":no-output-repair"),
        );
        expect(repairSendsB).toHaveLength(2);
        expect(repairSendsB.map((c) => c.args.threadId)).toEqual([bThreads[0]!.threadId, bThreads[1]!.threadId]);
        expect(repairSendsB[0]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
        expect(repairSendsB[1]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
        const bCid1 = `fullsend:${init.runId}:key:key_writer_b:${s.baseSha}`;
        expect(stopped.runStopped?.checkerClientRequestId).toBe(bCid1);
        const bCid2 = `${bCid1}:cap-retry-2`;
        expect(repairSendsB.map((c) => c.args.clientRequestId)).toEqual([`${bCid1}:no-output-repair`, `${bCid2}:no-output-repair`]);

        const recB1 = stopped.checkers[bCid1]!;
        const recB2 = stopped.checkers[bCid2]!;
        expect(recB1.status).toBe("no_output");
        expect(recB2.status).toBe("no_output");
        expect(recB1.threadId).toBe(bThreads[0]!.threadId);
        expect(recB2.threadId).toBe(bThreads[1]!.threadId);
        expect(recB1.projectPreserved).toBe(true);
        expect(recB2.projectPreserved).toBe(true);
        expect(s.fake.projects.has(recB1.projectId!)).toBe(true);
        expect(s.fake.projects.has(recB2.projectId!)).toBe(true);
        expect(recB1.lastAssistantMessage).toBe(expectedTruncPipe);
        expect(recB2.lastAssistantMessage).toBe(expectedTruncPipe);

        const entries = parseJournalFile(init.runPaths.journalPath).entries;
        const expectedAttemptEvents: JournalEventType[] = [
          "checker_prepared", "checker_prepared", "checker_progress", "checker_started",
          "checker_no_output_repair_requested", "checker_no_output_repair_requested", "checker_no_output_repair_requested",
          "checker_transcript_scanned", "checker_no_output",
        ];
        expect(entries.filter((e) => e.transitionId === bCid1).map((e) => e.type)).toEqual(expectedAttemptEvents);
        expect(entries.filter((e) => e.transitionId === bCid2).map((e) => e.type)).toEqual(expectedAttemptEvents);
        const seqOf = (tid: string, type: JournalEventType) => entries.find((e) => e.transitionId === tid && e.type === type)!.seq;
        expect(seqOf(bCid1, "checker_started")).toBeLessThan(seqOf(bCid1, "checker_no_output_repair_requested"));
        expect(seqOf(bCid1, "checker_no_output_repair_requested")).toBeLessThan(seqOf(bCid1, "checker_no_output"));
        expect(seqOf(bCid1, "checker_no_output")).toBeLessThan(seqOf(bCid2, "checker_started"));
        expect(seqOf(bCid2, "checker_started")).toBeLessThan(seqOf(bCid2, "checker_no_output_repair_requested"));
        expect(seqOf(bCid2, "checker_no_output_repair_requested")).toBeLessThan(seqOf(bCid2, "checker_no_output"));

        const resumed = await s.run(commonOpts);
        expect(resumed.status).toBe("completed");
        expect(resumed.stopResumptions.map((r) => r.stopReason)).toEqual(["checker_no_output"]);
        expect(resumed.checkers[`${bCid1}:resumed-1`]?.status).toBe("completed");
        expect(resumed.checkers[`${bCid1}:resumed-1`]?.cleanedUp).toBe(true);
        expect(mergeCalls()).toBe(1);
        expect(s.fake.projects.has(recB1.projectId!)).toBe(true);
        expect(s.fake.projects.has(recB2.projectId!)).toBe(true);
      },
    );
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

  test("forwards upheld/dismissed arbiter rulings to review fix prompt and wires constrained schemas live", async () => {
    let currentHead = "";
    let reviewCalls = 0;
    const seenReplySchemas: Array<Record<string, unknown>> = [];
    const seenFixFeedbacks: string[] = [];
    const seenOracleArbSchemas: Array<Record<string, unknown>> = [];
    let ref!: PipelineScenario;

    await withPipelineScenario(
      tmpDir,
      "fb3-py2-review-arbiter",
      {
        branch: "feat/fb3-py2",
        initialCommit: { file: "app.ts", content: "export function f(x: string) { return x[0]; }\n", message: "initial impl" },
        projectId: "proj-fb3-py2",
        mergeSha: "d".repeat(40),
        fakeT3: {
          outputHandler: (args) => {
            const title = String(args.title ?? "");
            const message = String(args.message ?? "");
            if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
              return { ...noContractKeyOut("Simple guard fix."), grade_mode: null, entry_point: null, base_runner: null, public_fixtures: [] };
            }
            if (title.includes("reviewer")) {
              reviewCalls += 1;
              return reviewCalls === 1
                ? changesReview(ref.baseSha, ref.headSha, [
                    makeFinding("B1", "blocker", "null-guard", "Missing empty-input guard", { file: "app.ts" }),
                    makeFinding("B2", "blocker", "naming-style", "Rename internal helper", { file: "app.ts" }),
                    makeFinding("N1", "nit", "comment-clarity", "Clarify JSDoc comment", { file: "app.ts" }),
                  ])
                : approveReviewOut(ref.baseSha, currentHead);
            }
            if (title.includes("arbiter")) {
              if (message.includes("D-aaaaaaaaaa")) {
                seenOracleArbSchemas.push((args.outputSchema ?? {}) as Record<string, unknown>);
                return { rulings: [{ id: "D-aaaaaaaaaa", choice: "pick_a", reason: "Oracle A matches spec." }], summary: "Picked A." };
              }
              if (message.includes("[B1]") || message.includes("Missing empty-input guard")) {
                return makeArbiterOut("uphold", "reviewer", "null-guard", "Return null when input string is empty.", "Spec explicitly requires returning null on empty input.");
              }
              return makeArbiterOut("dismiss", "builder", "naming-style", "Keep internal helper name as-is.", "Helper name is internal and outside the request scope.");
            }
            throw new Error(`Unexpected checker title: ${title}`);
          },
        },
      },
      async (s) => {
        ref = s;
        currentHead = s.headSha;
        const sha1 = s.headSha;
        const init = s.initRun({ requestBytes: Buffer.from("Implement f(x) returning null on empty input.\n", "utf8"), mode: "full" });

        const completed = await s.run({
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          buildRunner: () => ({ headSha: sha1, branch: "feat/fb3-py2", baseBranch: "main" }),
          requestBuilderReply: (ctx) => {
            seenReplySchemas.push(ctx.outputSchema);
            return {
              responses: [
                { finding_id: "B1", action: "dispute", reason: "Caller always passes non-empty string." },
                { finding_id: "B2", action: "dispute", reason: "Helper name is purely internal." },
                { finding_id: "N1", action: "fix", reason: "Will add JSDoc return note." },
              ],
            };
          },
          fixRunner: (fixCtx: { stage: string; feedback: string }) => {
            expect(fixCtx.stage).toBe("review");
            seenFixFeedbacks.push(fixCtx.feedback);
            currentHead = commitFile(
              s.repoDir,
              "app.ts",
              "/** Returns first char or null. */\nexport function f(x: string) { return x.length === 0 ? null : x[0]; }\n",
              "guard empty input and add doc",
            );
            return { headSha: currentHead };
          },
          ciPollIntervalMs: 1,
        });

        expect(completed.runStopped).toBeUndefined();
        expect(completed.status).toBe("completed");
        expect(seenReplySchemas.length).toBe(1);
        const wiredResp = schemaProp(seenReplySchemas[0]!, "responses");
        expect(wiredResp.minItems).toBe(3);
        expect(wiredResp.maxItems).toBe(3);
        const wiredAnyOf = schemaAnyOf(wiredResp);
        expect(wiredAnyOf[0]!.properties.finding_id!.enum).toEqual(["B1", "B2"]);
        expect(wiredAnyOf[0]!.properties.action!.enum).toEqual(["fix", "dispute"]);
        expect(wiredAnyOf[1]!.properties.finding_id!.enum).toEqual(["N1"]);
        expect(wiredAnyOf[1]!.properties.action!.enum).toEqual(["fix", "dispute", "decline"]);

        expect(seenFixFeedbacks.length).toBe(1);
        expect(seenFixFeedbacks[0]!).toBe(
          [
            `Address review round 1 findings on ${sha1}.`,
            "",
            "Arbiter-upheld blockers (MUST FIX):",
            "- [B1] (blocker) app.ts:1: Missing empty-input guard — Arbiter upheld — MUST FIX: Spec explicitly requires returning null on empty input. | Decision: Return null when input string is empty.",
            "",
            "Agreed findings to fix:",
            "- [N1] (nit) app.ts:1: Clarify JSDoc comment (planned fix: Will add JSDoc return note.)",
            "",
            "Arbiter-dismissed disputes (settled — no fix required unless needed for another fix):",
            "- [B2] Arbiter dismissed (settled): Helper name is internal and outside the request scope. | Decision: Keep internal helper name as-is.",
          ].join("\n"),
        );

        await withMcpClient(s.fake, async (client) => {
          const preflight = await runPreflight({ client, lockPath: defaultLockPath() });
          const arbRes = await resolveOracleDisagreementsWithArbiter({
            runId: init.runId,
            runDir: init.runPaths.runDir,
            oraclesDir: join(init.runPaths.runDir, "oracles"),
            requestPath: init.runPaths.requestPath,
            journalPath: init.runPaths.journalPath,
            repoRoot: s.repoDir,
            baseSha: s.baseSha,
            expectedRequestSha256: init.requestSha256,
            entryPoint: { kind: "function", name: "f", signature: "f(x: string) -> string | null", input_schema: "string", output_schema: "string | null" },
            rules: ["R-EMPTY"],
            modelA: "gpt-6.2-sol",
            modelB: "gemini-4-neon",
            disagreements: [{ id: "D-aaaaaaaaaa", layer: "core", rule_a: "R-EMPTY", rule_b: "R-EMPTY", input: { x: "" }, expected_a: null, expected_b: "" }],
            briefId: "key-oracle-arb-py2",
            clientRequestId: `fullsend:${init.runId}:key:oracle-arb:py2`,
            journalStage: "key",
            phase: "key",
            transitionId: `${init.runId}:key:oracle-arb:py2`,
            lock: preflight.lock ?? loadLockFile(defaultLockPath()).lock,
            capabilities: preflight.capabilities!,
            client,
          });
          expect(arbRes.status).toBe("resolved");
          expect(seenOracleArbSchemas.length).toBe(1);
          const wiredOracleRulings = schemaProp(seenOracleArbSchemas[0]!, "rulings");
          expect(wiredOracleRulings.minItems).toBe(1);
          expect(wiredOracleRulings.maxItems).toBe(1);
          expect(schemaItemProps(wiredOracleRulings).id!.enum).toEqual(["D-aaaaaaaaaa"]);
        });
      },
    );
  });
});
