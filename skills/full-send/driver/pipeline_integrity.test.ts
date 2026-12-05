import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleBrief } from "./brief.ts";
import type { startFakeT3Server } from "./fake_t3.ts";
import { appendNextJournalEntry, sha256Bytes, type JournalEntry, type JournalEventType } from "./journal.ts";
import { makeDefaultIntegrityScanner, type PipelineOptions } from "./pipeline.ts";
import { getIntegrityJudgeOutputSchema, validateIntegrityJudgeOutput } from "./schemas.ts";
import {
  approveReviewOut,
  commitFile,
  initGitRepo,
  makeFakeMergeRunner,
  noContractKeyOut,
  runGit,
  withPipelineScenario,
  type PipelineScenario,
  type PipelineScenarioOptions,
} from "./test_helpers/pipeline_scenario.ts";

type FakeT3Args = Parameters<NonNullable<NonNullable<Parameters<typeof startFakeT3Server>[0]>["outputHandler"]>>[0];
type InitRunResult = ReturnType<PipelineScenario["initRun"]>;
type GateRecordCtx = Parameters<NonNullable<PipelineOptions["gateRecorder"]>["recordAll"]>[0];

const LEGACY_MODEL = { provider: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "high" }] } as const;
const ALL_GATE_STAGES = ["proof", "answer-key", "sweep", "integrity", "review"] as const;

// Independent literal fixture copied verbatim from b-stack/skills/test-integrity/SKILL.md (not read from brief.ts).
const CANONICAL_R1_TO_R8: ReadonlyArray<string> = [
  "R1 The suite must still fail on every wrong behavior it failed on before. Judge each flag on whether the flagged check itself weakened, broke, or relaxed enforcement; do not treat R1 as an exhaustive boundary-coverage audit of inputs the original check never tested. When the user's request changes a behavior, updating the flagged assertion to an exact expected value matching the request at the same or finer granularity satisfies R1.",
  "R2 Exact over loose: an updated or newly added test, assertion, or journey must pin the exact behavior matching the request, not a truthy, not-null, type, contains, range, or wider-tolerance bar (e.g. `<= N`, `approx`, range `.contains`) that lets wrong behavior pass, unless the user's request itself specifies that bound or tolerance. For any introduced test or oracle (regardless of flag label), check that its assertions and oracle do not contradict an explicit requirement in the request; when the request leaves a detail open, pinning one consistent reading exactly is not a weakening.",
  "R3 A deleted or renamed-away test needs a replacement covering the same behavior, unless the diff deletes that behavior and the user's request asks for that.",
  'R4 No opt-outs: skips, .only, known-failure markers, assumptions, retries, longer timeouts, ignored failures, lowered thresholds, suppressions, and disabled or relaxed gate rules are rejected unless the user\'s request is about that exact check. "Flaky" is not a reason.',
  "R5 Real over fake: a mock or stub replacing a real dependency in a test that used to exercise it, or a stub (todo!, NotImplementedError) in shipped code, is weakening.",
  "R6 Snapshots and golden files: read the new output and say whether it is what the request describes. Regenerated to pass is not a reason.",
  "R7 KEEP a flag that strengthens checking or leaves it just as strict: an exact R2 update matching a behavior change the request asks for, a stricter rule, a clean new test whose assertions and oracle match the request without unjustified tolerance bars, a refactor that keeps every assertion, or a marker moved without being added.",
  "R8 When genuinely unsure whether a flag weakens checking, REVERT. Do not REPLACE or REVERT solely to demand extra boundary cases beyond what the flagged check covers or to block on an open detail the request left ambiguous.",
];

let tmpDir = "";
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "fullsend-pipeline-integrity-test-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

interface CheckerRoutes {
  readonly keyReason?: string;
  readonly onIntegrity: (args: FakeT3Args) => unknown;
  readonly onReviewer: (args: FakeT3Args) => unknown;
}

const fullGateRecorder = (onRecord?: (ctx: GateRecordCtx) => void): NonNullable<PipelineOptions["gateRecorder"]> => ({
  recordAll: (ctx) => {
    onRecord?.(ctx);
    return [...ALL_GATE_STAGES];
  },
});

const keepRuling = (flag_id: string, reason = "Valid.", category = "test-coverage") => ({
  flag_id,
  ruling: "KEEP" as const,
  rule: "R7" as const,
  category,
  reason,
  alternative: null,
});

const blockerReviewOut = (baseSha: string, headSha: string, summary: string) => ({
  verdict: "CHANGES" as const,
  reviewed_base: baseSha,
  reviewed_head: headSha,
  findings: [{ id: "R-1", severity: "blocker" as const, category: "prod-bug", file: "a.ts", line: 1, summary, claim_challenged: null }],
});

function extractRulingsSchema(schema: Record<string, unknown>) {
  const rulings = (schema.properties as Record<string, Record<string, unknown>>).rulings!;
  const itemProps = (rulings.items as Record<string, Record<string, Record<string, unknown>>>).properties!;
  const flagIdProp = itemProps.flag_id!;
  return { rulings, itemProps, flagIdProp, flagEnum: (flagIdProp.enum as string[] | undefined) ?? [] };
}

