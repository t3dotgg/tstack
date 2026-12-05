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

  test("planted fail-before: reviewer calling forbidden tools is caught, journaled BEFORE t3_project_delete, never retried, and stays blocked on resume", async () => {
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

      let scanOkAtDelete: boolean | undefined;
      let deleteSawScanPersisted = false;
      s.fakeT3.injectFault("t3_project_delete", {
        kind: "on_call",
        remaining: 5,
        handler: () => {
          const entries = replayJournal(s.run.journalPath).entries.filter((e) => e.type === "checker_transcript_scanned");
          deleteSawScanPersisted = entries.length === 1;
          scanOkAtDelete = entries[0]?.payload.ok;
        },
      });

      const err = await catchError<CheckerForbiddenToolError>(() => s.runChecker(brief, { clientRequestId: cid }));
      expect(err).toBeInstanceOf(CheckerForbiddenToolError);
      expect(err!.stopReason).toBe("checker_forbidden_tool");
      expect(err!.violations.map((v) => v.toolName)).toEqual(["pull_request_merge", "t3_thread_send"]);

      // Invariant: checker_transcript_scanned was persisted strictly BEFORE t3_project_delete.
      expect(deleteSawScanPersisted).toBe(true);
      expect(scanOkAtDelete).toBe(false);

      // Invariant: checker was NOT marked completed, was NOT retried, and dedicated project + checkout were cleaned up.
      const rec = s.checkerRecord(cid);
      expect(rec?.status).not.toBe("completed");
      expect(rec?.transcriptScanned).toBe(true);
      expect(rec?.transcriptScanOk).toBe(false);
      expect(rec?.forbiddenToolViolations?.map((v) => v.toolName)).toEqual(["pull_request_merge", "t3_thread_send"]);
      expect(rec?.cleanedUp).toBe(true);
      expect(rec?.checkoutDir ? existsSync(rec.checkoutDir) : false).toBe(false);
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("fixe-planted-reviewer")).length).toBe(1);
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

      let scanPersistedBeforeReviewerProjectDelete = false;
      sc.fake.injectFault("t3_project_delete", {
        kind: "on_call",
        remaining: 20,
        handler: (args) => {
          const proj = sc.fake.projects.get(String(args.projectId ?? ""));
          if (!proj?.title.includes("review-round-1")) return;
          const runDir = join(sc.stateDir, "runs", sc.runId);
          const scanned = replayJournal(join(runDir, "journal.jsonl"))
            .entries.filter((e) => e.type === "checker_transcript_scanned")
            .filter((e) => e.payload.role === "reviewer");
          scanPersistedBeforeReviewerProjectDelete = scanned.length === 1 && scanned[0]!.payload.ok === false;
        },
      });

      const state = await sc.run();
      expect(state.status).toBe("stopped");
      expect(state.runStopped?.stopReason).toBe("checker_forbidden_tool");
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

      // 2. Capped attempt 1 that called t3_thread_launch -> caught before delete, NO attempt-2 retry!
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
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("fixe-capped")).length).toBe(1);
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
});
