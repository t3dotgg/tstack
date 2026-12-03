import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DriverCheckpoint, getRunStatus, initializeRun, runDriver } from "./driver.ts";
import { startFakeT3Server } from "./fake_t3.ts";
import { assertCommitLockedGradeResult, type GradeRequest, type GradeResult } from "./grader.ts";
import {
  type FiledIssue,
  type FileIssueInput,
  GhIssueFiler,
  type IssueFiler,
  parseGitHubRepoSlug,
} from "./issue.ts";
import { isPidAlive, replayJournal, sha256Bytes } from "./journal.ts";
import { getFileModeOctal } from "./t3.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const FULLSEND_BIN = join(SCRIPT_DIR, "..", "scripts", "fullsend");

class SimulatedCrashError extends Error {
  constructor(checkpoint: string) {
    super(`Simulated kill at ${checkpoint}`);
    this.name = "SimulatedCrashError";
  }
}

class InMemoryIssueFiler implements IssueFiler {
  readonly issues = new Map<string, FiledIssue & { readonly bodyBytes: Uint8Array }>();
  createCalls = 0;
  findCalls = 0;
  private nextNum = 100;

  async fileRequestIssue(input: FileIssueInput): Promise<FiledIssue> {
    this.createCalls += 1;
    const number = ++this.nextNum;
    const bodySha256 = sha256Bytes(input.requestBytes);
    const filed: FiledIssue = {
      number,
      url: `https://github.com/${input.repo}/issues/${number}`,
      createdAt: "2026-12-03T12:00:00Z",
      repo: input.repo,
      bodySha256,
    };
    this.issues.set(`${input.repo}:${input.runId}`, {
      ...filed,
      bodyBytes: new Uint8Array(input.requestBytes),
    });
    return filed;
  }

