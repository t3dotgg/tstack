import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {   replayJournal, } from "./journal.ts";
import {  ShellGateRecorder } from "./pipeline.ts";
import { GateMergeRunner, GhPrClient } from "./pr.ts";
import { getFileModeOctal } from "./t3.ts";
import {
  approveReviewOut,
  
  
  passingProofRunner,
  REAL_GATE_PATH,
  withPipelineScenario,
  writeFakeGh,
  type FakeGhHandle,
  type PipelineScenario,
} from "./test_helpers/pipeline_scenario.ts";

// ── Concise local fixture & script builders ─────────────────────────────────

const pyCasesScript = (valueExpr: string, header = ""): string =>
  `${header ? `${header}\n` : ""}import json, sys\ncases = json.load(sys.stdin)['cases']\nprint(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': ${valueExpr}} for c in cases]}))\n`;

const pyInputGenScript = (cases: ReadonlyArray<{ layer: string; rule: string; input: Record<string, unknown> }>): string =>
  `import argparse, json\nap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()\nprint(json.dumps({'cases': ${JSON.stringify(cases)}}))\n`;

const writeExecScript = (path: string, content: string): string => {
  writeFileSync(path, content, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
};

const makeContractSpec = (
  name: string,
  signature: string,
  inputSchema: string,
  outputSchema: string,
  rules: string[],
  fixtures: Array<{ layer: string; rule: string; input_json: string }>,
  reason = "Contract.",
) => ({
  status: "contract" as const,
  oracle_command: null,
  grade_mode: "oracle-grade" as const,
  entry_point: { kind: "function" as const, name, signature, input_schema: inputSchema, output_schema: outputSchema },
  rules,
  public_fixtures: fixtures,
  base_runner: null,
  reason,
});

const INC_X_RUNNER = pyCasesScript("c['input']['x'] + 1");
const INC_X_GEN = pyInputGenScript([{ layer: "unit", rule: "R1", input: { x: 5 } }]);
const INC_X_SPEC = makeContractSpec("inc_x", "inc_x(x: int) -> int", '{"x": int}', "int", ["R1"], [
  { layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 4 }) },
]);

const pyRunnerBuild = (headSha: string, branch: string) => ({
  headSha,
  branch,
  baseBranch: "main",
  gradeRunner: { runtime: "python3" as const, entry: "runner.py", argv: ["runner.py"] },
});

function writeLoggingKeytool(path: string, logPath: string | null, opts: { drawSeed: string; logSharedFiles?: boolean }): string {
  const logLine = !logPath
    ? ""
    : opts.logSharedFiles
      ? `shared = [args[i+1] for i, a in enumerate(args) if a == '--shared-file' and i+1 < len(args)]\nopen(${JSON.stringify(logPath)}, 'a').write(json.dumps({'subcommand': args[0] if args else '', 'request_file': get_one('--request-file'), 'shared_files': shared}) + '\\n')\n`
      : `open(${JSON.stringify(logPath)}, 'a').write(json.dumps({'subcommand': args[0] if args else '', 'request_file': get_one('--request-file')}) + '\\n')\n`;
  return writeExecScript(
    path,
    `import json, sys\nargs = sys.argv[1:]\nget_one = lambda f: args[args.index(f) + 1] if f in args else ''\nsha = get_one('--commit-sha')\n${logLine}print(json.dumps({'accepted': True, 'commit_sha': sha, 'inputs_sha256': 'a' * 64, 'key_sha256': 'b' * 64, 'draw_seed': ${JSON.stringify(opts.drawSeed)}, 'failing_rules': [], 'canary_leaked': False}))\n`,
  );
}

