import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { readLockFileRaw, validateLockFile } from "./lock.ts";
import { BuilderReplyValidationError, type ReviewerFinding, validateBuilderReply } from "./schemas.ts";
import { BuilderReplyTerminalError, type FixContext } from "./stages.ts";
import { ThreadStalledError } from "./t3.ts";
import {
  SAMPLE_REQUEST,
  catchError,
  fixAllReply,
  lockWithRole,
  makeBlocker,
  makeChanges,
  makeNit,
  makeShould,
  setupTwoRoundReviewer,
  withStageHarness,
} from "./test_helpers/stages_scenario.ts";

describe("validateBuilderReply schema and coverage rules", () => {
  test("rejects free-text 'approved', extra properties, invalid actions, blocker declines, blank reasons, and coverage gaps", () => {
    const findings: ReadonlyArray<ReviewerFinding> = [makeBlocker("B1"), makeShould("S1"), makeNit("N1")];
    const resp = (finding_id: string, action = "fix", reason = "") => ({ finding_id, action, reason });

    expect(() => validateBuilderReply("approved", findings)).toThrow(BuilderReplyValidationError);
    expect(() => validateBuilderReply(null, findings)).toThrow(BuilderReplyValidationError);
    expect(() => validateBuilderReply([], findings)).toThrow(BuilderReplyValidationError);

    const validBaseline = { responses: [resp("B1"), resp("S1"), resp("N1")] };
    expect(validateBuilderReply(validBaseline, findings).responses).toHaveLength(3);
    expect(() => validateBuilderReply({ ...validBaseline, extra: true }, findings)).toThrow(
      /^Invalid builder reply: reply has unexpected property 'extra'$/u,
    );

    const invalidCases: Array<[unknown, RegExp | typeof BuilderReplyValidationError]> = [
      [{ responses: [resp("B1", "approved", "ok"), resp("S1"), resp("N1")] }, BuilderReplyValidationError],
      [{ responses: [resp("B1", "decline", "out of scope"), resp("S1"), resp("N1")] }, /cannot be declined/u],
      [{ responses: [resp("B1", "dispute", "   "), resp("S1"), resp("N1")] }, BuilderReplyValidationError],
      [{ responses: [resp("B1"), resp("S1", "decline", "\t\n "), resp("N1")] }, BuilderReplyValidationError],
      [{ responses: [resp("B1"), resp("S1")] }, /missing response for finding_id 'N1'/u],
      [{ responses: [resp("B1"), resp("B1"), resp("S1"), resp("N1")] }, /duplicate response for finding_id 'B1'/u],
      [{ responses: [resp("B1"), resp("S1"), resp("N1"), resp("GHOST")] }, /is not in review findings/u],
    ];
    for (const [candidate, matcher] of invalidCases) {
      if (matcher instanceof RegExp) expect(() => validateBuilderReply(candidate, findings)).toThrow(matcher);
      else expect(() => validateBuilderReply(candidate, findings)).toThrow(matcher);
    }

    const accepted = validateBuilderReply(
      {
        responses: [
          resp("B1", "dispute", "RFC 4180 parser already handles CRLF inside quotes."),
          resp("S1", "decline", "Input files are bounded under 1 MB."),
          resp("N1", "fix", ""),
        ],
      },
      findings,
    );
    expect(accepted.responses).toHaveLength(3);
    expect(accepted.responses[0]!.action).toBe("dispute");
    expect(accepted.responses[1]!.action).toBe("decline");
    expect(accepted.responses[2]!.action).toBe("fix");
  });
});

