import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJournalFile } from "./journal.ts";
import { defaultLockPath, FIX_BUILDER_FROM_ROUND, validateLockFile } from "./lock.ts";
import type { ReviewerFinding, ReviewerOutput } from "./schemas.ts";
import { fixAllReply } from "./test_helpers/stages_scenario.ts";
import {
  approveReviewOut,
  commitFile,
  noContractKeyOut,
  passingProofRunner,
  skippedSweepRunner,
  withPipelineScenario,
  type PipelineScenario,
} from "./test_helpers/pipeline_scenario.ts";

const OPUS = { provider: "claudeAgent", model: "claude-opus-5-5", family: "anthropic", options: [{ id: "effort", value: "high" }], timeoutMs: 600000, maxRounds: 3 };
const MUST_STAY_FIXED = "Findings from earlier review rounds (MUST STAY FIXED; do not regress any of them while fixing this round):";

const rawDefaultLock = (): Record<string, unknown> & { roles: Record<string, unknown> } =>
  JSON.parse(readFileSync(defaultLockPath(), "utf8")) as Record<string, unknown> & { roles: Record<string, unknown> };

/** The default lock, with or without a fix_builder role. */
function lockJson(withFixBuilder: boolean): string {
  const raw = rawDefaultLock();
  const roles = { ...raw.roles };
  delete roles.fix_builder;
  return JSON.stringify({ ...raw, roles: withFixBuilder ? { ...roles, fix_builder: OPUS } : roles }, null, 2);
}

const blockers = (round: number, count: number): ReviewerFinding[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `R${round}B${i + 1}`,
    severity: "blocker" as const,
    category: `r${round}-b${i + 1}`,
    file: "app.py",
    line: 1,
    summary: `Round ${round} blocker ${i + 1}`,
    claim_challenged: null,
  }));

const changes = (base: string, head: string, findings: ReviewerFinding[]): ReviewerOutput => ({
  verdict: "CHANGES",
  reviewed_base: base,
  reviewed_head: head,
  findings,
});

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "tstack-fix-builder-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Review rounds return 2, 2, 1 blockers then APPROVE, so the progress rule lets round 4 run and round 3's findings
 * get a fix turn. Every fix turn commits. Returns the scenario's fake calls and journal.
 */
async function runFourRoundReview(name: string, withFixBuilder: boolean) {
  const plan = [2, 2, 1] as const;
  let reviewerTurns = 0;
  let fixCount = 0;
  let ref!: PipelineScenario;
  return withPipelineScenario(
    tmpDir,
    name,
    {
      branch: `feat/${name}`,
      initialCommit: { file: "app.py", content: "x = 1\n", message: "c1" },
      mergeSha: "9".repeat(40),
      fakeT3: {
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          const s = ref;
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut("Simple.");
          if (title.includes("reviewer")) {
            reviewerTurns += 1;
            const count = plan[reviewerTurns - 1];
            return count === undefined ? approveReviewOut(s.baseSha, s.headSha) : changes(s.baseSha, s.headSha, blockers(reviewerTurns, count));
          }
          if (title.startsWith("fullsend-build-")) return { claims: ["Initial"], grade_runner: null };
          if (msg.includes("## Fix Required (")) {
            fixCount += 1;
            s.headSha = commitFile(s.repoDir, "app.py", `x = ${fixCount + 1}\n`, `fix ${fixCount}`);
            return { claims: [`Fix ${fixCount}`], grade_runner: null };
          }
          return {};
        },
      },
    },
    async (s) => {
      ref = s;
      const lockPath = join(s.caseDir, "lock.json");
      writeFileSync(lockPath, lockJson(withFixBuilder));
      const init = s.initRun({ requestBytes: Buffer.from("Set x to the right value.\n", "utf8"), lockPath });
      const final = await s.run({
        lockPath,
        proofRunner: passingProofRunner(),
        sweepRunner: skippedSweepRunner("no contract"),
        requestBuilderReply: (ctx) => fixAllReply(ctx, "Will fix"),
      });
      const journal = parseJournalFile(init.runPaths.journalPath).entries;
      const payloads = (type: string) =>
        journal.filter((e) => e.type === type && e.stage === "review").map((e) => e.payload as Record<string, unknown>);
      const reviewFixStarts = payloads("pending_fix_started");
      const reviewFixDone = payloads("pending_fix_completed");
      const buildThread = s.fake.launchedThreads.find((t) => t.title.startsWith("fullsend-build-"));
      const fixLaunches = s.fake.launchedThreads.filter((t) => t.title.startsWith("fullsend-fix-builder-"));
      const fixSends = s.fake.calls.filter(
        (c) => c.toolName === "t3_thread_send" && String(c.args.clientRequestId ?? "").includes(":fix:review:round-"),
      );
      return { final, reviewFixStarts, reviewFixDone, buildThread, fixLaunches, fixSends };
    },
  );
}

