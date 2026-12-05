import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { BuilderReplyTerminalError, type FixContext } from "./stages.ts";
import { ThreadStalledError } from "./t3.ts";
import {
  
  catchError,
  fixAllReply,
  
  makeBlocker,
  makeChanges,
  
  makeShould,
  setupTwoRoundReviewer,
  withStageHarness,
} from "./test_helpers/stages_scenario.ts";

describe("validateBuilderReply schema and coverage rules", () => {
});

describe("runReviewLoop: builder reply enforcement and T3 transport", () => {

  test("S3: dropped t3_thread_send reply reuses persisted clientRequestId on resume with strictly one accepted builder send", async () => {
    await withStageHarness("review-s3-send-idempotency", async (h) => {
      const headSha2 = h.commitFix("s3 fix");
      setupTwoRoundReviewer(h, headSha2, {
        builderReply: { responses: [{ finding_id: "B1", action: "fix", reason: "fixing B1" }] },
      });

      const { threadId: builderThreadId, record } = await h.launchBuilder("proj-s3", "builder-s3");
      h.fake.injectFault("t3_thread_send", { kind: "drop_after_send", status: 502, message: "dropped after send" });

      const opts = { builderThreadId, onFix: () => ({ proofPassed: true, headSha: headSha2 }) };
      await expect(h.runReview(opts)).rejects.toThrow(/MCP HTTP 502/u);

      const firstKey = h.replay().reviewLoop?.rounds[0]?.pendingBuilderReply?.clientRequestId;
      expect(firstKey).toBe(h.cid(`builder-reply:round-1:${h.headSha1}:attempt-1`));
      expect(record.messages).toHaveLength(2);

      const resumed = await h.runReview(opts);
      expect(resumed.status).toBe("approved");
      expect(record.messages).toHaveLength(2);
      const sendCalls = h.fake.calls.filter((c) => c.toolName === "t3_thread_send");
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[0]!.args.clientRequestId).toBe(firstKey);
      expect(sendCalls[1]!.args.clientRequestId).toBe(firstKey);
    });
  });

  test("S6: confirmed terminal builder failure clears pending key so retry allocates attempt-2; wait timeout keeps attempt-1", async () => {
    await withStageHarness("review-s6-terminal-builder-fail", async (h) => {
      const headSha2 = h.commitFix("s6 fix");
      setupTwoRoundReviewer(h, headSha2, {
        builderReply: { responses: [{ finding_id: "B1", action: "fix", reason: "fixed after retry" }] },
      });

      const { threadId: builderThreadId, record } = await h.launchBuilder("proj-s6", "builder-s6");
      const loopParams = h.reviewParams({
        builderThreadId,
        timeoutMs: 200,
        waitPollTimeoutMs: 100,
        onFix: () => ({ proofPassed: true, headSha: headSha2 }),
      });

      h.fake.injectFault("t3_thread_wait", { kind: "delay", ms: 1 });
      h.fake.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "completed" });

      const builderTimeoutErr = await catchError(() => h.runReview(loopParams));
      expect(builderTimeoutErr).toBeInstanceOf(ThreadStalledError);
      expect((builderTimeoutErr as ThreadStalledError).stopReason).toBe("wait_timeout");
      expect((builderTimeoutErr as Error).message).toMatch(/Builder reply timed out/u);
      expect(h.replay().reviewLoop?.rounds[0]?.pendingBuilderReply?.attempt).toBe(1);

      h.fake.injectFault("t3_thread_wait", { kind: "invalid_output", status: "failed", output: null });
      await expect(h.runReview(loopParams)).rejects.toThrow(BuilderReplyTerminalError);

      const afterTerminal = h.replay();
      expect(afterTerminal.reviewLoop?.rounds[0]?.pendingBuilderReply).toBeUndefined();
      expect(afterTerminal.reviewLoop?.rounds[0]?.builderReplyAttemptCount).toBe(1);

      const recovered = await h.runReview(loopParams);
      expect(recovered.status).toBe("approved");
      expect(record.messages).toHaveLength(3);
      const sendCalls = h.fake.calls.filter((c) => c.toolName === "t3_thread_send");
      expect(sendCalls).toHaveLength(3);
      expect(sendCalls[0]!.args.clientRequestId).toBe(h.cid(`builder-reply:round-1:${h.headSha1}:attempt-1`));
      expect(sendCalls[1]!.args.clientRequestId).toBe(h.cid(`builder-reply:round-1:${h.headSha1}:attempt-1`));
      expect(sendCalls[2]!.args.clientRequestId).toBe(h.cid(`builder-reply:round-1:${h.headSha1}:attempt-2`));
    });
  });
});

