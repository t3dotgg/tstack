import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  
  computeFindingKey,
  
  findUpheldRulingOnHead,
  isVerifiedSettledDismissal,
  matchesSettledDismissal,
  resolveDisputesWithArbiter,
  
  
} from "./arbiter.ts";
import { DEFAULT_FAKE_CAPABILITIES } from "./fake_t3.ts";
import { parseJournalFile, replayJournal, sha256Bytes } from "./journal.ts";
import { loadLockFile, } from "./lock.ts";
import {
  type ArbiterOutput,
  
  
  type ReviewerFinding,
  
} from "./schemas.ts";
import { type McpToolCaller } from "./t3.ts";
import {
  appendArbiterRulingEntry,
  appendDecisionEntry,
  
  CLAIMS_PREAMBLE,
  disputeReply,
  EXPECTED_CLAIMS_HEADING,
  EXPECTED_DECISIONS_HEADING,
  EXPECTED_SETTLED_HEADING,
  expectedDriverRequiredSection,
  
  LEGACY_MEMMGR_PRECEDENT,
  LEGACY_MEMMGR_PRECEDENT_TEXT,
  makeArbiterOutput,
  
  makeFinding,
  makeReviewerOutput,
  makeTempEnv,
  parseDriverRequiredSection,
  
  
  
  V2_W4_REQUEST,
  withArbiterHarness,
} from "./test_helpers/arbiter_scenario.ts";

