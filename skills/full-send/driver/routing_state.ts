/**
 * Single-source dynamic-routing state accessors derived from immutable Epoch 0
 * `runDir/lock.json` + journaled `assignment_epoch`, `attempt_bound`, `attempt_accepted`,
 * and split-parent inheritance records.
 */

import { existsSync } from "node:fs";
import { GRAPH_SLOTS, type SlotName } from "./graph.ts";
import type {
  EffectiveThreadRecord,
  ReplayedRunState,
  SlotHistoryEntry,
} from "./journal_events.ts";
import {
  getSlotConfig,
  loadLockFile,
  type LockFile,
  type RoleLockConfig,
  type RoleLockConfigV2,
} from "./lock.ts";

export interface SlotHistorySummary {
  readonly slot: SlotName;
  readonly families: ReadonlyArray<string>;
  readonly models: ReadonlyArray<string>;
  readonly attempts: ReadonlyArray<SlotHistoryEntry>;
}

export function isDynamicLock(lock: LockFile | undefined): lock is Extract<LockFile, { version: 2 }> {
  return lock?.version === 2;
}

function resolveBaseLock(state: ReplayedRunState, baseLock?: LockFile): LockFile | undefined {
  if (baseLock) return baseLock;
  if (state.lockPath && existsSync(state.lockPath)) {
    try {
      return loadLockFile(state.lockPath).lock;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Single-source effective assignment for a slot:
 * latest `assignment_epoch` entry assigning `slot`, else Epoch 0 `baseLock` (or `state.lockPath`).
 */
export function effectiveAssignment(
  state: ReplayedRunState,
  slot: SlotName,
  baseLock?: LockFile,
): RoleLockConfig | undefined {
  const epochs = state.routing?.epochs;
  if (epochs && epochs.length > 0) {
    for (let i = epochs.length - 1; i >= 0; i -= 1) {
      const assigned = epochs[i]!.assignments[slot];
      if (assigned) return assigned;
    }
  }
  const lock = resolveBaseLock(state, baseLock);
  return lock ? getSlotConfig(lock, slot) : undefined;
}

/**
 * Builds an effective `LockFile` view by overlaying the latest `assignment_epoch`
 * assignments on top of immutable Epoch 0 `baseLock` (without mutating `runDir/lock.json`).
 */
export function effectiveLockForState(baseLock: LockFile, state: ReplayedRunState): LockFile {
  if (baseLock.version !== 2) return baseLock;
  const routing = state.routing;
  if (!routing || routing.epochs.length === 0) return baseLock;
  const roles = { ...baseLock.roles } as Record<SlotName, RoleLockConfigV2>;
  for (const slot of GRAPH_SLOTS) {
    const resolved = effectiveAssignment(state, slot, baseLock);
    if (resolved && "canonicalModel" in resolved) {
      roles[slot] = resolved;
    }
  }
  return {
    version: 2,
    snapshotId: routing.snapshotId || baseLock.snapshotId,
    checkerCaps: baseLock.checkerCaps,
    roles,
  };
}

/**
 * Single-source active thread for a slot.
 * Returns `undefined` when the slot has been reassigned to a new epoch or model
 * so write turns rehydrate on a fresh thread instead of reusing a stale model's thread.
 */
export function effectiveThread(
  state: ReplayedRunState,
  slot: SlotName,
  baseLock?: LockFile,
): EffectiveThreadRecord | undefined {
  const current = effectiveAssignment(state, slot, baseLock);
  const tracked = state.routing?.effectiveThreads[slot];
  if (tracked) {
    const currentEpoch = state.routing?.currentEpoch ?? 0;
    if (tracked.epoch > currentEpoch) return undefined;
    if (
      current &&
      (tracked.provider !== current.provider ||
        tracked.model !== current.model ||
        tracked.family !== current.family)
    ) {
      return undefined;
    }
    return tracked;
  }

  // Backward-compatible fallback for static Lock v1 / legacy journals without routing events.
  if (slot === "builder" && state.build?.threadId && !state.routing?.epochs.length) {
    return {
      slot: "builder",
      threadId: state.build.threadId,
      ...(state.build.threadRunId ? { threadRunId: state.build.threadRunId } : {}),
      epoch: 0,
      clientRequestId: `fullsend:${state.runId}:build`,
      provider: current?.provider ?? "",
      model: current?.model ?? "",
      family: current?.family ?? "",
      updatedSeq: state.build.completedSeq,
    };
  }
  return undefined;
}

/**
 * Single-source historical provenance for a slot: combines split-parent inherited families,
 * accepted write attempts (`attempt_accepted`), and completed checker/key-stage provenance.
 */
export function slotHistory(state: ReplayedRunState, slot: SlotName): SlotHistorySummary {
  const families = new Set<string>();
  const models = new Set<string>();
  const attempts: SlotHistoryEntry[] = [...(state.routing?.acceptedHistory[slot] ?? [])];

  const splitInherited = state.splitParent?.historicalFamilies?.[slot];
  if (splitInherited) {
    for (const fam of splitInherited) {
      if (fam.trim().length > 0) families.add(fam.trim());
    }
  }
  const routingInherited = state.routing?.inheritedHistoricalFamilies?.[slot];
  if (routingInherited) {
    for (const fam of routingInherited) {
      if (fam.trim().length > 0) families.add(fam.trim());
    }
  }

  for (const entry of attempts) {
    if (entry.family) families.add(entry.family);
    if (entry.model) models.add(entry.model);
  }

  // Also include completed key-stage writers for provenance consistency across epochs.
  if (slot === "key_writer_a" && state.keyStage?.keyWriterA) {
    if (state.keyStage.keyWriterA.family) families.add(state.keyStage.keyWriterA.family);
    if (state.keyStage.keyWriterA.model) models.add(state.keyStage.keyWriterA.model);
  }
  if (slot === "key_writer_b" && state.keyStage?.keyWriterB) {
    if (state.keyStage.keyWriterB.family) families.add(state.keyStage.keyWriterB.family);
    if (state.keyStage.keyWriterB.model) models.add(state.keyStage.keyWriterB.model);
  }
  if (slot === "review_arbiter") {
    for (const ruling of state.arbiterRulings) {
      if (ruling.arbiterFamily) families.add(ruling.arbiterFamily);
      if (ruling.arbiterModel) models.add(ruling.arbiterModel);
    }
  }

  return {
    slot,
    families: [...families],
    models: [...models],
    attempts,
  };
}

/** Collects historical families across all 8 graph slots for `t3_resolve_models(mode: "resolve_remaining")` and split-child seeding. */
export function allHistoricalFamilies(
  state: ReplayedRunState,
): Partial<Record<SlotName, ReadonlyArray<string>>> {
  const out: Partial<Record<SlotName, ReadonlyArray<string>>> = {};
  for (const slot of GRAPH_SLOTS) {
    const hist = slotHistory(state, slot);
    if (hist.families.length > 0) {
      out[slot] = hist.families;
    }
  }
  return out;
}

/**
 * Determines which slots can still be dispatched from `state` so resume validation
 * checks ONLY non-finished slots instead of hard-failing on finished slots' retired Epoch 0 models.
 */
export function nonFinishedSlotsForState(state: ReplayedRunState): ReadonlyArray<SlotName> {
  if (state.status === "completed") return [];
  const completed = new Set(state.completedStages);
  const splitDone = Boolean(state.splitParent || state.split?.decided || completed.has("key"));
  const keyDone = completed.has("key");
  const reviewDone = completed.has("review") && !state.pendingFix;
  const mergeDone = completed.has("merge");

  const needed = new Set<SlotName>();
  if (!splitDone || !keyDone) {
    needed.add("key_writer_a");
    needed.add("key_writer_b");
    needed.add("key_arbiter");
  } else if (state.keyStage?.decision === "contract_required" && !mergeDone) {
    // Grade-time oracle disagreement repair/arbitration can still need key slots if grade hasn't passed for latest head.
    const latestGradePassed =
      state.headSha !== undefined &&
      state.grades.some((g) => g.headSha === state.headSha && g.status === "passed");
    if (!latestGradePassed && !completed.has("pr")) {
      needed.add("key_writer_a");
      needed.add("key_writer_b");
      needed.add("key_arbiter");
    }
  }
  if (!mergeDone) {
    if (!completed.has("build") || !reviewDone || state.pendingFix || !completed.has("ci_wait")) {
      needed.add("builder");
      needed.add("fix_builder");
    }
    if (!reviewDone) {
      needed.add("integrity_judge");
      needed.add("reviewer");
      needed.add("review_arbiter");
    }
  }
  return GRAPH_SLOTS.filter((s) => needed.has(s));
}