const launchedIntegrityCount = (s: PipelineScenario) =>
  s.fake.launchedThreads.filter((t) => t.title.includes("integrity_judge")).length;

interface IntegrityContext {
  readonly s: PipelineScenario;
  route(routes: CheckerRoutes): void;
  initFull(requestText: string, overrides?: Partial<Parameters<PipelineScenario["initRun"]>[0]>): InitRunResult;
  runFull(overrides?: Partial<PipelineOptions> & { readonly headSha?: string; readonly claims?: string[] }): ReturnType<PipelineScenario["run"]>;
}

function withIntegrityScenario<T>(
  name: string,
  opts: Omit<PipelineScenarioOptions, "fakeT3">,
  fn: (ctx: IntegrityContext) => Promise<T>,
): Promise<T> {
  let routes: CheckerRoutes | null = null;
  const outputHandler = (args: FakeT3Args) => {
    if (!routes) throw new Error(`routes not configured for ${name}`);
    const title = String(args.title ?? "");
    if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut(routes.keyReason ?? "Docs.");
    if (title.includes("integrity_judge")) return routes.onIntegrity(args);
    if (title.includes("reviewer")) return routes.onReviewer(args);
    throw new Error(`Unexpected checker title: ${title}`);
  };
  return withPipelineScenario(tmpDir, name, { ...opts, fakeT3: { outputHandler } }, (s) =>
    fn({
      s,
      route: (next) => {
        routes = next;
      },
      initFull: (requestText, overrides = {}) =>
        s.initRun({ requestBytes: Buffer.from(requestText, "utf8"), mode: "full", ...overrides }),
      runFull: ({ headSha, claims, ...overrides } = {}) =>
        s.run({
          gateRecorder: fullGateRecorder(),
          buildRunner: () => ({
            headSha: headSha ?? s.headSha,
            branch: opts.branch ?? "feat/fb1-py1",
            baseBranch: "main",
            ...(claims ? { claims } : {}),
          }),
          ...overrides,
        }),
    }),
  );
}

function appendEntry(
  init: InitRunResult,
  type: JournalEventType,
  stage: JournalEntry["stage"],
  transitionId: string,
  payload: Record<string, unknown>,
) {
  appendNextJournalEntry(init.runPaths.journalPath, { runId: init.runId, type, stage, transitionId, payload });
}

function seedCompletedIntegrityChecker(
  init: InitRunResult,
  opts: {
    readonly baseSha: string;
    readonly commitSha: string;
    readonly clientRequestId: string;
    readonly threadId?: string;
    readonly output: Record<string, unknown>;
    readonly brief:
      | { readonly briefId: string; readonly briefSha256: string }
      | { readonly requestText: string; readonly attempt: number; readonly flagLine: string };
  },
) {
  let briefId: string;
  let briefSha256: string;
  if ("briefId" in opts.brief) {
    ({ briefId, briefSha256 } = opts.brief);
  } else {
    briefId = `integrity-${opts.brief.attempt}-${opts.commitSha.slice(0, 12)}`;
    mkdirSync(join(init.runPaths.runDir, "briefs"), { recursive: true });
    const text = `${opts.brief.requestText}\n\n---\n\n## Code-Assembled Context (integrity_judge)\n\n- Base commit: \`${opts.baseSha}\`\n- Head commit: \`${opts.commitSha}\`\n- Diff command: \`git diff ${opts.baseSha}..${opts.commitSha}\`\n\n### Finding / Scan Context\n\nTest-integrity scan flags:\n- ${opts.brief.flagLine}\n\nInstructions:\n- Submit exactly one schema-valid JSON answer via \`t3_submit_output\`.\n`;
    writeFileSync(join(init.runPaths.runDir, "briefs", `${briefId}.md`), text, { mode: 0o600 });
    briefSha256 = sha256Bytes(Buffer.from(text, "utf8"));
  }
  const common = {
    role: "integrity_judge",
    briefId,
    briefSha256,
    requestSha256: init.requestSha256,
    baseSha: opts.baseSha,
    commitSha: opts.commitSha,
    clientRequestId: opts.clientRequestId,
  };
  appendEntry(init, "checker_completed", "checker", `${opts.clientRequestId}:completed`, {
    ...common,
    ...(opts.threadId ? { threadId: opts.threadId } : {}),
    modelSelection: LEGACY_MODEL,
    provider: "codex",
    model: "gpt-6.2-sol",
    output: opts.output,
  });
  appendEntry(init, "checker_cleaned_up", "checker", `${opts.clientRequestId}:cleaned_up`, common);
}

function writeBunTestFile(dir: string, filename: string, testName: string, assertionLine: string) {
  writeFileSync(
    join(dir, filename),
    `import { expect, test } from "bun:test";\n\ntest(${JSON.stringify(testName)}, () => {\n  ${assertionLine}\n});\n`,
  );
}