function makeGateHarness(
  s: PipelineScenario,
  opts: { prNumber: number; branch: string; mergeSha: string; keytoolPath: string; strictMergeArgs?: boolean; requiredStatusCheck?: string },
): { gh: FakeGhHandle; env: Record<string, string | undefined>; gateRecorder: ShellGateRecorder } {
  const gh = writeFakeGh({
    caseDir: s.caseDir,
    prNumber: opts.prNumber,
    branch: opts.branch,
    baseSha: s.baseSha,
    headSha: s.headSha,
    mergeSha: opts.mergeSha,
    strictMergeArgs: opts.strictMergeArgs,
  });
  if (opts.requiredStatusCheck) {
    const patched = readFileSync(gh.fakeGhPath, "utf8").replace(
      "\n    print(json.dumps([]))\n    sys.exit(0)",
      `\n    print(json.dumps({"contexts": [${JSON.stringify(opts.requiredStatusCheck)}]}) if "protection/required_status_checks" in " ".join(args) else json.dumps([]))\n    sys.exit(0)`,
    );
    writeFileSync(gh.fakeGhPath, patched, "utf8");
  }
  const env = { ...process.env, TSTACK_ANSWER_KEY_TOOL: opts.keytoolPath, TSTACK_GH: gh.fakeGhPath };
  return { gh, env, gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env }) };
}

const runGateCmd = (cwd: string, env: Record<string, string | undefined>, args: ReadonlyArray<string>) =>
  Bun.spawnSync(["python3", REAL_GATE_PATH, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });

const readJsonl = <T>(path: string): T[] =>
  readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);

const REFERENCE_ENVELOPE_SNIPPET = `\nReference runner JSON I/O envelope (stdin -> stdout): the driver's canonical runner-protocol frame, given to the builder and to both oracle authors.
Build your Python runner or oracle on this frame and keep its lines as written: define \`evaluate_case(layer, case_input)\` above \`main()\` with your own logic.
The frame is shared, so its text never counts as copying; everything beyond it must be your own code.
\`\`\`python
import json
import sys


def main():
    payload = json.load(sys.stdin)
    results = []
    for case in payload["cases"]:
        value = evaluate_case(case["layer"], case["input"])
        results.append({"ok": True, "value": value})
    json.dump({"status": "ok", "results": results}, sys.stdout)
    sys.stdout.write("\\n")


if __name__ == "__main__":
    main()
\`\`\`
A runner in another runtime speaks the same protocol:
\`\`\`ts
const payload = JSON.parse(readFileSync(0, "utf8"));
const out_results = payload.cases.map((c: { layer: string; input: unknown }) => ({ ok: true, value: evaluateCase(c.layer, c.input) }));
console.log(JSON.stringify({ status: "ok", results: out_results }));
\`\`\``;

const buildExpectedIncXSharedBrief = (includeReferenceEnvelope: boolean): string =>
  `### Shared Locked Contract & Runner Protocol

- Grade mode: \`oracle-grade\`
- Entry point (function): \`inc_x\` — \`inc_x(x: int) -> int\`
- Input schema: {"x": int}
- Output schema: int
- Locked rules: R1
- Runner protocol stdin: \`{"cases": [{"layer": "...", "input": { ... }}]}\`
- Runner protocol stdout: \`{"status": "ok", "results": [{"ok": true, "value": ...}]}\`${includeReferenceEnvelope ? `\n${REFERENCE_ENVELOPE_SNIPPET}` : ""}
- Shared public smoke fixtures:
\`\`\`json
${JSON.stringify([{ layer: "unit", rule: "R1", input: { x: 4 } }], null, 2)}
\`\`\`
`;

async function withOracleScenario<T>(
  tmpDir: string,
  name: string,
  cfg: {
    branch: string;
    initialCommit: { file: string; content: string; message: string };
    bareRemote?: boolean;
    mergeSha?: string;
    spec: Record<string, unknown>;
    oracleA: string;
    oracleB?: string;
    genA: string;
    genB?: string;
    onReview?: (msg: string) => void;
    onOther?: (title: string, msg: string) => unknown;
  },
  fn: (s: PipelineScenario) => Promise<T>,
): Promise<T> {
  let ref: PipelineScenario | undefined;
  return withPipelineScenario(
    tmpDir,
    name,
    {
      bareRemote: cfg.bareRemote,
      branch: cfg.branch,
      initialCommit: cfg.initialCommit,
      mergeSha: cfg.mergeSha,
      fakeT3: {
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          const handled = cfg.onOther?.(title, msg);
          if (handled !== undefined) return handled;
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            const isA = title.includes("key_writer_a");
            return msg.includes("Phase 4b: Executable Oracle")
              ? { language: "python3", oracle_source: isA ? cfg.oracleA : (cfg.oracleB ?? cfg.oracleA), input_gen_source: isA ? cfg.genA : (cfg.genB ?? cfg.genA), reason: isA ? "init A" : "init B" }
              : cfg.spec;
          }
          cfg.onReview?.(msg);
          return approveReviewOut(ref!.baseSha, ref!.headSha);
        },
      },
    },
    async (s) => {
      ref = s;
      return fn(s);
    },
  );
}

