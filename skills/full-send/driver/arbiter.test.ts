import { describe, expect, test } from "bun:test";
import {
  
  computeFindingKey,
  
  findUpheldRulingOnHead,
  isVerifiedSettledDismissal,
  matchesSettledDismissal,
  resolveDisputesWithArbiter,
  
  
} from "./arbiter.ts";
import { DEFAULT_FAKE_CAPABILITIES } from "./fake_t3.ts";
import {  replayJournal, sha256Bytes } from "./journal.ts";
import {
  
  
  
  type ReviewerFinding,
  
} from "./schemas.ts";
import { type McpToolCaller } from "./t3.ts";
import {
  
  
  
  CLAIMS_PREAMBLE,
  disputeReply,
  EXPECTED_CLAIMS_HEADING,
  
  
  expectedDriverRequiredSection,
  
  
  
  makeArbiterOutput,
  
  makeFinding,
  makeReviewerOutput,
  
  parseDriverRequiredSection,
  
  
  
  
  withArbiterHarness,
} from "./test_helpers/arbiter_scenario.ts";

describe("third-family arbiter rulings and settled dismissal carry-forward", () => {
});

describe("builder authority boundaries and brief isolation", () => {
});

describe("ambiguity policy and arbiter output schema", () => {
});

describe("third-family enforcement and upheld blocker lock", () => {
});

describe("crash-resume durability, replay integrity, and capacity retries", () => {

  test("records completed :cap-retry-2 clientRequestId so replay and settled dismissal verification succeed (Fix D S3)", async () => {
    let nowMs = 20_000;
    const dismissOutput = makeArbiterOutput({
      precedent_establishes_reading: false,
      precedent_cited: null,
      decision: "Dismiss style blocker as outside the request.",
      reason: "Blocker does not violate the request.",
    });

    await withArbiterHarness({ runId: "fix-d-s3-arbiter-retry", defaultOutput: dismissOutput }, async (h) => {
      const head1 = h.env.repo.headSha1;
      h.fake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        remaining: 20,
        match: (_args, thread) => Boolean(thread?.title.includes("fullsend-arbiter-") && !thread.title.endsWith("-a2")),
      });
      const clockClient: McpToolCaller = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_wait") nowMs += Number(args.timeoutMs ?? 25);
          return h.client.callTool<T>(name, args);
        },
      };
      const finding = makeFinding({ id: "B-S3", line: 10, summary: "Disputed style blocker" });
      const commonParams = {
        runId: h.env.runPaths.runId,
        runDir: h.env.runPaths.runDir,
        repoRoot: h.env.repoDir,
        round: 1,
        baseSha: h.env.repo.baseSha,
        headSha: head1,
        expectedRequestSha256: h.env.requestSha256,
        disputedBlockers: [{ finding, response: { finding_id: "B-S3", action: "dispute" as const, reason: "Not required." } }],
        lock: h.lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
      };

      const first = await resolveDisputesWithArbiter({
        ...commonParams,
        client: clockClient,
        waitPollTimeoutMs: 25,
        noProgressTimeoutMs: 60,
        wallTimeoutMs: 500,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      });
      const idSlug = `B-S3-${sha256Bytes(Buffer.from("B-S3", "utf8")).slice(0, 8)}`;
      const expectedRetryCid = `fullsend:${h.env.runPaths.runId}:arbiter:round-1:${idSlug}:${head1}:cap-retry-2`;
      expect(first.action).toBe("dismissed_all");
      expect(first.rulings).toHaveLength(1);
      expect(first.rulings[0]!.clientRequestId).toBe(expectedRetryCid);

      const persistedBeforeReplay = replayJournal(h.env.runPaths.journalPath).state.arbiterRulings;
      expect(persistedBeforeReplay).toHaveLength(1);
      expect(persistedBeforeReplay[0]!.clientRequestId).toBe(expectedRetryCid);

      const callsBeforeReplay = h.fake.calls.length;
      const replayed = await resolveDisputesWithArbiter({ ...commonParams, client: h.client });
      expect(replayed.action).toBe("dismissed_all");
      expect(replayed.rulings[0]!.clientRequestId).toBe(expectedRetryCid);
      expect(h.fake.calls.length).toBe(callsBeforeReplay);

      const state = replayJournal(h.env.runPaths.journalPath).state;
      expect(isVerifiedSettledDismissal(first.rulings[0]!, h.lock, state.checkers)).toBe(true);
    });
  });
});