describe("runReviewLoop: builder reply enforcement and T3 transport", () => {
  test("rejects planted free-text 'approved' and blocker decline over T3 builder thread", async () => {
    await withStageHarness("review-planted-freetext", async (h) => {
      h.fake.setOutputHandler((args) =>
        typeof args.threadId === "string" ? "approved" : makeChanges(h.baseSha, h.headSha1, [makeBlocker("B1")]),
      );
      const { threadId: builderThreadId } = await h.launchBuilder("proj-builder", "builder-session");
      let fixCalls = 0;
      const onFix = () => {
        fixCalls += 1;
        return { proofPassed: true, headSha: h.headSha1 };
      };

      await expect(h.runReview({ builderThreadId, onFix })).rejects.toThrow(BuilderReplyValidationError);
      expect(fixCalls).toBe(0);

      const sendCall = h.fake.calls.find((c) => c.toolName === "t3_thread_send");
      expect(sendCall?.args.outputSchema).toEqual({
        type: "object",
        additionalProperties: false,
        required: ["responses"],
        properties: {
          responses: {
            type: "array",
            minItems: 1,
            maxItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["finding_id", "action", "reason"],
              properties: {
                finding_id: { type: "string", enum: ["B1"] },
                action: { type: "string", enum: ["fix", "dispute"] },
                reason: { type: "string" },
              },
            },
          },
        },
      });
      const builderWait = h.fake.calls.find(
        (c) => c.toolName === "t3_thread_wait" && c.args.threadId === builderThreadId,
      );
      expect(builderWait?.args.untilOutput).toBe(true);

      const replayed = h.replay();
      expect(replayed.reviewLoop?.approved).toBeUndefined();
      expect(replayed.reviewLoop?.rounds).toHaveLength(1);
      expect(replayed.reviewLoop?.rounds[0]!.builderReply).toBeUndefined();

      h.fake.setOutputHandler((args) => {
        if (typeof args.threadId === "string") {
          return { responses: [{ finding_id: "B1", action: "decline", reason: "wontfix" }] };
        }
        throw new Error("reviewer round 1 must not be re-launched after already completing");
      });

      await expect(h.runReview({ builderThreadId, onFix })).rejects.toThrow(/cannot be declined/u);
      expect(fixCalls).toBe(0);
      const sendCalls = h.fake.calls.filter((c) => c.toolName === "t3_thread_send");
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[0]!.args.clientRequestId).toBe(h.cid(`builder-reply:round-1:${h.headSha1}:attempt-1`));
      expect(sendCalls[1]!.args.clientRequestId).toBe(h.cid(`builder-reply:round-1:${h.headSha1}:attempt-2`));
    });
  });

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

  test("planted fourth round: 3 rounds of blockers stop cleanly, launch strictly 3 reviewers, and refuse 4th round on replay or crash", async () => {
    await withStageHarness("review-planted-fourth-round", async (h) => {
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
        if (!expectedHead) throw new Error(`Planted 4th round was launched! (launch #${reviewerLaunches})`);
        return makeChanges(h.baseSha, expectedHead, [
          makeBlocker(`B${reviewerLaunches}`, `Still broken on round ${reviewerLaunches}`),
        ]);
      });

      const builderRounds: number[] = [];
      const fixRounds: number[] = [];
      const result = await h.runReview({
        requestBuilderReply: (ctx) => {
          builderRounds.push(ctx.round);
          return fixAllReply(ctx, "Will fix");
        },
        onFix: (ctx: FixContext) => {
          fixRounds.push(ctx.round);
          return {
            proofPassed: true,
            headSha: ctx.round === 1 ? headSha2 : headSha3,
            proofSummary: `Proof green after round ${ctx.round}`,
          };
        },
      });

      expect(result.status).toBe("stopped");
      if (result.status !== "stopped") throw new Error("expected stopped");
      expect(result.reason).toBe("review_round_limit_reached");
      expect(result.roundsUsed).toBe(3);
      expect(result.headSha).toBe(headSha3);
      expect(result.openFindings).toHaveLength(1);
      expect(result.openFindings[0]!.id).toBe("B3");
      expect(result.replayed).toBe(false);

      expect(reviewerLaunches).toBe(3);
      expect(h.fake.launchedThreads).toHaveLength(3);
      expect(builderRounds).toEqual([1, 2]);
      expect(fixRounds).toEqual([1, 2]);

      const replayed = h.replay();
      expect(replayed.stopped?.reason).toBe("review_round_limit_reached");
      expect(replayed.reviewLoop?.rounds).toHaveLength(3);
      expect(replayed.reviewLoop?.stopped?.roundsUsed).toBe(3);

      const second = await h.runReview();
      expect(second.status).toBe("stopped");
      if (second.status !== "stopped") throw new Error("expected stopped");
      expect(second.reason).toBe("review_round_limit_reached");
      expect(second.roundsUsed).toBe(3);
      expect(second.replayed).toBe(true);
      expect(reviewerLaunches).toBe(3);
      expect(h.fake.launchedThreads).toHaveLength(3);

      // Simulate crash right after round 3's review_round_completed BEFORE stage_stopped was written.
      const lines = readFileSync(h.env.runPaths.journalPath, "utf8").trim().split("\n");
      const withoutStop = lines.filter((l) => (JSON.parse(l) as { type: string }).type !== "stage_stopped");
      writeFileSync(h.env.runPaths.journalPath, `${withoutStop.join("\n")}\n`);

      const afterCrash = await h.runReview();
      expect(afterCrash.status).toBe("stopped");
      if (afterCrash.status !== "stopped") throw new Error("expected stopped");
      expect(afterCrash.reason).toBe("review_round_limit_reached");
      expect(afterCrash.roundsUsed).toBe(3);
      expect(reviewerLaunches).toBe(3);

      const bumpedLock = lockWithRole(h.lock, "reviewer", { ...h.lock.roles.reviewer, maxRounds: 4 });
      await expect(h.runReview({ lock: bumpedLock })).rejects.toThrow(/maxRounds/u);
    });
  });

  test("fix returns to proof: round 2 gets fresh headSha and brief without prior persuasion; failing proof stops before round 2", async () => {
    await withStageHarness("review-fix-proof-pass", async (h) => {
      const headSha2 = h.commitFix("fix csv");
      setupTwoRoundReviewer(h, headSha2, { round1Findings: [makeBlocker("B1"), makeShould("S1")] });

      const result = await h.runReview({
        proofSummary: "initial proof green",
        requestBuilderReply: () => ({
          responses: [
            { finding_id: "B1", action: "fix", reason: "UNIQUE_PERSUASION_TOKEN_DO_NOT_LEAK" },
            { finding_id: "S1", action: "decline", reason: "Streaming not needed for small files" },
          ],
        }),
        onFix: () => ({ proofPassed: true, headSha: headSha2, proofSummary: "round-2 proof green at fixed commit" }),
      });

      expect(result.status).toBe("approved");
      if (result.status !== "approved") throw new Error("expected approved");
      expect(result.roundsUsed).toBe(2);
      expect(result.headSha).toBe(headSha2);
      expect(result.replayed).toBe(false);

      expect(h.fake.launchedThreads).toHaveLength(2);
      const round2Prompt = h.fake.launchedThreads[1]!.messages[0]!;
      expect(round2Prompt.startsWith(SAMPLE_REQUEST)).toBe(true);
      expect(round2Prompt).toContain(headSha2);
      expect(round2Prompt).toContain("round-2 proof green at fixed commit");
      expect(round2Prompt).not.toContain("UNIQUE_PERSUASION_TOKEN_DO_NOT_LEAK");

      const replayed = h.replay();
      expect(replayed.reviewLoop?.rounds[0]?.fix).toEqual({
        previousHeadSha: h.headSha1,
        newHeadSha: headSha2,
        proofPassed: true,
        reviewContext: { proofSummary: "round-2 proof green at fixed commit" },
      });
      expect(replayed.reviewLoop?.approved?.round).toBe(2);

      const again = await h.runReview();
      expect(again.status).toBe("approved");
      if (again.status !== "approved") throw new Error("expected approved");
      expect(again.replayed).toBe(true);
      expect(h.fake.launchedThreads).toHaveLength(2);
    });

    await withStageHarness("review-fix-proof-fail", async (h) => {
      const headSha2 = h.commitFix("broken fix", "export const parse = () => { throw new Error(); };\n");
      h.fake.setOutputHandler(() => makeChanges(h.baseSha, h.headSha1, [makeBlocker("B1")]));

      const result = await h.runReview({
        requestBuilderReply: () => ({ responses: [{ finding_id: "B1", action: "fix", reason: "" }] }),
        onFix: () => ({ proofPassed: false, headSha: headSha2, failureReason: "bun test failed: 2 assertions" }),
      });

      expect(result.status).toBe("stopped");
      if (result.status !== "stopped") throw new Error("expected stopped");
      expect(result.reason).toBe("fix_proof_failed");
      expect(result.roundsUsed).toBe(1);
      expect(result.headSha).toBe(headSha2);
      expect(h.fake.launchedThreads).toHaveLength(1);
    });
  });

  test("dispute seam for PR 4b: blocker dispute returns dispute_required, then resumes cleanly into onDispute", async () => {
    await withStageHarness("review-dispute-seam", async (h) => {
      const headSha2 = h.commitFix("fix upheld");
      const reviewer = setupTwoRoundReviewer(h, headSha2);
      let replyCalls = 0;
      let disputeCalls = 0;

      const first = await h.runReview({
        requestBuilderReply: () => {
          replyCalls += 1;
          return { responses: [{ finding_id: "B1", action: "dispute", reason: "Spec R2 allows this behavior." }] };
        },
      });

      expect(first.status).toBe("dispute_required");
      if (first.status !== "dispute_required") throw new Error("expected dispute_required");
      expect(first.round).toBe(1);
      expect(first.disputedBlockers).toHaveLength(1);
      expect(first.disputedBlockers[0]!.finding.id).toBe("B1");
      expect(reviewer.calls()).toBe(1);
      expect(replyCalls).toBe(1);

      const second = await h.runReview({
        requestBuilderReply: () => {
          replyCalls += 1;
          throw new Error("builder reply for round 1 must not be re-requested on resume");
        },
        onDispute: (ctx) => {
          disputeCalls += 1;
          expect(ctx.disputedBlockers).toHaveLength(1);
          return { action: "fix", fixFindingIds: ["B1"] };
        },
        onFix: (ctx) => {
          expect(ctx.disputeResolution).toEqual({ action: "fix", fixFindingIds: ["B1"] });
          return { proofPassed: true, headSha: headSha2 };
        },
      });

      expect(second.status).toBe("approved");
      if (second.status !== "approved") throw new Error("expected approved");
      expect(second.roundsUsed).toBe(2);
      expect(second.headSha).toBe(headSha2);
      expect(reviewer.calls()).toBe(2);
      expect(replyCalls).toBe(1);
      expect(disputeCalls).toBe(1);

      const parsed = h.journal();
      expect(parsed.truncatedTail).toBe(false);
      expect(parsed.entries.map((e) => e.seq)).toEqual(parsed.entries.map((_, i) => i + 1));
    });
  });

  test("S1/S4: rejects unchanged/invalid fix SHA, unsupported dispute action, and invalid maxRounds; lock defaults reviewer.maxRounds to 3", async () => {
    const rawLock = structuredClone(readLockFileRaw().parsed) as { roles: Record<string, Record<string, unknown>> };
    delete rawLock.roles.reviewer!.maxRounds;
    const defaulted = validateLockFile(rawLock);
    expect(defaulted.ok).toBe(true);
    if (!defaulted.ok) throw new Error("expected default reviewer.maxRounds to succeed");
    expect(defaulted.lock.roles.reviewer.maxRounds).toBe(3);

    for (const badMax of [0, -1, 1.5, "3", null]) {
      const badLock = structuredClone(readLockFileRaw().parsed) as { roles: Record<string, Record<string, unknown>> };
      badLock.roles.reviewer!.maxRounds = badMax;
      expect(validateLockFile(badLock).ok).toBe(false);
    }

    await withStageHarness("review-edge-guards", async (h) => {
      h.fake.setOutputHandler(() =>
        makeChanges(h.baseSha, h.headSha1, [makeBlocker("B1"), makeBlocker("B2", "Second blocker")]),
      );

      const zeroMaxLock = lockWithRole(h.lock, "reviewer", { ...h.lock.roles.reviewer, maxRounds: 0 });
      await expect(h.runReview({ lock: zeroMaxLock })).rejects.toThrow(/Invalid reviewer maxRounds/u);
      expect(h.fake.launchedThreads).toHaveLength(0);

      await expect(
        h.runReview({
          requestBuilderReply: () => ({
            responses: [
              { finding_id: "B1", action: "dispute", reason: "Spec says X" },
              { finding_id: "B2", action: "fix", reason: "" },
            ],
          }),
          onDispute: () => ({ action: "re_review" }) as never,
        }),
      ).rejects.toThrow(/Unsupported dispute resolution action/u);
      expect(h.fake.launchedThreads).toHaveLength(1);

      await expect(
        h.runReview({
          onDispute: () => ({ action: "fix", fixFindingIds: ["B1"] }),
          onFix: () => ({ proofPassed: true, headSha: h.headSha1 }),
        }),
      ).rejects.toThrow(/without advancing headSha/u);
      expect(h.fake.launchedThreads).toHaveLength(1);

      const stopped = await h.runReview({
        onDispute: () => ({ action: "stop", reason: "ambiguous_irreversible", details: { findingId: "B1" } }),
      });
      expect(stopped.status).toBe("stopped");
      if (stopped.status !== "stopped") throw new Error("expected stopped");
      expect(stopped.reason).toBe("ambiguous_irreversible");
      expect(h.replay().stopped?.reason).toBe("ambiguous_irreversible");
    });
  });
});

