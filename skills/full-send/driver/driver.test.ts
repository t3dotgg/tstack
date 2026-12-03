import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type DriverCheckpoint, getRunStatus, initializeRun, runDriver } from "./driver.ts";
import { startFakeT3Server } from "./fake_t3.ts";
import { assertCommitLockedGradeResult, type GradeRequest, type GradeResult } from "./grader.ts";
import { GhIssueFiler, parseGitHubRepoSlug } from "./issue.ts";
import { isPidAlive, readWorkerMeta, replayJournal } from "./journal.ts";
import { getFileModeOctal } from "./t3.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const FULLSEND_BIN = join(SCRIPT_DIR, "..", "scripts", "fullsend");
const DRIVER_MODULE = join(SCRIPT_DIR, "driver.ts");
const T3_MODULE = join(SCRIPT_DIR, "t3.ts");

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

if len(args) == 12 and args[0] == "issue" and args[1] == "list":
    if (
        args[2] != "--repo"
        or args[4] != "--state"
        or args[5] != "all"
        or args[6] != "--search"
        or args[8] != "--json"
        or args[10] != "--limit"
        or args[11] != "10"
    ):
        sys.stderr.write(f"unexpected issue list args: {args}\\n")
        sys.exit(2)
    repo = args[3]
    search = args[7]
    fields = [f.strip() for f in args[9].split(",") if f.strip()]
    if not (search.startswith('"[fullsend:') and search.endswith(']" in:title')):
        sys.stderr.write(f"issue list search must target a run-specific [fullsend:<id>] prefix, got {search!r}\\n")
        sys.exit(2)
    needle = search.split('"')[1]
    db = load_db()
    matched = [
        {k: it[k] for k in fields if k in it}
        for it in db["issues"]
        if it["repo"] == repo and it["title"].startswith(needle)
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
  await runDriver(runId, { stateDir, client: stallingClient });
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
      // Verify the worker journaled its exact PID, still holds run.lock, and reached the exact checkpoint state before SIGKILL.
      expect(replayJournal(opts.journalPath).state.workerPid).toBe(workerPid);
      expect(existsSync(opts.lockPath)).toBe(true);
      const lockOwner = JSON.parse(readFileSync(opts.lockPath, "utf8")) as { pid: number };
      expect(lockOwner.pid).toBe(workerPid);
      opts.beforeKillAssert?.(workerPid);

      process.kill(workerPid, "SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(isPidAlive(workerPid)).toBe(false);
      // Because the worker died via SIGKILL, its finally block did NOT run and run.lock remains stale on disk.
      expect(existsSync(opts.lockPath)).toBe(true);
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

  test("request capture preserves verbatim bytes, 0600/0700 perms, independent SHA-256, and rejects stateDir inside repo", () => {
    const rawText = "Fix CSV parser: keep `$HOME`, 'single', \"double\", `ticks`, and trailing spaces   \nLine 2\n";
    const rawBytes = Buffer.from(rawText, "utf8");
    const independentDigest = expectedSha256(rawBytes);

    const insideRepoStateDir = join(repoDir, ".fullsend-state");
    expect(() =>
      initializeRun({
        requestBytes: rawBytes,
        repoRoot: repoDir,
        stateDir: insideRepoStateDir,
      }),
    ).toThrow(new Error(`State dir '${resolve(insideRepoStateDir)}' must live outside target repo '${resolve(repoDir)}'.`));

    const stateDir = join(tmpDir, "state-verbatim");
    const init = initializeRun({
      requestBytes: rawBytes,
      repoRoot: repoDir,
      stateDir,
    });
    expect(getFileModeOctal(init.runPaths.runDir)).toBe(0o700);
    expect(getFileModeOctal(init.runPaths.requestPath)).toBe(0o600);
    expect(getFileModeOctal(init.runPaths.journalPath)).toBe(0o600);
    const onDisk = readFileSync(init.runPaths.requestPath);
    expect(onDisk.equals(rawBytes)).toBe(true);
    expect(init.requestSha256).toBe(independentDigest);
    expect(init.baseSha).toBe(baseSha);
    expect(init.repoSlug).toBe("BrettHamlin/tstack");
  });

  test("GhIssueFiler sends verbatim bytes via stdin, verifies body, and deduplicates via findExistingIssue", async () => {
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
            "--search",
            '"[fullsend:fs-unit-1]" in:title',
            "--json",
            "number,url,title,body,createdAt",
            "--limit",
            "10",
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
      checkpoint: "after_side_effect:issue",
      expectedEvents: [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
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

  async function verifySigkillAcrossAllCheckpoints(truncateTail: boolean): Promise<void> {
    const requestBytes = Buffer.from("Implement deterministic crash recovery across every transition.\n", "utf8");
    const independentDigest = expectedSha256(requestBytes);

    // Baseline clean run
    const baseDir = join(tmpDir, `sigkill-baseline-${truncateTail ? "trunc" : "clean"}`);
    mkdirSync(baseDir, { recursive: true });
    const baseGhDb = join(baseDir, "gh-db.json");
    const baseGh = createFakeGhScript(baseDir, baseGhDb);
    const baselineServer = startFakeT3Server({ defaultOutput: { status: "ready" } });
    const baselineStateDir = join(baseDir, "state");
    const baselineInit = initializeRun({ requestBytes, repoRoot: repoDir, stateDir: baselineStateDir });
    const baselineFinal = await runDriver(baselineInit.runId, {
      stateDir: baselineStateDir,
      mcpUrl: baselineServer.mcpUrl,
      token: baselineServer.token,
      issueFiler: new GhIssueFiler({ ghBin: baseGh }),
    });
    expect(baselineFinal.status).toBe("completed");
    expect(baselineFinal.completedStages).toEqual(["intake", "issue", "preflight", "ready"]);
    expect(baselineFinal.requestSha256).toBe(independentDigest);
    expect(readGhCreateCalls(baseGhDb)).toBe(1);
    expect(baselineServer.launchedThreads.length).toBe(1);
    baselineServer.stop();

    for (const spec of CHECKPOINT_SPECS) {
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
        const init = initializeRun({ requestBytes, repoRoot: repoDir, stateDir });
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
            checkpoint === "after_progress:ready" || checkpoint === "after_side_effect:ready"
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

        // Resume reclaims stale lock, repairs truncated tail, and completes without duplicate side effects.
        const resumed = await runDriver(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        });
        expect(resumed.status).toBe("completed");
        expect(resumed.completedStages).toEqual(baselineFinal.completedStages);
        expect(resumed.requestSha256).toBe(independentDigest);
        expect(resumed.baseSha).toBe(baseSha);
        expect(resumed.issue?.bodySha256).toBe(independentDigest);
        expect(resumed.ready).toEqual({
          threadId: fakeT3.launchedThreads[0]!.threadId,
          threadRunId: fakeT3.launchedThreads[0]!.runId,
          clientRequestId: `fullsend:${init.runId}:ready`,
          status: "completed",
          output: { status: "ready" },
        });
        expect(existsSync(init.runPaths.lockPath)).toBe(false);

        const ghDb = JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number; issues: unknown[] };
        expect(ghDb.create_calls).toBe(1);
        expect(ghDb.issues.length).toBe(1);
        expect(fakeT3.launchedThreads.length).toBe(1);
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
  }

  test("planted SIGKILL of a separate worker at EVERY transition reclaims stale lock and executes side effects at most once", async () => {
    await verifySigkillAcrossAllCheckpoints(false);
  });

  test("planted SIGKILL at EVERY transition with a truncated trailing journal line recovers cleanly with at-most-once side effects", async () => {
    await verifySigkillAcrossAllCheckpoints(true);
  });

  test("SIGKILL right after t3_thread_launch succeeded on server (before progress journaled) deduplicates via clientRequestId", async () => {
    const caseDir = join(tmpDir, "sigkill-launch-dedup");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });

    try {
      const requestBytes = Buffer.from("Test clientRequestId deduplication on lost reply.\n", "utf8");
      const init = initializeRun({ requestBytes, repoRoot: repoDir, stateDir });

      const lostLaunchPreKillEvents = [
        "run_created:intake",
        "worker_started:intake",
        "transition_started:intake",
        "transition_completed:intake",
        "transition_started:issue",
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

      // The thread was ALREADY created on fakeT3, even though transition_progress was never written!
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

  test("CLI fullsend start --detach, match journaled worker PID before SIGKILL, status from disk, and resume to completion", async () => {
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
        ["start", requestText, "--detach", "--repo-root", repoDir, "--json"],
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

      // Match reported PID to both worker.json and the worker's journaled PID before signaling it.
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

      // Resume to completion via CLI.
      const resumeProc = await runCliAsync(["resume", started.runId, "--json"], cliEnv);
      expect(resumeProc.exitCode).toBe(0);
      const statusAfter = JSON.parse(resumeProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusAfter.status).toBe("completed");
      expect(statusAfter.completedStages).toEqual(["intake", "issue", "preflight", "ready"]);
      expect(statusAfter.requestSha256).toBe(independentDigest);
      expect(statusAfter.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(statusAfter.bunPath).toBe(Bun.which("bun")!);
      expect(statusAfter.workerPid).toBe(resumeProc.pid);
      expect(statusAfter.truncatedTail).toBe(false);

      // Verify zero duplicate side effects: 1 issue created, 1 thread launched, exact journal records & wait args!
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
});