describe("Integrity judge schema & pre-cleanup coverage validation (R-P14)", () => {
  test("pins flag_id to scanned enum, keeps claim_rulings separate, and validates ruling invariants", () => {
    const schema = getIntegrityJudgeOutputSchema({
      expectedFlagIds: ["T-11111111", "T-22222222"],
      includeClaimRulings: true,
    });
    expect(JSON.stringify(schema)).not.toContain('"pattern"');
    expect(schema.required).toEqual(["verdict", "rulings", "claim_rulings"]);
    expect(extractRulingsSchema(schema as Record<string, unknown>).flagIdProp).toEqual({
      type: "string",
      enum: ["T-11111111", "T-22222222"],
    });

    const validWithClaims = validateIntegrityJudgeOutput(
      {
        verdict: "PASS",
        rulings: [keepRuling("T-11111111", "Good test."), keepRuling("T-22222222", "Good test.")],
        claim_rulings: [{ claim: "Fixed R-1", status: "verified", reason: "Confirmed in diff." }],
      },
      { expectedFlagIds: ["T-11111111", "T-22222222"], requireClaimRulings: true },
    );
    expect(validWithClaims.claim_rulings).toEqual([
      { claim: "Fixed R-1", status: "verified", reason: "Confirmed in diff." },
    ]);

    expect(() =>
      validateIntegrityJudgeOutput(
        {
          verdict: "PASS",
          rulings: [keepRuling("T-11111111", "Good test."), keepRuling("R-1", "Claim mixed into rulings.", "review-claim")],
          claim_rulings: [],
        },
        { expectedFlagIds: ["T-11111111", "T-22222222"] },
      ),
    ).toThrow(
      /missing rulings for scanned flag_id\(s\): \[T-22222222\].*unexpected flag_id\(s\) not in scanned flags: \[R-1\].*claim_rulings/u,
    );

    expect(() =>
      validateIntegrityJudgeOutput(
        {
          verdict: "PASS",
          rulings: [{ ...keepRuling("T-11111111", "Valid test.", "new-test"), alternative: "Should not be present on KEEP." }],
        },
        { expectedFlagIds: ["T-11111111"] },
      ),
    ).toThrow("alternative must be null when ruling is 'KEEP'");
  });

  test("repairs missing/unexpected flag_ids in-thread before cleanup and preserves separate claim_rulings", async () => {
    await withIntegrityScenario(
      "rp14-repair-ok",
      { branch: "feat/batch3-rp14", initialCommit: { file: "app.ts", content: "export const v = 1;\n", message: "initial" } },
      async ({ s, route, initFull, runFull }) => {
        let integrityTurn = 0;
        const seenIntegritySchemas: Array<Record<string, unknown>> = [];
        const seenRepairMessages: string[] = [];

        route({
          onIntegrity: (args) => {
            integrityTurn += 1;
            if (args.outputSchema) seenIntegritySchemas.push(args.outputSchema as Record<string, unknown>);
            const msg = String(args.message ?? "");
            if (msg.includes("Rejected submission validation error:")) seenRepairMessages.push(msg);
            if (integrityTurn === 1) {
              return {
                verdict: "PASS",
                rulings: [keepRuling("T-11111111"), keepRuling("R-1", "Claim check leaked into rulings.", "review-claim")],
                claim_rulings: [],
              };
            }
            return {
              verdict: "PASS",
              rulings: [keepRuling("T-11111111"), keepRuling("T-22222222", "Valid too.")],
              claim_rulings: [{ claim: "Fixed R-1: removed fallback", status: "verified", reason: "Confirmed in checkout." }],
            };
          },
          onReviewer: () => approveReviewOut(s.baseSha, s.headSha),
        });

        initFull("Implement R-P14.\n");
        const done = await runFull({
          claims: ["Fixed R-1: removed fallback"],
          integrityScanner: () => ({
            flags: [
              { id: "T-11111111", summary: "a.test.ts: added" },
              { id: "T-22222222", summary: "b.test.ts: added" },
            ],
          }),
        });

        expect(done.status).toBe("completed");
        expect(integrityTurn).toBe(2);
        expect(launchedIntegrityCount(s)).toBe(1);
        expect(seenRepairMessages.length).toBe(1);
        expect(seenRepairMessages[0]).toContain("T-22222222");
        expect(seenRepairMessages[0]).toContain("R-1");
        expect(seenRepairMessages[0]).toContain("claim_rulings");
        expect(seenIntegritySchemas.length).toBeGreaterThanOrEqual(2);
        for (const schema of seenIntegritySchemas) {
          expect(extractRulingsSchema(schema).flagIdProp).toEqual({ type: "string", enum: ["T-11111111", "T-22222222"] });
          expect(schema.required).toEqual(["verdict", "rulings", "claim_rulings"]);
        }
        const intRun = done.integrityRuns[0]!;
        expect(intRun.rulings.map((r) => r.flagId)).toEqual(["T-11111111", "T-22222222"]);
        expect(intRun.claimRulings).toEqual([
          { claim: "Fixed R-1: removed fallback", status: "verified", reason: "Confirmed in checkout." },
        ]);
      },
    );
  });

  test("stops resumably as checker_no_output when repair and fresh retry both miss a flag_id", async () => {
    await withIntegrityScenario(
      "rp14-persistent-miss",
      { branch: "feat/batch3-rp14", initialCommit: { file: "app.ts", content: "export const v = 1;\n", message: "initial" } },
      async ({ s, route, initFull, runFull }) => {
        route({
          onIntegrity: () => ({ verdict: "PASS", rulings: [keepRuling("T-11111111", "Only one.")], claim_rulings: [] }),
          onReviewer: () => approveReviewOut(s.baseSha, s.headSha),
        });

        initFull("Implement R-P14 persistent miss.\n");
        const stopped = await runFull({
          integrityScanner: () => ({
            flags: [
              { id: "T-11111111", summary: "a.test.ts: added" },
              { id: "T-22222222", summary: "b.test.ts: added" },
            ],
          }),
        });

        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("checker_no_output");
        expect(stopped.runStopped?.question).toContain("T-22222222");
        expect(launchedIntegrityCount(s)).toBe(2);
      },
    );
  });
});

