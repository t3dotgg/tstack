import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, } from "node:path";
import { getRunStatus, initializeRun } from "./driver.ts";
import {
  canonicalizePath,
  isPidAlive,
  
  isValidRunId,
  parseJournalFile,
  
  repairJournalTail,
  replayJournal,
  reserveRunDir,
  resolveRunPaths,
} from "./journal.ts";
import { type PipelineCheckpoint, prepareDetachedResume, runPipeline } from "./pipeline.ts";
import {
  
  createDriverCase,
  createPipelineCheckpointWorkerScript,
  
  
  
  initTempGitRepo,
  injectBuilderWaitingFault,
  killVerifiedWorker,
  
  noContractOutput,
  
  runCliAsync,
  seedRawRunJournal,
  spawnAndSigkillWorker,
  startFullPipelineT3,
  TEST_PROJECT_ID,
  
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
  });

  describe("early-stage SIGKILL and crash recovery", () => {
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

        const flockEnv = { ...ctx.cliEnv, FULLSEND_DIFFERENTIAL_HARNESS: "1" };
        const results = await Promise.all([
          ctx.cli(["resume", init.runId, "--json"], flockEnv),
          ctx.cli(["resume", init.runId, "--json"], flockEnv),
          ctx.cli(["resume", init.runId, "--json"], flockEnv),
        ]);
        const winners = results.filter((r) => r.exitCode === 2);
        const lockedOut = results.filter((r) => r.exitCode === 1);
        expect(winners.length).toBe(1);
        expect(lockedOut.length).toBe(2);
        for (const fail of lockedOut) {
          expect(fail.stderr.trim()).toBe(`fullsend: Run lock '${init.runPaths.lockPath}' is held by an active worker.`);
        }
        expect(ctx.ghCreateCalls()).toBe(1);
        const keyWriterAThreads = ctx.threadsMatching("key_writer_a");
        expect(keyWriterAThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:key_writer_a:${baseSha}`).length).toBe(1);
        expect(keyWriterAThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:harness:write:${baseSha}`).length).toBe(1);
        expect(keyWriterAThreads.length).toBe(2);
        expect(ctx.threadsMatching("key_writer_b").length).toBe(1);
        const arbiterThreads = ctx.threadsMatching("arbiter");
        expect(arbiterThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:arbitrate:${baseSha}`).length).toBe(1);
        expect(arbiterThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:harness:na-arbiter:${baseSha}`).length).toBe(1);
        expect(arbiterThreads.length).toBe(2);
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
        const baseEnv: Record<string, string | undefined> = { ...ctx.cliEnv, FULLSEND_DIFFERENTIAL_HARNESS: "1" };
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
        const keyWriterAThreads = ctx.threadsMatching("key_writer_a");
        expect(keyWriterAThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:key_writer_a:${baseSha}`).length).toBe(1);
        expect(keyWriterAThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:harness:write:${baseSha}`).length).toBe(1);
        expect(keyWriterAThreads.length).toBe(2);
        expect(ctx.threadsMatching("key_writer_b").length).toBe(1);
        const arbiterThreads = ctx.threadsMatching("arbiter");
        expect(arbiterThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:arbitrate:${baseSha}`).length).toBe(1);
        expect(arbiterThreads.filter((t) => t.clientRequestId === `fullsend:${init.runId}:key:harness:na-arbiter:${baseSha}`).length).toBe(1);
        expect(arbiterThreads.length).toBe(2);
        expect(ctx.ghCreateCalls()).toBe(1);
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
