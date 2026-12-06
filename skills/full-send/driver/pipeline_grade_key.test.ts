import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_PROTOCOL_FRAME_PY } from "./brief.ts";
import { KeytoolGrader } from "./grader.ts";
import {  parseJournalFile, replayJournal, } from "./journal.ts";
import { loadLockFile } from "./lock.ts";
import { prepareDetachedResume, ShellGateRecorder } from "./pipeline.ts";
import { GateMergeRunner, GhPrClient } from "./pr.ts";
import { computeOracleDisagreementId, runnerDescriptorToExecArgv, validateRunnerDescriptor } from "./schemas.ts";
import { getFileModeOctal } from "./t3.ts";
import {
  approveReviewOut,
  commitFile,
  initGitRepo,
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

// R-P22: an oracle-grade runner is never written in the oracles' language (Python here), so builder runners are Node.
const nodeCasesScript = (valueExpr: string, header = ""): string =>
  `${header ? `${header}\n` : ""}import { readFileSync } from "node:fs";\nconst cases = JSON.parse(readFileSync(0, "utf8")).cases;\nconsole.log(JSON.stringify({ status: "ok", results: cases.map((c) => ({ ok: true, value: ${valueExpr} })) }));\n`;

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
const INC_X_RUNNER_MJS = nodeCasesScript("c.input.x + 1");
const INC_X_GEN = pyInputGenScript([{ layer: "unit", rule: "R1", input: { x: 5 } }]);
const INC_X_SPEC = makeContractSpec("inc_x", "inc_x(x: int) -> int", '{"x": int}', "int", ["R1"], [
  { layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 4 }) },
]);

const nodeRunnerBuild = (headSha: string, branch: string) => ({
  headSha,
  branch,
  baseBranch: "main",
  gradeRunner: { runtime: "node" as const, entry: "runner.mjs", argv: ["runner.mjs"] },
});