describe("runReviewLoop: round limits, fix-to-proof cycle, and dispute seam", () => {
  test("review scope: a round-3 review whose findings are all out of scope approves instead of hitting the round limit", async () => {
    await withStageHarness("review-round3-out-of-scope", async (h) => {
      const headSha2 = h.commitFix("fix 1");
      const headSha3 = h.commitFix("fix 2");
      const shaByRound = new Map([
        [1, h.headSha1],
        [2, headSha2],
        [3, headSha3],
      ]);

      let reviewerLaunches = 0;
      h.fake.setOutputHandler(() => {
        reviewerLaunches += 1;
        const expectedHead = shaByRound.get(reviewerLaunches);
        if (!expectedHead) throw new Error(`Unexpected review round ${reviewerLaunches}`);
        const findings =
          reviewerLaunches < 3
            ? [{ ...makeBlocker(`B${reviewerLaunches}`, `Request rule broken on round ${reviewerLaunches}`), in_scope: true }]
            : [
                { ...makeBlocker("E1", "Extremely long multiline field could exhaust memory"), in_scope: false },
                { ...makeShould("E2", "Consider streaming large files"), in_scope: false },
              ];
        return makeChanges(h.baseSha, expectedHead, findings);
      });

      const builderRounds: number[] = [];
      const result = await h.runReview({
        requestBuilderReply: (ctx) => {
          builderRounds.push(ctx.round);
          return fixAllReply(ctx, "Will fix");
        },
        onFix: (ctx: FixContext) => ({
          proofPassed: true,
          headSha: ctx.round === 1 ? headSha2 : headSha3,
          proofSummary: `Proof green after round ${ctx.round}`,
        }),
      });

      expect(result.status).toBe("approved");
      if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
      expect(result.roundsUsed).toBe(3);
      expect(result.headSha).toBe(headSha3);
      expect(reviewerLaunches).toBe(3);
      expect(builderRounds).toEqual([1, 2]);
      expect(result.reviewOutput.verdict).toBe("APPROVE");
      const replayed = h.replay();
      const round3 = replayed.reviewLoop?.rounds.find((r) => r.round === 3);
      expect(round3?.verdict).toBe("APPROVE");
      expect(round3?.findings?.map((f) => [f.id, f.in_scope])).toEqual([
        ["E1", false],
        ["E2", false],
      ]);
      expect(replayed.reviewLoop?.approved?.round).toBe(3);
      expect(replayed.reviewLoop?.approved?.headSha).toBe(headSha3);
      const { buildPullRequestBody } = await import("./pr.ts");
      const prBody = buildPullRequestBody(replayed, { headSha: headSha3, baseBranch: "main" });
      const followUpSection = prBody.split("## Follow-ups (not blocking)\n\n")[1]?.split("\n\n")[0];
      expect(followUpSection?.trimEnd().split("\n")).toEqual([
        "- `src/csv.ts:1` (blocker, round 3): Extremely long multiline field could exhaust memory",
        "- `src/csv.ts:2` (should, round 3): Consider streaming large files",
      ]);
    });
  });
});

