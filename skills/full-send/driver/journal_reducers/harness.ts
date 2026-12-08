/**
 * Differential-harness events. Their state is read straight from the journal by `harness.ts`,
 * so replay only has to accept them.
 */

import type { EventReducerTable } from "./types.ts";

export const HARNESS_REDUCERS: EventReducerTable<"harness_decided" | "harness_recorded" | "harness_variants_ruled"> = {
  harness_decided() {},
  harness_recorded() {},
  harness_variants_ruled() {},
};
