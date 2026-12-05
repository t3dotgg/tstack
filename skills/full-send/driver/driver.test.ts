import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type DriverCheckpoint, getRunStatus, initializeRun, runDriver } from "./driver.ts";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server } from "./fake_t3.ts";
import { assertCommitLockedGradeResult, type GradeRequest, type GradeResult } from "./grader.ts";
import { GhIssueFiler, parseGitHubRepoSlug } from "./issue.ts";
import {
  appendJournalEntry,
  canonicalizePath,
  captureRequestVerbatim,
  isPidAlive,
  isRunLockHeld,
  isValidRunId,
  readWorkerMeta,
  replayJournal,
  reserveRunDir,
  resolveRunPaths,
} from "./journal.ts";
import { defaultLockPath } from "./lock.ts";
import { getFileModeOctal } from "./t3.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const FULLSEND_BIN = join(SCRIPT_DIR, "..", "scripts", "fullsend");
const DRIVER_MODULE = join(SCRIPT_DIR, "driver.ts");
const T3_MODULE = join(SCRIPT_DIR, "t3.ts");
const TEST_PROJECT_ID = "proj-test-1";

function expectedSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function initTempGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const runGit = (args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  };
  runGit(["init", "-b", "main"]);
  runGit(["config", "user.name", "tstack-test"]);
  runGit(["config", "user.email", "test@example.invalid"]);
  runGit(["remote", "add", "origin", "https://github.com/BrettHamlin/tstack.git"]);
  writeFileSync(join(dir, "README.md"), "# test repo\n");
  runGit(["add", "README.md"]);
  runGit(["commit", "-m", "initial"]);
  return runGit(["rev-parse", "HEAD"]);
}

function createFakeGhScript(dir: string, dbPath: string): string {
  const scriptPath = join(dir, "fake-gh");
  const script = `#!/usr/bin/env python3
import json, os, sys

db_path = ${JSON.stringify(dbPath)}
def load_db():
    if os.path.exists(db_path):
        with open(db_path, "r", encoding="utf-8") as f:
            return json.load(f)
    return {"next_number": 41, "create_calls": 0, "issues": []}

def save_db(db):
    tmp = db_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(db, f)
    os.replace(tmp, db_path)

args = sys.argv[1:]
if len(args) >= 2 and args[0] == "issue" and args[1] == "create":
    repo = ""
    title = ""
    body_file = None
    i = 2
    while i < len(args):
        if args[i] == "--repo":
            repo = args[i + 1]; i += 2
        elif args[i] == "--title":
            title = args[i + 1]; i += 2
        elif args[i] == "--body-file":
            body_file = args[i + 1]; i += 2
        else:
            sys.stderr.write(f"unexpected flag in fake-gh issue create: {args[i]}\\n")
            sys.exit(2)
    if body_file != "-":
        sys.stderr.write(f"fake-gh requires --body-file -, got {body_file!r}\\n")
        sys.exit(2)
    body = sys.stdin.buffer.read().decode("utf-8")
    db = load_db()
    db["create_calls"] += 1
    num = db["next_number"]
    db["next_number"] += 1
    url = f"https://github.com/{repo}/issues/{num}"
    db["issues"].append({
        "number": num,
        "url": url,
        "title": title,
        "body": body,
        "createdAt": "2026-12-03T12:00:00Z",
        "repo": repo,
    })
    save_db(db)
    print(url)
    sys.exit(0)

if len(args) == 7 and args[0] == "issue" and args[1] == "view":
    if args[3] != "--repo" or args[5] != "--json":
        sys.stderr.write(f"unexpected issue view args: {args}\\n")
        sys.exit(2)
    num = int(args[2])
    repo = args[4]
    fields = [f.strip() for f in args[6].split(",") if f.strip()]
    db = load_db()
    for item in db["issues"]:
        if item["number"] == num and item["repo"] == repo:
            out = {k: item[k] for k in fields if k in item}
            print(json.dumps(out))
            sys.exit(0)
    sys.stderr.write(f"issue {num} not found in {repo}\\n")
    sys.exit(1)

if len(args) == 10 and args[0] == "issue" and args[1] == "list":
    if (
        args[2] != "--repo"
        or args[4] != "--state"
        or args[5] != "all"
        or args[6] != "--json"
        or args[8] != "--limit"
        or args[9] != "100"
    ):
        sys.stderr.write(f"unexpected issue list args: {args}\\n")
        sys.exit(2)
    repo = args[3]
    fields = [f.strip() for f in args[7].split(",") if f.strip()]
    db = load_db()
    matched = [
        {k: it[k] for k in fields if k in it}
        for it in db["issues"]
        if it["repo"] == repo
    ]
    print(json.dumps(matched))
    sys.exit(0)

sys.stderr.write(f"unsupported fake-gh args: {args}\\n")
sys.exit(2)
`;
  writeFileSync(scriptPath, script, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

function createCheckpointWorkerScript(dir: string): string {
  const scriptPath = join(dir, "checkpoint-worker.ts");
  const source = `import { runDriver } from ${JSON.stringify(DRIVER_MODULE)};
import { McpClient } from ${JSON.stringify(T3_MODULE)};

const [runId, stateDir, mcpUrl, token, stopAt] = process.argv.slice(2);
if (!runId || !stateDir || !mcpUrl || !token || !stopAt) {
  throw new Error("Missing worker arguments.");
}

if (stopAt === "lost_launch_reply") {
  const realClient = new McpClient({ mcpUrl, token });
  await realClient.initialize();
  const stallingClient = {
    async callTool(name: string, args: Record<string, unknown> = {}) {
      const res = await realClient.callTool(name, args);
      if (name === "t3_thread_launch") {
        process.stdout.write("READY:lost_launch_reply\\n");
        await new Promise<void>(() => {});
      }
      return res;
    },
  };
  await runDriver(runId, { stateDir, client: stallingClient, token });
} else {
  await runDriver(runId, {
    stateDir,
    mcpUrl,
    token,
    onCheckpoint: async (point) => {
      if (point === stopAt) {
        process.stdout.write(\`READY:\${point}\\n\`);
        await new Promise<void>(() => {});
      }
    },
  });
}
`;
  writeFileSync(scriptPath, source, { mode: 0o700 });
  return scriptPath;
}

async function waitForReadyLine(
  stream: ReadableStream<Uint8Array>,
  expectedMarker: string,
  timeoutMs = 10_000,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(remaining).then(() => ({ timeout: true as const })),
      ]);
      if ("timeout" in next) {
        throw new Error(`Timed out waiting for worker marker '${expectedMarker}'. Partial output: ${buf}`);
      }
      if (next.done) {
        throw new Error(`Worker exited before emitting '${expectedMarker}'. Output: ${buf}`);
      }
      buf += decoder.decode(next.value, { stream: true });
      if (buf.includes(`${expectedMarker}\n`)) return;
    }
    throw new Error(`Timed out waiting for '${expectedMarker}'.`);
  } finally {
    reader.releaseLock();
  }
}