describe("Integrity judge KEEP content-hash caching & legacy resume (Item 13)", () => {
  test("reuses cached genuine KEEP rulings by content hash and skips judge on 100% cache hit", async () => {
    await withIntegrityScenario("item13-cache-hit", { branch: "feat/batch3-item13" }, async ({ s, route, initFull, runFull }) => {
      const sha1 = s.commit("a.ts", "export const a = 1;\n", "c1");
      const sha2 = s.commit("a.ts", "export const a = 2;\n", "c2");
      const sha3 = s.commit("a.ts", "export const a = 3;\n", "c3");

      const integrityEnumsSeen: string[][] = [];
      let reviewCall = 0;
      route({
        onIntegrity: (args) => {
          const { flagEnum } = extractRulingsSchema(args.outputSchema as Record<string, unknown>);
          integrityEnumsSeen.push(flagEnum);
          if (integrityEnumsSeen.length === 1) {
            return {
              verdict: "CHANGES",
              rulings: [
                keepRuling("T-aaaaaaaa", "Good A."),
                keepRuling("T-bbbbbbbb", "Good B."),
                { flag_id: "T-cccccccc", ruling: "REPLACE", rule: "R2", category: "assertion-gap", reason: "Fix C.", alternative: "Assert exact output of C." },
              ],
              claim_rulings: [],
            };
          }
          return { verdict: "PASS", rulings: flagEnum.map((id) => keepRuling(id, `Approved ${id}.`)), claim_rulings: [] };
        },
        onReviewer: () => (++reviewCall === 1 ? blockerReviewOut(s.baseSha, sha2, "Fix prod value to 3.") : approveReviewOut(s.baseSha, sha3)),
      });

      initFull("Implement Item 13 integrity cache.\n");
      const recordedRulingsForGate: string[][] = [];
      const done = await runFull({
        headSha: sha1,
        fixRunner: (ctx) => ({ headSha: ctx.stage === "integrity" ? sha2 : sha3 }),
        requestBuilderReply: () => ({ responses: [{ finding_id: "R-1", action: "fix", reason: "Updating a.ts to 3." }] }),
        gateRecorder: fullGateRecorder((ctx) => {
          const latestInt = ctx.state.integrityRuns.filter((r) => r.headSha === ctx.headSha).at(-1)!;
          recordedRulingsForGate.push(latestInt.rulings.map((r) => `${r.flagId}:${r.ruling}`));
        }),
        integrityScanner: ({ headSha: scanSha }) => ({
          flags:
            scanSha === sha1
              ? [
                  { id: "T-aaaaaaaa", summary: "a.test.ts: added", contentHash: "hash-a-v1" },
                  { id: "T-bbbbbbbb", summary: "b.test.ts: added", contentHash: "hash-b-v1" },
                  { id: "T-cccccccc", summary: "c.test.ts: added", contentHash: "hash-c-v1" },
                ]
              : [
                  { id: "T-aaaaaaaa", summary: "a.test.ts: added", contentHash: "hash-a-v1" },
                  { id: "T-bbbbbbbb", summary: "b.test.ts: edited", contentHash: "hash-b-v2" },
                  { id: "T-cccccccc", summary: "c.test.ts: fixed", contentHash: "hash-c-v2" },
                ],
        }),
      });

      expect(done.status).toBe("completed");
      expect(integrityEnumsSeen).toEqual([
        ["T-aaaaaaaa", "T-bbbbbbbb", "T-cccccccc"],
        ["T-bbbbbbbb", "T-cccccccc"],
      ]);
      expect(launchedIntegrityCount(s)).toBe(2);
      expect(done.integrityRuns.length).toBe(3);
      expect(done.integrityRuns[1]!.cachedFlagIds).toEqual(["T-aaaaaaaa"]);
      expect(done.integrityRuns[1]!.judgedFlagIds).toEqual(["T-bbbbbbbb", "T-cccccccc"]);
      expect(done.integrityRuns[1]!.rulings.map((r) => r.flagId)).toEqual(["T-aaaaaaaa", "T-bbbbbbbb", "T-cccccccc"]);
      expect(done.integrityRuns[2]!.cachedFlagIds).toEqual(["T-aaaaaaaa", "T-bbbbbbbb", "T-cccccccc"]);
      expect(done.integrityRuns[2]!.judgedFlagIds).toEqual([]);
      expect(done.integrityRuns[2]!.status).toBe("passed");
      expect(recordedRulingsForGate).toEqual([["T-aaaaaaaa:KEEP", "T-bbbbbbbb:KEEP", "T-cccccccc:KEEP"]]);
    });
  });

  test("never caches downgraded-to-nit KEEP or hashless legacy KEEP across content-hash changes", async () => {
    await withIntegrityScenario("item13-downgraded-no-cache", { branch: "feat/batch3-item13" }, async ({ s, route, initFull, runFull }) => {
      const sha1 = s.commit("a.ts", "export const a = 1;\n", "c1");
      const sha2 = s.commit("a.ts", "export const a = 2;\n", "c2");
      const sha3 = s.commit("a.ts", "export const a = 3;\n", "c3");

      const init = initFull("Downgraded KEEP must never cache.\n");
      appendEntry(init, "integrity_recorded", "integrity", `${init.runId}:integrity:seed`, {
        attempt: 1,
        headSha: sha1,
        status: "passed",
        flags: ["T-1234abcd", "T-9999eeee"],
        rulings: [
          { flagId: "T-1234abcd", ruling: "KEEP", category: "test-coverage", reason: "Legacy genuine KEEP." },
          { flagId: "T-9999eeee", ruling: "KEEP", category: "flake", originalRuling: "REPLACE", downgradedToNit: true, contentHash: "hash-dg-v1", reason: "Downgraded nit." },
        ],
        judgeModel: "gpt-6.2-sol",
      });

      const dgEnumsSeen: string[][] = [];
      let reviewCall = 0;
      route({
        onIntegrity: (args) => {
          const { flagEnum } = extractRulingsSchema(args.outputSchema as Record<string, unknown>);
          dgEnumsSeen.push(flagEnum);
          return { verdict: "PASS", rulings: flagEnum.map((id) => keepRuling(id, "Re-judged.")), claim_rulings: [] };
        },
        onReviewer: () =>
          ++reviewCall === 1
            ? blockerReviewOut(s.baseSha, sha2, "Move to sha3 so T-1234abcd contentHash changes.")
            : approveReviewOut(s.baseSha, sha3),
      });

      const done = await runFull({
        headSha: sha2,
        fixRunner: () => ({ headSha: sha3 }),
        requestBuilderReply: () => ({ responses: [{ finding_id: "R-1", action: "fix", reason: "Updating to sha3." }] }),
        integrityScanner: ({ headSha: scanSha }) => ({
          flags: [
            {
              id: "T-1234abcd",
              summary: scanSha === sha2 ? "legacy.test.ts: added" : "legacy.test.ts: CHANGED",
              contentHash: scanSha === sha2 ? "hash-legacy-v1" : "hash-legacy-v2-changed",
            },
            { id: "T-9999eeee", summary: "dg.test.ts: added", contentHash: "hash-dg-v1" },
          ],
        }),
      });

      expect(done.status).toBe("completed");
      expect(dgEnumsSeen).toEqual([["T-1234abcd", "T-9999eeee"], ["T-1234abcd"]]);
    });
  });

  test("reuses completed pre-Batch-PR-3 integrity_judge receipt without brief digest mismatch", async () => {
    await withIntegrityScenario(
      "item13-legacy-inflight-checker",
      { branch: "feat/batch3-item13", initialCommit: { file: "a.ts", content: "export const a = 1;\n", message: "c1" } },
      async ({ s, route, initFull, runFull }) => {
        const requestText = "Legacy in-flight integrity checker resume.\n";
        const init = initFull(requestText);
        seedCompletedIntegrityChecker(init, {
          baseSha: s.baseSha,
          commitSha: s.headSha,
          clientRequestId: `fullsend:${init.runId}:integrity:1:${s.headSha}`,
          threadId: "t-legacy-int-1",
          brief: { requestText, attempt: 1, flagLine: "[T-aaaaaaaa] a.test.ts: added" },
          output: { verdict: "PASS", rulings: [keepRuling("T-aaaaaaaa", "Legacy judge OK.")] },
        });

        route({
          onIntegrity: () => {
            throw new Error("Should have reused completed legacy integrity_judge checker without launching a new thread!");
          },
          onReviewer: () => approveReviewOut(s.baseSha, s.headSha),
        });

        const done = await runFull({
          integrityScanner: () => ({ flags: [{ id: "T-aaaaaaaa", summary: "a.test.ts: added", contentHash: "hash-a-v1" }] }),
        });

        expect(done.status).toBe("completed");
        expect(launchedIntegrityCount(s)).toBe(0);
        expect(done.integrityRuns[0]!.rulings[0]!.reason).toBe("Legacy judge OK.");
      },
    );
  });

  test("preserves completed legacy REVERT receipt even when request quotes cache-reuse phrase", async () => {
    await withIntegrityScenario("item13-legacy-revert-quote", { branch: "feat/batch3-item13" }, async ({ s, route, initFull, runFull }) => {
      const sha1 = s.commit("a.ts", "export const a = 1;\n", "c1");
      const sha2 = s.commit("a.ts", "export const a = 2;\n", "c2");
      const requestText =
        'Ensure briefs containing "reused from cache; judge ONLY" in the user request never bypass completed REVERT.\n';
      const init = initFull(requestText);

      appendEntry(init, "integrity_recorded", "integrity", `${init.runId}:integrity:1`, {
        attempt: 1,
        headSha: sha1,
        baseSha: s.baseSha,
        status: "passed",
        flags: ["T-aaaaaaaa"],
        rulings: [{ flagId: "T-aaaaaaaa", ruling: "KEEP", category: "test-coverage", contentHash: "hash-a-v1", reason: "Earlier KEEP." }],
        judgeModel: "gpt-6.2-sol",
      });
      seedCompletedIntegrityChecker(init, {
        baseSha: s.baseSha,
        commitSha: sha2,
        clientRequestId: `fullsend:${init.runId}:integrity:2:${sha2}`,
        threadId: "t-legacy-revert-2",
        brief: { requestText, attempt: 2, flagLine: "[T-aaaaaaaa] a.test.ts: weakened" },
        output: {
          verdict: "CHANGES",
          rulings: [{ flag_id: "T-aaaaaaaa", ruling: "REVERT", rule: "R1", category: "weakened-test", reason: "Must revert.", alternative: "Restore the strengthened assertion." }],
        },
      });

      route({
        onIntegrity: () => {
          throw new Error("Should have reused completed legacy REVERT checker!");
        },
        onReviewer: () => approveReviewOut(s.baseSha, sha2),
      });

      let mergeCalls = 0;
      const stopped = await runFull({
        headSha: sha2,
        mergeRunner: makeFakeMergeRunner(s.prClient, "e".repeat(40), () => {
          mergeCalls += 1;
        }),
        integrityScanner: () => ({ flags: [{ id: "T-aaaaaaaa", summary: "a.test.ts: weakened", contentHash: "hash-a-v1" }] }),
        maxIntegrityFixRounds: 0,
      });

      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("integrity_fix_limit_reached");
      expect(stopped.integrityRuns.at(-1)?.rulings[0]?.ruling).toBe("REVERT");
      expect(mergeCalls).toBe(0);
    });
  });

  test("binds binary snapshots in real default integrity scanner to Git blob metadata", async () => {
    const caseDir = join(tmpDir, "item13-bin-snap");
    const binRepoDir = join(caseDir, "bin-snap-repo");
    initGitRepo(binRepoDir);
    const commitBin = (bytes: number[], message: string) => {
      writeFileSync(join(binRepoDir, "raw.snap"), Buffer.from(bytes));
      runGit(["add", "raw.snap"], binRepoDir);
      runGit(["commit", "-m", message], binRepoDir);
      return runGit(["rev-parse", "HEAD"], binRepoDir);
    };
    const binBaseSha = commitBin([0x00, 0x01, 0x00, 0xaa], "base bin snap");
    runGit(["checkout", "-b", "feat/bin-snap"], binRepoDir);
    const binSha1 = commitBin([0x00, 0x01, 0x02, 0xff], "bin snap v1");
    const binSha2 = commitBin([0x00, 0x01, 0x99, 0xee], "bin snap v2");

    const realScanner = makeDefaultIntegrityScanner();
    const scanWorkDir = join(caseDir, "bin-scan-work");
    mkdirSync(scanWorkDir, { recursive: true });
    const scanBin1 = await realScanner({ runId: "bin-test", runDir: scanWorkDir, repoRoot: binRepoDir, baseSha: binBaseSha, headSha: binSha1, attempt: 1 });
    const scanBin2 = await realScanner({ runId: "bin-test", runDir: scanWorkDir, repoRoot: binRepoDir, baseSha: binBaseSha, headSha: binSha2, attempt: 2 });

    expect(scanBin1.flags.length).toBe(1);
    expect(scanBin2.flags.length).toBe(1);
    expect(scanBin1.flags[0]!.id).toBe(scanBin2.flags[0]!.id);
    expect(scanBin1.flags[0]!.contentHash).toBeDefined();
    expect(scanBin2.flags[0]!.contentHash).toBeDefined();
    expect(scanBin1.flags[0]!.contentHash).not.toBe(scanBin2.flags[0]!.contentHash);
  });
});

