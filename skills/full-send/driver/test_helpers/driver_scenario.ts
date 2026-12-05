import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeRun } from "../driver.ts";
import { startFakeT3Server, type FakeT3Server } from "../fake_t3.ts";
import { GhIssueFiler } from "../issue.ts";
import {
  appendJournalEntry,
  captureRequestVerbatim,
  isPidAlive,
  isRunLockHeld,
  JOURNAL_SCHEMA_VERSION,
  parseJournalFile,
  readWorkerMeta,
  replayJournal,
  resolveRunPaths,
} from "../journal.ts";
import { defaultLockPath } from "../lock.ts";
import { runPipeline, type PipelineCheckpoint, type PipelineOptions } from "../pipeline.ts";

const DRIVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const FULLSEND_BIN = join(DRIVER_DIR, "..", "scripts", "fullsend");
const PIPELINE_MODULE = join(DRIVER_DIR, "pipeline.ts");
const T3_MODULE = join(DRIVER_DIR, "t3.ts");
export const TEST_PROJECT_ID = "proj-test-1";
export const TEST_REPO_SLUG = "BrettHamlin/tstack";

export function expectedSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

export function gitRun(cwd: string, args: ReadonlyArray<string>): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

export function initTempGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  gitRun(dir, ["init", "-b", "main"]);
  gitRun(dir, ["config", "user.name", "tstack-test"]);
  gitRun(dir, ["config", "user.email", "test@example.invalid"]);
  gitRun(dir, ["remote", "add", "origin", `https://github.com/${TEST_REPO_SLUG}.git`]);
  writeFileSync(join(dir, "README.md"), "# test repo\n");
  gitRun(dir, ["add", "README.md"]);
  gitRun(dir, ["commit", "-m", "initial"]);
  return gitRun(dir, ["rev-parse", "HEAD"]);
}

export function commitFeatureBranch(repoDir: string, branch: string, readme: string, message: string): string {
  gitRun(repoDir, ["checkout", "-b", branch]);
  writeFileSync(join(repoDir, "README.md"), readme);
  gitRun(repoDir, ["add", "README.md"]);
  gitRun(repoDir, ["commit", "-m", message]);
  return gitRun(repoDir, ["rev-parse", "HEAD"]);
}

