import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getRunStatus, initializeRun } from "./driver.ts";
import { DEFAULT_FAKE_CAPABILITIES } from "./fake_t3.ts";
import { assertCommitLockedGradeResult, type GradeRequest, type GradeResult } from "./grader.ts";
import { GhIssueFiler, parseGitHubRepoSlug } from "./issue.ts";
import {
  canonicalizePath,
  isPidAlive,
  isRunLockHeld,
  isValidRunId,
  parseJournalFile,
  readWorkerMeta,
  repairJournalTail,
  replayJournal,
  reserveRunDir,
  resolveRunPaths,
} from "./journal.ts";
import { type PipelineCheckpoint, prepareDetachedResume, runPipeline } from "./pipeline.ts";
import { getFileModeOctal } from "./t3.ts";
import {
  appendFakeGhIssue,
  createDriverCase,
  createPipelineCheckpointWorkerScript,
  deferred,
  earlyStageTriples,
  expectedSha256,
  initTempGitRepo,
  injectBuilderWaitingFault,
  killVerifiedWorker,
  makeCompletePipelineStubOpts,
  noContractOutput,
  readJournalTriples,
  runCliAsync,
  seedRawRunJournal,
  spawnAndSigkillWorker,
  startFullPipelineT3,
  TEST_PROJECT_ID,
  TEST_REPO_SLUG,
  type DriverCase,
} from "./test_helpers/driver_scenario.ts";

