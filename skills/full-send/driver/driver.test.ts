import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getRunStatus, initializeRun } from "./driver.ts";
import { startFakeT3Server } from "./fake_t3.ts";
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

describe("full-send driver, crash recovery, and CLI", () => {
  let tmpDir: string;
  let repoDir: string;
  let baseSha: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-driver-cli-"));
    repoDir = join(tmpDir, "target-repo");
    baseSha = initTempGitRepo(repoDir);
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


  function startFullPipelineT3(opts: { readonly waitDelayMs?: number } = {}) {
    return startFakeT3Server({
      ...(opts.waitDelayMs !== undefined ? { waitDelayMs: opts.waitDelayMs } : {}),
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
        throw new Error(`Unexpected checker launch in CLI test: ${title}`);
      },
    });
  }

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

      const bareResume = await runCliAsync(["resume", init.runId, "--json"], baseEnv);
      expect(bareResume.exitCode).toBe(2);
      const statusAfter = JSON.parse(bareResume.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusAfter.pipelineMode).toBe("full");
      expect(statusAfter.status).toBe("stopped");
      expect(statusAfter.stage).toBe("key");
      expect(statusAfter.mcpUrl).toBe(fakeT3.mcpUrl);
      expect(statusAfter.completedStages).toEqual(["intake", "issue", "preflight"]);
      expect(readGhCreateCalls(ghDbPath)).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("CLI fullsend start with no --mode runs full pipeline (--detach, SIGKILL, torn tail recovery, status, bare resume, and report)", async () => {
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

    const fakeT3 = startFullPipelineT3();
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
      expect(statusBefore.pipelineMode).toBe("full");
      expect(statusBefore.completedStages).toEqual(["intake", "issue", "preflight"]);
      expect(fakeT3.launchedThreads.some((t) => t.title.includes("key_writer_"))).toBe(true);
      expect(statusBefore.projectId).toBe(TEST_PROJECT_ID);
      expect(statusBefore.workerPid).toBe(journaledWorkerPid);
      expect(statusBefore.workerAlive).toBe(true);
      expect(statusBefore.requestSha256).toBe(independentDigest);
      expect(statusBefore.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");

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

      // Bare resume (without --project-id) recovers torn tail and advances the full pipeline cleanly.
      const resumeProc = await runCliAsync(["resume", started.runId, "--json"], cliEnv);
      expect(resumeProc.exitCode).toBe(2);
      const statusAfter = JSON.parse(resumeProc.stdout) as ReturnType<typeof getRunStatus>;
      expect(statusAfter.pipelineMode).toBe("full");
      expect(statusAfter.status).toBe("stopped");
      expect(statusAfter.stage).toBe("key");
      expect(statusAfter.stopReason).toBe("key_spec_ambiguous");
      expect(statusAfter.completedStages).toEqual(["intake", "issue", "preflight"]);
      expect(statusAfter.projectId).toBe(TEST_PROJECT_ID);
      expect(statusAfter.requestSha256).toBe(independentDigest);
      expect(statusAfter.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/41");
      expect(statusAfter.bunPath).toBe(Bun.which("bun")!);
      expect(statusAfter.workerPid).toBe(resumeProc.pid);
      expect(statusAfter.truncatedTail).toBe(false);

      const reportProc = await runCliAsync(["report", started.runId, "--json"], cliEnv);
      expect(reportProc.exitCode).toBe(0);
      const reportJson = JSON.parse(reportProc.stdout) as { runId: string; status: string; pipelineMode: string; currentStage: string };
      expect(reportJson.runId).toBe(started.runId);
      expect(reportJson.pipelineMode).toBe("full");
      expect(reportJson.status).toBe("stopped");
      expect(reportJson.currentStage).toBe("key");

      const ghDb = JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number; issues: unknown[] };
      expect(ghDb.create_calls).toBe(1);
      expect(ghDb.issues.length).toBe(1);
      const resumedJournalBytes = readFileSync(journalPath);
      expect(resumedJournalBytes.subarray(0, committedPrefixBytes.length).equals(committedPrefixBytes)).toBe(true);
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