export function createFakeGhScript(dir: string, dbPath: string): string {
  const scriptPath = join(dir, "fake-gh");
  const script = `#!/usr/bin/env python3
import json, os, sys
db_path = ${JSON.stringify(dbPath)}
def load_db():
    if os.path.exists(db_path):
        with open(db_path, "r", encoding="utf-8") as f: return json.load(f)
    return {"next_number": 41, "create_calls": 0, "issues": []}
def save_db(db):
    tmp = db_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f: json.dump(db, f)
    os.replace(tmp, db_path)
args = sys.argv[1:]
if len(args) >= 2 and args[:2] == ["issue", "create"]:
    repo = title = ""; body_file = None; i = 2
    while i < len(args):
        if args[i] == "--repo": repo = args[i + 1]; i += 2
        elif args[i] == "--title": title = args[i + 1]; i += 2
        elif args[i] == "--body-file": body_file = args[i + 1]; i += 2
        else: sys.stderr.write(f"unexpected flag in fake-gh issue create: {args[i]}\\n"); sys.exit(2)
    if body_file != "-": sys.stderr.write(f"fake-gh requires --body-file -, got {body_file!r}\\n"); sys.exit(2)
    body = sys.stdin.buffer.read().decode("utf-8")
    db = load_db(); db["create_calls"] += 1; num = db["next_number"]; db["next_number"] += 1
    url = f"https://github.com/{repo}/issues/{num}"
    db["issues"].append({"number": num, "url": url, "title": title, "body": body, "createdAt": "2026-12-03T12:00:00Z", "repo": repo})
    save_db(db); print(url); sys.exit(0)
if len(args) == 7 and args[:2] == ["issue", "view"]:
    if args[3] != "--repo" or args[5] != "--json": sys.stderr.write(f"unexpected issue view args: {args}\\n"); sys.exit(2)
    num, repo, fields = int(args[2]), args[4], [f.strip() for f in args[6].split(",") if f.strip()]
    for item in load_db()["issues"]:
        if item["number"] == num and item["repo"] == repo:
            print(json.dumps({k: item[k] for k in fields if k in item})); sys.exit(0)
    sys.stderr.write(f"issue {num} not found in {repo}\\n"); sys.exit(1)
if len(args) == 10 and args[:2] == ["issue", "list"]:
    if (args[2], args[4], args[5], args[6], args[8], args[9]) != ("--repo", "--state", "all", "--json", "--limit", "100"):
        sys.stderr.write(f"unexpected issue list args: {args}\\n"); sys.exit(2)
    repo, fields = args[3], [f.strip() for f in args[7].split(",") if f.strip()]
    print(json.dumps([{k: it[k] for k in fields if k in it} for it in load_db()["issues"] if it["repo"] == repo])); sys.exit(0)
sys.stderr.write(f"unsupported fake-gh args: {args}\\n"); sys.exit(2)
`;
  writeFileSync(scriptPath, script, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

export function readGhCreateCalls(ghDbPath: string): number {
  return existsSync(ghDbPath) ? (JSON.parse(readFileSync(ghDbPath, "utf8")) as { create_calls: number }).create_calls : 0;
}

export function appendFakeGhIssue(ghDbPath: string, issue: Record<string, unknown>): void {
  const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as { next_number: number; create_calls: number; issues: Array<Record<string, unknown>> };
  db.issues.push(issue);
  writeFileSync(ghDbPath, JSON.stringify(db));
}

export function createPipelineCheckpointWorkerScript(dir: string): string {
  const scriptPath = join(dir, "pipeline-checkpoint-worker.ts");
  const source = `import { runPipeline } from ${JSON.stringify(PIPELINE_MODULE)};
import { McpClient } from ${JSON.stringify(T3_MODULE)};
const [runId, stateDir, mcpUrl, token, stopAt] = process.argv.slice(2);
if (!runId || !stateDir || !mcpUrl || !token || !stopAt) throw new Error("Missing pipeline worker arguments.");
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
    stateDir, mcpUrl, token,
    onCheckpoint: async (point) => {
      if (point === stopAt) { console.log("READY:" + stopAt); await new Promise(() => {}); }
    },
  });
}
`;
  writeFileSync(scriptPath, source, { mode: 0o700 });
  return scriptPath;
}

async function waitForReadyLine(stream: ReadableStream<Uint8Array>, expectedMarker: string, timeoutMs = 10_000): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(Math.max(10, deadline - Date.now())).then(() => ({ timeout: true as const })),
      ]);
      if ("timeout" in next) throw new Error(`Timed out waiting for worker marker ${expectedMarker}. Partial output: ${buf}`);
      if (next.done) throw new Error(`Worker exited before emitting ${expectedMarker}. Output: ${buf}`);
      buf += decoder.decode(next.value, { stream: true });
      if (buf.includes(`${expectedMarker}\n`)) return;
    }
    throw new Error(`Timed out waiting for ${expectedMarker}.`);
  } finally {
    reader.releaseLock();
  }
}

export async function spawnAndSigkillWorker(
  workerScript: string,
  ctx: Pick<DriverCase, "stateDir" | "fakeT3" | "fakeGh">,
  init: ReturnType<typeof initializeRun>,
  stopAt: PipelineCheckpoint | "lost_launch_reply",
  beforeKillAssert?: (workerPid: number) => void,
) {
  const { journalPath, lockPath } = init.runPaths;
  const child = Bun.spawn(
    [Bun.which("bun")!, workerScript, init.runId, ctx.stateDir, ctx.fakeT3.mcpUrl, ctx.fakeT3.token, stopAt],
    { env: { ...process.env, TSTACK_GH: ctx.fakeGh }, stdout: "pipe", stderr: "pipe" },
  );
  const workerPid = child.pid;
  try {
    await waitForReadyLine(child.stdout, `READY:${stopAt}`);
    const journalWorkerPid = replayJournal(journalPath).state.workerPid;
    const lockHeldBefore = isRunLockHeld(lockPath);
    const lockOwnerPid = (JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number }).pid;
    const lockInodeBefore = statSync(lockPath).ino;
    beforeKillAssert?.(workerPid);

    process.kill(workerPid, "SIGKILL");
    await child.exited;
    return {
      workerPid,
      journalWorkerPid,
      lockHeldBefore,
      lockOwnerPid,
      lockInodeBefore,
      signalCode: child.signalCode,
      pidAliveAfter: isPidAlive(workerPid),
      lockExistsAfter: existsSync(lockPath),
      lockInodeAfter: statSync(lockPath).ino,
      lockHeldAfter: isRunLockHeld(lockPath),
    };
  } catch (err) {
    if (isPidAlive(workerPid)) {
      try { process.kill(workerPid, "SIGKILL"); } catch { /* already exited */ }
    }
    throw err;
  }
}

