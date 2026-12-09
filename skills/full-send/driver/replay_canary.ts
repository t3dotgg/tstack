#!/usr/bin/env bun
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startFakeT3Server } from "./fake_t3.ts";
import { resolveKeytoolPath } from "./grader.ts";
import { replayJournal, resolveRunPaths } from "./journal.ts";
import { resolveScanScriptPath } from "./pipeline.ts";
import type { OrchestratorCapabilities } from "./t3.ts";

export type CanaryVariant = "standard" | "moving_base";

export interface CanaryVariantResult {
  readonly variant: CanaryVariant;
  readonly runId: string;
  readonly baseSha: string;
  readonly movedBaseSha: string | null;
  readonly headSha: string;
  readonly mergeCommitSha: string;
  readonly receipts: ReadonlyArray<string>;
  readonly scannedFlagCount: number;
  readonly durationMs: number;
}

export interface CanaryRunReport {
  readonly ok: boolean;
  readonly keytoolPath: string;
  readonly scanPath: string;
  readonly gatePath: string;
  readonly variants: ReadonlyArray<CanaryVariantResult>;
}

const DRIVER_DIR = resolve(dirname(import.meta.path));
const FULLSEND_BIN = resolve(DRIVER_DIR, "..", "scripts", "fullsend");
const REAL_GATE_PATH = resolve(DRIVER_DIR, "..", "scripts", "gate");
const RECORDED_CAPS_PATH = join(DRIVER_DIR, "fixtures", "t3", "orchestrator_capabilities.json");

