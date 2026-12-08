/**
 * Reducer table for all 10 `checker_*` journal events.
 *
 * Distinct state transitions (`checker_cleaned_up`, `checker_cleanup_deferred`,
 * `checker_no_output_repair_requested`, `checker_progress`, and lifecycle state
 * changes) live in their own table rows rather than branching inside a single
 * mega-function.
 */

import { isRecord, omitUndefined, readBool, readEnum, readInt, readNumber, readString } from "../codec.ts";
import type { ResolvedRouteValue } from "../lock.ts";
import type {
  CheckerForbiddenToolViolation,
  CheckerJournalEventType,
  CheckerRunRecord,
  JournalEntryOf,
} from "../journal_events.ts";
import { type EventReducerTable, parseStoredModelSelection, type ReducerContext } from "./types.ts";

const CAP_KINDS = ["no_progress", "wall_timeout"] as const;

type CheckerLifecycleEventType =
  | "checker_prepared"
  | "checker_started"
  | "checker_completed"
  | "checker_failed"
  | "checker_capped"
  | "checker_no_output";

const LIFECYCLE_STATUS: Record<CheckerLifecycleEventType, CheckerRunRecord["status"]> = {
  checker_prepared: "prepared",
  checker_started: "started",
  checker_completed: "completed",
  checker_failed: "failed",
  checker_capped: "capped",
  checker_no_output: "no_output",
};

const nonEmpty = (val: string | undefined): string | undefined => (val && val.length > 0 ? val : undefined);

function readResolvedRoute(raw: unknown): ResolvedRouteValue | undefined {
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (isRecord(raw)) return raw;
  return undefined;
}

function extractCommonFields(
  prev: CheckerRunRecord | undefined,
  entry: { readonly seq: number; readonly transitionId: string },
  p: Readonly<Record<string, unknown>>,
) {
  const str = (key: string, fallback?: string): string | undefined => readString(p[key]) ?? fallback;
  const clientRequestId = str("clientRequestId", entry.transitionId)!;
  const modelSelection = parseStoredModelSelection(p.modelSelection) ?? prev?.modelSelection;
  return {
    clientRequestId,
    str,
    base: {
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
      assignmentEpoch: readInt(p.assignmentEpoch, 0) ?? prev?.assignmentEpoch,
      family: nonEmpty(str("family", prev?.family)),
      canonicalModel: nonEmpty(str("canonicalModel", prev?.canonicalModel)),
      resolvedRoute: readResolvedRoute(p.resolvedRoute) ?? prev?.resolvedRoute,
      startedSeq: prev?.startedSeq ?? entry.seq,
    },
  };
}

function carriedCapFields(prev: CheckerRunRecord | undefined) {
  return {
    capKind: prev?.capKind || undefined,
    capAttempt: prev?.capAttempt,
    capElapsedMs: prev?.capElapsedMs,
    capLimitMs: prev?.capLimitMs,
    interrupted: prev?.interrupted,
    interruptError: nonEmpty(prev?.interruptError),
  };
}

function parseForbiddenToolViolations(raw: unknown): ReadonlyArray<CheckerForbiddenToolViolation> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CheckerForbiddenToolViolation[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.toolName !== "string" || rec.toolName.trim().length === 0) continue;
    const itemId = typeof rec.itemId === "string" && rec.itemId.length > 0 ? rec.itemId : null;
    out.push({ toolName: rec.toolName, itemId });
  }
  return out;
}

function carriedTranscriptScan(prev: CheckerRunRecord | undefined) {
  return {
    transcriptScanned: prev?.transcriptScanned,
    transcriptScanOk: prev?.transcriptScanOk,
    forbiddenToolViolations: prev?.forbiddenToolViolations,
  };
}

function carriedRepairMetadata(prev: CheckerRunRecord | undefined) {
  return {
    noOutputAttempt: prev?.noOutputAttempt,
    repairRequested: prev?.repairRequested,
    repairDispatched: prev?.repairDispatched,
    repairClientRequestId: nonEmpty(prev?.repairClientRequestId),
    initialThreadRunId: nonEmpty(prev?.initialThreadRunId),
    repairBaselinePending: prev?.repairBaselinePending,
    repairRunId: nonEmpty(prev?.repairRunId),
    repairMessage: nonEmpty(prev?.repairMessage),
    lastAssistantMessage: nonEmpty(prev?.lastAssistantMessage),
    softCapRequested: prev?.softCapRequested,
  };
}