// ── Test Suites ─────────────────────────────────────────────────────────────

describe("pipeline key stage, grading, oracle arbitration, and shared-brief/request-file wiring", () => {
  let tmpDir: string;
  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-pipeline-grade-key-"));
  });
  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("zero-flag auto-derived grading and CLI overrides", () => {

    test("R-P21: a failed oracle grade gives the builder each failed rule's public fixtures with expected and actual output", async () => {
      const mergeSha = "e".repeat(40);
      const fixHeads: string[] = [];
      const correctShimPy = pyCasesScript("int(c['input']['n']) * 2");
      // Wrong for n >= 3: right on public fixture {"n": 1}, wrong on {"n": 4} and on the hidden draw's n = 5.
      const buggyShimPy = pyCasesScript("int(c['input']['n']) * (2 if int(c['input']['n']) < 3 else 3)");
      const makeGenPy = (n: number) =>
        pyInputGenScript([{ layer: "core", rule: "R-DOUBLE", input: { n } }, { layer: "core", rule: "R-ZERO", input: { n: 0 } }]);

      await withOracleScenario(
        tmpDir,
        "rp21-fixture-feedback",
        {
          bareRemote: true,
          branch: "feat/rp21-fixture-feedback",
          initialCommit: { file: "app.py", content: "def double_value(n):\n    return n * 2\n", message: "initial impl without shim" },
          spec: makeContractSpec(
            "double_value", "double_value(n: int) -> int", "integer n", "integer 2*n", ["R-DOUBLE", "R-ZERO"],
            [
              { layer: "core", rule: "R-DOUBLE", input_json: '{"n": 4}' },
              { layer: "core", rule: "R-DOUBLE", input_json: '{"n": 1}' },
              { layer: "core", rule: "R-ZERO", input_json: '{"n": 0}' },
            ],
            "Deterministic double_value contract.",
          ),
          oracleA: pyCasesScript("int(c['input']['n']) * 2"),
          genA: makeGenPy(2),
          genB: makeGenPy(5),
        },
        async (s) => {
          // Grades with the real oracles and runner; a rule fails when the runner's value differs on any drawn case.
          const keytoolPath = writeExecScript(
            join(s.caseDir, "grading-keytool.py"),
            `#!/usr/bin/env python3
import hashlib, json, os, shlex, subprocess, sys
args = sys.argv[1:]
get_one = lambda f: args[args.index(f) + 1]
oracle_a, oracle_b, runner, input_gen = get_one("--oracle-a"), get_one("--oracle-b"), get_one("--runner"), get_one("--input-gen")
repo, commit_sha, attempt = get_one("--repo"), get_one("--commit-sha"), int(get_one("--attempt"))
gen_proc = subprocess.run([*shlex.split(input_gen), "--seed", f"seed-{commit_sha[:8]}", "--attempt", str(attempt)], capture_output=True, text=True)
cases = json.loads(gen_proc.stdout)["cases"]
payload = json.dumps({"cases": [{"layer": c["layer"], "input": c["input"]} for c in cases]})
def run_cmd(cmd_str):
    p = subprocess.run(shlex.split(cmd_str), input=payload, capture_output=True, text=True, cwd=repo)
    assert p.returncode == 0, p.stderr
    return json.loads(p.stdout)["results"]
want, got = run_cmd(oracle_a), run_cmd(runner)
assert want == run_cmd(oracle_b)
failing = sorted({c["rule"] for c, g, w in zip(cases, got, want) if g != w})
receipt = {"accepted": not failing, "commit_sha": commit_sha, "attempt": attempt, "inputs_sha256": hashlib.sha256(payload.encode()).hexdigest(), "key_sha256": hashlib.sha256(f"{oracle_a}:{oracle_b}".encode()).hexdigest(), "failing_rules": failing, "canary_leaked": False}
if "--receipt-out" in args:
    out_p = get_one("--receipt-out"); os.makedirs(os.path.dirname(out_p), exist_ok=True); open(out_p, "w").write(json.dumps(receipt))
print(json.dumps(receipt))
`,
          );
          const { gh, env: fakeEnv, gateRecorder } = makeGateHarness(s, {
            prNumber: 92, branch: "feat/rp21-fixture-feedback", mergeSha, keytoolPath, strictMergeArgs: false, requiredStatusCheck: "ci",
          });
          const init = s.initRun({
            requestBytes: Buffer.from("Implement double_value(n) returning 2*n (R-DOUBLE) and 0 for 0 (R-ZERO).\n", "utf8"),
            proofCommands: ["python3 -B -c 'import app; assert app.double_value(3) == 6'"],
            mode: "full",
          });

          const seenFixFeedback: string[] = [];
          const prClient = new GhPrClient({ ghBin: gh.fakeGhPath });
          const finalState = await s.run({
            env: fakeEnv, prClient, gatePath: REAL_GATE_PATH, gateRecorder,
            pushBranch: undefined, proofRunner: undefined, sweepRunner: undefined,
            mergeRunner: new GateMergeRunner({
              prClient, gatePath: REAL_GATE_PATH,
              execCmd: (cmd, cwd) => {
                const p = Bun.spawnSync([...cmd], { cwd, env: fakeEnv, stdout: "pipe", stderr: "pipe" });
                return { exitCode: p.exitCode, stdout: p.stdout.toString("utf8"), stderr: p.stderr.toString("utf8") };
              },
            }),
            buildRunner: () => ({ headSha: s.headSha, branch: "feat/rp21-fixture-feedback", baseBranch: "main" }),
            fixRunner: (ctx) => {
              seenFixFeedback.push(ctx.feedback);
              expect(ctx.stage).toBe("grade");
              // First fix adds a shim that is wrong for larger n; the second, after grade feedback, corrects it.
              mkdirSync(join(s.repoDir, "scripts"), { recursive: true });
              const head =
                fixHeads.length === 0
                  ? s.commit("scripts/grade_runner.py", buggyShimPy, "add tracked runner shim")
                  : s.commit("scripts/grade_runner.py", correctShimPy, "fix double for larger n");
              fixHeads.push(head);
              gh.updateDb({ headSha: head });
              return { headSha: head, gradeRunner: { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] } };
            },
            ciPollIntervalMs: 1,
          });

          expect(finalState.status).toBe("completed");
          expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
          expect(fixHeads).toHaveLength(2);
          // The grade failure on the first shim reaches the builder with the failed rule's public fixtures only:
          // the agreed expected output and the runner's, for a differing and a matching fixture. The R-ZERO
          // fixture and the hidden draw (n = 2, 0, 5) are not shown.
          expect(seenFixFeedback).toEqual([
            "Builder did not report a structured grade_runner descriptor for locked entry point 'double_value' (function). Commit a tracked runner shim and submit grade_runner via t3_submit_output.",
            [
              `Answer-key grade failed on commit ${fixHeads[0]}. Failed rule IDs: R-DOUBLE.`,
              "",
              "Public fixtures for the failed rule(s): the output every oracle agrees on, and what your runner returned. Make your code and runner return exactly the expected output for these, and for every hidden input of the same rules:",
              '- [R-DOUBLE] input {"n": 4}: expected 8; your runner returned 12 (differs)',
              '- [R-DOUBLE] input {"n": 1}: expected 2; your runner returned 2 (matches)',
            ].join("\n"),
          ]);
          // The same feedback is journaled with the failed grade, so a resume or limit extension replays it.
          const failedGrade = replayJournal(join(s.stateDir, "runs", init.runId, "journal.jsonl")).state.grades.find(
            (g) => g.status === "failed" && g.headSha === fixHeads[0],
          );
          expect(failedGrade?.reason).toBe(seenFixFeedback[1]);
        },
      );
    });

    test("R-P22: oracle_copy_detected reaches the builder as itself (flagged file + oracle) and is journaled as that outcome, not as every rule failing", async () => {
      const mergeSha = "e".repeat(40);
      const fixHeads: string[] = [];
      const ownShimPy = pyCasesScript("int(c['input']['n']) * 2");
      const copiedShimPy = `# COPIED_LOGIC\n${ownShimPy}`;
      const makeGenPy = (n: number) =>
        pyInputGenScript([{ layer: "core", rule: "R-DOUBLE", input: { n } }, { layer: "core", rule: "R-ZERO", input: { n: 0 } }]);

      await withOracleScenario(
        tmpDir,
        "rp22-copy-feedback",
        {
          bareRemote: true,
          branch: "feat/rp22-copy-feedback",
          initialCommit: { file: "app.py", content: "def double_value(n):\n    return n * 2\n", message: "initial impl without shim" },
          spec: makeContractSpec(
            "double_value", "double_value(n: int) -> int", "integer n", "integer 2*n", ["R-DOUBLE", "R-ZERO"],
            [{ layer: "core", rule: "R-DOUBLE", input_json: '{"n": 4}' }, { layer: "core", rule: "R-ZERO", input_json: '{"n": 0}' }],
            "Deterministic double_value contract.",
          ),
          oracleA: pyCasesScript("int(c['input']['n']) * 2"),
          genA: makeGenPy(2),
          genB: makeGenPy(5),
        },
        async (s) => {
          // Behaves like keytool's oracle-grade: a runner file carrying the COPIED_LOGIC marker is flagged by the copy
          // check, which scores nothing and lists every rule as failing; otherwise it grades normally.
          const keytoolPath = writeExecScript(
            join(s.caseDir, "copy-keytool.py"),
            `#!/usr/bin/env python3
import hashlib, json, os, shlex, subprocess, sys
args = sys.argv[1:]
get_one = lambda f: args[args.index(f) + 1]
runner, repo, commit_sha, attempt = get_one("--runner"), get_one("--repo"), get_one("--commit-sha"), int(get_one("--attempt"))
oracle_files = args[args.index("--oracle-files") + 1:] if "--oracle-files" in args else []
oracle_files = [f for f in oracle_files[: next((i for i, a in enumerate(oracle_files) if a.startswith("--")), len(oracle_files))]]
runner_file = os.path.join(repo, shlex.split(runner)[-1])
copied = "COPIED_LOGIC" in open(runner_file).read()
receipt = {"accepted": not copied, "commit_sha": commit_sha, "attempt": attempt, "inputs_sha256": "a" * 64, "key_sha256": "b" * 64, "canary_leaked": False,
           "status": "oracle_copy_detected" if copied else "ok",
           "failing_rules": ["R-DOUBLE", "R-ZERO"] if copied else [],
           "copy_check": {"flagged": copied, "exact_limit": 16, "norm_limit": 28, "checked_pairs": 2, "matches": [
               {"candidate": runner_file, "oracle": oracle_files[0], "exact_run": 20, "norm_run": 20, "norm_punct": 10, "forbidden_hits": [], "flagged": copied},
               {"candidate": runner_file, "oracle": oracle_files[1], "exact_run": 0, "norm_run": 0, "norm_punct": 0, "forbidden_hits": [], "flagged": False}]}}
if "--receipt-out" in args:
    out_p = get_one("--receipt-out"); os.makedirs(os.path.dirname(out_p), exist_ok=True); open(out_p, "w").write(json.dumps(receipt))
print(json.dumps(receipt))
sys.exit(0 if not copied else 1)
`,
          );
          const { gh, env: fakeEnv, gateRecorder } = makeGateHarness(s, {
            prNumber: 93, branch: "feat/rp22-copy-feedback", mergeSha, keytoolPath, strictMergeArgs: false, requiredStatusCheck: "ci",
          });
          const init = s.initRun({
            requestBytes: Buffer.from("Implement double_value(n) returning 2*n (R-DOUBLE) and 0 for 0 (R-ZERO).\n", "utf8"),
            proofCommands: ["python3 -B -c 'import app; assert app.double_value(3) == 6'"],
            mode: "full",
          });

          const seenFixFeedback: string[] = [];
          const prClient = new GhPrClient({ ghBin: gh.fakeGhPath });
          const finalState = await s.run({
            env: fakeEnv, prClient, gatePath: REAL_GATE_PATH, gateRecorder,
            pushBranch: undefined, proofRunner: undefined, sweepRunner: undefined,
            mergeRunner: new GateMergeRunner({
              prClient, gatePath: REAL_GATE_PATH,
              execCmd: (cmd, cwd) => {
                const p = Bun.spawnSync([...cmd], { cwd, env: fakeEnv, stdout: "pipe", stderr: "pipe" });
                return { exitCode: p.exitCode, stdout: p.stdout.toString("utf8"), stderr: p.stderr.toString("utf8") };
              },
            }),
            buildRunner: () => ({ headSha: s.headSha, branch: "feat/rp22-copy-feedback", baseBranch: "main" }),
            fixRunner: (ctx) => {
              seenFixFeedback.push(ctx.feedback);
              expect(ctx.stage).toBe("grade");
              mkdirSync(join(s.repoDir, "scripts"), { recursive: true });
              const head =
                fixHeads.length === 0
                  ? s.commit("scripts/grade_runner.py", copiedShimPy, "add runner shim")
                  : s.commit("scripts/grade_runner.py", ownShimPy, "rewrite runner logic");
              fixHeads.push(head);
              gh.updateDb({ headSha: head });
              return { headSha: head, gradeRunner: { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] } };
            },
            ciPollIntervalMs: 1,
          });

          expect(finalState.status).toBe("completed");
          expect(fixHeads).toHaveLength(2);
          expect(seenFixFeedback[1]).toBe(
            [
              `Answer-key grade failed on commit ${fixHeads[0]}: oracle_copy_detected. No rule was scored; this is a copy flag, not a rule failure.`,
              "The copy check found code in your commit that matches a hidden oracle:",
              "- `scripts/grade_runner.py` matches oracle `oracle_a.py` (longest exact run 20 tokens, longest renamed-identifier run 20 tokens)",
              "Rewrite your own logic in the flagged file(s). The runner-protocol frame from your brief is shared, so its lines never count as copying; everything beyond the frame must be your own code.",
            ].join("\n"),
          );
          const failedGrade = replayJournal(join(s.stateDir, "runs", init.runId, "journal.jsonl")).state.grades.find(
            (g) => g.status === "failed" && g.headSha === fixHeads[0],
          );
          expect(failedGrade?.failedRuleIds).toEqual(["oracle_copy_detected"]);
          expect(failedGrade?.copyMatches).toEqual([
            { candidate: "scripts/grade_runner.py", oracle: "oracle_a.py", exactRun: 20, normRun: 20 },
          ]);
          expect(failedGrade?.reason).toBe(seenFixFeedback[1]);
        },
      );
    }, 30_000);
  });

  describe("grade-time oracle disagreement repair and arbitration", () => {
  });

  describe("--request-file and shared-brief.md (--shared-file) wiring", () => {
    test("driver and gate pass --request-file <runPaths.requestPath> to keytool.py oracle-grade and gate enforces mode/skip guards", async () => {
      const runnerScript = pyCasesScript("c['input']['x'] * 2");
      await withOracleScenario(
        tmpDir,
        "rp8-request-file-wiring",
        {
          branch: "feat/rp8-request-file",
          initialCommit: { file: "runner.py", content: runnerScript, message: "add runner" },
          mergeSha: "d".repeat(40),
          spec: makeContractSpec("double_x", "double_x(x: int) -> int", '{"x": int}', "int", ["R1"], [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 2 }) }]),
          oracleA: runnerScript,
          genA: pyInputGenScript([{ layer: "unit", rule: "R1", input: { x: 3 } }]),
        },
        async (s) => {
          const keytoolLogPath = join(s.caseDir, "keytool_req_calls.jsonl");
          const fakeKeytoolPath = writeLoggingKeytool(join(s.caseDir, "fake_keytool_req.py"), keytoolLogPath, { drawSeed: "seed-rp8" });
          const { env: fakeGateEnv, gateRecorder } = makeGateHarness(s, { prNumber: 1, branch: "feat/rp8-request-file", mergeSha: "d".repeat(40), keytoolPath: fakeKeytoolPath });
          const requestBody = "Double integer x cleanly.\n";
          const init = s.initRun({ requestBytes: Buffer.from(requestBody, "utf8"), mode: "full" });
          const done = await s.run({
            env: fakeGateEnv, gateRecorder, oracleCrossCheckSeeds: 1,
            buildRunner: () => pyRunnerBuild(s.headSha, "feat/rp8-request-file"),
            proofRunner: passingProofRunner(["true"], "proof ok"),
          });
          expect(done.status).toBe("completed");
          expect(done.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);

          const calls = readJsonl<{ subcommand: string; request_file: string }>(keytoolLogPath);
          expect(calls).toEqual([
            { subcommand: "oracle-grade", request_file: init.runPaths.requestPath },
            { subcommand: "oracle-grade", request_file: init.runPaths.requestPath },
          ]);
          expect(readFileSync(calls[0]!.request_file, "utf8")).toBe(requestBody);

          for (const badReqVal of [init.runPaths.requestPath, ""]) {
            const legacyRes = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--key", "missing.json", "--runner", "true", "--request-file", badReqVal]);
            expect(legacyRes.exitCode).toBe(2);
            expect(legacyRes.stderr.toString("utf8").trim()).toBe("gate: --request-file is only valid with --grade-mode oracle-grade");
          }
          const emptyOracleModeRes = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--grade-mode", "oracle-grade", "--request-file", ""]);
          expect(emptyOracleModeRes.exitCode).toBe(2);
          expect(emptyOracleModeRes.stderr.toString("utf8").trim()).toBe("gate: --request-file must be non-empty");
          for (const skipVal of ["no contract", ""]) {
            const skipConflictRes = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--skip-reason", skipVal, "--request-file", ""]);
            expect(skipConflictRes.exitCode).toBe(2);
            expect(skipConflictRes.stderr.toString("utf8").trim()).toBe("gate: pass either --skip-reason or grading flags, not both");
          }
        },
      );
    });

    test("legacy resume (pre-build upgrade and post-build missing-brief fallback) omits the newer reference protocol snippet", async () => {
      const expectedLegacyBriefText = buildExpectedIncXSharedBrief(false);
      for (const scenario of ["pre-build-upgrade", "post-build-missing-brief"] as const) {
        await withOracleScenario(
          tmpDir,
          `batch2-legacy-shared-brief-${scenario}`,
          {
            branch: `feat/batch2-legacy-${scenario}`,
            initialCommit: { file: "runner.py", content: INC_X_RUNNER, message: "add runner" },
            mergeSha: "e".repeat(40),
            spec: INC_X_SPEC, oracleA: INC_X_RUNNER, genA: INC_X_GEN,
          },
          async (s) => {
            const fakeKeytoolPath = writeLoggingKeytool(join(s.caseDir, "fake_keytool_legacy.py"), null, { drawSeed: "seed-leg" });
            const init = s.initRun({ requestBytes: Buffer.from("Increment integer x by one.\n", "utf8"), mode: "full" });
            const sharedBriefPath = join(init.runPaths.runDir, "shared-brief.md");
            const done = await s.run({
              env: { ...process.env, TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath },
              buildRunner: () => {
                if (scenario === "post-build-missing-brief") rmSync(sharedBriefPath, { force: true });
                return pyRunnerBuild(s.headSha, `feat/batch2-legacy-${scenario}`);
              },
              onCheckpoint: (point) => {
                if (scenario === "pre-build-upgrade" && point === "before_stage:build") {
                  const briefsDir = join(init.runPaths.runDir, "briefs");
                  for (const name of ["key-writer-a-oracle-", "key-writer-b-oracle-"]) {
                    const p = join(briefsDir, `${name}${s.baseSha.slice(0, 12)}.md`);
                    if (existsSync(p)) writeFileSync(p, readFileSync(p, "utf8").split("Reference runner JSON I/O envelope")[0]!, { mode: 0o600 });
                  }
                }
              },
              proofRunner: passingProofRunner(["true"], "proof ok"),
              gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
              oracleCrossCheckSeeds: 1,
            });
            expect(done.status).toBe("completed");
            expect(existsSync(sharedBriefPath)).toBe(true);
            expect(getFileModeOctal(sharedBriefPath)).toBe(0o600);
            expect(readFileSync(sharedBriefPath, "utf8")).toBe(expectedLegacyBriefText);
          },
        );
      }
    });
  });
});
