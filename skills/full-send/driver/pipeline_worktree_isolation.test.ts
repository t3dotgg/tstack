import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeRun } from "./driver.ts";
import { startFakeT3Server } from "./fake_t3.ts";
import {
  acquireSharedCheckoutBuilderLock,
  canonicalizePath,
  parseJournalFile,
  SharedCheckoutBuilderLockError,
} from "./journal.ts";
import { defaultLockPath } from "./lock.ts";
import { defaultPushBranch, runPipeline, type PipelineOptions } from "./pipeline.ts";
import type { ReviewerFinding, ReviewerOutput } from "./schemas.ts";
import { fixAllReply } from "./test_helpers/stages_scenario.ts";
import {
  approveReviewOut,
  cleanIntegrityScanner,
  commitFile,
  FakePrClient,
  initGitRepo,
  InMemoryIssueFiler,
  makeFakeMergeRunner,
  noContractKeyOut,
  passingProofRunner,
  runGit,
  skippedSweepRunner,
} from "./test_helpers/pipeline_scenario.ts";

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "tstack-worktree-isolation-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function blockers(round: number, count: number): ReviewerFinding[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `R${round}B${i + 1}`,
    severity: "blocker" as const,
    category: `r${round}-b${i + 1}`,
    file: "app.ts",
    line: 1,
    summary: `Round ${round} blocker ${i + 1}`,
    claim_challenged: null,
  }));
}

function changes(base: string, head: string, findings: ReviewerFinding[]): ReviewerOutput {
  return {
    verdict: "CHANGES",
    reviewed_base: base,
    reviewed_head: head,
    findings,
  };
}

