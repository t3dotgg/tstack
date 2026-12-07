import { expect, test } from "bun:test";
import { compareHarnessRuns } from "./harness.ts";

test("an allowed state change is not reported again on later steps of the same seed", () => {
  const step = (seed: number, n: number, op: string, tally: string) => ({ seed, step: n, op, obs: { tally } });
  const base = [step(1, 0, "add", "a1"), step(1, 1, "clear", "a1"), step(1, 2, "usage", "a1"), step(2, 0, "usage", "a1")];
  const cand = [step(1, 0, "add", "a1"), step(1, 1, "clear", ""), step(1, 2, "usage", ""), step(2, 0, "usage", "")];
  const cmp = compareHarnessRuns(base, cand, [{ obs: "tally", when_op: ["clear"] }]);
  // Seed 1: the clear is allowed and its effect carries into the later usage step. Seed 2 had no clear: a real regression.
  expect(cmp.diffCount).toBe(1);
  expect(cmp.signatures.map((s) => `${s.signature}@${s.example.seed}`)).toEqual(["usage -> tally@2"]);
});
