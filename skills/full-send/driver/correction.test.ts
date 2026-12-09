import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCorrectionLoopBrief,
  detectCorrectionCandidates,
  resolveCorrectionLoopPaths,
  validateCorrectionLoopOutput,
} from "./correction.ts";
import { getRunStatus, initializeRun } from "./driver.ts";
import {
  appendJournalEvent,
  type CorrectionCandidate,
  type JournalStage,
  PipelineInvariantError,
  replayJournal,
  resolveRunPaths,
} from "./journal.ts";
import type { CorrectionRunnerContext } from "./pipeline_stages/correction.ts";
import { buildRunReport, formatRunReportMarkdown } from "./report.ts";
import {
  approveReviewOut,
  noContractKeyOut,
  passingProofRunner,
  skippedSweepRunner,
  withPipelineScenario,
} from "./test_helpers/pipeline_scenario.ts";

const SHA_BASE = "1111111111111111111111111111111111111111";
const SHA_HEAD = "2222222222222222222222222222222222222222";
const SHA_MERGE = "3333333333333333333333333333333333333333";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initTempGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
  Bun.spawnSync(["git", "add", "README.md"], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-q", "-m", "init"], { cwd: dir });
  return Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString("utf8").trim();
}

function seedMergedRunJournal(opts: {
  readonly stateDir: string;
  readonly repoRoot: string;
  readonly repoSlug: string;
  readonly runId: string;
  readonly baseSha: string;
  readonly prNumber?: number;
  readonly createdAt?: string;
  readonly markCorrectionComplete?: boolean;
  readonly markCompleted?: boolean;
}): string {
  const init = initializeRun({
    requestBytes: Buffer.from(`Request for ${opts.runId}\n`, "utf8"),
    repoRoot: opts.repoRoot,
    repoSlug: opts.repoSlug,
    baseSha: opts.baseSha,
    baseBranch: "main",
    stateDir: opts.stateDir,
    runId: opts.runId,
  });
  const jp = init.runPaths.journalPath;
  const prNumber = opts.prNumber ?? 42;
  const prUrl = `https://github.com/${opts.repoSlug}/pull/${prNumber}`;

  const stagesBeforeCorrection: JournalStage[] = [
    "intake",
    "issue",
    "preflight",
    "split",
    "key",
    "build",
    "proof",
    "grade",
    "sweep",
    "integrity",
    "review",
    "pr",
    "ci_wait",
    "merge",
  ];
  for (const stage of stagesBeforeCorrection) {
    appendJournalEvent(jp, {
      runId: opts.runId,
      type: "transition_completed",
      stage,
      transitionId: `${opts.runId}:${stage}:completed`,
      payload: {},
      ...(opts.createdAt ? { ts: opts.createdAt } : {}),
    });
  }
  appendJournalEvent(jp, {
    runId: opts.runId,
    type: "key_stage_decided",
    stage: "key",
    transitionId: `${opts.runId}:key:decided`,
    payload: {
      decision: "skipped_no_contract",
      baseSha: opts.baseSha,
      requestSha256: init.requestSha256,
      keyWriterA: {
        role: "key_writer_a",
        provider: "codex",
        model: "gpt-6.1-sol",
        family: "openai",
        briefId: "brief-a",
        briefSha256: "a".repeat(64),
        status: "no_contract",
        oracleCommand: null,
        rules: [],
        reason: "No contract",
      },
      keyWriterB: {
        role: "key_writer_b",
        provider: "antigravity",
        model: "gemini-4-neon",
        family: "google",
        briefId: "brief-b",
        briefSha256: "b".repeat(64),
        status: "no_contract",
        oracleCommand: null,
        rules: [],
        reason: "No contract",
      },
    },
    ...(opts.createdAt ? { ts: opts.createdAt } : {}),
  });
  appendJournalEvent(jp, {
    runId: opts.runId,
    type: "build_completed",
    stage: "build",
    transitionId: `${opts.runId}:build:completed`,
    payload: {
      headSha: SHA_HEAD,
      branch: `feat/${opts.runId}`,
      baseBranch: "main",
      claims: [],
    },
    ...(opts.createdAt ? { ts: opts.createdAt } : {}),
  });
  appendJournalEvent(jp, {
    runId: opts.runId,
    type: "review_loop_approved",
    stage: "review",
    transitionId: `${opts.runId}:review:approved`,
    payload: {
      round: 1,
      headSha: SHA_HEAD,
      briefSha256: "c".repeat(64),
    },
    ...(opts.createdAt ? { ts: opts.createdAt } : {}),
  });
  appendJournalEvent(jp, {
    runId: opts.runId,
    type: "pr_recorded",
    stage: "pr",
    transitionId: `${opts.runId}:pr:recorded`,
    payload: {
      number: prNumber,
      url: prUrl,
      headSha: SHA_HEAD,
      branch: `feat/${opts.runId}`,
      baseBranch: "main",
      title: `PR for ${opts.runId}`,
      decisionsCount: 0,
    },
    ...(opts.createdAt ? { ts: opts.createdAt } : {}),
  });
  appendJournalEvent(jp, {
    runId: opts.runId,
    type: "merge_recorded",
    stage: "merge",
    transitionId: `${opts.runId}:merge:recorded`,
    payload: {
      prNumber,
      prUrl,
      headSha: SHA_HEAD,
      mergeCommitSha: SHA_MERGE,
      method: "merge",
      alreadyMerged: false,
    },
    ...(opts.createdAt ? { ts: opts.createdAt } : {}),
  });
  if (opts.markCorrectionComplete) {
    appendJournalEvent(jp, {
      runId: opts.runId,
      type: "transition_completed",
      stage: "correction",
      transitionId: `${opts.runId}:correction:completed`,
      payload: {},
      ...(opts.createdAt ? { ts: opts.createdAt } : {}),
    });
  }
  if (opts.markCompleted) {
    appendJournalEvent(jp, {
      runId: opts.runId,
      type: "run_completed",
      stage: "report",
      transitionId: `${opts.runId}:complete`,
      payload: { completedStages: [...stagesBeforeCorrection, "correction", "report"] },
      ...(opts.createdAt ? { ts: opts.createdAt } : {}),
    });
  }
  return jp;
}

