import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIEF_SEPARATOR, CLAIMS_HEADING } from "./brief.ts";
import {
  appendJournalEvent,
  type CheckerRunRecord,
  type KeyStageRecord,
  parseJournalFile,
  replayJournal,
  type RoutingStateRecord,
} from "./journal.ts";
import { type LockFileV2, validateLockFile } from "./lock.ts";
import { PipelineInvariantError } from "./pipeline.ts";
import { buildRunReportFromState, formatRunReportMarkdown } from "./report.ts";
import { assertReplayedKeyStageValid } from "./stages.ts";
import { McpClient } from "./t3.ts";
import { noContractKeyOut, withPipelineScenario } from "./test_helpers/pipeline_scenario.ts";

let tmpDir = "";
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "harness-parallel-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

const contractKeyOut = {
  status: "contract",
  oracle_command: null,
  rules: ["R-01"],
  reason: "Deterministic output contract.",
  grade_mode: "oracle-grade",
  entry_point: {
    kind: "function",
    name: "answer",
    signature: "answer(k: int) -> int",
    input_schema: "JSON object with integer k",
    output_schema: "integer 42",
  },
  base_runner: null,
  public_fixtures: [{ layer: "core", rule: "R-01", input_json: '{"k": 3}' }],
};

const harnessOut = {
  harness: "provided",
  command: "sh \"$HARNESS_DIR/h.sh\"",
  // Reads stdin first: the harness must get EOF on stdin, as it did under spawnSync, not hang until the run timeout.
  files: [{ path: "h.sh", content: "cat >/dev/null\nprintf '{\"seed\":1,\"step\":0,\"op\":\"read\",\"input\":[\"read\"],\"obs\":{\"v\":\"%s\"}}\\n' \"$(cat app.ts)\"\n" }],
  allowed: [],
  reason: "Reads the answer export.",
};

