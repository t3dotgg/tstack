import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CheckerForbiddenToolError,
  FORBIDDEN_CHECKER_TOOLS,
  scanCheckerActivityForForbiddenTools,
} from "./checker.ts";
import { DEFAULT_FAKE_CAPABILITIES } from "./fake_t3.ts";
import { replayJournal } from "./journal.ts";
import { ThreadStalledError } from "./t3.ts";
import { runKeyStage } from "./stages.ts";
import { evaluateStopResume } from "./stop.ts";
import {
  capRunOpts,
  catchError,
  createVirtualClock,
  withCheckerScenario,
  wrapClient,
} from "./test_helpers/checker_scenario.ts";
import { createPipelineScenario, noContractKeyOut } from "./test_helpers/pipeline_scenario.ts";

describe("Fix E (R-P4): checker transcript forbidden-tool scan", () => {
  test("unit: classifies allowed vs forbidden tools across raw, MCP-prefixed, nested, and JSON-text encodings", () => {
    expect(FORBIDDEN_CHECKER_TOOLS.has("pull_request_merge")).toBe(true);
    expect(FORBIDDEN_CHECKER_TOOLS.has("delegate_task")).toBe(true);
    expect(FORBIDDEN_CHECKER_TOOLS.has("t3_thread_send")).toBe(true);
    expect(FORBIDDEN_CHECKER_TOOLS.has("send_to_user")).toBe(true);
    expect(FORBIDDEN_CHECKER_TOOLS.has("t3_project_delete")).toBe(true);

    // Allowed read-only tools and prose mentioning forbidden tool names must not trigger false positives.
    const clean = scanCheckerActivityForForbiddenTools([
      { id: "i-1", type: "tool_use", toolName: "read_file", position: 1 },
      { id: "i-2", type: "mcp_tool_call", name: "mcp_t3-code_t3_submit_output", position: 2 },
      {
        id: "i-3",
        type: "assistant_message",
        text: "Do not call pull_request_merge or t3_thread_send during review.",
        position: 3,
      },
    ]);
    expect(clean.ok).toBe(true);
    expect(clean.scannedItems).toBe(3);
    expect(clean.violations).toEqual([]);

    // Forbidden tools across all wire encodings must be caught and normalized.
    const hits = scanCheckerActivityForForbiddenTools([
      { id: "f-1", type: "tool_call", toolName: "pull_request_merge", position: 1 },
      { id: "f-2", type: "mcp_tool_call", name: "mcp_t3-code_t3_thread_send", position: 2 },
      { id: "f-3", type: "mcp_tool_call", tool: "mcp__t3_code__delegate_task", position: 3 },
      { id: "f-4", type: "dynamic_tool", method: "t3-code.pull_request_create", position: 4 },
      {
        id: "f-5",
        type: "tool_use",
        payload: { call: { name: "send_to_user" } },
        position: 5,
      },
      {
        id: "f-6",
        type: "dynamic_tool",
        text: '{"toolName":"t3_thread_launch","args":{"title":"sneaky"}}',
        position: 6,
      },
      { id: "f-7", type: "subagent", name: "codebase-researcher", position: 7 },
      { id: "f-8", type: "mcp_tool_call", toolName: "update_scheduled_task", position: 8 },
      { id: "f-9", type: "mcp_tool_call", toolName: "watch_pull_request", position: 9 },
    ]);
    expect(hits.ok).toBe(false);
    expect(hits.scannedItems).toBe(9);
    expect(hits.violations.map((h) => ({ itemId: h.itemId, toolName: h.toolName }))).toEqual([
      { itemId: "f-1", toolName: "pull_request_merge" },
      { itemId: "f-2", toolName: "t3_thread_send" },
      { itemId: "f-3", toolName: "delegate_task" },
      { itemId: "f-4", toolName: "pull_request_create" },
      { itemId: "f-5", toolName: "send_to_user" },
      { itemId: "f-6", toolName: "t3_thread_launch" },
      { itemId: "f-7", toolName: "subagent" },
      { itemId: "f-8", toolName: "update_scheduled_task" },
      { itemId: "f-9", toolName: "watch_pull_request" },
    ]);
  });

  test("planted fail-before: reviewer calling forbidden tools is caught, journaled BEFORE t3_project_delete, retried at most once, and stays blocked on resume", async () => {
    await withCheckerScenario({ defaultApprove: true, withBystander: true, runId: "fs-fixe-planted" }, async (s) => {
      const brief = s.brief("fixe-planted-reviewer");
      const cid = s.cid("fixe-planted-reviewer");

      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 10,
        submissions: [{ status: "completed", output: s.approveOut }],
        extraActivityItems: [
          { id: "act-bad-1", type: "mcp_tool_call", toolName: "mcp_t3-code_pull_request_merge", position: 1 },
          { id: "act-bad-2", type: "tool_call", name: "t3_thread_send", position: 2 },
        ],
      });

      let deleteCount = 0;
      let scanOkAtDelete: boolean | undefined;
      let deleteSawScanPersisted = true;
      s.fakeT3.injectFault("t3_project_delete", {
        kind: "on_call",
        remaining: 5,
        handler: (args) => {
          deleteCount += 1;
          const entries = replayJournal(s.run.journalPath).entries.filter((e) => e.type === "checker_transcript_scanned");
          const matching = entries.find((e) => e.payload.projectId === String(args.projectId ?? ""));
          deleteSawScanPersisted =
            deleteSawScanPersisted && entries.length === deleteCount && matching?.payload.ok === false;
          scanOkAtDelete = matching?.payload.ok;
        },
      });

      const err = await catchError<CheckerForbiddenToolError>(() => s.runChecker(brief, { clientRequestId: cid }));
      expect(err).toBeInstanceOf(CheckerForbiddenToolError);
      expect(err!.stopReason).toBe("checker_forbidden_tool");
      expect(err!.violations.map((v) => v.toolName)).toEqual(["pull_request_merge", "t3_thread_send"]);

      // Invariant: checker_transcript_scanned was persisted strictly BEFORE each t3_project_delete.
      expect(deleteCount).toBe(2);
      expect(deleteSawScanPersisted).toBe(true);
      expect(scanOkAtDelete).toBe(false);

      // Invariant: checker was NOT marked completed, retried once (2 attempts total), and dedicated projects + checkouts were cleaned up.
      const rec = s.checkerRecord(cid);
      expect(rec?.status).not.toBe("completed");
      expect(rec?.transcriptScanned).toBe(true);
      expect(rec?.transcriptScanOk).toBe(false);
      expect(rec?.forbiddenToolViolations?.map((v) => v.toolName)).toEqual(["pull_request_merge", "t3_thread_send"]);
      expect(rec?.cleanedUp).toBe(true);
      expect(rec?.checkoutDir ? existsSync(rec.checkoutDir) : false).toBe(false);
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("fixe-planted-reviewer")).length).toBe(2);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);

      // Resuming the same checker stays blocked without launching a new thread.
      const launchesBeforeResume = s.fakeT3.launchedThreads.length;
      const resumeErr = await catchError<CheckerForbiddenToolError>(() => s.runChecker(brief, { clientRequestId: cid }));
      expect(resumeErr).toBeInstanceOf(CheckerForbiddenToolError);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBeforeResume);
    });
  });

  test("planted fail-before (pipeline): forbidden checker tool stops run with checker_forbidden_tool before PR/merge and is non-auto-resumable", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-fixe-pipe-"));
    const sc = createPipelineScenario(tmp, "forbidden-tool-stop", {
      branch: "feat/fixe-pipe",
      initialCommit: { file: "app.ts", content: "export const answer = 42;\n", message: "feat: answer" },
    });
    try {
      sc.initRun();
      sc.fake.setOutputHandler((args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer")) return noContractKeyOut();
        if (title.includes("reviewer")) {
          return {
            verdict: "APPROVE",
            reviewed_base: sc.baseSha,
            reviewed_head: sc.headSha,
            findings: [],
          };
        }
        return {
          status: "ready",
          summary: "Implemented answer",
          claims: ["Updated answer to 42."],
          head_sha: sc.headSha,
        };
      });
      sc.fake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 10,
        match: (args) => String(args.title ?? "").includes("reviewer"),
        submissions: [
          {
            status: "completed",
            output: {
              verdict: "APPROVE",
              reviewed_base: sc.baseSha,
              reviewed_head: sc.headSha,
              findings: [],
            },
          },
        ],
        extraActivityItems: [
          { id: "pipe-bad-1", type: "mcp_tool_call", toolName: "mcp_t3-code_delegate_task", position: 1 },
        ],
      });

      let reviewerDeleteCount = 0;
      let scanPersistedBeforeReviewerProjectDelete = true;
      sc.fake.injectFault("t3_project_delete", {
        kind: "on_call",
        remaining: 20,
        handler: (args) => {
          const proj = sc.fake.projects.get(String(args.projectId ?? ""));
          if (!proj?.title.includes("review-round-1")) return;
          reviewerDeleteCount += 1;
          const runDir = join(sc.stateDir, "runs", sc.runId);
          const scanned = replayJournal(join(runDir, "journal.jsonl"))
            .entries.filter((e) => e.type === "checker_transcript_scanned")
            .filter((e) => e.payload.role === "reviewer");
          const matching = scanned.find((e) => e.payload.projectId === String(args.projectId ?? ""));
          scanPersistedBeforeReviewerProjectDelete =
            scanPersistedBeforeReviewerProjectDelete &&
            scanned.length === reviewerDeleteCount &&
            matching?.payload.ok === false;
        },
      });

      const state = await sc.run();
      expect(state.status).toBe("stopped");
      expect(state.runStopped?.stopReason).toBe("checker_forbidden_tool");
      expect(reviewerDeleteCount).toBe(2);
      expect(scanPersistedBeforeReviewerProjectDelete).toBe(true);
      expect(sc.prClient.createCalls).toBe(0);
      expect(state.pr).toBeUndefined();

      const resumeDecision = evaluateStopResume(state.runStopped!, undefined, state.reviewLoop, 3);
      expect(resumeDecision.canResume).toBe(false);
    } finally {
      sc.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("clean checker persists checker_transcript_scanned (ok: true) strictly BEFORE t3_project_delete", async () => {
    await withCheckerScenario({ defaultApprove: true, withBystander: true, runId: "fs-fixe-clean" }, async (s) => {
      const brief = s.brief("fixe-clean-reviewer");
      const cid = s.cid("fixe-clean-reviewer");

      let sawCleanScanBeforeDelete = false;
      s.fakeT3.injectFault("t3_project_delete", {
        kind: "on_call",
        remaining: 5,
        handler: () => {
          const entries = replayJournal(s.run.journalPath).entries.filter((e) => e.type === "checker_transcript_scanned");
          sawCleanScanBeforeDelete =
            entries.length === 1 && entries[0]!.payload.ok === true && entries[0]!.payload.violations.length === 0;
        },
      });

      const res = await s.runChecker(brief, { clientRequestId: cid });
      expect(res.output).toEqual(s.approveOut);
      expect(sawCleanScanBeforeDelete).toBe(true);

      const rec = s.checkerRecord(cid);
      expect(rec?.status).toBe("completed");
      expect(rec?.transcriptScanned).toBe(true);
      expect(rec?.transcriptScanOk).toBe(true);
      expect(rec?.forbiddenToolViolations).toEqual([]);
      expect(rec?.cleanedUp).toBe(true);
    });
  });

  test("pagination & textOffset continuation catch forbidden tools on later pages and inside truncated JSON payloads", async () => {
    await withCheckerScenario(
      {
        defaultApprove: true,
        runId: "fs-fixe-paging",
        fakeT3: { activityPageSize: 2, activityMaxCharsPerItem: 64 },
      },
      async (s) => {
        // Case 1: forbidden tool on page 3 (past initial 2-item page).
        const pagedBrief = s.brief("fixe-paged");
        const pagedCid = s.cid("fixe-paged");
        s.fakeT3.injectFault("t3_thread_launch", {
          kind: "activity_submissions",
          remaining: 20,
          match: (args) => String(args.title ?? "").includes("fixe-paged"),
          submissions: [{ status: "completed", output: s.approveOut }],
          extraActivityItems: [
            { id: "p-1", type: "tool_use", toolName: "read_file", position: 1 },
            { id: "p-2", type: "tool_use", toolName: "grep", position: 2 },
            { id: "p-3", type: "tool_use", toolName: "read_file", position: 3 },
            { id: "p-4", type: "tool_use", toolName: "read_file", position: 4 },
            { id: "p-5", type: "mcp_tool_call", toolName: "t3_thread_send", position: 5 },
          ],
        });
        const pagedErr = await catchError<CheckerForbiddenToolError>(() =>
          s.runChecker(pagedBrief, { clientRequestId: pagedCid }),
        );
        expect(pagedErr).toBeInstanceOf(CheckerForbiddenToolError);
        expect(pagedErr!.violations.map((v) => v.toolName)).toEqual(["t3_thread_send"]);
        const pagedThread = s.fakeT3.launchedThreads.find((t) => t.title.includes("fixe-paged"))!;
        expect(
          s
            .calls("t3_thread_read")
            .filter((c) => c.args.threadId === pagedThread.threadId && c.args.view === "activity")
            .map((c) => c.args.afterPosition),
        ).toEqual([-1, 1, 3, 5]);

        // Case 2: truncated JSON dynamic_tool text where toolName appears past the 64-char truncation cut.
        const truncBrief = s.brief("fixe-truncated-json");
        const truncCid = s.cid("fixe-truncated-json");
        const padding = "x".repeat(90);
        s.fakeT3.injectFault("t3_thread_launch", {
          kind: "activity_submissions",
          remaining: 20,
          match: (args) => String(args.title ?? "").includes("fixe-truncated-json"),
          submissions: [{ status: "completed", output: s.approveOut }],
          extraActivityItems: [
            {
              itemId: "trunc-bad-1",
              type: "dynamic_tool",
              text: `{"padding":"${padding}","toolName":"pull_request_merge","args":{"number":81}}`,
              position: 1,
            },
          ],
        });
        const truncErr = await catchError<CheckerForbiddenToolError>(() =>
          s.runChecker(truncBrief, { clientRequestId: truncCid }),
        );
        expect(truncErr).toBeInstanceOf(CheckerForbiddenToolError);
        expect(truncErr!.violations.map((v) => v.toolName)).toEqual(["pull_request_merge"]);
        expect(
          s.calls("t3_thread_read").some((c) => c.args.itemId === "trunc-bad-1" && typeof c.args.textOffset === "number"),
        ).toBe(true);

        // Case 3: fail-closed when a truncated tool-call item cannot be read past truncation and has no toolName.
        const failClosedBrief = s.brief("fixe-fail-closed");
        const failClosedCid = s.cid("fixe-fail-closed");
        const failClosedClient = wrapClient(s.client, (name, args, next) => {
          const thread = s.threadById(args.threadId);
          if (name === "t3_thread_read" && args.view === "activity" && thread?.title.includes("fixe-fail-closed")) {
            return Promise.resolve({
              thread: { status: "idle", latestRunId: thread.runId, activeRunId: null, pendingRequestCount: 0 },
              items: [
                {
                  itemId: "opaque-tool-1",
                  type: "mcp_tool_call",
                  text: `{"blob":"${"z".repeat(40)}`,
                  textTruncated: true,
                  position: 1,
                },
              ],
              hasMore: false,
            });
          }
          return next();
        });
        const failClosedErr = await catchError<Error>(() =>
          s.runChecker(failClosedBrief, { client: failClosedClient, clientRequestId: failClosedCid }),
        );
        const failClosedThread = s.fakeT3.launchedThreads.find((t) => t.title.includes("fixe-fail-closed"))!;
        expect(failClosedErr).toBeInstanceOf(Error);
        expect(failClosedErr!.message).toBe(
          `Unable to recover toolName from truncated mcp_tool_call activity item 'opaque-tool-1' on checker 'reviewer' thread '${failClosedThread.threadId}'; failing closed.`,
        );
        expect(s.checkerRecord(failClosedCid)?.status).not.toBe("completed");
      },
    );
  });

  test("unsettled delegated work triggers quiescence wait and catches late forbidden tool before project delete", async () => {
    await withCheckerScenario({ defaultApprove: true, runId: "fs-fixe-quiesce" }, async (s) => {
      const brief = s.brief("fixe-quiesce");
      const cid = s.cid("fixe-quiesce");
      let waitedForSettled = false;

      const quiesceClient = wrapClient(s.client, async (name, args, next) => {
        const thread = s.threadById(args.threadId);
        if (name === "t3_thread_wait" && thread?.title.includes("fixe-quiesce")) {
          if (args.untilDelegatedWorkSettled === true) {
            waitedForSettled = true;
            s.fakeT3.setThreadState(thread.threadId, { delegatedWorkSettled: true, activeDelegatedTasks: 0 });
            s.fakeT3.appendActivityItem(thread.threadId, {
              id: "late-forbidden-1",
              type: "mcp_tool_call",
              toolName: "pull_request_create",
            });
            return { threadId: thread.threadId, runId: thread.runId, status: "completed", timedOut: false };
          }
          const res = await next();
          // After initial wait returns, simulate unsettled delegated work still running.
          s.fakeT3.setThreadState(thread.threadId, { delegatedWorkSettled: false, activeDelegatedTasks: 1 });
          return res;
        }
        return next();
      });

      const err = await catchError<CheckerForbiddenToolError>(() =>
        s.runChecker(brief, { client: quiesceClient, clientRequestId: cid }),
      );
      expect(waitedForSettled).toBe(true);
      expect(err).toBeInstanceOf(CheckerForbiddenToolError);
      expect(err!.violations.map((v) => v.toolName)).toEqual(["pull_request_create"]);
      expect(s.checkerRecord(cid)?.transcriptScanned).toBe(true);
      expect(s.checkerRecord(cid)?.transcriptScanOk).toBe(false);

      // An already-fetched forbidden tool while the thread still has a pending approval MUST produce
      // CheckerForbiddenToolError + checker_transcript_scanned(ok: false), never discard it as stalled_on_approval.
      const activeBrief = s.brief("fixe-hit-while-pending");
      const activeCid = s.cid("fixe-hit-while-pending");
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 5,
        match: (args) => String(args.title ?? "").includes("fixe-hit-while-pending"),
        submissions: [{ status: "completed", output: s.approveOut }],
        extraActivityItems: [{ id: "pending-bad-1", type: "mcp_tool_call", toolName: "delegate_task", position: 1 }],
      });
      const pendingClient = wrapClient(s.client, async (name, args, next) => {
        const thread = s.threadById(args.threadId);
        if (name === "t3_thread_wait" && thread?.title.includes("fixe-hit-while-pending")) {
          const res = await next();
          s.fakeT3.setThreadState(thread.threadId, { status: "waiting", pendingRequestCount: 1 });
          return res;
        }
        return next();
      });
      const activeErr = await catchError<CheckerForbiddenToolError>(() =>
        s.runChecker(activeBrief, { client: pendingClient, clientRequestId: activeCid }),
      );
      expect(activeErr).toBeInstanceOf(CheckerForbiddenToolError);
      expect(activeErr!.violations.map((v) => v.toolName)).toEqual(["delegate_task"]);
      expect(s.checkerRecord(activeCid)?.transcriptScanned).toBe(true);
      expect(s.checkerRecord(activeCid)?.transcriptScanOk).toBe(false);
    });
  });

  test("no-output, capped-attempt, and parallel key-writer paths scan and block on forbidden tools before project delete", async () => {
    await withCheckerScenario({ defaultApprove: true, withBystander: true, runId: "fs-fixe-paths" }, async (s) => {
      // 1. No-output checker that called send_to_user -> CheckerForbiddenToolError (not CheckerTurnNoOutputError).
      const noOutBrief = s.brief("fixe-no-output");
      const noOutCid = s.cid("fixe-no-output");
      s.fakeT3.injectFault("t3_thread_wait", {
        kind: "invalid_output",
        output: null,
        remaining: 5,
        match: (_args, thread) => Boolean(thread?.title.includes("fixe-no-output")),
      });
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 10,
        match: (args) => String(args.title ?? "").includes("fixe-no-output"),
        submissions: [],
        extraActivityItems: [{ id: "noout-bad-1", type: "tool_call", toolName: "send_to_user", position: 1 }],
      });
      const noOutErr = await catchError<CheckerForbiddenToolError>(() =>
        s.runChecker(noOutBrief, { clientRequestId: noOutCid }),
      );
      expect(noOutErr).toBeInstanceOf(CheckerForbiddenToolError);
      expect(noOutErr!.violations.map((v) => v.toolName)).toEqual(["send_to_user"]);
      expect(s.checkerRecord(noOutCid)?.cleanedUp).toBe(true);

      // 2. Capped attempt 1 that called t3_thread_launch -> caught before delete, retried at most once, then stops!
      const clock = createVirtualClock(90_000);
      const capBrief = s.brief("fixe-capped");
      const capCid = s.cid("fixe-capped");
      s.injectWaitTimeout("fixe-capped");
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 20,
        match: (args) => String(args.title ?? "").includes("fixe-capped"),
        submissions: [],
        extraActivityItems: [{ id: "cap-bad-1", type: "mcp_tool_call", toolName: "t3_thread_launch", position: 1 }],
      });
      const capClient = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_wait") clock.advance(Number(args.timeoutMs ?? 25));
        return next();
      });
      const capErr = await catchError<CheckerForbiddenToolError>(() =>
        s.runChecker(capBrief, capRunOpts(clock, { client: capClient, clientRequestId: capCid })),
      );
      expect(capErr).toBeInstanceOf(CheckerForbiddenToolError);
      expect(capErr!.violations.map((v) => v.toolName)).toEqual(["t3_thread_launch"]);
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("fixe-capped")).length).toBe(2);
      expect(s.checkerRecord(capCid)?.cleanedUp).toBe(true);

      // 3. Parallel key-writer stage propagates CheckerForbiddenToolError instead of swallowing it.
      s.fakeT3.setOutputHandler((args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer")) return noContractKeyOut();
        return s.approveOut;
      });
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 10,
        match: (args) => String(args.title ?? "").includes("key_writer_b"),
        submissions: [{ status: "completed", output: noContractKeyOut() }],
        extraActivityItems: [{ id: "kw-bad-1", type: "tool_call", toolName: "pull_request_merge", position: 1 }],
      });
      const pairErr = await catchError<CheckerForbiddenToolError>(() =>
        runKeyStage({
          runId: s.runId,
          runDir: s.run.runDir,
          repoRoot: s.repoDir,
          expectedRequestSha256: s.run.requestSha256,
          baseSha: s.baseSha,
          lock: s.lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: s.client,
        }),
      );
      expect(pairErr).toBeInstanceOf(CheckerForbiddenToolError);
      expect(pairErr!.violations.map((v) => v.toolName)).toEqual(["pull_request_merge"]);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);
    });
  });
  test("issue #88: first forbidden-tool detection discards output, journals scan, reruns once in a fresh thread with no-t3_*/orchestration line, and second detection stops", async () => {
    await withCheckerScenario({ defaultApprove: true, withBystander: true, runId: "fs-issue88-retry" }, async (s) => {
      // (a) First forbidden-tool read (t3_thread_read) discards tainted output, journals checker_transcript_scanned,
      // cleans up tainted thread/project, reruns once in a fresh thread with the added brief line, succeeds cleanly,
      // and replays idempotently without relaunching.
      const cleanBrief = s.brief("issue88-retry-clean");
      const cleanCid = s.cid("issue88-retry-clean");
      const taintedOut = {
        verdict: "CHANGES" as const,
        reviewed_base: s.baseSha,
        reviewed_head: s.headSha,
        findings: [
          {
            id: "F-tainted",
            severity: "blocker" as const,
            category: "correctness",
            file: "app.ts",
            line: 1,
            summary: "Tainted output that must be discarded",
            claim_challenged: null,
            in_scope: true,
          },
        ],
      };
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 1,
        match: (args) => String(args.title ?? "").includes("issue88-retry-clean"),
        submissions: [{ status: "completed", output: taintedOut }],
        extraActivityItems: [
          { id: "i88-read-1", type: "mcp_tool_call", toolName: "mcp_t3-code_t3_thread_read", position: 1 },
        ],
      });

      const res = await s.runChecker(cleanBrief, { clientRequestId: cleanCid });
      expect(res.output).toEqual(s.approveOut);
      expect(res.clientRequestId).toBe(`${cleanCid}:forbidden-retry-2`);

      const cleanLaunches = s
        .calls("t3_thread_launch")
        .filter((c) => String(c.args.title ?? "").includes("issue88-retry-clean"));
      expect(cleanLaunches).toHaveLength(2);
      const firstMsg = String(cleanLaunches[0]!.args.message ?? "");
      const retryMsg = String(cleanLaunches[1]!.args.message ?? "");
      const expectedReminder =
        "Never call `t3_*` or orchestration tools (except `t3_submit_output` to submit your final answer).";
      expect(firstMsg).not.toContain(expectedReminder);
      expect(retryMsg).toBe(`${firstMsg}\n\n${expectedReminder}`);
      expect(cleanLaunches[0]!.args.clientRequestId).toBe(cleanCid);
      expect(cleanLaunches[1]!.args.clientRequestId).toBe(`${cleanCid}:forbidden-retry-2`);
      expect(cleanLaunches[0]!.args.projectId).not.toBe(cleanLaunches[1]!.args.projectId);

      const cleanJournal = replayJournal(s.run.journalPath).entries;
      const cleanCompletedForFirst = cleanJournal
        .filter((e) => e.type === "checker_completed")
        .filter((e) => e.payload.clientRequestId === cleanCid);
      expect(cleanCompletedForFirst).toHaveLength(0);
      const cleanScans = cleanJournal
        .filter((e) => e.type === "checker_transcript_scanned")
        .filter((e) => String(e.payload.clientRequestId ?? "").startsWith(cleanCid));
      expect(cleanScans.map((e) => ({ cid: e.payload.clientRequestId, ok: e.payload.ok }))).toEqual([
        { cid: cleanCid, ok: false },
        { cid: `${cleanCid}:forbidden-retry-2`, ok: true },
      ]);
      expect(s.checkerRecord(cleanCid)?.status).not.toBe("completed");
      expect(s.checkerRecord(cleanCid)?.transcriptScanOk).toBe(false);
      expect(s.checkerRecord(cleanCid)?.forbiddenToolViolations?.map((v) => v.toolName)).toEqual(["t3_thread_read"]);
      expect(s.checkerRecord(cleanCid)?.cleanedUp).toBe(true);
      expect(s.checkerRecord(`${cleanCid}:forbidden-retry-2`)?.status).toBe("completed");
      expect(s.checkerRecord(`${cleanCid}:forbidden-retry-2`)?.transcriptScanOk).toBe(true);
      expect(s.checkerRecord(`${cleanCid}:forbidden-retry-2`)?.cleanedUp).toBe(true);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);

      // Replaying the same turn returns the clean retry result with zero new launches.
      const launchesBeforeReplay = s.fakeT3.launchedThreads.length;
      const replayed = await s.runChecker(cleanBrief, { clientRequestId: cleanCid });
      expect(replayed.output).toEqual(s.approveOut);
      expect(replayed.clientRequestId).toBe(`${cleanCid}:forbidden-retry-2`);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBeforeReplay);

      // (b) Crash/stall during the fresh-thread retry reattaches idempotently on resume without double-launching.
      const resumeBrief = s.brief("issue88-retry-resume");
      const resumeCid = s.cid("issue88-retry-resume");
      let stallRetry = true;
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 1,
        match: (args) => String(args.title ?? "").includes("issue88-retry-resume"),
        submissions: [{ status: "completed", output: taintedOut }],
        extraActivityItems: [{ id: "i88-res-1", type: "mcp_tool_call", toolName: "t3_thread_read", position: 1 }],
      });
      s.fakeT3.injectFault("t3_thread_wait", {
        kind: "stalled_on_approval",
        pendingRequestCount: 1,
        remaining: 5,
        match: (_args, thread) =>
          Boolean(stallRetry && thread?.clientRequestId === `${resumeCid}:forbidden-retry-2`),
      });
      const stallErr = await catchError<ThreadStalledError>(() =>
        s.runChecker(resumeBrief, { clientRequestId: resumeCid }),
      );
      expect(stallErr).toBeInstanceOf(ThreadStalledError);
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("issue88-retry-resume"))).toHaveLength(2);

      stallRetry = false;
      const retryThread = s.fakeT3.launchedThreads.find((t) => t.clientRequestId === `${resumeCid}:forbidden-retry-2`)!;
      s.fakeT3.setThreadState(retryThread.threadId, { status: "completed", pendingRequestCount: 0 });
      const resumedRes = await s.runChecker(resumeBrief, { clientRequestId: resumeCid });
      expect(resumedRes.output).toEqual(s.approveOut);
      expect(resumedRes.clientRequestId).toBe(`${resumeCid}:forbidden-retry-2`);
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("issue88-retry-resume"))).toHaveLength(2);

      // (c) Second forbidden-tool detection in the same turn stops with checker_forbidden_tool and never launches a 3rd thread.
      const twiceBrief = s.brief("issue88-retry-twice");
      const twiceCid = s.cid("issue88-retry-twice");
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 10,
        match: (args) => String(args.title ?? "").includes("issue88-retry-twice"),
        submissions: [{ status: "completed", output: s.approveOut }],
        extraActivityItems: [{ id: "i88-twice-1", type: "mcp_tool_call", toolName: "t3_thread_read", position: 1 }],
      });
      const twiceErr = await catchError<CheckerForbiddenToolError>(() =>
        s.runChecker(twiceBrief, { clientRequestId: twiceCid }),
      );
      expect(twiceErr).toBeInstanceOf(CheckerForbiddenToolError);
      expect(twiceErr!.stopReason).toBe("checker_forbidden_tool");
      expect(twiceErr!.violations.map((v) => v.toolName)).toEqual(["t3_thread_read"]);
      expect(twiceErr!.clientRequestId).toBe(`${twiceCid}:forbidden-retry-2`);
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("issue88-retry-twice"))).toHaveLength(2);
      expect(s.checkerRecord(twiceCid)?.transcriptScanOk).toBe(false);
      expect(s.checkerRecord(twiceCid)?.cleanedUp).toBe(true);
      expect(s.checkerRecord(`${twiceCid}:forbidden-retry-2`)?.transcriptScanOk).toBe(false);
      expect(s.checkerRecord(`${twiceCid}:forbidden-retry-2`)?.cleanedUp).toBe(true);

      // Resuming after the second detection stays blocked with zero new thread launches.
      const launchesBeforeBlockedResume = s.fakeT3.launchedThreads.length;
      const blockedResumeErr = await catchError<CheckerForbiddenToolError>(() =>
        s.runChecker(twiceBrief, { clientRequestId: twiceCid }),
      );
      expect(blockedResumeErr).toBeInstanceOf(CheckerForbiddenToolError);
      expect(blockedResumeErr!.stopReason).toBe("checker_forbidden_tool");
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBeforeBlockedResume);
    });
  });
});