describe("disputed severity coverage (R-P19) and driver-required files (R-P18)", () => {
  test("routes disputed should finding under CHANGES to arbiter, includes driver-required files, and scopes rulings by severity", async () => {
    const shouldFinding: ReviewerFinding = makeFinding({
      id: "S1",
      severity: "should",
      category: "out-of-scope-artifact",
      summary: "Unrequested grading harness in this change; remove it",
    });
    const builderReason = "The driver requires the tracked grading shim.";

    await withArbiterHarness(
      {
        runId: "r-p19-should-dispute",
        onArbiter: () =>
          makeArbiterOutput({
            category: "out-of-scope-artifact",
            precedent_establishes_reading: false,
            precedent_cited: null,
            decision: "Keep grade_runner.py; the driver requires it.",
            reason: "The grading shim is a pipeline requirement, not unrequested scope.",
          }),
        onReviewer: ({ call, env }) =>
          makeReviewerOutput(env.repo.baseSha, env.repo.headSha1, [{ ...shouldFinding, id: call === 1 ? "S1" : "R2-S7" }]),
      },
      async (h) => {
        const result = await h.runLoop({
          getDriverRequiredFiles: () => ["src/memmgr.ts"],
          requestBuilderReply: () => disputeReply("S1", builderReason),
          onFix: () => {
            throw new Error("onFix must not run when the only finding was dismissed by the arbiter");
          },
        });

        expect(result.status).toBe("approved");
        if (result.status !== "approved") throw new Error(`expected approved, got ${JSON.stringify(result)}`);
        expect(h.counts.reviewer).toBe(2);
        expect(result.settledFindings?.map((f) => f.id)).toEqual(["R2-S7"]);

        expect(h.arbiterBriefs).toHaveLength(1);
        const arbiterBrief = h.arbiterBriefs[0]!;
        const key = computeFindingKey(shouldFinding);
        expect(arbiterBrief).toContain(
          [
            "Disputed reviewer finding from review round 1:",
            "- Finding ID: `S1`",
            `- Canonical finding key: \`${key}\``,
            "- Severity: `should`",
            "- Category: `out-of-scope-artifact`",
            "- Location: `src/memmgr.ts:1`",
            `- Reviewer summary: ${shouldFinding.summary}`,
          ].join("\n"),
        );
        const arbiterClaimsSections = arbiterBrief.split(`\n\n${EXPECTED_CLAIMS_HEADING}\n\n`);
        expect(arbiterClaimsSections).toHaveLength(2);
        expect(arbiterClaimsSections[1]).toBe(
          [CLAIMS_PREAMBLE, "", `Builder dispute for finding [S1] (${key}): ${builderReason}`, ""].join("\n"),
        );

        const parsedReq = parseDriverRequiredSection(arbiterBrief);
        expect(parsedReq.splitParts).toBe(2);
        expect(parsedReq.hasOpening).toBe(true);
        expect(parsedReq.boundaryCount).toBeGreaterThan(0);
        expect(parsedReq.section).toBe(expectedDriverRequiredSection(["src/memmgr.ts"]));

        const state = replayJournal(h.env.runPaths.journalPath).state;
        const dismissal = state.settledDismissals[0]!;
        expect(dismissal.finding.severity).toBe("should");
        const anchor = { repoRoot: h.env.repoDir, headSha: h.env.repo.headSha1 };
        expect(matchesSettledDismissal({ ...shouldFinding, id: "X1" }, dismissal, h.lock, state.checkers, anchor)).toBe(true);
        expect(
          matchesSettledDismissal({ ...shouldFinding, id: "X2", severity: "blocker" }, dismissal, h.lock, state.checkers, anchor),
        ).toBe(false);
        const upheld = { ...dismissal, outcome: "upheld" as const };
        expect(findUpheldRulingOnHead(shouldFinding, h.env.repo.headSha1, [upheld])).toEqual(upheld);
        expect(findUpheldRulingOnHead({ ...shouldFinding, severity: "blocker" }, h.env.repo.headSha1, [upheld])).toBeUndefined();
      },
    );
  });

  test("resolves driver-required files per reviewed head so updated runner paths reach the next round's brief", async () => {
    let head2 = "";

    await withArbiterHarness(
      {
        runId: "r-p18-per-head",
        enableArbiter: false,
        onReviewer: ({ call, env }) =>
          call === 1
            ? makeReviewerOutput(env.repo.baseSha, env.repo.headSha1, [makeFinding({ id: "B1" })])
            : makeReviewerOutput(env.repo.baseSha, head2),
      },
      async (h) => {
        head2 = h.env.repo.commitChange("src/memmgr.ts", "export const resize = () => 2; // fixed\n", "fix B1");
        const runnerByHead: Record<string, string> = { [h.env.repo.headSha1]: "grade_runner.py", [head2]: "scripts/grade_runner.py" };

        const result = await h.runLoop({
          getDriverRequiredFiles: ({ headSha }) => [runnerByHead[headSha]!],
          requestBuilderReply: () => ({ responses: [{ finding_id: "B1", action: "fix", reason: "" }] }),
          onFix: () => ({ proofPassed: true, headSha: head2 }),
        });

        expect(result.status).toBe("approved");
        expect(h.reviewerBriefs).toHaveLength(2);
        for (const [idx, expectedPath] of (["grade_runner.py", "scripts/grade_runner.py"] as const).entries()) {
          const parsedReq = parseDriverRequiredSection(h.reviewerBriefs[idx]!);
          expect(parsedReq.splitParts).toBe(2);
          expect(parsedReq.hasOpening).toBe(true);
          expect(parsedReq.boundaryCount).toBeGreaterThan(0);
          expect(parsedReq.section).toBe(expectedDriverRequiredSection([expectedPath]));
        }
      },
    );
  });
});