describe("full-send driver skeleton, crash recovery, and CLI", () => {
  let tmpDir: string;
  let repoDir: string;
  let baseSha: string;
  let checkpointWorkerScript: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-driver-skeleton-"));
    repoDir = join(tmpDir, "target-repo");
    baseSha = initTempGitRepo(repoDir);
    checkpointWorkerScript = createCheckpointWorkerScript(tmpDir);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function runCliAsync(args: string[], env: Record<string, string | undefined>) {
    const proc = Bun.spawn([FULLSEND_BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { pid: proc.pid, exitCode, stdout, stderr };
  }

  function readRawJournalRecords(journalPath: string): Array<{
    readonly seq: number;
    readonly runId: string;
    readonly type: string;
    readonly stage: string;
    readonly transitionId: string;
    readonly workerPid?: number;
  }> {
    return readFileSync(journalPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const parsed = JSON.parse(line) as {
          seq: number;
          runId: string;
          type: string;
          stage: string;
          transitionId: string;
          payload?: { pid?: number };
        };
        return {
          seq: parsed.seq,
          runId: parsed.runId,
          type: parsed.type,
          stage: parsed.stage,
          transitionId: parsed.transitionId,
          ...(parsed.type === "worker_started" ? { workerPid: parsed.payload?.pid } : {}),
        };
      });
  }

  function expectedTransitionIdForEvent(runId: string, event: string, workerPid: number): string {
    const [type, stage] = event.split(":");
    if (type === "run_created") return `${runId}:init`;
    if (type === "worker_started") return `${runId}:worker:${workerPid}`;
    if (type === "run_completed") return `${runId}:complete`;
    return `${runId}:${stage}:1`;
  }

  function expectedRawRecords(
    runId: string,
    events: ReadonlyArray<string>,
    workerPids: ReadonlyArray<number>,
  ): Array<{
    readonly seq: number;
    readonly runId: string;
    readonly type: string;
    readonly stage: string;
    readonly transitionId: string;
    readonly workerPid?: number;
  }> {
    let workerIdx = 0;
    return events.map((ev, idx) => {
      const [type, stage] = ev.split(":");
      const pid = type === "worker_started" ? workerPids[workerIdx++]! : 0;
      return {
        seq: idx + 1,
        runId,
        type: type!,
        stage: stage!,
        transitionId: expectedTransitionIdForEvent(runId, ev, pid),
        ...(type === "worker_started" ? { workerPid: pid } : {}),
      };
    });
  }

  function readGhCreateCalls(ghDbPath: string): number {
    if (!existsSync(ghDbPath)) return 0;
    return (JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number }).create_calls;
  }

  const FULL_RUN_STAGE_EVENTS: ReadonlyArray<string> = [
    "run_created:intake",
    "worker_started:intake",
    "transition_started:intake",
    "transition_completed:intake",
    "transition_started:issue",
    "transition_progress:issue",
    "transition_progress:issue",
    "transition_completed:issue",
    "transition_started:preflight",
    "transition_completed:preflight",
    "transition_started:ready",
    "transition_progress:ready",
    "transition_completed:ready",
    "run_completed:ready",
  ];

  function expectedPostRecoveryEvents(preKillEvents: ReadonlyArray<string>): string[] {
    const resumeStage = preKillEvents.at(-1)!.split(":")[1]!;
    const remaining = FULL_RUN_STAGE_EVENTS.slice(preKillEvents.length);
    return [...preKillEvents, `worker_started:${resumeStage}`, ...remaining];
  }

  function assertWaitTargetedLaunchedRun(
    calls: ReadonlyArray<{ readonly toolName: string; readonly args: Record<string, unknown> }>,
    launched: { readonly threadId: string; readonly runId: string },
    expectedWaitCalls: number,
  ): void {
    const waitCalls = calls.filter((c) => c.toolName === "t3_thread_wait");
    expect(waitCalls.length).toBe(expectedWaitCalls);
    for (const call of waitCalls) {
      expect(call.args.threadId).toBe(launched.threadId);
      expect(call.args.runId).toBe(launched.runId);
      expect(call.args.untilOutput).toBe(true);
    }
  }

  async function spawnAndSigkillAtCheckpoint(opts: {
    readonly runId: string;
    readonly stateDir: string;
    readonly journalPath: string;
    readonly lockPath: string;
    readonly mcpUrl: string;
    readonly token: string;
    readonly fakeGh: string;
    readonly stopAt: DriverCheckpoint | "lost_launch_reply";
    readonly beforeKillAssert?: (workerPid: number) => void;
  }): Promise<number> {
    const bunBin = Bun.which("bun")!;
    const child = Bun.spawn(
      [bunBin, checkpointWorkerScript, opts.runId, opts.stateDir, opts.mcpUrl, opts.token, opts.stopAt],
      {
        env: { ...process.env, TSTACK_GH: opts.fakeGh },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const workerPid = child.pid;
    try {
      await waitForReadyLine(child.stdout, `READY:${opts.stopAt}`);
      // Verify the worker journaled its exact PID, holds the OS flock on run.lock, and reached the exact checkpoint.
      expect(replayJournal(opts.journalPath).state.workerPid).toBe(workerPid);
      expect(isRunLockHeld(opts.lockPath)).toBe(true);
      const lockOwner = JSON.parse(readFileSync(opts.lockPath, "utf8")) as { pid: number };
      expect(lockOwner.pid).toBe(workerPid);
      opts.beforeKillAssert?.(workerPid);

      process.kill(workerPid, "SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(isPidAlive(workerPid)).toBe(false);
      // OS automatically releases the kernel flock upon SIGKILL while keeping the stable lock inode on disk.
      expect(existsSync(opts.lockPath)).toBe(true);
      expect(isRunLockHeld(opts.lockPath)).toBe(false);
      return workerPid;
    } catch (err) {
      if (isPidAlive(workerPid)) {
        try {
          process.kill(workerPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      throw err;
    }
  }

  test("request capture preserves verbatim bytes, 0600/0700 perms, independent SHA-256, rejects in-repo/subdir/..name stateDir, and refuses duplicate runId", () => {
    const rawText = "Fix CSV parser: keep `$HOME`, 'single', \"double\", `ticks`, and trailing spaces   \nLine 2\n";
    const rawBytes = Buffer.from(rawText, "utf8");
    const independentDigest = expectedSha256(rawBytes);
    const canonicalRepo = canonicalizePath(repoDir);

    const insideRepoStateDir = join(repoDir, ".fullsend-state");
    expect(() =>
      initializeRun({
        requestBytes: rawBytes,
        repoRoot: repoDir,
        stateDir: insideRepoStateDir,
      }),
    ).toThrow(new Error(`State dir '${resolve(insideRepoStateDir)}' must live outside target repo '${canonicalRepo}'.`));

    // Path starting with ".." inside repo (not parent traversal) must still be refused.
    const dotDotPrefixed = join(repoDir, "..fullsend");
    expect(() =>
      initializeRun({
        requestBytes: rawBytes,
        repoRoot: repoDir,
        stateDir: dotDotPrefixed,
      }),
    ).toThrow(new Error(`State dir '${resolve(dotDotPrefixed)}' must live outside target repo '${canonicalRepo}'.`));

    // Starting from a subdirectory must still check containment against the Git top-level root.
    const subDir = join(repoDir, "nested", "sub");
    mkdirSync(subDir, { recursive: true });
    const siblingInRepo = join(repoDir, "other-state");
    expect(() =>
      initializeRun({
        requestBytes: rawBytes,
        repoRoot: subDir,
        stateDir: siblingInRepo,
      }),
    ).toThrow(new Error(`State dir '${resolve(siblingInRepo)}' must live outside target repo '${canonicalRepo}'.`));

    const stateDir = join(tmpDir, "state-verbatim");
    const init = initializeRun({
      runId: "fs-fixed-dup-check",
      requestBytes: rawBytes,
      repoRoot: subDir,
      projectId: TEST_PROJECT_ID,
      stateDir,
    });
    expect(getFileModeOctal(init.runPaths.runDir)).toBe(0o700);
    expect(getFileModeOctal(init.runPaths.requestPath)).toBe(0o600);
    expect(getFileModeOctal(init.runPaths.journalPath)).toBe(0o600);
    const onDisk = readFileSync(init.runPaths.requestPath);
    const journalBeforeDup = readFileSync(init.runPaths.journalPath);
    expect(onDisk.equals(rawBytes)).toBe(true);
    expect(init.requestSha256).toBe(independentDigest);
    expect(init.baseSha).toBe(baseSha);
    expect(init.repoRoot).toBe(canonicalRepo);
    expect(init.repoSlug).toBe("BrettHamlin/tstack");
    expect(init.projectId).toBe(TEST_PROJECT_ID);

    // Duplicate --run-id is refused without touching existing request.txt or journal.jsonl.
    expect(() =>
      initializeRun({
        runId: "fs-fixed-dup-check",
        requestBytes: Buffer.from("OVERWRITE ATTEMPT\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
      }),
    ).toThrow(new Error(`Run 'fs-fixed-dup-check' already exists at '${init.runPaths.runDir}'.`));
    expect(readFileSync(init.runPaths.requestPath).equals(rawBytes)).toBe(true);
    expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeDup)).toBe(true);
  });

  test("GhIssueFiler sends verbatim bytes via stdin, verifies body, and reconciles via direct repo issue list (no --search)", async () => {
    expect(parseGitHubRepoSlug("https://github.com/BrettHamlin/tstack.git")).toBe("BrettHamlin/tstack");
    expect(parseGitHubRepoSlug("git@github.com:BrettHamlin/tstack.git")).toBe("BrettHamlin/tstack");

    const reqBytes = Buffer.from("Line 1 with $SHELL & `cmd`\nLine 2  \n", "utf8");
    const reqSha = expectedSha256(reqBytes);
    const stored: Array<{ number: number; url: string; title: string; body: string; createdAt: string }> = [];

    const filer = new GhIssueFiler({
      runGh: (args, stdin) => {
        if (args[0] === "issue" && args[1] === "create") {
          expect(args).toEqual([
            "issue",
            "create",
            "--repo",
            "BrettHamlin/tstack",
            "--title",
            "[fullsend:fs-unit-1] Line 1",
            "--body-file",
            "-",
          ]);
          const stdinBuf = Buffer.from(stdin ?? new Uint8Array());
          expect(stdinBuf.equals(reqBytes)).toBe(true);
          const title = args[5]!;
          const body = stdinBuf.toString("utf8");
          const number = 77;
          const url = `https://github.com/BrettHamlin/tstack/issues/${number}`;
          stored.push({ number, url, title, body, createdAt: "2026-12-03T12:00:00Z" });
          return { exitCode: 0, stdout: `${url}\n`, stderr: "" };
        }
        if (args[0] === "issue" && args[1] === "view") {
          expect(args).toEqual([
            "issue",
            "view",
            "77",
            "--repo",
            "BrettHamlin/tstack",
            "--json",
            "number,url,body,createdAt",
          ]);
          const item = stored[0]!;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              number: item.number,
              url: item.url,
              body: item.body,
              createdAt: item.createdAt,
            }),
            stderr: "",
          };
        }
        if (args[0] === "issue" && args[1] === "list") {
          expect(args).toEqual([
            "issue",
            "list",
            "--repo",
            "BrettHamlin/tstack",
            "--state",
            "all",
            "--json",
            "number,url,title,body,createdAt",
            "--limit",
            "100",
          ]);
          return { exitCode: 0, stdout: JSON.stringify(stored), stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });

    const filed = await filer.fileRequestIssue({
      runId: "fs-unit-1",
      transitionId: "fs-unit-1:issue:1",
      repo: "BrettHamlin/tstack",
      title: "[fullsend:fs-unit-1] Line 1",
      requestBytes: reqBytes,
      requestSha256: reqSha,
    });
    expect(filed.number).toBe(77);
    expect(filed.bodySha256).toBe(reqSha);

    const found = await filer.findExistingIssue({
      runId: "fs-unit-1",
      transitionId: "fs-unit-1:issue:1",
      repo: "BrettHamlin/tstack",
      requestBytes: reqBytes,
      requestSha256: reqSha,
    });
    expect(found).toEqual(filed);

    const manglingFiler = new GhIssueFiler({
      runGh: (args, stdin) => {
        if (args[0] === "issue" && args[1] === "create") {
          expect(args).toEqual([
            "issue",
            "create",
            "--repo",
            "BrettHamlin/tstack",
            "--title",
            "[fullsend:fs-unit-2] Test",
            "--body-file",
            "-",
          ]);
          expect(Buffer.from(stdin ?? new Uint8Array()).equals(reqBytes)).toBe(true);
          return { exitCode: 0, stdout: "https://github.com/BrettHamlin/tstack/issues/78\n", stderr: "" };
        }
        expect(args).toEqual([
          "issue",
          "view",
          "78",
          "--repo",
          "BrettHamlin/tstack",
          "--json",
          "number,url,body,createdAt",
        ]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 78,
            url: "https://github.com/BrettHamlin/tstack/issues/78",
            body: "MANGLED",
            createdAt: "2026-12-03T12:00:00Z",
          }),
          stderr: "",
        };
      },
    });
    const mangledDigest = expectedSha256(Buffer.from("MANGLED", "utf8"));
    await expect(
      manglingFiler.fileRequestIssue({
        runId: "fs-unit-2",
        transitionId: "fs-unit-2:issue:1",
        repo: "BrettHamlin/tstack",
        title: "[fullsend:fs-unit-2] Test",
        requestBytes: reqBytes,
        requestSha256: reqSha,
      }),
    ).rejects.toEqual(
      new Error(`Filed issue body mismatch: expected sha256 ${reqSha}, observed ${mangledDigest}.`),
    );
  });

  test("Grader commit-SHA-locked validation enforces SHA match and clean acceptance", () => {
    const req: GradeRequest = {
      runId: "fs-grade-1",
      repoRoot: repoDir,
      baseCommitSha: baseSha,
      headCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      requestSha256: "b".repeat(64),
      oracles: [],
      trackedFiles: ["src/app.ts"],
      attempt: 1,
    };
    const valid: GradeResult = {
      accepted: true,
      headCommitSha: req.headCommitSha,
      keySha256: "c".repeat(64),
      casesSha256: "d".repeat(64),
      failedRuleIds: [],
      canaryLeaked: false,
      backend: "local",
      gradedAt: "2026-12-03T12:00:00Z",
    };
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

  const CHECKPOINT_SPECS: ReadonlyArray<{
    readonly checkpoint: DriverCheckpoint;
    readonly expectedEvents: ReadonlyArray<string>;
    readonly expectedIssueCreates: number;
    readonly expectedLaunchedThreads: number;
    readonly expectedMcpTools: ReadonlyArray<string>;
    readonly expectedNextAction:
      | { readonly kind: "run_stage"; readonly stage: "intake" | "issue" | "preflight" | "ready"; readonly recovering: boolean }
      | { readonly kind: "finalize_run" };
  }> = [
    {
      checkpoint: "before_intent:intake",
      expectedEvents: ["run_created:intake", "worker_started:intake"],
      expectedIssueCreates: 0,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "intake", recovering: false },
    },
    {
      checkpoint: "after_intent:intake",
      expectedEvents: ["run_created:intake", "worker_started:intake", "transition_started:intake"],
      expectedIssueCreates: 0,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "intake", recovering: true },
    },
    {
      checkpoint: "after_side_effect:intake",
      expectedEvents: ["run_created:intake", "worker_started:intake", "transition_started:intake"],
      expectedIssueCreates: 0,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "intake", recovering: true },
    },
    {
      checkpoint: "before_intent:issue",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
      ],
      expectedIssueCreates: 0,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "issue", recovering: false },
    },
    {
      checkpoint: "after_intent:issue",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
      ],
      expectedIssueCreates: 0,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "issue", recovering: true },
    },
    {
      checkpoint: "after_created:issue",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "issue", recovering: true },
    },
    {
      checkpoint: "after_side_effect:issue",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "issue", recovering: true },
    },
    {
      checkpoint: "before_intent:preflight",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "preflight", recovering: false },
    },
    {
      checkpoint: "after_intent:preflight",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 0,
      expectedMcpTools: [],
      expectedNextAction: { kind: "run_stage", stage: "preflight", recovering: true },
    },
    {
      checkpoint: "after_side_effect:preflight",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 0,
      expectedMcpTools: ["orchestrator_capabilities"],
      expectedNextAction: { kind: "run_stage", stage: "preflight", recovering: true },
    },
    {
      checkpoint: "before_intent:ready",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
        "transition_completed:preflight",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 0,
      expectedMcpTools: ["orchestrator_capabilities"],
      expectedNextAction: { kind: "run_stage", stage: "ready", recovering: false },
    },
    {
      checkpoint: "after_intent:ready",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
        "transition_completed:preflight",
        "transition_started:ready",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 0,
      expectedMcpTools: ["orchestrator_capabilities"],
      expectedNextAction: { kind: "run_stage", stage: "ready", recovering: true },
    },
    {
      checkpoint: "after_progress:ready",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
        "transition_completed:preflight",
        "transition_started:ready",
        "transition_progress:ready",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 1,
      expectedMcpTools: ["orchestrator_capabilities", "t3_thread_launch"],
      expectedNextAction: { kind: "run_stage", stage: "ready", recovering: true },
    },
    {
      checkpoint: "after_side_effect:ready",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
        "transition_completed:preflight",
        "transition_started:ready",
        "transition_progress:ready",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 1,
      expectedMcpTools: ["orchestrator_capabilities", "t3_thread_launch", "t3_thread_wait"],
      expectedNextAction: { kind: "run_stage", stage: "ready", recovering: true },
    },
    {
      checkpoint: "before_finalize",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
        "transition_completed:preflight",
        "transition_started:ready",
        "transition_progress:ready",
        "transition_completed:ready",
      ],
      expectedIssueCreates: 1,
      expectedLaunchedThreads: 1,
      expectedMcpTools: ["orchestrator_capabilities", "t3_thread_launch", "t3_thread_wait"],
      expectedNextAction: { kind: "finalize_run" },
    },
  ];

  const SIGKILL_REQUEST_BYTES = Buffer.from(
    "Implement deterministic crash recovery across every transition.\n",
    "utf8",
  );
  const SIGKILL_INDEPENDENT_DIGEST = expectedSha256(SIGKILL_REQUEST_BYTES);
  const SIGKILL_BASELINE_COMPLETED_STAGES = ["intake", "issue", "preflight", "ready"] as const;

  async function verifySigkillBaseline(tag: string): Promise<void> {
    const baseDir = join(tmpDir, `sigkill-baseline-${tag}`);
    mkdirSync(baseDir, { recursive: true });
    const baseGhDb = join(baseDir, "gh-db.json");
    const baseGh = createFakeGhScript(baseDir, baseGhDb);
    const baselineServer = startFakeT3Server({ defaultOutput: { status: "ready" } });
    try {
      const baselineStateDir = join(baseDir, "state");
      const baselineInit = initializeRun({
        requestBytes: SIGKILL_REQUEST_BYTES,
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir: baselineStateDir,
      });
      const baselineFinal = await runDriver(baselineInit.runId, {
        stateDir: baselineStateDir,
        mcpUrl: baselineServer.mcpUrl,
        token: baselineServer.token,
        issueFiler: new GhIssueFiler({ ghBin: baseGh }),
      });
      expect(baselineFinal.status).toBe("completed");
      expect(baselineFinal.completedStages).toEqual([...SIGKILL_BASELINE_COMPLETED_STAGES]);
      expect(baselineFinal.requestSha256).toBe(SIGKILL_INDEPENDENT_DIGEST);
      expect(readGhCreateCalls(baseGhDb)).toBe(1);
      expect(baselineServer.launchedThreads.length).toBe(1);
    } finally {
      baselineServer.stop();
    }
  }

  async function verifySigkillAtCheckpoint(
    spec: (typeof CHECKPOINT_SPECS)[number],
    truncateTail: boolean,
  ): Promise<void> {
    const { checkpoint } = spec;
    const caseDir = join(
      tmpDir,
      `sigkill-${checkpoint.replace(/:/gu, "-")}-${truncateTail ? "trunc" : "clean"}`,
    );
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });

    try {
      const init = initializeRun({
        requestBytes: SIGKILL_REQUEST_BYTES,
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
      });
      const killedWorkerPid = await spawnAndSigkillAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: checkpoint,
        beforeKillAssert: (workerPid) => {
          expect(readRawJournalRecords(init.runPaths.journalPath)).toEqual(
            expectedRawRecords(init.runId, spec.expectedEvents, [workerPid]),
          );
          expect(readGhCreateCalls(ghDbPath)).toBe(spec.expectedIssueCreates);
          expect(fakeT3.launchedThreads.length).toBe(spec.expectedLaunchedThreads);
          expect(fakeT3.calls.map((c) => c.toolName)).toEqual([...spec.expectedMcpTools]);
        },
      });

      const committedPrefixBytes = readFileSync(init.runPaths.journalPath);
      if (truncateTail) {
        appendFileSync(init.runPaths.journalPath, '{"seq":999,"ts":"2026-12-03T12:00:00Z","type":"trun');
      }

      // Pure deterministic replay matches complete expected action, transitionIds, and is identical across calls.
      const replayA = replayJournal(init.runPaths.journalPath);
      const replayB = replayJournal(init.runPaths.journalPath);
      expect(replayA.nextAction).toEqual(replayB.nextAction);
      expect(replayA.state).toEqual(replayB.state);
      expect(replayA.truncatedTail).toBe(truncateTail);
      expect(
        replayA.entries.map((e) => ({
          seq: e.seq,
          runId: e.runId,
          type: e.type,
          stage: e.stage,
          transitionId: e.transitionId,
          ...(e.type === "worker_started" ? { workerPid: e.payload.pid as number } : {}),
        })),
      ).toEqual(expectedRawRecords(init.runId, spec.expectedEvents, [killedWorkerPid]));

      if (spec.expectedNextAction.kind === "finalize_run") {
        expect(replayA.nextAction).toEqual({
          kind: "finalize_run",
          transitionId: `${init.runId}:complete`,
        });
      } else {
        const launched = fakeT3.launchedThreads[0];
        const expectedProgress =
          checkpoint === "after_created:issue" || checkpoint === "after_side_effect:issue"
            ? {
                progress: {
                  phase: "created",
                  number: 41,
                  url: "https://github.com/BrettHamlin/tstack/issues/41",
                },
              }
            : checkpoint === "after_progress:ready" || checkpoint === "after_side_effect:ready"
              ? {
                  progress: {
                    threadId: launched!.threadId,
                    threadRunId: launched!.runId,
                    clientRequestId: `fullsend:${init.runId}:ready`,
                  },
                }
              : {};
        expect(replayA.nextAction).toEqual({
          kind: "run_stage",
          stage: spec.expectedNextAction.stage,
          transitionId: `${init.runId}:${spec.expectedNextAction.stage}:1`,
          clientRequestId: `fullsend:${init.runId}:${spec.expectedNextAction.stage}`,
          attempt: 1,
          recovering: spec.expectedNextAction.recovering,
          ...expectedProgress,
        });
      }

      // Resume acquires kernel flock, repairs truncated tail, and completes without duplicate side effects.
      const resumed = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      });
      expect(resumed.status).toBe("completed");
      expect(resumed.completedStages).toEqual([...SIGKILL_BASELINE_COMPLETED_STAGES]);
      expect(resumed.requestSha256).toBe(SIGKILL_INDEPENDENT_DIGEST);
      expect(resumed.baseSha).toBe(baseSha);
      expect(resumed.projectId).toBe(TEST_PROJECT_ID);
      expect(resumed.issue?.bodySha256).toBe(SIGKILL_INDEPENDENT_DIGEST);
      expect(resumed.ready).toEqual({
        threadId: fakeT3.launchedThreads[0]!.threadId,
        threadRunId: fakeT3.launchedThreads[0]!.runId,
        clientRequestId: `fullsend:${init.runId}:ready`,
        status: "completed",
        output: { status: "ready" },
      });
      expect(isRunLockHeld(init.runPaths.lockPath)).toBe(false);

      const ghDb = JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number; issues: unknown[] };
      expect(ghDb.create_calls).toBe(1);
      expect(ghDb.issues.length).toBe(1);
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(fakeT3.launchedThreads[0]!.projectId).toBe(TEST_PROJECT_ID);
      const expectedWaitCalls = checkpoint === "after_side_effect:ready" ? 2 : 1;
      assertWaitTargetedLaunchedRun(fakeT3.calls, fakeT3.launchedThreads[0]!, expectedWaitCalls);
      const resumedJournalBytes = readFileSync(init.runPaths.journalPath);
      expect(resumedJournalBytes.subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);
      expect(readRawJournalRecords(init.runPaths.journalPath)).toEqual(
        expectedRawRecords(init.runId, expectedPostRecoveryEvents(spec.expectedEvents), [
          killedWorkerPid,
          process.pid,
        ]),
      );

      // Resuming an already completed run is an idempotent no-op (journal stays byte-for-byte identical, zero new T3 calls).
      const journalBeforeSecondResume = readFileSync(init.runPaths.journalPath);
      const callsBeforeSecondResume = fakeT3.calls.length;
      const secondResume = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      });
      expect(secondResume).toEqual(resumed);
      expect(fakeT3.calls.length).toBe(callsBeforeSecondResume);
      expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeSecondResume)).toBe(true);
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
      expect(fakeT3.launchedThreads.length).toBe(1);
    } finally {
      fakeT3.stop();
    }
  }

  test("SIGKILL baseline run completes deterministically with exact side effects and digest", async () => {
    await verifySigkillBaseline("clean");
  });

  for (const spec of CHECKPOINT_SPECS) {
    test(`planted SIGKILL at ${spec.checkpoint} reclaims flock and executes side effects at most once`, async () => {
      await verifySigkillAtCheckpoint(spec, false);
    });

    test(`planted SIGKILL at ${spec.checkpoint} with a truncated trailing journal line recovers cleanly with at-most-once side effects`, async () => {
      await verifySigkillAtCheckpoint(spec, true);
    });
  }

  test("SIGKILL right after t3_thread_launch succeeded on server (before progress journaled) deduplicates via clientRequestId", async () => {
    const caseDir = join(tmpDir, "sigkill-launch-dedup");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });

    try {
      const requestBytes = Buffer.from("Test clientRequestId deduplication on lost reply.\n", "utf8");
      const init = initializeRun({
        requestBytes,
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
      });

      const lostLaunchPreKillEvents = [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
        "transition_progress:issue",
        "transition_progress:issue",
        "transition_completed:issue",
        "transition_started:preflight",
        "transition_completed:preflight",
        "transition_started:ready",
      ] as const;

      const killedWorkerPid = await spawnAndSigkillAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: "lost_launch_reply",
        beforeKillAssert: (workerPid) => {
          expect(readRawJournalRecords(init.runPaths.journalPath)).toEqual(
            expectedRawRecords(init.runId, lostLaunchPreKillEvents, [workerPid]),
          );
          expect(readGhCreateCalls(ghDbPath)).toBe(1);
          expect(fakeT3.launchedThreads.length).toBe(1);
          expect(fakeT3.calls.map((c) => c.toolName)).toEqual([
            "orchestrator_capabilities",
            "t3_thread_launch",
          ]);
        },
      });

      const committedPrefixBytes = readFileSync(init.runPaths.journalPath);
      expect(fakeT3.launchedThreads.length).toBe(1);
      const replayMid = replayJournal(init.runPaths.journalPath);
      expect(replayMid.nextAction).toEqual({
        kind: "run_stage",
        stage: "ready",
        transitionId: `${init.runId}:ready:1`,
        clientRequestId: `fullsend:${init.runId}:ready`,
        attempt: 1,
        recovering: true,
      });

      // Resume using real HTTP client to fakeT3: must reuse exact clientRequestId -> 0 duplicate threads!
      const finalState = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      });

      expect(finalState.status).toBe("completed");
      expect(fakeT3.launchedThreads.length).toBe(1);
      const expectedKey = `fullsend:${init.runId}:ready`;
      expect(
        fakeT3.calls.filter((c) => c.toolName === "t3_thread_launch").map((c) => c.args.clientRequestId),
      ).toEqual([expectedKey, expectedKey]);
      expect(finalState.ready).toEqual({
        threadId: fakeT3.launchedThreads[0]!.threadId,
        threadRunId: fakeT3.launchedThreads[0]!.runId,
        clientRequestId: expectedKey,
        status: "completed",
        output: { status: "ready" },
      });
      assertWaitTargetedLaunchedRun(fakeT3.calls, fakeT3.launchedThreads[0]!, 1);
      const resumedJournalBytes = readFileSync(init.runPaths.journalPath);
      expect(resumedJournalBytes.subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);
      expect(readRawJournalRecords(init.runPaths.journalPath)).toEqual(
        expectedRawRecords(init.runId, expectedPostRecoveryEvents(lostLaunchPreKillEvents), [
          killedWorkerPid,
          process.pid,
        ]),
      );
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("timed-out t3_thread_wait stays resumable with recorded thread/run IDs and only completes on valid schema output", async () => {
    const caseDir = join(tmpDir, "wait-timeout-resume");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });
    fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", remaining: 1 });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Test wait timeout resumability.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
      });

      let timeoutErr: unknown;
      try {
        await runDriver(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        });
      } catch (err) {
        timeoutErr = err;
      }
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(timeoutErr).toEqual(
        new Error(
          `t3_thread_wait timed out for thread '${fakeT3.launchedThreads[0]!.threadId}' (run=${fakeT3.launchedThreads[0]!.runId}); run remains resumable.`,
        ),
      );

      const midStatus = getRunStatus(init.runId, stateDir);
      expect(midStatus.status).toBe("failed");
      expect(midStatus.completedStages).toEqual(["intake", "issue", "preflight"]);
      expect(fakeT3.launchedThreads.length).toBe(1);

      const replayMid = replayJournal(init.runPaths.journalPath);
      expect(replayMid.nextAction).toEqual({
        kind: "run_stage",
        stage: "ready",
        transitionId: `${init.runId}:ready:2`,
        clientRequestId: `fullsend:${init.runId}:ready`,
        attempt: 2,
        recovering: true,
        progress: {
          threadId: fakeT3.launchedThreads[0]!.threadId,
          threadRunId: fakeT3.launchedThreads[0]!.runId,
          clientRequestId: `fullsend:${init.runId}:ready`,
        },
      });

      // Invalid output schema must also be rejected without completing.
      fakeT3.launchedThreads[0]!.output = { status: "wrong" };
      await expect(
        runDriver(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        }),
      ).rejects.toEqual(
        new Error("Ready handoff output failed schema validation: Key 'status' value 'wrong' not in enum."),
      );
      expect(fakeT3.launchedThreads.length).toBe(1);

      // Once valid schema output arrives, resume completes using the exact same threadId + runId.
      fakeT3.launchedThreads[0]!.output = { status: "ready" };
      const finalState = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      });
      expect(finalState.status).toBe("completed");
      expect(finalState.ready).toEqual({
        threadId: fakeT3.launchedThreads[0]!.threadId,
        threadRunId: fakeT3.launchedThreads[0]!.runId,
        clientRequestId: `fullsend:${init.runId}:ready`,
        status: "completed",
        output: { status: "ready" },
      });
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(fakeT3.calls.filter((c) => c.toolName === "t3_thread_launch").length).toBe(1);
      assertWaitTargetedLaunchedRun(fakeT3.calls, fakeT3.launchedThreads[0]!, 3);
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("projectId is resolved across paginated t3_project_list before issue filing, fails before filing when missing, and persists for bare resume", async () => {
    const caseDir = join(tmpDir, "project-resolution");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" }, projectListPageSize: 1 });
    const canonicalRepo = canonicalizePath(repoDir);

    try {
      // Without a registered T3 project and without --project-id, intake fails BEFORE any issue is filed.
      const initUnregistered = initializeRun({
        requestBytes: Buffer.from("Unregistered project test.\n", "utf8"),
        repoRoot: repoDir,
        stateDir,
      });
      await expect(
        runDriver(initUnregistered.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        }),
      ).rejects.toEqual(
        new Error(
          `No T3 project registered for '${canonicalRepo}'; pass --project-id <id> or register the repo in T3 first.`,
        ),
      );
      expect(readGhCreateCalls(ghDbPath)).toBe(0);

      // Register two unrelated projects before repoDir so repoDir sits on page 3 (nextCursor=1, nextCursor=2).
      fakeT3.registerProject({ id: "proj-other-1", title: "other-1", workspaceRoot: join(caseDir, "other-1") });
      fakeT3.registerProject({ id: "proj-other-2", title: "other-2", workspaceRoot: join(caseDir, "other-2") });
      fakeT3.registerProject({ id: "proj-auto-resolved", title: "target-repo", workspaceRoot: repoDir });
      const finalState = await runDriver(initUnregistered.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      });
      expect(finalState.status).toBe("completed");
      expect(finalState.projectId).toBe("proj-auto-resolved");
      expect(
        fakeT3.calls
          .filter((c) => c.toolName === "t3_project_list")
          .map((c) => c.args),
      ).toEqual([{}, {}, { cursor: 1 }, { cursor: 2 }]);
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(fakeT3.launchedThreads[0]!.projectId).toBe("proj-auto-resolved");
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("ambiguous pending issue create refuses duplicate creation, adopts issue once visible in repo list, or retries only when explicitly allowed", async () => {
    const caseDir = join(tmpDir, "ambiguous-issue-create");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });

    try {
      const requestBytes = Buffer.from("Ambiguous issue create recovery test.\n", "utf8");
      const init = initializeRun({
        requestBytes,
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
      });

      // SIGKILL right after create_dispatched is journaled (before gh create completes).
      await spawnAndSigkillAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: "after_dispatch:issue",
      });

      // With empty repo issue list, resume refuses to create a duplicate and leaves outcome ambiguous/pending.
      await expect(
        runDriver(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        }),
      ).rejects.toEqual(
        new Error(
          `Pending issue creation for run '${init.runId}' is ambiguous (not found in BrettHamlin/tstack issue list); re-run resume to reconcile or pass --allow-issue-retry after confirming no issue exists.`,
        ),
      );
      expect(readGhCreateCalls(ghDbPath)).toBe(0);

      // Simulate surviving gh create finishing asynchronously on GitHub: write the issue to the repo list.
      writeFileSync(
        ghDbPath,
        JSON.stringify({
          next_number: 42,
          create_calls: 1,
          issues: [
            {
              number: 41,
              url: "https://github.com/BrettHamlin/tstack/issues/41",
              title: `[fullsend:${init.runId}] Ambiguous issue create recovery test.`,
              body: requestBytes.toString("utf8"),
              createdAt: "2026-12-03T12:00:00Z",
              repo: "BrettHamlin/tstack",
            },
          ],
        }),
      );

      // Next resume reconciles via direct repo issue list, adopts #41 without calling create, and completes.
      const adopted = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      });
      expect(adopted.status).toBe("completed");
      expect(adopted.issue?.number).toBe(41);
      expect(readGhCreateCalls(ghDbPath)).toBe(1);

      // Separate ambiguous run confirmed absent creates strictly once when allowIssueRetry is explicitly enabled.
      const retryDir = join(caseDir, "explicit-retry");
      mkdirSync(retryDir, { recursive: true });
      const retryGhDb = join(retryDir, "gh-db.json");
      const retryGh = createFakeGhScript(retryDir, retryGhDb);
      const retryStateDir = join(retryDir, "state");
      const retryInit = initializeRun({
        requestBytes: Buffer.from("Explicit issue retry test.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir: retryStateDir,
      });
      await spawnAndSigkillAtCheckpoint({
        runId: retryInit.runId,
        stateDir: retryStateDir,
        journalPath: retryInit.runPaths.journalPath,
        lockPath: retryInit.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh: retryGh,
        stopAt: "after_dispatch:issue",
      });
      // node:util strict parseArgs: --no-allow-issue-retry disables retries; =false, spaced false/true, empty string options, unknown flags, and extra positionals are all rejected with zero side effects.
      const cliEnv = {
        ...process.env,
        TSTACK_GH: retryGh,
        FULLSEND_STATE_DIR: retryStateDir,
        FULLSEND_MCP_URL: fakeT3.mcpUrl,
        FULLSEND_MCP_TOKEN: fakeT3.token,
      };
      const negatedFlagProc = await runCliAsync(["resume", retryInit.runId, "--no-allow-issue-retry"], cliEnv);
      expect(negatedFlagProc.exitCode).toBe(1);
      expect(negatedFlagProc.stderr.trim()).toBe(
        `fullsend: Pending issue creation for run '${retryInit.runId}' is ambiguous (not found in BrettHamlin/tstack issue list); re-run resume to reconcile or pass --allow-issue-retry after confirming no issue exists.`,
      );
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      const eqFalseProc = await runCliAsync(["resume", retryInit.runId, "--allow-issue-retry=false"], cliEnv);
      expect(eqFalseProc.exitCode).toBe(1);
      expect(eqFalseProc.stderr.trim()).toBe(
        "fullsend: Option '--allow-issue-retry' does not take an argument",
      );
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      const spacedFalseProc = await runCliAsync(["resume", retryInit.runId, "--allow-issue-retry", "false"], cliEnv);
      expect(spacedFalseProc.exitCode).toBe(1);
      expect(spacedFalseProc.stderr.trim()).toBe(
        "fullsend: Boolean option '--allow-issue-retry' does not take a value ('false'); omit the value or use '--no-allow-issue-retry'.",
      );
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      const spacedTrueProc = await runCliAsync(["resume", retryInit.runId, "--allow-issue-retry", "true"], cliEnv);
      expect(spacedTrueProc.exitCode).toBe(1);
      expect(spacedTrueProc.stderr.trim()).toBe(
        "fullsend: Boolean option '--allow-issue-retry' does not take a value ('true'); omit the value or use '--no-allow-issue-retry'.",
      );
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      // Even if a run literally named 'false' exists in stateDir with an ambiguous pending issue create,
      // `fullsend resume --allow-issue-retry false` (no separate <run-id>) must reject and leave run 'false' untouched.
      const falseNamedInit = initializeRun({
        requestBytes: Buffer.from("Run literally named false.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir: retryStateDir,
        runId: "false",
      });
      await spawnAndSigkillAtCheckpoint({
        runId: falseNamedInit.runId,
        stateDir: retryStateDir,
        journalPath: falseNamedInit.runPaths.journalPath,
        lockPath: falseNamedInit.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh: retryGh,
        stopAt: "after_dispatch:issue",
      });
      const falseJournalBefore = readFileSync(falseNamedInit.runPaths.journalPath);
      const resumeFalseWithoutId = await runCliAsync(["resume", "--allow-issue-retry", "false"], cliEnv);
      expect(resumeFalseWithoutId.exitCode).toBe(1);
      expect(resumeFalseWithoutId.stderr.trim()).toBe(
        "fullsend: Boolean option '--allow-issue-retry' does not take a value ('false'); omit the value or use '--no-allow-issue-retry'.",
      );
      expect(readGhCreateCalls(retryGhDb)).toBe(0);
      expect(readFileSync(falseNamedInit.runPaths.journalPath).equals(falseJournalBefore)).toBe(true);

      // Leading-dash and leading-dot run IDs must be rejected at start validation before spawning a detached worker.
      const leadingDashRunId = await runCliAsync(
        ["start", "--run-id=-review-probe", "--detach", "request"],
        cliEnv,
      );
      expect(leadingDashRunId.exitCode).toBe(1);
      expect(leadingDashRunId.stderr.trim()).toBe("fullsend: Invalid run ID '-review-probe'.");
      expect(existsSync(join(retryStateDir, "runs", "-review-probe"))).toBe(false);
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      const leadingDotRunId = await runCliAsync(
        ["start", "--run-id=.dot-probe", "--detach", "request"],
        cliEnv,
      );
      expect(leadingDotRunId.exitCode).toBe(1);
      expect(leadingDotRunId.stderr.trim()).toBe("fullsend: Invalid run ID '.dot-probe'.");
      expect(existsSync(join(retryStateDir, "runs", ".dot-probe"))).toBe(false);
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      // Empty string option value (`--request-file=`) must be rejected before creating a run dir or filing an issue.
      const emptyRequestFile = await runCliAsync(
        ["start", "--request-file=", "request", "--foreground", "--run-id", "fs-empty-req-file"],
        cliEnv,
      );
      expect(emptyRequestFile.exitCode).toBe(1);
      expect(emptyRequestFile.stderr.trim()).toBe("fullsend: Option '--request-file' requires a non-empty value.");
      expect(existsSync(join(retryStateDir, "runs", "fs-empty-req-file"))).toBe(false);
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      // Unknown flags and subcommand-mismatched flags must be rejected.
      const unknownPreflightFlag = await runCliAsync(["preflight", "--bogus"], cliEnv);
      expect(unknownPreflightFlag.exitCode).toBe(1);
      expect(unknownPreflightFlag.stderr.trim()).toBe("fullsend: Unknown option '--bogus'");

      const unknownStatusFlag = await runCliAsync(["status", retryInit.runId, "--unknown"], cliEnv);
      expect(unknownStatusFlag.exitCode).toBe(1);
      expect(unknownStatusFlag.stderr.trim()).toBe(
        "fullsend: Unknown option '--unknown'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--unknown\"",
      );

      // Unexpected positional arguments must be rejected across every subcommand with zero side effects.
      const extraPreflight = await runCliAsync(["preflight", "extra"], cliEnv);
      expect(extraPreflight.exitCode).toBe(1);
      expect(extraPreflight.stderr.trim()).toBe(
        "fullsend: Unexpected argument 'extra'. This command does not take positional arguments",
      );

      const extraStart = await runCliAsync(["start", "req one", "extra", "--run-id", "fs-extra-start"], cliEnv);
      expect(extraStart.exitCode).toBe(1);
      expect(extraStart.stderr.trim()).toBe(
        "fullsend: start takes at most one positional request argument; unexpected: extra",
      );
      expect(existsSync(join(retryStateDir, "runs", "fs-extra-start"))).toBe(false);

      const extraStatus = await runCliAsync(["status", retryInit.runId, "extra"], cliEnv);
      expect(extraStatus.exitCode).toBe(1);
      expect(extraStatus.stderr.trim()).toBe(
        "fullsend: status takes exactly one <run-id> argument; unexpected: extra",
      );

      const extraResume = await runCliAsync(["resume", retryInit.runId, "extra"], cliEnv);
      expect(extraResume.exitCode).toBe(1);
      expect(extraResume.stderr.trim()).toBe(
        "fullsend: resume takes exactly one <run-id> argument; unexpected: extra",
      );
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      const extraInternalRun = await runCliAsync(["_run", retryInit.runId, "extra"], cliEnv);
      expect(extraInternalRun.exitCode).toBe(1);
      expect(extraInternalRun.stderr.trim()).toBe(
        "fullsend: _run takes exactly one <run-id> argument; unexpected: extra",
      );
      expect(readGhCreateCalls(retryGhDb)).toBe(0);

      const retriedProc = await runCliAsync(
        ["resume", retryInit.runId, "--allow-issue-retry", "--json"],
        cliEnv,
      );
      expect(retriedProc.exitCode).toBe(0);
      expect(retriedProc.stderr).toBe("");
      const retriedStatus = JSON.parse(retriedProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(retriedStatus.status).toBe("completed");
      expect(retriedStatus.completedStages).toEqual(["intake", "issue", "preflight", "ready"]);
      expect(retriedStatus.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(retriedStatus.issueNumber).toBe(41);
      expect(readGhCreateCalls(retryGhDb)).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("resume before launch verifies original lock digest and revalidates all required routes", async () => {
    const caseDir = join(tmpDir, "resume-revalidates-lock");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const customLockPath = join(caseDir, "lock.json");
    const originalLockBytes = readFileSync(defaultLockPath());
    writeFileSync(customLockPath, originalLockBytes);
    const originalLockSha = expectedSha256(originalLockBytes);
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Verify lock digest and all routes on resume.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        lockPath: customLockPath,
        stateDir,
      });

      await spawnAndSigkillAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: "before_intent:ready",
      });

      // Removing arbiter provider must block launch on resume even though builder is still present.
      fakeT3.setCapabilities({
        providers: DEFAULT_FAKE_CAPABILITIES.providers.filter((p) => p.providerInstanceId !== "claudeAgent"),
      });
      await expect(
        runDriver(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        }),
      ).rejects.toEqual(
        new Error(
          "Resume preflight refused launch: Role 'arbiter' (claudeAgent/claude-fable-5-2): Provider 'claudeAgent' is not present in orchestrator_capabilities.",
        ),
      );
      expect(fakeT3.launchedThreads.length).toBe(0);

      // R-P13: preflight snapshots lock.json into <runDir>/lock.json (0600).
      // Tampering with the run's lock snapshot MUST be refused by lock digest verification,
      // while mutating the external source lock.json MUST NOT affect a resumed run.
      fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
      expect(existsSync(init.runPaths.lockSnapshotPath)).toBe(true);
      expect(getFileModeOctal(init.runPaths.lockSnapshotPath)).toBe(0o600);
      expect(readFileSync(init.runPaths.lockSnapshotPath).equals(originalLockBytes)).toBe(true);

      const mutatedLock = JSON.parse(originalLockBytes.toString("utf8")) as {
        version: number;
        roles: Record<string, { timeoutMs: number }>;
      };
      mutatedLock.roles.builder!.timeoutMs = 123456;
      const mutatedBytes = Buffer.from(`${JSON.stringify(mutatedLock, null, 2)}\n`, "utf8");
      writeFileSync(init.runPaths.lockSnapshotPath, mutatedBytes);
      const mutatedSha = expectedSha256(mutatedBytes);
      await expect(
        runDriver(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        }),
      ).rejects.toEqual(
        new Error(`Lock file digest changed since preflight: expected ${originalLockSha}, observed ${mutatedSha}.`),
      );
      expect(fakeT3.launchedThreads.length).toBe(0);

      // Restoring the run's <runDir>/lock.json snapshot allows resume to succeed EVEN WHEN
      // the external source customLockPath is mutated.
      writeFileSync(init.runPaths.lockSnapshotPath, originalLockBytes);
      writeFileSync(customLockPath, mutatedBytes);
      const finalState = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      });
      expect(finalState.status).toBe("completed");
      expect(fakeT3.launchedThreads.length).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("three concurrent resume processes contend atomically on OS flock and strictly one executes", async () => {
    const caseDir = join(tmpDir, "concurrent-flock");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" }, waitDelayMs: 200 });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Concurrent resume exclusivity check.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
      });

      // Kill a worker at before_intent:intake so all 3 concurrent resumes race right after SIGKILL.
      await spawnAndSigkillAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: "before_intent:intake",
      });

      const cliEnv = {
        ...process.env,
        TSTACK_GH: fakeGh,
        FULLSEND_STATE_DIR: stateDir,
        FULLSEND_MCP_URL: fakeT3.mcpUrl,
        FULLSEND_MCP_TOKEN: fakeT3.token,
      };
      const results = await Promise.all([
        runCliAsync(["resume", init.runId, "--json"], cliEnv),
        runCliAsync(["resume", init.runId, "--json"], cliEnv),
        runCliAsync(["resume", init.runId, "--json"], cliEnv),
      ]);
      const successes = results.filter((r) => r.exitCode === 0);
      const failures = results.filter((r) => r.exitCode === 1);
      expect(successes.length).toBe(1);
      expect(failures.length).toBe(2);
      for (const fail of failures) {
        expect(fail.stderr.trim()).toBe(`fullsend: Run lock '${init.runPaths.lockPath}' is held by an active worker.`);
      }
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(getRunStatus(init.runId, stateDir).status).toBe("completed");
    } finally {
      fakeT3.stop();
    }
  });

  test("resume for an unknown run ID fails without creating the run directory, and bare resume reuses persisted --mcp-url", async () => {
    const caseDir = join(tmpDir, "unknown-resume-and-persisted-mcp");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });

    try {
      const missingRunId = "fs-unknown-id-test";
      const missingRunDir = join(stateDir, "runs", missingRunId);
      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        TSTACK_GH: fakeGh,
        FULLSEND_STATE_DIR: stateDir,
        FULLSEND_MCP_TOKEN: fakeT3.token,
      };
      delete baseEnv.FULLSEND_MCP_URL;

      // Foreground and detached resume on an unknown ID must fail without creating runDir.
      const missingFg = await runCliAsync(["resume", missingRunId], baseEnv);
      expect(missingFg.exitCode).toBe(1);
      expect(missingFg.stderr.trim()).toBe(`fullsend: Run '${missingRunId}' does not exist at '${missingRunDir}'.`);
      expect(existsSync(missingRunDir)).toBe(false);

      const missingDetach = await runCliAsync(["resume", missingRunId, "--detach"], baseEnv);
      expect(missingDetach.exitCode).toBe(1);
      expect(missingDetach.stderr.trim()).toBe(
        `fullsend: Run '${missingRunId}' does not exist at '${missingRunDir}'.`,
      );
      expect(existsSync(missingRunDir)).toBe(false);

      // Starting with that same --run-id and explicit --mcp-url (with FULLSEND_MCP_URL unset) succeeds.
      const init = initializeRun({
        runId: missingRunId,
        requestBytes: Buffer.from("Reuse persisted mcpUrl on bare resume.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        mcpUrl: fakeT3.mcpUrl,
        stateDir,
      });
      expect(init.mcpUrl).toBe(fakeT3.mcpUrl);

      // Kill before ready launch, then run a BARE CLI resume without --mcp-url or FULLSEND_MCP_URL.
      await spawnAndSigkillAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: "before_intent:ready",
      });

      const bareResume = await runCliAsync(["resume", init.runId, "--json"], baseEnv);
      expect(bareResume.exitCode).toBe(0);
      const statusAfter = JSON.parse(bareResume.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusAfter.status).toBe("completed");
      expect(statusAfter.mcpUrl).toBe(fakeT3.mcpUrl);
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("CLI fullsend start --detach, match journaled worker PID before SIGKILL, status from disk, and bare resume to completion", async () => {
    const cliDir = join(tmpDir, "cli-e2e");
    const stateDir = join(cliDir, "state");
    const ghDbPath = join(cliDir, "gh-db.json");
    mkdirSync(cliDir, { recursive: true });
    const fakeGh = createFakeGhScript(cliDir, ghDbPath);

    let waitEnteredResolve!: () => void;
    const waitEntered = new Promise<void>((res) => {
      waitEnteredResolve = res;
    });
    let releaseWait!: () => void;
    const waitGate = new Promise<void>((res) => {
      releaseWait = res;
    });

    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });
    fakeT3.injectFault("t3_thread_wait", {
      kind: "on_call",
      remaining: 1,
      handler: async () => {
        waitEnteredResolve();
        await waitGate;
      },
    });

    let spawnedPid: number | undefined;
    let runJournalPath: string | undefined;
    let runWorkerMetaPath: string | undefined;
    try {
      const cliEnv = {
        ...process.env,
        TSTACK_GH: fakeGh,
        FULLSEND_STATE_DIR: stateDir,
        FULLSEND_MCP_URL: fakeT3.mcpUrl,
        FULLSEND_MCP_TOKEN: fakeT3.token,
      };
      const requestText = "Build crash-safe driver skeleton";
      const independentDigest = expectedSha256(Buffer.from(requestText, "utf8"));

      const startProc = await runCliAsync(
        ["start", requestText, "--detach", "--repo-root", repoDir, "--project-id", TEST_PROJECT_ID, "--json"],
        cliEnv,
      );
      expect(startProc.exitCode).toBe(0);
      const started = JSON.parse(startProc.stdout) as {
        runId: string;
        pid: number;
        detached: boolean;
        requestSha256: string;
      };
      expect(started.detached).toBe(true);
      expect(started.runId).toMatch(/^fs-\d{8}-\d{6}-[0-9a-f]{8}$/u);
      expect(started.requestSha256).toBe(independentDigest);
      spawnedPid = started.pid;
      runJournalPath = join(stateDir, "runs", started.runId, "journal.jsonl");
      runWorkerMetaPath = join(stateDir, "runs", started.runId, "worker.json");

      await Promise.race([
        waitEntered,
        Bun.sleep(10_000).then(() => {
          throw new Error("Timed out waiting for detached worker to reach t3_thread_wait");
        }),
      ]);

      const journalPath = runJournalPath;
      const workerMetaPath = runWorkerMetaPath;
      const journaledWorkerPid = replayJournal(journalPath).state.workerPid;
      expect(journaledWorkerPid).toBe(spawnedPid);
      expect(readWorkerMeta(workerMetaPath)?.pid).toBe(spawnedPid);

      const statusBeforeProc = await runCliAsync(["status", started.runId, "--json"], cliEnv);
      expect(statusBeforeProc.exitCode).toBe(0);
      const statusBefore = JSON.parse(statusBeforeProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusBefore.status).toBe("running");
      expect(statusBefore.stage).toBe("ready");
      expect(statusBefore.projectId).toBe(TEST_PROJECT_ID);
      expect(statusBefore.workerPid).toBe(journaledWorkerPid);
      expect(statusBefore.workerAlive).toBe(true);
      expect(statusBefore.requestSha256).toBe(independentDigest);
      expect(statusBefore.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(statusBefore.activeThreadId).toBe(fakeT3.launchedThreads[0]!.threadId);

      // SIGKILL ONLY that exact verified worker PID.
      process.kill(journaledWorkerPid!, "SIGKILL");
      releaseWait();

      const deadDeadline = Date.now() + 5_000;
      while (isPidAlive(journaledWorkerPid!) && Date.now() < deadDeadline) {
        await Bun.sleep(25);
      }
      expect(isPidAlive(journaledWorkerPid!)).toBe(false);
      spawnedPid = undefined;

      // Capture committed journal bytes before simulating a torn trailing line from SIGKILL.
      const committedPrefixBytes = readFileSync(journalPath);
      appendFileSync(journalPath, '{"seq":99,"type":"transition_comp');

      const statusDeadProc = await runCliAsync(["status", started.runId, "--json"], cliEnv);
      expect(statusDeadProc.exitCode).toBe(0);
      const statusDead = JSON.parse(statusDeadProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusDead.workerAlive).toBe(false);
      expect(statusDead.truncatedTail).toBe(true);

      // Bare resume (without --project-id) recovers and completes using persisted journal metadata.
      const resumeProc = await runCliAsync(["resume", started.runId, "--json"], cliEnv);
      expect(resumeProc.exitCode).toBe(0);
      const statusAfter = JSON.parse(resumeProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusAfter.status).toBe("completed");
      expect(statusAfter.completedStages).toEqual(["intake", "issue", "preflight", "ready"]);
      expect(statusAfter.projectId).toBe(TEST_PROJECT_ID);
      expect(statusAfter.requestSha256).toBe(independentDigest);
      expect(statusAfter.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(statusAfter.bunPath).toBe(Bun.which("bun")!);
      expect(statusAfter.workerPid).toBe(resumeProc.pid);
      expect(statusAfter.truncatedTail).toBe(false);

      const ghDb = JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number; issues: unknown[] };
      expect(ghDb.create_calls).toBe(1);
      expect(ghDb.issues.length).toBe(1);
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(fakeT3.calls.filter((c) => c.toolName === "t3_thread_launch").length).toBe(1);
      assertWaitTargetedLaunchedRun(fakeT3.calls, fakeT3.launchedThreads[0]!, 2);
      expect(replayJournal(journalPath).state.ready).toEqual({
        threadId: fakeT3.launchedThreads[0]!.threadId,
        threadRunId: fakeT3.launchedThreads[0]!.runId,
        clientRequestId: `fullsend:${started.runId}:ready`,
        status: "completed",
        output: { status: "ready" },
      });
      const resumedJournalBytes = readFileSync(journalPath);
      expect(resumedJournalBytes.subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);
      expect(readRawJournalRecords(journalPath)).toEqual(
        expectedRawRecords(
          started.runId,
          expectedPostRecoveryEvents([
            "run_created:intake",
            "worker_started:intake",
            "transition_started:intake",
            "transition_completed:intake",
            "transition_started:issue",
            "transition_progress:issue",
            "transition_progress:issue",
            "transition_completed:issue",
            "transition_started:preflight",
            "transition_completed:preflight",
            "transition_started:ready",
            "transition_progress:ready",
          ]),
          [journaledWorkerPid!, resumeProc.pid],
        ),
      );
    } finally {
      releaseWait();
      if (spawnedPid && isPidAlive(spawnedPid)) {
        const verifiedMetaPid = runWorkerMetaPath ? readWorkerMeta(runWorkerMetaPath)?.pid : undefined;
        const verifiedJournalPid =
          runJournalPath && existsSync(runJournalPath) ? replayJournal(runJournalPath).state.workerPid : undefined;
        if (spawnedPid === verifiedMetaPid || spawnedPid === verifiedJournalPid) {
          try {
            process.kill(spawnedPid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
      }
      fakeT3.stop();
    }
  });

  test("leading-dot and leading-dash run IDs work in status/resume/report lookup while creation and traversal stay rejected", async () => {
    const caseDir = join(tmpDir, "legacy-run-id-lookup");
    const stateDir = join(caseDir, "state");
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });
    try {
      mkdirSync(caseDir, { recursive: true });
      const fakeGh = createFakeGhScript(caseDir, ghDbPath);

      const cliEnv: Record<string, string | undefined> = {
        ...process.env,
        TSTACK_GH: fakeGh,
        FULLSEND_STATE_DIR: stateDir,
        FULLSEND_MCP_URL: fakeT3.mcpUrl,
        FULLSEND_MCP_TOKEN: fakeT3.token,
        FULLSEND_LOCK_PATH: defaultLockPath(),
      };

      // Creation validation still rejects leading dot/dash and traversal segments.
      expect(isValidRunId(".legacy-dot", "create")).toBe(false);
      expect(isValidRunId("-legacy-dash", "create")).toBe(false);
      expect(isValidRunId(".legacy-dot", "lookup")).toBe(true);
      expect(isValidRunId("-legacy-dash", "lookup")).toBe(true);
      expect(isValidRunId(".", "lookup")).toBe(false);
      expect(isValidRunId("..", "lookup")).toBe(false);
      expect(isValidRunId("../escape", "lookup")).toBe(false);
      expect(isValidRunId("a/b", "lookup")).toBe(false);
      expect(() => reserveRunDir(resolveRunPaths(stateDir, ".legacy-dot"))).toThrow("Invalid run ID '.legacy-dot'.");
      expect(() => reserveRunDir(resolveRunPaths(stateDir, "-legacy-dash"))).toThrow("Invalid run ID '-legacy-dash'.");

      // Traversal and dot segments must remain rejected on lookup subcommands.
      for (const badId of [".", "..", "../escape", "a/b"]) {
        for (const sub of ["status", "resume", "report"] as const) {
          const proc = await runCliAsync([sub, "--", badId], cliEnv);
          expect(proc.exitCode).toBe(1);
          expect(proc.stderr.trim()).toBe(`fullsend: Invalid run ID '${badId}'.`);
        }
      }

      // Seed hypothetical pre-existing runs with leading '.' and '-' directly on disk.
      for (const legacyId of [".legacy-dot", "-legacy-dash"]) {
        const runPaths = resolveRunPaths(stateDir, legacyId);
        mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
        const reqBytes = Buffer.from(`Legacy run ${legacyId}\n`, "utf8");
        const captured = captureRequestVerbatim(runPaths, reqBytes);
        appendJournalEntry(runPaths.journalPath, {
          seq: 1,
          ts: new Date().toISOString(),
          runId: legacyId,
          type: "run_created",
          stage: "intake",
          transitionId: `${legacyId}:init`,
          payload: {
            repoRoot: repoDir,
            repoSlug: "BrettHamlin/tstack",
            baseSha,
            projectId: TEST_PROJECT_ID,
            lockPath: defaultLockPath(),
            mcpUrl: fakeT3.mcpUrl,
            requestPath: captured.requestPath,
            requestSha256: captured.requestSha256,
            requestBytesLength: captured.bytesLength,
          },
        });

        const cliIdArgs = legacyId.startsWith("-") ? ["--", legacyId] : [legacyId];

        const statusProc = await runCliAsync(["status", "--json", ...cliIdArgs], cliEnv);
        expect(statusProc.exitCode).toBe(0);
        const statusJson = JSON.parse(statusProc.stdout) as ReturnType<typeof getRunStatus>;
        expect(statusJson.runId).toBe(legacyId);
        expect(statusJson.status).toBe("running");
        expect(statusJson.requestSha256).toBe(captured.requestSha256);

        const resumeProc = await runCliAsync(["resume", "--json", ...cliIdArgs], cliEnv);
        expect(resumeProc.exitCode).toBe(0);
        const resumedJson = JSON.parse(resumeProc.stdout) as ReturnType<typeof getRunStatus>;
        expect(resumedJson.runId).toBe(legacyId);
        expect(resumedJson.status).toBe("completed");
        expect(resumedJson.completedStages).toEqual(["intake", "issue", "preflight", "ready"]);

        const reportProc = await runCliAsync(["report", "--json", ...cliIdArgs], cliEnv);
        expect(reportProc.exitCode).toBe(0);
        const reportJson = JSON.parse(reportProc.stdout) as { runId: string; status: string };
        expect(reportJson.runId).toBe(legacyId);
        expect(reportJson.status).toBe("completed");
      }

      // Detached resume also handles a leading-dash run ID end-to-end via worker `-- <run-id>`.
      const detachedDashId = "-legacy-dash-detach";
      const detachedPaths = resolveRunPaths(stateDir, detachedDashId);
      mkdirSync(detachedPaths.runDir, { recursive: true, mode: 0o700 });
      const detachedReq = captureRequestVerbatim(detachedPaths, Buffer.from("Detached dash legacy run\n", "utf8"));
      appendJournalEntry(detachedPaths.journalPath, {
        seq: 1,
        ts: new Date().toISOString(),
        runId: detachedDashId,
        type: "run_created",
        stage: "intake",
        transitionId: `${detachedDashId}:init`,
        payload: {
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          projectId: TEST_PROJECT_ID,
          lockPath: defaultLockPath(),
          mcpUrl: fakeT3.mcpUrl,
          requestPath: detachedReq.requestPath,
          requestSha256: detachedReq.requestSha256,
          requestBytesLength: detachedReq.bytesLength,
        },
      });
      let detachedPid: number | undefined;
      try {
        const detachedResumeProc = await runCliAsync(["resume", "--detach", "--json", "--", detachedDashId], cliEnv);
        expect(detachedResumeProc.exitCode).toBe(0);
        const detachedStart = JSON.parse(detachedResumeProc.stdout) as {
          runId: string;
          pid: number;
          detached: boolean;
        };
        detachedPid = detachedStart.pid;
        expect(detachedStart.runId).toBe(detachedDashId);
        expect(detachedStart.detached).toBe(true);
        const doneDeadline = Date.now() + 10_000;
        let detachedStatus = getRunStatus(detachedDashId, stateDir);
        while ((detachedStatus.status !== "completed" || isPidAlive(detachedStart.pid)) && Date.now() < doneDeadline) {
          await Bun.sleep(25);
          detachedStatus = getRunStatus(detachedDashId, stateDir);
        }
        expect(detachedStatus.runId).toBe(detachedDashId);
        expect(detachedStatus.status).toBe("completed");
        expect(detachedStatus.completedStages).toEqual(["intake", "issue", "preflight", "ready"]);
        expect(isPidAlive(detachedStart.pid)).toBe(false);
        detachedPid = undefined;
      } finally {
        if (detachedPid && isPidAlive(detachedPid) && readWorkerMeta(detachedPaths.workerMetaPath)?.pid === detachedPid) {
          process.kill(detachedPid, "SIGKILL");
        }
      }
    } finally {
      fakeT3.stop();
    }
  });

  test("boolean-flag true/false guard allows non-strict --json before sole positional run ID 'false' while still guarding extra positionals and strict flags", async () => {
    const caseDir = join(tmpDir, "boolean-flag-guard-scope");
    const stateDir = join(caseDir, "state");
    const ghDbPath = join(caseDir, "gh-db.json");
    const reqFilePath = join(caseDir, "req.txt");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });
    try {
      mkdirSync(caseDir, { recursive: true });
      const fakeGh = createFakeGhScript(caseDir, ghDbPath);
      writeFileSync(reqFilePath, "request from file\n", "utf8");

      const cliEnv: Record<string, string | undefined> = {
        ...process.env,
        TSTACK_GH: fakeGh,
        FULLSEND_STATE_DIR: stateDir,
        FULLSEND_MCP_URL: fakeT3.mcpUrl,
        FULLSEND_MCP_TOKEN: fakeT3.token,
        FULLSEND_LOCK_PATH: defaultLockPath(),
      };

      const init = initializeRun({
        requestBytes: Buffer.from("Run literally named false.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        runId: "false",
      });

      // Sole positional run ID 'false' works directly after --json / --no-json without requiring '--'.
      const statusJsonProc = await runCliAsync(["status", "--json", "false"], cliEnv);
      expect(statusJsonProc.exitCode).toBe(0);
      const statusJson = JSON.parse(statusJsonProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusJson.runId).toBe("false");
      expect(statusJson.requestSha256).toBe(init.requestSha256);

      const statusWithSepProc = await runCliAsync(["status", "--json", "--", "false"], cliEnv);
      expect(statusWithSepProc.exitCode).toBe(0);
      expect((JSON.parse(statusWithSepProc.stdout) as ReturnType<typeof getRunStatus>).runId).toBe("false");

      const statusNoJsonProc = await runCliAsync(["status", "--no-json", "false"], cliEnv);
      expect(statusNoJsonProc.exitCode).toBe(0);
      expect(statusNoJsonProc.stdout).toContain("run: false");

      const reportJsonProc = await runCliAsync(["report", "--json", "false"], cliEnv);
      expect(reportJsonProc.exitCode).toBe(0);
      expect((JSON.parse(reportJsonProc.stdout) as { runId: string }).runId).toBe("false");

      const resumeJsonProc = await runCliAsync(["resume", "--json", "false"], cliEnv);
      expect(resumeJsonProc.exitCode).toBe(0);
      const resumed = JSON.parse(resumeJsonProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(resumed.runId).toBe("false");
      expect(resumed.status).toBe("completed");

      // Extra positional after --json (or --json false paired with --request-file) is still rejected.
      const extraStatus = await runCliAsync(["status", "--json", "false", "extra"], cliEnv);
      expect(extraStatus.exitCode).toBe(1);
      expect(extraStatus.stderr.trim()).toBe(
        "fullsend: Boolean option '--json' does not take a value ('false'); omit the value or use '--no-json'.",
      );

      const trailingBoolStatus = await runCliAsync(["status", "false", "--json", "true"], cliEnv);
      expect(trailingBoolStatus.exitCode).toBe(1);
      expect(trailingBoolStatus.stderr.trim()).toBe(
        "fullsend: Boolean option '--json' does not take a value ('true'); omit the value or use '--no-json'.",
      );

      // `start` keeps the boolean-flag guard unconditionally before `--` so `start --json false` never creates run state.
      const ghCallsBeforeStart = readGhCreateCalls(ghDbPath);
      const startJsonFalse = await runCliAsync(
        ["start", "--json", "false", "--run-id", "fs-start-json-false", "--repo-root", repoDir, "--project-id", TEST_PROJECT_ID],
        cliEnv,
      );
      expect(startJsonFalse.exitCode).toBe(1);
      expect(startJsonFalse.stderr.trim()).toBe(
        "fullsend: Boolean option '--json' does not take a value ('false'); omit the value or use '--no-json'.",
      );
      expect(existsSync(join(stateDir, "runs", "fs-start-json-false"))).toBe(false);
      expect(readGhCreateCalls(ghDbPath)).toBe(ghCallsBeforeStart);

      // Explicit `--` still permits a literal 'false' request on `start`.
      const startJsonSepFalse = await runCliAsync(
        [
          "start",
          "--foreground",
          "--json",
          "--run-id",
          "fs-start-json-sep-false",
          "--repo-root",
          repoDir,
          "--project-id",
          TEST_PROJECT_ID,
          "--",
          "false",
        ],
        cliEnv,
      );
      expect(startJsonSepFalse.exitCode).toBe(0);
      const startedSepJson = JSON.parse(startJsonSepFalse.stdout) as ReturnType<typeof getRunStatus>;
      expect(startedSepJson.runId).toBe("fs-start-json-sep-false");
      expect(startedSepJson.status).toBe("completed");

      const startReqFileBool = await runCliAsync(
        ["start", "--json", "false", "--request-file", reqFilePath, "--repo-root", repoDir],
        cliEnv,
      );
      expect(startReqFileBool.exitCode).toBe(1);
      expect(startReqFileBool.stderr.trim()).toBe(
        "fullsend: Boolean option '--json' does not take a value ('false'); omit the value or use '--no-json'.",
      );

      // Strict control-flow / safety flags still reject immediately following true/false even with one positional.
      const resumeDetachFalse = await runCliAsync(["resume", "--detach", "false"], cliEnv);
      expect(resumeDetachFalse.exitCode).toBe(1);
      expect(resumeDetachFalse.stderr.trim()).toBe(
        "fullsend: Boolean option '--detach' does not take a value ('false'); omit the value or use '--no-detach'.",
      );

      const resumeForegroundFalse = await runCliAsync(["resume", "--foreground", "false"], cliEnv);
      expect(resumeForegroundFalse.exitCode).toBe(1);
      expect(resumeForegroundFalse.stderr.trim()).toBe(
        "fullsend: Boolean option '--foreground' does not take a value ('false'); omit the value or use '--no-foreground'.",
      );

      const startDetachFalse = await runCliAsync(["start", "--detach", "false", "--repo-root", repoDir], cliEnv);
      expect(startDetachFalse.exitCode).toBe(1);
      expect(startDetachFalse.stderr.trim()).toBe(
        "fullsend: Boolean option '--detach' does not take a value ('false'); omit the value or use '--no-detach'.",
      );

      const startForegroundTrue = await runCliAsync(["start", "--foreground", "true", "--repo-root", repoDir], cliEnv);
      expect(startForegroundTrue.exitCode).toBe(1);
      expect(startForegroundTrue.stderr.trim()).toBe(
        "fullsend: Boolean option '--foreground' does not take a value ('true'); omit the value or use '--no-foreground'.",
      );
    } finally {
      fakeT3.stop();
    }
  });
});
