import { openMcpClient, type DriverOptions } from "./driver.ts";
import { appendJournalEvent, type JournalStage } from "./journal.ts";
import type { McpClient, McpToolCaller } from "./t3.ts";

export const FULLSEND_RUN_REPORT_TOOL = "fullsend_run_report";
/** Per-call timeout for fullsend_run_report (D6 / R15). */
export const REPORT_TIMEOUT_MS = 10_000;
/** Heartbeat interval while runPipeline is running (C2 / R08). */
export const HEARTBEAT_INTERVAL_MS = 600_000;

export type RunReportStatus = "started" | "heartbeat" | "stopped" | "refused" | "completed";

export interface RunReportInput {
  readonly status: RunReportStatus;
  readonly runId?: string;
  readonly originThreadId: string;
  readonly question?: string;
}

export interface RunReportClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  unref?(handle: unknown): void;
}

export const SYSTEM_REPORT_CLOCK: RunReportClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
  unref: (handle) => {
    const maybe = handle as { unref?: () => void } | null | undefined;
    maybe?.unref?.();
  },
};

export interface RunReportResult {
  readonly ok: boolean;
  readonly warning?: string;
  readonly reason?: string;
  /** True when the report was cancelled before it was dispatched (no tool call was made). */
  readonly skipped?: boolean;
}

export interface RunReportCallOptions {
  /**
   * Checked before the connection is opened and again once it is open; when it returns true the
   * report is dropped without calling the tool (a stopped heartbeat must never be dispatched late).
   */
  readonly isCancelled?: () => boolean;
}

export interface RunReporter {
  report(input: RunReportInput, stage?: JournalStage, callOpts?: RunReportCallOptions): Promise<RunReportResult>;
}

export interface RunReporterOptions {
  readonly driverOpts?: DriverOptions;
  readonly stateDir: string;
  readonly env?: Record<string, string | undefined>;
  readonly runId?: string;
  readonly journalPath?: string;
  readonly clock?: RunReportClock;
  readonly timeoutMs?: number;
  readonly seenReasons?: Set<string>;
  readonly openClient?: () => Promise<{ readonly client: McpToolCaller; readonly owned?: McpClient }>;
  readonly onPreRunWarning?: (warning: string) => void;
}

export function readOriginThreadIdFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env.T3CODE_THREAD_ID;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildRunReportArgs(input: RunReportInput): Record<string, unknown> {
  const args: Record<string, unknown> = {
    status: input.status,
    originThreadId: input.originThreadId,
  };
  if (input.status !== "refused" && input.runId !== undefined) {
    args.runId = input.runId;
  }
  if (input.question !== undefined) {
    args.question = input.question;
  }
  return args;
}

export function formatCrashQuestion(runId: string, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  return `Run crashed with an unhandled error: ${detail}. Resume with: fullsend resume ${runId}`;
}

export function normalizeReportFailureReason(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("timed out") || msg.includes("timeout")) return "timeout";
  if (
    msg.includes("unknown tool") ||
    msg.includes("tool not found") ||
    msg.includes("method not found") ||
    msg.includes("not a known tool")
  ) {
    return "unknown_tool";
  }
  if (msg.includes("expired") || msg.includes("unauthorized") || msg.includes("401")) {
    return "expired_token";
  }
  if (
    msg.includes("invalid") ||
    msg.includes("rejected") ||
    msg.includes("validation") ||
    msg.includes("bad request") ||
    msg.includes("400")
  ) {
    return "rejected_input";
  }
  if (
    msg.includes("econnrefused") ||
    msg.includes("unreachable") ||
    msg.includes("fetch failed") ||
    msg.includes("enotfound") ||
    msg.includes("server runtime") ||
    msg.includes("enoent") ||
    msg.includes("network")
  ) {
    return "unreachable";
  }
  return msg.slice(0, 80) || "unknown_error";
}