function reduceLifecycle<T extends CheckerLifecycleEventType>(
  ctx: ReducerContext,
  entry: JournalEntryOf<T>,
  p: Readonly<Record<string, unknown>>,
): void {
  const clientRequestId = readString(p.clientRequestId) ?? entry.transitionId;
  const prev = ctx.checkers[clientRequestId];
  const { base, str } = extractCommonFields(prev, entry, p);

  const status: CheckerRunRecord["status"] = LIFECYCLE_STATUS[entry.type];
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
  const launchDispatchedSeq =
    entry.type === "checker_started" || readBool(p.launchDispatched) === true
      ? (prev?.launchDispatchedSeq ?? entry.seq)
      : prev?.launchDispatchedSeq;

  const record: CheckerRunRecord = omitUndefined({
    ...base,
    status,
    cleanedUp: prev?.cleanedUp ?? false,
    launchDispatchedSeq,
    completedSeq: isTerminal ? entry.seq : undefined,
    error:
      status === "failed" || status === "capped" || status === "no_output"
        ? str("error", prev?.error ?? "checker failed")
        : undefined,
    cleanupDeferredError: nonEmpty(prev?.cleanupDeferredError),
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
    repairDispatched: prev?.repairDispatched,
    repairClientRequestId: nonEmpty(prev?.repairClientRequestId),
    initialThreadRunId: nonEmpty(prev?.initialThreadRunId),
    repairBaselinePending: prev?.repairBaselinePending,
    repairRunId: nonEmpty(str("repairRunId", prev?.repairRunId)),
    repairMessage: nonEmpty(str("repairMessage", prev?.repairMessage)),
    lastAssistantMessage: nonEmpty(str("lastAssistantMessage", prev?.lastAssistantMessage)),
    softCapRequested: prev?.softCapRequested,
    ...carriedTranscriptScan(prev),
  });

  // Preserve own `output` property on `checker_completed` even when `p.output === undefined`.
  ctx.checkers[clientRequestId] = status === "completed" ? { ...record, output: p.output } : record;
}