function appendReviewFindings(
  journalPath: string,
  runId: string,
  round: number,
  findings: ReadonlyArray<{
    readonly id: string;
    readonly category: string;
    readonly severity?: "blocker" | "should" | "nit";
    readonly in_scope?: boolean;
    readonly summary?: string;
  }>,
): void {
  appendJournalEvent(journalPath, {
    runId,
    type: "review_round_completed",
    stage: "review",
    transitionId: `${runId}:review:r${round}:done`,
    payload: {
      round,
      baseSha: SHA_BASE,
      headSha: SHA_HEAD,
      verdict: "CHANGES",
      findings: findings.map((f) => ({
        id: f.id,
        severity: f.severity ?? "blocker",
        category: f.category,
        file: "src/app.ts",
        line: 10,
        summary: f.summary ?? `Issue in ${f.category}`,
        claim_challenged: null,
        ...(f.in_scope !== undefined ? { in_scope: f.in_scope } : {}),
      })),
    },
  });
}

function appendIntegrityRulings(
  journalPath: string,
  runId: string,
  attempt: number,
  rulings: ReadonlyArray<{
    readonly flagId: string;
    readonly ruling: "KEEP" | "REPLACE" | "REVERT";
    readonly originalRuling?: "REPLACE" | "REVERT";
    readonly rule?: "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8";
    readonly category: string;
    readonly reason: string;
  }>,
): void {
  appendJournalEvent(journalPath, {
    runId,
    type: "integrity_recorded",
    stage: "integrity",
    transitionId: `${runId}:integrity:${attempt}`,
    payload: {
      attempt,
      headSha: SHA_HEAD,
      baseSha: SHA_BASE,
      status: rulings.some((r) => r.ruling === "REPLACE" || r.ruling === "REVERT") ? "changes_required" : "passed",
      flags: rulings.map((r) => r.flagId),
      rulings: rulings.map((r) => ({
        flagId: r.flagId,
        ruling: r.ruling,
        ...(r.originalRuling ? { originalRuling: r.originalRuling } : {}),
        ...(r.rule ? { rule: r.rule } : {}),
        category: r.category,
        reason: r.reason,
      })),
      cachedFlagIds: [],
      judgedFlagIds: rulings.map((r) => r.flagId),
      judgeModel: "gpt-6.1-sol",
    },
  });
}