describe("third-family arbiter rulings and settled dismissal carry-forward", () => {
  test("dismisses disputed blocker via third-family arbiter, carries settled dismissal into round 2 under new ID/casing, and replays cleanly", async () => {
    let builderReplyCalls = 0;

    await withArbiterHarness(
      {
        runId: "v2-w4-dismiss",
        onArbiter: () => makeArbiterOutput(),
        onReviewer: ({ call, env }) =>
          call === 1
            ? makeReviewerOutput(env.repo.baseSha, env.repo.headSha1, [makeFinding({ id: "B1", line: 1 })])
            : makeReviewerOutput(env.repo.baseSha, env.repo.headSha1, [
                makeFinding({ id: "R2-B9", line: 1, summary: "resize may purge its own source block." }),
              ]),
      },
      async (h) => {
        const result = await h.runLoop({
          requestBuilderReply: (ctx) => {
            builderReplyCalls += 1;
            expect(ctx.round).toBe(1);
            return disputeReply("B1", "the original's memmgr does the same");
          },
          onFix: () => {
            throw new Error("onFix must not be called when the sole blocker was dismissed by arbiter");
          },
        });

        expect(result.status).toBe("approved");
        if (result.status !== "approved") throw new Error("expected approved");
        expect(result.roundsUsed).toBe(2);
        expect(result.headSha).toBe(h.env.repo.headSha1);
        expect(result.replayed).toBe(false);
        expect(result.settledFindings).toHaveLength(1);
        expect(result.settledFindings![0]!.id).toBe("R2-B9");
        expect(h.counts.reviewer).toBe(2);
        expect(h.counts.arbiter).toBe(1);
        expect(builderReplyCalls).toBe(1);
        expect(h.launched.map((m) => m.model)).toEqual(["gpt-6.1-sol", "claude-fable-5-2", "gpt-6.1-sol"]);

        // Arbiter brief: verbatim request prefix + dispute reason strictly under Builder's claims heading.
        const expectedKey = computeFindingKey(makeFinding({ id: "B1" }));
        const arbiterSections = h.launched[1]!.message.split(`\n\n${EXPECTED_CLAIMS_HEADING}\n\n`);
        expect(arbiterSections).toHaveLength(2);
        const [arbiterVerifiedPart, arbiterClaimsPart] = arbiterSections as [string, string];
        expect(arbiterVerifiedPart.startsWith(`${V2_W4_REQUEST}\n\n---\n\n## Code-Assembled Context (arbiter)\n`)).toBe(true);
        expect(arbiterVerifiedPart).not.toContain("the original's memmgr does the same");
        expect(arbiterClaimsPart).toBe(
          [CLAIMS_PREAMBLE, "", `Builder dispute for finding [B1] (${expectedKey}): the original's memmgr does the same`, ""].join("\n"),
        );

        // Round 2 reviewer brief includes verified settled dismissal ONLY in code-owned context (no Builder's claims).
        const round2Brief = h.launched[2]!.message;
        expect(round2Brief.startsWith(`${V2_W4_REQUEST}\n\n---\n\n## Code-Assembled Context (reviewer)\n`)).toBe(true);
        expect(round2Brief).not.toContain(EXPECTED_CLAIMS_HEADING);
        expect(round2Brief).not.toContain("the original's memmgr does the same");
        const round2Lines = round2Brief.split("\n");
        const expectedDismissalBullet = `- [${expectedKey}] src/memmgr.ts:1 — "Resize may purge its own source block" (dismissed by claude-fable-5-2/anthropic: Allow memmgr resize to purge its own source block)`;
        expect(round2Lines.filter((l) => l === EXPECTED_SETTLED_HEADING)).toEqual([EXPECTED_SETTLED_HEADING]);
        expect(round2Lines.filter((l) => l === expectedDismissalBullet)).toEqual([expectedDismissalBullet]);

        const replayed = replayJournal(h.env.runPaths.journalPath).state;
        expect(replayed.arbiterRulings).toHaveLength(1);
        expect(replayed.arbiterRulings[0]!.ruling).toBe("dismiss");
        expect(replayed.arbiterRulings[0]!.outcome).toBe("dismissed");
        expect(replayed.settledDismissals).toHaveLength(1);
        expect(replayed.decisionsMade).toHaveLength(0);

        const again = await h.runLoop();
        expect(again.status).toBe("approved");
        if (again.status !== "approved") throw new Error("expected approved on replay");
        expect(again.replayed).toBe(true);
        expect(h.counts.reviewer).toBe(2);
        expect(h.counts.arbiter).toBe(1);
      },
    );
  });

  test("auto-decides ambiguous dispute for builder with precedent and carries dismissal forward across unrelated file edits", async () => {
    const expectedDecision = "Permit resize to purge its own source block following original memmgr";
    let headSha2 = "";

    await withArbiterHarness(
      {
        runId: "v2-w4-ambiguous-decided",
        onArbiter: () =>
          makeArbiterOutput({
            ruling: "ambiguous",
            decision: expectedDecision,
            reason: "Request leaves purge semantics open; original memmgr behavior sets clear precedent and is reversible.",
          }),
        onReviewer: ({ call, env }) =>
          call === 1
            ? makeReviewerOutput(env.repo.baseSha, env.repo.headSha1, [
                makeFinding({ id: "B1", line: 1 }),
                makeFinding({ id: "S1", severity: "should", file: "README.md", line: 1, summary: "Add resize usage notes" }),
              ])
            : makeReviewerOutput(env.repo.baseSha, headSha2, [makeFinding({ id: "B-AGAIN", line: 1 })]),
      },
      async (h) => {
        // Verify the cited legacy_memmgr fixture actually copies live contents and deletes the old block.
        const legacyMod = (await import(join(h.env.repoDir, "src", "legacy_memmgr.ts"))) as {
          LegacyMemMgr: new () => { alloc(a: ReadonlyArray<number>): number; read(h: number): ReadonlyArray<number> | undefined; resize(h: number, n: number): number };
        };
        const legacyMgr = new legacyMod.LegacyMemMgr();
        const h1 = legacyMgr.alloc([10, 20, 30]);
        const h2 = legacyMgr.resize(h1, 5);
        expect(h2).toBe(2);
        expect(legacyMgr.read(h2)).toEqual([10, 20, 30, 0, 0]);
        expect(legacyMgr.read(h1)).toBeUndefined();
        const h3 = legacyMgr.resize(h2, 2);
        expect(h3).toBe(3);
        expect(legacyMgr.read(h3)).toEqual([10, 20]);
        expect(legacyMgr.read(h2)).toBeUndefined();

        headSha2 = h.env.repo.commitChange("README.md", "# memmgr\n\nSee src/memmgr.ts for memmgr_resize.\n", "document resize entry point in README");

        const result = await h.runLoop({
          requestBuilderReply: () => disputeReply("B1", "the original's memmgr does the same", ["S1"]),
          onFix: () => ({ proofPassed: true, headSha: headSha2 }),
        });

        const expectedKey = computeFindingKey(makeFinding({ id: "B1", line: 1 }));
        expect(result.status).toBe("approved");
        if (result.status !== "approved") throw new Error("expected approved");
        expect(result.roundsUsed).toBe(2);
        expect(result.headSha).toBe(headSha2);
        expect(h.counts.arbiter).toBe(1);
        expect(h.counts.reviewer).toBe(2);
        expect(result.decisionsMade).toHaveLength(1);
        expect(result.decisionsMade![0]!.decision).toBe(expectedDecision);
        expect(result.decisionsMade![0]!.precedentCited).toEqual(LEGACY_MEMMGR_PRECEDENT);
        expect(result.decisionsMade![0]!.agreeingFamilies).toEqual(["anthropic", "google"]);
        expect(result.decisionsMade![0]!.agreesWith).toBe("builder");

        const round2Brief = h.launched[2]!.message;
        expect(round2Brief.startsWith(`${V2_W4_REQUEST}\n\n---\n\n## Code-Assembled Context (reviewer)\n`)).toBe(true);
        expect(round2Brief).not.toContain(EXPECTED_CLAIMS_HEADING);
        const round2Lines = round2Brief.split("\n");
        const expectedSettledBullet = `- [${expectedKey}] src/memmgr.ts:1 — "Resize may purge its own source block" (decided for builder (precedent) by claude-fable-5-2/anthropic: ${expectedDecision})`;
        const expectedDecisionBullet = `- [${expectedKey}] ${expectedDecision} (precedent: ${LEGACY_MEMMGR_PRECEDENT_TEXT}; reversible: yes; agreed by anthropic + google)`;
        expect(round2Lines.filter((l) => l === EXPECTED_SETTLED_HEADING)).toEqual([EXPECTED_SETTLED_HEADING]);
        expect(round2Lines.filter((l) => l === expectedSettledBullet)).toEqual([expectedSettledBullet]);
        expect(round2Lines.filter((l) => l === EXPECTED_DECISIONS_HEADING)).toEqual([EXPECTED_DECISIONS_HEADING]);
        expect(round2Lines.filter((l) => l === expectedDecisionBullet)).toEqual([expectedDecisionBullet]);
        expect(round2Lines.slice(round2Lines.indexOf(EXPECTED_SETTLED_HEADING), round2Lines.indexOf("Instructions:"))).toEqual([
          EXPECTED_SETTLED_HEADING,
          "",
          "These findings were already dismissed or settled for the builder by the third-family arbiter. Do not re-block on them.",
          expectedSettledBullet,
          "",
          EXPECTED_DECISIONS_HEADING,
          "",
          expectedDecisionBullet,
          "",
        ]);

        const parsed = parseJournalFile(h.env.runPaths.journalPath);
        const rulingEntries = parsed.entries.filter((e) => e.type === "arbiter_ruling_recorded");
        const decisionEntries = parsed.entries.filter((e) => e.type === "decision_recorded");
        expect(rulingEntries).toHaveLength(1);
        expect(decisionEntries).toHaveLength(1);
        expect(decisionEntries[0]!.seq).toBe(rulingEntries[0]!.seq + 1);
        expect(rulingEntries[0]!.payload.findingKey).toBe(expectedKey);
        expect(rulingEntries[0]!.payload.outcome).toBe("decided_for_builder");
        expect(rulingEntries[0]!.payload.decision).toBe(expectedDecision);
        expect(rulingEntries[0]!.payload.precedentEstablishesReading).toBe(true);
        expect(rulingEntries[0]!.payload.precedentCited).toEqual(LEGACY_MEMMGR_PRECEDENT);
        expect(decisionEntries[0]!.payload.findingKey).toBe(expectedKey);
        expect(decisionEntries[0]!.payload.decision).toBe(expectedDecision);
        expect(decisionEntries[0]!.payload.precedentCited).toEqual(LEGACY_MEMMGR_PRECEDENT);
      },
    );
  });
});