describe("full-send builder worktree isolation", () => {
  test("two concurrent full-send runs on the same repo isolate builders into distinct worktrees without colliding or mutating repoRoot", async () => {
    const caseDir = join(tmpDir, "concurrent-two-runs");
    const repoDir = join(caseDir, "repo");
    const bareRemoteDir = join(caseDir, "origin.git");
    const stateDir = join(caseDir, "state");
    const configPath = join(caseDir, "driver-config.json");
    const baseSha = initGitRepo(repoDir, { bareRemoteDir });

    const projectId = "proj-concurrent-sci";
    const headByRun = new Map<string, string>();
    const worktreeByRun = new Map<string, string>();
    const pushDirsByRun = new Map<string, string>();
    const mergeDirsByRun = new Map<string, string>();

    // Ensure both runs overlap during build by waiting for both launches to reach the handler.
    let buildsReached = 0;
    let releaseBuilds!: () => void;
    const bothBuildsReached = new Promise<void>((resolve) => {
      releaseBuilds = resolve;
    });

    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      materializeWorktrees: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return noContractKeyOut("Simple isolated change.");
        }
        if (title.startsWith("fullsend-build-")) {
          const runId = title.slice("fullsend-build-".length);
          const wt = typeof args.worktreePath === "string" ? args.worktreePath : "";
          expect(wt.length).toBeGreaterThan(0);
          expect(canonicalizePath(wt)).not.toBe(canonicalizePath(repoDir));
          worktreeByRun.set(runId, wt);

          const isRunA = runId.includes("run-a");
          const branch = isRunA ? "fix/room-change-palette-flash" : "fix/hdgfx-unoverridden-view-edges";
          const file = isRunA ? "palette.ts" : "edges.ts";
          runGit(["checkout", "-b", branch], wt);
          const headSha = commitFile(wt, file, `export const run = ${JSON.stringify(runId)};\n`, `commit ${runId}`);
          headByRun.set(runId, headSha);

          buildsReached += 1;
          if (buildsReached >= 2) releaseBuilds();
          return { claims: [`Implemented ${runId}`], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          const match = msg.match(/- Head commit: `([0-9a-f]{40})`/u);
          const reviewedHead = match?.[1] ?? baseSha;
          return approveReviewOut(baseSha, reviewedHead);
        }
        return {};
      },
    });
    fake.registerProject({ id: projectId, title: "sci-rs", workspaceRoot: repoDir });

    // Hold each build wait briefly until both builders have launched concurrently.
    fake.injectFault("t3_thread_wait", {
      kind: "on_call",
      remaining: 2,
      match: (_args, thread) => Boolean(thread?.title.startsWith("fullsend-build-")),
      handler: async () => {
        await Promise.race([bothBuildsReached, Bun.sleep(2000)]);
      },
    });

    try {
      const initA = initializeRun({
        runId: "fs-20261209-run-a",
        requestBytes: Buffer.from("Fix room change palette flash.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId,
        stateDir,
        mcpUrl: fake.mcpUrl,
        env: { ...process.env, T3CODE_THREAD_ID: "" },
      });
      const initB = initializeRun({
        runId: "fs-20261209-run-b",
        requestBytes: Buffer.from("Fix unoverridden view edges.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId,
        stateDir,
        mcpUrl: fake.mcpUrl,
        env: { ...process.env, T3CODE_THREAD_ID: "" },
      });

      const makeOpts = (runId: string, mergeSha: string): PipelineOptions => {
        const prClient = new FakePrClient();
        return {
          env: { ...process.env, FULLSEND_CONFIG_PATH: configPath },
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner: makeFakeMergeRunner(prClient, mergeSha, (input) => {
            mergeDirsByRun.set(runId, input.repoRoot);
          }),
          pushBranch: (pushCtx) => {
            pushDirsByRun.set(runId, pushCtx.repoRoot);
            defaultPushBranch(pushCtx);
          },
          proofRunner: passingProofRunner(),
          sweepRunner: skippedSweepRunner("no contract"),
          integrityScanner: cleanIntegrityScanner(),
          ciPollIntervalMs: 0,
        };
      };

      const [doneA, doneB] = await Promise.all([
        runPipeline(initA.runId, makeOpts(initA.runId, "a".repeat(40))),
        runPipeline(initB.runId, makeOpts(initB.runId, "b".repeat(40))),
      ]);

      expect(doneA.status).toBe("completed");
      expect(doneB.status).toBe("completed");
      expect(doneA.branch).toBe("fix/room-change-palette-flash");
      expect(doneB.branch).toBe("fix/hdgfx-unoverridden-view-edges");
      expect(doneA.headSha).toBe(headByRun.get(initA.runId));
      expect(doneB.headSha).toBe(headByRun.get(initB.runId));
      expect(doneA.headSha).not.toBe(doneB.headSha);

      // Both runs launched with worktree isolation from baseSha and recorded distinct worktreePaths.
      const buildLaunches = fake.launchedThreads.filter((t) => t.title.startsWith("fullsend-build-"));
      expect(buildLaunches).toHaveLength(2);
      for (const launch of buildLaunches) {
        expect(launch.workspaceStrategy).toEqual({
          type: "worktree",
          baseRef: baseSha,
          startFromOrigin: false,
        });
      }
      expect(doneA.build?.worktreePath).toBe(worktreeByRun.get(initA.runId));
      expect(doneB.build?.worktreePath).toBe(worktreeByRun.get(initB.runId));
      expect(doneA.build?.worktreePath).toBeDefined();
      expect(doneB.build?.worktreePath).toBeDefined();
      expect(doneA.build?.worktreePath).not.toBe(doneB.build?.worktreePath);

      // Downstream push and merge operated against each run's isolated worktreePath.
      expect(pushDirsByRun.get(initA.runId)).toBe(doneA.build?.worktreePath);
      expect(pushDirsByRun.get(initB.runId)).toBe(doneB.build?.worktreePath);
      expect(mergeDirsByRun.get(initA.runId)).toBe(doneA.build?.worktreePath);
      expect(mergeDirsByRun.get(initB.runId)).toBe(doneB.build?.worktreePath);

      // Both feature branches were pushed cleanly to origin.
      expect(runGit(["rev-parse", "refs/heads/fix/room-change-palette-flash"], bareRemoteDir)).toBe(doneA.headSha!);
      expect(runGit(["rev-parse", "refs/heads/fix/hdgfx-unoverridden-view-edges"], bareRemoteDir)).toBe(doneB.headSha!);

      // Shared project root was NEVER mutated!
      expect(runGit(["rev-parse", "HEAD"], repoDir)).toBe(baseSha);
      expect(runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoDir)).toBe("main");
      expect(runGit(["status", "--porcelain"], repoDir)).toBe("");
    } finally {
      fake.stop();
    }
  }, 60_000);

  test("fix_builder review-fix threads reuse the run's isolated worktree via existing_worktree without touching repoRoot", async () => {
    const caseDir = join(tmpDir, "fix-builder-worktree-reuse");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const configPath = join(caseDir, "driver-config.json");
    const baseSha = initGitRepo(repoDir);
    const projectId = "proj-fix-wt";

    let currentHead = baseSha;
    let buildWorktree = "";
    let reviewerRound = 0;
    let fixCount = 0;
    const plan = [2, 1] as const;

    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      materializeWorktrees: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        const wt = typeof args.worktreePath === "string" ? args.worktreePath : "";
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return noContractKeyOut("Simple.");
        }
        if (title.startsWith("fullsend-build-")) {
          buildWorktree = wt;
          runGit(["checkout", "-b", "feat/isolated-fixes"], wt);
          currentHead = commitFile(wt, "app.ts", "export const answer = 42;\n", "initial build");
          return { claims: ["Initial build"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          reviewerRound += 1;
          const count = plan[reviewerRound - 1];
          return count === undefined
            ? approveReviewOut(baseSha, currentHead)
            : changes(baseSha, currentHead, blockers(reviewerRound, count));
        }
        if (msg.includes("## Fix Required (")) {
          fixCount += 1;
          expect(wt).toBe(buildWorktree);
          currentHead = commitFile(wt, "app.ts", `export const answer = ${42 + fixCount};\n`, `fix ${fixCount}`);
          return { claims: [`Fix ${fixCount}`], grade_runner: null };
        }
        return {};
      },
    });
    fake.registerProject({ id: projectId, title: "fix-wt", workspaceRoot: repoDir });

    try {
      const lockPath = join(caseDir, "lock.json");
      writeFileSync(lockPath, readFileSync(defaultLockPath(), "utf8"));
      const init = initializeRun({
        requestBytes: Buffer.from("Set answer to 44.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId,
        stateDir,
        lockPath,
        mcpUrl: fake.mcpUrl,
        env: { ...process.env, T3CODE_THREAD_ID: "" },
      });

      const prClient = new FakePrClient();
      const done = await runPipeline(init.runId, {
        env: { ...process.env, FULLSEND_CONFIG_PATH: configPath },
        stateDir,
        lockPath,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner: makeFakeMergeRunner(prClient, "c".repeat(40)),
        pushBranch: () => undefined,
        proofRunner: passingProofRunner(),
        sweepRunner: skippedSweepRunner("no contract"),
        integrityScanner: cleanIntegrityScanner(),
        requestBuilderReply: (ctx) => fixAllReply(ctx, "Will fix"),
        ciPollIntervalMs: 0,
      });

      expect(done.status).toBe("completed");
      expect(done.headSha).toBe(currentHead);
      expect(done.build?.worktreePath).toBe(buildWorktree);
      expect(existsSync(buildWorktree)).toBe(true);

      const fixLaunch = fake.launchedThreads.find((t) => t.title.startsWith("fullsend-fix-builder-"));
      expect(fixLaunch).toBeDefined();
      expect(fixLaunch!.workspaceStrategy).toEqual({
        type: "existing_worktree",
        worktreePath: buildWorktree,
      });
      expect(fixLaunch!.messages[0]).toContain(`- Repository: \`${buildWorktree}\``);

      const journal = parseJournalFile(init.runPaths.journalPath).entries;
      const fixDonePayloads = journal
        .filter((e) => e.type === "pending_fix_completed" && e.stage === "review")
        .map((e) => e.payload as Record<string, unknown>);
      expect(fixDonePayloads).toHaveLength(2);
      expect(fixDonePayloads.every((p) => p.worktreePath === buildWorktree)).toBe(true);

      // Shared project root stayed untouched on main at baseSha.
      expect(runGit(["rev-parse", "HEAD"], repoDir)).toBe(baseSha);
      expect(runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoDir)).toBe("main");
    } finally {
      fake.stop();
    }
  }, 60_000);

  test("defense-in-depth shared checkout builder lock fails fast when another run holds the shared repoRoot", async () => {
    const caseDir = join(tmpDir, "shared-checkout-lock-guard");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const configPath = join(caseDir, "driver-config.json");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/shared-guard"], repoDir);
    const precommittedHead = commitFile(repoDir, "app.ts", "export const answer = 42;\n", "c1");

    // 1. Direct lock contention check: second run fails fast with holder metadata, then succeeds after release.
    const lock1 = acquireSharedCheckoutBuilderLock(stateDir, repoDir, "fs-holder-1", 12345);
    try {
      let caught: unknown;
      try {
        acquireSharedCheckoutBuilderLock(stateDir, repoDir, "fs-contender-2", 67890);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SharedCheckoutBuilderLockError);
      const err = caught as SharedCheckoutBuilderLockError;
      expect(err.holderRunId).toBe("fs-holder-1");
      expect(err.holderPid).toBe(12345);
      expect(err.message).toContain("active builder lock");
      expect(err.message).toContain("fs-holder-1");
      expect(err.message).toContain("refusing to clobber HEAD");
    } finally {
      lock1.release();
    }
    const lockAfterRelease = acquireSharedCheckoutBuilderLock(stateDir, repoDir, "fs-contender-2");
    lockAfterRelease.release();

    // 2. End-to-end fallback check: when T3 returns worktreePath: null (shared checkout fallback) while
    // another run holds the shared-checkout builder lock, the second run fails fast and interrupts its thread.
    const projectId = "proj-shared-fallback";
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      materializeWorktrees: false,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return noContractKeyOut("Simple.");
        }
        if (title.startsWith("fullsend-build-")) {
          return { claims: ["Built"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          return approveReviewOut(baseSha, precommittedHead);
        }
        return {};
      },
    });
    fake.registerProject({ id: projectId, title: "shared-fallback", workspaceRoot: repoDir });

    const activeHolderLock = acquireSharedCheckoutBuilderLock(stateDir, repoDir, "fs-active-other-run");
    try {
      const init = initializeRun({
        runId: "fs-20261209-blocked-fallback",
        requestBytes: Buffer.from("Fallback should fail fast.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId,
        stateDir,
        mcpUrl: fake.mcpUrl,
        env: { ...process.env, T3CODE_THREAD_ID: "" },
      });

      const prClient = new FakePrClient();
      const stopped = await runPipeline(init.runId, {
        env: { ...process.env, FULLSEND_CONFIG_PATH: configPath },
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner: makeFakeMergeRunner(prClient, "d".repeat(40)),
        pushBranch: () => undefined,
        proofRunner: passingProofRunner(),
        sweepRunner: skippedSweepRunner("no contract"),
        integrityScanner: cleanIntegrityScanner(),
        ciPollIntervalMs: 0,
      });

      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stage).toBe("build");
      expect(stopped.runStopped?.question).toContain("active builder lock");
      expect(stopped.runStopped?.question).toContain("fs-active-other-run");
      // The newly launched fallback thread was interrupted immediately.
      const interruptCalls = fake.calls.filter((c) => c.toolName === "t3_thread_interrupt");
      expect(interruptCalls.length).toBeGreaterThanOrEqual(1);
    } finally {
      activeHolderLock.release();
      fake.stop();
    }
  }, 60_000);
});