describe("Outer Loop Step 1: repeated-mistake detection, validation, and post-merge correction-loop handoff", () => {
  test("detects REVERT and >=3 same-category findings, deduplicates across overlapping runs, validates output, and hands off post-merge with crash-resume and failure resilience", async () => {
    // 1. Detects integrity REVERT rulings and repeated same-category findings across runs while excluding dismissed, out-of-scope, and other-repo runs
    (() => {
    const tmp = makeTempDir("fs-corr-detect-");
    try {
      const repoRoot = join(tmp, "repo");
      const baseSha = initTempGitRepo(repoRoot);
      const stateDir = join(tmp, "state");

      // Prior run 1 (same repo): 2 findings in `raw-timer`, 1 out-of-scope finding, 1 dismissed finding
      const jp1 = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/app",
        runId: "fs-20261201-000001-aaaa1111",
        baseSha,
        prNumber: 10,
        markCorrectionComplete: true,
        markCompleted: true,
      });
      appendReviewFindings(jp1, "fs-20261201-000001-aaaa1111", 1, [
        { id: "F1", category: "raw-timer", summary: "Used setTimeout to wait for render" },
        { id: "F2", category: "raw-timer", summary: "Used sleep(50) in worker" },
        { id: "F3", category: "ignored-out-of-scope", in_scope: false },
        { id: "F4", category: "dismissed-cat" },
      ]);
      // Dismiss F4 via arbiter
      appendJournalEvent(jp1, {
        runId: "fs-20261201-000001-aaaa1111",
        type: "arbiter_ruling_recorded",
        stage: "arbiter",
        transitionId: "fs-20261201-000001-aaaa1111:arbiter:F4",
        payload: {
          round: 1,
          headSha: SHA_HEAD,
          findingId: "F4",
          findingKey: "key-f4",
          finding: {
            id: "F4",
            severity: "blocker",
            category: "dismissed-cat",
            file: "src/app.ts",
            line: 10,
            summary: "False positive",
            claim_challenged: null,
          },
          builderReason: "Intentional",
          arbiterProvider: "claudeAgent",
          arbiterModel: "claude-fable-5-2",
          arbiterFamily: "anthropic",
          builderFamily: "google",
          reviewerFamily: "openai",
          briefId: "b1",
          briefSha256: "abc",
          clientRequestId: "cid-1",
          ruling: "dismiss",
          agreesWith: "builder",
          precedentEstablishesReading: false,
          precedentCited: null,
          reversible: true,
          decision: "Dismissed",
          reason: "Valid",
          outcome: "dismissed",
        },
      });

      // Prior run in a DIFFERENT repo: should not be counted
      const jpOther = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/other-repo",
        runId: "fs-20261201-000002-bbbb2222",
        baseSha,
        prNumber: 99,
        markCorrectionComplete: true,
        markCompleted: true,
      });
      appendReviewFindings(jpOther, "fs-20261201-000002-bbbb2222", 1, [
        { id: "O1", category: "other-only" },
        { id: "O2", category: "other-only" },
      ]);

      // Corrupt sibling run directory: should be skipped defensively
      const corruptDir = join(stateDir, "runs", "fs-20261201-000003-corrupt");
      mkdirSync(corruptDir, { recursive: true });
      writeFileSync(join(corruptDir, "journal.jsonl"), "{not valid json\n", "utf8");

      // Current run (same repo): 1 more `raw-timer` finding (total = 3!) + 1 integrity REVERT
      const jpCurr = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/app",
        runId: "fs-20261202-000001-cccc3333",
        baseSha,
        prNumber: 11,
      });
      appendReviewFindings(jpCurr, "fs-20261202-000001-cccc3333", 1, [
        { id: "F5", category: "Raw Timer", summary: "Another raw setTimeout in test helper" },
        { id: "F6", category: "other-only", summary: "Only 1 in this repo" },
        { id: "F7", category: "dismissed-cat", summary: "Only 1 undismissed" },
        { id: "F8", category: "missing-general-rule", summary: "Meta-category excluded" },
      ]);
      appendIntegrityRulings(jpCurr, "fs-20261202-000001-cccc3333", 1, [
        {
          flagId: "T-deadbeef",
          ruling: "REVERT",
          rule: "R1",
          category: "weakened-assertion",
          reason: "Changed exact equality assertion to truthy check",
        },
      ]);

      const state = replayJournal(jpCurr).state;
      const detected = detectCorrectionCandidates({ state, stateDir });

      expect(detected.scannedPriorRuns).toBe(1);
      expect(detected.candidates.map((c) => c.key)).toEqual([
        "revert:weakened-assertion",
        "category:raw-timer",
      ]);

      const revertCand = detected.candidates[0]!;
      expect(revertCand.trigger).toBe("integrity_revert");
      expect(revertCand.count).toBe(1);
      expect(revertCand.prNumbers).toEqual([11]);
      expect(revertCand.evidence[0]?.flagId).toBe("T-deadbeef");
      expect(revertCand.evidence[0]?.rule).toBe("R1");

      const catCand = detected.candidates[1]!;
      expect(catCand.trigger).toBe("repeated_category");
      expect(catCand.count).toBe(3);
      expect(catCand.runIds).toEqual([
        "fs-20261201-000001-aaaa1111",
        "fs-20261202-000001-cccc3333",
      ]);
      expect(catCand.prNumbers).toEqual([10, 11]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();

    // 2. Dedupes against prior routed correction-loop runs and enforces per-run candidate cap
    (() => {
    const tmp = makeTempDir("fs-corr-dedupe-");
    try {
      const repoRoot = join(tmp, "repo");
      const baseSha = initTempGitRepo(repoRoot);
      const stateDir = join(tmp, "state");

      // Prior run already routed `category:float-money` and opened PR for `revert:weakened-assertion`
      const jp1 = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/app",
        runId: "fs-20261201-000001-aaaa1111",
        baseSha,
        prNumber: 1,
        markCorrectionComplete: true,
        markCompleted: true,
      });
      appendReviewFindings(jp1, "fs-20261201-000001-aaaa1111", 1, [
        { id: "F1", category: "float-money" },
        { id: "F2", category: "float-money" },
        { id: "F3", category: "float-money" },
      ]);
      appendJournalEvent(jp1, {
        runId: "fs-20261201-000001-aaaa1111",
        type: "correction_loop_recorded",
        stage: "correction",
        transitionId: "fs-20261201-000001-aaaa1111:correction:recorded",
        payload: {
          status: "routed",
          candidates: [],
          results: [
            {
              candidate_key: "category:float-money",
              action: "pr_opened",
              scope: "universal",
              rule_id: "no-float-money",
              pr_url: null,
              bstack_pr_url: "https://github.com/BrettHamlin/b-stack/pull/50",
              reason: "Opened universal rule PR.",
            },
            {
              candidate_key: "revert:weakened-assertion",
              action: "pr_opened",
              scope: "project",
              rule_id: "no-weakened-assertion",
              pr_url: "https://github.com/owner/app/pull/2",
              bstack_pr_url: null,
              reason: "Opened project rule PR.",
            },
          ],
          dedupedKeys: [],
          cappedKeys: [],
          scannedPriorRuns: 0,
        },
      });

      // Current run: 1 more `float-money` (should NOT re-trigger since window reset after jp1!),
      // 1 `revert:weakened-assertion` (should be deduped!),
      // plus 2 brand-new categories hitting threshold 3 -> cap=1 should keep top 1 and record 1 capped.
      const jp2 = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/app",
        runId: "fs-20261202-000001-bbbb2222",
        baseSha,
        prNumber: 3,
      });
      appendReviewFindings(jp2, "fs-20261202-000001-bbbb2222", 1, [
        { id: "C1", category: "float-money" },
        { id: "A1", category: "alpha-bug" },
        { id: "A2", category: "alpha-bug" },
        { id: "A3", category: "alpha-bug" },
        { id: "A4", category: "alpha-bug" },
        { id: "B1", category: "beta-bug" },
        { id: "B2", category: "beta-bug" },
        { id: "B3", category: "beta-bug" },
      ]);
      appendIntegrityRulings(jp2, "fs-20261202-000001-bbbb2222", 1, [
        {
          flagId: "T-1",
          ruling: "REVERT",
          category: "weakened-assertion",
          reason: "Relaxed assertion",
        },
      ]);

      const detected = detectCorrectionCandidates({
        state: replayJournal(jp2).state,
        stateDir,
        maxCandidates: 1,
      });

      expect(detected.dedupedKeys).toEqual(["revert:weakened-assertion"]);
      expect(detected.candidates.map((c) => c.key)).toEqual(["category:alpha-bug"]);
      expect(detected.cappedKeys).toEqual(["category:beta-bug"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();

    // 3. Validates correction-loop output strictly and rejects merged PR URLs or missing candidate keys
    (() => {
    const mergedUrl = "https://github.com/owner/app/pull/42";
    const ok = validateCorrectionLoopOutput(
      {
        results: [
          {
            candidate_key: "revert:weakened-assertion",
            action: "pr_opened",
            scope: "project",
            rule_id: "no-weakened-assertion",
            pr_url: "https://github.com/owner/app/pull/43",
            bstack_pr_url: null,
            reason: "Added lint check in project repo.",
          },
        ],
        summary: "Routed 1 candidate.",
      },
      ["revert:weakened-assertion"],
      mergedUrl,
    );
    expect(ok.ok).toBe(true);

    const badMerged = validateCorrectionLoopOutput(
      {
        results: [
          {
            candidate_key: "revert:weakened-assertion",
            action: "pr_opened",
            scope: "project",
            rule_id: null,
            pr_url: mergedUrl,
            bstack_pr_url: null,
            reason: "Tried to reuse merged PR",
          },
        ],
        summary: "Bad.",
      },
      ["revert:weakened-assertion"],
      mergedUrl,
    );
    expect(badMerged.ok).toBe(false);
    if (!badMerged.ok) {
      expect(badMerged.errors.some((e) => e.includes("already-merged PR"))).toBe(true);
    }

    // Trailing slashes, query strings, fragments, subpaths, and host/repo case variants of the merged PR must also be rejected
    for (const disguised of [
      "https://github.com/owner/app/pull/42/",
      "https://github.com/owner/app/pull/42?w=1",
      "https://github.com/owner/app/pull/42#issuecomment-999",
      "https://github.com/OWNER/APP/pull/42/files",
    ]) {
      const check = validateCorrectionLoopOutput(
        {
          results: [
            {
              candidate_key: "revert:weakened-assertion",
              action: "pr_opened",
              scope: "project",
              rule_id: null,
              pr_url: disguised,
              bstack_pr_url: null,
              reason: "Disguised merged PR URL",
            },
          ],
          summary: "Bad.",
        },
        ["revert:weakened-assertion"],
        mergedUrl,
      );
      expect(check.ok).toBe(false);
    }

    const missingKey = validateCorrectionLoopOutput(
      { results: [], summary: "Empty." },
      ["revert:weakened-assertion"],
      mergedUrl,
    );
    expect(missingKey.ok).toBe(false);

    const brief = buildCorrectionLoopBrief({
      runId: "fs-test",
      repoRoot: "/tmp/repo",
      repoSlug: "owner/app",
      mergedPrNumber: 42,
      mergedPrUrl: mergedUrl,
      mergeCommitSha: SHA_MERGE,
      candidates: [
        {
          key: "revert:weakened-assertion",
          trigger: "integrity_revert",
          category: "weakened-assertion",
          count: 1,
          runIds: ["fs-test"],
          prNumbers: [42],
          evidence: [],
        },
      ],
      paths: { skillPath: "/tmp/b-stack/skills/correction-loop/SKILL.md", bstackRepoRoot: "/tmp/b-stack" },
    });
    expect(brief).toContain("Merge NONE of these PRs");
    expect(brief).toContain("revert:weakened-assertion");
    expect(brief).toContain("/tmp/b-stack/skills/correction-loop/SKILL.md");

    const resolved = resolveCorrectionLoopPaths("/tmp/nonexistent", {
      TSTACK_CORRECTION_LOOP_SKILL: "/tmp/does-not-exist",
      BSTACK_REPO_ROOT: "/tmp/does-not-exist",
      HOME: "/tmp/does-not-exist",
    });
    expect(resolved.skillPath).toBeUndefined();
    })();

    // 4. runPipeline post-merge correction stage skips with zero runner calls on clean runs
    await (async () => {
    const tmp = makeTempDir("fs-corr-clean-");
    try {
      let baseShaRef = "";
      let headShaRef = "";
      await withPipelineScenario(
        tmp,
        "clean",
        {
          branch: "feat/clean",
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
                return noContractKeyOut();
              }
              if (title.includes("reviewer")) {
                return approveReviewOut(baseShaRef, headShaRef);
              }
              return undefined;
            },
          },
        },
        async (s) => {
          baseShaRef = s.baseSha;
          headShaRef = s.commit("app.ts", "export const answer = 42;\n", "feat");
          s.initRun();

          let runnerCalls = 0;
          const finalState = await s.run({
            buildRunner: () => ({ headSha: headShaRef, branch: "feat/clean", baseBranch: "main", claims: [] }),
            proofRunner: passingProofRunner(),
            sweepRunner: skippedSweepRunner(),
            gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
            correctionRunner: async () => {
              runnerCalls += 1;
              return { output: { results: [], summary: "should not run" } };
            },
          });

          expect(runnerCalls).toBe(0);
          expect(finalState.runStopped).toBeUndefined();
          expect(finalState.status).toBe("completed");
          expect(finalState.completedStages).toContain("correction");
          expect(finalState.completedStages).toContain("report");
          expect(finalState.correctionLoop?.status).toBe("skipped_no_candidates");
          expect(finalState.correctionLoop?.candidates).toEqual([]);
        },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();

    // 5. runPipeline automatically hands off REVERT candidate post-merge, survives crash-resume, and renders in report and status
    await (async () => {
    const tmp = makeTempDir("fs-corr-handoff-");
    try {
      let baseShaRef = "";
      let head1 = "";
      let head2 = "";
      await withPipelineScenario(
        tmp,
        "revert",
        {
          branch: "feat/revert",
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
                return noContractKeyOut();
              }
              if (title.includes("integrity_judge")) {
                return {
                  verdict: "CHANGES",
                  rulings: [
                    {
                      flag_id: "T-12345678",
                      ruling: "REVERT",
                      rule: "R1",
                      category: "weakened-assertion",
                      reason: "Replaced exact check with loose check",
                      alternative: "Restore exact equality check",
                    },
                  ],
                };
              }
              if (title.includes("reviewer")) {
                return approveReviewOut(baseShaRef, head2);
              }
              return undefined;
            },
          },
        },
        async (s) => {
          baseShaRef = s.baseSha;
          head1 = s.commit("app.ts", "export const answer = 42;\n", "feat 1");
          head2 = head1;
          s.initRun();
          let integrityCalls = 0;

          const sharedOpts = {
            buildRunner: () => ({ headSha: head1, branch: "feat/revert", baseBranch: "main", claims: [] }),
            fixRunner: () => {
              head2 = s.commit("app.ts", "export const answer = 42; // fixed\n", "fix integrity");
              return { headSha: head2, branch: "feat/revert", claims: [] };
            },
            proofRunner: passingProofRunner(),
            sweepRunner: skippedSweepRunner(),
            integrityScanner: () => {
              integrityCalls += 1;
              if (integrityCalls === 1) {
                return {
                  flags: [
                    {
                      id: "T-12345678",
                      rule: "R1",
                      file: "app.test.ts",
                      line: 5,
                      kind: "assertion_weakened",
                      summary: "Weakened assertion to truthy check",
                      snippet: "expect(x).toBeTruthy()",
                    },
                  ],
                  rawJson: "{}",
                };
              }
              return { flags: [], rawJson: "{}" };
            },
            gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          };

          // 1. Run through merge, then simulate crash at before_stage:correction
          let crashed = false;
          try {
            await s.run({
              ...sharedOpts,
              onCheckpoint: (point) => {
                if (point === "before_stage:correction") {
                  crashed = true;
                  throw new Error("simulated crash before correction");
                }
              },
            });
          } catch (err) {
            expect(err instanceof Error && err.message).toBe("simulated crash before correction");
          }
          expect(crashed).toBe(true);

          // 2. Resume with correctionRunner -> hands off automatically and completes
          let capturedCtx: CorrectionRunnerContext | undefined;
          let runnerCalls = 0;
          const finalState = await s.run({
            ...sharedOpts,
            correctionRunner: async (c) => {
              runnerCalls += 1;
              capturedCtx = c;
              return {
                threadId: "thread-corr-1",
                threadRunId: "run-corr-1",
                output: {
                  results: c.candidates.map((cand: CorrectionCandidate) => ({
                    candidate_key: cand.key,
                    action: "pr_opened",
                    scope: "universal",
                    rule_id: "no-weakened-assertion",
                    pr_url: "https://github.com/BrettHamlin/tstack/pull/78",
                    bstack_pr_url: "https://github.com/BrettHamlin/b-stack/pull/91",
                    reason: "Added universal starter rule and project enforcement PR (both left unmerged for owner).",
                  })),
                  summary: "Opened unmerged universal + project rule PRs for 1 candidate.",
                },
              };
            },
          });

          expect(runnerCalls).toBe(1);
          expect(capturedCtx?.candidates.map((c) => c.key)).toEqual(["revert:weakened-assertion"]);
          expect(finalState.runStopped).toBeUndefined();
          expect(finalState.status).toBe("completed");
          expect(finalState.completedStages).toContain("correction");
          expect(finalState.correctionLoop?.status).toBe("routed");
          expect(finalState.correctionLoop?.results).toHaveLength(1);
          expect(finalState.correctionLoop?.threadId).toBe("thread-corr-1");

          // Re-running completed pipeline must NOT re-invoke correctionRunner
          await s.run({
            ...sharedOpts,
            correctionRunner: async () => {
              runnerCalls += 1;
              return { output: { results: [], summary: "dup" } };
            },
          });
          expect(runnerCalls).toBe(1);

          // Verify fullsend report (JSON + Markdown) and status surface correction loop details
          const report = buildRunReport(s.runId, s.stateDir);
          expect(report.stages.correctionLoop?.status).toBe("routed");
          expect(report.stages.correctionLoop?.results[0]?.bstack_pr_url).toBe(
            "https://github.com/BrettHamlin/b-stack/pull/91",
          );

          const md = formatRunReportMarkdown(report);
          expect(md).toContain("## Correction Loop");
          expect(md).toContain("revert:weakened-assertion");
          expect(md).toContain("https://github.com/BrettHamlin/tstack/pull/78");
          expect(md).toContain("https://github.com/BrettHamlin/b-stack/pull/91");

          const status = getRunStatus(s.runId, s.stateDir);
          expect(status.correctionStatus).toBe("routed");
          expect(status.correctionCandidatesCount).toBe(1);
          expect(status.correctionPrUrls).toEqual([
            "https://github.com/BrettHamlin/tstack/pull/78",
            "https://github.com/BrettHamlin/b-stack/pull/91",
          ]);

          // Sanity check journal file contains both events
          const replay = replayJournal(resolveRunPaths(s.stateDir, s.runId).journalPath);
          expect(replay.entries.some((e) => e.type === "correction_candidates_detected")).toBe(true);
          expect(replay.entries.some((e) => e.type === "correction_loop_recorded")).toBe(true);
        },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();

    // 6. correctionRunner failure after merge still completes the run and surfaces candidates + error in report
    await (async () => {
    const tmp = makeTempDir("fs-corr-fail-");
    try {
      let baseShaRef = "";
      let head1 = "";
      let head2 = "";
      let reviewCalls = 0;
      await withPipelineScenario(
        tmp,
        "fail",
        {
          branch: "feat/fail-corr",
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
                return noContractKeyOut();
              }
              if (title.includes("reviewer")) {
                reviewCalls += 1;
                if (reviewCalls === 1) {
                  return {
                    verdict: "CHANGES",
                    reviewed_base: baseShaRef,
                    reviewed_head: head1,
                    findings: [
                      { id: "F1", severity: "blocker", category: "raw-timer", file: "app.ts", line: 1, summary: "Timer 1", claim_challenged: null, in_scope: true },
                      { id: "F2", severity: "blocker", category: "raw-timer", file: "app.ts", line: 2, summary: "Timer 2", claim_challenged: null, in_scope: true },
                      { id: "F3", severity: "blocker", category: "raw-timer", file: "app.ts", line: 3, summary: "Timer 3", claim_challenged: null, in_scope: true },
                    ],
                  };
                }
                return approveReviewOut(baseShaRef, head2);
              }
              return undefined;
            },
          },
        },
        async (s) => {
          baseShaRef = s.baseSha;
          head1 = s.commit("app.ts", "export const answer = 42;\n", "feat 1");
          head2 = head1;
          s.initRun();

          const finalState = await s.run({
            buildRunner: () => ({ headSha: head1, branch: "feat/fail-corr", baseBranch: "main", claims: [] }),
            requestBuilderReply: ({ reviewOutput }) => ({
              responses: reviewOutput.findings.map((f) => ({ finding_id: f.id, action: "fix" as const, reason: "Fixed" })),
            }),
            fixRunner: () => {
              head2 = s.commit("app.ts", "export const answer = 42; // no timers\n", "fix timers");
              return { headSha: head2, branch: "feat/fail-corr", claims: [] };
            },
            proofRunner: passingProofRunner(),
            sweepRunner: skippedSweepRunner(),
            gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
            correctionRunner: async () => {
              throw new Error("b-stack toolchain unavailable on this host");
            },
          });

          expect(finalState.runStopped).toBeUndefined();
          expect(finalState.status).toBe("completed");
          expect(finalState.merge?.mergeCommitSha).toBe("b".repeat(40));
          expect(finalState.correctionLoop?.status).toBe("failed");
          expect(finalState.correctionLoop?.error).toContain("b-stack toolchain unavailable");
          expect(finalState.correctionLoop?.candidates.map((c) => c.key)).toEqual(["category:raw-timer"]);

          const md = formatRunReportMarkdown(buildRunReport(s.runId, s.stateDir));
          expect(md).toContain("## Correction Loop");
          expect(md).toContain("category:raw-timer");
          expect(md).toContain("b-stack toolchain unavailable");
        },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();

    // 7. default T3 correction-loop runner launches T3 thread, repairs invalid output, and records routed results
    await (async () => {
    const tmp = makeTempDir("fs-corr-t3-");
    try {
      let baseShaRef = "";
      let head1 = "";
      let head2 = "";
      let correctionTurns = 0;
      await withPipelineScenario(
        tmp,
        "t3-corr",
        {
          branch: "feat/t3-corr",
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
                return noContractKeyOut();
              }
              if (title.includes("integrity_judge")) {
                return {
                  verdict: "CHANGES",
                  rulings: [
                    {
                      flag_id: "T-abcdef01",
                      ruling: "REVERT",
                      rule: "R2",
                      category: "test-skip",
                      reason: "Added skip to failing test",
                      alternative: "Keep test enabled and fix code",
                    },
                  ],
                };
              }
              if (title.includes("reviewer")) {
                return approveReviewOut(baseShaRef, head2);
              }
              if (title.includes("correction-loop")) {
                correctionTurns += 1;
                if (correctionTurns === 1) {
                  // Invalid first submission (missing candidate_key) -> triggers repair turn
                  return { results: [], summary: "oops forgot candidate" };
                }
                return {
                  results: [
                    {
                      candidate_key: "revert:test-skip",
                      action: "listed_only",
                      scope: "none",
                      rule_id: null,
                      pr_url: null,
                      bstack_pr_url: null,
                      reason: "Listed for owner review; existing skip lint already tracks this.",
                    },
                  ],
                  summary: "Routed 1 candidate via T3 correction-loop thread.",
                };
              }
              return undefined;
            },
          },
        },
        async (s) => {
          baseShaRef = s.baseSha;
          head1 = s.commit("app.ts", "export const answer = 42;\n", "feat 1");
          head2 = head1;
          s.initRun();
          let integrityCalls = 0;

          const finalState = await s.run({
            buildRunner: () => ({ headSha: head1, branch: "feat/t3-corr", baseBranch: "main", claims: [] }),
            fixRunner: () => {
              head2 = s.commit("app.ts", "export const answer = 42; // fixed\n", "fix integrity");
              return { headSha: head2, branch: "feat/t3-corr", claims: [] };
            },
            proofRunner: passingProofRunner(),
            sweepRunner: skippedSweepRunner(),
            integrityScanner: () => {
              integrityCalls += 1;
              if (integrityCalls === 1) {
                return {
                  flags: [
                    {
                      id: "T-abcdef01",
                      rule: "R2",
                      file: "app.test.ts",
                      line: 3,
                      kind: "test_skipped",
                      summary: "Skipped failing test",
                      snippet: "test.skip(...)",
                    },
                  ],
                  rawJson: "{}",
                };
              }
              return { flags: [], rawJson: "{}" };
            },
            gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          });

          expect(finalState.runStopped).toBeUndefined();
          expect(finalState.status).toBe("completed");
          expect(correctionTurns).toBe(2);
          expect(finalState.correctionLoop?.status).toBe("routed");
          expect(finalState.correctionLoop?.threadId).toBeTruthy();
          expect(finalState.correctionLoop?.results[0]?.candidate_key).toBe("revert:test-skip");
          expect(finalState.correctionLoop?.results[0]?.action).toBe("listed_only");
        },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();

    // 8. Deduplicates consumed evidence across overlapping runs regardless of run creation order (including when active Run B itself reaches correction)
    (() => {
    const tmp = makeTempDir("fs-corr-overlap-");
    try {
      const repoRoot = join(tmp, "repo");
      const baseSha = initTempGitRepo(repoRoot);
      const stateDir = join(tmp, "state");

      // Run A starts BEFORE Run B, but routes AFTER consuming A's 1 finding + B's 2 findings
      const runA = "fs-20261201-000001-runA";
      const runB = "fs-20261201-000002-runB";
      const runC = "fs-20261201-000003-runC";

      const jpA = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/app",
        runId: runA,
        baseSha,
        prNumber: 1,
        createdAt: "2026-12-01T00:00:01.000Z",
        markCorrectionComplete: true,
        markCompleted: true,
      });
      appendReviewFindings(jpA, runA, 1, [{ id: "A1", category: "raw-timer" }]);
      appendJournalEvent(jpA, {
        runId: runA,
        type: "correction_loop_recorded",
        stage: "correction",
        transitionId: `${runA}:correction:recorded`,
        payload: {
          status: "routed",
          candidates: [
            {
              key: "category:raw-timer",
              trigger: "repeated_category",
              category: "raw-timer",
              count: 3,
              runIds: [runA, runB],
              prNumbers: [1, 2],
              evidence: [
                { runId: runA, prNumber: 1, source: "review", category: "raw-timer", summary: "t1" },
                { runId: runB, prNumber: 2, source: "review", category: "raw-timer", summary: "t2" },
                { runId: runB, prNumber: 2, source: "review", category: "raw-timer", summary: "t3" },
              ],
            },
          ],
          results: [
            {
              candidate_key: "category:raw-timer",
              action: "pr_opened",
              scope: "project",
              rule_id: "no-raw-timer",
              pr_url: "https://github.com/owner/app/pull/50",
              bstack_pr_url: null,
              reason: "Opened lint rule PR.",
            },
          ],
          dedupedKeys: [],
          cappedKeys: [],
          scannedPriorRuns: 1,
        },
      });

      const jpB = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/app",
        runId: runB,
        baseSha,
        prNumber: 2,
        createdAt: "2026-12-01T00:00:02.000Z",
        markCorrectionComplete: true,
        markCompleted: true,
      });
      appendReviewFindings(jpB, runB, 1, [
        { id: "B1", category: "raw-timer" },
        { id: "B2", category: "raw-timer" },
      ]);

      // Later Run C adds only 1 finding: B's findings were already consumed by A, so total eligible = 1 (< 3)
      const jpC = seedMergedRunJournal({
        stateDir,
        repoRoot,
        repoSlug: "owner/app",
        runId: runC,
        baseSha,
        prNumber: 3,
        createdAt: "2026-12-01T00:00:03.000Z",
      });
      appendReviewFindings(jpC, runC, 1, [{ id: "C1", category: "raw-timer" }]);

      // Run B itself reaching correction after Run A already consumed B's findings must NOT re-emit them
      const detectedForB = detectCorrectionCandidates({ state: replayJournal(jpB).state, stateDir });
      expect(detectedForB.candidates).toEqual([]);
      expect(detectedForB.dedupedKeys).toEqual(["category:raw-timer"]);

      const detected = detectCorrectionCandidates({ state: replayJournal(jpC).state, stateDir });
      expect(detected.candidates).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();

    // 9. Preserves terminal correction_loop_recorded outcome across crash before transition_completed and finalizes on PipelineInvariantError
    await (async () => {
    const tmp = makeTempDir("fs-corr-terminal-");
    try {
      let baseShaRef = "";
      let head1 = "";
      let head2 = "";
      await withPipelineScenario(
        tmp,
        "terminal-resume",
        {
          branch: "feat/terminal-resume",
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut();
              if (title.includes("integrity_judge")) {
                return {
                  verdict: "CHANGES",
                  rulings: [
                    {
                      flag_id: "T-99999999",
                      ruling: "REVERT",
                      rule: "R1",
                      category: "weakened-assertion",
                      reason: "Weakened check",
                      alternative: "Keep strict check",
                    },
                  ],
                };
              }
              if (title.includes("reviewer")) return approveReviewOut(baseShaRef, head2);
              return undefined;
            },
          },
        },
        async (s) => {
          baseShaRef = s.baseSha;
          head1 = s.commit("app.ts", "export const answer = 42;\n", "feat 1");
          head2 = head1;
          s.initRun();
          let integrityCalls = 0;

          const sharedOpts = {
            buildRunner: () => ({ headSha: head1, branch: "feat/terminal-resume", baseBranch: "main", claims: [] }),
            fixRunner: () => {
              head2 = s.commit("app.ts", "export const answer = 42; // fixed\n", "fix");
              return { headSha: head2, branch: "feat/terminal-resume", claims: [] };
            },
            proofRunner: passingProofRunner(),
            sweepRunner: skippedSweepRunner(),
            integrityScanner: () => {
              integrityCalls += 1;
              if (integrityCalls === 1) {
                return {
                  flags: [
                    {
                      id: "T-99999999",
                      rule: "R1",
                      file: "app.test.ts",
                      line: 2,
                      kind: "assertion_weakened",
                      summary: "Weakened assertion",
                      snippet: "expect(x).toBeTruthy()",
                    },
                  ],
                  rawJson: "{}",
                };
              }
              return { flags: [], rawJson: "{}" };
            },
            gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          };

          // Crash right before correction runs, then simulate a crash right AFTER correction_loop_recorded
          // (before transition_completed) by appending correction_loop_recorded directly.
          try {
            await s.run({
              ...sharedOpts,
              onCheckpoint: (point) => {
                if (point === "before_stage:correction") {
                  throw new Error("stop before correction");
                }
              },
            });
          } catch {
            // expected
          }

          const jp = resolveRunPaths(s.stateDir, s.runId).journalPath;
          appendJournalEvent(jp, {
            runId: s.runId,
            type: "correction_loop_recorded",
            stage: "correction",
            transitionId: `${s.runId}:correction:recorded`,
            payload: {
              status: "routed",
              candidates: [
                {
                  key: "revert:weakened-assertion",
                  trigger: "integrity_revert",
                  category: "weakened-assertion",
                  count: 1,
                  runIds: [s.runId],
                  prNumbers: [1],
                  evidence: [],
                },
              ],
              results: [
                {
                  candidate_key: "revert:weakened-assertion",
                  action: "pr_opened",
                  scope: "project",
                  rule_id: "no-weakened-assertion",
                  pr_url: "https://github.com/BrettHamlin/tstack/pull/43",
                  bstack_pr_url: null,
                  reason: "Preserved PR.",
                },
              ],
              dedupedKeys: [],
              cappedKeys: [],
              scannedPriorRuns: 0,
              summary: "Opened PR #43.",
            },
          });

          // Resume must preserve the recorded `routed` result and never invoke correctionRunner
          let runnerCalls = 0;
          const resumed = await s.run({
            ...sharedOpts,
            correctionRunner: async () => {
              runnerCalls += 1;
              return { output: { results: [], summary: "should not run" } };
            },
          });
          expect(runnerCalls).toBe(0);
          expect(resumed.status).toBe("completed");
          expect(resumed.completedStages).toContain("correction");
          expect(resumed.correctionLoop?.status).toBe("routed");
          expect(resumed.correctionLoop?.results[0]?.pr_url).toBe("https://github.com/BrettHamlin/tstack/pull/43");
        },
      );

      // Also verify PipelineInvariantError during correction preflight/execution still finalizes the merged run
      await withPipelineScenario(
        tmp,
        "invariant-finalize",
        {
          branch: "feat/invariant-finalize",
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut();
              if (title.includes("integrity_judge")) {
                return {
                  verdict: "CHANGES",
                  rulings: [
                    {
                      flag_id: "T-88888888",
                      ruling: "REVERT",
                      rule: "R1",
                      category: "weakened-assertion",
                      reason: "Weakened check",
                      alternative: "Keep strict check",
                    },
                  ],
                };
              }
              if (title.includes("reviewer")) return approveReviewOut(baseShaRef, head2);
              return undefined;
            },
          },
        },
        async (s) => {
          baseShaRef = s.baseSha;
          head1 = s.commit("app.ts", "export const answer = 42;\n", "feat 1");
          head2 = head1;
          s.initRun();
          let integrityCalls = 0;

          const finalState = await s.run({
            buildRunner: () => ({ headSha: head1, branch: "feat/invariant-finalize", baseBranch: "main", claims: [] }),
            fixRunner: () => {
              head2 = s.commit("app.ts", "export const answer = 42; // fixed\n", "fix");
              return { headSha: head2, branch: "feat/invariant-finalize", claims: [] };
            },
            proofRunner: passingProofRunner(),
            sweepRunner: skippedSweepRunner(),
            integrityScanner: () => {
              integrityCalls += 1;
              if (integrityCalls === 1) {
                return {
                  flags: [
                    {
                      id: "T-88888888",
                      rule: "R1",
                      file: "app.test.ts",
                      line: 2,
                      kind: "assertion_weakened",
                      summary: "Weakened assertion",
                      snippet: "expect(x).toBeTruthy()",
                    },
                  ],
                  rawJson: "{}",
                };
              }
              return { flags: [], rawJson: "{}" };
            },
            gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
            correctionRunner: async () => {
              throw new PipelineInvariantError("Pinned lock.json changed during correction preflight.");
            },
          });

          expect(finalState.status).toBe("completed");
          expect(finalState.completedStages).toContain("correction");
          expect(finalState.completedStages).toContain("report");
          expect(finalState.correctionLoop?.status).toBe("failed");
          expect(finalState.correctionLoop?.error).toContain("Pinned lock.json changed");
        },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    })();
  });
});