export function killVerifiedWorker(pid: number | undefined, workerMetaPath?: string, journalPath?: string): void {
  if (!pid || !isPidAlive(pid)) return;
  const metaPid = workerMetaPath ? readWorkerMeta(workerMetaPath)?.pid : undefined;
  const journalPid = journalPath && existsSync(journalPath) ? replayJournal(journalPath).state.workerPid : undefined;
  if (pid === metaPid || pid === journalPid) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
  }
}

export async function runCliAsync(args: ReadonlyArray<string>, env: Record<string, string | undefined>) {
  const proc = Bun.spawn([FULLSEND_BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { pid: proc.pid, exitCode, stdout, stderr };
}

export function readJournalTriples(journalPath: string): Array<string> {
  return parseJournalFile(journalPath).entries.map((e) => `${e.type}:${e.stage}:${e.transitionId}`);
}

export function earlyStageTriples(runId: string, pid: number): Array<string> {
  return [
    `run_created:intake:${runId}:init`,
    `worker_started:intake:${runId}:worker:${pid}`,
    `transition_started:intake:${runId}:intake:1`,
    `transition_completed:intake:${runId}:intake:1`,
    `transition_started:issue:${runId}:issue:1`,
    `transition_progress:issue:${runId}:issue:1`,
    `transition_progress:issue:${runId}:issue:1`,
    `transition_completed:issue:${runId}:issue:1`,
    `transition_started:preflight:${runId}:preflight:1`,
  ];
}

export function noContractOutput(reason: string) {
  return { status: "no_contract", grade_mode: null, entry_point: null, oracle_command: null, base_runner: null, rules: [], public_fixtures: [], reason };
}

export type FullPipelineT3Options = {
  readonly waitDelayMs?: number;
  readonly unanimousNoContract?: boolean;
  readonly reviewBaseSha?: string;
  readonly reviewHeadSha?: string;
  readonly projectListPageSize?: number;
};

export function startFullPipelineT3(baseSha: string, opts: FullPipelineT3Options = {}): FakeT3Server {
  return startFakeT3Server({
    ...(opts.waitDelayMs !== undefined ? { waitDelayMs: opts.waitDelayMs } : {}),
    ...(opts.projectListPageSize !== undefined ? { projectListPageSize: opts.projectListPageSize } : {}),
    outputHandler: (args) => {
      const title = String(args.title ?? "");
      if (title.includes("key_writer_a")) return noContractOutput("Writer A sees no contract.");
      if (title.includes("key_writer_b")) {
        if (opts.unanimousNoContract) return noContractOutput("Writer B also sees no contract.");
        return {
          status: "contract",
          grade_mode: "oracle-grade",
          entry_point: { kind: "function", name: "solve", signature: "solve(x: number) -> number", input_schema: "number", output_schema: "number" },
          oracle_command: "python3 oracle.py",
          base_runner: null,
          rules: ["R1"],
          public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"x":1}' }],
          reason: "Writer B sees a contract.",
        };
      }
      if (title.includes("reviewer")) {
        return { verdict: "APPROVE", reviewed_base: opts.reviewBaseSha ?? baseSha, reviewed_head: opts.reviewHeadSha ?? baseSha, findings: [] };
      }
      if (title.includes("arbiter")) {
        return { ruling: "ambiguous", grade_mode: null, entry_point: null, rules: [], public_fixtures: [], base_runner: null, reason: "Spec does not settle whether a contract applies." };
      }
      if (title.includes("fullsend-build-")) {
        return { head_sha: opts.reviewHeadSha ?? baseSha, branch: "feat/cli-build", base_branch: "main", claims: [] };
      }
      throw new Error(`Unexpected checker launch in CLI test: ${title}`);
    },
  });
}

export function injectBuilderWaitingFault(fakeT3: FakeT3Server): void {
  fakeT3.injectFault("t3_thread_wait", {
    kind: "on_call",
    remaining: 10,
    handler: async (args) => {
      const bt = fakeT3.launchedThreads.find((t) => t.title.includes("fullsend-build-"));
      if (bt && args.threadId === bt.threadId) fakeT3.setThreadState(bt.threadId, { status: "waiting", pendingRequestCount: 1 });
    },
  });
}

export function makeCompletePipelineStubOpts(
  headSha: string,
  fakeGh: string,
  opts: { branch?: string; prNumber?: number; mergeCommitSha?: string; includeBuildRunner?: boolean; onMerge?: () => void } = {},
) {
  const branch = opts.branch ?? "feat/dl1-recovery";
  const prNumber = opts.prNumber ?? 77;
  const mergeSha = opts.mergeCommitSha ?? "a".repeat(40);
  let prCreated = 0;
  const pr = {
    number: prNumber, url: `https://github.com/${TEST_REPO_SLUG}/pull/${prNumber}`,
    state: "OPEN" as "OPEN" | "MERGED", headSha, headRefName: branch, baseRefName: "main",
    headRepoOwner: "BrettHamlin", headRepoName: "tstack", body: "", mergeCommitSha: undefined as string | undefined,
  };
  return {
    issueFiler: new GhIssueFiler({ ghBin: fakeGh }),
    prClient: {
      findExistingPr: async () => (prCreated > 0 ? { ...pr } : null),
      createPr: async (input: { body: string }) => { prCreated += 1; pr.body = input.body; return { ...pr }; },
      updatePr: async (input: { body: string }) => { pr.body = input.body; return { ...pr }; },
      getPr: async () => ({ ...pr }),
      getCheckRuns: async () => ({
        headSha, state: "green" as const,
        checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
        failingChecks: [], summary: "All 1 check(s) green.",
      }),
    },
    mergeRunner: {
      mergePr: async () => {
        opts.onMerge?.();
        pr.state = "MERGED";
        pr.mergeCommitSha = mergeSha;
        return { merged: true, mergeCommitSha: mergeSha, method: "merge" as const, alreadyMerged: false };
      },
    },
    fetchBase: () => ({ attempted: false, ok: true, detail: "stub" }),
    gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
    pushBranch: () => undefined,
    ...(opts.includeBuildRunner !== false ? { buildRunner: () => ({ headSha, branch, baseBranch: "main" }) } : {}),
    proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
    integrityScanner: () => ({ flags: [] }),
    ciPollIntervalMs: 0,
  };
}

export function seedRawRunJournal(opts: {
  stateDir: string; runId: string; requestText: string; repoDir: string; baseSha: string;
  mcpUrl?: string; schemaVersion?: number | "current" | "omit"; pipelineMode?: "full" | "omit";
  extraEntry?: Record<string, unknown>; tornTail?: string; ts?: string;
}) {
  const runPaths = resolveRunPaths(opts.stateDir, opts.runId);
  mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
  const req = captureRequestVerbatim(runPaths, Buffer.from(opts.requestText, "utf8"));
  const basePayload = {
    repoRoot: opts.repoDir, repoSlug: TEST_REPO_SLUG, baseSha: opts.baseSha, projectId: TEST_PROJECT_ID,
    lockPath: defaultLockPath(), ...(opts.mcpUrl ? { mcpUrl: opts.mcpUrl } : {}),
    requestPath: req.requestPath, requestSha256: req.requestSha256, requestBytesLength: req.bytesLength,
  };
  const header = { seq: 1, runId: opts.runId, type: "run_created" as const, stage: "intake" as const, transitionId: `${opts.runId}:init` };
  if (!opts.extraEntry && !opts.tornTail && opts.schemaVersion === "current") {
    appendJournalEntry(runPaths.journalPath, {
      ...header, ts: opts.ts ?? new Date().toISOString(),
      payload: { schemaVersion: JOURNAL_SCHEMA_VERSION, pipelineMode: "full", ...basePayload },
    });
  } else {
    const schemaVersion = opts.schemaVersion === "current" ? JOURNAL_SCHEMA_VERSION : opts.schemaVersion;
    const rawPayload = {
      ...(schemaVersion !== undefined && schemaVersion !== "omit" ? { schemaVersion } : {}),
      ...(opts.pipelineMode !== "omit" ? { pipelineMode: opts.pipelineMode ?? "full" } : {}),
      ...basePayload,
    };
    const lines = [
      JSON.stringify({ ...header, ts: opts.ts ?? "2026-12-03T12:00:00.000Z", payload: rawPayload }),
      ...(opts.extraEntry ? [JSON.stringify(opts.extraEntry)] : []),
    ];
    writeFileSync(runPaths.journalPath, `${lines.join("\n")}\n${opts.tornTail ?? ""}`, { mode: 0o600 });
  }
  return { runPaths, requestSha256: req.requestSha256, beforeBytes: readFileSync(runPaths.journalPath) };
}

export function createDriverCase(opts: {
  tmpDir: string; name: string; defaultRepoDir: string; defaultBaseSha: string;
  freshRepo?: { branch?: string; readme?: string; commitMsg?: string };
  t3?: FullPipelineT3Options; includeLockPathEnv?: boolean;
}) {
  const caseDir = join(opts.tmpDir, opts.name);
  const stateDir = join(caseDir, "state");
  const ghDbPath = join(caseDir, "gh-db.json");
  mkdirSync(caseDir, { recursive: true });
  const repoDir = opts.freshRepo ? join(caseDir, "repo") : opts.defaultRepoDir;
  const baseSha = opts.freshRepo ? initTempGitRepo(repoDir) : opts.defaultBaseSha;
  const headSha = opts.freshRepo?.branch
    ? commitFeatureBranch(repoDir, opts.freshRepo.branch, opts.freshRepo.readme ?? `# ${opts.name}\n`, opts.freshRepo.commitMsg ?? "feature commit")
    : baseSha;
  const fakeGh = createFakeGhScript(caseDir, ghDbPath);
  const fakeT3 = startFullPipelineT3(baseSha, {
    ...opts.t3,
    ...(opts.freshRepo?.branch ? { reviewBaseSha: baseSha, reviewHeadSha: headSha } : {}),
  });
  const cliEnv: Record<string, string | undefined> = {
    ...process.env, TSTACK_GH: fakeGh, FULLSEND_STATE_DIR: stateDir,
    FULLSEND_MCP_URL: fakeT3.mcpUrl, FULLSEND_MCP_TOKEN: fakeT3.token,
    ...(opts.includeLockPathEnv ? { FULLSEND_LOCK_PATH: defaultLockPath() } : {}),
  };
  return {
    caseDir, repoDir, baseSha, headSha, stateDir, ghDbPath, fakeGh, fakeT3, cliEnv,
    initRun(
      requestText: string,
      overrides: Partial<Parameters<typeof initializeRun>[0]> & { omitProjectId?: boolean; omitMcpUrl?: boolean } = {},
    ) {
      const { omitProjectId, omitMcpUrl, ...rest } = overrides;
      return initializeRun({
        requestBytes: Buffer.from(requestText, "utf8"),
        repoRoot: repoDir,
        baseSha,
        ...(omitProjectId ? {} : { projectId: TEST_PROJECT_ID }),
        stateDir,
        ...(omitMcpUrl ? {} : { mcpUrl: fakeT3.mcpUrl }),
        ...rest,
      });
    },
    runPipe: (runId: string, overrides: Partial<PipelineOptions> = {}) =>
      runPipeline(runId, { stateDir, mcpUrl: fakeT3.mcpUrl, token: fakeT3.token, issueFiler: new GhIssueFiler({ ghBin: fakeGh }), ...overrides }),
    cli: (args: ReadonlyArray<string>, envOverrides?: Record<string, string | undefined>) => runCliAsync(args, envOverrides ?? cliEnv),
    ghCreateCalls: () => readGhCreateCalls(ghDbPath),
    threadsMatching: (substr: string) => fakeT3.launchedThreads.filter((t) => t.title.includes(substr)),
    launchRpcs: (substr: string) => fakeT3.calls.filter((c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes(substr)),
    waitsFor: (threadId: string) => fakeT3.calls.filter((c) => c.toolName === "t3_thread_wait" && c.args.threadId === threadId),
    stop: () => fakeT3.stop(),
  };
}

export type DriverCase = ReturnType<typeof createDriverCase>;