describe("runReviewLoop: crash-resume and post-fix context persistence", () => {

  test("S2: persists fix reviewContext and reuses recorded brief on resume after round 2 starts without digest mismatch", async () => {
    await withStageHarness("review-s2-fix-context-resume", async (h) => {
      const headSha2 = h.commitFix("s2 fix");
      const reviewer = setupTwoRoundReviewer(h, headSha2, {
        onRound2: (prompt) => expect(prompt).toContain("round-2 fresh proof summary"),
      });

      h.fake.injectFault("t3_thread_launch", { kind: "delay", ms: 1 });
      h.fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "interrupted after round 2 started" });

      const baseParams = h.reviewParams({
        proofSummary: "round-1 initial proof summary",
        requestBuilderReply: () => ({ responses: [{ finding_id: "B1", action: "fix", reason: "" }] }),
        onFix: () => ({ proofPassed: true, headSha: headSha2, proofSummary: "round-2 fresh proof summary" }),
      });

      await expect(h.runReview(baseParams)).rejects.toThrow(/interrupted after round 2 started/u);

      const midState = h.replay();
      expect(midState.reviewLoop?.rounds[0]?.fix?.reviewContext?.proofSummary).toBe("round-2 fresh proof summary");
      expect(midState.reviewLoop?.rounds[1]?.status).toBe("started");
      const recordedBriefSha = midState.reviewLoop?.rounds[1]?.briefSha256;
      expect(recordedBriefSha).toBeTruthy();

      const resumed = await h.runReview(baseParams);
      expect(resumed.status).toBe("approved");
      if (resumed.status !== "approved") throw new Error("expected approved");
      expect(resumed.roundsUsed).toBe(2);
      expect(resumed.headSha).toBe(headSha2);
      expect(resumed.briefSha256).toBe(recordedBriefSha!);
      expect(reviewer.calls()).toBe(2);
    });
  });

  test("S5: empty post-fix context persists {} so round 2 uses new HEAD diff command instead of stale round-1 diffCommand", async () => {
    await withStageHarness("review-s5-empty-fix-ctx", async (h) => {
      const headSha2 = h.commitFix("s5 fix");
      const round1DiffCmd = `git diff ${h.baseSha}..${h.headSha1}`;
      const expectedRound2DiffCmd = `git diff ${h.baseSha}..${headSha2}`;
      const reviewer = setupTwoRoundReviewer(h, headSha2, {
        onRound1: (prompt) => expect(prompt).toContain(`Diff command: \`${round1DiffCmd}\``),
        onRound2: (prompt) => {
          expect(prompt).toContain(`Diff command: \`${expectedRound2DiffCmd}\``);
          expect(prompt).not.toContain(`Diff command: \`${round1DiffCmd}\``);
        },
      });

      h.fake.injectFault("t3_thread_launch", { kind: "delay", ms: 1 });
      h.fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "stop after fix_completed" });

      const params = h.reviewParams({
        diffCommand: round1DiffCmd,
        requestBuilderReply: () => ({ responses: [{ finding_id: "B1", action: "fix", reason: "" }] }),
        onFix: () => ({ proofPassed: true, headSha: headSha2 }),
      });

      await expect(h.runReview(params)).rejects.toThrow(/stop after fix_completed/u);

      const midState = h.replay();
      expect(midState.reviewLoop?.rounds[0]?.fix?.reviewContext).toEqual({});
      const lines = readFileSync(h.env.runPaths.journalPath, "utf8").trim().split("\n");
      const entries = lines.map((l) => JSON.parse(l) as { seq: number; type: string; payload: Record<string, unknown> });
      const fixIndices = entries.flatMap((e, i) => (e.type === "fix_completed" ? [i] : []));
      expect(fixIndices).toHaveLength(1);
      const fixIdx = fixIndices[0]!;
      expect(entries[fixIdx]!.payload).toEqual({
        round: 1,
        previousHeadSha: h.headSha1,
        newHeadSha: headSha2,
        proofPassed: true,
        reviewContext: {},
      });
      const round2StartIndices = entries.flatMap((e, i) =>
        e.type === "review_round_started" && e.payload.round === 2 ? [i] : [],
      );
      expect(round2StartIndices).toHaveLength(1);
      expect(fixIdx + 1).toBe(round2StartIndices[0]!);
      writeFileSync(h.env.runPaths.journalPath, `${lines.slice(0, fixIdx + 1).join("\n")}\n`);

      const resumed = await h.runReview(params);
      expect(resumed.status).toBe("approved");
      expect(reviewer.calls()).toBe(2);
    });
  });
});