test("the harness lane runs beside the key lane, is drained before a key-lane stop, and is not redone on resume", async () => {
  await withPipelineScenario(tmpDir, "harness-parallel", {}, async (s) => {
    let keyWritersDisagree = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      if (msg.includes("## Review a differential harness's allowed-change list")) return { allowed: [], reason: "Agreed." };
      const title = String(args.title ?? "");
      if (title.includes("key-arbiter")) {
        return { ruling: "ambiguous", grade_mode: null, entry_point: null, rules: [], public_fixtures: [], base_runner: null, reason: "Unclear." };
      }
      return keyWritersDisagree && title.includes("key-writer-a") ? contractKeyOut : noContractKeyOut();
    });
    const init = s.initRun({ requestBytes: Buffer.from("Return 42 from app.ts answer export.\n", "utf8") });
    const journalPath = init.runPaths.journalPath;
    const isHarnessCid = (cid: string) => cid.includes(":key:harness:");
    const harnessLaunchRpcs = () =>
      s.fake.calls.filter(
        (c) =>
          c.toolName === "t3_thread_launch" &&
          (String(c.args.clientRequestId ?? "").includes(":key:harness:") ||
            String(c.args.title ?? "").includes("-harness-")),
      ).length;

    // T-c5418fc7: synchronize explicitly instead of relying on a shared waitDelayMs.
    // 1. Hold key_writer_a/b until harness:write is in t3_thread_wait so overlap is deterministic.
    // 2. Hold harness:review on an explicit gate until key_stage_decided is journaled, assert the pipeline
    //    has NOT stopped while the reviewer is held, then release the reviewer and assert the stop appears
    //    only after harness_decided.
    let resolveHarnessWriteStarted!: () => void;
    const harnessWriteStarted = new Promise<void>((r) => {
      resolveHarnessWriteStarted = r;
    });
    let resolveHarnessReviewWaiting!: () => void;
    const harnessReviewWaiting = new Promise<void>((r) => {
      resolveHarnessReviewWaiting = r;
    });
    let releaseHarnessReview!: () => void;
    const harnessReviewGate = new Promise<void>((r) => {
      releaseHarnessReview = r;
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "on_call",
      remaining: 1,
      match: (_args, thread) => Boolean(thread?.clientRequestId?.includes(":key:harness:write:")),
      handler: () => {
        resolveHarnessWriteStarted();
      },
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "on_call",
      remaining: 2,
      match: (_args, thread) =>
        Boolean(
          thread?.clientRequestId?.includes(":key:key_writer_a:") ||
            thread?.clientRequestId?.includes(":key:key_writer_b:"),
        ),
      handler: async () => {
        await harnessWriteStarted;
      },
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "on_call",
      remaining: 1,
      match: (_args, thread) => Boolean(thread?.clientRequestId?.includes(":key:harness:review:")),
      handler: async () => {
        resolveHarnessReviewWaiting();
        await harnessReviewGate;
      },
    });

    let runSettled = false;
    const runPromise = s.run({ differentialHarness: true }).finally(() => {
      runSettled = true;
    });
    let stopped: Awaited<typeof runPromise>;
    try {
      await harnessReviewWaiting;
      const deadline = Date.now() + 10_000;
      while (!parseJournalFile(journalPath).entries.some((e) => e.type === "key_stage_decided")) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for key_stage_decided while harness reviewer is held.");
        }
        await Bun.sleep(10);
      }
      // While the harness reviewer is held after key_stage_decided, the pipeline must NOT stop yet.
      await Bun.sleep(50);
      const entriesWhileHeld = parseJournalFile(journalPath).entries;
      expect(entriesWhileHeld.some((e) => e.type === "key_stage_decided")).toBe(true);
      expect(entriesWhileHeld.some((e) => e.type === "harness_decided")).toBe(false);
      expect(entriesWhileHeld.some((e) => e.type === "run_stopped")).toBe(false);
      expect(runSettled).toBe(false);

      releaseHarnessReview();
      stopped = await runPromise;
    } finally {
      resolveHarnessWriteStarted();
      releaseHarnessReview();
    }
    expect(stopped.runStopped?.stopReason).toBe("key_spec_ambiguous");

    // Overlap: the harness writer started before either key writer finished.
    const entries = parseJournalFile(journalPath).entries;
    const cidOf = (e: (typeof entries)[number]) => String((e.payload as { clientRequestId?: unknown }).clientRequestId ?? e.transitionId);
    const harnessStart = entries.find((e) => e.type === "checker_started" && isHarnessCid(cidOf(e)));
    const firstKeyDone = entries.find((e) => e.type === "checker_completed" && !isHarnessCid(cidOf(e)) && cidOf(e).includes(":key:"));
    expect(harnessStart).toBeDefined();
    expect(firstKeyDone).toBeDefined();
    expect(harnessStart!.seq).toBeLessThan(firstKeyDone!.seq);

    // Drained: key_stage_decided happened first, then harness_decided after release, then run_stopped.
    const stopSeq = stopped.runStopped!.stoppedSeq;
    const keyDecidedSeq = entries.find((e) => e.type === "key_stage_decided")!.seq;
    const harnessDecidedSeq = entries.find((e) => e.type === "harness_decided")!.seq;
    expect(parseJournalFile(journalPath).entries.find((e) => e.seq === stopSeq)!.payload).not.toHaveProperty("pendingHarnessCheckers");
    expect(keyDecidedSeq).toBeLessThan(harnessDecidedSeq);
    expect(harnessDecidedSeq).toBeLessThan(stopSeq);
    const harnessCheckers = Object.values(stopped.checkers).filter((c) => isHarnessCid(c.clientRequestId));
    expect(harnessCheckers.map((c) => c.status).sort()).toEqual(["completed", "completed"]);
    const launchedBeforeResume = harnessLaunchRpcs();
    expect(launchedBeforeResume).toBe(2);

    // Resume: harness_decided now precedes the new key_stage_decided, and no harness checker is launched again.
    appendJournalEvent(journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "key_spec_ambiguous", answer: "No contract: docs-level change." },
    });
    keyWritersDisagree = false;
    await expect(
      s.run({ differentialHarness: true, onCheckpoint: (cp) => { if (cp === "after_stage:key") throw new Error("halt after key"); } }),
    ).rejects.toThrow("halt after key");
    const resumed = replayJournal(journalPath);
    expect(resumed.state.completedStages).toContain("key");
    const after = resumed.entries;
    const lastHarnessDecided = after.filter((e) => e.type === "harness_decided");
    const lastKeyDecided = after.filter((e) => e.type === "key_stage_decided").at(-1)!;
    expect(lastHarnessDecided).toHaveLength(1);
    expect(lastHarnessDecided[0]!.seq).toBeLessThan(lastKeyDecided.seq);
    expect(harnessLaunchRpcs()).toBe(launchedBeforeResume);
  });

  // Thrown key error while harness checker is also stalled on approval: pendingHarnessCheckers must be
  // collected, preserved through journal replay, and surfaced in the stop report.
  await withPipelineScenario(tmpDir, "harness-parallel-thrown-stop", {}, async (s) => {
    let stallKeyWriterA = true;
    let stallHarnessWrite = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      if (msg.includes("## Review a differential harness's allowed-change list")) return { allowed: [], reason: "Agreed." };
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(
          (stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")) ||
            (stallHarnessWrite && thread?.clientRequestId?.includes(":key:harness:write:")),
        ),
    });
    const init = s.initRun({ requestBytes: Buffer.from("Simultaneous key + harness approval stall.\n", "utf8") });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.runStopped?.stage).toBe("key");
    expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
    expect(stopped.runStopped?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    const replayed = replayJournal(init.runPaths.journalPath).state;
    expect(replayed.runStopped?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    const report = buildRunReportFromState(replayed);
    expect(report.stop?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    expect(formatRunReportMarkdown(report)).toContain(`- **Pending Harness Checkers:** \`${expectedHarnessCid}\``);
    const originalHarnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid);
    expect(originalHarnessThread).toBeDefined();

    // Sol R8 Finding 2: disable the harness on resume while key_writer_a still stalls so the previous harness
    // checker is cleaned up without completing (status="started", cleanedUp=true, thread deleted), then re-enable
    // the harness on the next resume. Re-enabling must retire the deleted thread and allocate :retry-1 instead of
    // waiting on the deleted thread ("Unknown thread").
    const stopSeq1 = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq1}`,
      payload: { stopSeq: stopSeq1, stopReason: "stalled_on_approval" },
    });
    const disabledStop = await s.run({ differentialHarness: false });
    expect(disabledStop.status).toBe("stopped");
    expect(disabledStop.runStopped?.stopReason).toBe("stalled_on_approval");
    const afterDisabledCleanup = replayJournal(init.runPaths.journalPath).state.checkers[expectedHarnessCid];
    expect(afterDisabledCleanup?.status).toBe("started");
    expect(afterDisabledCleanup?.cleanedUp).toBe(true);
    expect(s.fake.deletedProjectIds).toContain(afterDisabledCleanup!.projectId!);

    // Now resolve key_writer_a and re-enable the harness on the SAME attempt=1 request ID.
    const stopSeq2 = disabledStop.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq2}`,
      payload: { stopSeq: stopSeq2, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    stallHarnessWrite = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });
    await expect(
      s.run({
        differentialHarness: true,
        onCheckpoint: (cp) => {
          if (cp === "after_stage:key") throw new Error("halt after re-enabled harness key");
        },
      }),
    ).rejects.toThrow("halt after re-enabled harness key");
    const afterReEnabled = replayJournal(init.runPaths.journalPath).state;
    expect(afterReEnabled.completedStages).toContain("key");
    expect(afterReEnabled.checkers[expectedHarnessCid]?.status).toBe("started");
    expect(afterReEnabled.checkers[expectedHarnessCid]?.cleanedUp).toBe(true);
    const retryRec = afterReEnabled.checkers[`${expectedHarnessCid}:retry-1`];
    const retryLaunchRecord = s.fake.launchedThreads.find((t) => t.clientRequestId === `${expectedHarnessCid}:retry-1`);
    expect(retryLaunchRecord).toBeDefined();
    expect(retryRec?.status).toBe("completed");
    expect(retryRec?.cleanedUp).toBe(true);
    expect(retryRec?.threadId).toBe(retryLaunchRecord!.threadId);
    expect(retryRec?.threadId).not.toBe(originalHarnessThread!.threadId);
    expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => e.type === "harness_decided")).toBe(true);
  });

  // Lost harness launch reply (prepared + launchDispatched: true) while key lane stalls on approval:
  // stop report must include the pending harness checker, and resuming with harness disabled must retire it cleanly.
  await withPipelineScenario(tmpDir, "harness-parallel-lost-reply-stop", { fakeT3: { exposeRunClientRequestId: true } }, async (s) => {
    let stallKeyWriterA = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_launch", {
      kind: "drop_after_launch",
      status: 502,
      message: "dropped harness launch reply",
      remaining: 1,
      match: (args) => String(args.clientRequestId ?? "").includes(":key:harness:write:"),
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")),
    });
    const init = s.initRun({ requestBytes: Buffer.from("Lost harness launch reply during key approval stall.\n", "utf8") });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.runStopped?.stage).toBe("key");
    expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
    expect(stopped.checkers[expectedHarnessCid]?.status).toBe("prepared");
    expect(stopped.checkers[expectedHarnessCid]?.launchDispatched).toBe(true);
    expect(stopped.checkers[expectedHarnessCid]?.cleanedUp).toBe(false);
    expect(stopped.runStopped?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    const replayed = replayJournal(init.runPaths.journalPath).state;
    expect(replayed.runStopped?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    const report = buildRunReportFromState(replayed);
    expect(report.stop?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    expect(formatRunReportMarkdown(report)).toContain(`- **Pending Harness Checkers:** \`${expectedHarnessCid}\``);

    // Sol R8 Blocker 1: even when the accepted harness checker is the ONLY visible thread in t3_thread_list,
    // an unrelated archived bystander thread may coexist in the project. Disabling the harness after a lost
    // launch reply must persist projectPreserved: true BEFORE scanning and never send force: true.
    const harnessProjectId = stopped.checkers[expectedHarnessCid]?.projectId;
    expect(harnessProjectId).toBeDefined();
    const acceptedHarnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid);
    expect(acceptedHarnessThread).toBeDefined();
    const archivedBystanderCid = "archived-bystander-lost-reply-1";
    const bystanderClient = new McpClient({ mcpUrl: s.fake.mcpUrl, token: s.fake.token });
    let archivedBystanderThreadId = "";
    try {
      await bystanderClient.initialize();
      const launchedBystander = (await bystanderClient.callTool("t3_thread_launch", {
        projectId: harnessProjectId!,
        title: "Archived bystander thread",
        message: "archived bystander",
        clientRequestId: archivedBystanderCid,
      })) as { threadId?: string };
      archivedBystanderThreadId = String(launchedBystander.threadId ?? "");
    } finally {
      await bystanderClient.close();
    }
    const launchedBystanderRecord = s.fake.launchedThreads.find((t) => t.clientRequestId === archivedBystanderCid);
    expect(launchedBystanderRecord).toBeDefined();
    expect(archivedBystanderThreadId).toBe(launchedBystanderRecord!.threadId);
    s.fake.setThreadState(archivedBystanderThreadId, { archived: true });

    // Resume with harness disabled (Sol R8 Blocker 1 + Sol R9 Blocker 2): cleanupRetainedChecker recovers the visible
    // accepted checker via clientRequestId in recentRuns, persists projectPreserved: true BEFORE scanning, interrupts
    // and scans it cleanly, attempts non-forced delete only (never force: true), retires the checker with
    // projectPreserved: true, and lets the disabled-harness resume proceed through the key stage without looping.
    const stopSeq = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });
    await expect(
      s.run({
        differentialHarness: false,
        onCheckpoint: (cp) => {
          if (cp === "after_stage:key") throw new Error("halt after key");
        },
      }),
    ).rejects.toThrow("halt after key");

    const journalAfterFirst = parseJournalFile(init.runPaths.journalPath).entries;
    const preservedEvt = journalAfterFirst.find(
      (e) =>
        (e.payload as { clientRequestId?: unknown; projectPreserved?: unknown }).clientRequestId === expectedHarnessCid &&
        (e.payload as { projectPreserved?: unknown }).projectPreserved === true,
    );
    const scannedEvt = journalAfterFirst.find(
      (e) =>
        e.type === "checker_transcript_scanned" &&
        (e.payload as { clientRequestId?: unknown }).clientRequestId === expectedHarnessCid,
    );
    const cleanedEvt = journalAfterFirst.find(
      (e) =>
        e.type === "checker_cleaned_up" &&
        (e.payload as { clientRequestId?: unknown; projectPreserved?: unknown }).clientRequestId === expectedHarnessCid &&
        (e.payload as { projectPreserved?: unknown }).projectPreserved === true,
    );
    expect(preservedEvt).toBeDefined();
    expect(scannedEvt).toBeDefined();
    expect(cleanedEvt).toBeDefined();
    expect(preservedEvt!.seq).toBeLessThan(scannedEvt!.seq);
    expect(scannedEvt!.seq).toBeLessThan(cleanedEvt!.seq);

    const afterDisabled = replayJournal(init.runPaths.journalPath).state;
    expect(afterDisabled.completedStages).toContain("key");
    expect(afterDisabled.checkers[expectedHarnessCid]?.cleanedUp).toBe(true);
    expect(afterDisabled.checkers[expectedHarnessCid]?.projectPreserved).toBe(true);
    expect(afterDisabled.checkers[expectedHarnessCid]?.threadId).toBe(acceptedHarnessThread!.threadId);
    expect(afterDisabled.checkers[expectedHarnessCid]?.transcriptScanned).toBe(true);
    expect(afterDisabled.checkers[expectedHarnessCid]?.transcriptScanOk).toBe(true);
    expect(afterDisabled.checkers[expectedHarnessCid]?.cleanupDeferredError).toBeUndefined();
    expect(s.fake.interruptedThreads.some((it) => it.threadId === acceptedHarnessThread!.threadId)).toBe(true);
    expect(s.fake.projects.has(harnessProjectId!)).toBe(true);
    expect(s.fake.deletedProjectIds).not.toContain(harnessProjectId!);
    expect(existsSync(afterDisabled.checkers[expectedHarnessCid]!.checkoutDir!)).toBe(true);
    const deletesAfterFirst = s.fake.calls.filter(
      (c) => c.toolName === "t3_project_delete" && c.args.projectId === harnessProjectId,
    );
    expect(deletesAfterFirst).toHaveLength(1);
    expect(deletesAfterFirst[0]!.args.force).toBe(false);
    // Unarchive the bystander and verify it survived intact inside the preserved project.
    s.fake.setThreadState(archivedBystanderThreadId, { archived: false });
    const verifyClient = new McpClient({ mcpUrl: s.fake.mcpUrl, token: s.fake.token });
    try {
      await verifyClient.initialize();
      const listed = (await verifyClient.callTool("t3_thread_list", {
        projectId: harnessProjectId!,
        limit: 50,
        includeSubagents: true,
      })) as { threads?: Array<{ threadId?: string; id?: string }> };
      expect((listed.threads ?? []).some((t) => (t.threadId ?? t.id) === archivedBystanderThreadId)).toBe(true);
    } finally {
      await verifyClient.close();
    }
  });

  // Sol R9 Blocker 2: after a lost launch reply where the recovered harness checker is the project's ONLY thread,
  // resuming with the harness disabled must interrupt and scan it cleanly, preserve the project (force: false),
  // retire the checker as cleaned up, and finish the key stage instead of getting stuck on non-empty project refusal.
  await withPipelineScenario(tmpDir, "harness-parallel-lost-reply-single-thread-resume", { fakeT3: { exposeRunClientRequestId: true } }, async (s) => {
    let stallKeyWriterA = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_launch", {
      kind: "drop_after_launch",
      status: 502,
      message: "dropped harness launch reply (single-thread project)",
      remaining: 1,
      match: (args) => String(args.clientRequestId ?? "").includes(":key:harness:write:"),
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")),
    });
    const init = s.initRun({ requestBytes: Buffer.from("Lost harness launch reply with only the checker thread in project.\n", "utf8") });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.checkers[expectedHarnessCid]?.status).toBe("prepared");
    expect(stopped.checkers[expectedHarnessCid]?.launchDispatched).toBe(true);
    expect(stopped.checkers[expectedHarnessCid]?.threadId).toBeUndefined();
    const harnessProjectId = stopped.checkers[expectedHarnessCid]?.projectId;
    expect(harnessProjectId).toBeDefined();
    const acceptedHarnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid);
    expect(acceptedHarnessThread).toBeDefined();

    const stopSeq = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });

    await expect(
      s.run({
        differentialHarness: false,
        onCheckpoint: (cp) => {
          if (cp === "after_stage:key") throw new Error("halt after key");
        },
      }),
    ).rejects.toThrow("halt after key");

    const afterDisabled = replayJournal(init.runPaths.journalPath).state;
    expect(afterDisabled.completedStages).toContain("key");
    const retiredRec = afterDisabled.checkers[expectedHarnessCid];
    expect(retiredRec?.status).toBe("started");
    expect(retiredRec?.cleanedUp).toBe(true);
    expect(retiredRec?.projectPreserved).toBe(true);
    expect(retiredRec?.threadId).toBe(acceptedHarnessThread!.threadId);
    expect(retiredRec?.transcriptScanned).toBe(true);
    expect(retiredRec?.transcriptScanOk).toBe(true);
    expect(retiredRec?.cleanupDeferredError).toBeUndefined();
    expect(s.fake.interruptedThreads.some((it) => it.threadId === acceptedHarnessThread!.threadId)).toBe(true);
    expect(s.fake.projects.has(harnessProjectId!)).toBe(true);
    expect(s.fake.deletedProjectIds).not.toContain(harnessProjectId!);
    expect(existsSync(retiredRec!.checkoutDir!)).toBe(true);
    const singleDeletes = s.fake.calls.filter(
      (c) => c.toolName === "t3_project_delete" && c.args.projectId === harnessProjectId,
    );
    expect(singleDeletes).toHaveLength(1);
    expect(singleDeletes[0]!.args.force).toBe(false);
  });

  // Sol R4 Finding 5: disabling the harness after a lost launch reply must resolve the accepted T3 thread
  // and scan its transcript before cleanup; a planted forbidden tool call must stop with checker_forbidden_tool
  // instead of silently force-deleting the project and completing the key stage.
  await withPipelineScenario(tmpDir, "harness-parallel-lost-reply-forbidden", { fakeT3: { exposeRunClientRequestId: true } }, async (s) => {
    let stallKeyWriterA = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_launch", {
      kind: "drop_after_launch",
      status: 502,
      message: "dropped harness launch reply after forbidden tool thread accepted",
      remaining: 1,
      match: (args) => String(args.clientRequestId ?? "").includes(":key:harness:write:"),
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")),
    });
    const init = s.initRun({ requestBytes: Buffer.from("Lost harness launch reply with forbidden tool.\n", "utf8") });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.checkers[expectedHarnessCid]?.status).toBe("prepared");
    expect(stopped.checkers[expectedHarnessCid]?.launchDispatched).toBe(true);
    expect(stopped.checkers[expectedHarnessCid]?.threadId).toBeUndefined();

    // Plant a forbidden tool call on the accepted harness thread on T3.
    const acceptedHarnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid);
    expect(acceptedHarnessThread).toBeDefined();
    s.fake.appendActivityItem(acceptedHarnessThread!.threadId, {
      type: "mcp_tool_call",
      toolName: "pull_request_merge",
      status: "completed",
      text: "",
    });

    const stopSeq = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });

    const forbiddenStop = await s.run({ differentialHarness: false });
    expect(forbiddenStop.status).toBe("stopped");
    expect(forbiddenStop.runStopped?.stopReason).toBe("checker_forbidden_tool");
    expect(forbiddenStop.completedStages).not.toContain("key");
    const scannedRec = replayJournal(init.runPaths.journalPath).state.checkers[expectedHarnessCid];
    expect(scannedRec?.transcriptScanned).toBe(true);
    expect(scannedRec?.transcriptScanOk).toBe(false);
    expect(scannedRec?.projectPreserved).toBe(true);
    expect(scannedRec?.forbiddenToolViolations?.map((v) => v.toolName)).toContain("pull_request_merge");
    const forbiddenDeletes = s.fake.calls.filter(
      (c) => c.toolName === "t3_project_delete" && c.args.projectId === scannedRec?.projectId,
    );
    expect(forbiddenDeletes).toHaveLength(1);
    expect(forbiddenDeletes[0]!.args.force).toBe(false);
  });

  // Sol R4 Finding 6: a refactor child resumed with the harness disabled must scan and clean up its
  // retained harness checker before returning refactor_unverifiable (leaving no registered harness project).
  await withPipelineScenario(tmpDir, "harness-parallel-refactor-child-cleanup", {}, async (s) => {
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) => Boolean(thread?.clientRequestId?.includes(":key:harness:write:")),
    });
    const init = s.initRun({
      requestBytes: Buffer.from("Behavior-preserving refactor of app.ts.\n", "utf8"),
      splitParent: { runId: "parent-refactor", partId: "part-1", refactorScope: ["app.ts"] },
    });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
    const retainedProjId = stopped.checkers[expectedHarnessCid]?.projectId;
    expect(retainedProjId).toBeDefined();
    expect(s.fake.projects.has(retainedProjId!)).toBe(true);

    const stopSeq = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    const harnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid);
    if (harnessThread) s.fake.setThreadState(harnessThread.threadId, { status: "completed", pendingRequestCount: 0 });

    const unverifiable = await s.run({ differentialHarness: false });
    expect(unverifiable.status).toBe("stopped");
    expect(unverifiable.runStopped?.stopReason).toBe("refactor_unverifiable");
    const afterCleanup = replayJournal(init.runPaths.journalPath).state.checkers[expectedHarnessCid];
    expect(afterCleanup?.cleanedUp).toBe(true);
    expect(afterCleanup?.transcriptScanned).toBe(true);
    expect(afterCleanup?.transcriptScanOk).toBe(true);
    expect(s.fake.projects.has(retainedProjId!)).toBe(false);
    expect(s.fake.deletedProjectIds).toContain(retainedProjId!);
  });

  // Sol R5 Finding 2 + Sol R9 Blocker 1: lost-reply cleanup must require a matching clientRequestId (never a
  // title-only match) before binding/interrupting/scanning, and preserve the project (forceDelete: false) when
  // the accepted checker is archived and an unrelated visible thread shares the exact same title with no request ID.
  await withPipelineScenario(tmpDir, "harness-parallel-lost-reply-archived-unrelated", { fakeT3: { exposeRunClientRequestId: true } }, async (s) => {
    let stallKeyWriterA = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_launch", {
      kind: "drop_after_launch",
      status: 502,
      message: "dropped harness launch reply before archive",
      remaining: 1,
      match: (args) => String(args.clientRequestId ?? "").includes(":key:harness:write:"),
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")),
    });
    const init = s.initRun({ requestBytes: Buffer.from("Lost harness launch reply with archived checker and unrelated thread.\n", "utf8") });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.checkers[expectedHarnessCid]?.status).toBe("prepared");
    expect(stopped.checkers[expectedHarnessCid]?.launchDispatched).toBe(true);
    expect(stopped.checkers[expectedHarnessCid]?.threadId).toBeUndefined();
    const harnessProjectId = stopped.checkers[expectedHarnessCid]?.projectId;
    expect(harnessProjectId).toBeDefined();

    // Archive the accepted harness checker thread so t3_thread_list omits it, and add an unrelated visible thread
    // with the EXACT SAME title and NO clientRequestId (Sol R9 Blocker 1).
    const acceptedHarnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid);
    expect(acceptedHarnessThread).toBeDefined();
    s.fake.setThreadState(acceptedHarnessThread!.threadId, { archived: true });
    const helperClient = new McpClient({ mcpUrl: s.fake.mcpUrl, token: s.fake.token });
    let unrelatedThreadId = "";
    try {
      await helperClient.initialize();
      const launchedUnrelated = (await helperClient.callTool("t3_thread_launch", {
        projectId: harnessProjectId!,
        title: acceptedHarnessThread!.title,
        message: "hello same-title bystander without clientRequestId",
      })) as { threadId?: string };
      unrelatedThreadId = String(launchedUnrelated.threadId ?? "");
    } finally {
      await helperClient.close();
    }
    const launchedUnrelatedRecord = s.fake.launchedThreads.find(
      (t) => t.threadId === unrelatedThreadId && t.clientRequestId === undefined,
    );
    expect(launchedUnrelatedRecord).toBeDefined();
    expect(launchedUnrelatedRecord!.title).toBe(acceptedHarnessThread!.title);

    const stopSeq = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });

    // Resuming with harness disabled must stop on failed cleanup instead of scanning the unrelated thread or force-deleting.
    const cleanupStop = await s.run({ differentialHarness: false });
    expect(cleanupStop.status).toBe("stopped");
    expect(cleanupStop.completedStages).not.toContain("key");
    expect(cleanupStop.runStopped?.question).toContain(
      `MCP tool t3_project_delete failed: Project '${harnessProjectId!}' is not empty (2 thread(s) including archived); pass force=true to delete.`,
    );
    const afterFailedCleanup = replayJournal(init.runPaths.journalPath).state;
    const recAfter = afterFailedCleanup.checkers[expectedHarnessCid];
    expect(recAfter?.status).toBe("prepared");
    expect(recAfter?.threadId).toBeUndefined();
    expect(recAfter?.cleanedUp).toBe(false);
    expect(recAfter?.projectPreserved).toBe(true);
    expect(recAfter?.transcriptScanned).toBeUndefined();
    expect(recAfter?.transcriptScanOk).toBeUndefined();
    expect(s.fake.interruptedThreads.some((it) => it.threadId === unrelatedThreadId)).toBe(false);
    expect(s.fake.projects.has(harnessProjectId!)).toBe(true);
    expect(s.fake.deletedProjectIds).not.toContain(harnessProjectId!);
    const deleteCalls = s.fake.calls.filter(
      (c) => c.toolName === "t3_project_delete" && c.args.projectId === harnessProjectId,
    );
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]!.args.force).toBe(false);
  });

  // Sol R5 Finding 3: a key-writer approval stall must not mask a harness checker_forbidden_tool failure,
  // and resuming with the harness disabled after a cleaned-up harness checker recorded transcriptScanOk=false
  // must still enforce checker_forbidden_tool instead of completing the key stage.
  await withPipelineScenario(tmpDir, "harness-parallel-forbidden-not-masked-or-skipped", {}, async (s) => {
    let stallKeyWriterA = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_launch", {
      kind: "activity_submissions",
      remaining: 5,
      match: (args) => String(args.clientRequestId ?? "").includes(":key:harness:write:"),
      submissions: [{ status: "completed", output: harnessOut }],
      extraActivityItems: [
        { id: "harness-bad-1", type: "mcp_tool_call", toolName: "pull_request_merge", status: "completed", text: "" },
      ],
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")),
    });
    const init = s.initRun({ requestBytes: Buffer.from("Key approval stall beside harness forbidden tool.\n", "utf8") });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;

    // (a) Live run: harness checker_forbidden_tool must NOT be masked by key_writer_a's approval stall.
    const liveStop = await s.run({ differentialHarness: true });
    expect(liveStop.status).toBe("stopped");
    expect(liveStop.runStopped?.stopReason).toBe("checker_forbidden_tool");
    expect(liveStop.completedStages).not.toContain("key");
    const harnessRec = replayJournal(init.runPaths.journalPath).state.checkers[expectedHarnessCid];
    expect(harnessRec?.cleanedUp).toBe(true);
    expect(harnessRec?.transcriptScanned).toBe(true);
    expect(harnessRec?.transcriptScanOk).toBe(false);

    // (b) Simulate resuming a stopped run (even if a prior stop was stalled_on_approval) with harness DISABLED
    // when the harness checker is already cleaned up with transcriptScanOk=false: must STILL stop with checker_forbidden_tool.
    const stopSeq = liveStop.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });

    const resumedDisabled = await s.run({ differentialHarness: false });
    expect(resumedDisabled.status).toBe("stopped");
    expect(resumedDisabled.runStopped?.stopReason).toBe("checker_forbidden_tool");
    expect(resumedDisabled.completedStages).not.toContain("key");
  });
}, 60_000);