describe("fix_builder: review fix turns from round 3 on run on a stronger model", () => {
  test("round 3's fix turn launches on the fix_builder model in a fresh thread; rounds 1 and 2 stay on the builder", async () => {
    expect(FIX_BUILDER_FROM_ROUND).toBe(3);
    const r = await runFourRoundReview("fix-builder-round-3", true);
    expect(r.final.status).toBe("completed");

    // Round 3's fix: one fresh thread on Claude Opus 5.5, not a send on the builder's (Gemini) thread.
    expect(r.fixLaunches).toHaveLength(1);
    const launch = r.fixLaunches[0]!;
    expect(launch.providerInstanceId).toBe("claudeAgent");
    expect(launch.model).toBe("claude-opus-5-5");
    expect(launch.clientRequestId).toContain(":fix:review:round-3:");
    expect(r.fixSends.map((c) => String(c.args.clientRequestId))).toEqual([
      expect.stringContaining(":fix:review:round-1:"),
      expect.stringContaining(":fix:review:round-2:"),
    ]);
    expect(r.fixSends.every((c) => c.args.threadId === r.buildThread!.threadId)).toBe(true);

    // The fresh thread carries the request, the whole must-stay-fixed list and every current finding.
    const brief = launch.messages[0]!;
    expect(brief).toContain("Set x to the right value.");
    expect(brief).toContain(MUST_STAY_FIXED);
    for (const id of ["R1B1", "R1B2", "R2B1", "R2B2"]) expect(brief).toContain(`[${id}]`);
    expect(brief).toContain("### Every finding from this review round");
    expect(brief).toContain("[R3B1] (blocker, r3-b1) app.py:1: Round 3 blocker 1");

    // The journal says which model ran each fix turn.
    expect(r.reviewFixStarts.map((e) => [e.attempt, e.fixRole, e.model])).toEqual([
      [1, "builder", "gemini-4-neon"],
      [2, "builder", "gemini-4-neon"],
      [3, "fix_builder", "claude-opus-5-5"],
    ]);
    expect(r.reviewFixDone.map((e) => [e.fixRole, e.provider, e.model])).toEqual([
      ["builder", "antigravity", "gemini-4-neon"],
      ["builder", "antigravity", "gemini-4-neon"],
      ["fix_builder", "claudeAgent", "claude-opus-5-5"],
    ]);
    expect(r.reviewFixDone[2]!.threadId).toBe(launch.threadId);

    // The builder's thread stays the builder's for later turns.
    expect(r.final.build?.threadId).toBe(r.buildThread!.threadId);
  }, 30_000);

  test("a lock without fix_builder keeps every review fix turn on the builder's thread", async () => {
    const r = await runFourRoundReview("no-fix-builder", false);
    expect(r.final.status).toBe("completed");
    expect(r.fixLaunches).toHaveLength(0);
    expect(r.fixSends).toHaveLength(3);
    expect(r.reviewFixStarts.map((e) => e.model)).toEqual(["gemini-4-neon", "gemini-4-neon", "gemini-4-neon"]);
  }, 30_000);
});

describe("fix_builder lock role", () => {
  test("is optional: a lock without it still loads", () => {
    const verdict = validateLockFile(JSON.parse(lockJson(false)));
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.lock.roles.fix_builder).toBeUndefined();
  });

  test("the shipped lock pins Claude Opus 5.5 via T3", () => {
    const verdict = validateLockFile(rawDefaultLock());
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.lock.roles.fix_builder?.provider).toBe("claudeAgent");
    expect(verdict.lock.roles.fix_builder?.model).toBe("claude-opus-5-5");
  });

  test("must not share a family with the reviewer or the integrity judge", () => {
    const raw = rawDefaultLock();
    const sol = raw.roles.reviewer as Record<string, unknown>;
    const verdict = validateLockFile({ ...raw, roles: { ...raw.roles, fix_builder: sol } });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.errors).toContain("Cross-family violation: reviewer and fix_builder share family 'openai'.");
    expect(verdict.errors).toContain("Cross-family violation: integrity_judge and fix_builder share family 'openai'.");
  });
});
