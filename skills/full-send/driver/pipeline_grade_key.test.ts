import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeRun } from "./driver.ts";
import { RUNNER_PROTOCOL_FRAME_PY } from "./brief.ts";
import { KeytoolGrader } from "./grader.ts";
import { appendNextJournalEntry, parseJournalFile, replayJournal, resolveRunPaths } from "./journal.ts";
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

function extractFlagList(argv: ReadonlyArray<string>, flag: string): string[] {
  const start = argv.indexOf(flag);
  if (start === -1) return [];
  const vals: string[] = [];
  for (let i = start + 1; i < argv.length && !argv[i]!.startsWith("--"); i += 1) vals.push(argv[i]!);
  return vals;
}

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
    test("zero --grade-* flags end-to-end with real gate, shim verification retry, and reviewer driver-required notice", async () => {
      const mergeSha = "e".repeat(40);
      const reviewerBriefs: string[] = [];
      let fixedHeadSha = "";
      const runnerShimPy =
        "import json, os, sys\nsys.path.insert(0, os.getcwd())\nfrom app import double_value\n" +
        "data = json.load(sys.stdin)\n" +
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': double_value(int(c['input']['n']))} for c in data['cases']]}))\n";
      const makeGenPy = (n: number) =>
        pyInputGenScript([{ layer: "core", rule: "R-DOUBLE", input: { n } }, { layer: "core", rule: "R-ZERO", input: { n: 0 } }]);

      await withOracleScenario(
        tmpDir,
        "fix-a-zero-flags",
        {
          bareRemote: true,
          branch: "feat/fix-a-zero-flags",
          initialCommit: { file: "app.py", content: "def double_value(n):\n    return n * 2\n", message: "initial impl without shim" },
          spec: makeContractSpec(
            "double_value", "double_value(n: int) -> int", "integer n", "integer 2*n", ["R-DOUBLE", "R-ZERO"],
            [{ layer: "core", rule: "R-DOUBLE", input_json: '{"n": 4}' }, { layer: "core", rule: "R-ZERO", input_json: '{"n": 0}' }],
            "Deterministic double_value contract.",
          ),
          oracleA: pyCasesScript("int(c['input']['n']) * 2"),
          genA: makeGenPy(2),
          genB: makeGenPy(5),
          onReview: (msg) => reviewerBriefs.push(msg),
        },
        async (s) => {
          const keytoolLogPath = join(s.caseDir, "keytool-calls.jsonl");
          const keytoolPath = writeExecScript(
            join(s.caseDir, "realish-keytool.py"),
            `#!/usr/bin/env python3
import hashlib, json, os, shlex, subprocess, sys
args = sys.argv[1:]
open(${JSON.stringify(keytoolLogPath)}, "a").write(json.dumps({"event": "entry", "commit_sha": args[args.index("--commit-sha") + 1] if "--commit-sha" in args else ""}) + "\\n")
assert args[0] == "oracle-grade"
get_one = lambda f: args[args.index(f) + 1]
def get_many(f):
    i, out = args.index(f) + 1, []
    while i < len(args) and not args[i].startswith("--"): out.append(args[i]); i += 1
    return out
oracle_a, oracle_b, runner, input_gen = get_one("--oracle-a"), get_one("--oracle-b"), get_one("--runner"), get_one("--input-gen")
repo, commit_sha, attempt, require_rules = get_one("--repo"), get_one("--commit-sha"), int(get_one("--attempt")), get_one("--require-rules")
files, oracle_files = get_many("--files"), get_many("--oracle-files")
assert len(files) > 0 and len(oracle_files) == 2 and oracle_files[0] != oracle_files[1]
for of in oracle_files: assert os.path.isfile(of) and not os.path.abspath(of).startswith(os.path.abspath(repo))
assert os.path.abspath(shlex.split(oracle_a)[1]) == os.path.abspath(oracle_files[0])
assert os.path.abspath(shlex.split(oracle_b)[1]) == os.path.abspath(oracle_files[1])
gen_proc = subprocess.run([*shlex.split(input_gen), "--seed", f"seed-{commit_sha[:8]}", "--attempt", str(attempt)], capture_output=True, text=True)
assert gen_proc.returncode == 0, gen_proc.stderr
cases = json.loads(gen_proc.stdout)["cases"]
for c in cases: assert isinstance(c.get("input"), dict)
assert cases == [{"layer": "core", "rule": "R-DOUBLE", "input": {"n": 2}}, {"layer": "core", "rule": "R-ZERO", "input": {"n": 0}}, {"layer": "core", "rule": "R-DOUBLE", "input": {"n": 5}}]
payload = json.dumps({"cases": [{"layer": c["layer"], "input": c["input"]} for c in cases]})
def run_cmd(cmd_str, cwd):
    p = subprocess.run(shlex.split(cmd_str), input=payload, capture_output=True, text=True, cwd=cwd, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
    assert p.returncode == 0, p.stderr
    return json.loads(p.stdout)
expected_results = {"status": "ok", "results": [{"ok": True, "value": 4}, {"ok": True, "value": 0}, {"ok": True, "value": 10}]}
assert run_cmd(oracle_a, repo) == run_cmd(oracle_b, repo) == run_cmd(runner, repo) == expected_results
open(${JSON.stringify(keytoolLogPath)}, "a").write(json.dumps({"event": "completed", "commit_sha": commit_sha, "files": files, "oracle_files": oracle_files, "oracle_a": oracle_a, "oracle_b": oracle_b, "cases": cases, "require_rules": require_rules}) + "\\n")
receipt = {"accepted": True, "commit_sha": commit_sha, "attempt": attempt, "inputs_sha256": hashlib.sha256(payload.encode()).hexdigest(), "key_sha256": hashlib.sha256(f"{oracle_a}:{oracle_b}".encode()).hexdigest(), "failing_rules": [], "canary_leaked": False}
if "--receipt-out" in args:
    out_p = get_one("--receipt-out"); os.makedirs(os.path.dirname(out_p), exist_ok=True); open(out_p, "w").write(json.dumps(receipt))
print(json.dumps(receipt))
`,
          );
          const { gh, env: fakeEnv, gateRecorder } = makeGateHarness(s, {
            prNumber: 91, branch: "feat/fix-a-zero-flags", mergeSha, keytoolPath, strictMergeArgs: false, requiredStatusCheck: "ci",
          });
          // ZERO gradeConfig passed to initRun!
          const init = s.initRun({
            requestBytes: Buffer.from("Implement double_value(n) returning 2*n (R-DOUBLE) and 0 for 0 (R-ZERO).\n", "utf8"),
            proofCommands: ["python3 -B -c 'import app; assert app.double_value(3) == 6'"],
            mode: "full",
          });

          const seenFixFeedback: string[] = [];
          let sawLockedSpecInBuild = false;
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
            buildRunner: (ctx) => {
              sawLockedSpecInBuild = ctx.lockedKeySpec?.entryPoint.name === "double_value";
              return { headSha: s.headSha, branch: "feat/fix-a-zero-flags", baseBranch: "main" };
            },
            fixRunner: (ctx) => {
              seenFixFeedback.push(ctx.feedback);
              expect(ctx.stage).toBe("grade");
              expect(ctx.lockedKeySpec?.entryPoint.name).toBe("double_value");
              mkdirSync(join(s.repoDir, "scripts"), { recursive: true });
              fixedHeadSha = s.commit("scripts/grade_runner.py", runnerShimPy, "add tracked runner shim");
              gh.updateDb({ headSha: fixedHeadSha });
              return { headSha: fixedHeadSha, gradeRunner: { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] } };
            },
            ciPollIntervalMs: 1,
          });

          expect(sawLockedSpecInBuild).toBe(true);
          expect(seenFixFeedback).toEqual([
            "Builder did not report a structured grade_runner descriptor for locked entry point 'double_value' (function). Commit a tracked runner shim and submit grade_runner via t3_submit_output.",
          ]);
          expect(finalState.status).toBe("completed");
          expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
          expect(finalState.gradePlans?.[fixedHeadSha]?.mode).toBe("oracle-grade");
          expect(finalState.gradePlans?.[fixedHeadSha]?.oracleFiles).toHaveLength(2);
          expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);

          // R-P18: reviewer is told the driver required the runner shim.
          expect(reviewerBriefs).toHaveLength(1);
          const sectionHeading = "### Driver-Required Files (not unrequested scope)";
          const expectedDriverRequiredSection = [
            sectionHeading, "",
            "The full-send driver required the builder to commit these files (for example the grading runner shim for the locked test entry point). They are part of the pipeline's contract, not scope the builder added on its own: never ask to delete or move them out of the change. Real defects inside them may still be reported.",
            "- `scripts/grade_runner.py`",
          ].join("\n");
          const reviewerBrief = reviewerBriefs[0]!;
          expect(reviewerBrief.split(sectionHeading)).toHaveLength(2);
          const sectionOpening = `\n\n${sectionHeading}\n`;
          expect(reviewerBrief.includes(sectionOpening)).toBe(true);
          const sectionStart = reviewerBrief.indexOf(sectionOpening) + 2;
          const sectionBoundaries = ["\n\n### ", "\n\nInstructions:"]
            .map((boundary) => reviewerBrief.indexOf(boundary, sectionStart + sectionHeading.length))
            .filter((index) => index !== -1);
          expect(sectionBoundaries).not.toHaveLength(0);
          expect(reviewerBrief.slice(sectionStart, Math.min(...sectionBoundaries))).toBe(expectedDriverRequiredSection);

          const ktRecords = readJsonl<Record<string, unknown>>(keytoolLogPath);
          const ktEntries = ktRecords.filter((r) => r.event === "entry");
          const ktCalls = ktRecords.filter((r) => r.event === "completed") as Array<{
            commit_sha: string; files: string[]; oracle_files: string[]; oracle_a: string; oracle_b: string;
            cases: Array<{ layer: string; rule: string; input: { n: number } }>; require_rules: string;
          }>;
          expect(ktEntries).toEqual([{ event: "entry", commit_sha: fixedHeadSha }, { event: "entry", commit_sha: fixedHeadSha }]);
          expect(ktCalls).toHaveLength(2);
          const expectedOracleFiles = [
            join(s.stateDir, "runs", init.runId, "oracles", "oracle_a.py"),
            join(s.stateDir, "runs", init.runId, "oracles", "oracle_b.py"),
          ];
          const expectedPythonCmd = (p: string): string =>
            /^[A-Za-z0-9_./:@%+=,-]+$/u.test(p) ? `python3 ${p}` : `python3 '${p.replaceAll("'", "'\"'\"'")}'`;
          for (const c of ktCalls) {
            expect(c.commit_sha).toBe(fixedHeadSha);
            expect(c.files).toEqual(["app.py", "scripts/grade_runner.py"]);
            expect(c.oracle_files).toEqual(expectedOracleFiles);
            expect(c.oracle_a).toBe(expectedPythonCmd(expectedOracleFiles[0]!));
            expect(c.oracle_b).toBe(expectedPythonCmd(expectedOracleFiles[1]!));
            expect(c.cases).toEqual([
              { layer: "core", rule: "R-DOUBLE", input: { n: 2 } },
              { layer: "core", rule: "R-ZERO", input: { n: 0 } },
              { layer: "core", rule: "R-DOUBLE", input: { n: 5 } },
            ]);
            expect(c.require_rules).toBe("R-DOUBLE,R-ZERO");
          }
        },
      );
    });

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

    test("ambiguous arbiter ruling on entry-point disagreement stops cleanly with key_spec_ambiguous", async () => {
      await withPipelineScenario(
        tmpDir,
        "fix-a-ambig-stop",
        {
          branch: "feat/fix-a-ambig",
          initialCommit: { file: "app.py", content: "def f(n): return n * 2\n", message: "impl" },
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              if (title.includes("arbiter")) {
                return {
                  ruling: "ambiguous", grade_mode: "oracle-grade",
                  entry_point: { kind: "function", name: "f", signature: "f(n)", input_schema: "int", output_schema: "int" },
                  rules: ["R1"], public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"n": 1}' }], base_runner: null,
                  reason: "Request does not specify whether negative numbers clamp or negate.",
                };
              }
              return makeContractSpec(
                title.includes("key_writer_a") ? "clampValue" : "negateValue", "fn(n: int) -> int", "{ n: int }", "int",
                ["R1"], [{ layer: "core", rule: "R1", input_json: '{"n": -1}' }], "contract",
              );
            },
          },
        },
        async (s) => {
          s.initRun({ requestBytes: Buffer.from("Handle negative inputs appropriately.\n", "utf8"), mode: "full" });
          const stopped = await s.run({ buildRunner: () => { throw new Error("build must not start when key_spec_ambiguous stops the run"); } });
          expect(stopped.status).toBe("stopped");
          expect(stopped.runStopped?.stopReason).toBe("key_spec_ambiguous");
          expect(stopped.runStopped?.question).toContain("negative numbers clamp or negate");
        },
      );
    });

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

    test("journal replay after pending_fix_completed atomically restores headSha, claims, and gradeRunner", () => {
      const caseDir = join(tmpDir, "s4-pending-fix-replay");
      const repoDir = join(caseDir, "repo");
      const stateDir = join(caseDir, "state");
      const baseSha = initGitRepo(repoDir);
      const headSha = commitFile(repoDir, "app.py", "def f(n): return n * 2\n", "impl");
      const init = initializeRun({
        requestBytes: Buffer.from("Test S4 atomic fix completion.\n", "utf8"), repoRoot: repoDir, repoSlug: "BrettHamlin/tstack",
        baseSha, baseBranch: "main", proofCommands: ["true"], projectId: "proj-s4", stateDir, mcpUrl: "http://127.0.0.1:1/mcp", mode: "full",
      });
      const journalPath = resolveRunPaths(stateDir, init.runId).journalPath;
      appendNextJournalEntry(journalPath, {
        runId: init.runId, type: "build_completed", stage: "build", transitionId: `${init.runId}:build:1`,
        payload: { headSha: baseSha, branch: "feat/s4", baseBranch: "main", claims: ["initial"] },
      });
      appendNextJournalEntry(journalPath, {
        runId: init.runId, type: "pending_fix_completed", stage: "grade", transitionId: `${init.runId}:fix:grade:1:done`,
        payload: {
          clientRequestId: `fullsend:${init.runId}:fix:grade:1:${baseSha}`, previousHeadSha: baseSha, newHeadSha: headSha,
          claims: ["fixed-shim"], gradeRunner: { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] },
        },
      });
      const replayed = replayJournal(journalPath).state;
      expect(replayed.headSha).toBe(headSha);
      expect(replayed.build?.headSha).toBe(headSha);
      expect(replayed.build?.claims).toEqual(["fixed-shim"]);
      expect(replayed.build?.gradeRunner).toEqual({ runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] });
    });
  });

  describe("grade-time oracle disagreement repair and arbitration", () => {
    test(
      "keytool.py exit 3 (DISAGREEMENTS) routes through 1 isolated author repair -> exact --seed replay -> third-family arbiter -> --resolutions replay, ambiguous stops resumably with --answer, and legacy gate guards reject --resolutions/--seed",
      async () => {
        const lock = loadLockFile().lock;
        const mergeSha = "e".repeat(40);
        const runnerScript = pyCasesScript("'small' if c['input']['x'] < 5 else 'A_REPAIRED_VAL'");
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
            initialCommit: { file: "runner.py", content: runnerScript, message: "add runner shim" },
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
print(json.dumps({'accepted': True, 'commit_sha': sha, 'inputs_sha256': 'a' * 64, 'key_sha256': 'b' * 64, 'failing_rules': [], 'canary_leaked': False}))
log_call(0); sys.exit(0)
`,
            );
            const { env: fakeGateEnv, gateRecorder } = makeGateHarness(s, { prNumber: 1, branch: "feat/fix-i-grade", mergeSha, keytoolPath: fakeKeytoolPath });
            const init = s.initRun({ requestBytes: Buffer.from("Classify x.\n", "utf8"), mode: "full" });
            const commonOpts = {
              env: fakeGateEnv, gateRecorder, oracleCrossCheckSeeds: 1,
              buildRunner: () => pyRunnerBuild(s.headSha, "feat/fix-i-grade"),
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

    test("driver writes shared-brief.md (0600) and forwards --shared-file alongside --request-file through grader and gate with mode/empty/skip guards", async () => {
      await withOracleScenario(
        tmpDir,
        "batch2-shared-file-wiring",
        {
          branch: "feat/batch2-shared-file",
          initialCommit: { file: "runner.py", content: INC_X_RUNNER, message: "add runner" },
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
            buildRunner: () => pyRunnerBuild(s.headSha, "feat/batch2-shared-file"),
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