describe("full-send driver, crash recovery, and CLI", () => {
  let tmpDir: string;
  let repoDir: string;
  let baseSha: string;
  let checkpointWorkerScript: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-driver-cli-"));
    repoDir = join(tmpDir, "target-repo");
    baseSha = initTempGitRepo(repoDir);
    checkpointWorkerScript = createPipelineCheckpointWorkerScript(tmpDir);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function withCase<T>(
    name: string,
    opts: Omit<Parameters<typeof createDriverCase>[0], "tmpDir" | "name" | "defaultRepoDir" | "defaultBaseSha">,
    fn: (ctx: DriverCase) => Promise<T>,
  ): Promise<T> {
    const ctx = createDriverCase({ tmpDir, name, defaultRepoDir: repoDir, defaultBaseSha: baseSha, ...opts });
    try {
      return await fn(ctx);
    } finally {
      ctx.stop();
    }
  }

  async function sigkillAt(
    ctx: DriverCase,
    init: ReturnType<typeof initializeRun>,
    stopAt: PipelineCheckpoint | "lost_launch_reply",
    beforeKillAssert?: (workerPid: number) => void,
  ): Promise<number> {
    const obs = await spawnAndSigkillWorker(checkpointWorkerScript, ctx, init, stopAt, beforeKillAssert);
    expect(obs.journalWorkerPid).toBe(obs.workerPid);
    expect(obs.lockHeldBefore).toBe(true);
    expect(obs.lockOwnerPid).toBe(obs.workerPid);
    expect(obs.signalCode).toBe("SIGKILL");
    expect(obs.pidAliveAfter).toBe(false);
    expect(obs.lockExistsAfter).toBe(true);
    expect(obs.lockInodeAfter).toBe(obs.lockInodeBefore);
    expect(obs.lockHeldAfter).toBe(false);
    return obs.workerPid;
  }

  describe("request capture, issue filer, and grader lock", () => {
    test("request capture preserves verbatim bytes, 0600/0700 perms, independent SHA-256, rejects in-repo/subdir/..name stateDir, and refuses duplicate runId", () => {
      const rawText = "Fix CSV parser: keep `$HOME`, 'single', \"double\", `ticks`, and trailing spaces   \nLine 2\n";
      const rawBytes = Buffer.from(rawText, "utf8");
      const independentDigest = expectedSha256(rawBytes);
      const canonicalRepo = canonicalizePath(repoDir);

      const subDir = join(repoDir, "nested", "sub");
      mkdirSync(subDir, { recursive: true });
      for (const [root, badStateDir] of [
        [repoDir, join(repoDir, ".fullsend-state")],
        [repoDir, join(repoDir, "..fullsend")],
        [subDir, join(repoDir, "other-state")],
      ] as const) {
        expect(() => initializeRun({ requestBytes: rawBytes, repoRoot: root, stateDir: badStateDir })).toThrow(
          new Error(`State dir '${resolve(badStateDir)}' must live outside target repo '${canonicalRepo}'.`),
        );
      }

      const stateDir = join(tmpDir, "state-verbatim");
      const init = initializeRun({ runId: "fs-fixed-dup-check", requestBytes: rawBytes, repoRoot: subDir, projectId: TEST_PROJECT_ID, stateDir });
      expect(getFileModeOctal(init.runPaths.runDir)).toBe(0o700);
      expect(getFileModeOctal(init.runPaths.requestPath)).toBe(0o600);
      expect(getFileModeOctal(init.runPaths.journalPath)).toBe(0o600);
      const journalBeforeDup = readFileSync(init.runPaths.journalPath);
      expect(readFileSync(init.runPaths.requestPath).equals(rawBytes)).toBe(true);
      expect(init.requestSha256).toBe(independentDigest);
      expect(init.baseSha).toBe(baseSha);
      expect(init.repoRoot).toBe(canonicalRepo);
      expect(init.repoSlug).toBe(TEST_REPO_SLUG);
      expect(init.projectId).toBe(TEST_PROJECT_ID);

      // Duplicate --run-id is refused without touching existing request.txt or journal.jsonl.
      expect(() =>
        initializeRun({ runId: "fs-fixed-dup-check", requestBytes: Buffer.from("OVERWRITE ATTEMPT\n", "utf8"), repoRoot: repoDir, projectId: TEST_PROJECT_ID, stateDir }),
      ).toThrow(new Error(`Run 'fs-fixed-dup-check' already exists at '${init.runPaths.runDir}'.`));
      expect(readFileSync(init.runPaths.requestPath).equals(rawBytes)).toBe(true);
      expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeDup)).toBe(true);
    });

    test("GhIssueFiler sends verbatim bytes via stdin, verifies body, and reconciles via direct repo issue list (no --search)", async () => {
      expect(parseGitHubRepoSlug(`https://github.com/${TEST_REPO_SLUG}.git`)).toBe(TEST_REPO_SLUG);
      expect(parseGitHubRepoSlug(`git@github.com:${TEST_REPO_SLUG}.git`)).toBe(TEST_REPO_SLUG);

      const reqBytes = Buffer.from("Line 1 with $SHELL & `cmd`\nLine 2  \n", "utf8");
      const reqSha = expectedSha256(reqBytes);
      const stored: Array<{ number: number; url: string; title: string; body: string; createdAt: string }> = [];

      const filer = new GhIssueFiler({
        runGh: (args, stdin) => {
          if (args[0] === "issue" && args[1] === "create") {
            expect(args).toEqual(["issue", "create", "--repo", TEST_REPO_SLUG, "--title", "[fullsend:fs-unit-1] Line 1", "--body-file", "-"]);
            const stdinBuf = Buffer.from(stdin ?? new Uint8Array());
            expect(stdinBuf.equals(reqBytes)).toBe(true);
            const url = `https://github.com/${TEST_REPO_SLUG}/issues/77`;
            stored.push({ number: 77, url, title: args[5]!, body: stdinBuf.toString("utf8"), createdAt: "2026-12-03T12:00:00Z" });
            return { exitCode: 0, stdout: `${url}\n`, stderr: "" };
          }
          if (args[0] === "issue" && args[1] === "view") {
            expect(args).toEqual(["issue", "view", "77", "--repo", TEST_REPO_SLUG, "--json", "number,url,body,createdAt"]);
            const { number, url, body, createdAt } = stored[0]!;
            return { exitCode: 0, stdout: JSON.stringify({ number, url, body, createdAt }), stderr: "" };
          }
          if (args[0] === "issue" && args[1] === "list") {
            expect(args).toEqual(["issue", "list", "--repo", TEST_REPO_SLUG, "--state", "all", "--json", "number,url,title,body,createdAt", "--limit", "100"]);
            return { exitCode: 0, stdout: JSON.stringify(stored), stderr: "" };
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" };
        },
      });

      const filed = await filer.fileRequestIssue({ runId: "fs-unit-1", transitionId: "fs-unit-1:issue:1", repo: TEST_REPO_SLUG, title: "[fullsend:fs-unit-1] Line 1", requestBytes: reqBytes, requestSha256: reqSha });
      expect(filed.number).toBe(77);
      expect(filed.bodySha256).toBe(reqSha);

      const found = await filer.findExistingIssue({ runId: "fs-unit-1", transitionId: "fs-unit-1:issue:1", repo: TEST_REPO_SLUG, requestBytes: reqBytes, requestSha256: reqSha });
      expect(found).toEqual(filed);

      const manglingFiler = new GhIssueFiler({
        runGh: (args, stdin) => {
          if (args[0] === "issue" && args[1] === "create") {
            expect(args).toEqual(["issue", "create", "--repo", TEST_REPO_SLUG, "--title", "[fullsend:fs-unit-2] Test", "--body-file", "-"]);
            expect(Buffer.from(stdin ?? new Uint8Array()).equals(reqBytes)).toBe(true);
            return { exitCode: 0, stdout: `https://github.com/${TEST_REPO_SLUG}/issues/78\n`, stderr: "" };
          }
          expect(args).toEqual(["issue", "view", "78", "--repo", TEST_REPO_SLUG, "--json", "number,url,body,createdAt"]);
          return { exitCode: 0, stdout: JSON.stringify({ number: 78, url: `https://github.com/${TEST_REPO_SLUG}/issues/78`, body: "MANGLED", createdAt: "2026-12-03T12:00:00Z" }), stderr: "" };
        },
      });
      const mangledDigest = expectedSha256(Buffer.from("MANGLED", "utf8"));
      await expect(
        manglingFiler.fileRequestIssue({ runId: "fs-unit-2", transitionId: "fs-unit-2:issue:1", repo: TEST_REPO_SLUG, title: "[fullsend:fs-unit-2] Test", requestBytes: reqBytes, requestSha256: reqSha }),
      ).rejects.toEqual(new Error(`Filed issue body mismatch: expected sha256 ${reqSha}, observed ${mangledDigest}.`));
    });

    test("Grader commit-SHA-locked validation enforces SHA match and clean acceptance", () => {
      const req: GradeRequest = { runId: "fs-grade-1", repoRoot: repoDir, baseCommitSha: baseSha, headCommitSha: "a".repeat(40), requestSha256: "b".repeat(64), oracles: [], trackedFiles: ["src/app.ts"], attempt: 1 };
      const valid: GradeResult = { accepted: true, headCommitSha: req.headCommitSha, keySha256: "c".repeat(64), casesSha256: "d".repeat(64), failedRuleIds: [], canaryLeaked: false, backend: "local", gradedAt: "2026-12-03T12:00:00Z" };
      expect(() => assertCommitLockedGradeResult(req, valid)).not.toThrow();
      expect(() => assertCommitLockedGradeResult(req, { ...valid, headCommitSha: "9".repeat(40) })).toThrow(
        new Error(`Grade result commit mismatch: expected '${req.headCommitSha}', got '${"9".repeat(40)}'.`),
      );
      expect(() => assertCommitLockedGradeResult(req, { ...valid, canaryLeaked: true })).toThrow(
        new Error("Grade result cannot be accepted when canaryLeaked is true."),
      );
      expect(() => assertCommitLockedGradeResult(req, { ...valid, failedRuleIds: ["R1"] })).toThrow(
        new Error("Grade result cannot be accepted with failed rules: R1."),
      );
    });
  });

  describe("early-stage SIGKILL and crash recovery", () => {
    test("recovers from SIGKILL at every intake/issue/preflight checkpoint (clean and torn tail) with exact event/prefix/digest checks", async () => {
      const specs: ReadonlyArray<{ readonly cp: PipelineCheckpoint; readonly createsBeforeKill: number; readonly preKillLen: number; readonly resumeSlice: number }> = [
        { cp: "before_stage:intake", createsBeforeKill: 0, preKillLen: 2, resumeSlice: 0 },
        { cp: "after_intent:intake", createsBeforeKill: 0, preKillLen: 3, resumeSlice: 0 },
        { cp: "before_stage:issue", createsBeforeKill: 0, preKillLen: 4, resumeSlice: 2 },
        { cp: "after_intent:issue", createsBeforeKill: 0, preKillLen: 5, resumeSlice: 3 },
        { cp: "after_dispatch:issue", createsBeforeKill: 0, preKillLen: 6, resumeSlice: 3 },
        { cp: "after_created:issue", createsBeforeKill: 1, preKillLen: 7, resumeSlice: 5 },
        { cp: "before_stage:preflight", createsBeforeKill: 1, preKillLen: 8, resumeSlice: 6 },
        { cp: "after_intent:preflight", createsBeforeKill: 1, preKillLen: 9, resumeSlice: 6 },
        { cp: "after_snapshot:preflight", createsBeforeKill: 1, preKillLen: 9, resumeSlice: 6 },
      ];

      for (const torn of [false, true]) {
        for (const spec of specs) {
          await withCase(
            `pipe-sigkill-${spec.cp.replace(":", "-")}-${torn ? "torn" : "clean"}`,
            { freshRepo: { branch: "feat/dl1-recovery", readme: `# recovered ${spec.cp}\n` }, t3: { unanimousNoContract: true } },
            async (ctx) => {
              const reqText = `Recover pipeline after SIGKILL at ${spec.cp} (torn=${torn}).\n`;
              const expectedDigest = expectedSha256(Buffer.from(reqText, "utf8"));
              const init = ctx.initRun(reqText, { proofCommands: ["true"] });
              const killedPid = await sigkillAt(ctx, init, spec.cp, (pid) => {
                expect(ctx.ghCreateCalls()).toBe(spec.createsBeforeKill);
                expect(ctx.fakeT3.launchedThreads.length).toBe(0);
                expect(ctx.fakeT3.calls.filter((c) => c.toolName === "orchestrator_capabilities").length).toBe(spec.cp === "after_snapshot:preflight" ? 1 : 0);
                expect(readJournalTriples(init.runPaths.journalPath)).toEqual(earlyStageTriples(init.runId, pid).slice(0, spec.preKillLen));
              });
              const committedPrefixBytes = readFileSync(init.runPaths.journalPath);
              if (torn) appendFileSync(init.runPaths.journalPath, '{"seq":999,"type":"transition_comp');

              const completed = await ctx.runPipe(init.runId, {
                ...(spec.cp === "after_dispatch:issue" ? { allowIssueRetry: true } : {}),
                ...makeCompletePipelineStubOpts(ctx.headSha, ctx.fakeGh),
              });
              expect(completed.runStopped).toBeUndefined();
              expect(completed.status).toBe("completed");
              expect(completed.pipelineMode).toBe("full");
              expect(completed.requestSha256).toBe(expectedDigest);
              expect(completed.issue?.number).toBe(41);
              expect(completed.issue?.bodySha256).toBe(expectedDigest);
              expect(completed.baseSha).toBe(ctx.baseSha);
              expect(completed.projectId).toBe(TEST_PROJECT_ID);
              expect(ctx.ghCreateCalls()).toBe(1);
              expect(readFileSync(init.runPaths.journalPath).subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);

              // Pin exact ordered early-stage journal triples (intent, issue dispatch/created progress, and completions through preflight).
              const entries = parseJournalFile(init.runPaths.journalPath).entries;
              expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
              const preflightDoneIdx = entries.findIndex((e) => e.type === "transition_completed" && e.stage === "preflight");
              expect(preflightDoneIdx).toBeGreaterThan(0);
              const preKillTriples = earlyStageTriples(init.runId, killedPid).slice(0, spec.preKillLen);
              const resumeStage = preKillTriples.at(-1)!.split(":")[1]!;
              const postKillEarlyTriples = entries.slice(preKillTriples.length, preflightDoneIdx + 1).map((e) => `${e.type}:${e.stage}:${e.transitionId}`);
              const fullEarlyStages = [...earlyStageTriples(init.runId, killedPid).slice(2), `transition_completed:preflight:${init.runId}:preflight:1`];
              expect(postKillEarlyTriples).toEqual([`worker_started:${resumeStage}:${init.runId}:worker:${process.pid}`, ...fullEarlyStages.slice(spec.resumeSlice)]);
              expect(entries.filter((e) => e.type === "worker_started").map((e) => e.payload.pid)).toEqual([killedPid, process.pid]);

              // Second resume of a completed run must be a strict no-op preserving exact journal bytes & side effects.
              const journalBeforeSecond = readFileSync(init.runPaths.journalPath);
              const callsBeforeSecond = ctx.fakeT3.calls.length;
              const second = await ctx.runPipe(init.runId, makeCompletePipelineStubOpts(ctx.headSha, ctx.fakeGh));
              expect(second).toEqual(completed);
              expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeSecond)).toBe(true);
              expect(ctx.fakeT3.calls.length).toBe(callsBeforeSecond);
              expect(ctx.ghCreateCalls()).toBe(1);
            },
          );
        }
      }
    }, 45_000);

    test("deduplicates lost initial builder t3_thread_launch reply via clientRequestId (2 RPCs -> 1 server thread, exact wait target)", async () => {
      await withCase(
        "pipe-sigkill-lost-builder-launch-reply",
        { freshRepo: { branch: "feat/cli-build", readme: "# lost launch reply\n", commitMsg: "builder commit" }, t3: { unanimousNoContract: true } },
        async (ctx) => {
          const reqText = "Test builder clientRequestId deduplication on lost launch reply.\n";
          const expectedDigest = expectedSha256(Buffer.from(reqText, "utf8"));
          const init = ctx.initRun(reqText, { proofCommands: ["true"] });
          await sigkillAt(ctx, init, "lost_launch_reply", () => {
            expect(ctx.threadsMatching("fullsend-build-").length).toBe(1);
            const state = replayJournal(init.runPaths.journalPath).state;
            expect(state.inFlightTransition?.stage).toBe("build");
            expect(state.inFlightTransition?.progress?.threadId).toBeUndefined();
            expect(state.inFlightTransition?.progress?.threadRunId).toBeUndefined();
          });
          const lostReplyCommittedPrefix = readFileSync(init.runPaths.journalPath);
          const acceptedBuilderThread = ctx.threadsMatching("fullsend-build-")[0]!;
          const resumed = await ctx.runPipe(
            init.runId,
            makeCompletePipelineStubOpts(ctx.headSha, ctx.fakeGh, { branch: "feat/cli-build", prNumber: 78, mergeCommitSha: "b".repeat(40), includeBuildRunner: false }),
          );
          expect(resumed.runStopped).toBeUndefined();
          expect(resumed.status).toBe("completed");
          expect(resumed.requestSha256).toBe(expectedDigest);
          expect(resumed.issue?.bodySha256).toBe(expectedDigest);
          expect(resumed.baseSha).toBe(ctx.baseSha);
          expect(resumed.projectId).toBe(TEST_PROJECT_ID);
          expect(ctx.ghCreateCalls()).toBe(1);

          const builderLaunchRpcs = ctx.launchRpcs("fullsend-build-");
          expect(builderLaunchRpcs.length).toBe(2);
          expect(builderLaunchRpcs.map((c) => c.args.clientRequestId)).toEqual([`fullsend:${init.runId}:build`, `fullsend:${init.runId}:build`]);
          expect(ctx.threadsMatching("fullsend-build-").length).toBe(1);
          expect(ctx.waitsFor(acceptedBuilderThread.threadId).map((c) => ({ threadId: c.args.threadId, runId: c.args.runId, untilOutput: c.args.untilOutput }))).toEqual([
            { threadId: acceptedBuilderThread.threadId, runId: acceptedBuilderThread.runId, untilOutput: true },
          ]);
          expect(readFileSync(init.runPaths.journalPath).subarray(0, lostReplyCommittedPrefix.length).equals(lostReplyCommittedPrefix)).toBe(true);
        },
      );
    });

    test("recovers from crash at before_finalize (clean and torn tail) with strictly 1 merge and 1 run_completed", async () => {
      for (const torn of [false, true]) {
        await withCase(
          `pipe-before-finalize-${torn ? "torn" : "clean"}`,
          { freshRepo: { branch: "feat/dl1-recovery", readme: `# before_finalize ${torn}\n`, commitMsg: "finalize commit" }, t3: { unanimousNoContract: true } },
          async (ctx) => {
            let mergeCalls = 0;
            const stubs = makeCompletePipelineStubOpts(ctx.headSha, ctx.fakeGh, { onMerge: () => { mergeCalls += 1; } });
            const init = ctx.initRun(`Recover after crash at before_finalize (torn=${torn}).\n`, { proofCommands: ["true"] });
            await expect(
              ctx.runPipe(init.runId, {
                ...stubs,
                onCheckpoint: (pt) => { if (pt === "before_finalize") throw new Error("planted crash at before_finalize"); },
              }),
            ).rejects.toThrow("planted crash at before_finalize");
            expect(mergeCalls).toBe(1);
            const committedPrefix = readFileSync(init.runPaths.journalPath);
            if (torn) appendFileSync(init.runPaths.journalPath, '{"seq":999,"type":"run_comp');

            const completed = await ctx.runPipe(init.runId, stubs);
            expect(completed.runStopped).toBeUndefined();
            expect(completed.status).toBe("completed");
            expect(mergeCalls).toBe(1);
            expect(readFileSync(init.runPaths.journalPath).subarray(0, committedPrefix.length).equals(committedPrefix)).toBe(true);
            const entries = parseJournalFile(init.runPaths.journalPath).entries;
            expect(entries.filter((e) => e.type === "run_completed").length).toBe(1);
            expect(entries.filter((e) => e.type === "merge_recorded").length).toBe(1);
          },
        );
      }
    });
  });

  describe("project resolution, issue reconciliation, and route revalidation", () => {
    test("resolves projectId across paginated t3_project_list, refuses missing project, and recovers after registration", async () => {
      await withCase("pipe-paginated-project", { freshRepo: {}, t3: { projectListPageSize: 1, unanimousNoContract: true } }, async (ctx) => {
        ctx.fakeT3.registerProject({ id: "proj-p1", title: "other-1", workspaceRoot: "/tmp/other-1" });
        ctx.fakeT3.registerProject({ id: "proj-p2", title: "other-2", workspaceRoot: "/tmp/other-2" });
        ctx.fakeT3.registerProject({ id: "proj-p3-match", title: "target", workspaceRoot: ctx.repoDir });

        const init = ctx.initRun("Resolve project on page 3.\n", { omitProjectId: true });
        expect(init.projectId).toBeUndefined();
        await sigkillAt(ctx, init, "after_stage:intake");
        expect(ctx.fakeT3.calls.filter((c) => c.toolName === "t3_project_list").map((c) => c.args)).toEqual([{}, { cursor: 1 }, { cursor: 2 }]);
        expect(replayJournal(init.runPaths.journalPath).state.projectId).toBe("proj-p3-match");

        // Bare resume without projectId launches builder targeting the project discovered on page 3.
        injectBuilderWaitingFault(ctx.fakeT3);
        const resumed = await ctx.runPipe(init.runId);
        expect(resumed.status).toBe("stopped");
        expect(resumed.runStopped?.stage).toBe("build");
        expect(resumed.projectId).toBe("proj-p3-match");
        expect(ctx.ghCreateCalls()).toBe(1);
        expect(ctx.launchRpcs("fullsend-build-")[0]?.args.projectId).toBe("proj-p3-match");

        // Missing project refuses with complete diagnostic for canonical repo and 0 new creates.
        const fakeMissingT3 = startFullPipelineT3(ctx.baseSha, { projectListPageSize: 1 });
        fakeMissingT3.registerProject({ id: "proj-other", title: "other", workspaceRoot: "/tmp/not-this-repo" });
        try {
          const missingInit = ctx.initRun("Missing project must not file issue.\n", { omitProjectId: true, mcpUrl: fakeMissingT3.mcpUrl });
          const missingRes = await ctx.runPipe(missingInit.runId, { mcpUrl: fakeMissingT3.mcpUrl, token: fakeMissingT3.token });
          expect(missingRes.status).toBe("stopped");
          expect(missingRes.runStopped?.stage).toBe("intake");
          expect(missingRes.runStopped?.error).toBe(
            `No T3 project registered for '${canonicalizePath(ctx.repoDir)}'; pass --project-id <id> or register the repo in T3 first.`,
          );
          expect(ctx.ghCreateCalls()).toBe(1);

          // Register the repo and resume the exact same run: must discover project, file strictly 1 issue, and route builder to it.
          fakeMissingT3.registerProject({ id: "proj-registered-later", title: "target", workspaceRoot: ctx.repoDir });
          fakeMissingT3.setOutputHandler((args) => {
            const title = String(args.title ?? "");
            if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractOutput("No contract.");
            return { head_sha: ctx.baseSha, branch: "feat/cli-build", base_branch: "main", claims: [] };
          });
          injectBuilderWaitingFault(fakeMissingT3);
          const recovered = await ctx.runPipe(missingInit.runId, { mcpUrl: fakeMissingT3.mcpUrl, token: fakeMissingT3.token });
          expect(recovered.status).toBe("stopped");
          expect(recovered.runStopped?.stage).toBe("build");
          expect(recovered.projectId).toBe("proj-registered-later");
          expect(ctx.ghCreateCalls()).toBe(2);
          const recoveredBuildLaunch = fakeMissingT3.calls.find(
            (c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes("fullsend-build-"),
          );
          expect(recoveredBuildLaunch?.args.projectId).toBe("proj-registered-later");
        } finally {
          fakeMissingT3.stop();
        }
      });
    });

    test("reconciles ambiguous pending issue create, guards --allow-issue-retry CLI forms, and adopts visible issues", async () => {
      await withCase("pipe-ambiguous-issue", {}, async (ctx) => {
        const init = ctx.initRun("Ambiguous issue reconciliation check.\n");
        await sigkillAt(ctx, init, "after_dispatch:issue");
        expect(ctx.ghCreateCalls()).toBe(0);

        // Bare resume refuses ambiguous creation without creating an issue.
        const refused = await ctx.runPipe(init.runId);
        expect(refused.status).toBe("stopped");
        expect(refused.runStopped?.stage).toBe("issue");
        expect(refused.runStopped?.error).toContain("Pending issue creation");
        expect(ctx.ghCreateCalls()).toBe(0);

        // Negated and explicit-value forms of --allow-issue-retry must NEVER authorize a write.
        const negRetry = await ctx.cli(["resume", init.runId, "--no-allow-issue-retry", "--json"]);
        expect(negRetry.exitCode).toBe(2);
        const negStatus = JSON.parse(negRetry.stdout) as ReturnType<typeof getRunStatus>;
        expect(negStatus.status).toBe("stopped");
        expect(negStatus.stage).toBe("issue");
        expect(ctx.ghCreateCalls()).toBe(0);

        const journalBeforeBadRetries = readFileSync(init.runPaths.journalPath);
        for (const badVal of ["true", "false"] as const) {
          const badRetry = await ctx.cli(["resume", "--allow-issue-retry", badVal, init.runId]);
          expect(badRetry.exitCode).toBe(1);
          expect(badRetry.stderr.trim()).toBe(
            `fullsend: Boolean option '--allow-issue-retry' does not take a value ('${badVal}'); omit the value or use '--no-allow-issue-retry'.`,
          );
          expect(ctx.ghCreateCalls()).toBe(0);
          expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeBadRetries)).toBe(true);
        }
        const eqFalseRetry = await ctx.cli(["resume", "--allow-issue-retry=false", init.runId]);
        expect(eqFalseRetry.exitCode).toBe(1);
        expect(eqFalseRetry.stderr.trim()).toBe("fullsend: Option '--allow-issue-retry' does not take an argument");
        expect(ctx.ghCreateCalls()).toBe(0);
        expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeBadRetries)).toBe(true);

        // Strict guard even when a pending run is literally named `false`.
        const falseNamedInit = ctx.initRun("Pending run literally named false.\n", { runId: "false" });
        await sigkillAt(ctx, falseNamedInit, "after_dispatch:issue");
        const falseJournalBefore = readFileSync(falseNamedInit.runPaths.journalPath);
        const strictFalseGuard = await ctx.cli(["resume", "--allow-issue-retry", "false"]);
        expect(strictFalseGuard.exitCode).toBe(1);
        expect(strictFalseGuard.stderr.trim()).toBe(
          "fullsend: Boolean option '--allow-issue-retry' does not take a value ('false'); omit the value or use '--no-allow-issue-retry'.",
        );
        expect(ctx.ghCreateCalls()).toBe(0);
        expect(readFileSync(falseNamedInit.runPaths.journalPath).equals(falseJournalBefore)).toBe(true);

        // Explicit CLI --allow-issue-retry creates strictly 1 issue and proceeds to key stage.
        const retried = await ctx.cli(["resume", init.runId, "--allow-issue-retry", "--json"]);
        expect(retried.exitCode).toBe(2);
        const retriedStatus = JSON.parse(retried.stdout) as ReturnType<typeof getRunStatus>;
        expect(retriedStatus.issueNumber).toBe(41);
        expect(retriedStatus.stage).toBe("key");
        expect(retriedStatus.stopReason).toBe("key_spec_ambiguous");
        expect(ctx.ghCreateCalls()).toBe(1);

        // Adoption path: seed independently specified title -> bare resume adopts issue 99 with 0 new creates.
        const adoptInit = ctx.initRun("Adopt visible issue after dispatch crash.\n");
        await sigkillAt(ctx, adoptInit, "after_dispatch:issue");
        appendFakeGhIssue(ctx.ghDbPath, {
          number: 99,
          url: `https://github.com/${TEST_REPO_SLUG}/issues/99`,
          title: `[fullsend:${adoptInit.runId}] Adopt visible issue after dispatch crash.`,
          body: "Adopt visible issue after dispatch crash.\n",
          createdAt: "2026-12-03T12:00:00Z",
          repo: TEST_REPO_SLUG,
        });
        const adopted = await ctx.runPipe(adoptInit.runId);
        expect(adopted.issue?.number).toBe(99);
        expect(adopted.status).toBe("stopped");
        expect(adopted.runStopped?.stopReason).toBe("key_spec_ambiguous");
        expect(ctx.ghCreateCalls()).toBe(1);
      });
    });

    test("revalidates required provider routes on resume after preflight and refuses when arbiter provider disappears", async () => {
      await withCase("pipe-missing-route-resume", {}, async (ctx) => {
        const init = ctx.initRun("Missing arbiter provider route on resume.\n");
        await sigkillAt(ctx, init, "after_stage:preflight");
        expect(ctx.fakeT3.launchedThreads.length).toBe(0);

        // Remove ONLY the arbiter provider (claudeAgent) from live T3 capabilities before resume.
        ctx.fakeT3.setCapabilities({
          ...DEFAULT_FAKE_CAPABILITIES,
          providers: DEFAULT_FAKE_CAPABILITIES.providers.filter((p) => p.driverKind !== "claudeAgent" && p.providerInstanceId !== "claudeAgent"),
        });
        const stopped = await ctx.runPipe(init.runId);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.error).toBe(
          "Resume preflight refused execution: Role 'arbiter' (claudeAgent/claude-fable-5-2): Provider 'claudeAgent' is not present in orchestrator_capabilities.",
        );
        expect(ctx.fakeT3.launchedThreads.length).toBe(0);
      });
    });
  });

  describe("legacy journal rejection", () => {
    test("legacy skeleton and pre-v2 schemaVersion journals (including torn tails) are rejected without modifying a single byte", async () => {
      const stateDir = join(tmpDir, "legacy-skeleton-preserved", "state");
      mkdirSync(stateDir, { recursive: true });
      const cliEnv = { ...process.env, FULLSEND_STATE_DIR: stateDir };

      for (const variant of ["in_flight_ready_torn", "completed_ready"] as const) {
        const legacyId = `fs-legacy-skel-${variant}`;
        const { runPaths, beforeBytes } = seedRawRunJournal({
          stateDir,
          runId: legacyId,
          requestText: "Legacy skeleton run\n",
          repoDir,
          baseSha,
          schemaVersion: "omit",
          pipelineMode: "omit",
          extraEntry: {
            seq: 2,
            ts: "2026-12-03T12:00:01.000Z",
            runId: legacyId,
            type: variant === "completed_ready" ? "run_completed" : "transition_started",
            stage: "ready",
            transitionId: `${legacyId}:ready:1`,
            payload: variant === "completed_ready" ? {} : { clientRequestId: `fullsend:${legacyId}:ready`, attempt: 1 },
          },
          tornTail: variant === "in_flight_ready_torn" ? '{"seq":3,"type":"transition_comp' : undefined,
        });

        expect(() => parseJournalFile(runPaths.journalPath)).toThrow(/legacy skeleton.*removed in DL-1/u);
        expect(() => repairJournalTail(runPaths.journalPath)).toThrow(/legacy skeleton.*removed in DL-1/u);
        expect(() => replayJournal(runPaths.journalPath)).toThrow(/legacy skeleton.*removed in DL-1/u);
        expect(() => getRunStatus(legacyId, stateDir)).toThrow(/legacy skeleton.*removed in DL-1/u);
        expect(() => prepareDetachedResume(legacyId, stateDir)).toThrow(/legacy skeleton.*removed in DL-1/u);
        await expect(runPipeline(legacyId, { stateDir })).rejects.toThrow(/legacy skeleton.*removed in DL-1/u);

        for (const args of [["status", legacyId], ["report", legacyId], ["resume", legacyId], ["resume", "--detach", legacyId]] as const) {
          const proc = await runCliAsync(args, cliEnv);
          expect(proc.exitCode).toBe(1);
          expect(proc.stderr).toMatch(/legacy skeleton.*removed in DL-1/u);
        }
        expect(readFileSync(runPaths.journalPath).equals(beforeBytes)).toBe(true);
      }

      // Pre-v2 full-mode journals (missing schemaVersion or older version, including torn tails) stay untouched on disk.
      for (const [label, schemaVersion] of [["unversioned_torn", "omit"], ["v1_clean", 1]] as const) {
        const oldId = `fs-old-schema-${label}`;
        const { runPaths, beforeBytes } = seedRawRunJournal({
          stateDir,
          runId: oldId,
          requestText: `Old schema run ${label}\n`,
          repoDir,
          baseSha,
          schemaVersion,
          pipelineMode: "full",
          ts: "2026-12-04T12:00:00.000Z",
          tornTail: label === "unversioned_torn" ? '{"seq":2,"type":"transition_comp' : undefined,
        });

        expect(() => parseJournalFile(runPaths.journalPath)).toThrow(/unsupported journal schemaVersion/u);
        expect(() => repairJournalTail(runPaths.journalPath)).toThrow(/unsupported journal schemaVersion/u);
        expect(() => replayJournal(runPaths.journalPath)).toThrow(/unsupported journal schemaVersion/u);
        expect(() => getRunStatus(oldId, stateDir)).toThrow(/unsupported journal schemaVersion/u);
        expect(() => prepareDetachedResume(oldId, stateDir)).toThrow(/unsupported journal schemaVersion/u);
        await expect(runPipeline(oldId, { stateDir })).rejects.toThrow(/unsupported journal schemaVersion/u);
        expect(readFileSync(runPaths.journalPath).equals(beforeBytes)).toBe(true);
      }
    });
  });

  describe("CLI execution, flock contention, run IDs, and flag parsing", () => {
    test("three concurrent resume processes contend atomically on OS flock and strictly one executes", async () => {
      await withCase("concurrent-flock", { t3: { waitDelayMs: 300 } }, async (ctx) => {
        const init = ctx.initRun("Concurrent resume exclusivity check.\n", { omitMcpUrl: true });
        expect(init.mode).toBe("full");
        // Park and SIGKILL a full-pipeline worker after acquiring the flock so all 3 resumes race on a killed lock file.
        await sigkillAt(ctx, init, "before_stage:intake");

        const results = await Promise.all([
          ctx.cli(["resume", init.runId, "--json"]),
          ctx.cli(["resume", init.runId, "--json"]),
          ctx.cli(["resume", init.runId, "--json"]),
        ]);
        const winners = results.filter((r) => r.exitCode === 2);
        const lockedOut = results.filter((r) => r.exitCode === 1);
        expect(winners.length).toBe(1);
        expect(lockedOut.length).toBe(2);
        for (const fail of lockedOut) {
          expect(fail.stderr.trim()).toBe(`fullsend: Run lock '${init.runPaths.lockPath}' is held by an active worker.`);
        }
        expect(ctx.ghCreateCalls()).toBe(1);
        expect(ctx.threadsMatching("key_writer_a").length).toBe(1);
        expect(ctx.threadsMatching("key_writer_b").length).toBe(1);
        expect(ctx.threadsMatching("arbiter").length).toBe(1);
        const status = getRunStatus(init.runId, ctx.stateDir);
        expect(status.pipelineMode).toBe("full");
        expect(status.status).toBe("stopped");
        expect(status.stage).toBe("key");
        expect(status.stopReason).toBe("key_spec_ambiguous");
      });
    });

    test("resume for an unknown run ID fails without creating the run directory, and bare resume reuses persisted --mcp-url", async () => {
      await withCase("unknown-resume-and-persisted-mcp", {}, async (ctx) => {
        const missingRunId = "fs-unknown-id-test";
        const missingRunDir = join(ctx.stateDir, "runs", missingRunId);
        const baseEnv: Record<string, string | undefined> = { ...ctx.cliEnv };
        delete baseEnv.FULLSEND_MCP_URL;

        for (const args of [["resume", missingRunId], ["resume", missingRunId, "--detach"]] as const) {
          const proc = await ctx.cli(args, baseEnv);
          expect(proc.exitCode).toBe(1);
          expect(proc.stderr.trim()).toBe(`fullsend: Run '${missingRunId}' does not exist at '${missingRunDir}'.`);
          expect(existsSync(missingRunDir)).toBe(false);
        }

        const init = ctx.initRun("Reuse persisted mcpUrl on bare resume.\n", { runId: missingRunId });
        expect(init.mcpUrl).toBe(ctx.fakeT3.mcpUrl);
        expect(init.mode).toBe("full");

        // Kill a full-pipeline worker AFTER preflight completes, then resume bare with no URL flag or env var.
        await sigkillAt(ctx, init, "after_stage:preflight");
        expect(ctx.fakeT3.launchedThreads.length).toBe(0);

        const bareResume = await ctx.cli(["resume", init.runId, "--json"], baseEnv);
        expect(bareResume.exitCode).toBe(2);
        const statusAfter = JSON.parse(bareResume.stdout) as ReturnType<typeof getRunStatus>;
        expect(statusAfter.pipelineMode).toBe("full");
        expect(statusAfter.status).toBe("stopped");
        expect(statusAfter.stage).toBe("key");
        expect(statusAfter.stopReason).toBe("key_spec_ambiguous");
        expect(statusAfter.mcpUrl).toBe(ctx.fakeT3.mcpUrl);
        expect(statusAfter.completedStages).toEqual(["intake", "issue", "preflight"]);
        expect(ctx.threadsMatching("key_writer_a").length).toBe(1);
        expect(ctx.threadsMatching("key_writer_b").length).toBe(1);
        expect(ctx.threadsMatching("arbiter").length).toBe(1);
        expect(ctx.ghCreateCalls()).toBe(1);
      });
    });

    test("CLI fullsend start with no --mode runs full pipeline (--detach, activeThreadId in builder wait, SIGKILL, torn tail recovery, bare resume, and report)", async () => {
      await withCase("cli-e2e", { t3: { unanimousNoContract: true } }, async (ctx) => {
        const builderWaitEntered = deferred();
        const builderWaitGate = deferred();
        let builderWaitCalls = 0;
        ctx.fakeT3.injectFault("t3_thread_wait", {
          kind: "on_call",
          remaining: 10,
          handler: async (args) => {
            const builderThread = ctx.threadsMatching("fullsend-build-")[0];
            if (!builderThread || String(args.threadId ?? "") !== builderThread.threadId) return;
            builderWaitCalls += 1;
            if (builderWaitCalls === 1) {
              builderWaitEntered.resolve();
              await builderWaitGate.promise;
              return;
            }
            // On resumed wait, park with stalled_on_approval so CLI exits cleanly (2) on the exact same builder thread.
            ctx.fakeT3.setThreadState(builderThread.threadId, { status: "waiting", pendingRequestCount: 1 });
          },
        });

        let spawnedPid: number | undefined;
        let runJournalPath: string | undefined;
        let runWorkerMetaPath: string | undefined;
        try {
          const requestText = "Build crash-safe full pipeline feature";
          const independentDigest = expectedSha256(Buffer.from(requestText, "utf8"));
          const startProc = await ctx.cli(["start", requestText, "--detach", "--repo-root", repoDir, "--project-id", TEST_PROJECT_ID, "--json"]);
          expect(startProc.exitCode).toBe(0);
          const started = JSON.parse(startProc.stdout) as { runId: string; pid: number; detached: boolean; mode: string; requestSha256: string };
          expect(started.detached).toBe(true);
          expect(started.mode).toBe("full");
          expect(started.runId).toMatch(/^fs-\d{8}-\d{6}-[0-9a-f]{8}$/u);
          expect(started.requestSha256).toBe(independentDigest);

          spawnedPid = started.pid;
          const journalPath = (runJournalPath = join(ctx.stateDir, "runs", started.runId, "journal.jsonl"));
          const workerMetaPath = (runWorkerMetaPath = join(ctx.stateDir, "runs", started.runId, "worker.json"));
          const runLockPath = join(ctx.stateDir, "runs", started.runId, "run.lock");

          await Promise.race([
            builderWaitEntered.promise,
            Bun.sleep(10_000).then(() => { throw new Error("Timed out waiting for detached worker to reach builder t3_thread_wait"); }),
          ]);

          const journaledWorkerPid = replayJournal(journalPath).state.workerPid;
          expect(journaledWorkerPid).toBe(spawnedPid);
          expect(readWorkerMeta(workerMetaPath)?.pid).toBe(spawnedPid);
          expect(isRunLockHeld(runLockPath)).toBe(true);
          expect((JSON.parse(readFileSync(runLockPath, "utf8")) as { pid: number }).pid).toBe(spawnedPid);
          const lockInodeBefore = statSync(runLockPath).ino;

          const builderThreadsBefore = ctx.threadsMatching("fullsend-build-");
          expect(builderThreadsBefore.length).toBe(1);
          const builderThread = builderThreadsBefore[0]!;

          const statusBeforeProc = await ctx.cli(["status", started.runId, "--json"]);
          expect(statusBeforeProc.exitCode).toBe(0);
          const statusBefore = JSON.parse(statusBeforeProc.stdout) as ReturnType<typeof getRunStatus>;
          expect(statusBefore.status).toBe("running");
          expect(statusBefore.pipelineMode).toBe("full");
          expect(statusBefore.stage).toBe("build");
          expect(statusBefore.completedStages).toEqual(["intake", "issue", "preflight", "key"]);
          expect(statusBefore.activeThreadId).toBe(builderThread.threadId);
          expect(statusBefore.projectId).toBe(TEST_PROJECT_ID);
          expect(statusBefore.workerPid).toBe(journaledWorkerPid);
          expect(statusBefore.workerAlive).toBe(true);
          expect(statusBefore.requestSha256).toBe(independentDigest);
          expect(statusBefore.issueUrl).toBe(`https://github.com/${TEST_REPO_SLUG}/issues/41`);

          // SIGKILL ONLY that exact verified worker PID and confirm flock release on same lock inode.
          process.kill(journaledWorkerPid!, "SIGKILL");
          builderWaitGate.resolve();
          const deadDeadline = Date.now() + 5_000;
          while (isPidAlive(journaledWorkerPid!) && Date.now() < deadDeadline) await Bun.sleep(25);
          expect(isPidAlive(journaledWorkerPid!)).toBe(false);
          expect(statSync(runLockPath).ino).toBe(lockInodeBefore);
          expect(isRunLockHeld(runLockPath)).toBe(false);
          spawnedPid = undefined;

          // Capture committed journal bytes before simulating a torn trailing line from SIGKILL.
          const committedPrefixBytes = readFileSync(journalPath);
          appendFileSync(journalPath, '{"seq":99,"type":"transition_comp');

          const statusDeadProc = await ctx.cli(["status", started.runId, "--json"]);
          expect(statusDeadProc.exitCode).toBe(0);
          const statusDead = JSON.parse(statusDeadProc.stdout) as ReturnType<typeof getRunStatus>;
          expect(statusDead.workerAlive).toBe(false);
          expect(statusDead.truncatedTail).toBe(true);

          // Bare resume (without --project-id) recovers torn tail and reattaches to the exact same builder thread.
          const resumeProc = await ctx.cli(["resume", started.runId, "--json"]);
          expect(resumeProc.exitCode).toBe(2);
          const statusAfter = JSON.parse(resumeProc.stdout) as ReturnType<typeof getRunStatus>;
          expect(statusAfter.pipelineMode).toBe("full");
          expect(statusAfter.status).toBe("stopped");
          expect(statusAfter.stage).toBe("build");
          expect(statusAfter.stopReason).toBe("stalled_on_approval");
          expect(statusAfter.activeThreadId).toBe(builderThread.threadId);
          expect(statusAfter.completedStages).toEqual(["intake", "issue", "preflight", "key"]);
          expect(statusAfter.projectId).toBe(TEST_PROJECT_ID);
          expect(statusAfter.requestSha256).toBe(independentDigest);
          expect(statusAfter.issueUrl).toBe(`https://github.com/${TEST_REPO_SLUG}/issues/41`);
          expect(statusAfter.bunPath).toBe(Bun.which("bun")!);
          expect(statusAfter.workerPid).toBe(resumeProc.pid);
          expect(statusAfter.truncatedTail).toBe(false);

          // Exactly one builder thread launched (server-side & RPC count), and both waits targeted exact (threadId, runId, untilOutput).
          expect(ctx.threadsMatching("fullsend-build-").length).toBe(1);
          expect(ctx.launchRpcs("fullsend-build-").length).toBe(1);
          expect(ctx.waitsFor(builderThread.threadId).map((w) => ({ threadId: w.args.threadId, runId: w.args.runId, untilOutput: w.args.untilOutput }))).toEqual([
            { threadId: builderThread.threadId, runId: builderThread.runId, untilOutput: true },
            { threadId: builderThread.threadId, runId: builderThread.runId, untilOutput: true },
          ]);

          // Journal integrity: committed prefix preserved, contiguous seq 1..N, exact worker PIDs, and ordered resumed triples.
          const preKillCount = committedPrefixBytes.toString("utf8").trim().split("\n").length;
          expect(readFileSync(journalPath).subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);
          const parsedEntries = parseJournalFile(journalPath).entries;
          expect(parsedEntries.map((e) => e.seq)).toEqual(parsedEntries.map((_, i) => i + 1));
          expect(parsedEntries.filter((e) => e.type === "worker_started").map((e) => e.payload.pid)).toEqual([journaledWorkerPid, resumeProc.pid]);
          for (const st of ["intake", "issue", "preflight", "key"] as const) {
            expect(parsedEntries.filter((e) => e.type === "transition_completed" && e.stage === st).length).toBe(1);
          }
          expect(parsedEntries.slice(preKillCount).map((e) => `${e.type}:${e.stage}:${e.transitionId}`)).toEqual([
            `worker_started:build:${started.runId}:worker:${resumeProc.pid}`,
            `transition_started:build:${started.runId}:build:1`,
            `run_stopped:build:${started.runId}:build:stopped:stalled_on_approval`,
            `report_emitted:report:${started.runId}:report:stopped`,
          ]);

          const reportProc = await ctx.cli(["report", started.runId, "--json"]);
          expect(reportProc.exitCode).toBe(0);
          const reportJson = JSON.parse(reportProc.stdout) as { runId: string; status: string; pipelineMode: string; currentStage: string };
          expect(reportJson.runId).toBe(started.runId);
          expect(reportJson.pipelineMode).toBe("full");
          expect(reportJson.status).toBe("stopped");
          expect(reportJson.currentStage).toBe("build");

          const ghDb = JSON.parse(readFileSync(ctx.ghDbPath, "utf8")) as { create_calls: number; issues: unknown[] };
          expect(ghDb.create_calls).toBe(1);
          expect(ghDb.issues.length).toBe(1);
        } finally {
          builderWaitGate.resolve();
          killVerifiedWorker(spawnedPid, runWorkerMetaPath, runJournalPath);
        }
      });
    });

    test("leading-dot and leading-dash run IDs work in status/resume/report lookup while creation and traversal stay rejected", async () => {
      await withCase("legacy-run-id-lookup", { includeLockPathEnv: true }, async (ctx) => {
        expect(isValidRunId(".legacy-dot", "create")).toBe(false);
        expect(isValidRunId("-legacy-dash", "create")).toBe(false);
        expect(isValidRunId(".legacy-dot", "lookup")).toBe(true);
        expect(isValidRunId("-legacy-dash", "lookup")).toBe(true);
        expect(isValidRunId(".", "lookup")).toBe(false);
        expect(isValidRunId("..", "lookup")).toBe(false);
        expect(isValidRunId("../escape", "lookup")).toBe(false);
        expect(isValidRunId("a/b", "lookup")).toBe(false);
        expect(() => reserveRunDir(resolveRunPaths(ctx.stateDir, ".legacy-dot"))).toThrow("Invalid run ID '.legacy-dot'.");
        expect(() => reserveRunDir(resolveRunPaths(ctx.stateDir, "-legacy-dash"))).toThrow("Invalid run ID '-legacy-dash'.");

        for (const badId of [".", "..", "../escape", "a/b"]) {
          for (const sub of ["status", "resume", "report"] as const) {
            const proc = await ctx.cli([sub, "--", badId]);
            expect(proc.exitCode).toBe(1);
            expect(proc.stderr.trim()).toBe(`fullsend: Invalid run ID '${badId}'.`);
          }
        }

        for (const legacyId of [".legacy-dot", "-legacy-dash"]) {
          const { requestSha256 } = seedRawRunJournal({ stateDir: ctx.stateDir, runId: legacyId, requestText: `Legacy run ${legacyId}\n`, repoDir, baseSha, mcpUrl: ctx.fakeT3.mcpUrl, schemaVersion: "current" });
          const cliIdArgs = legacyId.startsWith("-") ? ["--", legacyId] : [legacyId];

          const statusProc = await ctx.cli(["status", "--json", ...cliIdArgs]);
          expect(statusProc.exitCode).toBe(0);
          const statusJson = JSON.parse(statusProc.stdout) as ReturnType<typeof getRunStatus>;
          expect(statusJson.runId).toBe(legacyId);
          expect(statusJson.status).toBe("running");
          expect(statusJson.requestSha256).toBe(requestSha256);

          const resumeProc = await ctx.cli(["resume", "--json", ...cliIdArgs]);
          expect(resumeProc.exitCode).toBe(2);
          const resumedJson = JSON.parse(resumeProc.stdout) as ReturnType<typeof getRunStatus>;
          expect(resumedJson.runId).toBe(legacyId);
          expect(resumedJson.pipelineMode).toBe("full");
          expect(resumedJson.status).toBe("stopped");
          expect(resumedJson.completedStages).toEqual(["intake", "issue", "preflight"]);

          const reportProc = await ctx.cli(["report", "--json", ...cliIdArgs]);
          expect(reportProc.exitCode).toBe(0);
          const reportJson = JSON.parse(reportProc.stdout) as { runId: string; status: string };
          expect(reportJson.runId).toBe(legacyId);
          expect(reportJson.status).toBe("stopped");
        }

        const detachedDashId = "-legacy-dash-detach";
        const { runPaths: detachedPaths } = seedRawRunJournal({ stateDir: ctx.stateDir, runId: detachedDashId, requestText: "Detached dash legacy run\n", repoDir, baseSha, mcpUrl: ctx.fakeT3.mcpUrl, schemaVersion: "current" });
        let detachedPid: number | undefined;
        try {
          const detachedResumeProc = await ctx.cli(["resume", "--detach", "--json", "--", detachedDashId]);
          expect(detachedResumeProc.exitCode).toBe(0);
          const detachedStart = JSON.parse(detachedResumeProc.stdout) as { runId: string; pid: number; detached: boolean };
          detachedPid = detachedStart.pid;
          expect(detachedStart.runId).toBe(detachedDashId);
          expect(detachedStart.detached).toBe(true);

          const doneDeadline = Date.now() + 10_000;
          let detachedStatus = getRunStatus(detachedDashId, ctx.stateDir);
          while ((detachedStatus.status !== "stopped" || isPidAlive(detachedStart.pid)) && Date.now() < doneDeadline) {
            await Bun.sleep(25);
            detachedStatus = getRunStatus(detachedDashId, ctx.stateDir);
          }
          expect(detachedStatus.runId).toBe(detachedDashId);
          expect(detachedStatus.pipelineMode).toBe("full");
          expect(detachedStatus.status).toBe("stopped");
          expect(detachedStatus.completedStages).toEqual(["intake", "issue", "preflight"]);
          expect(isPidAlive(detachedStart.pid)).toBe(false);
          detachedPid = undefined;
        } finally {
          killVerifiedWorker(detachedPid, detachedPaths.workerMetaPath);
        }
      });
    });

    test("boolean-flag true/false guard allows non-strict --json before sole positional run ID 'false' while still guarding extra positionals and strict flags", async () => {
      await withCase("boolean-flag-guard-scope", { includeLockPathEnv: true }, async (ctx) => {
        const reqFilePath = join(ctx.caseDir, "req.txt");
        writeFileSync(reqFilePath, "request from file\n", "utf8");
        const init = ctx.initRun("Run literally named false.\n", { runId: "false" });

        const statusJsonProc = await ctx.cli(["status", "--json", "false"]);
        expect(statusJsonProc.exitCode).toBe(0);
        const statusJson = JSON.parse(statusJsonProc.stdout) as ReturnType<typeof getRunStatus>;
        expect(statusJson.runId).toBe("false");
        expect(statusJson.requestSha256).toBe(init.requestSha256);

        const statusWithSepProc = await ctx.cli(["status", "--json", "--", "false"]);
        expect(statusWithSepProc.exitCode).toBe(0);
        expect((JSON.parse(statusWithSepProc.stdout) as ReturnType<typeof getRunStatus>).runId).toBe("false");

        const statusNoJsonProc = await ctx.cli(["status", "--no-json", "false"]);
        expect(statusNoJsonProc.exitCode).toBe(0);
        expect(statusNoJsonProc.stdout).toContain("run: false");

        const reportJsonProc = await ctx.cli(["report", "--json", "false"]);
        expect(reportJsonProc.exitCode).toBe(0);
        expect((JSON.parse(reportJsonProc.stdout) as { runId: string }).runId).toBe("false");

        const resumeJsonProc = await ctx.cli(["resume", "--json", "false"]);
        expect(resumeJsonProc.exitCode).toBe(2);
        const resumed = JSON.parse(resumeJsonProc.stdout) as ReturnType<typeof getRunStatus>;
        expect(resumed.runId).toBe("false");
        expect(resumed.pipelineMode).toBe("full");
        expect(resumed.status).toBe("stopped");
        expect(resumed.stage).toBe("key");
        expect(resumed.stopReason).toBe("key_spec_ambiguous");
        expect(resumed.completedStages).toEqual(["intake", "issue", "preflight"]);

        const ghCallsBeforeStart = ctx.ghCreateCalls();
        const startJsonFalse = await ctx.cli(["start", "--json", "false", "--run-id", "fs-start-json-false", "--repo-root", repoDir, "--project-id", TEST_PROJECT_ID]);
        expect(startJsonFalse.exitCode).toBe(1);
        expect(startJsonFalse.stderr.trim()).toBe("fullsend: Boolean option '--json' does not take a value ('false'); omit the value or use '--no-json'.");
        expect(existsSync(join(ctx.stateDir, "runs", "fs-start-json-false"))).toBe(false);
        expect(ctx.ghCreateCalls()).toBe(ghCallsBeforeStart);

        const startJsonSepFalse = await ctx.cli(["start", "--foreground", "--json", "--run-id", "fs-start-json-sep-false", "--repo-root", repoDir, "--project-id", TEST_PROJECT_ID, "--", "false"]);
        expect(startJsonSepFalse.exitCode).toBe(2);
        const startedSepJson = JSON.parse(startJsonSepFalse.stdout) as ReturnType<typeof getRunStatus>;
        expect(startedSepJson.runId).toBe("fs-start-json-sep-false");
        expect(startedSepJson.pipelineMode).toBe("full");
        expect(startedSepJson.status).toBe("stopped");
        expect(startedSepJson.stage).toBe("key");
        expect(startedSepJson.stopReason).toBe("key_spec_ambiguous");
        expect(startedSepJson.completedStages).toEqual(["intake", "issue", "preflight"]);

        for (const [args, flag, val] of [
          [["status", "--json", "false", "extra"], "json", "false"],
          [["status", "false", "--json", "true"], "json", "true"],
          [["start", "--json", "false", "--request-file", reqFilePath, "--repo-root", repoDir], "json", "false"],
          [["resume", "--detach", "false"], "detach", "false"],
          [["resume", "--foreground", "false"], "foreground", "false"],
          [["start", "--detach", "false", "--repo-root", repoDir], "detach", "false"],
          [["start", "--foreground", "true", "--repo-root", repoDir], "foreground", "true"],
        ] as const) {
          const proc = await ctx.cli(args);
          expect(proc.exitCode).toBe(1);
          expect(proc.stderr.trim()).toBe(`fullsend: Boolean option '--${flag}' does not take a value ('${val}'); omit the value or use '--no-${flag}'.`);
        }
      });
    });
  });
});
