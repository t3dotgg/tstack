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

describe("fix_builder: review fix turns from round 2 on run on a stronger model", () => {
  test("validates optional fix_builder lock role, launches round 2+ review fixes on fix_builder, and keeps locks without it on builder", async () => {
    expect(FIX_BUILDER_FROM_ROUND).toBe(2);

    // Optional lock validation: absent, shipped Claude Opus 5.5 default, and cross-family rejection.
    const withoutRole = validateLockFile(JSON.parse(lockJson(false)));
    expect(withoutRole.ok).toBe(true);
    if (withoutRole.ok) expect(withoutRole.lock.roles.fix_builder).toBeUndefined();

    const shipped = validateLockFile(rawDefaultLock());
    expect(shipped.ok).toBe(true);
    if (!shipped.ok) return;
    expect(shipped.lock.roles.fix_builder?.provider).toBe("claudeAgent");
    expect(shipped.lock.roles.fix_builder?.model).toBe("claude-opus-5-5");

    const raw = rawDefaultLock();
    const sol = raw.roles.reviewer as Record<string, unknown>;
    const sameFamily = validateLockFile({ ...raw, roles: { ...raw.roles, fix_builder: sol } });
    expect(sameFamily.ok).toBe(false);
    if (sameFamily.ok) return;
    expect(sameFamily.errors).toContain("Cross-family violation: reviewer and fix_builder share family 'openai'.");
    expect(sameFamily.errors).toContain("Cross-family violation: integrity_judge and fix_builder share family 'openai'.");

    // With fix_builder: round 1 stays on the builder; rounds 2 and 3 launch fresh threads on Claude Opus 5.5.
    const r = await runFourRoundReview("fix-builder-round-2", true);
    expect(r.final.status).toBe("completed");
    expect(r.fixLaunches).toHaveLength(2);
    const [launch2, launch3] = r.fixLaunches;
    expect(launch2!.providerInstanceId).toBe("claudeAgent");
    expect(launch2!.model).toBe("claude-opus-5-5");
    expect(launch2!.clientRequestId).toContain(":fix:review:round-2:");
    expect(launch3!.providerInstanceId).toBe("claudeAgent");
    expect(launch3!.model).toBe("claude-opus-5-5");
    expect(launch3!.clientRequestId).toContain(":fix:review:round-3:");
    expect(r.fixSends.map((c) => String(c.args.clientRequestId))).toEqual([
      expect.stringContaining(":fix:review:round-1:"),
    ]);
    expect(r.fixSends.every((c) => c.args.threadId === r.buildThread!.threadId)).toBe(true);

    // Each fresh thread carries the request, exact ordered current findings inside their section, and exact must-stay-fixed list.
    const extractSectionLines = (text: string, heading: string): string[] => {
      const start = text.indexOf(heading);
      expect(start).toBeGreaterThan(-1);
      const after = text.slice(start + heading.length).replace(/^\r?\n/u, "");
      const end = after.indexOf("\n\n");
      const block = end === -1 ? after : after.slice(0, end);
      return block.split(/\r?\n/u).filter(Boolean);
    };

    const brief2 = launch2!.messages[0]!;
    expect(brief2).toContain("Set x to the right value.");
    expect(extractSectionLines(brief2, "### Every finding from this review round")).toEqual([
      "- [R2B1] (blocker, r2-b1) app.py:1: Round 2 blocker 1",
      "- [R2B2] (blocker, r2-b2) app.py:1: Round 2 blocker 2",
    ]);
    expect(extractSectionLines(brief2, MUST_STAY_FIXED)).toEqual([
      "- round 1 [R1B1] (blocker) app.py:1: Round 1 blocker 1",
      "- round 1 [R1B2] (blocker) app.py:1: Round 1 blocker 2",
    ]);

    const brief3 = launch3!.messages[0]!;
    expect(brief3).toContain("Set x to the right value.");
    expect(extractSectionLines(brief3, "### Every finding from this review round")).toEqual([
      "- [R3B1] (blocker, r3-b1) app.py:1: Round 3 blocker 1",
    ]);
    expect(extractSectionLines(brief3, MUST_STAY_FIXED)).toEqual([
      "- round 1 [R1B1] (blocker) app.py:1: Round 1 blocker 1",
      "- round 1 [R1B2] (blocker) app.py:1: Round 1 blocker 2",
      "- round 2 [R2B1] (blocker) app.py:1: Round 2 blocker 1",
      "- round 2 [R2B2] (blocker) app.py:1: Round 2 blocker 2",
    ]);

    // The journal says which model ran each fix turn.
    expect(r.reviewFixStarts.map((e) => [e.attempt, e.fixRole, e.model])).toEqual([
      [1, "builder", "gemini-4-neon"],
      [2, "fix_builder", "claude-opus-5-5"],
      [3, "fix_builder", "claude-opus-5-5"],
    ]);
    expect(r.reviewFixDone.map((e) => [e.fixRole, e.provider, e.model])).toEqual([
      ["builder", "antigravity", "gemini-4-neon"],
      ["fix_builder", "claudeAgent", "claude-opus-5-5"],
      ["fix_builder", "claudeAgent", "claude-opus-5-5"],
    ]);
    expect(r.reviewFixDone[1]!.threadId).toBe(launch2!.threadId);
    expect(r.reviewFixDone[2]!.threadId).toBe(launch3!.threadId);

    // The builder's thread stays the builder's for later turns.
    expect(r.final.build?.threadId).toBe(r.buildThread!.threadId);

    // Without fix_builder: every review fix turn stays on the builder's original thread across all three rounds.
    const rNoFix = await runFourRoundReview("no-fix-builder", false);
    expect(rNoFix.final.status).toBe("completed");
    expect(rNoFix.fixLaunches).toHaveLength(0);
    expect(rNoFix.fixSends.map((c) => [c.args.threadId, String(c.args.clientRequestId)])).toEqual([
      [rNoFix.buildThread!.threadId, expect.stringContaining(":fix:review:round-1:")],
      [rNoFix.buildThread!.threadId, expect.stringContaining(":fix:review:round-2:")],
      [rNoFix.buildThread!.threadId, expect.stringContaining(":fix:review:round-3:")],
    ]);
    expect(rNoFix.reviewFixStarts.map((e) => e.model)).toEqual(["gemini-4-neon", "gemini-4-neon", "gemini-4-neon"]);
  }, 60_000);
});
