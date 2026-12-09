import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeRun } from "./driver.ts";
import { runCli } from "./fullsend.ts";
import { appendJournalEvent, replayJournal, resolveRunPaths } from "./journal.ts";
import { runPipeline } from "./pipeline.ts";
import { REPORT_TIMEOUT_MS, sendPreRunRefusedReport } from "./run_report.ts";
import { FakeReportClock } from "./run_report_lifecycle.ts";
import type { McpClient, McpToolCaller } from "./t3.ts";

interface RecordedReport {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

function createTempGitRepo(): { readonly root: string; readonly repoDir: string; readonly stateDir: string; readonly baseSha: string } {
  const root = mkdtempSync(join(tmpdir(), "fullsend-run-report-test-"));
  const repoDir = join(root, "repo");
  const stateDir = join(root, "state");
  const initProc = Bun.spawnSync(["git", "init", "-b", "main", repoDir], { stdout: "pipe", stderr: "pipe" });
  if (initProc.exitCode !== 0) throw new Error(`git init failed: ${initProc.stderr.toString("utf8")}`);
  Bun.spawnSync(["git", "-C", repoDir, "config", "user.email", "test@example.invalid"]);
  Bun.spawnSync(["git", "-C", repoDir, "config", "user.name", "Test"]);
  writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
  Bun.spawnSync(["git", "-C", repoDir, "add", "README.md"]);
  Bun.spawnSync(["git", "-C", repoDir, "commit", "-m", "init"]);
  const rev = Bun.spawnSync(["git", "-C", repoDir, "rev-parse", "HEAD"], { stdout: "pipe" });
  const baseSha = rev.stdout.toString("utf8").trim();
  return { root, repoDir, stateDir, baseSha };
}

function makeFakeReportMcp(mode: "ok" | "unknown_tool" | "unreachable" | "timeout") {
  const reports: RecordedReport[] = [];
  let connectionAttempts = 0;
  const client: McpToolCaller = {
    async callTool<T = Record<string, unknown>>(toolName: string, args: Record<string, unknown> = {}): Promise<T> {
      reports.push({ toolName, args });
      if (mode === "ok") return {} as T;
      if (mode === "unknown_tool") throw new Error("Unknown tool: fullsend_run_report");
      if (mode === "unreachable") throw new Error("T3 unreachable: ECONNREFUSED");
      return new Promise<T>(() => {});
    },
  };
  const openClient = async () => {
    connectionAttempts += 1;
    return { client };
  };
  return {
    reports,
    openClient,
    getConnectionAttempts: () => connectionAttempts,
  };
}

function countReportWarningsInJournal(journalPath: string): number {
  const raw = readFileSync(journalPath, "utf8").trim();
  if (!raw) return 0;
  let count = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    if ((JSON.parse(line) as { type?: string }).type === "run_report_warning") count += 1;
  }
  return count;
}

