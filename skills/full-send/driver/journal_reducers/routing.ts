/**
 * Reducer table for dynamic routing epochs, dispatch reservations, and crash-safe write attempts.
 */

import { isRecord, omitUndefined, readBool, readInt, readNonEmpty, readRecord, readString, readStringArray } from "../codec.ts";
import { GRAPH_SLOTS, type SlotName } from "../graph.ts";
import type {
  AssignmentEpochPayload,
  AssignmentEpochRecord,
  AttemptAcceptedPayload,
  AttemptBoundPayload,
  AttemptPreparedPayload,
  AttemptQuarantinedPayload,
  AttemptVerifiedPayload,
  DispatchReservationRecord,
  DispatchReservedPayload,
  EffectiveThreadRecord,
  RoutingStateRecord,
  SlotHistoryEntry,
  WriteAttemptRecord,
} from "../journal_events.ts";
import type { ResolvedRouteValue, RoleLockConfigV2 } from "../lock.ts";
import type { EventReducerTable, ReducerContext } from "./types.ts";

export type RoutingEventType =
  | "assignment_epoch"
  | "dispatch_reserved"
  | "attempt_prepared"
  | "attempt_bound"
  | "attempt_verified"
  | "attempt_accepted"
  | "attempt_quarantined";

const VALID_SLOTS = new Set<string>(GRAPH_SLOTS);

function asSlot(raw: unknown): SlotName | undefined {
  return typeof raw === "string" && VALID_SLOTS.has(raw) ? (raw as SlotName) : undefined;
}

function readResolvedRoute(raw: unknown): ResolvedRouteValue | undefined {
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (isRecord(raw)) return raw;
  return undefined;
}

function mergeHistoricalFamilies(
  existing: Readonly<Partial<Record<SlotName, ReadonlyArray<string>>>> | undefined,
  incoming: unknown,
): Readonly<Partial<Record<SlotName, ReadonlyArray<string>>>> | undefined {
  if (!isRecord(incoming)) return existing;
  const out: Partial<Record<SlotName, string[]>> = {};
  if (existing) {
    for (const [k, v] of Object.entries(existing)) {
      if (VALID_SLOTS.has(k) && Array.isArray(v)) out[k as SlotName] = [...v];
    }
  }
  let changed = false;
  for (const [k, v] of Object.entries(incoming)) {
    if (!VALID_SLOTS.has(k)) continue;
    const arr = readStringArray(v);
    if (!arr) continue;
    const slot = k as SlotName;
    const set = new Set<string>(out[slot] ?? []);
    for (const fam of arr) {
      if (fam.trim().length > 0) {
        set.add(fam.trim());
        changed = true;
      }
    }
    if (set.size > 0) out[slot] = [...set];
  }
  if (!changed) return existing;
  return out;
}

function ensureRouting(ctx: ReducerContext): RoutingStateRecord {
  return (
    ctx.routing ?? {
      currentEpoch: 0,
      epochs: [],
      reservations: {},
      attempts: {},
      acceptedHistory: {},
      effectiveThreads: {},
    }
  );
}

