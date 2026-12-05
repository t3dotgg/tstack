import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getRunStatus, initializeRun } from "./driver.ts";
import { type PipelineCheckpoint, prepareDetachedResume, runPipeline } from "./pipeline.ts";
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
  JOURNAL_SCHEMA_VERSION,
  readWorkerMeta,
  parseJournalFile,
  repairJournalTail,
  replayJournal,
  reserveRunDir,
  resolveRunPaths,
} from "./journal.ts";
import { defaultLockPath } from "./lock.ts";
import { getFileModeOctal } from "./t3.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const FULLSEND_BIN = join(SCRIPT_DIR, "..", "scripts", "fullsend");
const PIPELINE_MODULE = join(SCRIPT_DIR, "pipeline.ts");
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

function createPipelineCheckpointWorkerScript(dir: string): string {
  const scriptPath = join(dir, "pipeline-checkpoint-worker.ts");
  const source = `import { runPipeline } from ${JSON.stringify(PIPELINE_MODULE)};
import { McpClient } from ${JSON.stringify(T3_MODULE)};

const [runId, stateDir, mcpUrl, token, stopAt] = process.argv.slice(2);
if (!runId || !stateDir || !mcpUrl || !token || !stopAt) {
  throw new Error("Missing pipeline worker arguments.");
}

if (stopAt === "lost_launch_reply") {
  const realClient = new McpClient({ mcpUrl, token });
  await realClient.initialize();
  const stallingClient = {
    async callTool(name: string, args: Record<string, unknown>) {
      const res = await realClient.callTool(name, args);
      if (name === "t3_thread_launch" && String(args.title ?? "").includes("fullsend-build-")) {
        console.log("READY:lost_launch_reply");
        await new Promise(() => {});
      }
      return res;
    },
  };
  await runPipeline(runId, { stateDir, client: stallingClient, token });
} else {
  await runPipeline(runId, {
    stateDir,
    mcpUrl,
    token,
    onCheckpoint: async (point) => {
      if (point === stopAt) {
        console.log("READY:" + stopAt);
        await new Promise(() => {});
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
        throw new Error(`Timed out waiting for worker marker ${expectedMarker}. Partial output: ${buf}`);
      }
      if (next.done) {
        throw new Error(`Worker exited before emitting ${expectedMarker}. Output: ${buf}`);
      }
      buf += decoder.decode(next.value, { stream: true });
      if (buf.includes(`${expectedMarker}\n`)) return;
    }
    throw new Error(`Timed out waiting for ${expectedMarker}.`);
  } finally {
    reader.releaseLock();
  }
}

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

  async function runCliAsync(args: string[], env: Record<string, string | undefined>) {
    const proc = Bun.spawn([FULLSEND_BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { pid: proc.pid, exitCode, stdout, stderr };
  }

  function readGhCreateCalls(ghDbPath: string): number {
    if (!existsSync(ghDbPath)) return 0;
    return (JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number }).create_calls;
  }

  function readJournalTriples(journalPath: string): Array<string> {
    return parseJournalFile(journalPath).entries.map((e) => `${e.type}:${e.stage}:${e.transitionId}`);
  }

  async function spawnAndSigkillPipelineAtCheckpoint(opts: {
    readonly runId: string;
    readonly stateDir: string;
    readonly journalPath: string;
    readonly lockPath: string;
    readonly mcpUrl: string;
    readonly token: string;
    readonly fakeGh: string;
    readonly stopAt: PipelineCheckpoint | "lost_launch_reply";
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
      expect(replayJournal(opts.journalPath).state.workerPid).toBe(workerPid);
      expect(isRunLockHeld(opts.lockPath)).toBe(true);
      const lockOwner = JSON.parse(readFileSync(opts.lockPath, "utf8")) as { pid: number };
      expect(lockOwner.pid).toBe(workerPid);
      const lockInodeBefore = statSync(opts.lockPath).ino;
      opts.beforeKillAssert?.(workerPid);

      process.kill(workerPid, "SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(isPidAlive(workerPid)).toBe(false);
      expect(existsSync(opts.lockPath)).toBe(true);
      expect(statSync(opts.lockPath).ino).toBe(lockInodeBefore);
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


  function startFullPipelineT3(opts: {
    readonly waitDelayMs?: number;
    readonly unanimousNoContract?: boolean;
    readonly reviewBaseSha?: string;
    readonly reviewHeadSha?: string;
    readonly projectListPageSize?: number;
  } = {}) {
    return startFakeT3Server({
      ...(opts.waitDelayMs !== undefined ? { waitDelayMs: opts.waitDelayMs } : {}),
      ...(opts.projectListPageSize !== undefined ? { projectListPageSize: opts.projectListPageSize } : {}),
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a")) {
          return {
            status: "no_contract",
            grade_mode: null,
            entry_point: null,
            oracle_command: null,
            base_runner: null,
            rules: [],
            public_fixtures: [],
            reason: "Writer A sees no contract.",
          };
        }
        if (title.includes("key_writer_b")) {
          if (opts.unanimousNoContract) {
            return {
              status: "no_contract",
              grade_mode: null,
              entry_point: null,
              oracle_command: null,
              base_runner: null,
              rules: [],
              public_fixtures: [],
              reason: "Writer B also sees no contract.",
            };
          }
          return {
            status: "contract",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "solve",
              signature: "solve(x: number) -> number",
              input_schema: "number",
              output_schema: "number",
            },
            oracle_command: "python3 oracle.py",
            base_runner: null,
            rules: ["R1"],
            public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"x":1}' }],
            reason: "Writer B sees a contract.",
          };
        }
        if (title.includes("reviewer")) {
          return {
            verdict: "APPROVE",
            reviewed_base: opts.reviewBaseSha ?? baseSha,
            reviewed_head: opts.reviewHeadSha ?? baseSha,
            findings: [],
          };
        }
        if (title.includes("arbiter")) {
          return {
            ruling: "ambiguous",
            grade_mode: null,
            entry_point: null,
            rules: [],
            public_fixtures: [],
            base_runner: null,
            reason: "Spec does not settle whether a contract applies.",
          };
        }
        if (title.includes("fullsend-build-")) {
          return {
            head_sha: opts.reviewHeadSha ?? baseSha,
            branch: "feat/cli-build",
            base_branch: "main",
            claims: [],
          };
        }
        throw new Error(`Unexpected checker launch in CLI test: ${title}`);
      },
    });
  }

  function makeCompletePipelineStubOpts(headSha: string, fakeGh: string) {
    let prCreated = 0;
    const pr: {
      number: number;
      url: string;
      state: "OPEN" | "MERGED";
      headSha: string;
      headRefName: string;
      baseRefName: string;
      headRepoOwner: string;
      headRepoName: string;
      body: string;
      mergeCommitSha?: string;
    } = {
      number: 77,
      url: "https://github.com/BrettHamlin/tstack/pull/77",
      state: "OPEN",
      headSha,
      headRefName: "feat/dl1-recovery",
      baseRefName: "main",
      headRepoOwner: "BrettHamlin",
      headRepoName: "tstack",
      body: "",
    };
    return {
      issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
      prClient: {
        findExistingPr: async () => (prCreated > 0 ? { ...pr } : null),
        createPr: async (input: { body: string }) => {
          prCreated += 1;
          pr.body = input.body;
          return { ...pr };
        },
        updatePr: async (input: { body: string }) => {
          pr.body = input.body;
          return { ...pr };
        },
        getPr: async () => ({ ...pr }),
        getCheckRuns: async () => ({
          headSha,
          state: "green" as const,
          checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
          failingChecks: [],
          summary: "All 1 check(s) green.",
        }),
      },
      mergeRunner: {
        mergePr: async () => {
          pr.state = "MERGED";
          pr.mergeCommitSha = "a".repeat(40);
          return {
            merged: true,
            mergeCommitSha: "a".repeat(40),
            method: "merge" as const,
            alreadyMerged: false,
          };
        },
      },
      fetchBase: () => ({ attempted: false, ok: true, detail: "stub" }),
      gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
      pushBranch: () => undefined,
      buildRunner: () => ({ headSha, branch: "feat/dl1-recovery", baseBranch: "main" }),
      proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
      integrityScanner: () => ({ flags: [] }),
      ciPollIntervalMs: 0,
    };
  }

  test("runPipeline early-stage SIGKILL recovery (intake, issue, preflight + lost builder launch reply) with exact event/prefix/digest checks", async () => {
    const specs: ReadonlyArray<{
      readonly cp: PipelineCheckpoint;
      readonly expectedCreateCallsBeforeKill: number;
      readonly expectedPreKillTriples: (runId: string, pid: number) => ReadonlyArray<string>;
    }> = [
      {
        cp: "before_stage:intake",
        expectedCreateCallsBeforeKill: 0,
        expectedPreKillTriples: (id, pid) => [`run_created:intake:${id}:init`, `worker_started:intake:${id}:worker:${pid}`],
      },
      {
        cp: "after_intent:intake",
        expectedCreateCallsBeforeKill: 0,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
        ],
      },
      {
        cp: "before_stage:issue",
        expectedCreateCallsBeforeKill: 0,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
          `transition_completed:intake:${id}:intake:1`,
        ],
      },
      {
        cp: "after_intent:issue",
        expectedCreateCallsBeforeKill: 0,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
          `transition_completed:intake:${id}:intake:1`,
          `transition_started:issue:${id}:issue:1`,
        ],
      },
      {
        cp: "after_dispatch:issue",
        expectedCreateCallsBeforeKill: 0,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
          `transition_completed:intake:${id}:intake:1`,
          `transition_started:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
        ],
      },
      {
        cp: "after_created:issue",
        expectedCreateCallsBeforeKill: 1,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
          `transition_completed:intake:${id}:intake:1`,
          `transition_started:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
        ],
      },
      {
        cp: "before_stage:preflight",
        expectedCreateCallsBeforeKill: 1,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
          `transition_completed:intake:${id}:intake:1`,
          `transition_started:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
          `transition_completed:issue:${id}:issue:1`,
        ],
      },
      {
        cp: "after_intent:preflight",
        expectedCreateCallsBeforeKill: 1,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
          `transition_completed:intake:${id}:intake:1`,
          `transition_started:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
          `transition_completed:issue:${id}:issue:1`,
          `transition_started:preflight:${id}:preflight:1`,
        ],
      },
      {
        cp: "after_snapshot:preflight",
        expectedCreateCallsBeforeKill: 1,
        expectedPreKillTriples: (id, pid) => [
          `run_created:intake:${id}:init`,
          `worker_started:intake:${id}:worker:${pid}`,
          `transition_started:intake:${id}:intake:1`,
          `transition_completed:intake:${id}:intake:1`,
          `transition_started:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
          `transition_progress:issue:${id}:issue:1`,
          `transition_completed:issue:${id}:issue:1`,
          `transition_started:preflight:${id}:preflight:1`,
        ],
      },
    ];

    for (const torn of [false, true]) {
      for (const spec of specs) {
        const caseDir = join(tmpDir, `pipe-sigkill-${spec.cp.replace(":", "-")}-${torn ? "torn" : "clean"}`);
        const caseRepo = join(caseDir, "repo");
        const stateDir = join(caseDir, "state");
        const ghDbPath = join(caseDir, "gh-db.json");
        mkdirSync(caseDir, { recursive: true });
        const caseBase = initTempGitRepo(caseRepo);
        const runGit = (args: string[]) => {
          const r = Bun.spawnSync(["git", ...args], { cwd: caseRepo, stdout: "pipe", stderr: "pipe" });
          if (r.exitCode !== 0) throw new Error(r.stderr.toString());
          return r.stdout.toString().trim();
        };
        runGit(["checkout", "-b", "feat/dl1-recovery"]);
        writeFileSync(join(caseRepo, "README.md"), `# recovered ${spec.cp}\n`);
        runGit(["add", "README.md"]);
        runGit(["commit", "-m", "feature commit"]);
        const headSha = runGit(["rev-parse", "HEAD"]);
        const fakeGh = createFakeGhScript(caseDir, ghDbPath);
        const fakeT3 = startFullPipelineT3({ unanimousNoContract: true, reviewBaseSha: caseBase, reviewHeadSha: headSha });
        try {
          const reqBytes = Buffer.from(`Recover pipeline after SIGKILL at ${spec.cp} (torn=${torn}).\n`, "utf8");
          const expectedDigest = expectedSha256(reqBytes);
          const init = initializeRun({
            requestBytes: reqBytes,
            repoRoot: caseRepo,
            baseSha: caseBase,
            proofCommands: ["true"],
            projectId: TEST_PROJECT_ID,
            stateDir,
            mcpUrl: fakeT3.mcpUrl,
          });
          const killedPid = await spawnAndSigkillPipelineAtCheckpoint({
            runId: init.runId,
            stateDir,
            journalPath: init.runPaths.journalPath,
            lockPath: init.runPaths.lockPath,
            mcpUrl: fakeT3.mcpUrl,
            token: fakeT3.token,
            fakeGh,
            stopAt: spec.cp,
            beforeKillAssert: (pid) => {
              expect(readGhCreateCalls(ghDbPath)).toBe(spec.expectedCreateCallsBeforeKill);
              expect(fakeT3.launchedThreads.length).toBe(0);
              expect(fakeT3.calls.filter((c) => c.toolName === "orchestrator_capabilities").length).toBe(
                spec.cp === "after_snapshot:preflight" ? 1 : 0,
              );
              expect(readJournalTriples(init.runPaths.journalPath)).toEqual([...spec.expectedPreKillTriples(init.runId, pid)]);
            },
          });
          const committedPrefixBytes = readFileSync(init.runPaths.journalPath);
          if (torn) {
            appendFileSync(init.runPaths.journalPath, '{"seq":999,"type":"transition_comp');
          }
          const completed = await runPipeline(init.runId, {
            stateDir,
            mcpUrl: fakeT3.mcpUrl,
            token: fakeT3.token,
            ...(spec.cp === "after_dispatch:issue" ? { allowIssueRetry: true } : {}),
            ...makeCompletePipelineStubOpts(headSha, fakeGh),
          });
          expect(completed.runStopped).toBeUndefined();
          expect(completed.status).toBe("completed");
          expect(completed.pipelineMode).toBe("full");
          expect(completed.requestSha256).toBe(expectedDigest);
          expect(completed.issue?.number).toBe(41);
          expect(completed.issue?.bodySha256).toBe(expectedDigest);
          expect(completed.baseSha).toBe(caseBase);
          expect(completed.projectId).toBe(TEST_PROJECT_ID);
          expect(readGhCreateCalls(ghDbPath)).toBe(1);
          expect(readFileSync(init.runPaths.journalPath).subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);

          // Pin exact ordered early-stage journal triples (intent, issue dispatch/created progress, and completions through preflight).
          const entries = parseJournalFile(init.runPaths.journalPath).entries;
          expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
          const preflightDoneIdx = entries.findIndex(
            (e) => e.type === "transition_completed" && e.stage === "preflight",
          );
          expect(preflightDoneIdx).toBeGreaterThan(0);
          const preKillTriples = spec.expectedPreKillTriples(init.runId, killedPid);
          const resumeStage = preKillTriples.at(-1)!.split(":")[1]!;
          const postKillEarlyTriples = entries
            .slice(preKillTriples.length, preflightDoneIdx + 1)
            .map((e) => `${e.type}:${e.stage}:${e.transitionId}`);
          const fullEarlyStages = [
            `transition_started:intake:${init.runId}:intake:1`,
            `transition_completed:intake:${init.runId}:intake:1`,
            `transition_started:issue:${init.runId}:issue:1`,
            `transition_progress:issue:${init.runId}:issue:1`,
            `transition_progress:issue:${init.runId}:issue:1`,
            `transition_completed:issue:${init.runId}:issue:1`,
            `transition_started:preflight:${init.runId}:preflight:1`,
            `transition_completed:preflight:${init.runId}:preflight:1`,
          ];
          const expectedPostKillEarly =
            spec.cp === "before_stage:intake" || spec.cp === "after_intent:intake"
              ? [`worker_started:${resumeStage}:${init.runId}:worker:${process.pid}`, ...fullEarlyStages]
              : spec.cp === "before_stage:issue"
                ? [`worker_started:${resumeStage}:${init.runId}:worker:${process.pid}`, ...fullEarlyStages.slice(2)]
                : spec.cp === "after_intent:issue" || spec.cp === "after_dispatch:issue"
                  ? [`worker_started:${resumeStage}:${init.runId}:worker:${process.pid}`, ...fullEarlyStages.slice(3)]
                  : spec.cp === "after_created:issue"
                    ? [`worker_started:${resumeStage}:${init.runId}:worker:${process.pid}`, ...fullEarlyStages.slice(5)]
                    : [`worker_started:${resumeStage}:${init.runId}:worker:${process.pid}`, ...fullEarlyStages.slice(6)];
          expect(postKillEarlyTriples).toEqual(expectedPostKillEarly);
          expect(entries.filter((e) => e.type === "worker_started").map((e) => e.payload.pid)).toEqual([killedPid, process.pid]);

          // Second resume of a completed run must be a strict no-op preserving exact journal bytes & side effects.
          const journalBeforeSecond = readFileSync(init.runPaths.journalPath);
          const callsBeforeSecond = fakeT3.calls.length;
          const second = await runPipeline(init.runId, {
            stateDir,
            mcpUrl: fakeT3.mcpUrl,
            token: fakeT3.token,
            ...makeCompletePipelineStubOpts(headSha, fakeGh),
          });
          expect(second).toEqual(completed);
          expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeSecond)).toBe(true);
          expect(fakeT3.calls.length).toBe(callsBeforeSecond);
          expect(readGhCreateCalls(ghDbPath)).toBe(1);
        } finally {
          fakeT3.stop();
        }
      }
    }

    // Lost initial builder t3_thread_launch reply deduplicates via clientRequestId (2 RPCs -> 1 server thread, exact wait target).
    {
      const caseDir = join(tmpDir, "pipe-sigkill-lost-builder-launch-reply");
      const caseRepo = join(caseDir, "repo");
      const stateDir = join(caseDir, "state");
      const ghDbPath = join(caseDir, "gh-db.json");
      mkdirSync(caseDir, { recursive: true });
      const caseBase = initTempGitRepo(caseRepo);
      const runGit = (args: string[]) => {
        const r = Bun.spawnSync(["git", ...args], { cwd: caseRepo, stdout: "pipe", stderr: "pipe" });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString().trim();
      };
      runGit(["checkout", "-b", "feat/cli-build"]);
      writeFileSync(join(caseRepo, "README.md"), "# lost launch reply\n");
      runGit(["add", "README.md"]);
      runGit(["commit", "-m", "builder commit"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      const fakeGh = createFakeGhScript(caseDir, ghDbPath);
      const fakeT3 = startFullPipelineT3({ unanimousNoContract: true, reviewBaseSha: caseBase, reviewHeadSha: headSha });
      try {
        const reqBytes = Buffer.from("Test builder clientRequestId deduplication on lost launch reply.\n", "utf8");
        const expectedDigest = expectedSha256(reqBytes);
        const init = initializeRun({
          requestBytes: reqBytes,
          repoRoot: caseRepo,
          baseSha: caseBase,
          proofCommands: ["true"],
          projectId: TEST_PROJECT_ID,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
        });
        await spawnAndSigkillPipelineAtCheckpoint({
          runId: init.runId,
          stateDir,
          journalPath: init.runPaths.journalPath,
          lockPath: init.runPaths.lockPath,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          fakeGh,
          stopAt: "lost_launch_reply",
          beforeKillAssert: () => {
            const builderThreads = fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-"));
            expect(builderThreads.length).toBe(1);
            const state = replayJournal(init.runPaths.journalPath).state;
            expect(state.inFlightTransition?.stage).toBe("build");
            expect(state.inFlightTransition?.progress?.threadId).toBeUndefined();
            expect(state.inFlightTransition?.progress?.threadRunId).toBeUndefined();
          },
        });
        const lostReplyCommittedPrefix = readFileSync(init.runPaths.journalPath);
        const acceptedBuilderThread = fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-"))[0]!;
        const stubs = makeCompletePipelineStubOpts(headSha, fakeGh);
        // Align prClient headRefName with builder's branch (`feat/cli-build`).
        const cliPr = {
          number: 78,
          url: "https://github.com/BrettHamlin/tstack/pull/78",
          state: "OPEN" as "OPEN" | "MERGED",
          headSha,
          headRefName: "feat/cli-build",
          baseRefName: "main",
          headRepoOwner: "BrettHamlin",
          headRepoName: "tstack",
          body: "",
          mergeCommitSha: undefined as string | undefined,
        };
        let cliPrCreated = 0;
        const resumed = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: stubs.issueFiler,
          prClient: {
            findExistingPr: async () => (cliPrCreated > 0 ? { ...cliPr } : null),
            createPr: async (input: { body: string }) => {
              cliPrCreated += 1;
              cliPr.body = input.body;
              return { ...cliPr };
            },
            updatePr: async (input: { body: string }) => {
              cliPr.body = input.body;
              return { ...cliPr };
            },
            getPr: async () => ({ ...cliPr }),
            getCheckRuns: async () => ({
              headSha,
              state: "green" as const,
              checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
              failingChecks: [],
              summary: "All 1 check(s) green.",
            }),
          },
          mergeRunner: {
            mergePr: async () => {
              cliPr.state = "MERGED";
              cliPr.mergeCommitSha = "b".repeat(40);
              return { merged: true, mergeCommitSha: "b".repeat(40), method: "merge" as const, alreadyMerged: false };
            },
          },
          fetchBase: stubs.fetchBase,
          gateRecorder: stubs.gateRecorder,
          pushBranch: stubs.pushBranch,
          proofRunner: stubs.proofRunner,
          integrityScanner: stubs.integrityScanner,
          ciPollIntervalMs: 0,
        });
        expect(resumed.runStopped).toBeUndefined();
        expect(resumed.status).toBe("completed");
        expect(resumed.requestSha256).toBe(expectedDigest);
        expect(resumed.issue?.bodySha256).toBe(expectedDigest);
        expect(resumed.baseSha).toBe(caseBase);
        expect(resumed.projectId).toBe(TEST_PROJECT_ID);
        expect(readGhCreateCalls(ghDbPath)).toBe(1);

        const builderLaunchRpcs = fakeT3.calls.filter(
          (c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes("fullsend-build-"),
        );
        expect(builderLaunchRpcs.length).toBe(2);
        expect(builderLaunchRpcs.map((c) => c.args.clientRequestId)).toEqual([
          `fullsend:${init.runId}:build`,
          `fullsend:${init.runId}:build`,
        ]);
        expect(fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-")).length).toBe(1);
        const builderWaits = fakeT3.calls.filter(
          (c) => c.toolName === "t3_thread_wait" && c.args.threadId === acceptedBuilderThread.threadId,
        );
        expect(builderWaits.map((c) => ({ threadId: c.args.threadId, runId: c.args.runId, untilOutput: c.args.untilOutput }))).toEqual([
          { threadId: acceptedBuilderThread.threadId, runId: acceptedBuilderThread.runId, untilOutput: true },
        ]);
        expect(
          readFileSync(init.runPaths.journalPath)
            .subarray(0, lostReplyCommittedPrefix.length)
            .equals(lostReplyCommittedPrefix),
        ).toBe(true);
      } finally {
        fakeT3.stop();
      }
    }

    // before_finalize crash recovery (clean and torn tail): pins strictly 1 merge and strictly 1 run_completed with preserved committed prefix.
    for (const torn of [false, true]) {
      const caseDir = join(tmpDir, `pipe-before-finalize-${torn ? "torn" : "clean"}`);
      const caseRepo = join(caseDir, "repo");
      const stateDir = join(caseDir, "state");
      const ghDbPath = join(caseDir, "gh-db.json");
      mkdirSync(caseDir, { recursive: true });
      const caseBase = initTempGitRepo(caseRepo);
      const runGit = (args: string[]) => {
        const r = Bun.spawnSync(["git", ...args], { cwd: caseRepo, stdout: "pipe", stderr: "pipe" });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString().trim();
      };
      runGit(["checkout", "-b", "feat/dl1-recovery"]);
      writeFileSync(join(caseRepo, "README.md"), `# before_finalize ${torn}\n`);
      runGit(["add", "README.md"]);
      runGit(["commit", "-m", "finalize commit"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      const fakeGh = createFakeGhScript(caseDir, ghDbPath);
      const fakeT3 = startFullPipelineT3({ unanimousNoContract: true, reviewBaseSha: caseBase, reviewHeadSha: headSha });
      let mergeCalls = 0;
      const stubs = makeCompletePipelineStubOpts(headSha, fakeGh);
      const countingMergeRunner = {
        mergePr: async () => {
          mergeCalls += 1;
          return stubs.mergeRunner.mergePr();
        },
      };
      try {
        const init = initializeRun({
          requestBytes: Buffer.from(`Recover after crash at before_finalize (torn=${torn}).\n`, "utf8"),
          repoRoot: caseRepo,
          baseSha: caseBase,
          proofCommands: ["true"],
          projectId: TEST_PROJECT_ID,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
        });
        await expect(
          runPipeline(init.runId, {
            stateDir,
            mcpUrl: fakeT3.mcpUrl,
            token: fakeT3.token,
            ...stubs,
            mergeRunner: countingMergeRunner,
            onCheckpoint: (pt) => {
              if (pt === "before_finalize") throw new Error("planted crash at before_finalize");
            },
          }),
        ).rejects.toThrow("planted crash at before_finalize");
        expect(mergeCalls).toBe(1);
        const committedPrefix = readFileSync(init.runPaths.journalPath);
        if (torn) {
          appendFileSync(init.runPaths.journalPath, '{"seq":999,"type":"run_comp');
        }
        const completed = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          ...stubs,
          mergeRunner: countingMergeRunner,
        });
        expect(completed.runStopped).toBeUndefined();
        expect(completed.status).toBe("completed");
        expect(mergeCalls).toBe(1);
        expect(readFileSync(init.runPaths.journalPath).subarray(0, committedPrefix.length).equals(committedPrefix)).toBe(true);
        const entries = parseJournalFile(init.runPaths.journalPath).entries;
        expect(entries.filter((e) => e.type === "run_completed").length).toBe(1);
        expect(entries.filter((e) => e.type === "merge_recorded").length).toBe(1);
      } finally {
        fakeT3.stop();
      }
    }
  }, 45_000);

  test("runPipeline resolves projectId across paginated t3_project_list, refuses missing project/route, and reconciles ambiguous issue create", async () => {
    // 1. Page-3 project lookup -> SIGKILL after intake -> bare resume routes builder to page-3 projectId + missing-project refusal.
    {
      const caseDir = join(tmpDir, "pipe-paginated-project");
      const caseRepo = join(caseDir, "repo");
      const stateDir = join(caseDir, "state");
      const ghDbPath = join(caseDir, "gh-db.json");
      mkdirSync(caseDir, { recursive: true });
      const caseBase = initTempGitRepo(caseRepo);
      const fakeGh = createFakeGhScript(caseDir, ghDbPath);
      const fakeT3 = startFullPipelineT3({ projectListPageSize: 1, unanimousNoContract: true });
      fakeT3.registerProject({ id: "proj-p1", title: "other-1", workspaceRoot: "/tmp/other-1" });
      fakeT3.registerProject({ id: "proj-p2", title: "other-2", workspaceRoot: "/tmp/other-2" });
      fakeT3.registerProject({ id: "proj-p3-match", title: "target", workspaceRoot: caseRepo });
      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Resolve project on page 3.\n", "utf8"),
          repoRoot: caseRepo,
          baseSha: caseBase,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
        });
        expect(init.projectId).toBeUndefined();
        await spawnAndSigkillPipelineAtCheckpoint({
          runId: init.runId,
          stateDir,
          journalPath: init.runPaths.journalPath,
          lockPath: init.runPaths.lockPath,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          fakeGh,
          stopAt: "after_stage:intake",
        });
        const listCalls = fakeT3.calls.filter((c) => c.toolName === "t3_project_list").map((c) => c.args);
        expect(listCalls).toEqual([{}, { cursor: 1 }, { cursor: 2 }]);
        expect(replayJournal(init.runPaths.journalPath).state.projectId).toBe("proj-p3-match");

        // Bare resume without projectId launches builder targeting the project discovered on page 3.
        fakeT3.injectFault("t3_thread_wait", {
          kind: "on_call",
          remaining: 10,
          handler: async (args) => {
            const bt = fakeT3.launchedThreads.find((t) => t.title.includes("fullsend-build-"));
            if (bt && args.threadId === bt.threadId) {
              fakeT3.setThreadState(bt.threadId, { status: "waiting", pendingRequestCount: 1 });
            }
          },
        });
        const resumed = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        });
        expect(resumed.status).toBe("stopped");
        expect(resumed.runStopped?.stage).toBe("build");
        expect(resumed.projectId).toBe("proj-p3-match");
        expect(readGhCreateCalls(ghDbPath)).toBe(1);
        const builderLaunch = fakeT3.calls.find(
          (c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes("fullsend-build-"),
        );
        expect(builderLaunch?.args.projectId).toBe("proj-p3-match");

        // Missing project refuses with complete diagnostic for canonical repo and 0 new creates.
        const fakeMissingT3 = startFullPipelineT3({ projectListPageSize: 1 });
        fakeMissingT3.registerProject({ id: "proj-other", title: "other", workspaceRoot: "/tmp/not-this-repo" });
        try {
          const missingInit = initializeRun({
            requestBytes: Buffer.from("Missing project must not file issue.\n", "utf8"),
            repoRoot: caseRepo,
            baseSha: caseBase,
            stateDir,
            mcpUrl: fakeMissingT3.mcpUrl,
          });
          const missingRes = await runPipeline(missingInit.runId, {
            stateDir,
            mcpUrl: fakeMissingT3.mcpUrl,
            token: fakeMissingT3.token,
            issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
          });
          expect(missingRes.status).toBe("stopped");
          expect(missingRes.runStopped?.stage).toBe("intake");
          expect(missingRes.runStopped?.error).toBe(
            `No T3 project registered for '${canonicalizePath(caseRepo)}'; pass --project-id <id> or register the repo in T3 first.`,
          );
          expect(readGhCreateCalls(ghDbPath)).toBe(1);

          // Register the repo and resume the exact same run: must discover project, file strictly 1 issue, and route builder to it.
          fakeMissingT3.registerProject({ id: "proj-registered-later", title: "target", workspaceRoot: caseRepo });
          fakeMissingT3.setOutputHandler((args) => {
            const title = String(args.title ?? "");
            if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
              return {
                status: "no_contract",
                grade_mode: null,
                entry_point: null,
                oracle_command: null,
                base_runner: null,
                rules: [],
                public_fixtures: [],
                reason: "No contract.",
              };
            }
            return { head_sha: caseBase, branch: "feat/cli-build", base_branch: "main", claims: [] };
          });
          fakeMissingT3.injectFault("t3_thread_wait", {
            kind: "on_call",
            remaining: 10,
            handler: async (args) => {
              const bt = fakeMissingT3.launchedThreads.find((t) => t.title.includes("fullsend-build-"));
              if (bt && args.threadId === bt.threadId) {
                fakeMissingT3.setThreadState(bt.threadId, { status: "waiting", pendingRequestCount: 1 });
              }
            },
          });
          const recovered = await runPipeline(missingInit.runId, {
            stateDir,
            mcpUrl: fakeMissingT3.mcpUrl,
            token: fakeMissingT3.token,
            issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
          });
          expect(recovered.status).toBe("stopped");
          expect(recovered.runStopped?.stage).toBe("build");
          expect(recovered.projectId).toBe("proj-registered-later");
          expect(readGhCreateCalls(ghDbPath)).toBe(2);
          const recoveredBuildLaunch = fakeMissingT3.calls.find(
            (c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes("fullsend-build-"),
          );
          expect(recoveredBuildLaunch?.args.projectId).toBe("proj-registered-later");
        } finally {
          fakeMissingT3.stop();
        }
      } finally {
        fakeT3.stop();
      }
    }

    // 2. Ambiguous pending issue create refuses duplicate & false-valued CLI retry flags, adopts visible issue, or creates strictly once on explicit retry.
    {
      const caseDir = join(tmpDir, "pipe-ambiguous-issue");
      const stateDir = join(caseDir, "state");
      const ghDbPath = join(caseDir, "gh-db.json");
      mkdirSync(caseDir, { recursive: true });
      const fakeGh = createFakeGhScript(caseDir, ghDbPath);
      const fakeT3 = startFullPipelineT3();
      try {
        const reqBytes = Buffer.from("Ambiguous issue reconciliation check.\n", "utf8");
        const init = initializeRun({
          requestBytes: reqBytes,
          repoRoot: repoDir,
          projectId: TEST_PROJECT_ID,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
        });
        await spawnAndSigkillPipelineAtCheckpoint({
          runId: init.runId,
          stateDir,
          journalPath: init.runPaths.journalPath,
          lockPath: init.runPaths.lockPath,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          fakeGh,
          stopAt: "after_dispatch:issue",
        });
        expect(readGhCreateCalls(ghDbPath)).toBe(0);

        // Bare resume refuses ambiguous creation without creating an issue.
        const refused = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        });
        expect(refused.status).toBe("stopped");
        expect(refused.runStopped?.stage).toBe("issue");
        expect(refused.runStopped?.error).toContain("Pending issue creation");
        expect(readGhCreateCalls(ghDbPath)).toBe(0);

        const cliEnv = {
          ...process.env,
          TSTACK_GH: fakeGh,
          FULLSEND_STATE_DIR: stateDir,
          FULLSEND_MCP_URL: fakeT3.mcpUrl,
          FULLSEND_MCP_TOKEN: fakeT3.token,
        };

        // Negated and explicit-value forms of --allow-issue-retry must NEVER authorize a write.
        const negRetry = await runCliAsync(["resume", init.runId, "--no-allow-issue-retry", "--json"], cliEnv);
        expect(negRetry.exitCode).toBe(2);
        const negStatus = JSON.parse(negRetry.stdout) as ReturnType<typeof getRunStatus>;
        expect(negStatus.status).toBe("stopped");
        expect(negStatus.stage).toBe("issue");
        expect(readGhCreateCalls(ghDbPath)).toBe(0);

        const journalBeforeBadRetries = readFileSync(init.runPaths.journalPath);
        for (const badVal of ["true", "false"] as const) {
          const badRetry = await runCliAsync(["resume", "--allow-issue-retry", badVal, init.runId], cliEnv);
          expect(badRetry.exitCode).toBe(1);
          expect(badRetry.stderr.trim()).toBe(
            `fullsend: Boolean option '--allow-issue-retry' does not take a value ('${badVal}'); omit the value or use '--no-allow-issue-retry'.`,
          );
          expect(readGhCreateCalls(ghDbPath)).toBe(0);
          expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeBadRetries)).toBe(true);
        }
        const eqFalseRetry = await runCliAsync(["resume", "--allow-issue-retry=false", init.runId], cliEnv);
        expect(eqFalseRetry.exitCode).toBe(1);
        expect(eqFalseRetry.stderr.trim()).toBe("fullsend: Option '--allow-issue-retry' does not take an argument");
        expect(readGhCreateCalls(ghDbPath)).toBe(0);
        expect(readFileSync(init.runPaths.journalPath).equals(journalBeforeBadRetries)).toBe(true);

        // Strict guard even when a pending run is literally named `false`.
        const falseNamedInit = initializeRun({
          runId: "false",
          requestBytes: Buffer.from("Pending run literally named false.\n", "utf8"),
          repoRoot: repoDir,
          projectId: TEST_PROJECT_ID,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
        });
        await spawnAndSigkillPipelineAtCheckpoint({
          runId: falseNamedInit.runId,
          stateDir,
          journalPath: falseNamedInit.runPaths.journalPath,
          lockPath: falseNamedInit.runPaths.lockPath,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          fakeGh,
          stopAt: "after_dispatch:issue",
        });
        const falseJournalBefore = readFileSync(falseNamedInit.runPaths.journalPath);
        const strictFalseGuard = await runCliAsync(["resume", "--allow-issue-retry", "false"], cliEnv);
        expect(strictFalseGuard.exitCode).toBe(1);
        expect(strictFalseGuard.stderr.trim()).toBe(
          "fullsend: Boolean option '--allow-issue-retry' does not take a value ('false'); omit the value or use '--no-allow-issue-retry'.",
        );
        expect(readGhCreateCalls(ghDbPath)).toBe(0);
        expect(readFileSync(falseNamedInit.runPaths.journalPath).equals(falseJournalBefore)).toBe(true);

        // Explicit CLI --allow-issue-retry creates strictly 1 issue and proceeds to key stage.
        const retried = await runCliAsync(["resume", init.runId, "--allow-issue-retry", "--json"], cliEnv);
        expect(retried.exitCode).toBe(2);
        const retriedStatus = JSON.parse(retried.stdout) as ReturnType<typeof getRunStatus>;
        expect(retriedStatus.issueNumber).toBe(41);
        expect(retriedStatus.stage).toBe("key");
        expect(retriedStatus.stopReason).toBe("key_spec_ambiguous");
        expect(readGhCreateCalls(ghDbPath)).toBe(1);

        // Adoption path: seed independently specified title -> bare resume adopts issue 99 with 0 new creates.
        const adoptReqBytes = Buffer.from("Adopt visible issue after dispatch crash.\n", "utf8");
        const adoptInit = initializeRun({
          requestBytes: adoptReqBytes,
          repoRoot: repoDir,
          projectId: TEST_PROJECT_ID,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
        });
        await spawnAndSigkillPipelineAtCheckpoint({
          runId: adoptInit.runId,
          stateDir,
          journalPath: adoptInit.runPaths.journalPath,
          lockPath: adoptInit.runPaths.lockPath,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          fakeGh,
          stopAt: "after_dispatch:issue",
        });
        const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as { next_number: number; create_calls: number; issues: Array<Record<string, unknown>> };
        db.issues.push({
          number: 99,
          url: "https://github.com/BrettHamlin/tstack/issues/99",
          title: `[fullsend:${adoptInit.runId}] Adopt visible issue after dispatch crash.`,
          body: "Adopt visible issue after dispatch crash.\n",
          createdAt: "2026-12-03T12:00:00Z",
          repo: "BrettHamlin/tstack",
        });
        writeFileSync(ghDbPath, JSON.stringify(db));
        const adopted = await runPipeline(adoptInit.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        });
        expect(adopted.issue?.number).toBe(99);
        expect(adopted.status).toBe("stopped");
        expect(adopted.runStopped?.stopReason).toBe("key_spec_ambiguous");
        expect(readGhCreateCalls(ghDbPath)).toBe(1);
      } finally {
        fakeT3.stop();
      }
    }

    // 3. Resume revalidates required provider routes after preflight: removing only arbiter provider refuses with 0 launches.
    {
      const caseDir = join(tmpDir, "pipe-missing-route-resume");
      const stateDir = join(caseDir, "state");
      const ghDbPath = join(caseDir, "gh-db.json");
      mkdirSync(caseDir, { recursive: true });
      const fakeGh = createFakeGhScript(caseDir, ghDbPath);
      const fakeT3 = startFullPipelineT3();
      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Missing arbiter provider route on resume.\n", "utf8"),
          repoRoot: repoDir,
          projectId: TEST_PROJECT_ID,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
        });
        await spawnAndSigkillPipelineAtCheckpoint({
          runId: init.runId,
          stateDir,
          journalPath: init.runPaths.journalPath,
          lockPath: init.runPaths.lockPath,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          fakeGh,
          stopAt: "after_stage:preflight",
        });
        expect(fakeT3.launchedThreads.length).toBe(0);

        // Remove ONLY the arbiter provider (claudeAgent) from live T3 capabilities before resume.
        const reducedCaps = {
          ...DEFAULT_FAKE_CAPABILITIES,
          providers: DEFAULT_FAKE_CAPABILITIES.providers.filter(
            (p) => p.driverKind !== "claudeAgent" && p.providerInstanceId !== "claudeAgent",
          ),
        };
        fakeT3.setCapabilities(reducedCaps);
        const stopped = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
        });
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.error).toBe(
          "Resume preflight refused execution: Role 'arbiter' (claudeAgent/claude-fable-5-2): Provider 'claudeAgent' is not present in orchestrator_capabilities.",
        );
        expect(fakeT3.launchedThreads.length).toBe(0);
      } finally {
        fakeT3.stop();
      }
    }
  });

  test("legacy skeleton journals (including torn final records) are rejected without modifying or truncating a single byte", async () => {
    const caseDir = join(tmpDir, "legacy-skeleton-preserved");
    const stateDir = join(caseDir, "state");
    mkdirSync(caseDir, { recursive: true });
    const cliEnv = { ...process.env, FULLSEND_STATE_DIR: stateDir };

    for (const variant of ["in_flight_ready_torn", "completed_ready"] as const) {
      const legacyId = `fs-legacy-skel-${variant}`;
      const runPaths = resolveRunPaths(stateDir, legacyId);
      mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
      const req = captureRequestVerbatim(runPaths, Buffer.from("Legacy skeleton run\n", "utf8"));
      const lines = [
        JSON.stringify({
          seq: 1,
          ts: "2026-12-03T12:00:00.000Z",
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
            requestPath: req.requestPath,
            requestSha256: req.requestSha256,
            requestBytesLength: req.bytesLength,
          },
        }),
        JSON.stringify({
          seq: 2,
          ts: "2026-12-03T12:00:01.000Z",
          runId: legacyId,
          type: variant === "completed_ready" ? "run_completed" : "transition_started",
          stage: "ready",
          transitionId: `${legacyId}:ready:1`,
          payload: variant === "completed_ready" ? {} : { clientRequestId: `fullsend:${legacyId}:ready`, attempt: 1 },
        }),
      ];
      const rawContent =
        lines.join("\n") +
        "\n" +
        (variant === "in_flight_ready_torn" ? '{"seq":3,"type":"transition_comp' : "");
      writeFileSync(runPaths.journalPath, rawContent, { mode: 0o600 });
      const beforeBytes = readFileSync(runPaths.journalPath);

      expect(() => parseJournalFile(runPaths.journalPath)).toThrow(/legacy skeleton.*removed in DL-1/u);
      expect(() => repairJournalTail(runPaths.journalPath)).toThrow(/legacy skeleton.*removed in DL-1/u);
      expect(() => replayJournal(runPaths.journalPath)).toThrow(/legacy skeleton.*removed in DL-1/u);
      expect(() => getRunStatus(legacyId, stateDir)).toThrow(/legacy skeleton.*removed in DL-1/u);
      expect(() => prepareDetachedResume(legacyId, stateDir)).toThrow(/legacy skeleton.*removed in DL-1/u);
      await expect(runPipeline(legacyId, { stateDir })).rejects.toThrow(/legacy skeleton.*removed in DL-1/u);

      for (const sub of ["status", "report", "resume"] as const) {
        const proc = await runCliAsync([sub, legacyId], cliEnv);
        expect(proc.exitCode).toBe(1);
        expect(proc.stderr).toMatch(/legacy skeleton.*removed in DL-1/u);
      }
      const detachProc = await runCliAsync(["resume", "--detach", legacyId], cliEnv);
      expect(detachProc.exitCode).toBe(1);
      expect(detachProc.stderr).toMatch(/legacy skeleton.*removed in DL-1/u);

      // Exact bytes on disk (including any torn final line) must remain 100% untouched.
      expect(readFileSync(runPaths.journalPath).equals(beforeBytes)).toBe(true);
    }

    // Step 1: Pre-v2 full-mode journals (missing schemaVersion or older version, including torn tails)
    // are also rejected without modifying or truncating a single byte on disk.
    for (const [label, schemaVersion] of [
      ["unversioned_torn", undefined],
      ["v1_clean", 1],
    ] as const) {
      const oldId = `fs-old-schema-${label}`;
      const runPaths = resolveRunPaths(stateDir, oldId);
      mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
      const req = captureRequestVerbatim(runPaths, Buffer.from(`Old schema run ${label}\n`, "utf8"));
      const firstLine = JSON.stringify({
        seq: 1,
        ts: "2026-12-04T12:00:00.000Z",
        runId: oldId,
        type: "run_created",
        stage: "intake",
        transitionId: `${oldId}:init`,
        payload: {
          ...(schemaVersion !== undefined ? { schemaVersion } : {}),
          pipelineMode: "full",
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          projectId: TEST_PROJECT_ID,
          lockPath: defaultLockPath(),
          requestPath: req.requestPath,
          requestSha256: req.requestSha256,
          requestBytesLength: req.bytesLength,
        },
      });
      const rawContent = `${firstLine}\n${label === "unversioned_torn" ? '{"seq":2,"type":"transition_comp' : ""}`;
      writeFileSync(runPaths.journalPath, rawContent, { mode: 0o600 });
      const beforeBytes = readFileSync(runPaths.journalPath);

      expect(() => parseJournalFile(runPaths.journalPath)).toThrow(/unsupported journal schemaVersion/u);
      expect(() => repairJournalTail(runPaths.journalPath)).toThrow(/unsupported journal schemaVersion/u);
      expect(() => replayJournal(runPaths.journalPath)).toThrow(/unsupported journal schemaVersion/u);
      expect(() => getRunStatus(oldId, stateDir)).toThrow(/unsupported journal schemaVersion/u);
      expect(() => prepareDetachedResume(oldId, stateDir)).toThrow(/unsupported journal schemaVersion/u);
      await expect(runPipeline(oldId, { stateDir })).rejects.toThrow(/unsupported journal schemaVersion/u);
      expect(readFileSync(runPaths.journalPath).equals(beforeBytes)).toBe(true);
    }
  });

  test("three concurrent resume processes contend atomically on OS flock and strictly one executes", async () => {
    const caseDir = join(tmpDir, "concurrent-flock");
    mkdirSync(caseDir, { recursive: true });
    const ghDbPath = join(caseDir, "gh-db.json");
    const fakeGh = createFakeGhScript(caseDir, ghDbPath);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFullPipelineT3({ waitDelayMs: 300 });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Concurrent resume exclusivity check.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        stateDir,
      });
      expect(init.mode).toBe("full");

      // Park and SIGKILL a full-pipeline worker after acquiring the flock so all 3 resumes race on a killed lock file.
      await spawnAndSigkillPipelineAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: "before_stage:intake",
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
      const winners = results.filter((r) => r.exitCode === 2);
      const lockedOut = results.filter((r) => r.exitCode === 1);
      expect(winners.length).toBe(1);
      expect(lockedOut.length).toBe(2);
      for (const fail of lockedOut) {
        expect(fail.stderr.trim()).toBe(`fullsend: Run lock '${init.runPaths.lockPath}' is held by an active worker.`);
      }
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("key_writer_a")).length).toBe(1);
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("key_writer_b")).length).toBe(1);
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("arbiter")).length).toBe(1);
      const status = getRunStatus(init.runId, stateDir);
      expect(status.pipelineMode).toBe("full");
      expect(status.status).toBe("stopped");
      expect(status.stage).toBe("key");
      expect(status.stopReason).toBe("key_spec_ambiguous");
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
    const fakeT3 = startFullPipelineT3();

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

      const init = initializeRun({
        runId: missingRunId,
        requestBytes: Buffer.from("Reuse persisted mcpUrl on bare resume.\n", "utf8"),
        repoRoot: repoDir,
        projectId: TEST_PROJECT_ID,
        mcpUrl: fakeT3.mcpUrl,
        stateDir,
      });
      expect(init.mcpUrl).toBe(fakeT3.mcpUrl);
      expect(init.mode).toBe("full");

      // Kill a full-pipeline worker AFTER preflight completes, then resume bare with no URL flag or env var.
      await spawnAndSigkillPipelineAtCheckpoint({
        runId: init.runId,
        stateDir,
        journalPath: init.runPaths.journalPath,
        lockPath: init.runPaths.lockPath,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        fakeGh,
        stopAt: "after_stage:preflight",
      });
      expect(fakeT3.launchedThreads.length).toBe(0);

      const bareResume = await runCliAsync(["resume", init.runId, "--json"], baseEnv);
      expect(bareResume.exitCode).toBe(2);
      const statusAfter = JSON.parse(bareResume.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusAfter.pipelineMode).toBe("full");
      expect(statusAfter.status).toBe("stopped");
      expect(statusAfter.stage).toBe("key");
      expect(statusAfter.stopReason).toBe("key_spec_ambiguous");
      expect(statusAfter.mcpUrl).toBe(fakeT3.mcpUrl);
      expect(statusAfter.completedStages).toEqual(["intake", "issue", "preflight"]);
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("key_writer_a")).length).toBe(1);
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("key_writer_b")).length).toBe(1);
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("arbiter")).length).toBe(1);
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("CLI fullsend start with no --mode runs full pipeline (--detach, activeThreadId in builder wait, SIGKILL, torn tail recovery, bare resume, and report)", async () => {
    const cliDir = join(tmpDir, "cli-e2e");
    const stateDir = join(cliDir, "state");
    const ghDbPath = join(cliDir, "gh-db.json");
    mkdirSync(cliDir, { recursive: true });
    const fakeGh = createFakeGhScript(cliDir, ghDbPath);

    let builderWaitEnteredResolve!: () => void;
    const builderWaitEntered = new Promise<void>((res) => {
      builderWaitEnteredResolve = res;
    });
    let releaseBuilderWait!: () => void;
    const builderWaitGate = new Promise<void>((res) => {
      releaseBuilderWait = res;
    });

    const fakeT3 = startFullPipelineT3({ unanimousNoContract: true });
    let builderWaitCalls = 0;
    fakeT3.injectFault("t3_thread_wait", {
      kind: "on_call",
      remaining: 10,
      handler: async (args) => {
        const tid = String(args.threadId ?? "");
        const builderThread = fakeT3.launchedThreads.find((t) => t.title.includes("fullsend-build-"));
        if (!builderThread || tid !== builderThread.threadId) return;
        builderWaitCalls += 1;
        if (builderWaitCalls === 1) {
          builderWaitEnteredResolve();
          await builderWaitGate;
          return;
        }
        // On resumed wait, park with stalled_on_approval so CLI exits cleanly (2) on the exact same builder thread.
        fakeT3.setThreadState(builderThread.threadId, { status: "waiting", pendingRequestCount: 1 });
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
      const requestText = "Build crash-safe full pipeline feature";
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
        mode: string;
        requestSha256: string;
      };
      expect(started.detached).toBe(true);
      expect(started.mode).toBe("full");
      expect(started.runId).toMatch(/^fs-\d{8}-\d{6}-[0-9a-f]{8}$/u);
      expect(started.requestSha256).toBe(independentDigest);
      spawnedPid = started.pid;
      runJournalPath = join(stateDir, "runs", started.runId, "journal.jsonl");
      runWorkerMetaPath = join(stateDir, "runs", started.runId, "worker.json");
      const runLockPath = join(stateDir, "runs", started.runId, "run.lock");

      await Promise.race([
        builderWaitEntered,
        Bun.sleep(10_000).then(() => {
          throw new Error("Timed out waiting for detached worker to reach builder t3_thread_wait");
        }),
      ]);

      const journalPath = runJournalPath;
      const workerMetaPath = runWorkerMetaPath;
      const journaledWorkerPid = replayJournal(journalPath).state.workerPid;
      expect(journaledWorkerPid).toBe(spawnedPid);
      expect(readWorkerMeta(workerMetaPath)?.pid).toBe(spawnedPid);
      expect(isRunLockHeld(runLockPath)).toBe(true);
      expect((JSON.parse(readFileSync(runLockPath, "utf8")) as { pid: number }).pid).toBe(spawnedPid);
      const lockInodeBefore = statSync(runLockPath).ino;

      const builderThreadsBefore = fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-"));
      expect(builderThreadsBefore.length).toBe(1);
      const builderThread = builderThreadsBefore[0]!;

      const statusBeforeProc = await runCliAsync(["status", started.runId, "--json"], cliEnv);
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
      expect(statusBefore.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");

      // SIGKILL ONLY that exact verified worker PID and confirm flock release on same lock inode.
      process.kill(journaledWorkerPid!, "SIGKILL");
      releaseBuilderWait();

      const deadDeadline = Date.now() + 5_000;
      while (isPidAlive(journaledWorkerPid!) && Date.now() < deadDeadline) {
        await Bun.sleep(25);
      }
      expect(isPidAlive(journaledWorkerPid!)).toBe(false);
      expect(statSync(runLockPath).ino).toBe(lockInodeBefore);
      expect(isRunLockHeld(runLockPath)).toBe(false);
      spawnedPid = undefined;

      // Capture committed journal bytes before simulating a torn trailing line from SIGKILL.
      const committedPrefixBytes = readFileSync(journalPath);
      appendFileSync(journalPath, '{"seq":99,"type":"transition_comp');

      const statusDeadProc = await runCliAsync(["status", started.runId, "--json"], cliEnv);
      expect(statusDeadProc.exitCode).toBe(0);
      const statusDead = JSON.parse(statusDeadProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusDead.workerAlive).toBe(false);
      expect(statusDead.truncatedTail).toBe(true);

      // Bare resume (without --project-id) recovers torn tail and reattaches to the exact same builder thread.
      const resumeProc = await runCliAsync(["resume", started.runId, "--json"], cliEnv);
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
      expect(statusAfter.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(statusAfter.bunPath).toBe(Bun.which("bun")!);
      expect(statusAfter.workerPid).toBe(resumeProc.pid);
      expect(statusAfter.truncatedTail).toBe(false);

      // Exactly one builder thread launched (both server-side and launch RPC count), and both waits targeted exact (threadId, runId, untilOutput: true).
      const builderThreadsAfter = fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-"));
      expect(builderThreadsAfter.length).toBe(1);
      const builderLaunchRpcs = fakeT3.calls.filter(
        (c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes("fullsend-build-"),
      );
      expect(builderLaunchRpcs.length).toBe(1);
      const builderWaits = fakeT3.calls.filter(
        (c) => c.toolName === "t3_thread_wait" && c.args.threadId === builderThread.threadId,
      );
      expect(builderWaits.map((w) => ({ threadId: w.args.threadId, runId: w.args.runId, untilOutput: w.args.untilOutput }))).toEqual([
        { threadId: builderThread.threadId, runId: builderThread.runId, untilOutput: true },
        { threadId: builderThread.threadId, runId: builderThread.runId, untilOutput: true },
      ]);

      // Check journal integrity: committed prefix preserved, contiguous seq 1..N, exact worker PIDs, and exact ordered resumed event/stage/transitionId sequence.
      const preKillCount = committedPrefixBytes.toString("utf8").trim().split("\n").length;
      const resumedJournalBytes = readFileSync(journalPath);
      expect(resumedJournalBytes.subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);
      const parsedEntries = parseJournalFile(journalPath).entries;
      expect(parsedEntries.map((e) => e.seq)).toEqual(parsedEntries.map((_, i) => i + 1));
      const workerPids = parsedEntries.filter((e) => e.type === "worker_started").map((e) => e.payload.pid);
      expect(workerPids).toEqual([journaledWorkerPid, resumeProc.pid]);
      for (const st of ["intake", "issue", "preflight", "key"] as const) {
        expect(parsedEntries.filter((e) => e.type === "transition_completed" && e.stage === st).length).toBe(1);
      }
      const resumedSuffix = parsedEntries.slice(preKillCount).map((e) => `${e.type}:${e.stage}:${e.transitionId}`);
      expect(resumedSuffix).toEqual([
        `worker_started:build:${started.runId}:worker:${resumeProc.pid}`,
        `transition_started:build:${started.runId}:build:1`,
        `run_stopped:build:${started.runId}:build:stopped:stalled_on_approval`,
        `report_emitted:report:${started.runId}:report:stopped`,
      ]);

      const reportProc = await runCliAsync(["report", started.runId, "--json"], cliEnv);
      expect(reportProc.exitCode).toBe(0);
      const reportJson = JSON.parse(reportProc.stdout) as { runId: string; status: string; pipelineMode: string; currentStage: string };
      expect(reportJson.runId).toBe(started.runId);
      expect(reportJson.pipelineMode).toBe("full");
      expect(reportJson.status).toBe("stopped");
      expect(reportJson.currentStage).toBe("build");

      const ghDb = JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number; issues: unknown[] };
      expect(ghDb.create_calls).toBe(1);
      expect(ghDb.issues.length).toBe(1);
    } finally {
      releaseBuilderWait();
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
    const fakeT3 = startFullPipelineT3();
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

      for (const badId of [".", "..", "../escape", "a/b"]) {
        for (const sub of ["status", "resume", "report"] as const) {
          const proc = await runCliAsync([sub, "--", badId], cliEnv);
          expect(proc.exitCode).toBe(1);
          expect(proc.stderr.trim()).toBe(`fullsend: Invalid run ID '${badId}'.`);
        }
      }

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
            schemaVersion: JOURNAL_SCHEMA_VERSION,
            pipelineMode: "full",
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
        expect(resumeProc.exitCode).toBe(2);
        const resumedJson = JSON.parse(resumeProc.stdout) as ReturnType<typeof getRunStatus>;
        expect(resumedJson.runId).toBe(legacyId);
        expect(resumedJson.pipelineMode).toBe("full");
        expect(resumedJson.status).toBe("stopped");
        expect(resumedJson.completedStages).toEqual(["intake", "issue", "preflight"]);

        const reportProc = await runCliAsync(["report", "--json", ...cliIdArgs], cliEnv);
        expect(reportProc.exitCode).toBe(0);
        const reportJson = JSON.parse(reportProc.stdout) as { runId: string; status: string };
        expect(reportJson.runId).toBe(legacyId);
        expect(reportJson.status).toBe("stopped");
      }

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
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          pipelineMode: "full",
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
        while ((detachedStatus.status !== "stopped" || isPidAlive(detachedStart.pid)) && Date.now() < doneDeadline) {
          await Bun.sleep(25);
          detachedStatus = getRunStatus(detachedDashId, stateDir);
        }
        expect(detachedStatus.runId).toBe(detachedDashId);
        expect(detachedStatus.pipelineMode).toBe("full");
        expect(detachedStatus.status).toBe("stopped");
        expect(detachedStatus.completedStages).toEqual(["intake", "issue", "preflight"]);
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
    const fakeT3 = startFullPipelineT3();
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
      expect(resumeJsonProc.exitCode).toBe(2);
      const resumed = JSON.parse(resumeJsonProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(resumed.runId).toBe("false");
      expect(resumed.pipelineMode).toBe("full");
      expect(resumed.status).toBe("stopped");
      expect(resumed.stage).toBe("key");
      expect(resumed.stopReason).toBe("key_spec_ambiguous");
      expect(resumed.completedStages).toEqual(["intake", "issue", "preflight"]);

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
      expect(startJsonSepFalse.exitCode).toBe(2);
      const startedSepJson = JSON.parse(startJsonSepFalse.stdout) as ReturnType<typeof getRunStatus>;
      expect(startedSepJson.runId).toBe("fs-start-json-sep-false");
      expect(startedSepJson.pipelineMode).toBe("full");
      expect(startedSepJson.status).toBe("stopped");
      expect(startedSepJson.stage).toBe("key");
      expect(startedSepJson.stopReason).toBe("key_spec_ambiguous");
      expect(startedSepJson.completedStages).toEqual(["intake", "issue", "preflight"]);

      const startReqFileBool = await runCliAsync(
        ["start", "--json", "false", "--request-file", reqFilePath, "--repo-root", repoDir],
        cliEnv,
      );
      expect(startReqFileBool.exitCode).toBe(1);
      expect(startReqFileBool.stderr.trim()).toBe(
        "fullsend: Boolean option '--json' does not take a value ('false'); omit the value or use '--no-json'.",
      );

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