describe("builder authority boundaries and brief isolation", () => {
});

describe("ambiguity policy and arbiter output schema", () => {

  test("stops for owner when ambiguous ruling lacks establishing precedent, is irreversible, or agrees with neither, and preserves stop on resume", async () => {
    const stopCases: ReadonlyArray<{ readonly name: string; readonly arbiterOutput: ArbiterOutput; readonly expectedStopReason: string }> = [
      {
        name: "null-precedent",
        arbiterOutput: makeArbiterOutput({
          ruling: "ambiguous",
          precedent_establishes_reading: false,
          precedent_cited: null,
          decision: "Unclear whether resize may purge source",
          reason: "Request is silent and no codebase or standard precedent exists.",
        }),
        expectedStopReason: "no_precedent_cited",
      },
      {
        name: "precedent-does-not-establish-reading",
        arbiterOutput: makeArbiterOutput({
          ruling: "ambiguous",
          precedent_establishes_reading: false,
          precedent_cited: { kind: "codebase", reference: "src/memmgr.ts:42", behavior: "did not specify what resize returns" },
          decision: "Unclear whether resize returns null",
          reason: "Referenced code does not establish the chosen reading.",
        }),
        expectedStopReason: "no_precedent_cited",
      },
      {
        name: "irreversible",
        arbiterOutput: makeArbiterOutput({
          ruling: "ambiguous",
          reversible: false,
          decision: "Schema migration drops legacy blocks",
          reason: "Choice is irreversible data deletion despite precedent.",
        }),
        expectedStopReason: "irreversible",
      },
      {
        name: "agrees-with-neither",
        arbiterOutput: makeArbiterOutput({
          ruling: "ambiguous",
          agrees_with: "neither",
          decision: "Neither builder nor reviewer matches the standard",
          reason: "No second model family agrees with the arbiter reading.",
        }),
        expectedStopReason: "no_two_family_agreement",
      },
    ];

    for (const tc of stopCases) {
      await withArbiterHarness(
        {
          runId: `ambiguous-stop-${tc.name}`,
          onArbiter: () => tc.arbiterOutput,
          onReviewer: ({ env }) => makeReviewerOutput(env.repo.baseSha, env.repo.headSha1, [makeFinding({ id: "B1" })]),
        },
        async (h) => {
          const result = await h.runLoop({
            requestBuilderReply: () => disputeReply("B1", "Spec is open here."),
            onFix: () => {
              throw new Error("onFix must NEVER be called when ambiguous ruling requires owner stop");
            },
          });

          expect(result.status).toBe("stopped");
          if (result.status !== "stopped") throw new Error(`expected stopped for ${tc.name}`);
          expect(result.reason).toBe("ambiguous_requires_owner");
          expect(result.replayed).toBe(false);
          expect((result.details as { stopReasons?: string[] }).stopReasons).toEqual([tc.expectedStopReason]);
          expect((result.details as { ownerQuestion?: unknown }).ownerQuestion).toBe(
            `Owner decision required for ambiguous blocker [B1] at src/memmgr.ts:1 ("Resize may purge its own source block"): ` +
              `cannot auto-decide (${tc.expectedStopReason}). Arbiter (claude-fable-5-2): ${String(tc.arbiterOutput.reason)}`,
          );

          const replayed = replayJournal(h.env.runPaths.journalPath).state;
          expect(replayed.stopped?.reason).toBe("ambiguous_requires_owner");
          expect(replayed.decisionsMade).toHaveLength(0);
          expect(replayed.settledDismissals).toHaveLength(0);
          expect(replayed.arbiterRulings[0]!.outcome).toBe("stopped_ambiguous");

          const launchedBefore = h.fake.launchedThreads.length;
          const resumed = await h.runLoop();
          expect(resumed.status).toBe("stopped");
          if (resumed.status !== "stopped") throw new Error("expected stopped on resume");
          expect(resumed.reason).toBe("ambiguous_requires_owner");
          expect(resumed.replayed).toBe(true);
          expect(h.fake.launchedThreads.length).toBe(launchedBefore);
        },
      );
    }
  });
});