export const ROUTING_REDUCERS: EventReducerTable<RoutingEventType> = {
  assignment_epoch(ctx, entry, raw) {
    const p = entry.payload as AssignmentEpochPayload;
    const prev = ensureRouting(ctx);
    const epoch = readInt(raw.epoch, 0) ?? prev.currentEpoch + 1;
    const snapshotId = readNonEmpty(raw.snapshotId) ?? prev.snapshotId ?? "";
    const mode: "initial" | "resolve_remaining" = raw.mode === "initial" ? "initial" : "resolve_remaining";
    const rawAssignments = isRecord(raw.assignments) ? raw.assignments : {};
    const assignments: Partial<Record<SlotName, RoleLockConfigV2>> = {};
    for (const [k, v] of Object.entries(rawAssignments)) {
      if (!VALID_SLOTS.has(k) || !isRecord(v)) continue;
      assignments[k as SlotName] = v as unknown as RoleLockConfigV2;
    }
    const pinnedSlots = Array.isArray(p.pinnedSlots)
      ? p.pinnedSlots.filter((s): s is SlotName => VALID_SLOTS.has(s))
      : undefined;
    const reassignedSlots = Array.isArray(p.reassignedSlots)
      ? p.reassignedSlots.filter((s): s is SlotName => VALID_SLOTS.has(s))
      : undefined;
    const inheritedHistoricalFamilies = mergeHistoricalFamilies(
      prev.inheritedHistoricalFamilies,
      raw.inheritedHistoricalFamilies,
    );
    const record: AssignmentEpochRecord = omitUndefined({
      epoch,
      snapshotId,
      mode,
      reason: readNonEmpty(raw.reason),
      assignments,
      pinnedSlots: pinnedSlots && pinnedSlots.length > 0 ? pinnedSlots : undefined,
      reassignedSlots: reassignedSlots && reassignedSlots.length > 0 ? reassignedSlots : undefined,
      inheritedHistoricalFamilies: isRecord(raw.inheritedHistoricalFamilies)
        ? (raw.inheritedHistoricalFamilies as Readonly<Partial<Record<SlotName, ReadonlyArray<string>>>>)
        : undefined,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });

    // Clear effectiveThreads for any slot whose assignment changed in this epoch.
    const nextThreads: Partial<Record<SlotName, EffectiveThreadRecord>> = { ...prev.effectiveThreads };
    for (const slot of Object.keys(assignments) as SlotName[]) {
      const assigned = assignments[slot];
      const curThread = nextThreads[slot];
      if (
        curThread &&
        assigned &&
        (curThread.provider !== assigned.provider ||
          curThread.model !== assigned.model ||
          curThread.family !== assigned.family)
      ) {
        delete nextThreads[slot];
      }
    }

    ctx.routing = omitUndefined({
      ...prev,
      currentEpoch: Math.max(prev.currentEpoch, epoch),
      snapshotId: snapshotId || prev.snapshotId,
      epochs: [...prev.epochs, record],
      effectiveThreads: nextThreads,
      inheritedHistoricalFamilies,
    });
  },

  dispatch_reserved(ctx, entry, raw) {
    const p = entry.payload as DispatchReservedPayload;
    const reservationId = readNonEmpty(raw.reservationId);
    const slot = asSlot(raw.slot);
    const clientRequestId = readNonEmpty(raw.clientRequestId);
    const family = readNonEmpty(raw.family);
    const provider = readNonEmpty(raw.provider);
    const model = readNonEmpty(raw.model);
    if (!reservationId || !slot || !clientRequestId || !family || !provider || !model) return;
    const prev = ensureRouting(ctx);
    const epoch = readInt(raw.epoch, 0) ?? prev.currentEpoch;
    const rec: DispatchReservationRecord = omitUndefined({
      reservationId,
      epoch,
      slot,
      clientRequestId,
      pinReason: readNonEmpty(raw.pinReason) ?? p.pinReason ?? "in_flight",
      family,
      provider,
      model,
      canonicalModel: readNonEmpty(raw.canonicalModel),
      resolvedRoute: readResolvedRoute(raw.resolvedRoute),
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
    ctx.routing = {
      ...prev,
      reservations: {
        ...prev.reservations,
        [reservationId]: rec,
      },
    };
  },

  attempt_prepared(ctx, entry, raw) {
    const p = entry.payload as AttemptPreparedPayload;
    const attemptId = readNonEmpty(raw.attemptId);
    const slot = asSlot(raw.slot);
    const clientRequestId = readNonEmpty(raw.clientRequestId);
    const baseHeadSha = readNonEmpty(raw.baseHeadSha);
    const acceptedRef = readNonEmpty(raw.acceptedRef);
    const provider = readNonEmpty(raw.provider);
    const model = readNonEmpty(raw.model);
    const family = readNonEmpty(raw.family);
    if (!attemptId || !slot || !clientRequestId || !baseHeadSha || !acceptedRef || !provider || !model || !family) {
      return;
    }
    const prev = ensureRouting(ctx);
    const epoch = readInt(raw.epoch, 0) ?? prev.currentEpoch;
    const rec: WriteAttemptRecord = omitUndefined({
      attemptId,
      slot,
      epoch,
      clientRequestId,
      status: "prepared" as const,
      baseHeadSha,
      acceptedRef,
      worktreePath: readNonEmpty(raw.worktreePath),
      branch: readNonEmpty(raw.branch),
      provider,
      model,
      family,
      canonicalModel: readNonEmpty(raw.canonicalModel),
      resolvedRoute: readResolvedRoute(raw.resolvedRoute),
      rehydrated: readBool(raw.rehydrated) ?? p.rehydrated,
      preparedSeq: entry.seq,
    });
    ctx.routing = {
      ...prev,
      attempts: {
        ...prev.attempts,
        [attemptId]: rec,
      },
    };
  },

  attempt_bound(ctx, entry, raw) {
    const p = entry.payload as AttemptBoundPayload;
    const attemptId = readNonEmpty(raw.attemptId);
    const threadId = readNonEmpty(raw.threadId);
    if (!attemptId || !threadId) return;
    const prev = ensureRouting(ctx);
    const existing = prev.attempts[attemptId];
    const slot = asSlot(raw.slot) ?? existing?.slot;
    if (!slot) return;
    const epoch = readInt(raw.epoch, 0) ?? existing?.epoch ?? prev.currentEpoch;
    const clientRequestId = readNonEmpty(raw.clientRequestId) ?? existing?.clientRequestId ?? p.clientRequestId;
    const updated: WriteAttemptRecord = existing
      ? omitUndefined({
          ...existing,
          status: existing.status === "prepared" ? ("bound" as const) : existing.status,
          threadId,
          threadRunId: readNonEmpty(raw.threadRunId) ?? existing.threadRunId,
          worktreePath: readNonEmpty(raw.worktreePath) ?? existing.worktreePath,
          boundSeq: existing.boundSeq ?? entry.seq,
        })
      : omitUndefined({
          attemptId,
          slot,
          epoch,
          clientRequestId,
          status: "bound" as const,
          baseHeadSha: "",
          acceptedRef: "",
          threadId,
          threadRunId: readNonEmpty(raw.threadRunId),
          worktreePath: readNonEmpty(raw.worktreePath),
          provider: "",
          model: "",
          family: "",
          preparedSeq: entry.seq,
          boundSeq: entry.seq,
        });

    const nextThreads: Partial<Record<SlotName, EffectiveThreadRecord>> = { ...prev.effectiveThreads };
    if (updated.provider && updated.model && updated.family) {
      nextThreads[slot] = omitUndefined({
        slot,
        threadId,
        threadRunId: updated.threadRunId,
        epoch,
        attemptId,
        clientRequestId,
        provider: updated.provider,
        model: updated.model,
        family: updated.family,
        canonicalModel: updated.canonicalModel,
        resolvedRoute: updated.resolvedRoute,
        updatedSeq: entry.seq,
      });
    }

    ctx.routing = {
      ...prev,
      attempts: {
        ...prev.attempts,
        [attemptId]: updated,
      },
      effectiveThreads: nextThreads,
    };
  },

  attempt_verified(ctx, entry, raw) {
    const p = entry.payload as AttemptVerifiedPayload;
    const attemptId = readNonEmpty(raw.attemptId);
    const candidateHeadSha = readNonEmpty(raw.candidateHeadSha);
    if (!attemptId || !candidateHeadSha) return;
    const prev = ensureRouting(ctx);
    const existing = prev.attempts[attemptId];
    const slot = asSlot(raw.slot) ?? existing?.slot;
    if (!slot) return;
    const epoch = readInt(raw.epoch, 0) ?? existing?.epoch ?? prev.currentEpoch;
    const updated: WriteAttemptRecord = omitUndefined({
      attemptId,
      slot,
      epoch,
      clientRequestId: readNonEmpty(raw.clientRequestId) ?? existing?.clientRequestId ?? p.clientRequestId,
      status: existing?.status === "accepted" ? ("accepted" as const) : ("verified" as const),
      baseHeadSha: readNonEmpty(raw.baseHeadSha) ?? existing?.baseHeadSha ?? p.baseHeadSha,
      candidateHeadSha,
      acceptedRef: readNonEmpty(raw.acceptedRef) ?? existing?.acceptedRef ?? p.acceptedRef,
      worktreePath: existing?.worktreePath,
      branch: readNonEmpty(raw.branch) ?? existing?.branch,
      threadId: readNonEmpty(raw.threadId) ?? existing?.threadId,
      threadRunId: existing?.threadRunId,
      provider: readNonEmpty(raw.provider) ?? existing?.provider ?? p.provider,
      model: readNonEmpty(raw.model) ?? existing?.model ?? p.model,
      family: readNonEmpty(raw.family) ?? existing?.family ?? p.family,
      canonicalModel: readNonEmpty(raw.canonicalModel) ?? existing?.canonicalModel,
      resolvedRoute: existing?.resolvedRoute,
      rehydrated: existing?.rehydrated,
      requestEvidence: readRecord(raw.requestEvidence) ?? existing?.requestEvidence,
      bugfixTestProof: readRecord(raw.bugfixTestProof) ?? existing?.bugfixTestProof,
      servedModel: readNonEmpty(raw.servedModel) ?? existing?.servedModel,
      preparedSeq: existing?.preparedSeq ?? entry.seq,
      boundSeq: existing?.boundSeq,
      verifiedSeq: existing?.verifiedSeq ?? entry.seq,
      acceptedSeq: existing?.acceptedSeq,
    });
    ctx.routing = {
      ...prev,
      attempts: {
        ...prev.attempts,
        [attemptId]: updated,
      },
    };
  },

  attempt_accepted(ctx, entry, raw) {
    const p = entry.payload as AttemptAcceptedPayload;
    const attemptId = readNonEmpty(raw.attemptId);
    const candidateHeadSha = readNonEmpty(raw.candidateHeadSha);
    if (!attemptId || !candidateHeadSha) return;
    const prev = ensureRouting(ctx);
    const existing = prev.attempts[attemptId];
    const slot = asSlot(raw.slot) ?? existing?.slot;
    if (!slot) return;
    const epoch = readInt(raw.epoch, 0) ?? existing?.epoch ?? prev.currentEpoch;
    const provider = readNonEmpty(raw.provider) ?? existing?.provider ?? p.provider;
    const model = readNonEmpty(raw.model) ?? existing?.model ?? p.model;
    const family = readNonEmpty(raw.family) ?? existing?.family ?? p.family;
    const canonicalModel = readNonEmpty(raw.canonicalModel) ?? existing?.canonicalModel;
    const resolvedRoute = readResolvedRoute(raw.resolvedRoute) ?? existing?.resolvedRoute;
    const threadId = readNonEmpty(raw.threadId) ?? existing?.threadId;
    const clientRequestId = readNonEmpty(raw.clientRequestId) ?? existing?.clientRequestId ?? p.clientRequestId;

    const updated: WriteAttemptRecord = omitUndefined({
      attemptId,
      slot,
      epoch,
      clientRequestId,
      status: "accepted" as const,
      baseHeadSha: readNonEmpty(raw.baseHeadSha) ?? existing?.baseHeadSha ?? p.baseHeadSha,
      candidateHeadSha,
      acceptedRef: readNonEmpty(raw.acceptedRef) ?? existing?.acceptedRef ?? p.acceptedRef,
      worktreePath: existing?.worktreePath,
      branch: readNonEmpty(raw.branch) ?? existing?.branch,
      threadId,
      threadRunId: existing?.threadRunId,
      provider,
      model,
      family,
      canonicalModel,
      resolvedRoute,
      rehydrated: existing?.rehydrated,
      requestEvidence: existing?.requestEvidence,
      bugfixTestProof: existing?.bugfixTestProof,
      servedModel: existing?.servedModel,
      preparedSeq: existing?.preparedSeq ?? entry.seq,
      boundSeq: existing?.boundSeq,
      verifiedSeq: existing?.verifiedSeq,
      acceptedSeq: entry.seq,
    });

    const historyEntry: SlotHistoryEntry = omitUndefined({
      attemptId,
      slot,
      epoch,
      family,
      provider,
      model,
      canonicalModel,
      candidateHeadSha,
      threadId,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
    const prevList = prev.acceptedHistory[slot] ?? [];
    const alreadyRecorded = prevList.some((h) => h.attemptId === attemptId);
    const nextHistory = alreadyRecorded ? prevList : [...prevList, historyEntry];

    const nextThreads: Partial<Record<SlotName, EffectiveThreadRecord>> = { ...prev.effectiveThreads };
    if (threadId && provider && model && family) {
      nextThreads[slot] = omitUndefined({
        slot,
        threadId,
        threadRunId: updated.threadRunId,
        epoch,
        attemptId,
        clientRequestId,
        provider,
        model,
        family,
        canonicalModel,
        resolvedRoute,
        updatedSeq: entry.seq,
      });
    }

    ctx.routing = {
      ...prev,
      attempts: {
        ...prev.attempts,
        [attemptId]: updated,
      },
      acceptedHistory: {
        ...prev.acceptedHistory,
        [slot]: nextHistory,
      },
      effectiveThreads: nextThreads,
    };
  },

  attempt_quarantined(ctx, entry, raw) {
    const p = entry.payload as AttemptQuarantinedPayload;
    const attemptId = readNonEmpty(raw.attemptId);
    if (!attemptId) return;
    const prev = ensureRouting(ctx);
    const existing = prev.attempts[attemptId];
    const slot = asSlot(raw.slot) ?? existing?.slot;
    if (!slot) return;
    const epoch = readInt(raw.epoch, 0) ?? existing?.epoch ?? prev.currentEpoch;
    const updated: WriteAttemptRecord = omitUndefined({
      attemptId,
      slot,
      epoch,
      clientRequestId: readNonEmpty(raw.clientRequestId) ?? existing?.clientRequestId ?? "",
      status: "quarantined" as const,
      baseHeadSha: existing?.baseHeadSha ?? "",
      candidateHeadSha: existing?.candidateHeadSha,
      acceptedRef: existing?.acceptedRef ?? "",
      worktreePath: readNonEmpty(raw.worktreePath) ?? existing?.worktreePath,
      branch: existing?.branch,
      threadId: readNonEmpty(raw.threadId) ?? existing?.threadId,
      threadRunId: existing?.threadRunId,
      provider: readNonEmpty(raw.provider) ?? existing?.provider ?? "",
      model: readNonEmpty(raw.model) ?? existing?.model ?? "",
      family: readNonEmpty(raw.family) ?? existing?.family ?? "",
      canonicalModel: existing?.canonicalModel,
      resolvedRoute: existing?.resolvedRoute,
      rehydrated: existing?.rehydrated,
      servedModel: readNonEmpty(raw.servedModel) ?? existing?.servedModel,
      quarantineReason: readString(raw.reason) ?? p.reason,
      quarantineErrorClass: readNonEmpty(raw.errorClass) ?? p.errorClass,
      preparedSeq: existing?.preparedSeq ?? entry.seq,
      boundSeq: existing?.boundSeq,
      verifiedSeq: existing?.verifiedSeq,
      quarantinedSeq: entry.seq,
    });

    const nextThreads: Partial<Record<SlotName, EffectiveThreadRecord>> = { ...prev.effectiveThreads };
    if (nextThreads[slot]?.attemptId === attemptId || (updated.threadId && nextThreads[slot]?.threadId === updated.threadId)) {
      delete nextThreads[slot];
    }

    ctx.routing = {
      ...prev,
      attempts: {
        ...prev.attempts,
        [attemptId]: updated,
      },
      effectiveThreads: nextThreads,
    };
  },
};
