import { describe, expect, test } from "bun:test";
import { reportRunLifecycle } from "./run_report_lifecycle.ts";

describe("fullsend_run_report lifecycle (L4b)", () => {
  test("start, resume, worker, and child run report ordering and originThreadId persistence", async () => {
    // 1. start detached records originThreadId and sends started synchronously before returning
    const startDetached = await reportRunLifecycle({
      action: "start",
      mode: "detached",
      runId: "run-start-det",
      envThreadId: "thread-origin-1",
      recordedOriginThreadId: null,
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: null,
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: null,
      elapsedMs: 0,
      mcpBehavior: "ok",
    });
    expect(startDetached).toEqual({
      originThreadId: "thread-origin-1",
      reports: [{ status: "started", runId: "run-start-det", originThreadId: "thread-origin-1", question: null }],
      crashQuestion: null,
      outcome: "detached",
      startedBeforeProceed: true,
      startedWaitMs: 0,
      heartbeatsAfterExit: 0,
      reportConnectionAttempted: true,
      journalWarnings: 0,
      preRunWarnings: 0,
    });

    // 2. resume (proceed) sends started again using recorded originThreadId, ignoring current envThreadId
    const resumeProceed = await reportRunLifecycle({
      action: "resume",
      mode: "detached",
      runId: "run-resume-1",
      envThreadId: "thread-other-shell",
      recordedOriginThreadId: "thread-origin-1",
      isChildRun: false,
      resumeOutcome: "proceed",
      pipelineOutcome: null,
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: null,
      elapsedMs: 0,
      mcpBehavior: "ok",
    });
    expect(resumeProceed).toEqual({
      originThreadId: "thread-origin-1",
      reports: [{ status: "started", runId: "run-resume-1", originThreadId: "thread-origin-1", question: null }],
      crashQuestion: null,
      outcome: "detached",
      startedBeforeProceed: true,
      startedWaitMs: 0,
      heartbeatsAfterExit: 0,
      reportConnectionAttempted: true,
      journalWarnings: 0,
      preRunWarnings: 0,
    });

    // 3. resume that does not proceed (still_stopped / already_completed) sends nothing
    const resumeStopped = await reportRunLifecycle({
      action: "resume",
      mode: "foreground",
      runId: "run-resume-2",
      envThreadId: "thread-other-shell",
      recordedOriginThreadId: "thread-origin-1",
      isChildRun: false,
      resumeOutcome: "still_stopped",
      pipelineOutcome: null,
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: null,
      elapsedMs: 0,
      mcpBehavior: "ok",
    });
    expect(resumeStopped.reports).toEqual([]);
    expect(resumeStopped.outcome).toBe("stopped");
    expect(resumeStopped.startedBeforeProceed).toBeNull();

    // 4. child run never records originThreadId, never reports, and opens no MCP connection
    const childWorker = await reportRunLifecycle({
      action: "worker",
      mode: null,
      runId: "run-child-1",
      envThreadId: "thread-parent-1",
      recordedOriginThreadId: null,
      isChildRun: true,
      resumeOutcome: null,
      pipelineOutcome: "completed",
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: null,
      elapsedMs: 1_200_000,
      mcpBehavior: "ok",
    });
    expect(childWorker).toEqual({
      originThreadId: null,
      reports: [],
      crashQuestion: null,
      outcome: "completed",
      startedBeforeProceed: null,
      startedWaitMs: null,
      heartbeatsAfterExit: 0,
      reportConnectionAttempted: false,
      journalWarnings: 0,
      preRunWarnings: 0,
    });
  });

  test("heartbeat timing, cleanup on exit, stopped question, completed, and crash reporting", async () => {
    // 1. worker runs 1,250,000 ms -> 2 heartbeats (600s, 1200s), then stopped with owner question, 0 after exit
    const workerStopped = await reportRunLifecycle({
      action: "worker",
      mode: null,
      runId: "run-hb-1",
      envThreadId: "thread-worker-env",
      recordedOriginThreadId: "thread-origin-2",
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: "stopped",
      stopQuestion: "Pick target branch?",
      errorMessage: null,
      refusedQuestion: null,
      elapsedMs: 1_250_000,
      mcpBehavior: "ok",
    });
    expect(workerStopped.reports).toEqual([
      { status: "heartbeat", runId: "run-hb-1", originThreadId: "thread-origin-2", question: null },
      { status: "heartbeat", runId: "run-hb-1", originThreadId: "thread-origin-2", question: null },
      { status: "stopped", runId: "run-hb-1", originThreadId: "thread-origin-2", question: "Pick target branch?" },
    ]);
    expect(workerStopped.heartbeatsAfterExit).toBe(0);
    expect(workerStopped.outcome).toBe("stopped");

    // 2. unhandled error sends stopped with crash question containing errorMessage and resume command
    const workerCrash = await reportRunLifecycle({
      action: "worker",
      mode: null,
      runId: "run-crash-1",
      envThreadId: null,
      recordedOriginThreadId: "thread-origin-2",
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: "error",
      stopQuestion: null,
      errorMessage: "Disk full during build",
      refusedQuestion: null,
      elapsedMs: 600_000,
      mcpBehavior: "ok",
    });
    expect(workerCrash.reports).toEqual([
      { status: "heartbeat", runId: "run-crash-1", originThreadId: "thread-origin-2", question: null },
      { status: "stopped", runId: "run-crash-1", originThreadId: "thread-origin-2", question: null },
    ]);
    expect(workerCrash.crashQuestion).toEqual({ includesError: true, includesResumeCommand: true });
    expect(workerCrash.heartbeatsAfterExit).toBe(0);
    expect(workerCrash.outcome).toBe("error");
  });

  test("pre-run refused helper sends refused with no runId when thread id is set, and warns to stderr on failure", async () => {
    const okRefused = await reportRunLifecycle({
      action: "refused",
      mode: null,
      runId: null,
      envThreadId: "thread-origin-3",
      recordedOriginThreadId: null,
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: null,
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: "Repo is locked on GitHub; add it to lockedRepos.",
      elapsedMs: 0,
      mcpBehavior: "ok",
    });
    expect(okRefused).toEqual({
      originThreadId: null,
      reports: [
        {
          status: "refused",
          runId: null,
          originThreadId: "thread-origin-3",
          question: "Repo is locked on GitHub; add it to lockedRepos.",
        },
      ],
      crashQuestion: null,
      outcome: "refused",
      startedBeforeProceed: null,
      startedWaitMs: null,
      heartbeatsAfterExit: 0,
      reportConnectionAttempted: true,
      journalWarnings: 0,
      preRunWarnings: 0,
    });

    const failedRefused = await reportRunLifecycle({
      action: "refused",
      mode: null,
      runId: null,
      envThreadId: "thread-origin-3",
      recordedOriginThreadId: null,
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: null,
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: "Repo is locked.",
      elapsedMs: 0,
      mcpBehavior: "unknown_tool",
    });
    expect(failedRefused.outcome).toBe("refused");
    expect(failedRefused.preRunWarnings).toBe(1);
    expect(failedRefused.journalWarnings).toBe(0);

    const noThreadRefused = await reportRunLifecycle({
      action: "refused",
      mode: null,
      runId: null,
      envThreadId: null,
      recordedOriginThreadId: null,
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: null,
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: "Repo is locked.",
      elapsedMs: 0,
      mcpBehavior: "ok",
    });
    expect(noThreadRefused.reports).toEqual([]);
    expect(noThreadRefused.reportConnectionAttempted).toBe(false);
    expect(noThreadRefused.preRunWarnings).toBe(0);
  });

  test("report failures (unknown_tool, unreachable, timeout) leave outcome unchanged and deduplicate journal warnings", async () => {
    const unknownTool = await reportRunLifecycle({
      action: "start",
      mode: "foreground",
      runId: "run-fail-1",
      envThreadId: "thread-origin-4",
      recordedOriginThreadId: null,
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: "completed",
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: null,
      elapsedMs: 1_200_000,
      mcpBehavior: "unknown_tool",
    });
    expect(unknownTool.outcome).toBe("completed");
    expect(unknownTool.reports.length).toBe(4); // started + 2 heartbeats + completed
    expect(unknownTool.journalWarnings).toBe(1); // deduplicated across all 4 failures
    expect(unknownTool.startedWaitMs).toBe(0);

    const timedOut = await reportRunLifecycle({
      action: "start",
      mode: "detached",
      runId: "run-fail-2",
      envThreadId: "thread-origin-4",
      recordedOriginThreadId: null,
      isChildRun: false,
      resumeOutcome: null,
      pipelineOutcome: null,
      stopQuestion: null,
      errorMessage: null,
      refusedQuestion: null,
      elapsedMs: 0,
      mcpBehavior: "timeout",
    });
    expect(timedOut.outcome).toBe("detached");
    expect(timedOut.startedBeforeProceed).toBe(true);
    expect(timedOut.startedWaitMs).toBe(10_000);
    expect(timedOut.journalWarnings).toBe(1);
  });
});