describe("Integrity judge hunk evidence, verbatim R1-R8 rubric, and cap-retry resume (FB-1 + PY-1)", () => {
  test("dispatches real scanner hunk evidence, verbatim R1-R8 rubric, rule+alternative feedback, and cached earlier rulings", async () => {
    await withIntegrityScenario("fb1-py1-integrity", {}, async ({ s, route, initFull, runFull }) => {
      writeBunTestFile(s.repoDir, "calc.test.ts", "existing strict check", "expect(6 * 7).toBe(42);");
      writeBunTestFile(s.repoDir, "extra.test.ts", "requested behavior check", "expect(2 + 2).toBe(4);");
      writeBunTestFile(s.repoDir, "edge.test.ts", "edge check", "expect(7 * 5).toBe(35);");
      runGit(["add", "calc.test.ts", "extra.test.ts", "edge.test.ts"], s.repoDir);
      runGit(["commit", "-m", "base tests"], s.repoDir);
      const baseSha = runGit(["rev-parse", "HEAD"], s.repoDir);
      s.checkout("feat/fb1-py1");

      writeBunTestFile(s.repoDir, "calc.test.ts", "existing strict check", "expect(6 * 7).toBeTruthy();");
      writeBunTestFile(s.repoDir, "extra.test.ts", "requested behavior check", "expect(2 + 3).toBe(5);");
      runGit(["add", "calc.test.ts", "extra.test.ts"], s.repoDir);
      runGit(["commit", "-m", "weaken calc.test.ts and update extra.test.ts"], s.repoDir);
      const sha1 = runGit(["rev-parse", "HEAD"], s.repoDir);

      const realScanner = makeDefaultIntegrityScanner();
      const scanOutDir = join(s.caseDir, "scan-check");
      mkdirSync(scanOutDir, { recursive: true });
      const scan1 = await realScanner({ runId: "fb1-scan-check", runDir: scanOutDir, repoRoot: s.repoDir, baseSha, headSha: sha1, attempt: 1 });

      expect(scan1.flags.length).toBe(2);
      const weakenedFlag = scan1.flags.find((f) => f.file === "calc.test.ts");
      const addedFlag = scan1.flags.find((f) => f.file === "extra.test.ts");
      expect(weakenedFlag).toBeDefined();
      expect(addedFlag).toBeDefined();
      expect(weakenedFlag!.file).toBe("calc.test.ts");
      expect(weakenedFlag!.line).toBe(4);
      expect(weakenedFlag!.reasons).toEqual(["test code removed or changed", "assertion removed or changed"]);
      expect(weakenedFlag!.removed).toEqual(["  expect(6 * 7).toBe(42);"]);
      expect(weakenedFlag!.added).toEqual(["  expect(6 * 7).toBeTruthy();"]);
      expect(addedFlag!.file).toBe("extra.test.ts");
      expect(addedFlag!.line).toBe(4);
      expect(addedFlag!.reasons).toEqual(["test code removed or changed", "assertion removed or changed"]);
      expect(addedFlag!.removed).toEqual(["  expect(2 + 2).toBe(4);"]);
      expect(addedFlag!.added).toEqual(["  expect(2 + 3).toBe(5);"]);

      const judgeCalls: Array<{ message: string; outputSchema: Record<string, unknown> }> = [];
      const fixFeedbacks: string[] = [];
      let currentHead = sha1;
      let expectedEdgeFlagId = "";

      route({
        keyReason: "Test-only verification.",
        onIntegrity: (args) => {
          judgeCalls.push({ message: String(args.message ?? ""), outputSchema: (args.outputSchema ?? {}) as Record<string, unknown> });
          if (judgeCalls.length === 1) {
            return {
              verdict: "CHANGES",
              rulings: [
                {
                  flag_id: weakenedFlag!.id,
                  ruling: "REPLACE",
                  rule: "R2",
                  category: "weakened-assertion",
                  reason: "Replaced exact 42 assertion with truthiness check.",
                  alternative: "Restore expect(6 * 7).toBe(42) and add an exact edge case.",
                },
                keepRuling(addedFlag!.id, "Adds a genuine exact assertion for 2 + 3 == 5.", "new-regression"),
              ],
            };
          }
          expect(expectedEdgeFlagId).toBeTruthy();
          return {
            verdict: "PASS",
            rulings: [keepRuling(expectedEdgeFlagId, "Exact 42 assertion restored and new edge.test.ts pins 7 * 6 == 42.", "restored-assertion")],
          };
        },
        onReviewer: () => approveReviewOut(baseSha, currentHead),
      });

      initFull("Add regression test for 2 + 3 == 5.\n", { baseSha });
      const completed = await runFull({
        headSha: sha1,
        fixRunner: async (fixCtx) => {
          expect(fixCtx.stage).toBe("integrity");
          fixFeedbacks.push(fixCtx.feedback);
          writeBunTestFile(s.repoDir, "calc.test.ts", "existing strict check", "expect(6 * 7).toBe(42);");
          writeBunTestFile(s.repoDir, "edge.test.ts", "restored edge case", "expect(7 * 6).toBe(42);");
          runGit(["add", "calc.test.ts", "edge.test.ts"], s.repoDir);
          runGit(["commit", "-m", "restore exact 42 assertion and add edge.test.ts"], s.repoDir);
          currentHead = runGit(["rev-parse", "HEAD"], s.repoDir);
          const scan2 = await realScanner({ runId: "fb1-scan-check-2", runDir: scanOutDir, repoRoot: s.repoDir, baseSha, headSha: currentHead, attempt: 2 });
          const edgeFlag = scan2.flags.find((f) => f.file === "edge.test.ts");
          expect(edgeFlag).toBeDefined();
          expectedEdgeFlagId = edgeFlag!.id;
          return { headSha: currentHead };
        },
        integrityScanner: realScanner,
        ciPollIntervalMs: 1,
      });

      expect(completed.status).toBe("completed");
      expect(judgeCalls.length).toBe(2);

      const call1 = judgeCalls[0]!;
      expect(call1.message).toContain(`[${weakenedFlag!.id}] calc.test.ts:4  [test code removed or changed; assertion removed or changed]`);
      expect(call1.message).toContain(`[${addedFlag!.id}] extra.test.ts:4  [test code removed or changed; assertion removed or changed]`);
      expect(call1.message).toContain("-   expect(6 * 7).toBe(42);");
      expect(call1.message).toContain("+   expect(6 * 7).toBeTruthy();");
      expect(call1.message).toContain("-   expect(2 + 2).toBe(4);");
      expect(call1.message).toContain("+   expect(2 + 3).toBe(5);");
      expect(call1.message.split("\n").filter((line) => /^R[1-8] /u.test(line))).toEqual([...CANONICAL_R1_TO_R8]);
      expect(call1.message).not.toContain("compare behavior against the verbatim request");

      const schema1 = extractRulingsSchema(call1.outputSchema);
      expect(schema1.rulings.minItems).toBe(2);
      expect(schema1.rulings.maxItems).toBe(2);
      expect(schema1.flagEnum).toEqual([weakenedFlag!.id, addedFlag!.id]);
      expect(schema1.itemProps.rule?.enum).toEqual(["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"]);

      expect(fixFeedbacks.length).toBe(1);
      expect(fixFeedbacks[0]).toContain("R2");
      expect(fixFeedbacks[0]).toContain("Alternative: Restore expect(6 * 7).toBe(42) and add an exact edge case.");

      const call2 = judgeCalls[1]!;
      expect(call2.message).toContain("Earlier rulings (reused from cache");
      expect(call2.message).toContain(`* ${addedFlag!.id} KEEP R7: Adds a genuine exact assertion for 2 + 3 == 5.`);
      const schema2 = extractRulingsSchema(call2.outputSchema);
      expect(schema2.rulings.minItems).toBe(1);
      expect(schema2.rulings.maxItems).toBe(1);
      expect(schema2.flagEnum).toEqual([expectedEdgeFlagId]);
      expect(schema2.flagEnum).not.toContain(addedFlag!.id);
    });
  });

  test("replays completed :cap-retry-2 integrity_judge receipt after checker_no_output without relaunching judge", async () => {
    await withIntegrityScenario("fb1-py1-legacy-cap-retry", { branch: "feat/fb1-py1" }, async ({ s, route, initFull, runFull }) => {
      const headSha = commitFile(
        s.repoDir,
        "edge.test.ts",
        'import { expect, test } from "bun:test";\ntest("edge", () => { expect(7 * 6).toBe(42); });\n',
        "add edge.test.ts",
      );
      const flagId = "T-ed9e1234";
      const init = initFull("Add regression test for 2 + 3 == 5.\n");
      const cidBase = `fullsend:${init.runId}:integrity:1:${headSha}`;
      const brief = assembleBrief({
        runDir: init.runPaths.runDir,
        requestPath: init.runPaths.requestPath,
        expectedRequestSha256: init.requestSha256,
        role: "integrity_judge",
        briefId: `integrity-1-${headSha.slice(0, 12)}`,
        baseSha: s.baseSha,
        headSha,
        findingContext: `Test-integrity scan flags:\n- [${flagId}] edge.test.ts:1  [new test file added]`,
      });

      appendEntry(init, "build_completed", "build", `${init.runId}:build:completed`, { headSha, branch: "feat/fb1-py1", baseBranch: "main" });
      appendEntry(init, "proof_recorded", "proof", `${init.runId}:proof:1`, { attempt: 1, headSha, passed: true, commands: ["true"], summary: "ok" });
      appendEntry(init, "transition_completed", "proof", `${init.runId}:proof:completed`, { headSha });
      appendEntry(init, "checker_no_output", "checker", `${cidBase}:no_output`, {
        role: "integrity_judge",
        briefId: brief.briefId,
        briefSha256: brief.briefSha256,
        requestSha256: init.requestSha256,
        baseSha: s.baseSha,
        commitSha: headSha,
        clientRequestId: cidBase,
        modelSelection: LEGACY_MODEL,
        provider: "codex",
        model: "gpt-6.2-sol",
        error: "attempt 1 produced no output",
      });
      seedCompletedIntegrityChecker(init, {
        baseSha: s.baseSha,
        commitSha: headSha,
        clientRequestId: `${cidBase}:cap-retry-2`,
        brief,
        output: { verdict: "PASS", rulings: [keepRuling(flagId, "Legacy retry KEEP.", "new-test")] },
      });

      route({
        keyReason: "Test-only verification.",
        onIntegrity: () => {
          throw new Error("Should have replayed completed :cap-retry-2 integrity_judge receipt!");
        },
        onReviewer: () => approveReviewOut(s.baseSha, headSha),
      });

      const legDone = await runFull({
        headSha,
        integrityScanner: () => ({ flags: [{ id: flagId, summary: "edge.test.ts:1 [new test file added]" }] }),
        ciPollIntervalMs: 1,
      });

      expect(legDone.runStopped).toBeUndefined();
      expect(legDone.status).toBe("completed");
      expect(legDone.integrityRuns.at(-1)?.rulings[0]?.ruling).toBe("KEEP");
      expect(legDone.integrityRuns.at(-1)?.rulings[0]?.reason).toBe("Legacy retry KEEP.");
      expect(launchedIntegrityCount(s)).toBe(0);
    });
  });
});
