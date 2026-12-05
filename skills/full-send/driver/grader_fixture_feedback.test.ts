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

// Accept "1", "007", "100" as {"ok": true}; "big" answers an integer past 2**53 that JavaScript would round.
const ORACLE =
  "return 9007199254740993 if i['raw_limit'] == 'big' else ({'ok': True} if i['raw_limit'].lstrip('0') in ('1', '7', '100') else {'err': 'InvalidLimit'})";
// Same answers, except it disagrees on "100".
const DISAGREEING_ORACLE = `return {'ok': 100} if i['raw_limit'] == '100' else (${ORACLE.slice("return ".length)})`;
// Right for "1" and "100", the wrong shape for "007", and off by one on "big".
const RUNNER =
  "return 9007199254740992 if i['raw_limit'] == 'big' else ({'ok': [['a', 7]]} if i['raw_limit'] == '007' else {'ok': True})";
// Numbers compare by value, as keytool compares them: 1.0 equals 1, but true never equals 1.
const NUMBER_ORACLE = "return {'n': 1}";
const NUMBER_ORACLE_FLOAT = "return {'n': 1.0}";

const FIXTURES: ReadonlyArray<PublicFixtureCase> = [
  { layer: "feature", rule: "LIMIT_ACCEPT", input: { operation: "parse", raw_limit: "1" } },
  { layer: "feature", rule: "LIMIT_ACCEPT", input: { operation: "parse", raw_limit: "007" } },
  { layer: "feature", rule: "LIMIT_ACCEPT", input: { operation: "parse", raw_limit: "100" } },
  { layer: "feature", rule: "LIMIT_ACCEPT", input: { operation: "parse", raw_limit: "big" } },
  { layer: "feature", rule: "LIMIT_REJECT", input: { operation: "parse", raw_limit: "0" } },
];

const HEADER =
  "Public fixtures for the failed rule(s): the output every oracle agrees on, and what your runner returned. Make your code and runner return exactly the expected output for these, and for every hidden input of the same rules:";

async function feedbackFor(
  runnerAnswer: string,
  oracleBAnswer: string,
  oracleAAnswer = ORACLE,
  fixtures: ReadonlyArray<PublicFixtureCase> = FIXTURES,
  failedRuleIds: ReadonlyArray<string> = ["LIMIT_ACCEPT"],
): Promise<string | undefined> {
  // A state folder with spaces in its path: oracle commands must be split the way grading splits them.
  const root = mkdtempSync(join(tmpdir(), "tstack rp21 "));
  try {
    const repo = join(root, "repo");
    const runDir = join(root, "run dir");
    mkdirSync(repo);
    mkdirSync(runDir);
    git(["init", "-q", "-b", "main"], repo);
    git(["config", "user.email", "t@example.invalid"], repo);
    git(["config", "user.name", "t"], repo);
    writeFileSync(join(repo, "grade_runner.py"), protocolScript(runnerAnswer));
    git(["add", "grade_runner.py"], repo);
    git(["commit", "-q", "-m", "runner"], repo);
    const oracleA = join(runDir, "oracle a.py");
    const oracleB = join(runDir, "oracle b.py");
    writeFileSync(oracleA, protocolScript(oracleAAnswer));
    writeFileSync(oracleB, protocolScript(oracleBAnswer));
    const oracleSpec = (path: string) => ({ runnerCommand: ["python3", ...path.split(" ")], rawCommand: `python3 '${path}'` });
    return await describePublicFixtureMismatches({
      repoRoot: repo,
      commitSha: git(["rev-parse", "HEAD"], repo),
      workRoot: join(root, "work"),
      runDir,
      runner: { runtime: "python3", entry: "grade_runner.py", argv: ["grade_runner.py"] },
      oracles: [oracleSpec(oracleA), oracleSpec(oracleB)],
      fixtures,
      failedRuleIds,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("R-P21: a failed grade shows the builder the oracles' expected output on the failed rules' public fixtures", () => {
  test("every failed-rule fixture the oracles agree on is listed with the expected output and the runner's, exactly", async () => {
    expect(await feedbackFor(RUNNER, ORACLE)).toBe(
      [
        HEADER,
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "1"}: expected {"ok": true}; your runner returned {"ok": true} (matches)',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "007"}: expected {"ok": true}; your runner returned {"ok": [["a", 7]]} (differs)',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "100"}: expected {"ok": true}; your runner returned {"ok": true} (matches)',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "big"}: expected 9007199254740993; your runner returned 9007199254740992 (differs)',
      ].join("\n"),
    );
  });

  test("a fixture the oracles disagree on is left out, because there is no agreed expected output", async () => {
    expect(await feedbackFor(RUNNER, DISAGREEING_ORACLE)).toBe(
      [
        HEADER,
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "1"}: expected {"ok": true}; your runner returned {"ok": true} (matches)',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "007"}: expected {"ok": true}; your runner returned {"ok": [["a", 7]]} (differs)',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "big"}: expected 9007199254740993; your runner returned 9007199254740992 (differs)',
      ].join("\n"),
    );
  });

  test("numbers compare by value like keytool's: 1.0 agrees with 1, but true differs from 1", async () => {
    const fixtures: ReadonlyArray<PublicFixtureCase> = [{ layer: "feature", rule: "N", input: { k: 1 } }];
    expect(await feedbackFor("return {'n': 1.0}", NUMBER_ORACLE_FLOAT, NUMBER_ORACLE, fixtures, ["N"])).toBe(
      [HEADER, '- [N] input {"k": 1}: expected {"n": 1}; your runner returned {"n": 1.0} (matches)'].join("\n"),
    );
    expect(await feedbackFor("return {'n': True}", NUMBER_ORACLE, NUMBER_ORACLE, fixtures, ["N"])).toBe(
      [HEADER, '- [N] input {"k": 1}: expected {"n": 1}; your runner returned {"n": true} (differs)'].join("\n"),
    );
  });

  test("a runner that fails outright gets the expected outputs and one bounded error line", async () => {
    const feedback = await feedbackFor("raise SystemExit(3)", ORACLE);
    expect(feedback).toBe(
      [
        HEADER,
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "1"}: expected {"ok": true}',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "007"}: expected {"ok": true}',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "100"}: expected {"ok": true}',
        '- [LIMIT_ACCEPT] input {"operation": "parse", "raw_limit": "big"}: expected 9007199254740993',
        "- Your runner failed on these fixtures: your runner (grade_runner.py) exited 3",
      ].join("\n"),
    );
  });
});
