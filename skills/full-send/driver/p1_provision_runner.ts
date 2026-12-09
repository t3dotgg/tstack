import { spawn as spawnNodeChild } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { createIsolatedCheckoutAtPathAsync } from "./checker.ts";
import {
  buildEffectiveRunnerExecArgv,
  describePublicFixtureMismatches,
  ensureProvisionedBaseCheckout,
  ensureTypeScriptRunnerWrapper,
  type FixtureFeedbackSettlement,
  KeytoolGrader,
  PROVISION_TIMEOUT_MS,
  provisionTypeScriptStarter,
  removeProvisionedBaseCheckout,
  validateRunnerShimStatic,
  verifyRunnerShimOnCommit,
} from "./grader.ts";
import { type RunnerDescriptor, runnerDescriptorToExecArgv } from "./schemas.ts";
import {
  getStopPolicy,
  isTransientStopReason,
  ProvisionFailedError,
  TO_STOP_OUTCOME,
} from "./stop.ts";

const REAL_NODE = (() => {
  const proc = Bun.spawnSync(["which", "node"], { stdout: "pipe", stderr: "pipe" });
  const p = proc.stdout.toString("utf8").trim();
  return p || "node";
})();

type Op =
  | "constants"
  | "provision"
  | "static"
  | "shim"
  | "prepared"
  | "feedback"
  | "base"
  | "keytool"
  | "stop"
  | "wrapper"
  | "effective-command";

interface ProvisioningCase {
  readonly op: Op;
  readonly runtime?: "bun" | "node" | "python3" | "cargo" | "swift";
  readonly layout?: "full" | "tools-only" | "lock-only" | "none";
  readonly installMode?: "ok" | "slow" | "fail" | "hang" | "dirty";
  readonly nodeMode?: "ok" | "nonzero" | "empty" | "hang";
  readonly kept?: boolean;
  readonly toolsDir?: "unset" | "empty" | "custom";
  readonly cacheDir?: "unset" | "custom";
  readonly staticFault?:
    | "none"
    | "bad-sha"
    | "bad-descriptor"
    | "missing"
    | "tree"
    | "symlink"
    | "forbidden-extension"
    | "forbidden-runtime";
  readonly shimMode?: "echo" | "hang" | "malformed";
  readonly fixtureInputs?: ReadonlyArray<Record<string, unknown>>;
  readonly feedbackMode?: "complete" | "deadline";
  readonly steps?: ReadonlyArray<
    | "ensure"
    | "ensure-install-fail"
    | "ensure-install-dirty"
    | "delete-marker"
    | "stale-marker"
    | "move-head"
    | "dirty-tree"
    | "remove"
  >;
  readonly gradeMode?: "old-code-grade" | "oracle-grade";
  readonly baseCwd?: string | null;
  readonly side?: "candidate" | "base";
  readonly reason?: string;
  readonly runId?: string;
  readonly descendantIgnoresTerm?: boolean;
}

interface ToolsLogEntry {
  readonly subcommand: string;
  readonly cwd: string;
  readonly ci: string | null;
  readonly toolsDir: string | null;
  readonly cacheDir: string | null;
  readonly sentinel: string | null;
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    if (parent !== p && existsSync(parent)) {
      try {
        return join(realpathSync(parent), p.slice(parent.length + 1));
      } catch {
        return resolve(p);
      }
    }
    return resolve(p);
  }
}

function normPath(p: string | null | undefined, runDirReal: string): string | null {
  if (!p) return null;
  const r = realOrResolved(p);
  if (r === runDirReal) return "$RUN";
  if (r.startsWith(`${runDirReal}/`)) return `$RUN${r.slice(runDirReal.length)}`;
  return r;
}

function readToolsLog(logPath: string): ToolsLogEntry[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ToolsLogEntry);
}

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function writeExecutable(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { encoding: "utf8", mode: 0o755 });
  chmodSync(path, 0o755);
}

interface FixtureWorkspace {
  readonly tmpRoot: string;
  readonly repoDir: string;
  readonly runDir: string;
  readonly outsideDir: string;
  readonly commitSha: string;
  readonly toolsLogPath: string;
  readonly toolsModePath: string;
  readonly shimModePath: string;
  readonly pinnedNodePath: string;
  readonly pinnedNodeLogPath: string;
  readonly decoyNodeDir: string;
  readonly decoyNodeLogPath: string;
  readonly shimEnvLogPath: string;
  readonly probePidsLogPath: string;
  readonly setToolsMode: (installMode: string, nodeMode: string, slowSeconds?: number) => void;
  readonly cleanup: () => void;
}

