import { expect, test } from "bun:test";
import { compareHarnessRuns, formatHarnessFeedback, formatHarnessVariantArbiterInstructions } from "./harness.ts";

test("an allowed state change is not reported again on later steps of the same seed", () => {
  const step = (seed: number, n: number, op: string, tally: string, exit = 0) => ({ seed, step: n, op, obs: { "state.tally": tally, exit_code: exit } });
  const base = [step(1, 0, "add", "a1"), step(1, 1, "clear", "a1"), step(1, 2, "usage", "a1"), step(2, 0, "usage", "a1"),
    step(3, 0, "clear", "a1"), step(3, 1, "reset", ""), step(3, 2, "add", "b1")];
  const cand = [step(1, 0, "add", "a1"), step(1, 1, "clear", "", 1), step(1, 2, "usage", "", 2), step(2, 0, "usage", ""),
    step(3, 0, "clear", ""), step(3, 1, "reset", ""), step(3, 2, "add", "b2")];
  const allowed = [{ obs: "state.tally", when_op: ["clear"] }, { obs: "exit_code", when_op: ["clear"] }];
  const cmp = compareHarnessRuns(base, cand, allowed);
  // Seed 1: the cleared tally carries into the later usage step; the exit code does not (a real regression there).
  // Seed 2 had no clear: its tally change is a real regression. Seed 3: the states match again after reset, so the later
  // divergence on add is new.
  expect(cmp.diffCount).toBe(3);
  expect(cmp.signatures.map((s) => `${s.signature}@${s.example.seed}`).sort()).toEqual(["add -> state.tally@3", "usage -> exit_code@1", "usage -> state.tally@2"]);
});

