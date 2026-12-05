import { describe, expect, test } from "bun:test";
import { resolveDisputesWithArbiter } from "./arbiter.ts";
import { DEFAULT_FAKE_CAPABILITIES } from "./fake_t3.ts";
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

  test("downgraded and arbiter-dismissed findings are excluded from active round-limit blocker counts and MUST STAY FIXED", async () => {
    const header = "Findings from earlier review rounds (MUST STAY FIXED; do not regress any of them while fixing this round):";

    // Case 1: Round 1 arbiter-dismissed R1D1 + round 3 category-downgraded C4 -> active blockers drop 2 -> 1,
    // round 4 runs with one `should` finding (requiring a fix whose MUST STAY FIXED lists exactly C1,C2,C3,R2B1,R2B2,R3B1),
    // and round 5 approves.
    await withStageHarness("rp24-downgraded-and-dismissed", async (h) => {
      const heads = [
        h.headSha1,
        h.commitFix("fix 1"),
        h.commitFix("fix 2"),
        h.commitFix("fix 3"),
        h.commitFix("fix 4"),
      ];
      let reviewRound = 0;
      const dismissedFinding: ReviewerFinding = {
        ...makeBlocker("R1D1", "Arbiter-dismissed round 1 finding"),
        file: "src/dismissed.ts",
        category: "dismissed-cat",
      };
      h.fake.setOutputHandler((args) => {
        const title = String(args.title ?? "");
        if (title.includes("arbiter")) {
          return {
            ruling: "dismiss",
            agrees_with: "builder",
            category: "dismissed-cat",
            reason: "Not required by the spec.",
            precedent_establishes_reading: false,
            precedent_cited: null,
            reversible: true,
            decision: "Dismiss out-of-spec finding.",
          };
        }
        reviewRound += 1;
        const head = heads[reviewRound - 1]!;
        if (reviewRound === 1) {
          // 1 dismissed + 3 in category `shared-cat` (triggers general rule at 3; 4th in round 3 gets downgraded).
          return makeChanges(h.baseSha, head, [
            dismissedFinding,
            { ...makeBlocker("C1", "Cat finding 1"), category: "shared-cat" },
            { ...makeBlocker("C2", "Cat finding 2"), category: "shared-cat" },
            { ...makeBlocker("C3", "Cat finding 3"), category: "shared-cat" },
          ]);
        }
        if (reviewRound === 2) {
          // 2 active blockers in round 2.
          return makeChanges(h.baseSha, head, blockers(2, 2));
        }
        if (reviewRound === 3) {
          // 1 active blocker + 1 category-downgraded finding (`shared-cat` 4th -> nit): active blockers drop 2 -> 1!
          return makeChanges(h.baseSha, head, [
            { ...makeBlocker("R3B1", "Active round 3 blocker"), category: "r3-active" },
            { ...makeBlocker("C4", "4th shared-cat finding downgraded to nit"), category: "shared-cat" },
          ]);
        }
        if (reviewRound === 4) {
          // 1 `should` finding (0 blockers -> drops 1 -> 0, runs fix with earlierFindings, then round 5 approves).
          return makeChanges(h.baseSha, head, [
            {
              ...makeBlocker("R4S1", "Round 4 should finding"),
              severity: "should",
              category: "r4-should",
            },
          ]);
        }
        return approve(h.baseSha, head);
      });

      const fixes: FixContext[] = [];
      const result = await h.runReview({
        requestBuilderReply: (ctx) => ({
          responses: ctx.reviewOutput.findings.map((f) => ({
            finding_id: f.id,
            action: f.id === "R1D1" ? ("dispute" as const) : ("fix" as const),
            reason: f.id === "R1D1" ? "Out of spec." : "Will fix",
          })),
        }),
        onDispute: async (ctx) => {
          const res = await resolveDisputesWithArbiter({
            runId: ctx.runId,
            runDir: h.env.runPaths.runDir,
            repoRoot: h.env.repoDir,
            round: ctx.round,
            baseSha: ctx.baseSha,
            headSha: ctx.headSha,
            expectedRequestSha256: h.env.requestSha256,
            disputedBlockers: ctx.disputedBlockers,
            lock: h.lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: h.client,
          });
          return res.action === "dismissed_all"
            ? { action: "fix", fixFindingIds: [], rulings: res.rulings, decisions: res.decisions }
            : res;
        },
        onFix: (ctx: FixContext) => {
          fixes.push(ctx);
          return { proofPassed: true, headSha: heads[ctx.round]!, proofSummary: `green after round ${ctx.round}` };
        },
      });

      expect(result.status).toBe("approved");
      if (result.status !== "approved") throw new Error("expected approved");
      expect(result.roundsUsed).toBe(5);

      const round4Brief = buildReviewFixFeedback(fixes.find((f) => f.round === 4)!);
      const sectionStart = round4Brief.indexOf(header);
      expect(sectionStart).toBeGreaterThan(-1);
      expect(round4Brief.slice(sectionStart)).toBe(
        [
          header,
          "- round 1 [C1] (blocker) src/csv.ts:1: Cat finding 1",
          "- round 1 [C2] (blocker) src/csv.ts:1: Cat finding 2",
          "- round 1 [C3] (blocker) src/csv.ts:1: Cat finding 3",
          "- round 2 [R2B1] (blocker) src/csv.ts:1: Round 2 blocker 1",
          "- round 2 [R2B2] (blocker) src/csv.ts:1: Round 2 blocker 2",
          "- round 3 [R3B1] (blocker) src/csv.ts:1: Active round 3 blocker",
        ].join("\n"),
      );
    });

    // Case 2: Round 2 has 2 raw blockers with 1 arbiter-dismissed (1 active blocker); round 3 has 1 active blocker ->
    // active counts tie 1 to 1, so the loop stops at round 3 with NO round-4 launch.
    await withStageHarness("rp24-round2-dismissal-tie", async (h) => {
      const heads = [h.headSha1, h.commitFix("fix 1"), h.commitFix("fix 2"), h.commitFix("fix 3")];
      let reviewLaunches = 0;
      h.fake.setOutputHandler((args) => {
        const title = String(args.title ?? "");
        if (title.includes("arbiter")) {
          return {
            ruling: "dismiss",
            agrees_with: "builder",
            category: "r2-dismissed-cat",
            reason: "Not required by the spec.",
            precedent_establishes_reading: false,
            precedent_cited: null,
            reversible: true,
            decision: "Dismiss out-of-spec finding.",
          };
        }
        reviewLaunches += 1;
        const head = heads[reviewLaunches - 1]!;
        if (reviewLaunches === 1) return makeChanges(h.baseSha, head, blockers(1, 2));
        if (reviewLaunches === 2) {
          return makeChanges(h.baseSha, head, [
            { ...makeBlocker("R2B1", "Active round 2 blocker"), category: "r2-active" },
            { ...makeBlocker("R2D1", "Dismissed round 2 blocker"), file: "src/dismissed2.ts", category: "r2-dismissed-cat" },
          ]);
        }
        if (reviewLaunches === 3) {
          return makeChanges(h.baseSha, head, [
            { ...makeBlocker("R3B1", "Active round 3 blocker"), category: "r3-active" },
          ]);
        }
        throw new Error(`Unexpected review round ${reviewLaunches}`);
      });

      const result = await h.runReview({
        requestBuilderReply: (ctx) => ({
          responses: ctx.reviewOutput.findings.map((f) => ({
            finding_id: f.id,
            action: f.id === "R2D1" ? ("dispute" as const) : ("fix" as const),
            reason: f.id === "R2D1" ? "Out of spec." : "Will fix",
          })),
        }),
        onDispute: async (ctx) => {
          const res = await resolveDisputesWithArbiter({
            runId: ctx.runId,
            runDir: h.env.runPaths.runDir,
            repoRoot: h.env.repoDir,
            round: ctx.round,
            baseSha: ctx.baseSha,
            headSha: ctx.headSha,
            expectedRequestSha256: h.env.requestSha256,
            disputedBlockers: ctx.disputedBlockers,
            lock: h.lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: h.client,
          });
          return res.action === "dismissed_all"
            ? { action: "fix", fixFindingIds: [], rulings: res.rulings, decisions: res.decisions }
            : res;
        },
        onFix: (ctx: FixContext) => ({
          proofPassed: true,
          headSha: heads[ctx.round]!,
          proofSummary: `green after round ${ctx.round}`,
        }),
      });

      expect(result.status).toBe("stopped");
      if (result.status !== "stopped") throw new Error("expected stopped");
      expect(result.reason).toBe("review_round_limit_reached");
      expect(result.roundsUsed).toBe(3);
      expect(reviewLaunches).toBe(3);
    });
  });
});