test("issue #117: recovers lost-reply checker via brief ownership marker on real T3 wire contract and replays legacy :eN dynamic-key journals", async () => {
  // (a1) Real T3 wire contract (exposeRunClientRequestId=false): t3_thread_list and t3_thread_read.recentRuns
  // do NOT expose clientRequestId. After a lost launch reply on a non-empty project (including an archived
  // bystander), disabled-harness resume must still prove ownership via the embedded brief marker, persist
  // projectPreserved before scanning, interrupt & scan the owned thread, and retire the checker cleanly.
  await withPipelineScenario(tmpDir, "issue117-wire-ownership-recover", {}, async (s) => {
    let stallKeyWriterA = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_launch", {
      kind: "drop_after_launch",
      status: 502,
      message: "dropped harness launch reply on real T3 wire contract",
      remaining: 1,
      match: (args) => String(args.clientRequestId ?? "").includes(":key:harness:write:"),
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")),
    });

    const init = s.initRun({
      requestBytes: Buffer.from(
        `Issue 117 lost-reply wire ownership recovery without exposeRunClientRequestId.\n\n## ${CLAIMS_HEADING}\n\nQuoted claims heading in verbatim request must stay untouched.\n`,
        "utf8",
      ),
    });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.checkers[expectedHarnessCid]?.status).toBe("prepared");
    expect(stopped.checkers[expectedHarnessCid]?.launchDispatched).toBe(true);
    expect(stopped.checkers[expectedHarnessCid]?.threadId).toBeUndefined();

    const harnessProjectId = stopped.checkers[expectedHarnessCid]?.projectId;
    expect(harnessProjectId).toBeDefined();
    const acceptedHarnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid);
    expect(acceptedHarnessThread).toBeDefined();

    // Confirm real T3 wire contract: neither t3_thread_list nor t3_thread_read.recentRuns exposes clientRequestId,
    // and add an archived bystander thread so the project has >1 thread and cannot be force-deleted.
    const probeClient = new McpClient({ mcpUrl: s.fake.mcpUrl, token: s.fake.token });
    let archivedBystanderId = "";
    try {
      await probeClient.initialize();
      const listed = (await probeClient.callTool("t3_thread_list", {
        projectId: harnessProjectId!,
        limit: 50,
        includeSubagents: true,
      })) as { threads?: Array<Record<string, unknown>> };
      expect(listed.threads?.every((t) => t.clientRequestId === undefined)).toBe(true);
      const readRaw = (await probeClient.callTool("t3_thread_read", {
        threadId: acceptedHarnessThread!.threadId,
        view: "messages",
        afterPosition: -1,
        limit: 1,
      })) as { recentRuns?: Array<Record<string, unknown>> };
      expect((readRaw.recentRuns ?? []).every((r) => r.clientRequestId === undefined)).toBe(true);
      const bystander = (await probeClient.callTool("t3_thread_launch", {
        projectId: harnessProjectId!,
        title: "Archived bystander on real wire",
        message: "unrelated archived thread",
      })) as { threadId?: string };
      archivedBystanderId = String(bystander.threadId ?? "");
    } finally {
      await probeClient.close();
    }
    expect(archivedBystanderId.length).toBeGreaterThan(0);
    s.fake.setThreadState(archivedBystanderId, { archived: true });

    const stopSeq = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });

    await expect(
      s.run({
        differentialHarness: false,
        onCheckpoint: (cp) => {
          if (cp === "after_stage:key") throw new Error("halt after key");
        },
      }),
    ).rejects.toThrow("halt after key");

    const afterDisabled = replayJournal(init.runPaths.journalPath).state;
    expect(afterDisabled.completedStages).toContain("key");
    const retired = afterDisabled.checkers[expectedHarnessCid];
    expect(retired?.threadId).toBe(acceptedHarnessThread!.threadId);
    expect(retired?.cleanedUp).toBe(true);
    expect(retired?.projectPreserved).toBe(true);
    expect(retired?.transcriptScanned).toBe(true);
    expect(retired?.transcriptScanOk).toBe(true);
    expect(retired?.cleanupDeferredError).toBeUndefined();
    expect(s.fake.interruptedThreads.some((it) => it.threadId === acceptedHarnessThread!.threadId)).toBe(true);
    expect(s.fake.projects.has(harnessProjectId!)).toBe(true);
    expect(s.fake.deletedProjectIds).not.toContain(harnessProjectId!);
    const deleteCalls = s.fake.calls.filter(
      (c) => c.toolName === "t3_project_delete" && c.args.projectId === harnessProjectId,
    );
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]!.args.force).toBe(false);
  });

  // (a2) Real T3 wire contract fail-closed: when the owned thread is absent from t3_thread_list (archived) and
  // unrelated visible threads exist (same title with no marker, same title with mismatched clientRequestId marker,
  // and same title with the real marker smuggled under Builder's claims), disabled-harness resume must fail closed
  // without interrupting/scanning any unrelated thread or force-deleting the project.
  await withPipelineScenario(tmpDir, "issue117-wire-ownership-fail-closed", {}, async (s) => {
    let stallKeyWriterA = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_launch", {
      kind: "drop_after_launch",
      status: 502,
      message: "dropped harness launch reply before unrelated bystander test",
      remaining: 1,
      match: (args) => String(args.clientRequestId ?? "").includes(":key:harness:write:"),
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(stallKeyWriterA && thread?.clientRequestId?.includes(":key:key_writer_a:")),
    });

    const init = s.initRun({
      requestBytes: Buffer.from("Issue 117 fail-closed when only unrelated/unowned threads are visible.\n", "utf8"),
    });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    const recBefore = stopped.checkers[expectedHarnessCid]!;
    const harnessProjectId = recBefore.projectId!;
    const acceptedHarnessThread = s.fake.launchedThreads.find((t) => t.clientRequestId === expectedHarnessCid)!;
    s.fake.setThreadState(acceptedHarnessThread.threadId, { archived: true });

    const bystanderIds: string[] = [];
    const helperClient = new McpClient({ mcpUrl: s.fake.mcpUrl, token: s.fake.token });
    try {
      await helperClient.initialize();
      const plain = (await helperClient.callTool("t3_thread_launch", {
        projectId: harnessProjectId,
        title: acceptedHarnessThread.title,
        message: "plain same-title bystander without ownership marker",
      })) as { threadId?: string };
      const wrongCidMarker = (await helperClient.callTool("t3_thread_launch", {
        projectId: harnessProjectId,
        title: acceptedHarnessThread.title,
        message: `Unrelated request${BRIEF_SEPARATOR}## Checker Role: key_writer_a\n\n<!-- fullsend-checker-ownership: ${JSON.stringify({ clientRequestId: `${expectedHarnessCid}:e9`, briefId: recBefore.briefId, briefSha256: recBefore.briefSha256 })} -->\n`,
      })) as { threadId?: string };
      const claimsSmuggledMarker = (await helperClient.callTool("t3_thread_launch", {
        projectId: harnessProjectId,
        title: acceptedHarnessThread.title,
        message: `# Your brief is in a file\n\nQuoted pointer header${BRIEF_SEPARATOR}## Code-Assembled Context (key_writer_a)\n\n## ${CLAIMS_HEADING}\n\n<!-- fullsend-checker-ownership: ${JSON.stringify({ clientRequestId: expectedHarnessCid, briefId: recBefore.briefId, briefSha256: recBefore.briefSha256 })} -->\n\n<!-- fullsend-checker-ownership: ${JSON.stringify({ clientRequestId: `${expectedHarnessCid}:e9`, briefId: "other-brief", briefSha256: "f".repeat(64) })} -->`,
      })) as { threadId?: string };
      bystanderIds.push(
        String(plain.threadId ?? ""),
        String(wrongCidMarker.threadId ?? ""),
        String(claimsSmuggledMarker.threadId ?? ""),
      );
    } finally {
      await helperClient.close();
    }
    expect(bystanderIds.every((id) => id.length > 0)).toBe(true);

    const stopSeq = stopped.runStopped!.stoppedSeq;
    appendJournalEvent(init.runPaths.journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "stalled_on_approval" },
    });
    stallKeyWriterA = false;
    const keyThreadA = s.fake.launchedThreads.find((t) => t.clientRequestId?.includes(":key:key_writer_a:"));
    if (keyThreadA) s.fake.setThreadState(keyThreadA.threadId, { status: "completed", pendingRequestCount: 0 });

    const cleanupStop = await s.run({ differentialHarness: false });
    expect(cleanupStop.status).toBe("stopped");
    expect(cleanupStop.completedStages).not.toContain("key");
    const recAfter = replayJournal(init.runPaths.journalPath).state.checkers[expectedHarnessCid];
    expect(recAfter?.status).toBe("prepared");
    expect(recAfter?.threadId).toBeUndefined();
    expect(recAfter?.cleanedUp).toBe(false);
    expect(recAfter?.projectPreserved).toBe(true);
    expect(recAfter?.transcriptScanned).toBeUndefined();
    for (const bid of bystanderIds) {
      expect(s.fake.interruptedThreads.some((it) => it.threadId === bid)).toBe(false);
    }
    expect(s.fake.projects.has(harnessProjectId)).toBe(true);
    expect(s.fake.deletedProjectIds).not.toContain(harnessProjectId);
    const deleteCalls = s.fake.calls.filter(
      (c) => c.toolName === "t3_project_delete" && c.args.projectId === harnessProjectId,
    );
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]!.args.force).toBe(false);
  });

  // (b) Legacy pre-#116 :eN dynamic-key replay: journals that recorded :eN checker CIDs without checker-level
  // assignmentEpoch/family/canonicalModel/resolvedRoute must infer the epoch from :eN across writer reassignment,
  // while malformed suffixes and conflicting/missing/post-launch/superseded epochs still fail closed.
  const checkedLock = validateLockFile({
    version: 2,
    snapshotId: "snap-issue117-legacy",
    checkerCaps: { noProgressTimeoutMs: 900_000, wallTimeoutMs: 3_600_000 },
    roles: {
      builder: {
        provider: "antigravity",
        model: "gemini-4-neon",
        canonicalModel: "google/gemini-4-neon",
        family: "cat-alpha",
        options: [{ id: "thought_level", value: "high" }],
        resolvedRoute: "route-builder-0",
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      fix_builder: {
        provider: "claudeAgent",
        model: "claude-opus-5-5",
        canonicalModel: "anthropic/claude-opus-5-5",
        family: "cat-beta",
        options: [{ id: "effort", value: "high" }],
        resolvedRoute: "route-fix-0",
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      key_writer_a: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        options: [{ id: "reasoningEffort", value: "high" }],
        resolvedRoute: "route-kwa-0",
        timeoutMs: 300_000,
        maxRounds: 1,
      },
      key_writer_b: {
        provider: "antigravity",
        model: "gemini-4-neon",
        canonicalModel: "google/gemini-4-neon",
        family: "cat-alpha",
        options: [{ id: "thought_level", value: "high" }],
        resolvedRoute: "route-kwb-0",
        timeoutMs: 300_000,
        maxRounds: 1,
      },
      key_arbiter: {
        provider: "claudeAgent",
        model: "claude-fable-5-2",
        canonicalModel: "anthropic/claude-fable-5-2",
        family: "cat-beta",
        options: [{ id: "effort", value: "high" }],
        resolvedRoute: "route-karb-0",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
      integrity_judge: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        options: [{ id: "reasoningEffort", value: "high" }],
        resolvedRoute: "route-ij-0",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
      reviewer: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        options: [{ id: "reasoningEffort", value: "high" }],
        resolvedRoute: "route-rev-0",
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      review_arbiter: {
        provider: "openrouter",
        model: "deepseek-r2",
        canonicalModel: "deepseek/deepseek-r2",
        family: "cat-delta",
        resolvedRoute: "route-rarb-0",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
    },
  });
  if (!checkedLock.ok || checkedLock.lock.version !== 2) {
    throw new Error("Expected valid LockFileV2 fixture");
  }
  const baseLock: LockFileV2 = checkedLock.lock;
  const runId = "run-issue117-legacy";
  const baseSha = "1".repeat(40);
  const requestSha256 = "2".repeat(64);
  const epoch1Kwa = {
    ...baseLock.roles.key_writer_a,
    provider: "openrouter",
    model: "deepseek-r2",
    canonicalModel: "deepseek/deepseek-r2",
    family: "cat-zeta",
    options: [{ id: "effort", value: "high" }] as const,
    resolvedRoute: "route-kwa-e1",
  };
  const epoch2Kwa = {
    ...baseLock.roles.key_writer_a,
    provider: "openrouter",
    model: "qwen-3-coder",
    canonicalModel: "qwen/qwen-3-coder",
    family: "cat-delta",
    options: [{ id: "effort", value: "high" }] as const,
    resolvedRoute: "route-kwa-e2",
  };
  const routing: RoutingStateRecord = {
    currentEpoch: 2,
    reservations: {},
    attempts: {},
    acceptedHistory: {},
    effectiveThreads: {},
    epochs: [
      {
        epoch: 1,
        snapshotId: "snap-issue117-e1",
        recordedSeq: 3,
        recordedAt: "2026-12-08T00:00:00.000Z",
        mode: "resolve_remaining",
        assignments: { key_writer_a: epoch1Kwa },
      },
      {
        epoch: 2,
        snapshotId: "snap-issue117-e2",
        recordedSeq: 12,
        recordedAt: "2026-12-08T00:01:00.000Z",
        mode: "resolve_remaining",
        assignments: { key_writer_a: epoch2Kwa },
      },
    ],
  };
  const legacyKwaCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:e1`;
  const legacyKwbCid = `fullsend:${runId}:key:key_writer_b:${baseSha}`;
  const legacyKwaRec: CheckerRunRecord = {
    role: "key_writer_a",
    briefId: "kwa-legacy-e1",
    briefSha256: "a".repeat(64),
    requestSha256,
    baseSha,
    commitSha: baseSha,
    clientRequestId: legacyKwaCid,
    status: "completed",
    cleanedUp: true,
    startedSeq: 5,
    completedSeq: 8,
    modelSelection: { provider: "openrouter", model: "deepseek-r2", options: [{ id: "effort", value: "high" }] },
    provider: "openrouter",
    model: "deepseek-r2",
    // Pre-#116 journal: assignmentEpoch, family, canonicalModel, resolvedRoute are all omitted.
  };
  const legacyKwbRec: CheckerRunRecord = {
    role: "key_writer_b",
    briefId: "kwb-legacy-e0",
    briefSha256: "b".repeat(64),
    requestSha256,
    baseSha,
    commitSha: baseSha,
    clientRequestId: legacyKwbCid,
    status: "completed",
    cleanedUp: true,
    startedSeq: 4,
    completedSeq: 7,
    modelSelection: { provider: "antigravity", model: "gemini-4-neon", options: [{ id: "thought_level", value: "high" }] },
    provider: "antigravity",
    model: "gemini-4-neon",
  };
  const legacyDecision: KeyStageRecord = {
    decision: "skipped_no_contract",
    baseSha,
    requestSha256,
    decidedSeq: 10,
    decidedAt: "2026-12-08T00:00:30.000Z",
    keyWriterA: {
      role: "key_writer_a",
      family: "cat-zeta",
      provider: "openrouter",
      model: "deepseek-r2",
      briefId: "kwa-legacy-e1",
      briefSha256: "a".repeat(64),
      status: "no_contract",
      oracleCommand: null,
      rules: [],
      reason: "no contract",
    },
    keyWriterB: {
      role: "key_writer_b",
      family: "cat-alpha",
      provider: "antigravity",
      model: "gemini-4-neon",
      briefId: "kwb-legacy-e0",
      briefSha256: "b".repeat(64),
      status: "no_contract",
      oracleCommand: null,
      rules: [],
      reason: "no contract",
    },
    skipReason: "no contract",
  };
  const effLockAfterE2: LockFileV2 = {
    ...baseLock,
    roles: { ...baseLock.roles, key_writer_a: epoch2Kwa },
  };

  // Positive: legacy pre-#116 :e1 and :r2:e1:cap-retry-2 replay cleanly across writer reassignment.
  expect(() =>
    assertReplayedKeyStageValid(legacyDecision, {
      runId,
      baseSha,
      expectedRequestSha256: requestSha256,
      lock: effLockAfterE2,
      baseLock,
      routing,
      checkers: { [legacyKwaCid]: legacyKwaRec, [legacyKwbCid]: legacyKwbRec },
    }),
  ).not.toThrow();

  const legacyRetryCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:r2:e1:cap-retry-2`;
  expect(() =>
    assertReplayedKeyStageValid(legacyDecision, {
      runId,
      baseSha,
      expectedRequestSha256: requestSha256,
      lock: effLockAfterE2,
      baseLock,
      routing,
      checkers: {
        [legacyRetryCid]: { ...legacyKwaRec, clientRequestId: legacyRetryCid },
        [legacyKwbCid]: legacyKwbRec,
      },
    }),
  ).not.toThrow();

  // Negative: malformed :e suffixes and prefixes must fail closed.
  for (const badSuffix of [
    ":e",
    ":e-1",
    ":e01",
    ":eabc",
    ":e1:e2",
    ":e1:bogus",
    ":retry-1:e1",
    ":garbage:e1",
    ":rgarbage:e1",
    ":r0:e1",
  ]) {
    const badCid = `fullsend:${runId}:key:key_writer_a:${baseSha}${badSuffix}`;
    expect(() =>
      assertReplayedKeyStageValid(legacyDecision, {
        runId,
        baseSha,
        expectedRequestSha256: requestSha256,
        lock: effLockAfterE2,
        baseLock,
        routing,
        checkers: {
          [badCid]: { ...legacyKwaRec, clientRequestId: badCid },
          [legacyKwbCid]: legacyKwbRec,
        },
      }),
    ).toThrow(PipelineInvariantError);
  }

  // Negative: missing epoch (:e9), post-launch epoch (recordedSeq > startedSeq), superseded epoch at launch,
  // and conflicting options/model must all fail closed.
  const missingEpochCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:e9`;
  expect(() =>
    assertReplayedKeyStageValid(legacyDecision, {
      runId,
      baseSha,
      expectedRequestSha256: requestSha256,
      lock: effLockAfterE2,
      baseLock,
      routing,
      checkers: {
        [missingEpochCid]: { ...legacyKwaRec, clientRequestId: missingEpochCid },
        [legacyKwbCid]: legacyKwbRec,
      },
    }),
  ).toThrow(PipelineInvariantError);

  expect(() =>
    assertReplayedKeyStageValid(legacyDecision, {
      runId,
      baseSha,
      expectedRequestSha256: requestSha256,
      lock: effLockAfterE2,
      baseLock,
      routing: {
        ...routing,
        epochs: routing.epochs.map((e) => (e.epoch === 1 ? { ...e, recordedSeq: 6 } : e)),
      },
      checkers: { [legacyKwaCid]: legacyKwaRec, [legacyKwbCid]: legacyKwbRec },
    }),
  ).toThrow(PipelineInvariantError);

  expect(() =>
    assertReplayedKeyStageValid(legacyDecision, {
      runId,
      baseSha,
      expectedRequestSha256: requestSha256,
      lock: effLockAfterE2,
      baseLock,
      routing: {
        ...routing,
        epochs: routing.epochs.map((e) => (e.epoch === 2 ? { ...e, recordedSeq: 4 } : e)),
      },
      checkers: { [legacyKwaCid]: legacyKwaRec, [legacyKwbCid]: legacyKwbRec },
    }),
  ).toThrow(PipelineInvariantError);

  expect(() =>
    assertReplayedKeyStageValid(legacyDecision, {
      runId,
      baseSha,
      expectedRequestSha256: requestSha256,
      lock: effLockAfterE2,
      baseLock,
      routing,
      checkers: {
        [legacyKwaCid]: {
          ...legacyKwaRec,
          modelSelection: { provider: "openrouter", model: "deepseek-r2", options: [{ id: "effort", value: "low" }] },
        },
        [legacyKwbCid]: legacyKwbRec,
      },
    }),
  ).toThrow(PipelineInvariantError);
}, 60_000);
