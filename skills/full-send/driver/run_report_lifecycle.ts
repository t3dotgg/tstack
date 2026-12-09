import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendJournalEntry, JOURNAL_SCHEMA_VERSION, replayJournal } from "./journal.ts";
import {
  createRunReporter,
  formatCrashQuestion,
  HEARTBEAT_INTERVAL_MS,
  readOriginThreadIdFromEnv,
  REPORT_TIMEOUT_MS,
  type RunReportClock,
  type RunReportStatus,
  sendPreRunRefusedReport,
  startRunHeartbeat,
} from "./run_report.ts";
import type { McpToolCaller } from "./t3.ts";

export interface RunReportScenarioInput {
  readonly action: "start" | "resume" | "worker" | "refused";
  readonly mode: "detached" | "foreground" | null;
  readonly runId: string | null;
  readonly envThreadId: string | null;
  readonly recordedOriginThreadId: string | null;
  readonly isChildRun: boolean;
  readonly resumeOutcome: "proceed" | "still_stopped" | "already_completed" | null;
  readonly pipelineOutcome: "completed" | "stopped" | "error" | null;
  readonly stopQuestion: string | null;
  readonly errorMessage: string | null;
  readonly refusedQuestion: string | null;
  readonly elapsedMs: number;
  readonly mcpBehavior: "ok" | "unknown_tool" | "unreachable" | "timeout" | "expired_token" | "rejected_input";
}

export interface RecordedReportOutput {
  readonly status: RunReportStatus;
  readonly runId: string | null;
  readonly originThreadId: string;
  readonly question: string | null;
}

export interface RunReportScenarioOutput {
  readonly originThreadId: string | null;
  readonly reports: ReadonlyArray<RecordedReportOutput>;
  readonly crashQuestion: { readonly includesError: boolean; readonly includesResumeCommand: boolean } | null;
  readonly outcome: "detached" | "completed" | "stopped" | "error" | "refused";
  readonly startedBeforeProceed: boolean | null;
  readonly startedWaitMs: number | null;
  readonly heartbeatsAfterExit: number;
  readonly reportConnectionAttempted: boolean | null;
  readonly journalWarnings: number;
  readonly preRunWarnings: number;
}

interface FakeTimer {
  readonly id: number;
  readonly fn: () => void;
  nextDue: number;
  readonly intervalMs?: number;
  cleared: boolean;
}

export class FakeReportClock implements RunReportClock {
  nowMs = 0;
  private nextId = 1;
  private readonly timers: FakeTimer[] = [];

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.timers.push({ id, fn, nextDue: this.nowMs + Math.max(0, ms), cleared: false });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const t = this.timers.find((x) => x.id === handle);
    if (t) t.cleared = true;
  }

  setInterval(fn: () => void, ms: number): number {
    const id = this.nextId++;
    const step = Math.max(1, ms);
    this.timers.push({ id, fn, nextDue: this.nowMs + step, intervalMs: step, cleared: false });
    return id;
  }

  clearInterval(handle: unknown): void {
    this.clearTimeout(handle);
  }

  unref(_handle: unknown): void {
    // No-op in fake clock.
  }

  async advance(ms: number): Promise<void> {
    const target = this.nowMs + Math.max(0, ms);
    while (true) {
      let earliest: FakeTimer | undefined;
      for (const t of this.timers) {
        if (t.cleared) continue;
        if (t.nextDue <= target && (!earliest || t.nextDue < earliest.nextDue)) {
          earliest = t;
        }
      }
      if (!earliest) break;
      this.nowMs = earliest.nextDue;
      if (earliest.intervalMs !== undefined) {
        earliest.nextDue += earliest.intervalMs;
      } else {
        earliest.cleared = true;
      }
      earliest.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.nowMs = target;
    await Promise.resolve();
    await Promise.resolve();
  }
}

async function settleWithClock<T>(promise: Promise<T>, clock: FakeReportClock, maxAdvanceMs: number): Promise<T> {
  let settled = false;
  let value!: T;
  let error: unknown;
  let hasError = false;
  promise.then(
    (v) => {
      settled = true;
      value = v;
    },
    (e) => {
      settled = true;
      error = e;
      hasError = true;
    },
  );
  for (let i = 0; i < 20 && !settled; i += 1) {
    await Promise.resolve();
  }
  if (!settled) {
    await clock.advance(maxAdvanceMs);
  }
  for (let i = 0; i < 20 && !settled; i += 1) {
    await Promise.resolve();
  }
  if (hasError) throw error;
  return value;
}