export function createRunReporter(opts: RunReporterOptions): RunReporter {
  const clock = opts.clock ?? SYSTEM_REPORT_CLOCK;
  const timeoutMs = opts.timeoutMs ?? REPORT_TIMEOUT_MS;
  const seenReasons = opts.seenReasons ?? new Set<string>();
  const env = opts.env ?? process.env;

  return {
    async report(
      input: RunReportInput,
      stage: JournalStage = "intake",
      callOpts: RunReportCallOptions = {},
    ): Promise<RunReportResult> {
      const isCancelled = callOpts.isCancelled ?? (() => false);
      if (isCancelled()) return { ok: true, skipped: true };
      const args = buildRunReportArgs(input);
      let timerHandle: unknown;
      let timedOut = false;
      let skipped = false;

      const callPromise = (async (): Promise<void> => {
        const conn = opts.openClient
          ? await opts.openClient()
          : await openMcpClient(opts.driverOpts ?? {}, opts.stateDir, env);
        try {
          if (timedOut) return;
          if (isCancelled()) {
            skipped = true;
            return;
          }
          await conn.client.callTool(FULLSEND_RUN_REPORT_TOOL, args);
        } finally {
          if (conn.owned) {
            await conn.owned.close().catch(() => {});
          }
        }
      })();

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timerHandle = clock.setTimeout(() => {
          timedOut = true;
          reject(new Error(`fullsend_run_report timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        clock.unref?.(timerHandle);
      });

      try {
        await Promise.race([callPromise, timeoutPromise]);
        return skipped ? { ok: true, skipped: true } : { ok: true };
      } catch (err) {
        // Prevent unhandled rejection if callPromise settles after timeout.
        callPromise.catch(() => {});
        // A report cancelled while pending (a stopped heartbeat) was never dispatched; its failure is moot.
        if (isCancelled()) return { ok: true, skipped: true };
        const reason = normalizeReportFailureReason(err);
        const detail = err instanceof Error ? err.message : String(err);
        const warning = `fullsend_run_report(${input.status}) failed (${reason}): ${detail}`;
        if (!seenReasons.has(reason)) {
          seenReasons.add(reason);
          if (opts.journalPath && opts.runId) {
            try {
              appendJournalEvent(opts.journalPath, {
                runId: opts.runId,
                type: "run_report_warning",
                stage,
                transitionId: `${opts.runId}:run_report_warning:${reason}`,
                payload: {
                  status: input.status,
                  reason,
                  warning,
                },
              });
            } catch {
              // Warning journaling must never fail or stop the run.
            }
          } else if (opts.onPreRunWarning) {
            opts.onPreRunWarning(warning);
          }
        }
        return { ok: false, warning, reason };
      } finally {
        if (timerHandle !== undefined) {
          clock.clearTimeout(timerHandle);
        }
      }
    },
  };
}

export interface PreRunRefusedOptions {
  readonly question: string;
  readonly stateDir: string;
  readonly env?: Record<string, string | undefined>;
  readonly driverOpts?: DriverOptions;
  readonly clock?: RunReportClock;
  readonly timeoutMs?: number;
  readonly openClient?: () => Promise<{ readonly client: McpToolCaller; readonly owned?: McpClient }>;
  readonly stderrWrite?: (line: string) => void;
}

export interface PreRunRefusedResult {
  readonly sent: boolean;
  readonly ok: boolean;
  readonly warning?: string;
}

export async function sendPreRunRefusedReport(opts: PreRunRefusedOptions): Promise<PreRunRefusedResult> {
  const env = opts.env ?? process.env;
  const originThreadId = readOriginThreadIdFromEnv(env);
  if (!originThreadId) {
    return { sent: false, ok: true };
  }
  const stderrWrite = opts.stderrWrite ?? ((line: string) => process.stderr.write(line));
  let emittedWarning: string | undefined;
  const reporter = createRunReporter({
    driverOpts: opts.driverOpts,
    stateDir: opts.stateDir,
    env,
    clock: opts.clock,
    timeoutMs: opts.timeoutMs,
    openClient: opts.openClient,
    onPreRunWarning: (warning) => {
      emittedWarning = warning;
      stderrWrite(`warning: ${warning}\n`);
    },
  });
  const res = await reporter.report({
    status: "refused",
    originThreadId,
    question: opts.question,
  });
  return {
    sent: true,
    ok: res.ok,
    ...(emittedWarning ? { warning: emittedWarning } : {}),
  };
}

export interface RunHeartbeatHandle {
  stop(): void;
}

export function startRunHeartbeat(opts: {
  readonly reporter: RunReporter;
  readonly runId: string;
  readonly originThreadId: string;
  readonly clock?: RunReportClock;
  readonly intervalMs?: number;
}): RunHeartbeatHandle {
  const clock = opts.clock ?? SYSTEM_REPORT_CLOCK;
  const intervalMs = opts.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  let stopped = false;
  const handle = clock.setInterval(() => {
    if (stopped) return;
    // A heartbeat still waiting for its connection when stop() runs is dropped, so it can never
    // reach T3 after the pipeline has exited (and after its terminal report).
    void opts.reporter.report(
      {
        status: "heartbeat",
        runId: opts.runId,
        originThreadId: opts.originThreadId,
      },
      undefined,
      { isCancelled: () => stopped },
    );
  }, intervalMs);
  clock.unref?.(handle);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clock.clearInterval(handle);
    },
  };
}