function buildFixture(opts: {
  readonly layout: "full" | "tools-only" | "lock-only" | "none";
  readonly installMode?: string;
  readonly nodeMode?: string;
  readonly slowSeconds?: number;
  readonly shimMode?: string;
  readonly feedbackMode?: "complete" | "deadline";
}): FixtureWorkspace {
  const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "p1-case-")));
  const repoDir = join(tmpRoot, "repo");
  const runDir = join(tmpRoot, "run");
  const outsideDir = join(tmpRoot, "outside");
  mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

  const toolsLogPath = join(outsideDir, "tools.log");
  const toolsModePath = join(outsideDir, "tools-mode.json");
  const shimModePath = join(outsideDir, "shim-mode.json");
  const pinnedNodeDir = join(outsideDir, "pinned-bin");
  const pinnedNodePath = join(pinnedNodeDir, "node");
  const pinnedNodeLogPath = join(outsideDir, "pinned-node.log");
  const decoyNodeDir = join(outsideDir, "decoy-bin");
  const decoyNodePath = join(decoyNodeDir, "node");
  const decoyNodeLogPath = join(outsideDir, "decoy-node.log");
  const shimEnvLogPath = join(outsideDir, "shim-env.log");
  const probePidsLogPath = join(outsideDir, "probe-pids.log");

  const setToolsMode = (installMode: string, nodeMode: string, slowSeconds = 0.6): void => {
    writeFileSync(
      toolsModePath,
      JSON.stringify({ installMode, nodeMode, slowSeconds, pinnedNodePath }),
      "utf8",
    );
  };
  setToolsMode(opts.installMode ?? "ok", opts.nodeMode ?? "ok", opts.slowSeconds ?? 0.6);
  writeFileSync(
    shimModePath,
    JSON.stringify({
      shimMode: opts.shimMode ?? "echo",
      feedbackMode: opts.feedbackMode ?? null,
    }),
    "utf8",
  );

  writeExecutable(
    pinnedNodePath,
    `#!/bin/sh\necho ran >> ${JSON.stringify(pinnedNodeLogPath)}\nexec ${JSON.stringify(REAL_NODE)} "$@"\n`,
  );
  writeExecutable(
    decoyNodePath,
    `#!/bin/sh\necho ran >> ${JSON.stringify(decoyNodeLogPath)}\nexec ${JSON.stringify(REAL_NODE)} "$@"\n`,
  );

  runGit(repoDir, ["init", "--quiet"]);
  writeFileSync(join(repoDir, ".gitignore"), "node_modules/\n.p1-reuse-marker\n", "utf8");
  writeFileSync(join(repoDir, "README.md"), "fixture\n", "utf8");

  if (opts.layout === "full" || opts.layout === "tools-only") {
    mkdirSync(join(repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(repoDir, "scripts", "tools.py"),
      [
        "import json, os, signal, sys, time",
        `LOG_PATH = ${JSON.stringify(toolsLogPath)}`,
        `MODE_PATH = ${JSON.stringify(toolsModePath)}`,
        "sub = sys.argv[1] if len(sys.argv) > 1 else ''",
        "entry = {",
        "    'subcommand': sub,",
        "    'cwd': os.path.realpath(os.getcwd()),",
        "    'ci': os.environ.get('CI'),",
        "    'toolsDir': os.environ.get('BSTACK_TOOLS_DIR'),",
        "    'cacheDir': os.environ.get('BSTACK_CACHE_DIR'),",
        "    'sentinel': os.environ.get('P1_SENTINEL'),",
        "}",
        "with open(LOG_PATH, 'a', encoding='utf-8') as f:",
        "    f.write(json.dumps(entry) + '\\n')",
        "with open(MODE_PATH, 'r', encoding='utf-8') as f:",
        "    cfg = json.load(f)",
        "def _term(_s, _f):",
        "    sys.exit(143)",
        "signal.signal(signal.SIGTERM, _term)",
        "if sub == 'install':",
        "    os.makedirs('node_modules', exist_ok=True)",
        "    mode = cfg.get('installMode', 'ok')",
        "    if mode == 'ok':",
        "        sys.exit(0)",
        "    elif mode == 'slow':",
        "        time.sleep(float(cfg.get('slowSeconds', 0.6)))",
        "        sys.exit(0)",
        "    elif mode == 'fail':",
        "        sys.stderr.write('STDERR_HEAD_SENTINEL\\n')",
        "        sys.stderr.write(('x' * 262144) + '\\n')",
        "        sys.stderr.write('STDERR_TAIL_SENTINEL\\n')",
        "        sys.stderr.flush()",
        "        sys.exit(3)",
        "    elif mode == 'hang':",
        "        time.sleep(60)",
        "        sys.exit(0)",
        "    elif mode == 'dirty':",
        "        with open('provision-dirty.txt', 'w', encoding='utf-8') as df:",
        "            df.write('dirty\\n')",
        "        sys.exit(0)",
        "elif sub == 'node':",
        "    nmode = cfg.get('nodeMode', 'ok')",
        "    if nmode == 'ok':",
        "        sys.stdout.write(cfg['pinnedNodePath'] + '\\n')",
        "        sys.exit(0)",
        "    elif nmode == 'nonzero':",
        "        sys.stderr.write('node lookup failed\\n')",
        "        sys.exit(2)",
        "    elif nmode == 'empty':",
        "        sys.exit(0)",
        "    elif nmode == 'hang':",
        "        time.sleep(60)",
        "        sys.exit(0)",
        "sys.exit(1)",
        "",
      ].join("\n"),
      "utf8",
    );
  }

  if (opts.layout === "full" || opts.layout === "lock-only") {
    writeFileSync(join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
  }

  // Shims for bun, node, python3, plus extensionless shims, tree, and symlink for static checks.
  const jsShimBody = [
    'import { appendFileSync, readFileSync } from "node:fs";',
    `const ENV_LOG = ${JSON.stringify(shimEnvLogPath)};`,
    `const MODE_PATH = ${JSON.stringify(shimModePath)};`,
    `const PIDS_LOG = ${JSON.stringify(probePidsLogPath)};`,
    'appendFileSync(ENV_LOG, JSON.stringify({ sentinel: process.env.P1_SENTINEL ?? null }) + "\\n");',
    'const cfg = JSON.parse(readFileSync(MODE_PATH, "utf8"));',
    'if (cfg.feedbackMode) {',
    '  appendFileSync(PIDS_LOG, String(process.pid) + "\\n");',
    '  const { spawn } = await import("node:child_process");',
    '  const worker = spawn("python3", ["-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)"], { stdio: "ignore" });',
    '  appendFileSync(PIDS_LOG, String(worker.pid) + "\\n");',
    '  worker.unref();',
    '  if (cfg.feedbackMode === "deadline") {',
    '    process.on("SIGTERM", () => process.exit(143));',
    '    await new Promise((r) => setTimeout(r, 3000));',
    '    process.exit(0);',
    '  }',
    '  const payload = JSON.parse(readFileSync(0, "utf8"));',
    '  console.log(JSON.stringify({ status: "ok", results: payload.cases.map(() => ({ ok: true, value: { expected: 2 } })) }));',
    '  process.exit(0);',
    '}',
    'if (cfg.shimMode === "hang") {',
    '  process.on("SIGTERM", () => process.exit(143));',
    '  await new Promise((r) => setTimeout(r, 60000));',
    '  process.exit(0);',
    '}',
    'if (cfg.shimMode === "malformed") {',
    '  console.log("not-json-at-all");',
    '  process.exit(0);',
    '}',
    'const payload = JSON.parse(readFileSync(0, "utf8"));',
    'console.log(JSON.stringify({ status: "ok", results: payload.cases.map((c) => ({ ok: true, value: c.input })) }));',
    "",
  ].join("\n");

  const pyShimBody = [
    "import json, os, signal, sys, time",
    `ENV_LOG = ${JSON.stringify(shimEnvLogPath)}`,
    `MODE_PATH = ${JSON.stringify(shimModePath)}`,
    `PIDS_LOG = ${JSON.stringify(probePidsLogPath)}`,
    "with open(ENV_LOG, 'a', encoding='utf-8') as f:",
    "    f.write(json.dumps({'sentinel': os.environ.get('P1_SENTINEL')}) + '\\n')",
    "with open(MODE_PATH, 'r', encoding='utf-8') as f:",
    "    cfg = json.load(f)",
    "def _term(_s, _f):",
    "    sys.exit(143)",
    "signal.signal(signal.SIGTERM, _term)",
    "if cfg.get('feedbackMode'):",
    "    import subprocess",
    "    worker = subprocess.Popen(['python3', '-c', 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
    "    with open(PIDS_LOG, 'a', encoding='utf-8') as pf:",
    "        pf.write(str(os.getpid()) + '\\n')",
    "        pf.write(str(worker.pid) + '\\n')",
    "    if cfg['feedbackMode'] == 'deadline':",
    "        time.sleep(3.0)",
    "        sys.exit(0)",
    "    payload = json.load(sys.stdin)",
    "    print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': {'expected': 2}} for _ in payload['cases']]}))",
    "    sys.exit(0)",
    "if cfg.get('shimMode') == 'hang':",
    "    time.sleep(60)",
    "    sys.exit(0)",
    "if cfg.get('shimMode') == 'malformed':",
    "    print('not-json-at-all')",
    "    sys.exit(0)",
    "payload = json.load(sys.stdin)",
    "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']} for c in payload['cases']]}))",
    "",
  ].join("\n");

  writeFileSync(join(repoDir, "shim.ts"), jsShimBody, "utf8");
  writeFileSync(join(repoDir, "shim.mjs"), jsShimBody, "utf8");
  writeFileSync(join(repoDir, "shim.py"), pyShimBody, "utf8");
  writeFileSync(join(repoDir, "shim_noext"), pyShimBody, "utf8");
  mkdirSync(join(repoDir, "subdir"), { recursive: true });
  writeFileSync(join(repoDir, "subdir", "keep.txt"), "x\n", "utf8");
  symlinkSync("shim.mjs", join(repoDir, "link_shim"));

  runGit(repoDir, ["add", "-A"]);
  runGit(repoDir, ["commit", "--quiet", "-m", "initial fixture"]);
  const commitSha = runGit(repoDir, ["rev-parse", "HEAD"]);

  return {
    tmpRoot,
    repoDir,
    runDir,
    outsideDir,
    commitSha,
    toolsLogPath,
    toolsModePath,
    shimModePath,
    pinnedNodePath,
    pinnedNodeLogPath,
    decoyNodeDir,
    decoyNodeLogPath,
    shimEnvLogPath,
    probePidsLogPath,
    setToolsMode,
    cleanup: () => rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

function runnerForRuntime(runtime: "bun" | "node" | "python3"): RunnerDescriptor {
  if (runtime === "bun") return { runtime: "bun", entry: "shim.ts", argv: [] };
  if (runtime === "node") return { runtime: "node", entry: "shim.mjs", argv: [] };
  return { runtime: "python3", entry: "shim.py", argv: [] };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function runFeedbackScenario(opts: {
  readonly runtime?: "bun" | "node" | "python3";
  readonly layout?: "full" | "tools-only" | "lock-only" | "none";
  readonly feedbackMode?: "complete" | "deadline";
}): Promise<{
  readonly feedback: string | undefined;
  readonly installCalls: number;
  readonly directoryExists: boolean;
  readonly probeProcessesAliveAfterSettlement: number;
}> {
  const rt = opts.runtime ?? "node";
  const layout = opts.layout ?? "full";
  const feedbackMode = opts.feedbackMode ?? "complete";
  const fx = buildFixture({ layout, feedbackMode });
  try {
    const preparedDir = join(fx.outsideDir, "prepared-fb");
    await createIsolatedCheckoutAtPathAsync(fx.repoDir, fx.commitSha, preparedDir);

    const oracleScript = join(fx.outsideDir, "oracle.py");
    writeFileSync(
      oracleScript,
      [
        "import json, os, signal, subprocess, sys, time",
        `PIDS_LOG = ${JSON.stringify(fx.probePidsLogPath)}`,
        `MODE = ${JSON.stringify(feedbackMode)}`,
        "worker = subprocess.Popen(['python3', '-c', 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
        "with open(PIDS_LOG, 'a', encoding='utf-8') as f: f.write(str(os.getpid()) + '\\n' + str(worker.pid) + '\\n')",
        "signal.signal(signal.SIGTERM, lambda _s, _f: sys.exit(143))",
        "if MODE == 'deadline':",
        "    time.sleep(3.0)",
        "    sys.exit(0)",
        "payload = json.load(sys.stdin)",
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': {'expected': 1}} for _ in payload['cases']]}))",
        "",
      ].join("\n"),
      "utf8",
    );

    let settlement: FixtureFeedbackSettlement | undefined;
    const feedback = await describePublicFixtureMismatches({
      repoRoot: fx.repoDir,
      commitSha: fx.commitSha,
      workRoot: join(fx.runDir, "work"),
      runDir: fx.runDir,
      runner: runnerForRuntime(rt),
      oracles: [
        { runnerCommand: ["python3", oracleScript] },
        { runnerCommand: ["python3", oracleScript] },
      ],
      fixtures: [{ layer: "unit", rule: "R1", input: { n: 1 } }],
      failedRuleIds: ["R1"],
      preparedCheckout: {
        dir: preparedDir,
        env: { PATH: `${fx.decoyNodeDir}${delimiter}${process.env.PATH ?? ""}` },
      },
      deadlineMs: feedbackMode === "deadline" ? 250 : 15_000,
      timeoutMs: 10_000,
      onSettlement: (h) => {
        settlement = h;
      },
    });

    if (!settlement) {
      throw new Error("Expected describePublicFixtureMismatches to supply onSettlement handle.");
    }
    await settlement.settled;

    const pids = existsSync(fx.probePidsLogPath)
      ? readFileSync(fx.probePidsLogPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((s) => Number.parseInt(s, 10))
          .filter((n) => Number.isFinite(n) && n > 0)
      : [];
    const aliveCount = pids.filter((pid) => isPidAlive(pid)).length;
    const installs = readToolsLog(fx.toolsLogPath).filter((l) => l.subcommand === "install");

    return {
      feedback,
      installCalls: installs.length,
      directoryExists: existsSync(preparedDir),
      probeProcessesAliveAfterSettlement: aliveCount,
    };
  } finally {
    fx.cleanup();
  }
}

export async function evaluate_case(_layer: string, input: ProvisioningCase): Promise<Record<string, unknown>> {
  const op = input.op;

  if (op === "constants") {
    return { provisionTimeoutMs: PROVISION_TIMEOUT_MS };
  }

  if (op === "keytool") {
    const gradeMode = input.gradeMode ?? "old-code-grade";
    const baseCwd = input.baseCwd === undefined ? "/run/base-checkout" : input.baseCwd;
    const sha = "a".repeat(40);
    let capturedCmd: ReadonlyArray<string> = [];
    let invocations = 0;
    const grader = new KeytoolGrader({
      mode: gradeMode,
      runnerCommand: "node shim.mjs",
      baseRunnerCommand: "node shim.mjs",
      inputsPath: "/tmp/inputs.json",
      ...(baseCwd !== null ? { baseCwd } : {}),
      runCommand: (cmd) => {
        invocations += 1;
        capturedCmd = cmd;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            accepted: true,
            commit_sha: sha,
            inputs_sha256: "c".repeat(64),
          }),
          stderr: "",
        };
      },
    });
    await grader.grade({
      runId: "fs-keytool-test",
      repoRoot: "/tmp/repo",
      baseCommitSha: sha,
      headCommitSha: sha,
      requestSha256: "b".repeat(64),
      oracles:
        gradeMode === "oracle-grade"
          ? [
              { id: "a", family: "famA", provider: "p1", model: "m1", oracleSha256: "0".repeat(64), runnerCommand: ["python3", "a.py"] },
              { id: "b", family: "famB", provider: "p2", model: "m2", oracleSha256: "1".repeat(64), runnerCommand: ["python3", "b.py"] },
            ]
          : [],
      trackedFiles: [],
      attempt: 1,
    });
    if (invocations !== 1) {
      throw new Error(`Expected KeytoolGrader runCommand to be invoked exactly once, got ${invocations}.`);
    }
    let occurrences = 0;
    let forwardedBaseCwd: string | null = null;
    for (let i = 0; i < capturedCmd.length; i += 1) {
      if (capturedCmd[i] === "--base-cwd") {
        occurrences += 1;
        forwardedBaseCwd = capturedCmd[i + 1] ?? null;
      }
    }
    return { forwardedBaseCwd, baseCwdOccurrences: occurrences };
  }

  if (op === "stop") {
    const side = input.side ?? "candidate";
    const reason = input.reason ?? "install exited 3";
    const runId = input.runId ?? "fs-provision-test";
    const err = new ProvisionFailedError(side, reason);
    const outcome = err[TO_STOP_OUTCOME]("grade", runId);
    const policy = getStopPolicy(outcome.stopReason);
    return {
      stopReason: outcome.stopReason,
      transient: isTransientStopReason(outcome.stopReason),
      resume: policy.resume,
      stageKept: outcome.stage === "grade",
      questionHasReason: outcome.question.includes(reason),
      questionHasResumeCommand: outcome.question.includes(`fullsend resume ${runId}`),
      extraHasReason: JSON.stringify(outcome.extra ?? {}).includes(reason),
    };
  }

  if (op === "wrapper") {
    const descendantIgnoresTerm = input.descendantIgnoresTerm ?? false;
    const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "p1-wrap-")));
    try {
      const workDir = join(tmpRoot, "work");
      const runDir = join(tmpRoot, "run");
      const outsideDir = join(tmpRoot, "outside");
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

      const readyFile = join(outsideDir, "ready");
      const pgidFile = join(outsideDir, "pgid");
      const termFile = join(outsideDir, "term");
      const startedFile = join(outsideDir, "started");

      mkdirSync(join(workDir, "scripts"), { recursive: true });
      writeFileSync(join(workDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
      const childScript = join(outsideDir, "descendant.py");
      writeFileSync(
        childScript,
        [
          "import os, signal, sys, time",
          `READY = ${JSON.stringify(readyFile)}`,
          `TERM = ${JSON.stringify(termFile)}`,
          `IGNORE = ${descendantIgnoresTerm ? "True" : "False"}`,
          "def on_term(_s, _f):",
          "    with open(TERM, 'w', encoding='utf-8') as f: f.write('1')",
          "    if not IGNORE:",
          "        sys.exit(0)",
          "signal.signal(signal.SIGTERM, on_term)",
          "with open(READY, 'w', encoding='utf-8') as f: f.write(str(os.getpid()))",
          "while True:",
          "    time.sleep(0.1)",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(workDir, "scripts", "tools.py"),
        [
          "import os, subprocess, sys, time",
          `STARTED = ${JSON.stringify(startedFile)}`,
          `PGID = ${JSON.stringify(pgidFile)}`,
          `CHILD = ${JSON.stringify(childScript)}`,
          "with open(STARTED, 'w', encoding='utf-8') as f: f.write('1')",
          "with open(PGID, 'w', encoding='utf-8') as f: f.write(str(os.getpgrp()))",
          "p = subprocess.Popen([sys.executable, CHILD])",
          "p.wait()",
          "",
        ].join("\n"),
        "utf8",
      );

      const wrapperPath = ensureTypeScriptRunnerWrapper(runDir);
      const child = spawnNodeChild("python3", [wrapperPath, "node", "-e", "console.log(1)"], {
        cwd: workDir,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const exitPromise = new Promise<boolean>((resolveExit) => {
        child.once("close", () => resolveExit(true));
        child.once("error", () => resolveExit(true));
      });

      // Wait until descendant is ready.
      const waitDeadline = Date.now() + 5_000;
      while (!existsSync(readyFile) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }

      child.kill("SIGTERM");

      const wrapperExited = await Promise.race([
        exitPromise,
        new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
      ]);

      const pgid = existsSync(pgidFile) ? Number.parseInt(readFileSync(pgidFile, "utf8").trim(), 10) : NaN;
      let groupGoneAfterExit = false;
      if (Number.isFinite(pgid) && pgid > 0) {
        const gDeadline = Date.now() + 5_000;
        while (Date.now() < gDeadline) {
          try {
            process.kill(-pgid, 0);
            await new Promise((r) => setTimeout(r, 25));
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
              groupGoneAfterExit = true;
              break;
            }
            break;
          }
        }
        if (!groupGoneAfterExit) {
          try {
            process.kill(-pgid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }

      return {
        installStarted: existsSync(startedFile),
        descendantSawTerm: existsSync(termFile),
        groupGoneAfterExit,
        wrapperExited,
      };
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  const layout = input.layout ?? "full";
  const runtime = input.runtime ?? "node";
  const installMode = input.installMode ?? "ok";
  const nodeMode = input.nodeMode ?? "ok";
  const shimMode = input.shimMode ?? "echo";

  const fx = buildFixture({
    layout,
    installMode,
    nodeMode,
    slowSeconds: 0.6,
    shimMode,
    feedbackMode: op === "feedback" ? (input.feedbackMode ?? "complete") : undefined,
  });

  try {
    if (op === "provision") {
      const kept = input.kept ?? false;
      const toolsDirOpt = input.toolsDir ?? "unset";
      const cacheDirOpt = input.cacheDir ?? "unset";
      const checkoutDir = join(fx.outsideDir, "checkout");
      await createIsolatedCheckoutAtPathAsync(fx.repoDir, fx.commitSha, checkoutDir);

      const callerEnv: Record<string, string | undefined> = { P1_SENTINEL: "caller-sentinel" };
      if (toolsDirOpt === "empty") callerEnv.BSTACK_TOOLS_DIR = "";
      else if (toolsDirOpt === "custom") callerEnv.BSTACK_TOOLS_DIR = join(fx.runDir, "custom-tools");
      if (cacheDirOpt === "custom") callerEnv.BSTACK_CACHE_DIR = join(fx.runDir, "custom-cache");

      const timeoutMs = installMode === "hang" || nodeMode === "hang" ? 300 : 10_000;
      const res = await provisionTypeScriptStarter({
        repoRoot: fx.repoDir,
        commitSha: fx.commitSha,
        dir: checkoutDir,
        runtime,
        env: callerEnv,
        runDir: fx.runDir,
        kept,
        timeoutMs,
      });

      const logs = readToolsLog(fx.toolsLogPath);
      const installs = logs.filter((l) => l.subcommand === "install");
      const firstInstall = installs[0];

      const nodeModulesExists =
        (installMode === "dirty" && kept) || nodeMode !== "ok"
          ? null
          : existsSync(join(checkoutDir, "node_modules"));

      const noopEnvUnchanged = (() => {
        if (!res.ok || installs.length !== 0) return false;
        const cKeys = Object.keys(callerEnv).sort();
        const rKeys = Object.keys(res.env).sort();
        if (cKeys.length !== rKeys.length) return false;
        return cKeys.every((k, i) => k === rKeys[i] && res.env[k] === callerEnv[k]);
      })();

      const installToolsDir = firstInstall ? normPath(firstInstall.toolsDir, fx.runDir) : null;
      const installCacheDir = firstInstall ? normPath(firstInstall.cacheDir, fx.runDir) : null;
      const defaultToolsDirMode =
        installToolsDir === "$RUN/provision-tools" && existsSync(join(fx.runDir, "provision-tools"))
          ? statSync(join(fx.runDir, "provision-tools")).mode & 0o777
          : null;

      const resultToolsDir = res.ok ? normPath(res.env.BSTACK_TOOLS_DIR, fx.runDir) : null;
      const nodePathIsPinned =
        res.ok && typeof res.nodePath === "string" && realOrResolved(res.nodePath) === realOrResolved(fx.pinnedNodePath);
      const firstPathEntry = res.ok && typeof res.env.PATH === "string" ? res.env.PATH.split(delimiter)[0] : "";
      const pathStartsWithPinnedNodeDir =
        res.ok && Boolean(firstPathEntry) && realOrResolved(firstPathEntry) === realOrResolved(dirname(fx.pinnedNodePath));

      const reason = res.ok ? "" : res.reason;
      return {
        ok: res.ok,
        kind: res.ok ? null : res.kind,
        installCalls: installs.length,
        nodeModulesExists,
        noopEnvUnchanged,
        installSawCi: firstInstall ? firstInstall.ci === "1" : false,
        installSawSentinel: firstInstall ? firstInstall.sentinel === "caller-sentinel" : false,
        installToolsDir,
        installCacheDir,
        defaultToolsDirMode,
        resultToolsDir,
        nodePathIsPinned,
        pathStartsWithPinnedNodeDir,
        reasonHasStderrTail: !res.ok && reason.includes("STDERR_TAIL_SENTINEL"),
        reasonHasStderrHead: !res.ok && reason.includes("STDERR_HEAD_SENTINEL"),
        reasonHasPorcelain: !res.ok && reason.includes("?? provision-dirty.txt"),
      };
    }

    if (op === "static" || op === "shim") {
      const rt = runtime as "bun" | "node" | "python3";
      const staticFault = input.staticFault ?? "none";
      let commitSha = fx.commitSha;
      let runner: RunnerDescriptor = runnerForRuntime(rt);
      let forbiddenEntryExtensions: string[] | undefined;

      if (staticFault === "bad-sha") {
        commitSha = "not-a-valid-sha";
      } else if (staticFault === "bad-descriptor") {
        runner = { runtime: rt, entry: "../escape.mjs", argv: [] };
      } else if (staticFault === "missing") {
        runner = { runtime: rt, entry: "missing_shim.mjs", argv: [] };
      } else if (staticFault === "tree") {
        runner = { runtime: rt, entry: "subdir", argv: [] };
      } else if (staticFault === "symlink") {
        runner = { runtime: rt, entry: "link_shim", argv: [] };
      } else if (staticFault === "forbidden-extension") {
        forbiddenEntryExtensions = [extname(runner.entry)];
      } else if (staticFault === "forbidden-runtime") {
        runner = { runtime: rt, entry: "shim_noext", argv: [] };
        forbiddenEntryExtensions = rt === "python3" ? [".py"] : rt === "bun" ? [".ts"] : [".js"];
      }

      if (op === "static") {
        const beforeEntries = new Set(readdirSync(fx.runDir));
        const res = validateRunnerShimStatic({
          repoRoot: fx.repoDir,
          commitSha,
          runner,
          forbiddenEntryExtensions,
        });
        const afterEntries = readdirSync(fx.runDir);
        const checkoutCreated = afterEntries.some((e) => !beforeEntries.has(e));
        const installs = readToolsLog(fx.toolsLogPath).filter((l) => l.subcommand === "install");
        return {
          ok: res.ok,
          installCalls: installs.length,
          checkoutCreated,
        };
      }

      const workRoot = join(fx.runDir, "work");
      mkdirSync(workRoot, { recursive: true, mode: 0o700 });
      const fixtureInputs = input.fixtureInputs ?? [{ n: 1 }];
      const fixtures = fixtureInputs.map((inp, idx) => ({ layer: "unit", rule: `R${idx}`, input: inp }));
      const shimTimeoutMs = installMode === "slow" || shimMode === "hang" ? 300 : 10_000;
      const res = await verifyRunnerShimOnCommit({
        repoRoot: fx.repoDir,
        commitSha,
        workRoot,
        runDir: fx.runDir,
        runner,
        fixtures,
        timeoutMs: shimTimeoutMs,
        provisionTimeoutMs: 10_000,
        env: { PATH: `${fx.decoyNodeDir}${delimiter}${process.env.PATH ?? ""}` },
        forbiddenEntryExtensions,
      });
      const installs = readToolsLog(fx.toolsLogPath).filter((l) => l.subcommand === "install");
      const checkoutsRemaining = existsSync(workRoot) ? readdirSync(workRoot).length : 0;
      return {
        ok: res.ok,
        kind: res.ok ? null : res.kind,
        values: res.ok ? res.values : null,
        installCalls: installs.length,
        ranPinnedNode: existsSync(fx.pinnedNodeLogPath),
        checkoutsRemaining,
        reasonHasStderrTail: !res.ok && res.reason.includes("STDERR_TAIL_SENTINEL"),
      };
    }

    if (op === "prepared") {
      const rt = runtime as "bun" | "node" | "python3";
      const applies = (rt === "bun" || rt === "node") && layout === "full";
      const preparedDir = join(fx.outsideDir, "prepared");
      await createIsolatedCheckoutAtPathAsync(fx.repoDir, fx.commitSha, preparedDir);
      const fixtureInputs = input.fixtureInputs ?? [{ n: 1 }];
      const fixtures = fixtureInputs.map((inp, idx) => ({ layer: "unit", rule: `R${idx}`, input: inp }));
      const res = await verifyRunnerShimOnCommit({
        repoRoot: fx.repoDir,
        commitSha: fx.commitSha,
        workRoot: join(fx.runDir, "work"),
        runDir: fx.runDir,
        runner: runnerForRuntime(rt),
        fixtures,
        timeoutMs: shimMode === "hang" ? 300 : 10_000,
        preparedCheckout: {
          dir: preparedDir,
          env: {
            P1_SENTINEL: "prepared-sentinel",
            PATH: `${fx.decoyNodeDir}${delimiter}${process.env.PATH ?? ""}`,
          },
          ...(applies && rt === "node" ? { nodePath: fx.pinnedNodePath } : {}),
        },
      });
      const installs = readToolsLog(fx.toolsLogPath).filter((l) => l.subcommand === "install");
      const envEntries = existsSync(fx.shimEnvLogPath)
        ? readFileSync(fx.shimEnvLogPath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { sentinel: string | null })
        : [];
      return {
        ok: res.ok,
        kind: res.ok ? null : res.kind,
        values: res.ok ? res.values : null,
        installCalls: installs.length,
        directoryExists: existsSync(preparedDir),
        shimSawPreparedEnv: envEntries.some((e) => e.sentinel === "prepared-sentinel"),
        ranPinnedNode: existsSync(fx.pinnedNodeLogPath),
      };
    }

    if (op === "feedback") {
      const res = await runFeedbackScenario({
        runtime: runtime as "bun" | "node" | "python3",
        layout,
        feedbackMode: input.feedbackMode ?? "complete",
      });
      return {
        feedbackDefined: typeof res.feedback === "string" && res.feedback.length > 0,
        installCalls: res.installCalls,
        directoryExists: res.directoryExists,
        probeProcessesAliveAfterSettlement: res.probeProcessesAliveAfterSettlement,
      };
    }

    if (op === "base") {
      const steps = input.steps ?? ["ensure", "ensure"];
      const baseCheckoutDir = join(fx.runDir, "base-checkout");
      const markerPath = join(fx.runDir, "base-checkout.ready");
      const results: Array<Record<string, unknown>> = [];

      for (const step of steps) {
        if (step === "ensure" || step === "ensure-install-fail" || step === "ensure-install-dirty") {
          const hadCheckout = existsSync(baseCheckoutDir);
          const reuseMarker = join(baseCheckoutDir, ".p1-reuse-marker");
          if (hadCheckout) {
            writeFileSync(reuseMarker, "marker\n", "utf8");
          }
          const mode =
            step === "ensure-install-fail" ? "fail" : step === "ensure-install-dirty" ? "dirty" : "ok";
          fx.setToolsMode(mode, "ok");

          const res = await ensureProvisionedBaseCheckout({
            repoRoot: fx.repoDir,
            baseSha: fx.commitSha,
            runDir: fx.runDir,
            runtime,
            timeoutMs: 10_000,
          });

          const logs = readToolsLog(fx.toolsLogPath);
          const installCalls = logs.filter((l) => l.subcommand === "install").length;
          const directoryExists = existsSync(baseCheckoutDir);
          const markerExists = existsSync(markerPath);
          const markerHoldsBaseSha = markerExists && readFileSync(markerPath, "utf8").trim() === fx.commitSha;
          let headIsBaseSha = false;
          let treeClean = false;
          if (directoryExists) {
            try {
              headIsBaseSha = runGit(baseCheckoutDir, ["rev-parse", "HEAD"]) === fx.commitSha;
              treeClean = runGit(baseCheckoutDir, ["status", "--porcelain", "--untracked-files=all"]) === "";
            } catch {
              headIsBaseSha = false;
              treeClean = false;
            }
          }
          const reused = hadCheckout && existsSync(reuseMarker);
          const applicable = res.ok ? res.applicable : true;
          const dirIsFinalPath =
            res.ok && res.applicable && realOrResolved(res.dir) === realOrResolved(baseCheckoutDir);
          const firstPath =
            res.ok && res.applicable && typeof res.env.PATH === "string"
              ? res.env.PATH.split(delimiter)[0]
              : "";
          const nodePathIsPinned =
            res.ok &&
            res.applicable &&
            typeof res.nodePath === "string" &&
            realOrResolved(res.nodePath) === realOrResolved(fx.pinnedNodePath) &&
            Boolean(firstPath) &&
            realOrResolved(firstPath) === realOrResolved(dirname(fx.pinnedNodePath));

          results.push({
            ok: res.ok,
            applicable,
            kind: res.ok ? null : res.kind,
            reused,
            installCalls,
            dirIsFinalPath,
            markerHoldsBaseSha,
            headIsBaseSha,
            treeClean,
            nodePathIsPinned,
            directoryExists,
            markerExists,
          });
        } else if (step === "delete-marker") {
          if (existsSync(baseCheckoutDir)) {
            rmSync(markerPath, { force: true });
          }
        } else if (step === "stale-marker") {
          if (existsSync(baseCheckoutDir)) {
            writeFileSync(markerPath, `${"0".repeat(40)}\n`, "utf8");
          }
        } else if (step === "move-head") {
          if (existsSync(baseCheckoutDir)) {
            runGit(baseCheckoutDir, ["commit", "--allow-empty", "--quiet", "-m", "move head"]);
          }
        } else if (step === "dirty-tree") {
          if (existsSync(baseCheckoutDir)) {
            writeFileSync(join(baseCheckoutDir, "untracked-dirty.txt"), "dirty\n", "utf8");
          }
        } else if (step === "remove") {
          removeProvisionedBaseCheckout(fx.runDir);
        }
      }

      const logs = readToolsLog(fx.toolsLogPath);
      const expectedCwd = realOrResolved(baseCheckoutDir);
      const installCwdsAllFinal = logs
        .filter((l) => l.subcommand === "install")
        .every((l) => realOrResolved(l.cwd) === expectedCwd);
      const nodeCwdsAllFinal = logs
        .filter((l) => l.subcommand === "node")
        .every((l) => realOrResolved(l.cwd) === expectedCwd);

      return {
        results,
        installCwdsAllFinal,
        nodeCwdsAllFinal,
        finalDirectoryExists: existsSync(baseCheckoutDir),
        finalMarkerExists: existsSync(markerPath),
      };
    }

    if (op === "effective-command") {
      const rt = runtime as "bun" | "node" | "python3";
      const desc = runnerForRuntime(rt);
      const argv = buildEffectiveRunnerExecArgv(desc, {
        repoRoot: fx.repoDir,
        commitSha: fx.commitSha,
        runDir: fx.runDir,
      });
      const expectedWrapper = join(fx.runDir, "oracles", "ts-runner-wrapper.py");
      const wrapped =
        argv.length >= 2 &&
        argv[0] === "python3" &&
        realOrResolved(argv[1]!) === realOrResolved(expectedWrapper);
      const tail = wrapped ? argv.slice(2) : argv;
      const bare = runnerDescriptorToExecArgv(desc);
      const tailIsBareArgv =
        tail.length === bare.length && tail.every((el, idx) => el === bare[idx]);
      return { wrapped, tailIsBareArgv };
    }

    throw new Error(`Unsupported op: ${String(op)}`);
  } finally {
    fx.cleanup();
  }
}

if (import.meta.main) {
  delete process.env.CI;
  delete process.env.BSTACK_TOOLS_DIR;
  delete process.env.BSTACK_CACHE_DIR;
  const payload = JSON.parse(readFileSync(0, "utf8")) as {
    cases: ReadonlyArray<{ layer: string; input: ProvisioningCase }>;
  };
  const results = await Promise.all(
    payload.cases.map(async (c) => ({
      ok: true,
      value: await evaluate_case(c.layer, c.input),
    })),
  );
  process.stdout.write(`${JSON.stringify({ status: "ok", results })}\n`);
}