  async findExistingIssue(query: {
    readonly runId: string;
    readonly transitionId: string;
    readonly repo: string;
    readonly requestBytes: Uint8Array;
    readonly requestSha256: string;
  }): Promise<FiledIssue | null> {
    this.findCalls += 1;
    const existing = this.issues.get(`${query.repo}:${query.runId}`);
    if (!existing) return null;
    if (!Buffer.from(existing.bodyBytes).equals(Buffer.from(query.requestBytes))) {
      throw new Error("Stored issue body did not match requestBytes.");
    }
    return {
      number: existing.number,
      url: existing.url,
      createdAt: existing.createdAt,
      repo: existing.repo,
      bodySha256: existing.bodySha256,
    };
  }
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
    i = 2
    while i < len(args):
        if args[i] == "--repo":
            repo = args[i + 1]; i += 2
        elif args[i] == "--title":
            title = args[i + 1]; i += 2
        elif args[i] == "--body-file":
            i += 2
        else:
            i += 1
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

if len(args) >= 3 and args[0] == "issue" and args[1] == "view":
    num = int(args[2])
    db = load_db()
    for item in db["issues"]:
        if item["number"] == num:
            print(json.dumps({
                "number": item["number"],
                "url": item["url"],
                "body": item["body"],
                "createdAt": item["createdAt"],
            }))
            sys.exit(0)
    sys.stderr.write(f"issue {num} not found\\n")
    sys.exit(1)

if len(args) >= 2 and args[0] == "issue" and args[1] == "list":
    search = ""
    i = 2
    while i < len(args):
        if args[i] == "--search":
            search = args[i + 1]; i += 2
        else:
            i += 1
    db = load_db()
    # Extract quoted prefix if present
    needle = search
    if '"' in search:
        parts = search.split('"')
        if len(parts) >= 2:
            needle = parts[1]
    matched = [it for it in db["issues"] if needle in it["title"]]
    print(json.dumps(matched))
    sys.exit(0)

sys.stderr.write(f"unsupported fake-gh args: {args}\\n")
sys.exit(2)
`;
  writeFileSync(scriptPath, script, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

describe("full-send driver skeleton, crash recovery, and CLI", () => {
  let tmpDir: string;
  let repoDir: string;
  let baseSha: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-driver-skeleton-"));
    repoDir = join(tmpDir, "target-repo");
    baseSha = initTempGitRepo(repoDir);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("request capture preserves verbatim bytes, 0600/0700 perms, and rejects stateDir inside repo", () => {
    const rawText = "Fix CSV parser: keep `$HOME`, 'single', \"double\", `ticks`, and trailing spaces   \nLine 2\n";
    const rawBytes = Buffer.from(rawText, "utf8");

    // Refuses state dir inside target repo
    expect(() =>
      initializeRun({
        requestBytes: rawBytes,
        repoRoot: repoDir,
        stateDir: join(repoDir, ".fullsend-state"),
      }),
    ).toThrow("must live outside target repo");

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
    expect(init.requestSha256).toBe(sha256Bytes(rawBytes));
    expect(init.baseSha).toBe(baseSha);
    expect(init.repoSlug).toBe("BrettHamlin/tstack");
  });

  test("GhIssueFiler sends verbatim bytes via stdin, verifies body, and deduplicates via findExistingIssue", async () => {
    expect(parseGitHubRepoSlug("https://github.com/BrettHamlin/tstack.git")).toBe("BrettHamlin/tstack");
    expect(parseGitHubRepoSlug("git@github.com:BrettHamlin/tstack.git")).toBe("BrettHamlin/tstack");

    const reqBytes = Buffer.from("Line 1 with $SHELL & `cmd`\nLine 2  \n", "utf8");
    const reqSha = sha256Bytes(reqBytes);
    const stored: Array<{ number: number; url: string; title: string; body: string; createdAt: string }> = [];

    const filer = new GhIssueFiler({
      runGh: (args, stdin) => {
        if (args[0] === "issue" && args[1] === "create") {
          expect(args).toContain("--repo");
          expect(args).toContain("BrettHamlin/tstack");
          expect(args).toContain("--body-file");
          expect(args).toContain("-");
          const titleIdx = args.indexOf("--title");
          const title = args[titleIdx + 1]!;
          const body = Buffer.from(stdin ?? new Uint8Array()).toString("utf8");
          const number = 77;
          const url = `https://github.com/BrettHamlin/tstack/issues/${number}`;
          stored.push({ number, url, title, body, createdAt: "2026-12-03T12:00:00Z" });
          return { exitCode: 0, stdout: `${url}\n`, stderr: "" };
        }
        if (args[0] === "issue" && args[1] === "view") {
          return { exitCode: 0, stdout: JSON.stringify(stored[0]), stderr: "" };
        }
        if (args[0] === "issue" && args[1] === "list") {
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

    // Mismatched body from GitHub is rejected.
    const manglingFiler = new GhIssueFiler({
      runGh: (args) => {
        if (args[1] === "create") {
          return { exitCode: 0, stdout: "https://github.com/BrettHamlin/tstack/issues/78\n", stderr: "" };
        }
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
    await expect(
      manglingFiler.fileRequestIssue({
        runId: "fs-unit-2",
        transitionId: "fs-unit-2:issue:1",
        repo: "BrettHamlin/tstack",
        title: "[fullsend:fs-unit-2] Test",
        requestBytes: reqBytes,
        requestSha256: reqSha,
      }),
    ).rejects.toThrow("Filed issue body mismatch");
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
      "commit mismatch",
    );
    expect(() => assertCommitLockedGradeResult(req, { ...valid, canaryLeaked: true })).toThrow("canaryLeaked");
    expect(() => assertCommitLockedGradeResult(req, { ...valid, failedRuleIds: ["R1"] })).toThrow("failed rules");
  });

  test("planted kill at EVERY transition (with and without truncated trailing journal line) resumes with at-most-once side effects", async () => {
    const checkpoints: ReadonlyArray<DriverCheckpoint> = [
      "before_intent:intake",
      "after_intent:intake",
      "after_side_effect:intake",
      "before_intent:issue",
      "after_intent:issue",
      "after_side_effect:issue",
      "before_intent:preflight",
      "after_intent:preflight",
      "after_side_effect:preflight",
      "before_intent:ready",
      "after_intent:ready",
      "after_progress:ready",
      "after_side_effect:ready",
      "before_finalize",
    ];

    const requestBytes = Buffer.from("Implement deterministic crash recovery across every transition.\n", "utf8");

    // Baseline clean run for final-state comparison
    const baselineServer = startFakeT3Server({ defaultOutput: { status: "ready" } });
    const baselineFiler = new InMemoryIssueFiler();
    const baselineStateDir = join(tmpDir, "state-baseline");
    const baselineInit = initializeRun({ requestBytes, repoRoot: repoDir, stateDir: baselineStateDir });
    const baselineFinal = await runDriver(baselineInit.runId, {
      stateDir: baselineStateDir,
      mcpUrl: baselineServer.mcpUrl,
      token: baselineServer.token,
      issueFiler: baselineFiler,
    });
    expect(baselineFinal.status).toBe("completed");
    expect(baselineFinal.completedStages).toEqual(["intake", "issue", "preflight", "ready"]);
    expect(baselineFiler.createCalls).toBe(1);
    expect(baselineServer.launchedThreads.length).toBe(1);
    baselineServer.stop();

    for (const truncateTail of [false, true]) {
      for (const checkpoint of checkpoints) {
        const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });
        const filer = new InMemoryIssueFiler();
        const stateDir = join(tmpDir, `state-kill-${checkpoint.replace(/:/gu, "-")}-${truncateTail ? "trunc" : "clean"}`);
        try {
          const init = initializeRun({ requestBytes, repoRoot: repoDir, stateDir });
          let killedOnce = false;

          await expect(
            runDriver(init.runId, {
              stateDir,
              mcpUrl: fakeT3.mcpUrl,
              token: fakeT3.token,
              issueFiler: filer,
              onCheckpoint: (point) => {
                if (point === checkpoint && !killedOnce) {
                  killedOnce = true;
                  throw new SimulatedCrashError(point);
                }
              },
            }),
          ).rejects.toThrow(`Simulated kill at ${checkpoint}`);

          if (truncateTail) {
            appendFileSync(init.runPaths.journalPath, '{"seq":999,"ts":"2026-12-03T12:00:00Z","type":"trun');
          }

          // Pure deterministic replay produces identical state & nextAction on repeated calls.
          const replayA = replayJournal(init.runPaths.journalPath);
          const replayB = replayJournal(init.runPaths.journalPath);
          expect(replayA.nextAction).toEqual(replayB.nextAction);
          expect(replayA.state).toEqual(replayB.state);
          expect(replayA.truncatedTail).toBe(truncateTail);

          // Resume to completion.
          const resumed = await runDriver(init.runId, {
            stateDir,
            mcpUrl: fakeT3.mcpUrl,
            token: fakeT3.token,
            issueFiler: filer,
          });
          expect(resumed.status).toBe("completed");
          expect(resumed.completedStages).toEqual(baselineFinal.completedStages);
          expect(resumed.requestSha256).toBe(baselineFinal.requestSha256);
          expect(resumed.baseSha).toBe(baselineFinal.baseSha);
          expect(resumed.issue?.bodySha256).toBe(baselineFinal.requestSha256);
          expect(resumed.ready?.output).toEqual({ status: "ready" });

          // Side effects executed AT MOST ONCE across crash + resume!
          expect(filer.createCalls).toBe(1);
          expect(fakeT3.launchedThreads.length).toBe(1);

          // Resuming an already completed run is an idempotent no-op.
          const secondResume = await runDriver(init.runId, {
            stateDir,
            mcpUrl: fakeT3.mcpUrl,
            token: fakeT3.token,
            issueFiler: filer,
          });
          expect(secondResume.status).toBe("completed");
          expect(filer.createCalls).toBe(1);
          expect(fakeT3.launchedThreads.length).toBe(1);
        } finally {
          fakeT3.stop();
        }
      }
    }
  });

  test("crash after t3_thread_launch succeeded on server (before progress journaled) deduplicates via clientRequestId", async () => {
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });
    const filer = new InMemoryIssueFiler();
    const stateDir = join(tmpDir, "state-launch-dedup");
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Test clientRequestId deduplication on lost reply.\n", "utf8"),
        repoRoot: repoDir,
        stateDir,
      });

      // Inject a fault where the first t3_thread_launch reaches the server, creates the thread,
      // and simulates a dropped response (HTTP 502) — wait: we can simulate a lost reply by
      // calling t3_thread_launch once via a wrapper or by letting the first call create the
      // thread on the server and fail before transition_progress is recorded.
      // Let's inject a one-time HTTP 503 right AFTER pre-seeding via a first run that crashes
      // at after_intent:ready after manually sending the launch with the exact same clientRequestId,
      // OR inject a server-side failure on the client after launch!
      // Cleanest: pass a wrapper client over real McpClient that crashes right after the first
      // t3_thread_launch succeeds on fakeT3 (before driver can write transition_progress!).
      let droppedFirstLaunchReply = false;
      const { McpClient } = await import("./t3.ts");
      const realClient = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
      await realClient.initialize();
      const droppingClient = {
        async callTool(name: string, args: Record<string, unknown> = {}) {
          const result = await realClient.callTool(name, args);
          if (name === "t3_thread_launch" && !droppedFirstLaunchReply) {
            droppedFirstLaunchReply = true;
            throw new SimulatedCrashError("lost_launch_reply");
          }
          return result;
        },
      };

      await expect(
        runDriver(init.runId, {
          stateDir,
          client: droppingClient,
          tokenClaims: fakeT3.claims,
          issueFiler: filer,
          onCheckpoint: () => {},
        }),
      ).rejects.toThrow("Simulated kill at lost_launch_reply");

      // The thread was ALREADY created on fakeT3, even though transition_progress was never written!
      expect(fakeT3.launchedThreads.length).toBe(1);
      const replayMid = replayJournal(init.runPaths.journalPath);
      expect(replayMid.state.inFlightTransition?.stage).toBe("ready");
      expect(replayMid.state.inFlightTransition?.progress).toBeUndefined();

      // Resume using real HTTP client to fakeT3: must reuse exact clientRequestId -> 0 duplicate threads!
      const finalState = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: filer,
      });
      await realClient.close();

      expect(finalState.status).toBe("completed");
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(finalState.ready?.threadId).toBe(fakeT3.launchedThreads[0]!.threadId);
      expect(filer.createCalls).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  async function runCliAsync(args: string[], env: Record<string, string | undefined>) {
    const proc = Bun.spawn([FULLSEND_BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  test("CLI fullsend start --detach, SIGKILL exact worker PID, status from disk, and resume to completion", async () => {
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
    // Pause the FIRST t3_thread_wait so the detached worker stays alive right after
    // recording transition_progress (threadId) until we send SIGKILL to its exact PID.
    fakeT3.injectFault("t3_thread_wait", {
      kind: "on_call",
      remaining: 1,
      handler: async () => {
        waitEnteredResolve();
        await waitGate;
      },
    });

    let spawnedPid: number | undefined;
    try {
      const cliEnv = {
        ...process.env,
        TSTACK_GH: fakeGh,
        FULLSEND_STATE_DIR: stateDir,
        FULLSEND_MCP_URL: fakeT3.mcpUrl,
        FULLSEND_MCP_TOKEN: fakeT3.token,
      };

      const startProc = await runCliAsync(
        ["start", "Build crash-safe driver skeleton", "--detach", "--repo-root", repoDir, "--json"],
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
      expect(started.runId).toStartWith("fs-");
      expect(started.pid).toBeGreaterThan(0);
      spawnedPid = started.pid;

      // Wait until the detached worker reaches t3_thread_wait on fakeT3.
      await Promise.race([
        waitEntered,
        Bun.sleep(10_000).then(() => {
          throw new Error("Timed out waiting for detached worker to reach t3_thread_wait");
        }),
      ]);

      // Status reads live worker & in-flight state from disk.
      const statusBeforeProc = await runCliAsync(["status", started.runId, "--json"], cliEnv);
      expect(statusBeforeProc.exitCode).toBe(0);
      const statusBefore = JSON.parse(statusBeforeProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusBefore.status).toBe("running");
      expect(statusBefore.stage).toBe("ready");
      expect(statusBefore.workerPid).toBe(spawnedPid);
      expect(statusBefore.workerAlive).toBe(true);
      expect(statusBefore.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(statusBefore.activeThreadId).toBe(fakeT3.launchedThreads[0]!.threadId);

      // Kill ONLY the exact detached worker PID we started with SIGKILL.
      process.kill(spawnedPid, "SIGKILL");
      releaseWait();

      const deadDeadline = Date.now() + 5_000;
      while (isPidAlive(spawnedPid) && Date.now() < deadDeadline) {
        await Bun.sleep(25);
      }
      expect(isPidAlive(spawnedPid)).toBe(false);
      spawnedPid = undefined;

      // Also simulate a torn trailing journal line from SIGKILL.
      const journalPath = join(stateDir, "runs", started.runId, "journal.jsonl");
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
      expect(statusAfter.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(statusAfter.bunPath).toBe(Bun.which("bun")!);
      expect(statusAfter.truncatedTail).toBe(false);

      // Verify zero duplicate side effects: 1 issue created, 1 thread launched!
      const ghDb = JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number; issues: unknown[] };
      expect(ghDb.create_calls).toBe(1);
      expect(ghDb.issues.length).toBe(1);
      expect(fakeT3.launchedThreads.length).toBe(1);
      expect(fakeT3.calls.filter((c) => c.toolName === "t3_thread_launch").length).toBe(1);
    } finally {
      releaseWait();
      if (spawnedPid && isPidAlive(spawnedPid)) {
        try {
          process.kill(spawnedPid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
      fakeT3.stop();
    }
  });
});