describe("runReviewLoop: crash-resume and post-fix context persistence", () => {
  test("resumes mid-loop at round 2 with fixed headSha and enforces cumulative maxRounds", async () => {
    await withStageHarness("review-mid-crash-resume", async (h) => {
      const headSha2 = h.commitFix("r1 fix");
      const headSha3 = h.commitFix("r2 fix");
      let reviewerCalls = 0;
      h.fake.setOutputHandler((args) => {
        reviewerCalls += 1;
        const prompt = String(args.message ?? "");
        const head = prompt.includes(headSha3) ? headSha3 : prompt.includes(headSha2) ? headSha2 : h.headSha1;
        return makeChanges(h.baseSha, head, [makeBlocker(`B-${reviewerCalls}`)]);
      });

      h.fake.injectFault("t3_thread_launch", { kind: "delay", ms: 1 });
      h.fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "crash starting round 2" });

      await expect(
        h.runReview({
          requestBuilderReply: (ctx) => fixAllReply(ctx),
          onFix: () => ({ proofPassed: true, headSha: headSha2 }),
        }),
      ).rejects.toThrow(/crash starting round 2/u);
      expect(reviewerCalls).toBe(1);

      const resumed = await h.runReview({
        requestBuilderReply: (ctx) => fixAllReply(ctx),
        onFix: (ctx) => {
          expect(ctx.round).toBe(2);
          return { proofPassed: true, headSha: headSha3 };
        },
      });

      expect(resumed.status).toBe("stopped");
      if (resumed.status !== "stopped") throw new Error("expected stopped");
      expect(resumed.reason).toBe("review_round_limit_reached");
      expect(resumed.roundsUsed).toBe(3);
      expect(resumed.headSha).toBe(headSha3);
      expect(reviewerCalls).toBe(3);
      expect(h.fake.launchedThreads).toHaveLength(3);
    });
  });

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