function runGit(args: ReadonlyArray<string>, cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "canary-bot",
      GIT_AUTHOR_EMAIL: "canary@example.invalid",
      GIT_COMMITTER_NAME: "canary-bot",
      GIT_COMMITTER_EMAIL: "canary@example.invalid",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function loadRecordedCapabilities(): OrchestratorCapabilities {
  const raw = JSON.parse(readFileSync(RECORDED_CAPS_PATH, "utf8")) as {
    exchanges: Array<{ name: string; response: { structuredContent: OrchestratorCapabilities } }>;
  };
  const ex = raw.exchanges.find((e) => e.name === "default");
  if (!ex) throw new Error(`Missing 'default' exchange in ${RECORDED_CAPS_PATH}`);
  return structuredClone(ex.response.structuredContent);
}

export function resolveCanaryToolPaths(
  env: Record<string, string | undefined> = process.env,
): { readonly keytoolPath: string; readonly scanPath: string } {
  const keytoolPath = resolve(resolveKeytoolPath(undefined, env));
  const scanPath = resolveScanScriptPath(undefined, env);
  if (!scanPath || !existsSync(scanPath)) {
    throw new Error(
      "Could not locate real test-integrity/scan.py beside full-send or under ~/.claude/skills, ~/.codex/skills, ~/.agents/skills (set TSTACK_TEST_INTEGRITY_SCAN to override).",
    );
  }
  return { keytoolPath, scanPath: resolve(scanPath) };
}

const INITIAL_CALC_PY = `"""Tiny integer arithmetic module for the full-send replay canary."""

class Calculator:
    def __init__(self) -> None:
        self._ops = {
            "add": self._add,
            "sub": self._sub,
        }

    def _add(self, left: int, right: int) -> int:
        return left + right

    def _sub(self, left: int, right: int) -> int:
        return left - right

    def evaluate(self, op: str, left: int, right: int) -> int:
        handler = self._ops.get(op)
        if handler is None:
            raise ValueError(f"unsupported op: {op}")
        return handler(left, right)


def compute(op: str, a: int, b: int) -> int:
    return Calculator().evaluate(op, a, b)
`;

const UPDATED_CALC_PY = `"""Tiny integer arithmetic module for the full-send replay canary."""

class Calculator:
    def __init__(self) -> None:
        self._ops = {
            "add": self._add,
            "sub": self._sub,
            "mul": self._mul,
        }

    def _add(self, left: int, right: int) -> int:
        return left + right

    def _sub(self, left: int, right: int) -> int:
        return left - right

    def _mul(self, left: int, right: int) -> int:
        return left * right

    def evaluate(self, op: str, left: int, right: int) -> int:
        handler = self._ops.get(op)
        if handler is None:
            raise ValueError(f"unsupported op: {op}")
        return handler(left, right)


def compute(op: str, a: int, b: int) -> int:
    return Calculator().evaluate(op, a, b)
`;

const INITIAL_TEST_CALC_PY = `import unittest
from calc import compute


class CalcTests(unittest.TestCase):
    def test_add_and_sub(self) -> None:
        self.assertEqual(compute("add", 2, 3), 5)
        self.assertEqual(compute("sub", 7, 4), 3)


if __name__ == "__main__":
    unittest.main()
`;

const UPDATED_TEST_CALC_PY = `import unittest
from calc import compute


class CalcTests(unittest.TestCase):
    def test_add_and_sub(self) -> None:
        self.assertEqual(compute("add", 2, 3), 5)
        self.assertEqual(compute("sub", 7, 4), 3)

    def test_mul(self) -> None:
        self.assertEqual(compute("mul", 6, 7), 42)
        self.assertEqual(compute("mul", 9, 0), 0)


if __name__ == "__main__":
    unittest.main()
`;

// R-P22: the oracles are Python, so the runner is a Node script that calls the Python product.
const CANARY_HARNESS_PY = `import json
import random
from calc import compute

for seed in range(1, 21):
    r = random.Random(seed)
    for step in range(5):
        op = r.choice(["add", "sub"])
        a, b = r.randint(-9, 9), r.randint(-9, 9)
        print(json.dumps({"seed": seed, "step": step, "op": op, "input": {"op": op, "a": a, "b": b}, "obs": {"result": compute(op, a, b)}}))
`;

const CANDIDATE_RUNNER_MJS = `import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const payload = JSON.parse(readFileSync(0, "utf8"));
const calls = payload.cases.map((c) => [String(c.input.op), Number(c.input.a), Number(c.input.b)]);
const values = JSON.parse(
  execFileSync("python3", ["-c", "import json, sys; from calc import compute; print(json.dumps([compute(o, a, b) for o, a, b in json.load(sys.stdin)]))"], {
    input: JSON.stringify(calls),
    encoding: "utf8",
  }),
);
console.log(JSON.stringify({ status: "ok", results: values.map((value) => ({ ok: true, value })) }));
`;

// Independently written Oracle A (functional operator dispatch)
const ORACLE_A_PY = `import json
import operator
import sys

OPS = {"add": operator.add, "sub": operator.sub, "mul": operator.mul}

req = json.loads(sys.stdin.read())
out = []
for row in req["cases"]:
    spec = row["input"]
    fn = OPS[spec["op"]]
    out.append({"ok": True, "value": fn(int(spec["a"]), int(spec["b"]))})
sys.stdout.write(json.dumps({"status": "ok", "results": out}))
`;

// Independently written Oracle B (explicit branch arithmetic)
const ORACLE_B_PY = `import json
import sys


def eval_case(entry: dict) -> int:
    kind = entry["op"]
    x = int(entry["a"])
    y = int(entry["b"])
    if kind == "add":
        return x + y
    if kind == "sub":
        return x - y
    if kind == "mul":
        return x * y
    raise KeyError(kind)


body = json.load(sys.stdin)
answers = [{"ok": True, "value": eval_case(c["input"])} for c in body["cases"]]
print(json.dumps({"status": "ok", "results": answers}))
`;

function makeGeneratorPy(salt: string): string {
  return `import argparse
import hashlib
import json
import random

parser = argparse.ArgumentParser()
parser.add_argument("--seed", required=True)
parser.add_argument("--attempt", required=True)
args = parser.parse_args()

digest = hashlib.sha256(f"${salt}:{args.seed}:{args.attempt}".encode("utf-8")).digest()
rng = random.Random(int.from_bytes(digest[:8], "big"))

cases = [
    {"layer": "core", "rule": "R-ADD", "input": {"op": "add", "a": rng.randint(1, 50), "b": rng.randint(1, 50)}},
    {"layer": "core", "rule": "R-MUL", "input": {"op": "mul", "a": rng.randint(2, 30), "b": rng.randint(2, 30)}},
    {"layer": "core", "rule": "R-ZERO", "input": {"op": "mul", "a": rng.randint(1, 99), "b": 0}},
]
print(json.dumps({"cases": cases}))
`;
}

function writeFakeGhScript(fakeGhPath: string, ghDbPath: string, bareRemote: string, repoSlug: string): void {
  const src = `#!/usr/bin/env python3
import json, subprocess, sys, tempfile
from pathlib import Path

db_path = Path(${JSON.stringify(ghDbPath)})
bare_remote = ${JSON.stringify(bareRemote)}
repo_slug = ${JSON.stringify(repoSlug)}

def load():
    return json.loads(db_path.read_text(encoding="utf-8"))

def save(d):
    db_path.write_text(json.dumps(d, indent=2), encoding="utf-8")

def do_real_merge(branch_name, head_sha):
    with tempfile.TemporaryDirectory(prefix="canary-merge-") as td:
        env = {
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
            "GIT_AUTHOR_NAME": "canary-merger",
            "GIT_AUTHOR_EMAIL": "canary@example.invalid",
            "GIT_COMMITTER_NAME": "canary-merger",
            "GIT_COMMITTER_EMAIL": "canary@example.invalid",
        }
        subprocess.run(["git", "clone", "-q", bare_remote, td], check=True, env=env)
        subprocess.run(["git", "-C", td, "checkout", "-q", "main"], check=True, env=env)
        subprocess.run(["git", "-C", td, "fetch", "-q", "origin", branch_name], check=True, env=env)
        subprocess.run(["git", "-C", td, "merge", "-q", "--no-ff", head_sha, "-m", f"Merge pull request #1 from {branch_name}"], check=True, env=env)
        merge_sha = subprocess.check_output(["git", "-C", td, "rev-parse", "HEAD"], text=True, env=env).strip()
        subprocess.run(["git", "-C", td, "push", "-q", "origin", "main"], check=True, env=env)
        return merge_sha

args = sys.argv[1:]
db = load()

if args[:2] == ["issue", "list"]:
    print(json.dumps(db["issues"]))
    sys.exit(0)

if args[:2] == ["issue", "create"]:
    title = args[args.index("--title") + 1] if "--title" in args else "canary"
    body = sys.stdin.read()
    num = len(db["issues"]) + 1
    url = f"https://github.com/{repo_slug}/issues/{num}"
    db["issues"].append({"number": num, "title": title, "url": url, "body": body, "createdAt": "2026-01-01T00:00:00Z"})
    save(db)
    print(url)
    sys.exit(0)

if args[:2] == ["issue", "view"]:
    num = int(args[2])
    for item in db["issues"]:
        if item["number"] == num:
            print(json.dumps(item))
            sys.exit(0)
    sys.stderr.write(f"issue {num} not found\\n")
    sys.exit(1)

if args[:2] == ["pr", "list"]:
    if db["pr"]["created"] and not db["pr"]["merged"]:
        p = db["pr"]
        print(json.dumps([{
            "number": 1,
            "url": f"https://github.com/{repo_slug}/pull/1",
            "state": "OPEN",
            "headRefOid": p["headSha"],
            "headRefName": p["branch"],
            "baseRefName": "main",
            "headRepository": {"name": repo_slug.split("/")[1]},
            "headRepositoryOwner": {"login": repo_slug.split("/")[0]},
            "body": p["body"],
            "mergeCommit": None,
        }]))
    else:
        print("[]")
    sys.exit(0)

if args[:2] == ["pr", "create"]:
    db["pr"]["body"] = sys.stdin.read()
    db["pr"]["created"] = True
    save(db)
    print(f"https://github.com/{repo_slug}/pull/1")
    sys.exit(0)

if args[:2] == ["pr", "view"]:
    p = db["pr"]
    print(json.dumps({
        "number": 1,
        "url": f"https://github.com/{repo_slug}/pull/1",
        "state": "MERGED" if p["merged"] else "OPEN",
        "isDraft": False,
        "baseRefName": "main",
        "baseRefOid": p["baseSha"],
        "headRefName": p["branch"],
        "headRefOid": p["headSha"],
        "headRepository": {"name": repo_slug.split("/")[1]},
        "headRepositoryOwner": {"login": repo_slug.split("/")[0]},
        "body": p["body"],
        "mergeStateStatus": "CLEAN",
        "mergeable": "MERGEABLE",
        "reviewDecision": "",
        "reviews": [],
        "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "mergeCommit": {"oid": p["mergeSha"]} if p["merged"] else None,
    }))
    sys.exit(0)

if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.invalid/ci"}]))
    sys.exit(0)

if args[:2] == ["pr", "merge"]:
    p = db["pr"]
    if "--match-head-commit" in args:
        expected_sha = args[args.index("--match-head-commit") + 1]
        if expected_sha != p["headSha"]:
            sys.stderr.write(f"head mismatch: {expected_sha} != {p['headSha']}\\n")
            sys.exit(1)
    merge_sha = do_real_merge(p["branch"], p["headSha"])
    p["merged"] = True
    p["mergeSha"] = merge_sha
    p["mergeCalls"] += 1
    save(db)
    print(f"Merged pull request #1 ({merge_sha})")
    sys.exit(0)

if args[:1] == ["api"]:
    p = db["pr"]
    if "graphql" in args:
        print(json.dumps({"data": {"repository": {"pullRequest": {
            "baseRefName": "main",
            "baseRefOid": p["baseSha"],
            "headRefName": p["branch"],
            "headRefOid": p["headSha"],
            "isDraft": False,
            "state": "MERGED" if p["merged"] else "OPEN",
            "mergeStateStatus": "CLEAN",
            "mergeable": "MERGEABLE",
            "reviewDecision": None,
            "reviews": {"nodes": []},
            "reviewThreads": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}},
            "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}},
            "commits": {"nodes": [{"commit": {"oid": p["headSha"], "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}}}}]},
        }}}}))
        sys.exit(0)
    if "rules/branches" in " ".join(args):
        print("[]")
        sys.exit(0)
    if "protection/required_status_checks" in " ".join(args):
        print(json.dumps({"contexts": ["ci"]}))
        sys.exit(0)
    print("{}")
    sys.exit(0)

sys.stderr.write(f"unexpected fake-gh args: {args}\\n")
sys.exit(2)
`;
  writeFileSync(fakeGhPath, src, { mode: 0o755 });
  chmodSync(fakeGhPath, 0o755);
}

export async function runCanaryVariant(
  variant: CanaryVariant,
  opts: {
    readonly keytoolPath: string;
    readonly scanPath: string;
    readonly gatePath?: string;
    readonly fullsendBin?: string;
  },
): Promise<CanaryVariantResult> {
  const startedAt = Date.now();
  const root = mkdtempSync(join(tmpdir(), `tstack-replay-canary-${variant}-`));
  const bareRemote = join(root, "origin.git");
  const repoDir = join(root, "repo");
  const stateDir = join(root, "state");
  const binDir = join(root, "bin");
  const ghDbPath = join(root, "gh-db.json");
  const fakeGhPath = join(binDir, "gh");
  const requestPath = join(root, "request.md");
  const repoSlug = "owner/canary-app";
  const featureBranch = `feat/canary-${variant}`;

  mkdirSync(bareRemote, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  runGit(["init", "--bare", "-b", "main"], bareRemote);
  runGit(["init", "-b", "main"], repoDir);
  writeFileSync(join(repoDir, "calc.py"), INITIAL_CALC_PY, "utf8");
  writeFileSync(join(repoDir, "test_calc.py"), INITIAL_TEST_CALC_PY, "utf8");
  runGit(["add", "calc.py", "test_calc.py"], repoDir);
  runGit(["commit", "-m", "initial calculator fixture"], repoDir);
  const baseSha = runGit(["rev-parse", "HEAD"], repoDir);
  runGit(["remote", "add", "origin", bareRemote], repoDir);
  runGit(["push", "-u", "origin", "main"], repoDir);

  writeFileSync(
    requestPath,
    [
      "Add a `mul` operation to `calc.py`'s `compute(op, a, b)` returning `a * b`.",
      "Preserve existing `add` (`a + b`) and `sub` (`a - b`) behavior.",
      "Rules: R-ADD (addition), R-MUL (multiplication), R-ZERO (multiplying by zero yields 0).",
      "Add unit tests in `test_calc.py`.",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    ghDbPath,
    JSON.stringify({
      issues: [],
      pr: {
        created: false,
        merged: false,
        mergeCalls: 0,
        body: "",
        baseSha,
        headSha: baseSha,
        branch: featureBranch,
        mergeSha: null,
      },
    }),
    "utf8",
  );
  writeFakeGhScript(fakeGhPath, ghDbPath, bareRemote, repoSlug);

  let builtHeadSha = "";
  let movedBaseSha: string | null = null;
  let scannedFlagCount = 0;

  const projectId = `mcp:canary-project-${variant}`;
  const fakeT3 = startFakeT3Server({
    capabilities: loadRecordedCapabilities(),
    requireRegisteredProject: true,
    initialProjects: [{ id: projectId, title: "canary-app", workspaceRoot: repoDir }],
    outputHandler: (args) => {
      const title = String(args.title ?? "");
      const message = String(args.message ?? "");

      if (title.includes("-harness-write-")) {
        return {
          harness: "provided",
          command: 'PYTHONPATH=. python3 "$HARNESS_DIR/run.py"',
          files: [{ path: "run.py", content: CANARY_HARNESS_PY }],
          allowed: [],
          reason: "seeded add/sub scenarios through compute(); the request adds mul and changes nothing on base",
        };
      }
      if (title.includes("-harness-review-")) {
        return { allowed: [], reason: "add and sub must behave as on base" };
      }

      if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
        if (message.includes("Phase 4b: Executable Oracle")) {
          const isA = title.includes("key_writer_a");
          return {
            language: "python3",
            oracle_source: isA ? ORACLE_A_PY : ORACLE_B_PY,
            input_gen_source: makeGeneratorPy(isA ? "canary-a" : "canary-b"),
            reason: "deterministic canary oracle and input generator",
          };
        }
        return {
          status: "contract",
          oracle_command: null,
          rules: ["R-ADD", "R-MUL", "R-ZERO"],
          reason: "compute(op, a, b) has a deterministic arithmetic contract",
          grade_mode: "oracle-grade",
          entry_point: {
            kind: "function",
            name: "compute",
            signature: "compute(op: str, a: int, b: int) -> int",
            input_schema: '{"op": "add"|"sub"|"mul", "a": int, "b": int}',
            output_schema: "integer result",
          },
          base_runner: null,
          public_fixtures: [
            { layer: "core", rule: "R-ADD", input_json: '{"op": "add", "a": 2, "b": 3}' },
            { layer: "core", rule: "R-MUL", input_json: '{"op": "mul", "a": 6, "b": 7}' },
            { layer: "core", rule: "R-ZERO", input_json: '{"op": "mul", "a": 5, "b": 0}' },
          ],
        };
      }

      if (title.startsWith("fullsend-build-")) {
        runGit(["checkout", "-b", featureBranch], repoDir);
        writeFileSync(join(repoDir, "calc.py"), UPDATED_CALC_PY, "utf8");
        writeFileSync(join(repoDir, "test_calc.py"), UPDATED_TEST_CALC_PY, "utf8");
        mkdirSync(join(repoDir, "scripts"), { recursive: true });
        writeFileSync(join(repoDir, "scripts", "grade_runner.mjs"), CANDIDATE_RUNNER_MJS, "utf8");
        runGit(["add", "calc.py", "test_calc.py", "scripts/grade_runner.mjs"], repoDir);
        runGit(["commit", "-m", "feat: add mul operation, tests, and grade runner"], repoDir);
        builtHeadSha = runGit(["rev-parse", "HEAD"], repoDir);

        const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as { pr: Record<string, unknown> };
        db.pr.headSha = builtHeadSha;

        if (variant === "moving_base") {
          // Push an independent non-conflicting commit to origin/main mid-run to simulate a concurrent merge.
          const remoteMover = join(root, "remote-mover");
          runGit(["clone", "-q", bareRemote, remoteMover], root);
          writeFileSync(join(remoteMover, "CHANGELOG.md"), "Concurrent base commit during canary run.\n", "utf8");
          runGit(["add", "CHANGELOG.md"], remoteMover);
          runGit(["commit", "-m", "chore: concurrent base commit on main"], remoteMover);
          movedBaseSha = runGit(["rev-parse", "HEAD"], remoteMover);
          runGit(["push", "-q", "origin", "main"], remoteMover);
          db.pr.baseSha = movedBaseSha;
        }

        writeFileSync(ghDbPath, JSON.stringify(db, null, 2), "utf8");

        return {
          claims: ["Added mul operation in calc.py and unit tests in test_calc.py"],
          grade_runner: {
            runtime: "node",
            entry: "scripts/grade_runner.mjs",
            args: [],
          },
        };
      }

      if (title.includes("integrity_judge")) {
        const schemaEnum = (
          args.outputSchema as {
            properties?: { rulings?: { items?: { properties?: { flag_id?: { enum?: unknown } } } } };
          } | undefined
        )?.properties?.rulings?.items?.properties?.flag_id?.enum;
        const flagIds = Array.isArray(schemaEnum) && schemaEnum.length > 0
          ? schemaEnum.filter((x): x is string => typeof x === "string")
          : [...new Set([...message.matchAll(/\b(T-[0-9a-f]{8})\b/gu)].map((m) => m[1]!))];
        scannedFlagCount = Math.max(scannedFlagCount, flagIds.length);
        return {
          verdict: "PASS",
          rulings: flagIds.map((id) => ({
            flag_id: id,
            ruling: "KEEP",
            rule: "R7",
            category: "legitimate_new_test",
            reason: "Adds unit test for the requested mul operation (R7).",
            alternative: null,
          })),
        };
      }

      if (title.includes("reviewer")) {
        return {
          verdict: "APPROVE",
          reviewed_base: baseSha,
          reviewed_head: builtHeadSha,
          findings: [],
        };
      }

      throw new Error(`Unexpected replay canary model turn: title='${title}'`);
    },
  });

  try {
    const fullsendCmd = opts.fullsendBin ?? FULLSEND_BIN;
    const proc = Bun.spawn(
      [
        fullsendCmd,
        "start",
        "--foreground",
        "--request-file",
        requestPath,
        "--repo",
        repoSlug,
        "--repo-root",
        repoDir,
        "--base-branch",
        "main",
        "--base-sha",
        baseSha,
        "--proof-cmd",
        "python3 -B -m unittest -q test_calc",
        "--state-dir",
        stateDir,
        "--mcp-url",
        fakeT3.mcpUrl,
        "--project-id",
        projectId,
        "--json",
      ],
      {
        cwd: repoDir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          T3CODE_THREAD_ID: "",
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FULLSEND_MCP_URL: fakeT3.mcpUrl,
          FULLSEND_MCP_TOKEN: fakeT3.token,
          TSTACK_GH: fakeGhPath,
          TSTACK_ANSWER_KEY_TOOL: opts.keytoolPath,
          TSTACK_TEST_INTEGRITY_SCAN: opts.scanPath,
          PYTHONDONTWRITEBYTECODE: "1",
        },
      },
    );

    const [exitCode, stdoutRaw, stderrRaw] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const stdout = stdoutRaw.trim();
    const stderr = stderrRaw.trim();
    if (exitCode !== 0) {
      throw new Error(
        `Replay canary (${variant}) failed (exit ${exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
      );
    }

    const parsedOut = JSON.parse(stdout) as { runId?: string; status?: string };
    const runId = parsedOut.runId ?? "";
    if (!runId) {
      throw new Error(`Replay canary (${variant}) returned no runId: ${stdout}`);
    }

    const runPaths = resolveRunPaths(stateDir, runId);
    const replayed = replayJournal(runPaths.journalPath);
    const eventTypes = new Set(replayed.entries.map((e) => e.type));
    for (const requiredEvent of [
      "key_stage_decided",
      "build_completed",
      "proof_recorded",
      "grade_recorded",
      "integrity_recorded",
      "harness_decided",
      "harness_recorded",
      "review_round_completed",
      "pr_recorded",
      "gate_receipts_recorded",
      "merge_recorded",
    ] as const) {
      if (!eventTypes.has(requiredEvent)) {
        throw new Error(
          `Replay canary (${variant}) journal missing required event '${requiredEvent}' (status=${replayed.state.status}, events=${[...eventTypes].join(",")})`,
        );
      }
    }
    if (replayed.state.status !== "completed" || !replayed.state.merge?.mergeCommitSha) {
      throw new Error(`Replay canary (${variant}) did not complete cleanly with merge_recorded.`);
    }
    const harnessStatuses = replayed.entries
      .filter((e) => e.type === "harness_recorded")
      .map((e) => (e.payload as { readonly status?: string }).status);
    if (harnessStatuses.length === 0 || harnessStatuses.some((st) => st !== "passed")) {
      throw new Error(`Replay canary (${variant}) expected every differential harness run to pass, got [${harnessStatuses.join(",")}].`);
    }
    if (scannedFlagCount < 1) {
      throw new Error(`Replay canary (${variant}) expected real scan.py to flag test_calc.py (>=1 flag), got 0.`);
    }
    // Verify the merge commit actually exists on bareRemote main!
    const remoteMainTip = runGit(["rev-parse", "refs/heads/main"], bareRemote);
    if (remoteMainTip !== replayed.state.merge.mergeCommitSha) {
      throw new Error(
        `Replay canary (${variant}) bare remote main (${remoteMainTip}) != merge_recorded (${replayed.state.merge.mergeCommitSha})`,
      );
    }

    return {
      variant,
      runId,
      baseSha,
      movedBaseSha,
      headSha: builtHeadSha,
      mergeCommitSha: replayed.state.merge.mergeCommitSha,
      receipts: [...(replayed.state.gateReceipts?.receipts ?? [])],
      scannedFlagCount,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    fakeT3.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runAllCanaryVariants(
  variants: ReadonlyArray<CanaryVariant> = ["standard", "moving_base"],
  env: Record<string, string | undefined> = process.env,
): Promise<CanaryRunReport> {
  const { keytoolPath, scanPath } = resolveCanaryToolPaths(env);
  const results: CanaryVariantResult[] = [];
  for (const variant of variants) {
    results.push(
      await runCanaryVariant(variant, {
        keytoolPath,
        scanPath,
        gatePath: REAL_GATE_PATH,
        fullsendBin: FULLSEND_BIN,
      }),
    );
  }
  return {
    ok: true,
    keytoolPath,
    scanPath,
    gatePath: REAL_GATE_PATH,
    variants: results,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const variantArgIdx = args.indexOf("--variant");
  const variants: CanaryVariant[] =
    variantArgIdx !== -1 && args[variantArgIdx + 1]
      ? [args[variantArgIdx + 1] as CanaryVariant]
      : ["standard", "moving_base"];
  try {
    const report = await runAllCanaryVariants(variants);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const v of report.variants) {
        console.log(
          `PASS replay-canary [${v.variant}]: run=${v.runId} head=${v.headSha.slice(0, 12)} merge=${v.mergeCommitSha.slice(0, 12)} flags=${v.scannedFlagCount} receipts=${v.receipts.join(",")} (${v.durationMs}ms)`,
        );
      }
    }
  } catch (err) {
    console.error(`replay-canary failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