function countJournalReportWarnings(journalPath: string): number {
  const raw = readFileSync(journalPath, "utf8").trim();
  if (!raw) return 0;
  let count = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as { type?: string };
    if (parsed.type === "run_report_warning") count += 1;
  }
  return count;
}

export async function reportRunLifecycle(input: RunReportScenarioInput): Promise<RunReportScenarioOutput> {
  const clock = new FakeReportClock();
  const env: Record<string, string | undefined> =
    input.envThreadId !== null ? { T3CODE_THREAD_ID: input.envThreadId } : {};

  let connectionAttempted = false;
  let pipelineEnded = false;
  let heartbeatsAfterExit = 0;
  const crashState: { text: string | null } = { text: null };
  const reports: RecordedReportOutput[] = [];

  const fakeClient: McpToolCaller = {
    async callTool<T = Record<string, unknown>>(
      _toolName: string,
      args: Record<string, unknown> = {},
    ): Promise<T> {
      const status = args.status as RunReportStatus;
      const runId = typeof args.runId === "string" ? args.runId : null;
      const originThreadId = String(args.originThreadId ?? "");
      const rawQuestion = typeof args.question === "string" ? args.question : null;
      const isCrashStopped = status === "stopped" && input.pipelineOutcome === "error";
      if (isCrashStopped) {
        crashState.text = rawQuestion;
      }
      if (status === "heartbeat" && pipelineEnded) {
        heartbeatsAfterExit += 1;
      }
      reports.push({
        status,
        runId,
        originThreadId,
        question: isCrashStopped ? null : rawQuestion,
      });

      switch (input.mcpBehavior) {
        case "ok":
          return {} as T;
        case "unknown_tool":
          throw new Error("Unknown tool: fullsend_run_report");
        case "unreachable":
          throw new Error("T3 unreachable: ECONNREFUSED");
        case "expired_token":
          throw new Error("Unauthorized: headless token expired");
        case "rejected_input":
          throw new Error("Invalid input rejected by T3");
        case "timeout":
          return new Promise<T>(() => {});
      }
    },
  };

  const openClient = async () => {
    connectionAttempted = true;
    return { client: fakeClient };
  };

  const tmpDir = mkdtempSync(join(tmpdir(), "fullsend-report-lifecycle-"));
  try {
    if (input.action === "refused") {
      let preRunWarnings = 0;
      const resPromise = sendPreRunRefusedReport({
        question: input.refusedQuestion ?? "",
        stateDir: tmpDir,
        env,
        clock,
        timeoutMs: REPORT_TIMEOUT_MS,
        openClient,
        stderrWrite: () => {
          preRunWarnings += 1;
        },
      });
      await settleWithClock(resPromise, clock, REPORT_TIMEOUT_MS);
      const reporting = readOriginThreadIdFromEnv(env) !== undefined;
      return {
        originThreadId: null,
        reports,
        crashQuestion: null,
        outcome: "refused",
        startedBeforeProceed: null,
        startedWaitMs: null,
        heartbeatsAfterExit: 0,
        reportConnectionAttempted: reports.length > 0 ? true : reporting ? null : false,
        journalWarnings: 0,
        preRunWarnings,
      };
    }

    const runId = input.runId!;
    const journalPath = join(tmpDir, "journal.jsonl");
    const initialOrigin =
      input.action === "start"
        ? input.isChildRun
          ? undefined
          : readOriginThreadIdFromEnv(env)
        : input.isChildRun
          ? undefined
          : input.recordedOriginThreadId ?? undefined;

    appendJournalEntry(journalPath, {
      seq: 1,
      ts: new Date(0).toISOString(),
      runId,
      type: "run_created",
      stage: "intake",
      transitionId: `${runId}:init`,
      payload: {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        pipelineMode: "full",
        repoRoot: tmpDir,
        repoSlug: "owner/repo",
        baseSha: "0".repeat(40),
        requestPath: join(tmpDir, "request.txt"),
        requestSha256: "a".repeat(64),
        requestBytesLength: 10,
        ...(initialOrigin ? { originThreadId: initialOrigin } : {}),
        ...(input.isChildRun ? { splitParent: { runId: "parent-run", partId: "part-1" } } : {}),
      },
    });

    const replayed = replayJournal(journalPath).state;
    const persistedOrigin = replayed.splitParent ? null : (replayed.originThreadId ?? null);
    const reporting = persistedOrigin !== null;
    const sendsStarted =
      reporting && (input.action === "start" || (input.action === "resume" && input.resumeOutcome === "proceed"));

    const reporter = reporting
      ? createRunReporter({
          stateDir: tmpDir,
          env,
          runId,
          journalPath,
          clock,
          timeoutMs: REPORT_TIMEOUT_MS,
          openClient,
        })
      : undefined;

    let startedBeforeProceed: boolean | null = null;
    let startedWaitMs: number | null = null;

    if (sendsStarted && reporter && persistedOrigin) {
      const beforeMs = clock.nowMs;
      await settleWithClock(
        reporter.report({ status: "started", runId, originThreadId: persistedOrigin }, "intake"),
        clock,
        REPORT_TIMEOUT_MS,
      );
      startedWaitMs = clock.nowMs - beforeMs;
      startedBeforeProceed = true;
    }

    const runsPipeline =
      input.action === "worker" ||
      (input.action === "start" && input.mode === "foreground") ||
      (input.action === "resume" && input.mode === "foreground" && input.resumeOutcome === "proceed");

    let outcome: RunReportScenarioOutput["outcome"];
    if (!runsPipeline) {
      if (input.action === "start") {
        outcome = "detached";
      } else if (input.action === "resume") {
        if (input.resumeOutcome === "still_stopped") outcome = "stopped";
        else if (input.resumeOutcome === "already_completed") outcome = "completed";
        else outcome = "detached";
      } else {
        outcome = "detached";
      }
    } else {
      const heartbeat =
        reporter && persistedOrigin
          ? startRunHeartbeat({
              reporter,
              runId,
              originThreadId: persistedOrigin,
              clock,
              intervalMs: HEARTBEAT_INTERVAL_MS,
            })
          : undefined;

      try {
        await clock.advance(input.elapsedMs);
        pipelineEnded = true;
        heartbeat?.stop();

        if (reporter && persistedOrigin) {
          if (input.pipelineOutcome === "completed") {
            await settleWithClock(
              reporter.report({ status: "completed", runId, originThreadId: persistedOrigin }, "report"),
              clock,
              REPORT_TIMEOUT_MS,
            );
          } else if (input.pipelineOutcome === "stopped") {
            await settleWithClock(
              reporter.report(
                {
                  status: "stopped",
                  runId,
                  originThreadId: persistedOrigin,
                  question: input.stopQuestion ?? "",
                },
                "intake",
              ),
              clock,
              REPORT_TIMEOUT_MS,
            );
          } else if (input.pipelineOutcome === "error") {
            const err = new Error(input.errorMessage ?? "unhandled error");
            await settleWithClock(
              reporter.report(
                {
                  status: "stopped",
                  runId,
                  originThreadId: persistedOrigin,
                  question: formatCrashQuestion(runId, err),
                },
                "intake",
              ),
              clock,
              REPORT_TIMEOUT_MS,
            );
          }
        }
      } finally {
        heartbeat?.stop();
      }

      // Advance fake clock 1,800,000 ms after exit to verify no post-exit heartbeats fire.
      await clock.advance(1_800_000);
      outcome = input.pipelineOutcome!;
    }

    const crashQuestion =
      reporting && input.pipelineOutcome === "error"
        ? {
            includesError:
              crashState.text !== null &&
              input.errorMessage !== null &&
              crashState.text.includes(input.errorMessage),
            includesResumeCommand:
              crashState.text !== null && crashState.text.includes(`fullsend resume ${runId}`),
          }
        : null;

    const reportConnectionAttempted: boolean | null =
      reports.length > 0 ? connectionAttempted : reporting ? null : false;

    return {
      originThreadId: persistedOrigin,
      reports,
      crashQuestion,
      outcome,
      startedBeforeProceed,
      startedWaitMs,
      heartbeatsAfterExit,
      reportConnectionAttempted,
      journalWarnings: countJournalReportWarnings(journalPath),
      preRunWarnings: 0,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