describe("fullsend_run_report lifecycle (L4b)", () => {
  test("start, resume, worker, and child run report ordering and originThreadId persistence", async () => {
    const { root, repoDir, stateDir, baseSha } = createTempGitRepo();
    try {
      const mcp = makeFakeReportMcp("ok");
      const clock = new FakeReportClock();
      const order: string[] = [];

      // 1. start --foreground records originThreadId and sends started synchronously BEFORE runPipeline enters intake
      const startCode = await runCli(
        [
          "start",
          "Implement L4b reporting.",
          "--foreground",
          "--run-id",
          "run-start-1",
          "--repo-root",
          repoDir,
          "--repo",
          "owner/repo",
          "--base-sha",
          baseSha,
          "--project-id",
          "proj-1",
          "--mcp-url",
          "http://fake.invalid/mcp",
          "--state-dir",
          stateDir,
        ],
        {
          pipeline: {
            env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-1" },
            reportClock: clock,
            reportOpenClient: async () => {
              const conn = await mcp.openClient();
              return {
                client: {
                  async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) {
                    order.push(`report:${String(args.status)}`);
                    return conn.client.callTool(name, args) as Promise<T>;
                  },
                },
              };
            },
            issueFiler: {
              fileRequestIssue: async () => {
                order.push("pipeline:issue");
                throw new Error("stop here for test");
              },
              findExistingIssue: async () => null,
              createRequestIssue: async () => {
                order.push("pipeline:issue");
                throw new Error("stop here for test");
              },
              verifyRequestIssue: async (q) => ({
                repo: q.repo,
                number: q.number,
                url: "https://github.com/owner/repo/issues/1",
                bodySha256: q.requestSha256,
                createdAt: "2026-01-01T00:00:00Z",
              }),
            },
          },
        },
      );

      expect(startCode).toBe(2);
      expect(order).toEqual(["report:started", "pipeline:issue", "report:stopped"]);
      const journalPath = join(stateDir, "runs", "run-start-1", "journal.jsonl");
      const afterStart = replayJournal(journalPath).state;
      expect(afterStart.originThreadId).toBe("thread-origin-1");
      expect(mcp.reports[0]).toEqual({
        toolName: "fullsend_run_report",
        args: { status: "started", runId: "run-start-1", originThreadId: "thread-origin-1" },
      });

      // 2. resume that stays stopped (owner_decision without --answer) sends NO reports and opens NO connection
      appendJournalEvent(journalPath, {
        runId: "run-start-1",
        type: "run_stopped",
        stage: "intake",
        transitionId: "run-start-1:owner-stop",
        payload: { stopReason: "owner_decision", question: "Choose option A or B?" },
      });
      const blockedMcp = makeFakeReportMcp("ok");
      const blockedCode = await runCli(
        ["resume", "run-start-1", "--foreground", "--state-dir", stateDir, "--mcp-url", "http://fake.invalid/mcp"],
        {
          pipeline: {
            env: { ...process.env, T3CODE_THREAD_ID: "thread-other-shell" },
            reportClock: clock,
            reportOpenClient: blockedMcp.openClient,
          },
        },
      );
      expect(blockedCode).toBe(2);
      expect(blockedMcp.reports).toEqual([]);
      expect(blockedMcp.getConnectionAttempts()).toBe(0);

      // 3. resume --answer proceeds and sends started using persisted originThreadId (never resuming shell's thread id)
      const proceedMcp = makeFakeReportMcp("ok");
      const proceedCode = await runCli(
        [
          "resume",
          "run-start-1",
          "--foreground",
          "--answer",
          "Option A",
          "--state-dir",
          stateDir,
          "--mcp-url",
          "http://fake.invalid/mcp",
        ],
        {
          pipeline: {
            env: { ...process.env, T3CODE_THREAD_ID: "thread-other-shell" },
            reportClock: clock,
            reportOpenClient: proceedMcp.openClient,
            issueFiler: {
              fileRequestIssue: async () => {
                throw new Error("stop after resume");
              },
              findExistingIssue: async () => null,
              createRequestIssue: async () => ({ number: 1, url: "https://github.com/owner/repo/issues/1" }),
              verifyRequestIssue: async (q) => ({
                repo: q.repo,
                number: q.number,
                url: "https://github.com/owner/repo/issues/1",
                bodySha256: q.requestSha256,
                createdAt: "2026-01-01T00:00:00Z",
              }),
            },
          },
        },
      );
      expect(proceedCode).toBe(2);
      expect(proceedMcp.reports[0]).toEqual({
        toolName: "fullsend_run_report",
        args: { status: "started", runId: "run-start-1", originThreadId: "thread-origin-1" },
      });
      expect(replayJournal(journalPath).state.originThreadId).toBe("thread-origin-1");

      // 4. child run created with splitParent never records originThreadId and never reports
      const childInit = initializeRun({
        requestBytes: Buffer.from("Child part.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "owner/repo",
        baseSha,
        projectId: "proj-1",
        stateDir,
        runId: "run-child-1",
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-1" },
        splitParent: { runId: "run-start-1", partId: "P1" },
      });
      expect(childInit.originThreadId).toBeUndefined();
      expect(replayJournal(childInit.runPaths.journalPath).state.originThreadId).toBeUndefined();
      const childMcp = makeFakeReportMcp("ok");
      const childFinal = await runPipeline("run-child-1", {
        stateDir,
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-1" },
        reportClock: clock,
        reportOpenClient: childMcp.openClient,
        issueFiler: {
          fileRequestIssue: async () => {
            throw new Error("child stop");
          },
          findExistingIssue: async () => null,
          createRequestIssue: async () => ({ number: 1, url: "https://github.com/owner/repo/issues/1" }),
          verifyRequestIssue: async (q) => ({
            repo: q.repo,
            number: q.number,
            url: "https://github.com/owner/repo/issues/1",
            bodySha256: q.requestSha256,
            createdAt: "2026-01-01T00:00:00Z",
          }),
        },
      });
      expect(childFinal.status).toBe("stopped");
      expect(childMcp.reports).toEqual([]);
      expect(childMcp.getConnectionAttempts()).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("heartbeat timing, cleanup on exit, stopped question, and crash reporting in runPipeline", async () => {
    const { root, repoDir, stateDir, baseSha } = createTempGitRepo();
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Worker heartbeat test.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "owner/repo",
        baseSha,
        projectId: "proj-1",
        stateDir,
        runId: "run-hb-1",
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-2" },
      });
      expect(init.originThreadId).toBe("thread-origin-2");

      // 1. Worker runPipeline sends NO started, sends 2 heartbeats over 1,250,000 ms, sends stopped, and 0 after exit
      const clock = new FakeReportClock();
      const mcp = makeFakeReportMcp("ok");
      const finalState = await runPipeline("run-hb-1", {
        stateDir,
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "thread-worker-env" },
        reportClock: clock,
        reportOpenClient: mcp.openClient,
        issueFiler: {
          fileRequestIssue: async () => {
            await clock.advance(1_250_000);
            throw new Error("Simulated stop after 2 heartbeats");
          },
          findExistingIssue: async () => null,
          createRequestIssue: async () => {
            await clock.advance(1_250_000);
            throw new Error("Simulated stop after 2 heartbeats");
          },
          verifyRequestIssue: async (q) => ({
            repo: q.repo,
            number: q.number,
            url: "https://github.com/owner/repo/issues/1",
            bodySha256: q.requestSha256,
            createdAt: "2026-01-01T00:00:00Z",
          }),
        },
      });
      expect(finalState.status).toBe("stopped");
      const countAtExit = mcp.reports.length;
      await clock.advance(1_800_000);
      expect(mcp.reports.length).toBe(countAtExit);
      expect(mcp.reports.map((r) => r.args.status)).toEqual(["heartbeat", "heartbeat", "stopped"]);
      expect(mcp.reports.every((r) => r.args.originThreadId === "thread-origin-2")).toBe(true);
      expect(mcp.reports[2]!.args.question).toBe(finalState.runStopped?.question);

      // 2. Unhandled crash error surfaces and sends stopped with error message + fullsend resume <runId>
      const crashInit = initializeRun({
        requestBytes: Buffer.from("Crash test.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "owner/repo",
        baseSha,
        projectId: "proj-1",
        stateDir,
        runId: "run-crash-1",
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-2" },
      });
      expect(crashInit.originThreadId).toBe("thread-origin-2");
      const crashClock = new FakeReportClock();
      const crashMcp = makeFakeReportMcp("ok");
      let caught: unknown;
      try {
        await runPipeline("run-crash-1", {
          stateDir,
          mcpUrl: "http://fake.invalid/mcp",
          env: { ...process.env, T3CODE_THREAD_ID: "" },
          reportClock: crashClock,
          reportOpenClient: crashMcp.openClient,
          onCheckpoint: async () => {
            await crashClock.advance(600_000);
            throw new Error("Disk full during build");
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("Disk full during build");
      await crashClock.advance(1_800_000);
      expect(crashMcp.reports.map((r) => r.args.status)).toEqual(["heartbeat", "stopped"]);
      const crashQ = String(crashMcp.reports[1]!.args.question ?? "");
      expect(crashQ.includes("Disk full during build")).toBe(true);
      expect(crashQ.includes("fullsend resume run-crash-1")).toBe(true);

      // 3. Setup failure (run.lock is a directory) after `started` was already sent (foreground start /
      //    worker) sends exactly one stopped carrying the error and the resume command.
      initializeRun({
        requestBytes: Buffer.from("Setup crash test.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "owner/repo",
        baseSha,
        projectId: "proj-1",
        stateDir,
        runId: "run-setup-crash-1",
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-2" },
      });
      const setupLockPath = resolveRunPaths(stateDir, "run-setup-crash-1").lockPath;
      rmSync(setupLockPath, { force: true });
      mkdirSync(setupLockPath);
      const setupMcp = makeFakeReportMcp("ok");
      let setupCaught: unknown;
      try {
        await runPipeline("run-setup-crash-1", {
          stateDir,
          mcpUrl: "http://fake.invalid/mcp",
          env: { ...process.env, T3CODE_THREAD_ID: "" },
          reportClock: new FakeReportClock(),
          reportOpenClient: setupMcp.openClient,
        });
      } catch (err) {
        setupCaught = err;
      }
      expect((setupCaught as NodeJS.ErrnoException).code).toBe("EISDIR");
      expect(setupMcp.reports.map((r) => [r.args.status, r.args.runId, r.args.originThreadId])).toEqual([
        ["stopped", "run-setup-crash-1", "thread-origin-2"],
      ]);
      expect(setupMcp.reports[0]!.args.question).toBe(
        `Run crashed with an unhandled error: ${(setupCaught as Error).message}. Resume with: fullsend resume run-setup-crash-1`,
      );

      //    The same setup failure on a resume that sends its own `started` never proceeded: no report, no connection.
      const resumeSetupMcp = makeFakeReportMcp("ok");
      let resumeSetupCaught: unknown;
      try {
        await runPipeline("run-setup-crash-1", {
          stateDir,
          mcpUrl: "http://fake.invalid/mcp",
          env: { ...process.env, T3CODE_THREAD_ID: "" },
          reportClock: new FakeReportClock(),
          reportOpenClient: resumeSetupMcp.openClient,
          sendStartedOnProceed: true,
        });
      } catch (err) {
        resumeSetupCaught = err;
      }
      expect((resumeSetupCaught as NodeJS.ErrnoException).code).toBe("EISDIR");
      expect(resumeSetupMcp.reports).toEqual([]);
      expect(resumeSetupMcp.getConnectionAttempts()).toBe(0);

      // 4. A heartbeat still waiting for its connection when the run stops is never dispatched afterwards.
      initializeRun({
        requestBytes: Buffer.from("Late heartbeat test.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "owner/repo",
        baseSha,
        projectId: "proj-1",
        stateDir,
        runId: "run-late-hb-1",
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-2" },
      });
      const lateClock = new FakeReportClock();
      const lateMcp = makeFakeReportMcp("ok");
      let releaseHeldConnection!: () => void;
      const heldConnection = new Promise<void>((resolve) => {
        releaseHeldConnection = resolve;
      });
      let lateOpenCalls = 0;
      let heldConnectionClosed = 0;
      const lateOpenClient = async () => {
        lateOpenCalls += 1;
        if (lateOpenCalls === 1) {
          await heldConnection;
          const conn = await lateMcp.openClient();
          return {
            ...conn,
            owned: {
              close: async () => {
                heldConnectionClosed += 1;
              },
            } as unknown as McpClient,
          };
        }
        return lateMcp.openClient();
      };
      const stopIssue = async (): Promise<never> => {
        await lateClock.advance(600_000);
        throw new Error("Simulated stop while a heartbeat is pending");
      };
      const lateState = await runPipeline("run-late-hb-1", {
        stateDir,
        mcpUrl: "http://fake.invalid/mcp",
        env: { ...process.env, T3CODE_THREAD_ID: "" },
        reportClock: lateClock,
        reportOpenClient: lateOpenClient,
        issueFiler: {
          fileRequestIssue: stopIssue,
          findExistingIssue: async () => null,
          createRequestIssue: stopIssue,
          verifyRequestIssue: async (q) => ({
            repo: q.repo,
            number: q.number,
            url: "https://github.com/owner/repo/issues/1",
            bodySha256: q.requestSha256,
            createdAt: "2026-01-01T00:00:00Z",
          }),
        },
      });
      expect(lateState.status).toBe("stopped");
      expect(lateMcp.reports.map((r) => r.args.status)).toEqual(["stopped"]);
      releaseHeldConnection();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(lateMcp.reports.map((r) => r.args.status)).toEqual(["stopped"]);
      expect(heldConnectionClosed).toBe(1);
      await lateClock.advance(REPORT_TIMEOUT_MS);
      expect(countReportWarningsInJournal(resolveRunPaths(stateDir, "run-late-hb-1").journalPath)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pre-run refused helper sends refused with no runId when thread id is set, and warns to stderr on failure", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "fullsend-refused-test-"));
    try {
      const okMcp = makeFakeReportMcp("ok");
      const okStderr: string[] = [];
      const okRes = await sendPreRunRefusedReport({
        question: "Repo is locked on GitHub; add it to lockedRepos.",
        stateDir: tmpDir,
        env: { T3CODE_THREAD_ID: "thread-origin-3" },
        openClient: okMcp.openClient,
        stderrWrite: (line) => okStderr.push(line),
      });
      expect(okRes).toEqual({ sent: true, ok: true });
      expect(okStderr).toEqual([]);
      expect(okMcp.reports).toEqual([
        {
          toolName: "fullsend_run_report",
          args: {
            status: "refused",
            originThreadId: "thread-origin-3",
            question: "Repo is locked on GitHub; add it to lockedRepos.",
          },
        },
      ]);

      const failMcp = makeFakeReportMcp("unknown_tool");
      const failStderr: string[] = [];
      const failRes = await sendPreRunRefusedReport({
        question: "Repo is locked.",
        stateDir: tmpDir,
        env: { T3CODE_THREAD_ID: "thread-origin-3" },
        openClient: failMcp.openClient,
        stderrWrite: (line) => failStderr.push(line),
      });
      expect(failRes).toEqual({
        sent: true,
        ok: false,
        warning: "fullsend_run_report(refused) failed (unknown_tool): Unknown tool: fullsend_run_report",
      });
      expect(failStderr).toEqual([
        "warning: fullsend_run_report(refused) failed (unknown_tool): Unknown tool: fullsend_run_report\n",
      ]);

      const noThreadMcp = makeFakeReportMcp("ok");
      const noThreadRes = await sendPreRunRefusedReport({
        question: "Repo is locked.",
        stateDir: tmpDir,
        env: {},
        openClient: noThreadMcp.openClient,
      });
      expect(noThreadRes).toEqual({ sent: false, ok: true });
      expect(noThreadMcp.reports).toEqual([]);
      expect(noThreadMcp.getConnectionAttempts()).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("report failures (unknown_tool, unreachable, timeout) leave outcome unchanged and deduplicate journal warnings", async () => {
    const { root, repoDir, stateDir, baseSha } = createTempGitRepo();
    try {
      // 1. unknown_tool across started + 2 heartbeats + stopped -> outcome unchanged, 1 deduplicated journal warning
      const unknownClock = new FakeReportClock();
      const unknownMcp = makeFakeReportMcp("unknown_tool");
      const unknownCode = await runCli(
        [
          "start",
          "Unknown tool resilience.",
          "--foreground",
          "--run-id",
          "run-fail-1",
          "--repo-root",
          repoDir,
          "--repo",
          "owner/repo",
          "--base-sha",
          baseSha,
          "--project-id",
          "proj-1",
          "--mcp-url",
          "http://fake.invalid/mcp",
          "--state-dir",
          stateDir,
        ],
        {
          pipeline: {
            env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-4" },
            reportClock: unknownClock,
            reportOpenClient: unknownMcp.openClient,
            issueFiler: {
              fileRequestIssue: async () => {
                await unknownClock.advance(1_200_000);
                throw new Error("stop after unknown_tool heartbeats");
              },
              findExistingIssue: async () => null,
              createRequestIssue: async () => {
                await unknownClock.advance(1_200_000);
                throw new Error("stop after unknown_tool heartbeats");
              },
              verifyRequestIssue: async (q) => ({
                repo: q.repo,
                number: q.number,
                url: "https://github.com/owner/repo/issues/1",
                bodySha256: q.requestSha256,
                createdAt: "2026-01-01T00:00:00Z",
              }),
            },
          },
        },
      );
      expect(unknownCode).toBe(2);
      expect(unknownMcp.reports.map((r) => r.args.status)).toEqual(["started", "heartbeat", "heartbeat", "stopped"]);
      const jp1 = join(stateDir, "runs", "run-fail-1", "journal.jsonl");
      expect(countReportWarningsInJournal(jp1)).toBe(1);

      // 2. timeout hits 10,000 ms limit on started, then proceeds and leaves run outcome unchanged
      const timeoutClock = new FakeReportClock();
      const timeoutMcp = makeFakeReportMcp("timeout");
      let startDone = false;
      const startPromise = runCli(
        [
          "start",
          "Timeout resilience.",
          "--foreground",
          "--run-id",
          "run-fail-2",
          "--repo-root",
          repoDir,
          "--repo",
          "owner/repo",
          "--base-sha",
          baseSha,
          "--project-id",
          "proj-1",
          "--mcp-url",
          "http://fake.invalid/mcp",
          "--state-dir",
          stateDir,
        ],
        {
          pipeline: {
            env: { ...process.env, T3CODE_THREAD_ID: "thread-origin-4" },
            reportClock: timeoutClock,
            reportOpenClient: timeoutMcp.openClient,
            issueFiler: {
              fileRequestIssue: async () => {
                throw new Error("stop after timeout started");
              },
              findExistingIssue: async () => null,
              createRequestIssue: async () => {
                throw new Error("stop after timeout started");
              },
              verifyRequestIssue: async (q) => ({
                repo: q.repo,
                number: q.number,
                url: "https://github.com/owner/repo/issues/1",
                bodySha256: q.requestSha256,
                createdAt: "2026-01-01T00:00:00Z",
              }),
            },
          },
        },
      ).then((code) => {
        startDone = true;
        return code;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(REPORT_TIMEOUT_MS).toBe(10_000);
      expect(startDone).toBe(false);
      await timeoutClock.advance(10_000);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await timeoutClock.advance(10_000);
      const timeoutCode = await startPromise;
      expect(timeoutCode).toBe(2);
      expect(timeoutMcp.reports.map((r) => r.args.status)).toEqual(["started", "stopped"]);
      const jp2 = join(stateDir, "runs", "run-fail-2", "journal.jsonl");
      expect(countReportWarningsInJournal(jp2)).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
