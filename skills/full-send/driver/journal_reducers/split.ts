/**
 * Reducer table for the split stage: the two writers' proposals, the settled plan, and each part's child run.
 */

import { omitUndefined, readInt, readNonEmpty, readNumber } from "../codec.ts";
import type {
  PartCompletedPayload,
  PartStartedPayload,
  SplitDecidedPayload,
  SplitProposedPayload,
  SplitStateRecord,
} from "../journal_events.ts";
import type { EventReducerTable, ReducerContext } from "./types.ts";

export type SplitEventType = "split_proposed" | "split_decided" | "part_started" | "part_completed";

function current(ctx: ReducerContext): SplitStateRecord {
  return ctx.split ?? { partRuns: {} };
}

export const SPLIT_REDUCERS: EventReducerTable<SplitEventType> = {
  split_proposed(ctx, entry) {
    const p: SplitProposedPayload = entry.payload;
    ctx.split = { ...current(ctx), proposed: p };
  },

  split_decided(ctx, entry) {
    const p: SplitDecidedPayload = entry.payload;
    ctx.split = { ...current(ctx), decided: p };
  },

  part_started(ctx, entry, raw) {
    const p: PartStartedPayload = entry.payload;
    const partId = readNonEmpty(raw.partId);
    const childRunId = readNonEmpty(raw.childRunId);
    const baseSha = readNonEmpty(raw.baseSha);
    if (!partId || !childRunId || !baseSha) return;
    const state = current(ctx);
    if (state.partRuns[partId]) return;
    ctx.split = {
      ...state,
      partRuns: {
        ...state.partRuns,
        [partId]: { partId, index: readInt(p.index, 0) ?? 0, childRunId, baseSha, startedSeq: entry.seq },
      },
    };
  },

  part_completed(ctx, entry, raw) {
    const p: PartCompletedPayload = entry.payload;
    const partId = readNonEmpty(raw.partId);
    const state = current(ctx);
    const existing = partId ? state.partRuns[partId] : undefined;
    if (!existing || existing.completedSeq !== undefined) return;
    ctx.split = {
      ...state,
      partRuns: {
        ...state.partRuns,
        [existing.partId]: omitUndefined({
          ...existing,
          completedSeq: entry.seq,
          mergeCommitSha: readNonEmpty(p.mergeCommitSha),
          prNumber: readNumber(raw.prNumber),
        }),
      },
    };
  },
};