describe("third-family enforcement and upheld blocker lock", () => {
});

describe("crash-resume durability, replay integrity, and capacity retries", () => {

  test("rejects journaled arbiter rulings and decisions with non-establishing or malformed precedent on replay (S3)", () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("s3-replay-non-citation");
    try {
      const blocker = makeFinding({ id: "B1" });
      const key = computeFindingKey(blocker);
      const invalidJournalPrecedents: ReadonlyArray<{ establishes: boolean; precedentCited: unknown }> = [
        { establishes: false, precedentCited: null },
        { establishes: false, precedentCited: { kind: "codebase", reference: "src/memmgr.ts:42", behavior: "did not specify what resize returns" } },
        { establishes: true, precedentCited: null },
        { establishes: true, precedentCited: "src/memmgr.ts:42 purges source block" },
        { establishes: true, precedentCited: { kind: "codebase", reference: "   ", behavior: "purges source block" } },
      ];
      for (const [idx, item] of invalidJournalPrecedents.entries()) {
        appendArbiterRulingEntry(env.runPaths.journalPath, env.runPaths.runId, env.repo.headSha1, lock, `${env.runPaths.runId}:arbiter:round-1:bad-precedent-${idx}`, {
          findingKey: key,
          finding: blocker,
          briefId: `b-${idx}`,
          clientRequestId: `fullsend:s3:bad-precedent-${idx}`,
          ruling: "ambiguous",
          precedentEstablishesReading: item.establishes,
          precedentCited: item.precedentCited,
          decision: "Invalid auto-decision",
          reason: "No precedent",
          outcome: "decided_for_builder",
        });
      }
      const invalidDecisionPrecedents: ReadonlyArray<unknown> = [
        null,
        "No precedent exists.",
        { kind: "codebase", reference: "", behavior: "missing ref" },
        { kind: "standard", reference: "POSIX realloc", behavior: "   " },
        { kind: "opinion", reference: "src/memmgr.ts:1", behavior: "bad kind" },
      ];
      for (const [idx, badPrecedent] of invalidDecisionPrecedents.entries()) {
        appendDecisionEntry(env.runPaths.journalPath, env.runPaths.runId, env.repo.headSha1, lock, `${env.runPaths.runId}:arbiter:round-1:bad-decision-${idx}`, key, badPrecedent);
      }
      const state = replayJournal(env.runPaths.journalPath).state;
      expect(state.arbiterRulings).toEqual([]);
      expect(state.settledDismissals).toEqual([]);
      expect(state.decisionsMade).toEqual([]);
    } finally {
      env.cleanup();
    }
  });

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
