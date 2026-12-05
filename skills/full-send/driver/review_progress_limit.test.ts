import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { buildReviewFixFeedback } from "./pipeline.ts";
import type { ReviewerFinding, ReviewerOutput } from "./schemas.ts";
import type { FixContext } from "./stages.ts";
import { fixAllReply, makeBlocker, makeChanges, withStageHarness } from "./test_helpers/stages_scenario.ts";

// Distinct categories keep the fix-G category rule (3 per category) out of these scenarios.
const blockers = (round: number, count: number): ReviewerFinding[] =>
  Array.from({ length: count }, (_, i) => ({
    ...makeBlocker(`R${round}B${i + 1}`, `Round ${round} blocker ${i + 1}`),
    category: `r${round}-b${i + 1}`,
  }));

const approve = (base: string, head: string): ReviewerOutput => ({
  verdict: "APPROVE",
  reviewed_base: base,
  reviewed_head: head,
  findings: [],
});

/** Runs a review loop whose round N returns `plan[N-1]` blockers (or APPROVE for "approve"). */
async function runPlan(name: string, plan: ReadonlyArray<number | "approve">) {
  return withStageHarness(name, async (h) => {
    const heads = [h.headSha1];
    for (let i = 1; i < plan.length + 1; i += 1) heads.push(h.commitFix(`fix ${i}`));
    let launches = 0;
    h.fake.setOutputHandler(() => {
      launches += 1;
      const step = plan[launches - 1];
      if (step === undefined) throw new Error(`Round ${launches} launched beyond the plan`);
      const head = heads[launches - 1]!;
      return step === "approve" ? approve(h.baseSha, head) : makeChanges(h.baseSha, head, blockers(launches, step));
    });
    const fixes: FixContext[] = [];
    const result = await h.runReview({
      requestBuilderReply: (ctx) => fixAllReply(ctx, "Will fix"),
      onFix: (ctx: FixContext) => {
        fixes.push(ctx);
        return { proofPassed: true, headSha: heads[ctx.round]!, proofSummary: `green after round ${ctx.round}` };
      },
    });
    const replay = h.replay();
    return { result, launches, fixes, replay };
  });
}

describe("R-P24 progress-based review round limit", () => {
  test("blockers drop 2 -> 1 at the base limit, so round 4 runs and approves", async () => {
    const { result, launches, replay } = await runPlan("rp24-approve-round-4", [2, 2, 1, "approve"]);
    expect(result.status).toBe("approved");
    if (result.status !== "approved") throw new Error("expected approved");
    expect(result.roundsUsed).toBe(4);
    expect(launches).toBe(4);
    expect(replay.reviewLoop?.hardCapRounds).toBe(5);
  });

  test("blockers do not drop in round 4, so it stops at round 4", async () => {
    const { result, launches } = await runPlan("rp24-stop-round-4", [2, 2, 1, 1]);
    expect(result.status).toBe("stopped");
    if (result.status !== "stopped") throw new Error("expected stopped");
    expect(result.reason).toBe("review_round_limit_reached");
    expect(result.roundsUsed).toBe(4);
    expect(launches).toBe(4);
  });

  test("blockers that keep dropping stop at the hard cap of 5", async () => {
    const { result, launches } = await runPlan("rp24-hard-cap", [5, 4, 3, 2, 1]);
    expect(result.status).toBe("stopped");
    if (result.status !== "stopped") throw new Error("expected stopped");
    expect(result.reason).toBe("review_round_limit_reached");
    expect(result.roundsUsed).toBe(5);
    expect(launches).toBe(5);
  });

  test("blockers not dropping at the base limit still stop at round 3", async () => {
    const { result, launches } = await runPlan("rp24-stop-round-3", [2, 1, 1]);
    expect(result.status).toBe("stopped");
    if (result.status !== "stopped") throw new Error("expected stopped");
    expect(result.roundsUsed).toBe(3);
    expect(launches).toBe(3);
  });
});

describe("R-P24 old journals", () => {
  test("a review loop journaled without hardCapRounds keeps the fixed limit of 3 even when blockers drop", async () => {
    await withStageHarness("rp24-old-journal", async (h) => {
      const heads = [h.headSha1, h.commitFix("fix 1"), h.commitFix("fix 2"), h.commitFix("fix 3")];
      const plan = [3, 2, 1];
      let launches = 0;
      h.fake.setOutputHandler(() => {
        launches += 1;
        return makeChanges(h.baseSha, heads[launches - 1]!, blockers(launches, plan[launches - 1]!));
      });
      const onFix = (ctx: FixContext) => {
        if (ctx.round === 3) throw new Error("simulated crash before round 3's fix");
        return { proofPassed: true, headSha: heads[ctx.round]!, proofSummary: "green" };
      };
      const requestBuilderReply = (ctx: Parameters<typeof fixAllReply>[0]) => fixAllReply(ctx, "Will fix");
      await expect(h.runReview({ requestBuilderReply, onFix })).rejects.toThrow(/simulated crash/u);
      expect(launches).toBe(3);

      // Rewrite the journal as a pre-R-P24 driver would have written it.
      const path = h.env.runPaths.journalPath;
      const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => {
        const e = JSON.parse(l) as { type: string; payload: Record<string, unknown> };
        if (e.type === "review_round_started") delete e.payload.hardCapRounds;
        return JSON.stringify(e);
      });
      writeFileSync(path, `${lines.join("\n")}\n`);

      const resumed = await h.runReview({ requestBuilderReply, onFix });
      expect(resumed.status).toBe("stopped");
      if (resumed.status !== "stopped") throw new Error("expected stopped");
      expect(resumed.reason).toBe("review_round_limit_reached");
      expect(resumed.roundsUsed).toBe(3);
      expect(launches).toBe(3);
    });
  });
});

describe("R-P24 builder fix brief keeps earlier findings fixed", () => {
  test("round 3's fix brief lists every in-scope finding from rounds 1 and 2 as must stay fixed", async () => {
    const { fixes } = await runPlan("rp24-fix-brief", [2, 2, 1, "approve"]);
    const round3 = fixes.find((f) => f.round === 3);
    if (!round3) throw new Error("expected a round 3 fix");
    const brief = buildReviewFixFeedback(round3);
    expect(brief).toContain("MUST STAY FIXED");
    for (const id of ["R1B1", "R1B2", "R2B1", "R2B2"]) {
      expect(brief).toContain(`[${id}]`);
    }
    expect(brief).toContain("round 1 [R1B1] (blocker) src/csv.ts:1: Round 1 blocker 1");
    const round1 = fixes.find((f) => f.round === 1);
    expect(buildReviewFixFeedback(round1!)).not.toContain("MUST STAY FIXED");
  });
});