export const CHECKER_REDUCERS: EventReducerTable<CheckerJournalEventType> = {
  checker_prepared: reduceLifecycle,
  checker_started: reduceLifecycle,
  checker_completed: reduceLifecycle,
  checker_failed: reduceLifecycle,
  checker_capped: reduceLifecycle,
  checker_no_output: reduceLifecycle,

  checker_progress(ctx, entry, p) {
    const clientRequestId = readString(p.clientRequestId) ?? entry.transitionId;
    const prev = ctx.checkers[clientRequestId];
    const { base } = extractCommonFields(prev, entry, p);
    const measuredItemCount = readInt(p.lastItemCount, 0);
    const launchDispatchedSeq =
      readBool(p.launchDispatched) === true ? (prev?.launchDispatchedSeq ?? entry.seq) : prev?.launchDispatchedSeq;
    ctx.checkers[clientRequestId] = omitUndefined({
      ...base,
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      launchDispatchedSeq,
      completedSeq: prev?.completedSeq,
      output: prev?.output,
      error: prev?.error,
      cleanupDeferredError: nonEmpty(prev?.cleanupDeferredError),
      waitStartedAtMs: readNumber(p.waitStartedAtMs) ?? prev?.waitStartedAtMs,
      lastProgressAtMs: readNumber(p.lastProgressAtMs) ?? prev?.lastProgressAtMs,
      lastItemCount: measuredItemCount ?? prev?.lastItemCount,
      preparedAt: nonEmpty(prev?.preparedAt),
      startedAt: nonEmpty(prev?.startedAt),
      launchDispatched: readBool(p.launchDispatched) ?? prev?.launchDispatched,
      projectPreserved: prev?.projectPreserved === true ? true : undefined,
      ...carriedRepairMetadata(prev),
      ...carriedTranscriptScan(prev),
      repairBaselinePending: measuredItemCount !== undefined ? false : prev?.repairBaselinePending,
      softCapRequested: readBool(p.softCapRequested) === true ? true : prev?.softCapRequested,
    });
  },

  checker_no_output_repair_requested(ctx, entry, p) {
    const clientRequestId = readString(p.clientRequestId) ?? entry.transitionId;
    const prev = ctx.checkers[clientRequestId];
    const { base, str } = extractCommonFields(prev, entry, p);
    const rawRepairRunId = str("repairRunId", prev?.repairRunId);
    const repairDispatched =
      readBool(p.repairDispatched) ?? (rawRepairRunId !== undefined ? true : prev?.repairDispatched);
    const measuredItemCount = readInt(p.lastItemCount, 0);
    const repairBaselinePending =
      measuredItemCount !== undefined ? false : (readBool(p.baselinePending) ?? prev?.repairBaselinePending);
    const lastItemCount =
      measuredItemCount !== undefined
        ? measuredItemCount
        : repairBaselinePending === true
          ? undefined
          : prev?.lastItemCount;

    ctx.checkers[clientRequestId] = omitUndefined({
      ...base,
      threadRunId: nonEmpty(rawRepairRunId) ?? base.threadRunId,
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      launchDispatchedSeq: prev?.launchDispatchedSeq,
      completedSeq: prev?.completedSeq,
      output: prev?.output,
      error: nonEmpty(str("error", prev?.error)),
      cleanupDeferredError: nonEmpty(prev?.cleanupDeferredError),
      waitStartedAtMs: prev?.waitStartedAtMs,
      lastProgressAtMs: readNumber(p.lastProgressAtMs) ?? prev?.lastProgressAtMs,
      lastItemCount,
      preparedAt: nonEmpty(prev?.preparedAt),
      startedAt: nonEmpty(prev?.startedAt),
      launchDispatched: prev?.launchDispatched,
      projectPreserved: prev?.projectPreserved === true ? true : undefined,
      repairRequested: true,
      repairDispatched,
      repairClientRequestId: nonEmpty(str("repairClientRequestId", prev?.repairClientRequestId)),
      initialThreadRunId: nonEmpty(str("initialThreadRunId", prev?.initialThreadRunId ?? prev?.threadRunId)),
      repairBaselinePending,
      repairRunId: nonEmpty(rawRepairRunId),
      repairMessage: nonEmpty(str("repairMessage", prev?.repairMessage)),
      lastAssistantMessage: nonEmpty(str("lastAssistantMessage", prev?.lastAssistantMessage)),
      softCapRequested: prev?.softCapRequested,
      ...carriedTranscriptScan(prev),
    });
  },

  checker_transcript_scanned(ctx, entry, p) {
    const clientRequestId = readString(p.clientRequestId) ?? entry.transitionId;
    const prev = ctx.checkers[clientRequestId];
    const { base } = extractCommonFields(prev, entry, p);
    const parsedViolations = parseForbiddenToolViolations(p.violations);
    const scanOk = readBool(p.ok) ?? prev?.transcriptScanOk;
    const violations =
      parsedViolations !== undefined ? parsedViolations : scanOk === true ? [] : prev?.forbiddenToolViolations;
    ctx.checkers[clientRequestId] = omitUndefined({
      ...base,
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      launchDispatchedSeq: prev?.launchDispatchedSeq,
      completedSeq: prev?.completedSeq,
      output: prev?.output,
      error: prev?.error,
      cleanupDeferredError: nonEmpty(prev?.cleanupDeferredError),
      ...carriedCapFields(prev),
      waitStartedAtMs: prev?.waitStartedAtMs,
      lastProgressAtMs: prev?.lastProgressAtMs,
      lastItemCount: prev?.lastItemCount,
      preparedAt: nonEmpty(prev?.preparedAt),
      startedAt: nonEmpty(prev?.startedAt),
      launchDispatched: prev?.launchDispatched,
      projectPreserved: prev?.projectPreserved === true ? true : undefined,
      ...carriedRepairMetadata(prev),
      softCapRequested: prev?.softCapRequested,
      transcriptScanned: true,
      transcriptScanOk: scanOk,
      forbiddenToolViolations: violations,
    });
  },

  checker_cleaned_up(ctx, entry, p) {
    const clientRequestId = readString(p.clientRequestId) ?? entry.transitionId;
    const prev = ctx.checkers[clientRequestId];
    const { base } = extractCommonFields(prev, entry, p);
    ctx.checkers[clientRequestId] = omitUndefined({
      ...base,
      status: prev?.status ?? "completed",
      cleanedUp: true,
      launchDispatchedSeq: prev?.launchDispatchedSeq,
      completedSeq: prev?.completedSeq,
      output: prev?.output,
      error: prev?.error,
      ...carriedCapFields(prev),
      waitStartedAtMs: prev?.waitStartedAtMs,
      lastProgressAtMs: prev?.lastProgressAtMs,
      lastItemCount: prev?.lastItemCount,
      launchDispatched: readBool(p.launchDispatched) ?? prev?.launchDispatched,
      projectPreserved: prev?.projectPreserved === true || p.projectPreserved === true ? true : undefined,
      ...carriedRepairMetadata(prev),
      softCapRequested: prev?.softCapRequested,
      ...carriedTranscriptScan(prev),
    });
  },

  checker_cleanup_deferred(ctx, entry, p) {
    const clientRequestId = readString(p.clientRequestId) ?? entry.transitionId;
    const prev = ctx.checkers[clientRequestId];
    const { base, str } = extractCommonFields(prev, entry, p);
    const launchDispatchedSeq =
      readBool(p.launchDispatched) === true ? (prev?.launchDispatchedSeq ?? entry.seq) : prev?.launchDispatchedSeq;
    ctx.checkers[clientRequestId] = omitUndefined({
      ...base,
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      launchDispatchedSeq,
      completedSeq: prev?.completedSeq,
      output: prev?.output,
      error: prev?.error,
      ...carriedCapFields(prev),
      waitStartedAtMs: prev?.waitStartedAtMs,
      lastProgressAtMs: prev?.lastProgressAtMs,
      lastItemCount: prev?.lastItemCount,
      preparedAt: nonEmpty(prev?.preparedAt),
      startedAt: nonEmpty(prev?.startedAt),
      launchDispatched: readBool(p.launchDispatched) ?? prev?.launchDispatched,
      projectPreserved: prev?.projectPreserved === true || p.projectPreserved === true ? true : undefined,
      ...carriedRepairMetadata(prev),
      softCapRequested: prev?.softCapRequested,
      ...carriedTranscriptScan(prev),
      cleanupDeferredError: str("error", "checker cleanup deferred")!,
    });
  },
};
