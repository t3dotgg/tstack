/**
 * Exhaustive dispatch table combining the five split journal reducer modules.
 *
 * TypeScript enforces that every `JournalEventType` has a registered handler.
 */

import type { JournalEntry, JournalEventType, ReplayedRunState } from "../journal_events.ts";
import { CHECKER_REDUCERS } from "./checkers.ts";
import { CORE_REDUCERS } from "./core.ts";
import { CORRECTION_REDUCERS } from "./correction.ts";
import { HARNESS_REDUCERS } from "./harness.ts";
import { KEY_AND_CHECK_REDUCERS } from "./key.ts";
import { PR_MERGE_REDUCERS } from "./pr_merge.ts";
import { REVIEW_AND_ARBITER_REDUCERS } from "./review.ts";
import { ROUTING_REDUCERS } from "./routing.ts";
import { SPLIT_REDUCERS } from "./split.ts";
import {
  createReducerContext,
  type EventReducer,
  type EventReducerTable,
  finalizeReducerContext,
} from "./types.ts";

export const JOURNAL_REDUCERS: EventReducerTable<JournalEventType> = {
  ...CORE_REDUCERS,
  ...CHECKER_REDUCERS,
  ...KEY_AND_CHECK_REDUCERS,
  ...REVIEW_AND_ARBITER_REDUCERS,
  ...PR_MERGE_REDUCERS,
  ...CORRECTION_REDUCERS,
  ...SPLIT_REDUCERS,
  ...HARNESS_REDUCERS,
  ...ROUTING_REDUCERS,
};

export function reduceJournalEntries(entries: ReadonlyArray<JournalEntry>): ReplayedRunState {
  if (entries.length === 0) {
    throw new Error("Cannot reduce empty journal entries.");
  }
  const ctx = createReducerContext(entries[0]!);
  for (const entry of entries) {
    const reducer = JOURNAL_REDUCERS[entry.type] as EventReducer<typeof entry.type>;
    reducer(ctx, entry, entry.payload as Readonly<Record<string, unknown>>);
  }
  return finalizeReducerContext(ctx, entries);
}