test("carried state checks per-step transitions for JSON objects and opaque values", () => {
  const step = (seed: number, n: number, op: string, obs: Record<string, unknown>) => ({ seed, step: n, op, obs });
  const allowed = [
    { obs: "state.tally", when_op: ["clear"] },
    { obs: "state.json", when_op: ["clear"] },
    { obs: "state.raw", when_op: ["clear"] },
  ];

  // Working JSON object transitions after an allowed clear pass with 0 regressions:
  // adding a new key `b`, incrementing the previously-cleared key `a` by +1, and a read-only `usage`.
  const workingObj = compareHarnessRuns(
    [
      step(1, 0, "add", { "state.tally": { a: 1 } }),
      step(1, 1, "clear", { "state.tally": { a: 1 } }),
      step(1, 2, "add", { "state.tally": { a: 1, b: 1 } }),
      step(1, 3, "add", { "state.tally": { a: 2, b: 1 } }),
      step(1, 4, "usage", { "state.tally": { a: 2, b: 1 } }),
    ],
    [
      step(1, 0, "add", { "state.tally": { a: 1 } }),
      step(1, 1, "clear", { "state.tally": {} }),
      step(1, 2, "add", { "state.tally": { b: 1 } }),
      step(1, 3, "add", { "state.tally": { a: 1, b: 1 } }),
      step(1, 4, "usage", { "state.tally": { a: 1, b: 1 } }),
    ],
    allowed,
  );
  expect(workingObj.diffCount).toBe(0);
  expect(workingObj.signatures).toEqual([]);

  // Broken JSON object transitions after an allowed clear are caught on the offending step only:
  // seed 2: no-op `add b` on step 2 (step 3 `usage` stays clean); seed 3: wrong value `{ b: 2 }` on step 2;
  // seed 4: JSON-stringified state object passes working `add b` on step 2 and catches no-op `add c` on step 3.
  const brokenObj = compareHarnessRuns(
    [
      step(2, 0, "add", { "state.tally": { a: 1 } }),
      step(2, 1, "clear", { "state.tally": { a: 1 } }),
      step(2, 2, "add", { "state.tally": { a: 1, b: 1 } }),
      step(2, 3, "usage", { "state.tally": { a: 1, b: 1 } }),
      step(3, 0, "add", { "state.tally": { a: 1 } }),
      step(3, 1, "clear", { "state.tally": { a: 1 } }),
      step(3, 2, "add", { "state.tally": { a: 1, b: 1 } }),
      step(4, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(4, 1, "clear", { "state.json": JSON.stringify({ a: 1 }) }),
      step(4, 2, "add", { "state.json": JSON.stringify({ a: 1, b: 1 }) }),
      step(4, 3, "add", { "state.json": JSON.stringify({ a: 1, b: 1, c: 1 }) }),
    ],
    [
      step(2, 0, "add", { "state.tally": { a: 1 } }),
      step(2, 1, "clear", { "state.tally": {} }),
      step(2, 2, "add", { "state.tally": {} }),
      step(2, 3, "usage", { "state.tally": {} }),
      step(3, 0, "add", { "state.tally": { a: 1 } }),
      step(3, 1, "clear", { "state.tally": {} }),
      step(3, 2, "add", { "state.tally": { b: 2 } }),
      step(4, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(4, 1, "clear", { "state.json": JSON.stringify({}) }),
      step(4, 2, "add", { "state.json": JSON.stringify({ b: 1 }) }),
      step(4, 3, "add", { "state.json": JSON.stringify({ b: 1 }) }),
    ],
    allowed,
  );
  expect(brokenObj.diffCount).toBe(3);
  expect(
    brokenObj.signatures
      .flatMap((s) => s.variants.flatMap((v) => v.steps.map((st) => `${s.signature}@${st}`)))
      .sort(),
  ).toEqual(["add -> state.json@4:3", "add -> state.tally@2:2", "add -> state.tally@3:2"]);

  // Opaque non-JSON state carried after an allowed clear:
  // step 2 (both unchanged) and step 3 (both changed) pass; step 4 (base changed, candidate unchanged)
  // and step 5 (base unchanged, candidate changed) are caught as regressions.
  const opaque = compareHarnessRuns(
    [
      step(5, 0, "add", { "state.raw": "a1" }),
      step(5, 1, "clear", { "state.raw": "a1" }),
      step(5, 2, "usage", { "state.raw": "a1" }),
      step(5, 3, "add", { "state.raw": "a1,b1" }),
      step(5, 4, "add", { "state.raw": "a1,b1,c1" }),
      step(5, 5, "usage", { "state.raw": "a1,b1,c1" }),
    ],
    [
      step(5, 0, "add", { "state.raw": "a1" }),
      step(5, 1, "clear", { "state.raw": "" }),
      step(5, 2, "usage", { "state.raw": "" }),
      step(5, 3, "add", { "state.raw": "b1" }),
      step(5, 4, "add", { "state.raw": "b1" }),
      step(5, 5, "usage", { "state.raw": "b1,corrupt" }),
    ],
    allowed,
  );
  expect(opaque.diffCount).toBe(2);
  expect(
    opaque.signatures
      .flatMap((s) => s.variants.flatMap((v) => v.steps.map((st) => `${s.signature}@${st}`)))
      .sort(),
  ).toEqual(["add -> state.raw@5:4", "usage -> state.raw@5:5"]);

  // Edge cases from review:
  // seed 6: equal final value where only candidate mutated (usage restores old value while base stayed unchanged) -> caught.
  // seed 7: observation absent on both sides clears carry -> later divergence caught.
  // seed 8: malformed JSON string on candidate vs JSON object string on base -> caught.
  // seed 9: nested parent key removal vs empty object -> caught.
  // seed 10: reverse on both arrays matches; append vs prepend is caught.
  // seed 11: opposite-sign tiny numeric deltas (+1e-10 vs -1e-10) -> caught.
  const edgeCases = compareHarnessRuns(
    [
      step(6, 0, "add", { "state.tally": { a: 1 } }),
      step(6, 1, "clear", { "state.tally": { a: 1 } }),
      step(6, 2, "usage", { "state.tally": { a: 1 } }),
      step(7, 0, "add", { "state.tally": { a: 1 } }),
      step(7, 1, "clear", { "state.tally": { a: 1 } }),
      step(7, 2, "drop", {}),
      step(7, 3, "usage", { "state.tally": { a: 1 } }),
      step(8, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(8, 1, "clear", { "state.json": JSON.stringify({ a: 1 }) }),
      step(8, 2, "add", { "state.json": JSON.stringify({ a: 1, b: 1 }) }),
      step(9, 0, "add", { "state.tally": { group: { a: 1, b: 1 } } }),
      step(9, 1, "clear", { "state.tally": { group: { a: 1, b: 1 } } }),
      step(9, 2, "prune", { "state.tally": {} }),
      step(10, 0, "add", { "state.tally": { items: ["a", "b", "c"] } }),
      step(10, 1, "clear", { "state.tally": { items: ["a", "b", "c"] } }),
      step(10, 2, "reverse", { "state.tally": { items: ["c", "b", "a"] } }),
      step(10, 3, "push", { "state.tally": { items: ["c", "b", "a", "d"] } }),
      step(11, 0, "add", { "state.tally": { x: 1 } }),
      step(11, 1, "clear", { "state.tally": { x: 1 } }),
      step(11, 2, "nudge", { "state.tally": { x: 1 + 1e-10 } }),
    ],
    [
      step(6, 0, "add", { "state.tally": { a: 1 } }),
      step(6, 1, "clear", { "state.tally": {} }),
      step(6, 2, "usage", { "state.tally": { a: 1 } }),
      step(7, 0, "add", { "state.tally": { a: 1 } }),
      step(7, 1, "clear", { "state.tally": {} }),
      step(7, 2, "drop", {}),
      step(7, 3, "usage", { "state.tally": { a: 2 } }),
      step(8, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(8, 1, "clear", { "state.json": JSON.stringify({}) }),
      step(8, 2, "add", { "state.json": "{bad" }),
      step(9, 0, "add", { "state.tally": { group: { a: 1, b: 1 } } }),
      step(9, 1, "clear", { "state.tally": { group: { b: 1 } } }),
      step(9, 2, "prune", { "state.tally": { group: {} } }),
      step(10, 0, "add", { "state.tally": { items: ["a", "b", "c"] } }),
      step(10, 1, "clear", { "state.tally": { items: ["b", "c"] } }),
      step(10, 2, "reverse", { "state.tally": { items: ["c", "b"] } }),
      step(10, 3, "push", { "state.tally": { items: ["d", "c", "b"] } }),
      step(11, 0, "add", { "state.tally": { x: 1 } }),
      step(11, 1, "clear", { "state.tally": { x: 0 } }),
      step(11, 2, "nudge", { "state.tally": { x: -1e-10 } }),
    ],
    allowed,
  );
  expect(edgeCases.diffCount).toBe(6);
  expect(
    edgeCases.signatures
      .flatMap((s) => s.variants.flatMap((v) => v.steps.map((st) => `${s.signature}@${st}`)))
      .sort(),
  ).toEqual([
    "add -> state.json@8:2",
    "nudge -> state.tally@11:2",
    "prune -> state.tally@9:2",
    "push -> state.tally@10:3",
    "usage -> state.tally@6:2",
    "usage -> state.tally@7:3",
  ]);

  // Round-2 review blockers:
  // seed 12: nested object rewrite on untouched key `b` when parent converges -> caught.
  // seed 13: append vs prepend converging to the same array -> caught.
  // seed 14: opposite numeric deltas (+1 vs -1) converging to the same number -> caught.
  // seed 15: opaque "old" -> "new" vs "new" -> "new" (no-op converging to non-empty value) -> caught.
  const convergingWrong = compareHarnessRuns(
    [
      step(12, 0, "add", { "state.tally": { group: { a: 1, b: 1 } } }),
      step(12, 1, "clear", { "state.tally": { group: { a: 1, b: 1 } } }),
      step(12, 2, "inc-a", { "state.tally": { group: { a: 2, b: 1 } } }),
      step(13, 0, "add", { "state.tally": { items: ["a"] } }),
      step(13, 1, "clear", { "state.tally": { items: ["a"] } }),
      step(13, 2, "push", { "state.tally": { items: ["a", "b"] } }),
      step(14, 0, "add", { "state.tally": { x: 0 } }),
      step(14, 1, "clear", { "state.tally": { x: 0 } }),
      step(14, 2, "inc", { "state.tally": { x: 1 } }),
      step(15, 0, "add", { "state.raw": "old" }),
      step(15, 1, "clear", { "state.raw": "old" }),
      step(15, 2, "write", { "state.raw": "new" }),
    ],
    [
      step(12, 0, "add", { "state.tally": { group: { a: 1, b: 1 } } }),
      step(12, 1, "clear", { "state.tally": { group: { a: 1, b: 2 } } }),
      step(12, 2, "inc-a", { "state.tally": { group: { a: 2, b: 1 } } }),
      step(13, 0, "add", { "state.tally": { items: ["a"] } }),
      step(13, 1, "clear", { "state.tally": { items: ["b"] } }),
      step(13, 2, "push", { "state.tally": { items: ["a", "b"] } }),
      step(14, 0, "add", { "state.tally": { x: 0 } }),
      step(14, 1, "clear", { "state.tally": { x: 2 } }),
      step(14, 2, "inc", { "state.tally": { x: 1 } }),
      step(15, 0, "add", { "state.raw": "old" }),
      step(15, 1, "clear", { "state.raw": "new" }),
      step(15, 2, "write", { "state.raw": "new" }),
    ],
    allowed,
  );
  expect(convergingWrong.diffCount).toBe(4);
  expect(
    convergingWrong.signatures
      .flatMap((s) => s.variants.flatMap((v) => v.steps.map((st) => `${s.signature}@${st}`)))
      .sort(),
  ).toEqual([
    "inc -> state.tally@14:2",
    "inc-a -> state.tally@12:2",
    "push -> state.tally@13:2",
    "write -> state.raw@15:2",
  ]);

  // Allowed file deletion (`cPrev = undefined`) followed by read-only `usage` and recreating `add b` passes;
  // a broken `add c` leaving the file absent or corrupting it to malformed JSON is caught.
  const fileDeletion = compareHarnessRuns(
    [
      step(16, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(16, 1, "clear", { "state.json": JSON.stringify({ a: 1 }) }),
      step(16, 2, "usage", { "state.json": JSON.stringify({ a: 1 }) }),
      step(16, 3, "add", { "state.json": JSON.stringify({ a: 1, b: 1 }) }),
      step(17, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(17, 1, "clear", { "state.json": JSON.stringify({ a: 1 }) }),
      step(17, 2, "add", { "state.json": JSON.stringify({ a: 1, b: 1 }) }),
      step(18, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(18, 1, "clear", { "state.json": JSON.stringify({ a: 1 }) }),
      step(18, 2, "add", { "state.json": JSON.stringify({ a: 1, b: 1 }) }),
    ],
    [
      step(16, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(16, 1, "clear", {}),
      step(16, 2, "usage", {}),
      step(16, 3, "add", { "state.json": JSON.stringify({ b: 1 }) }),
      step(17, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(17, 1, "clear", {}),
      step(17, 2, "add", {}),
      step(18, 0, "add", { "state.json": JSON.stringify({ a: 1 }) }),
      step(18, 1, "clear", {}),
      step(18, 2, "add", { "state.json": "{bad" }),
    ],
    allowed,
  );
  expect(fileDeletion.diffCount).toBe(2);
  expect(
    fileDeletion.signatures
      .flatMap((s) => s.variants.flatMap((v) => v.steps.map((st) => `${s.signature}@${st}`)))
      .sort(),
  ).toEqual(["add -> state.json@17:2", "add -> state.json@18:2"]);

  // Distinct carried transitions ending at the same value ({x:2} -> {x:1} vs {x:3} -> {x:1}) produce distinct
  // variant keys so an exemption for the first does not mask the second, and both endpoints appear in prompts/feedback.
  const baseTrans = [
    step(19, 0, "add", { "state.tally": { x: 0 } }),
    step(19, 1, "clear", { "state.tally": { x: 0 } }),
    step(19, 2, "inc", { "state.tally": { x: 1 } }),
  ];
  const candTransA = [
    step(19, 0, "add", { "state.tally": { x: 0 } }),
    step(19, 1, "clear", { "state.tally": { x: 2 } }),
    step(19, 2, "inc", { "state.tally": { x: 1 } }),
  ];
  const candTransB = [
    step(19, 0, "add", { "state.tally": { x: 0 } }),
    step(19, 1, "clear", { "state.tally": { x: 3 } }),
    step(19, 2, "inc", { "state.tally": { x: 1 } }),
  ];
  const cmpA = compareHarnessRuns(baseTrans, candTransA, allowed);
  const cmpB = compareHarnessRuns(baseTrans, candTransB, allowed);
  const varA = cmpA.signatures[0]!.variants[0]!;
  const varB = cmpB.signatures[0]!.variants[0]!;
  expect(varA.key).not.toBe(varB.key);
  expect(varA.basePrev).toEqual({ x: 0 });
  expect(varA.candidatePrev).toEqual({ x: 2 });
  expect(varB.candidatePrev).toEqual({ x: 3 });

  const exemptA = new Map([[varA.key, new Set(varA.steps)]]);
  expect(compareHarnessRuns(baseTrans, candTransA, allowed, exemptA).diffCount).toBe(0);
  expect(compareHarnessRuns(baseTrans, candTransB, allowed, exemptA).diffCount).toBe(1);

  const feedbackA = formatHarnessFeedback("deadbeef", cmpA);
  expect(feedbackA).toContain('base: {"x":0} -> {"x":1}');
  expect(feedbackA).toContain('yours: {"x":2} -> {"x":1}');
  const arbiterPrompt = formatHarnessVariantArbiterInstructions([
    {
      id: "v1",
      signature: varA.signature,
      op: varA.op,
      obs: varA.obs,
      base: { present: varA.basePresent, value: varA.base },
      candidate: { present: varA.candidatePresent, value: varA.candidate },
      basePrev: { present: varA.basePrevPresent!, value: varA.basePrev },
      candidatePrev: { present: varA.candidatePrevPresent!, value: varA.candidatePrev },
    },
  ]);
  expect(arbiterPrompt).toContain('{"present":true,"value":{"x":0}} -> {"present":true,"value":{"x":1}}');
  expect(arbiterPrompt).toContain('{"present":true,"value":{"x":2}} -> {"present":true,"value":{"x":1}}');
});
