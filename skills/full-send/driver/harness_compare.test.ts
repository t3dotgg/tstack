import { expect, test } from "bun:test";
import { compareHarnessRuns } from "./harness.ts";

test("an allowed state change is not reported again on later steps of the same seed", () => {
  const step = (seed: number, n: number, op: string, tally: string, exit = 0) => ({ seed, step: n, op, obs: { "state.tally": tally, exit_code: exit } });
  const base = [step(1, 0, "add", "a1"), step(1, 1, "clear", "a1"), step(1, 2, "usage", "a1"), step(2, 0, "usage", "a1")];
  const cand = [step(1, 0, "add", "a1"), step(1, 1, "clear", "", 1), step(1, 2, "usage", "", 2), step(2, 0, "usage", "")];
  const allowed = [{ obs: "state.tally", when_op: ["clear"] }, { obs: "exit_code", when_op: ["clear"] }];
  const cmp = compareHarnessRuns(base, cand, allowed);
  // Seed 1: the cleared tally carries into the later usage step; the exit code does not (a real regression there).
  // Seed 2 had no clear: its tally change is a real regression.
  expect(cmp.diffCount).toBe(2);
  expect(cmp.signatures.map((s) => `${s.signature}@${s.example.seed}`).sort()).toEqual(["usage -> exit_code@1", "usage -> state.tally@2"]);
});