function writeLoggingKeytool(path: string, logPath: string | null, opts: { drawSeed: string; logSharedFiles?: boolean }): string {
  const logLine = !logPath
    ? ""
    : opts.logSharedFiles
      ? `shared = [args[i+1] for i, a in enumerate(args) if a == '--shared-file' and i+1 < len(args)]\nopen(${JSON.stringify(logPath)}, 'a').write(json.dumps({'subcommand': args[0] if args else '', 'request_file': get_one('--request-file'), 'shared_files': shared}) + '\\n')\n`
      : `open(${JSON.stringify(logPath)}, 'a').write(json.dumps({'subcommand': args[0] if args else '', 'request_file': get_one('--request-file')}) + '\\n')\n`;
  return writeExecScript(
    path,
    `import hashlib, json, shlex, subprocess, sys
args = sys.argv[1:]
get_one = lambda f: args[args.index(f) + 1] if f in args else ''
sha = get_one('--commit-sha')
seed = get_one('--seed') or ${JSON.stringify(opts.drawSeed)}
attempt = int(get_one('--attempt') or '1')
input_gen = get_one('--input-gen')
if input_gen:
    gp = subprocess.run([*shlex.split(input_gen), '--seed', seed, '--attempt', str(attempt)], capture_output=True, text=True, check=True)
    raw = json.loads(gp.stdout)
    cases = raw if isinstance(raw, list) else raw['cases']
    canon = lambda obj: json.dumps(obj, sort_keys=True, separators=(',', ':'))
    inputs_sha = hashlib.sha256(canon(sorted([(c['layer'], c['rule'], canon(c['input'])) for c in cases])).encode()).hexdigest()
else:
    inputs_sha = 'a' * 64
${logLine}print(json.dumps({'accepted': True, 'commit_sha': sha, 'inputs_sha256': inputs_sha, 'key_sha256': 'b' * 64, 'draw_seed': seed, 'failing_rules': [], 'canary_leaked': False}))
`,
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

function extractFlagList(argv: ReadonlyArray<string>, flag: string): string[] {
  const start = argv.indexOf(flag);
  if (start === -1) return [];
  const vals: string[] = [];
  for (let i = start + 1; i < argv.length && !argv[i]!.startsWith("--"); i += 1) vals.push(argv[i]!);
  return vals;
}

const REFERENCE_ENVELOPE_SNIPPET = `\nReference runner JSON I/O envelope (stdin -> stdout): the driver's canonical runner-protocol frame, given to the builder and to both oracle authors.
Oracle authors: build your Python oracle on this frame and keep its lines as written: define \`evaluate_case(layer, case_input)\` above \`main()\` with your own logic.
Builder: write your runner in the product's own language or as a Node script, never in Python. The hidden oracles are Python programs on this frame; a Python runner is rejected before grading.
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
      const correctShimMjs = nodeCasesScript("Number(c.input.n) * 2");
      // Wrong for n >= 3: right on public fixture {"n": 1}, wrong on {"n": 4} and on the hidden draw's n = 5.
      const buggyShimMjs = nodeCasesScript("Number(c.input.n) * (Number(c.input.n) < 3 ? 2 : 3)");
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
gen_seed = args[args.index("--seed") + 1] if "--seed" in args else f"seed-{commit_sha[:8]}"
gen_proc = subprocess.run([*shlex.split(input_gen), "--seed", gen_seed, "--attempt", str(attempt)], capture_output=True, text=True)
cases = json.loads(gen_proc.stdout)["cases"]
canon = lambda obj: json.dumps(obj, sort_keys=True, separators=(",", ":"))
inputs_sha = hashlib.sha256(canon(sorted([(c["layer"], c["rule"], canon(c["input"])) for c in cases])).encode()).hexdigest()
payload = json.dumps({"cases": [{"layer": c["layer"], "input": c["input"]} for c in cases]})
def run_cmd(cmd_str):
    p = subprocess.run(shlex.split(cmd_str), input=payload, capture_output=True, text=True, cwd=repo)
    assert p.returncode == 0, p.stderr
    return json.loads(p.stdout)["results"]
want, got = run_cmd(oracle_a), run_cmd(runner)
assert want == run_cmd(oracle_b)
failing = sorted({c["rule"] for c, g, w in zip(cases, got, want) if g != w})
receipt = {"accepted": not failing, "commit_sha": commit_sha, "attempt": attempt, "draw_seed": gen_seed, "inputs_sha256": inputs_sha, "key_sha256": hashlib.sha256(f"{oracle_a}:{oracle_b}".encode()).hexdigest(), "failing_rules": failing, "canary_leaked": False}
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
                  ? s.commit("scripts/grade_runner.mjs", buggyShimMjs, "add tracked runner shim")
                  : s.commit("scripts/grade_runner.mjs", correctShimMjs, "fix double for larger n");
              fixHeads.push(head);
              gh.updateDb({ headSha: head });
              return { headSha: head, gradeRunner: { runtime: "node", entry: "scripts/grade_runner.mjs", argv: ["scripts/grade_runner.mjs"] } };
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
    }, 30_000);

    test("R-P22: oracle_copy_detected reaches the builder as itself (flagged file + oracle) and is journaled as that outcome, not as every rule failing", async () => {
      const mergeSha = "e".repeat(40);
      const fixHeads: string[] = [];
      const ownShimMjs = nodeCasesScript("Number(c.input.n) * 2");
      const copiedShimMjs = `// COPIED_LOGIC\n${ownShimMjs}`;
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
seed = args[args.index("--seed") + 1] if "--seed" in args else f"seed-copy-{commit_sha[:8]}"
gen_proc = subprocess.run([*shlex.split(get_one("--input-gen")), "--seed", seed, "--attempt", str(attempt)], capture_output=True, text=True, check=True)
drawn = json.loads(gen_proc.stdout)
cases = drawn if isinstance(drawn, list) else drawn["cases"]
canon = lambda obj: json.dumps(obj, sort_keys=True, separators=(",", ":"))
inputs_sha = hashlib.sha256(canon(sorted([(c["layer"], c["rule"], canon(c["input"])) for c in cases])).encode()).hexdigest()
oracle_files = args[args.index("--oracle-files") + 1:] if "--oracle-files" in args else []
oracle_files = [f for f in oracle_files[: next((i for i, a in enumerate(oracle_files) if a.startswith("--")), len(oracle_files))]]
runner_file = os.path.join(repo, shlex.split(runner)[-1])
copied = "COPIED_LOGIC" in open(runner_file).read()
receipt = {"accepted": not copied, "commit_sha": commit_sha, "attempt": attempt, "draw_seed": seed, "inputs_sha256": inputs_sha, "key_sha256": "b" * 64, "canary_leaked": False,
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
                  ? s.commit("scripts/grade_runner.mjs", copiedShimMjs, "add runner shim")
                  : s.commit("scripts/grade_runner.mjs", ownShimMjs, "rewrite runner logic");
              fixHeads.push(head);
              gh.updateDb({ headSha: head });
              return { headSha: head, gradeRunner: { runtime: "node", entry: "scripts/grade_runner.mjs", argv: ["scripts/grade_runner.mjs"] } };
            },
            ciPollIntervalMs: 1,
          });

          expect(finalState.status).toBe("completed");
          expect(fixHeads).toHaveLength(2);
          expect(seenFixFeedback[1]).toBe(
            [
              `Answer-key grade failed on commit ${fixHeads[0]}: oracle_copy_detected. No rule was scored; this is a copy flag, not a rule failure.`,
              "The copy check found code in your commit that matches a hidden oracle:",
              "- `scripts/grade_runner.mjs` matches oracle `oracle_a.py` (longest exact run 20 tokens, longest renamed-identifier run 20 tokens)",
              "Rewrite your own logic in the flagged file(s). The runner-protocol frame from your brief is shared, so its lines never count as copying; everything beyond the frame must be your own code.",
            ].join("\n"),
          );
          const failedGrade = replayJournal(join(s.stateDir, "runs", init.runId, "journal.jsonl")).state.grades.find(
            (g) => g.status === "failed" && g.headSha === fixHeads[0],
          );
          expect(failedGrade?.failedRuleIds).toEqual(["oracle_copy_detected"]);
          expect(failedGrade?.copyMatches).toEqual([
            { candidate: "scripts/grade_runner.mjs", oracle: "oracle_a.py", exactRun: 20, normRun: 20 },
          ]);
          expect(failedGrade?.reason).toBe(seenFixFeedback[1]);
        },
      );
    }, 30_000);

    test("R-P22: an oracle-grade Python runner is refused as runner_shim_invalid before keytool runs; a Node runner grades, and a non-runner .py file still reaches the copy check", async () => {
      const mergeSha = "e".repeat(40);
      const fixHeads: string[] = [];
      const pyShim = pyCasesScript("int(c['input']['n']) * 2");
      const mjsShim = nodeCasesScript("Number(c.input.n) * 2");
      const makeGenPy = (n: number) =>
        pyInputGenScript([{ layer: "core", rule: "R-DOUBLE", input: { n } }, { layer: "core", rule: "R-ZERO", input: { n: 0 } }]);

      await withOracleScenario(
        tmpDir,
        "rp22-runner-language",
        {
          bareRemote: true,
          branch: "feat/rp22-runner-language",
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
          const keytoolLog = join(s.caseDir, "keytool-calls.jsonl");
          const keytoolPath = writeExecScript(
            join(s.caseDir, "logging-keytool.py"),
            `#!/usr/bin/env python3
import hashlib, json, os, shlex, subprocess, sys
args = sys.argv[1:]
get_one = lambda f: args[args.index(f) + 1]
def flag_list(f):
    if f not in args: return []
    rest = args[args.index(f) + 1:]
    return rest[: next((i for i, a in enumerate(rest) if a.startswith("--")), len(rest))]
commit_sha, attempt = get_one("--commit-sha"), int(get_one("--attempt"))
seed = get_one("--seed") if "--seed" in args else f"seed-lang-{commit_sha[:8]}"
open(${JSON.stringify(keytoolLog)}, "a").write(json.dumps({"commit_sha": commit_sha, "runner": get_one("--runner"), "candidate_files": flag_list("--candidate-files")}) + "\\n")
gen_proc = subprocess.run([*shlex.split(get_one("--input-gen")), "--seed", seed, "--attempt", str(attempt)], capture_output=True, text=True, check=True)
drawn = json.loads(gen_proc.stdout)
cases = drawn if isinstance(drawn, list) else drawn["cases"]
canon = lambda obj: json.dumps(obj, sort_keys=True, separators=(",", ":"))
inputs_sha = hashlib.sha256(canon(sorted([(c["layer"], c["rule"], canon(c["input"])) for c in cases])).encode()).hexdigest()
receipt = {"accepted": True, "commit_sha": commit_sha, "attempt": attempt, "draw_seed": seed, "inputs_sha256": inputs_sha, "key_sha256": "b" * 64, "canary_leaked": False, "status": "ok", "failing_rules": []}
if "--receipt-out" in args:
    out_p = get_one("--receipt-out"); os.makedirs(os.path.dirname(out_p), exist_ok=True); open(out_p, "w").write(json.dumps(receipt))
print(json.dumps(receipt))
`,
          );
          const { gh, env: fakeEnv, gateRecorder } = makeGateHarness(s, {
            prNumber: 94, branch: "feat/rp22-runner-language", mergeSha, keytoolPath, strictMergeArgs: false, requiredStatusCheck: "ci",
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
            buildRunner: () => ({ headSha: s.headSha, branch: "feat/rp22-runner-language", baseBranch: "main" }),
            fixRunner: (ctx) => {
              seenFixFeedback.push(ctx.feedback);
              expect(ctx.stage).toBe("grade");
              mkdirSync(join(s.repoDir, "scripts"), { recursive: true });
              if (fixHeads.length === 0) {
                const head = s.commit("scripts/grade_runner.py", pyShim, "add python runner shim");
                fixHeads.push(head);
                gh.updateDb({ headSha: head });
                return { headSha: head, gradeRunner: { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] } };
              }
              // The Node runner replaces the Python one; a non-runner Python helper is added in the same diff.
              s.commit("scripts/grade_runner.mjs", mjsShim, "rewrite runner shim in node");
              Bun.spawnSync(["git", "rm", "-q", "scripts/grade_runner.py"], { cwd: s.repoDir });
              const head = s.commit("helper.py", "def triple(n):\n    return n * 3\n", "drop python runner, add helper");
              fixHeads.push(head);
              gh.updateDb({ headSha: head });
              return { headSha: head, gradeRunner: { runtime: "node", entry: "scripts/grade_runner.mjs", argv: ["scripts/grade_runner.mjs"] } };
            },
            ciPollIntervalMs: 1,
          });

          expect(finalState.status).toBe("completed");
          expect(fixHeads).toHaveLength(2);
          const shimFeedback = seenFixFeedback[1] ?? "";
          expect(shimFeedback).toContain(`Candidate runner shim verification failed on commit ${fixHeads[0]!.slice(0, 12)}`);
          expect(shimFeedback).toContain("'scripts/grade_runner.py' is written in the hidden oracles' language (.py)");
          const pyGrade = replayJournal(join(s.stateDir, "runs", init.runId, "journal.jsonl")).state.grades.find(
            (g) => g.headSha === fixHeads[0],
          );
          expect(pyGrade?.status).toBe("failed");
          expect(pyGrade?.failedRuleIds).toEqual(["runner_shim_invalid"]);
          // keytool never ran on the Python runner's commit; it ran only on the Node runner's commit (the driver's
          // grade and the gate's own check).
          const calls = readJsonl<{ commit_sha: string; runner: string; candidate_files: string[] }>(keytoolLog);
          expect([...new Set(calls.map((c) => c.commit_sha))]).toEqual([fixHeads[1]]);
          expect(calls[0]!.runner).toBe("node scripts/grade_runner.mjs");
          // The rule refuses the runner only: the non-runner .py file in the diff still goes to the copy check.
          expect(calls[0]!.candidate_files).toContain("helper.py");
          expect(calls[0]!.candidate_files).toContain("scripts/grade_runner.mjs");
        },
      );
    }, 30_000);

    test("runner descriptor validation enforces entry binding, flag allowlist, Swift Package.swift, and python3 -u", () => {
      const s1Errors: string[] = [];
      validateRunnerDescriptor({ runtime: "python3", entry: "README.md", argv: ["scripts/actual_runner.py"] }, "runner", s1Errors);
      expect(s1Errors.join("; ")).toContain("must equal runner.entry");

      const unsupportedFlagErrors: string[] = [];
      validateRunnerDescriptor({ runtime: "python3", entry: "scripts/grade_runner.py", argv: ["-W", "ignore", "scripts/grade_runner.py"] }, "runner", unsupportedFlagErrors);
      expect(unsupportedFlagErrors.join("; ")).toContain("unsupported leading flag '-W'");

      const swiftErrors: string[] = [];
      const swiftPkg = validateRunnerDescriptor({ runtime: "swift", entry: "Package.swift", argv: ["run", "GradeRunner"] }, "swiftPkg", swiftErrors);
      expect(swiftErrors).toEqual([]);
      expect(runnerDescriptorToExecArgv(swiftPkg!)).toEqual(["swift", "run", "--package-path", ".", "GradeRunner"]);

      const badSwiftErrors: string[] = [];
      validateRunnerDescriptor({ runtime: "swift", entry: "Package.swift", argv: ["run", "--package-path=other", "GradeRunner"] }, "swiftPkg", badSwiftErrors);
      expect(badSwiftErrors.join("; ")).toContain("--package-path must equal '.'");

      const pyFlagErrors: string[] = [];
      const pyUnbuffered = validateRunnerDescriptor({ runtime: "python3", entry: "scripts/grade_runner.py", argv: ["-u", "scripts/grade_runner.py"] }, "pyUnbuffered", pyFlagErrors);
      expect(pyFlagErrors).toEqual([]);
      expect(runnerDescriptorToExecArgv(pyUnbuffered!)).toEqual(["python3", "-u", "scripts/grade_runner.py"]);
    });

    test("KeytoolGrader keeps binary assets in --files while filtering --candidate-files to UTF-8 and forwarding --oracle-files", async () => {
      const caseDir = join(tmpDir, "s8-binary-files");
      const repoDir = join(caseDir, "repo");
      const baseSha = initGitRepo(repoDir);
      const headSha = commitFile(repoDir, "app.py", "def f(n): return n * 2\n", "impl");
      const overrideInputs = join(caseDir, "inputs.json");
      writeFileSync(overrideInputs, JSON.stringify({ cases: [{ layer: "core", rule: "R1", input: { n: 5 } }] }));
      writeFileSync(join(repoDir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]));

      let capturedBinaryArgs: ReadonlyArray<string> = [];
      const binGrader = new KeytoolGrader({
        mode: "oracle-grade", runnerCommand: "python3 scripts/grade_runner.py", inputsPath: overrideInputs,
        runCommand: (cmd) => {
          capturedBinaryArgs = cmd;
          return { exitCode: 0, stdout: JSON.stringify({ accepted: true, commit_sha: headSha, inputs_sha256: "e".repeat(64), failing_rules: [], canary_leaked: false }), stderr: "" };
        },
      });
      await binGrader.grade({
        runId: "s8-bin", repoRoot: repoDir, baseCommitSha: baseSha, headCommitSha: headSha, requestSha256: "1".repeat(64),
        oracles: [
          { id: "a", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "a".repeat(64), runnerCommand: ["python3", "oa.py"] },
          { id: "b", family: "google", provider: "antigravity", model: "gemini-4-neon", oracleSha256: "b".repeat(64), runnerCommand: ["python3", "ob.py"] },
        ],
        oracleFiles: ["/tmp/oa.py", "/tmp/ob.py"], trackedFiles: ["app.py", "icon.png"], attempt: 1,
      });
      expect(extractFlagList(capturedBinaryArgs, "--files")).toEqual(["app.py", "icon.png"]);
      expect(extractFlagList(capturedBinaryArgs, "--candidate-files")).toEqual(["app.py"]);
      expect(extractFlagList(capturedBinaryArgs, "--oracle-files")).toEqual(["/tmp/oa.py", "/tmp/ob.py"]);
    });
  });

  describe("grade-time oracle disagreement repair and arbitration", () => {
    test(
      "keytool.py exit 3 (DISAGREEMENTS) routes through 1 isolated author repair -> exact --seed replay -> third-family arbiter -> --resolutions replay, ambiguous stops resumably with --answer, and legacy gate guards reject --resolutions/--seed",
      async () => {
        const lock = loadLockFile().lock;
        const mergeSha = "e".repeat(40);
        const runnerScript = nodeCasesScript("c.input.x < 5 ? 'small' : 'A_REPAIRED_VAL'");
        const genSrc = pyInputGenScript([{ layer: "unit", rule: "R1", input: { x: 2 } }]);
        const oracleA = pyCasesScript("'small' if c['input']['x'] < 5 else 'A_GRADE_VAL'");
        const oracleB = pyCasesScript("'small' if c['input']['x'] < 5 else 'B_GRADE_VAL'");
        const repairedOracleA = pyCasesScript("'small' if c['input']['x'] < 5 else 'A_REPAIRED_VAL'", "# grade-repaired-a");
        const repairedOracleB = `# grade-repaired-b\n${oracleB}`;
        const makeDid = (expectedA: string) =>
          computeOracleDisagreementId({
            modelA: lock.roles.key_writer_a.model, modelB: lock.roles.key_writer_b.model,
            layer: "unit", input: { x: 99 }, ruleA: "R1", expectedA, ruleB: "R1", expectedB: "B_GRADE_VAL",
          });
        const initialDid = makeDid("A_GRADE_VAL");
        const repairedDid = makeDid("A_REPAIRED_VAL");
        expect(repairedDid).not.toBe(initialDid);

        const repairPromptsA: string[] = [];
        const repairPromptsB: string[] = [];
        const callTimeline: string[] = [];
        let arbiterCallCount = 0;
        let fixRunnerCalls = 0;
        let keytoolLogPath = "";

        await withOracleScenario(
          tmpDir,
          "fix-i-grade-exit3",
          {
            branch: "feat/fix-i-grade",
            initialCommit: { file: "runner.mjs", content: runnerScript, message: "add runner shim" },
            mergeSha,
            spec: makeContractSpec("classify", "classify(x: int) -> str", '{"x": int}', "str", ["R1"], [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 1 }) }]),
            oracleA, oracleB, genA: genSrc,
            onOther: (title, msg) => {
              if (title.includes("arbiter")) {
                arbiterCallCount += 1;
                const invCountNow = existsSync(keytoolLogPath) ? readJsonl(keytoolLogPath).length : 0;
                callTimeline.push(`arbiter_${arbiterCallCount}:after_keytool_${invCountNow}`);
                expect(msg).toContain(repairedDid);
                expect(msg).toContain("A_REPAIRED_VAL");
                expect(msg).not.toContain(initialDid);
                if (arbiterCallCount === 1) {
                  return { rulings: [{ id: repairedDid, choice: "ambiguous", reason: "Need owner ruling for x=99." }], summary: "Ambiguous at x=99." };
                }
                expect(msg).toContain("Owner Clarification (Authoritative)");
                expect(msg).toContain("Use A_REPAIRED_VAL for x >= 5");
                return { rulings: [{ id: repairedDid, choice: "pick_a", reason: "Owner clarified A_REPAIRED_VAL." }], summary: "Resolved to A per owner." };
              }
              if (msg.includes("Independent Oracle Cross-Check Repair")) {
                const isA = title.includes("key_writer_a");
                (isA ? repairPromptsA : repairPromptsB).push(msg);
                return { language: "python3", oracle_source: isA ? repairedOracleA : repairedOracleB, input_gen_source: genSrc, reason: isA ? "A stands" : "B stands" };
              }
              return undefined;
            },
          },
          async (s) => {
            keytoolLogPath = join(s.caseDir, "keytool_invocations.jsonl");
            const fakeKeytoolPath = writeExecScript(
              join(s.caseDir, "fake_keytool.py"),
              `import hashlib, json, shlex, subprocess, sys
args = sys.argv[1:]
get_one = lambda f: args[args.index(f) + 1] if f in args else ''
canon = lambda obj: json.dumps(obj, sort_keys=True, separators=(',', ':'))
oa, ob, ma, mb, sha = get_one('--oracle-a'), get_one('--oracle-b'), get_one('--model-a'), get_one('--model-b'), get_one('--commit-sha')
seed, res_path, attempt = get_one('--seed') or 'seed-grade-42', get_one('--resolutions'), int(get_one('--attempt') or '1')
resolutions = json.loads(open(res_path).read()) if res_path else {}
cases = [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 99}}]
def run_o(cmd):
    p = subprocess.run(shlex.split(cmd), input=json.dumps({'cases': cases}), text=True, capture_output=True)
    assert p.returncode == 0, p.stderr
    return [r['value'] for r in json.loads(p.stdout)['results']][0]
va, vb = run_o(oa), run_o(ob)
d_id = 'D-' + hashlib.sha256(canon([ma, mb, 'unit', canon(cases[0]['input']), 'R1', canon(va), 'R1', canon(vb)]).encode()).hexdigest()[:10]
def log_call(code):
    open(${JSON.stringify(keytoolLogPath)}, 'a').write(json.dumps({'exit_code': code, 'disagreement_id': d_id, 'seed': get_one('--seed'), 'effective_seed': seed, 'resolutions_path': res_path, 'resolutions': resolutions, 'oracle_a': oa, 'oracle_b': ob, 'va': va, 'vb': vb}) + '\\n')
if va != vb and d_id not in resolutions:
    print(json.dumps({'status': 'DISAGREEMENTS', 'mode': 'two_family_oracle', 'attempt': attempt, 'commit_sha': sha, 'draw_seed': seed, 'inputs_sha256': 'a' * 64, 'model_a': ma, 'family_a': 'openai', 'model_b': mb, 'family_b': 'anthropic', 'agreed_count': 0, 'total_count': 1, 'disagreements': [{'id': d_id, 'layer': 'unit', 'rule_a': 'R1', 'rule_b': 'R1', 'input': {'x': 99}, 'expected_a': va, 'expected_b': vb}]}))
    log_call(3); sys.exit(3)
input_gen = get_one('--input-gen')
if input_gen:
    gp = subprocess.run([*shlex.split(input_gen), '--seed', seed, '--attempt', str(attempt)], capture_output=True, text=True, check=True)
    drawn = json.loads(gp.stdout)
    drawn_cases = drawn if isinstance(drawn, list) else drawn['cases']
    inputs_sha = hashlib.sha256(canon(sorted([(c['layer'], c['rule'], canon(c['input'])) for c in drawn_cases])).encode()).hexdigest()
else:
    inputs_sha = 'a' * 64
print(json.dumps({'accepted': True, 'commit_sha': sha, 'draw_seed': seed, 'inputs_sha256': inputs_sha, 'key_sha256': 'b' * 64, 'failing_rules': [], 'canary_leaked': False}))
log_call(0); sys.exit(0)
`,
            );
            const { env: fakeGateEnv, gateRecorder } = makeGateHarness(s, { prNumber: 1, branch: "feat/fix-i-grade", mergeSha, keytoolPath: fakeKeytoolPath });
            const init = s.initRun({ requestBytes: Buffer.from("Classify x.\n", "utf8"), mode: "full" });
            const commonOpts = {
              env: fakeGateEnv, gateRecorder, oracleCrossCheckSeeds: 1,
              buildRunner: () => nodeRunnerBuild(s.headSha, "feat/fix-i-grade"),
              fixRunner: () => { fixRunnerCalls += 1; throw new Error("must not dispatch builder fix when resuming key_oracle_ambiguous"); },
              proofRunner: passingProofRunner(["true"], "proof ok"),
            };

            const stopped = await s.run(commonOpts);
            expect(stopped.status).toBe("stopped");
            expect(stopped.runStopped?.stopReason).toBe("key_oracle_ambiguous");
            expect(stopped.runStopped?.stage).toBe("grade");
            expect(stopped.runStopped?.drawSeed).toBe("seed-grade-42");
            expect(stopped.runStopped?.disagreementIds).toEqual([repairedDid]);
            expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);
            expect(repairPromptsA.length).toBe(1);
            expect(repairPromptsB.length).toBe(1);
            expect(repairPromptsA[0]).toContain("A_GRADE_VAL");
            expect(repairPromptsA[0]).not.toContain("B_GRADE_VAL");
            expect(repairPromptsB[0]).toContain("B_GRADE_VAL");
            expect(repairPromptsB[0]).not.toContain("A_GRADE_VAL");
            expect(stopped.pinnedGradeDraws?.[`${s.headSha}:1`]).toBe("seed-grade-42");

            type LoggedCall = { exit_code: number; disagreement_id: string; seed: string; resolutions_path: string; resolutions: Record<string, string>; oracle_a: string; oracle_b: string };
            const oraclesDir = join(init.runPaths.runDir, "oracles");
            const lockedOracleAPath = join(oraclesDir, "oracle_a.py");
            const lockedOracleBPath = join(oraclesDir, "oracle_b.py");
            const sha12 = s.headSha.slice(0, 12);
            const repairAPath0 = join(oraclesDir, `oracle_a.grade-repair-${sha12}-a1.py`);
            const repairBPath0 = join(oraclesDir, `oracle_b.grade-repair-${sha12}-a1.py`);
            const repairAPathR1 = join(oraclesDir, `oracle_a.grade-repair-${sha12}-a1-r1.py`);
            const repairBPathR1 = join(oraclesDir, `oracle_b.grade-repair-${sha12}-a1-r1.py`);

            const preResumeInvocations = readJsonl<LoggedCall>(keytoolLogPath);
            expect(preResumeInvocations.length).toBe(2);
            expect(preResumeInvocations[0]!.exit_code).toBe(3);
            expect(preResumeInvocations[0]!.disagreement_id).toBe(initialDid);
            expect(preResumeInvocations[0]!.seed).toBe("");
            expect(preResumeInvocations[0]!.oracle_a).toBe(`python3 ${lockedOracleAPath}`);
            expect(preResumeInvocations[0]!.oracle_b).toBe(`python3 ${lockedOracleBPath}`);
            expect(preResumeInvocations[1]!.exit_code).toBe(3);
            expect(preResumeInvocations[1]!.disagreement_id).toBe(repairedDid);
            expect(preResumeInvocations[1]!.seed).toBe("seed-grade-42");
            expect(preResumeInvocations[1]!.resolutions).toEqual({});
            expect(preResumeInvocations[1]!.oracle_a).toBe(`python3 ${repairAPath0}`);
            expect(preResumeInvocations[1]!.oracle_b).toBe(`python3 ${repairBPath0}`);
            expect(callTimeline).toEqual(["arbiter_1:after_keytool_2"]);
            expect(readFileSync(lockedOracleAPath, "utf8")).toBe(oracleA);
            expect(readFileSync(lockedOracleBPath, "utf8")).toBe(oracleB);
            expect(readFileSync(repairAPath0, "utf8")).toBe(repairedOracleA);
            expect(readFileSync(repairBPath0, "utf8")).toBe(repairedOracleB);

            const detached = prepareDetachedResume(init.runId, s.stateDir, { answer: "Use A_REPAIRED_VAL for x >= 5." });
            expect(detached.ready).toBe(true);
            expect(detached.state.status).toBe("running");
            expect(detached.state.pinnedGradeDraws?.[`${s.headSha}:1`]).toBe("seed-grade-42");

            const done = await s.run(commonOpts);
            expect(done.status).toBe("completed");
            expect(done.merge?.mergeCommitSha).toBe(mergeSha);
            expect(fixRunnerCalls).toBe(0);
            expect(done.oracleDisagreementResolutions).toEqual({ [repairedDid]: "A" });
            expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);

            const invocations = readJsonl<LoggedCall>(keytoolLogPath);
            expect(invocations.length).toBe(6);
            expect(callTimeline).toEqual(["arbiter_1:after_keytool_2", "arbiter_2:after_keytool_4"]);
            expect(invocations[2]!.exit_code).toBe(3);
            expect(invocations[2]!.disagreement_id).toBe(initialDid);
            expect(invocations[2]!.seed).toBe("seed-grade-42");
            expect(invocations[2]!.oracle_a).toBe(`python3 ${lockedOracleAPath}`);
            expect(invocations[2]!.oracle_b).toBe(`python3 ${lockedOracleBPath}`);
            expect(invocations[3]!.exit_code).toBe(3);
            expect(invocations[3]!.disagreement_id).toBe(repairedDid);
            expect(invocations[3]!.seed).toBe("seed-grade-42");
            expect(invocations[3]!.oracle_a).toBe(`python3 ${repairAPathR1}`);
            expect(invocations[3]!.oracle_b).toBe(`python3 ${repairBPathR1}`);
            expect(invocations[4]!.exit_code).toBe(0);
            expect(invocations[4]!.seed).toBe("seed-grade-42");
            expect(invocations[4]!.oracle_a).toBe(`python3 ${repairAPathR1}`);
            expect(invocations[4]!.oracle_b).toBe(`python3 ${repairBPathR1}`);
            expect(invocations[4]!.resolutions).toEqual({ [repairedDid]: "A" });
            const gateCall = invocations[5]!;
            expect(gateCall.exit_code).toBe(0);
            expect(gateCall.seed).toBe("seed-grade-42");
            expect(gateCall.oracle_a).toBe(`python3 ${repairAPathR1}`);
            expect(gateCall.oracle_b).toBe(`python3 ${repairBPathR1}`);
            expect(gateCall.resolutions).toEqual({ [repairedDid]: "A" });
            expect(done.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);

            for (const badResVal of ["missing-res.json", ""]) {
              const badResGate = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--key", "missing.json", "--runner", "true", "--resolutions", badResVal]);
              expect(badResGate.exitCode).not.toBe(0);
              expect(badResGate.stderr.toString("utf8")).toContain("--resolutions is only valid with --grade-mode oracle-grade");
            }
            for (const badSeedVal of ["s1", ""]) {
              const badSeedGate = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--key", "missing.json", "--runner", "true", "--seed", badSeedVal]);
              expect(badSeedGate.exitCode).not.toBe(0);
              expect(badSeedGate.stderr.toString("utf8")).toContain("--seed is only valid with --grade-mode oracle-grade or old-code-grade");
            }
          },
        );
      },
      15_000,
    );
  });

  describe("--request-file and shared-brief.md (--shared-file) wiring", () => {
    test("driver and gate pass --request-file <runPaths.requestPath> to keytool.py oracle-grade and gate enforces mode/skip guards", async () => {
      const oracleScript = pyCasesScript("c['input']['x'] * 2");
      await withOracleScenario(
        tmpDir,
        "rp8-request-file-wiring",
        {
          branch: "feat/rp8-request-file",
          initialCommit: { file: "runner.mjs", content: nodeCasesScript("c.input.x * 2"), message: "add runner" },
          mergeSha: "d".repeat(40),
          spec: makeContractSpec("double_x", "double_x(x: int) -> int", '{"x": int}', "int", ["R1"], [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 2 }) }]),
          oracleA: oracleScript,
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
            buildRunner: () => nodeRunnerBuild(s.headSha, "feat/rp8-request-file"),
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

    test("driver writes shared-brief.md (0600) and forwards --shared-file alongside --request-file through grader and gate with mode/empty/skip guards", async () => {
      await withOracleScenario(
        tmpDir,
        "batch2-shared-file-wiring",
        {
          branch: "feat/batch2-shared-file",
          initialCommit: { file: "runner.mjs", content: INC_X_RUNNER_MJS, message: "add runner" },
          mergeSha: "e".repeat(40),
          spec: INC_X_SPEC, oracleA: INC_X_RUNNER, genA: INC_X_GEN,
        },
        async (s) => {
          const keytoolLogPath = join(s.caseDir, "keytool_shared_calls.jsonl");
          const fakeKeytoolPath = writeLoggingKeytool(join(s.caseDir, "fake_keytool_shared.py"), keytoolLogPath, { drawSeed: "seed-shared", logSharedFiles: true });
          const { env: fakeGateEnv, gateRecorder } = makeGateHarness(s, { prNumber: 2, branch: "feat/batch2-shared-file", mergeSha: "e".repeat(40), keytoolPath: fakeKeytoolPath });
          const init = s.initRun({ requestBytes: Buffer.from("Increment integer x by one.\n", "utf8"), mode: "full" });
          const done = await s.run({
            env: fakeGateEnv, gateRecorder, oracleCrossCheckSeeds: 1,
            buildRunner: () => nodeRunnerBuild(s.headSha, "feat/batch2-shared-file"),
            proofRunner: passingProofRunner(["true"], "proof ok"),
          });
          expect(done.status).toBe("completed");

          const expectedSharedBriefPath = join(init.runPaths.runDir, "shared-brief.md");
          expect(existsSync(expectedSharedBriefPath)).toBe(true);
          expect(getFileModeOctal(expectedSharedBriefPath)).toBe(0o600);
          const sharedBriefText = readFileSync(expectedSharedBriefPath, "utf8");
          expect(sharedBriefText).toBe(buildExpectedIncXSharedBrief(true));

          const pyMatch = sharedBriefText.match(/```python\n([\s\S]*?)\n```/u);
          expect(pyMatch?.[1]).toBeDefined();
          const pyExec = Bun.spawnSync(
            ["python3", "-c", `def evaluate_case(layer, inp): return inp["x"] + 1\n${pyMatch![1]}`],
            { stdin: Buffer.from(JSON.stringify({ cases: [{ layer: "unit", input: { x: 4 } }] }), "utf8"), stdout: "pipe", stderr: "pipe" },
          );
          expect(pyExec.exitCode).toBe(0);
          expect(JSON.parse(pyExec.stdout.toString("utf8"))).toEqual({ status: "ok", results: [{ ok: true, value: 5 }] });

          const calls = readJsonl<{ subcommand: string; request_file: string; shared_files: string[] }>(keytoolLogPath);
          // R-P22: the canonical runner-protocol frame goes to keytool as a shared file on every oracle grade.
          const expectedFramePath = join(init.runPaths.runDir, "runner-frame.py");
          expect(readFileSync(expectedFramePath, "utf8")).toBe(RUNNER_PROTOCOL_FRAME_PY);
          expect(calls).toEqual([
            { subcommand: "oracle-grade", request_file: init.runPaths.requestPath, shared_files: [expectedFramePath, expectedSharedBriefPath] },
            { subcommand: "oracle-grade", request_file: init.runPaths.requestPath, shared_files: [expectedFramePath, expectedSharedBriefPath] },
          ]);

          for (const badVal of [expectedSharedBriefPath, ""]) {
            const legacyRes = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--key", "missing.json", "--runner", "true", "--shared-file", badVal]);
            expect(legacyRes.exitCode).toBe(2);
            expect(legacyRes.stderr.toString("utf8").trim()).toBe("gate: --shared-file is only valid with --grade-mode oracle-grade");
          }
          for (const badEmpty of ["", "   "]) {
            const emptyRes = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--grade-mode", "oracle-grade", "--shared-file", expectedSharedBriefPath, "--shared-file", badEmpty]);
            expect(emptyRes.exitCode).toBe(2);
            expect(emptyRes.stderr.toString("utf8").trim()).toBe("gate: --shared-file must be non-empty");
          }
          for (const skipVal of ["no contract", ""]) {
            const skipConflictRes = runGateCmd(s.repoDir, fakeGateEnv, ["record", "answer-key", "--skip-reason", skipVal, "--shared-file", expectedSharedBriefPath]);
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
            initialCommit: { file: "runner.mjs", content: INC_X_RUNNER_MJS, message: "add runner" },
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
                return nodeRunnerBuild(s.headSha, `feat/batch2-legacy-${scenario}`);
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