describe("R-P24 builder fix brief keeps earlier findings fixed", () => {
  test("round 3's fix brief lists every in-scope finding from rounds 1 and 2 as must stay fixed", async () => {
    const { fixes } = await runPlan("rp24-fix-brief", [2, 2, 1, "approve"]);
    const round1 = fixes.find((f) => f.round === 1)!;
    const round3 = fixes.find((f) => f.round === 3)!;
    const header = "Findings from earlier review rounds (MUST STAY FIXED; do not regress any of them while fixing this round):";

    expect(round1.earlierFindings).toBeUndefined();
    expect(buildReviewFixFeedback(round1)).not.toContain(header);

    const brief3 = buildReviewFixFeedback(round3);
    const sectionStart = brief3.indexOf(header);
    expect(sectionStart).toBeGreaterThan(-1);
    expect(brief3.slice(sectionStart)).toBe(
      [
        header,
        "- round 1 [R1B1] (blocker) src/csv.ts:1: Round 1 blocker 1",
        "- round 1 [R1B2] (blocker) src/csv.ts:1: Round 1 blocker 2",
        "- round 2 [R2B1] (blocker) src/csv.ts:1: Round 2 blocker 1",
        "- round 2 [R2B2] (blocker) src/csv.ts:1: Round 2 blocker 2",
      ].join("\n"),
    );
  });
});
