/**
 * Reducer table for all 10 `checker_*` journal events.
 */

import { omitUndefined, readBool, readEnum, readInt, readNumber, readString } from "../codec.ts";
import type { CheckerJournalEventType, CheckerRunRecord, JournalEntry, JournalEntryOf } from "../journal_events.ts";
import { type EventReducerTable, parseStoredModelSelection, type ReducerContext } from "./types.ts";

const CAP_KINDS = ["no_progress", "wall_timeout"] as const;

const TERMINAL_STATUS_MAP: Partial<Record<CheckerJournalEventType, CheckerRunRecord["status"]>> = {
  checker_prepared: "prepared",
  checker_started: "started",
  checker_completed: "completed",
  checker_capped: "capped",
  checker_no_output: "no_output",
  checker_failed: "failed",
};

function mergeCheckerRecord(
  prev: CheckerRunRecord | undefined,
  entry: { readonly type: CheckerJournalEventType; readonly seq: number; readonly ts: string; readonly transitionId: string },
  p: Readonly<Record<string, unknown>>,
): CheckerRunRecord {
  const str = (key: string, fallback?: string): string | undefined => readString(p[key]) ?? fallback;
  const nonEmpty = (val: string | undefined): string | undefined => (val && val.length > 0 ? val : undefined);

  const clientRequestId = str("clientRequestId", entry.transitionId)!;
  const modelSelection = parseStoredModelSelection(p.modelSelection) ?? prev?.modelSelection;

  const base = {
    role: str("role", prev?.role ?? "")!,
    briefId: str("briefId", prev?.briefId ?? "")!,
    briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
    requestSha256: nonEmpty(str("requestSha256", prev?.requestSha256)),
    baseSha: nonEmpty(str("baseSha", prev?.baseSha)),
    commitSha: str("commitSha", prev?.commitSha ?? "")!,
    clientRequestId,
    projectId: nonEmpty(str("projectId", prev?.projectId)),
    checkoutDir: nonEmpty(str("checkoutDir", prev?.checkoutDir)),
    threadId: nonEmpty(str("threadId", prev?.threadId)),
    threadRunId: nonEmpty(str("threadRunId", prev?.threadRunId)),
    modelSelection,
    provider: nonEmpty(str("provider", modelSelection?.provider ?? prev?.provider)),
    model: nonEmpty(str("model", modelSelection?.model ?? prev?.model)),
    startedSeq: prev?.startedSeq ?? entry.seq,
  };

  if (entry.type === "checker_cleaned_up") {
    return omitUndefined({
      ...prev,
      ...base,
      // cleaned_up historically omits preparedAt/startedAt/launchDispatched/projectPreserved/cleanupDeferredError
      preparedAt: undefined,
      startedAt: undefined,
      launchDispatched: undefined,
      projectPreserved: undefined,
      cleanupDeferredError: undefined,
      status: prev?.status ?? "completed",
      cleanedUp: true,
    });
  }

  if (entry.type === "checker_cleanup_deferred") {
    return omitUndefined({
      ...prev,
      ...base,
      launchDispatched: undefined,
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      projectPreserved: prev?.projectPreserved === true || p.projectPreserved === true ? true : undefined,
      cleanupDeferredError: str("error", "checker cleanup deferred")!,
    });
  }

  if (entry.type === "checker_no_output_repair_requested") {
    const repairRunId = nonEmpty(str("repairRunId", prev?.repairRunId));
    const repairDispatched =
      readBool(p.repairDispatched) ?? (repairRunId !== undefined ? true : prev?.repairDispatched);
    const measuredItemCount = readInt(p.lastItemCount, 0);
    const repairBaselinePending =
      measuredItemCount !== undefined ? false : (readBool(p.baselinePending) ?? prev?.repairBaselinePending);
    const lastItemCount =
      measuredItemCount !== undefined
        ? measuredItemCount
        : repairBaselinePending === true
          ? undefined
          : prev?.lastItemCount;
    return omitUndefined({
      ...prev,
      ...base,
      // repair_requested clears cap/noOutputAttempt fields in favor of repair tracking (matching pre-Step-2)
      capKind: undefined,
      capAttempt: undefined,
      capElapsedMs: undefined,
      capLimitMs: undefined,
      interrupted: undefined,
      interruptError: undefined,
      noOutputAttempt: undefined,
      threadRunId: repairRunId ?? base.threadRunId,
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      error: nonEmpty(str("error", prev?.error)),
      lastProgressAtMs: readNumber(p.lastProgressAtMs) ?? prev?.lastProgressAtMs,
      lastItemCount,
      projectPreserved: prev?.projectPreserved === true ? true : undefined,
      repairRequested: true,
      repairDispatched,
      repairClientRequestId: nonEmpty(str("repairClientRequestId", prev?.repairClientRequestId)),
      initialThreadRunId: nonEmpty(str("initialThreadRunId", prev?.initialThreadRunId ?? prev?.threadRunId)),
      repairBaselinePending,
      repairRunId,
      repairMessage: nonEmpty(str("repairMessage", prev?.repairMessage)),
      lastAssistantMessage: nonEmpty(str("lastAssistantMessage", prev?.lastAssistantMessage)),
    });
  }

  if (entry.type === "checker_progress") {
    const measuredItemCount = readInt(p.lastItemCount, 0);
    return omitUndefined({
      ...prev,
      ...base,
      // progress clears cap fields if unset on prev, keeps all prev fields intact
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      waitStartedAtMs: readNumber(p.waitStartedAtMs) ?? prev?.waitStartedAtMs,
      lastProgressAtMs: readNumber(p.lastProgressAtMs) ?? prev?.lastProgressAtMs,
      lastItemCount: measuredItemCount ?? prev?.lastItemCount,
      repairBaselinePending: measuredItemCount !== undefined ? false : prev?.repairBaselinePending,
      launchDispatched: readBool(p.launchDispatched) ?? prev?.launchDispatched,
      projectPreserved: prev?.projectPreserved === true ? true : undefined,
    });
  }

  const status: CheckerRunRecord["status"] = TERMINAL_STATUS_MAP[entry.type as CheckerJournalEventType] ?? "failed";
  const isTerminal = status === "completed" || status === "failed" || status === "capped" || status === "no_output";
  const interrupted = readBool(p.interrupted) ?? prev?.interrupted;
  const interruptError =
    interrupted === true ? undefined : (readString(p.interruptError) ?? prev?.interruptError);
  const repairRequested =
    readBool(p.repairAttempted) ?? readBool(p.repairRequested) ?? prev?.repairRequested;
  const preparedAt =
    entry.type === "checker_prepared" && typeof p.projectId === "string" && p.projectId.length > 0
      ? (prev?.preparedAt ?? entry.ts)
      : prev?.preparedAt;
  const startedAt = entry.type === "checker_started" ? (prev?.startedAt ?? entry.ts) : prev?.startedAt;
  const launchDispatched =
    entry.type === "checker_started" ? true : (readBool(p.launchDispatched) ?? prev?.launchDispatched);

  return omitUndefined({
    ...prev,
    ...base,
    status,
    cleanedUp: prev?.cleanedUp ?? false,
    completedSeq: isTerminal ? entry.seq : undefined,
    output: status === "completed" ? p.output : undefined,
    error:
      status === "failed" || status === "capped" || status === "no_output"
        ? str("error", prev?.error ?? "checker failed")
        : undefined,
    capKind: readEnum(p.capKind, CAP_KINDS) ?? prev?.capKind,
    capAttempt: readInt(p.attempt) ?? prev?.capAttempt,
    capElapsedMs: readNumber(p.elapsedMs) ?? prev?.capElapsedMs,
    capLimitMs: readNumber(p.capMs) ?? prev?.capLimitMs,
    interrupted,
    interruptError: nonEmpty(interruptError),
    waitStartedAtMs: readNumber(p.waitStartedAtMs) ?? prev?.waitStartedAtMs,
    lastProgressAtMs: readNumber(p.lastProgressAtMs) ?? prev?.lastProgressAtMs,
    lastItemCount: readInt(p.lastItemCount, 0) ?? prev?.lastItemCount,
    preparedAt: nonEmpty(preparedAt),
    startedAt: nonEmpty(startedAt),
    launchDispatched,
    projectPreserved: prev?.projectPreserved === true || p.projectPreserved === true ? true : undefined,
    noOutputAttempt:
      entry.type === "checker_no_output" ? (readInt(p.attempt) ?? prev?.noOutputAttempt) : prev?.noOutputAttempt,
    repairRequested,
    repairRunId: nonEmpty(str("repairRunId", prev?.repairRunId)),
    repairMessage: nonEmpty(str("repairMessage", prev?.repairMessage)),
    lastAssistantMessage: nonEmpty(str("lastAssistantMessage", prev?.lastAssistantMessage)),
  });
}

function reduceCheckerEvent<T extends CheckerJournalEventType>(
  ctx: ReducerContext,
  entry: JournalEntryOf<T>,
  p: Readonly<Record<string, unknown>>,
): void {
  const clientRequestId = readString(p.clientRequestId) ?? entry.transitionId;
  ctx.checkers[clientRequestId] = mergeCheckerRecord(ctx.checkers[clientRequestId], entry, p);
}

export const CHECKER_REDUCERS: EventReducerTable<CheckerJournalEventType> = {
  checker_prepared: reduceCheckerEvent,
  checker_started: reduceCheckerEvent,
  checker_progress: reduceCheckerEvent,
  checker_completed: reduceCheckerEvent,
  checker_failed: reduceCheckerEvent,
  checker_capped: reduceCheckerEvent,
  checker_no_output_repair_requested: reduceCheckerEvent,
  checker_no_output: reduceCheckerEvent,
  checker_cleaned_up: reduceCheckerEvent,
  checker_cleanup_deferred: reduceCheckerEvent,
};
