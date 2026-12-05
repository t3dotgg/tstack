import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describePublicFixtureMismatches } from "./grader.ts";
import type { PublicFixtureCase } from "./schemas.ts";

function git(args: ReadonlyArray<string>, cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  return proc.stdout.toString("utf8").trim();
}

// A JSON-protocol program: reads {cases:[{layer,input}]}, answers each case with `answer(input)`.
function protocolScript(answer: string): string {
  return [
    "import json, sys",
    "def answer(i):",
    `    ${answer}`,
    "cases = json.load(sys.stdin)['cases']",
    "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': answer(c['input'])} for c in cases]}))",
    "",
  ].join("\n");
}

const ORACLE = "return {'ok': True} if i['raw_limit'].lstrip('0') in ('1', '7', '100') else {'err': 'InvalidLimit'}";

const FIXTURES: ReadonlyArray<PublicFixtureCase> = [
  { layer: "feature", rule: "LIMIT_ACCEPT", input: { operation: "parse", raw_limit: "1" } },
  { layer: "feature", rule: "LIMIT_ACCEPT", input: { operation: "parse", raw_limit: "007" } },
  { layer: "feature", rule: "LIMIT_REJECT", input: { operation: "parse", raw_limit: "0" } },
];

function setup(runnerAnswer: string): { root: string; repo: string; runDir: string; head: string; oracleArgvs: string[][] } {
  const root = mkdtempSync(join(tmpdir(), "tstack-rp21-"));
  const repo = join(root, "repo");
  const runDir = join(root, "run");
  mkdirSync(repo);
  mkdirSync(runDir);
  git(["init", "-q", "-b", "main"], repo);
  git(["config", "user.email", "t@example.invalid"], repo);
  git(["config", "user.name", "t"], repo);
  writeFileSync(join(repo, "grade_runner.py"), protocolScript(runnerAnswer));
  git(["add", "grade_runner.py"], repo);
  git(["commit", "-q", "-m", "runner"], repo);
  const oracleA = join(runDir, "oracle_a.py");
  const oracleB = join(runDir, "oracle_b.py");
  writeFileSync(oracleA, protocolScript(ORACLE));
  writeFileSync(oracleB, protocolScript(ORACLE));
  return { root, repo, runDir, head: git(["rev-parse", "HEAD"], repo), oracleArgvs: [["python3", oracleA], ["python3", oracleB]] };
}

describe("R-P21: a failed grade shows the builder the oracles' expected output on the failed rules' public fixtures", () => {
  test("each failed-rule fixture whose runner output differs is listed with the agreed expected output and the runner's output", async () => {
    const env = setup("return {'ok': [['a', 1]], 'observed_limit': 1}");
    try {
      const feedback = await describePublicFixtureMismatches({
        repoRoot: env.repo,
        commitSha: env.head,
        workRoot: join(env.root, "work"),
        runDir: env.runDir,
        runner: { runtime: "python3", entry: "grade_runner.py", argv: ["grade_runner.py"] },
        oracleArgvs: env.oracleArgvs,
        fixtures: FIXTURES,
        failedRuleIds: ["LIMIT_ACCEPT"],
      });
      expect(feedback).toBe(
        [
          "Public fixtures for the failed rule(s), with the output every oracle agrees on and what your runner returned. Make your code and runner return exactly the expected output for these, and for every hidden input of the same rules:",
          '- [LIMIT_ACCEPT] input {"operation":"parse","raw_limit":"1"}: expected {"ok":true}; your runner returned {"ok":[["a",1]],"observed_limit":1}',
          '- [LIMIT_ACCEPT] input {"operation":"parse","raw_limit":"007"}: expected {"ok":true}; your runner returned {"ok":[["a",1]],"observed_limit":1}',
        ].join("\n"),
      );
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  test("nothing is added when the runner already matches the oracles on every failed-rule fixture", async () => {
    const env = setup(ORACLE);
    try {
      const feedback = await describePublicFixtureMismatches({
        repoRoot: env.repo,
        commitSha: env.head,
        workRoot: join(env.root, "work"),
        runDir: env.runDir,
        runner: { runtime: "python3", entry: "grade_runner.py", argv: ["grade_runner.py"] },
        oracleArgvs: env.oracleArgvs,
        fixtures: FIXTURES,
        failedRuleIds: ["LIMIT_ACCEPT"],
      });
      expect(feedback).toBeUndefined();
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  });
});
