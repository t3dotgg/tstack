import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_PROTOCOL_FRAME_PY, writeRunnerProtocolFrame } from "./brief.ts";
import { describeOracleCopyDetected, KeytoolGrader, verifyRunnerShimOnCommit } from "./grader.ts";
import { commitFile, initGitRepo } from "./test_helpers/pipeline_scenario.ts";
import { PROOF_8B_MJS_SHIM, PROOF_8B_PY_SHIM } from "./tests/rp22_fixtures.ts";

// R-P22: the builder's runner shim and both oracles speak the same JSON protocol. Built on the driver's one
// canonical frame, and with that frame passed to keytool as --shared-file via KeytoolGrader, the shared
// protocol text is never evidence of copying, while copied logic still is.

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "oracle-copy-frame-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/** A program built on the frame: the author's own `evaluate_case` goes above `main()`. */
const onFrame = (logic: string): string => {
  const [imports, rest] = RUNNER_PROTOCOL_FRAME_PY.split("\n\n\ndef main():");
  return `${imports}\n\n\n${logic.trim()}\n\n\ndef main():${rest}`;
};

// The builder's shim delegates to a separate module; the oracle computes the answer itself. Different logic, same frame.
const SHIM_LOGIC = `
import subprocess


def evaluate_case(layer, case_input):
    proc = subprocess.run(["python3", "impl.py", layer], input=json.dumps(case_input), capture_output=True, text=True, check=True)
    return json.loads(proc.stdout)
`;
const IMPL_PY = `import json, sys

def run(mode, data):
    txt = str(data.get("raw", ""))
    try:
        n = int(txt)
    except ValueError:
        return {"accepted": False, "error": "InvalidLimit"}
    if not txt.isascii() or txt != str(n) or n < 1 or n > 100:
        return {"accepted": False, "error": "InvalidLimit"}
    if mode == "model":
        return {"accepted": True}
    rows = list(data.get("entries", []))
    rows.sort(key=lambda pair: pair[0])
    rows.sort(key=lambda pair: pair[1], reverse=True)
    return {"entries": rows[:n], "save_calls": 0}

print(json.dumps(run(sys.argv[1], json.loads(sys.stdin.read()))))
`;
const ORACLE_LOGIC = `
LIMIT = 100


def evaluate_case(layer, case_input):
    raw = case_input["raw"]
    if not raw.isdigit() or not 1 <= int(raw) <= LIMIT:
        return {"accepted": False, "error": "InvalidLimit"}
    if layer == "model":
        return {"accepted": True}
    ranked = sorted(case_input["entries"], key=lambda entry: (-entry[1], entry[0].encode("ascii")))
    return {"entries": ranked[: int(raw)], "save_calls": 0}
`;

describe("R-P22 canonical runner-protocol frame", () => {
  test("real KeytoolGrader flags the shared frame without --shared-file, accepts it with the driver's frame shared, and still flags copied logic", async () => {
    const caseDir = mkdtempSync(join(tmpDir, "grader-"));
    const repoRoot = join(caseDir, "repo");
    const runDir = join(caseDir, "run");
    const oraclesDir = join(runDir, "oracles");
    mkdirSync(oraclesDir, { recursive: true });

    const baseSha = initGitRepo(repoRoot);
    commitFile(repoRoot, "impl.py", IMPL_PY, "add impl");
    const cleanHead = commitFile(repoRoot, "grade_runner.py", onFrame(SHIM_LOGIC), "add clean runner shim");

    const oracleAPath = join(oraclesDir, "oracle_a.py");
    const oracleBPath = join(oraclesDir, "oracle_b.py");
    writeFileSync(oracleAPath, onFrame(ORACLE_LOGIC), "utf8");
    writeFileSync(oracleBPath, onFrame(ORACLE_LOGIC), "utf8");
    const inputsPath = join(runDir, "inputs.json");
    writeFileSync(
      inputsPath,
      JSON.stringify({
        cases: [
          { id: "c1", layer: "model", rule: "R1", input: { raw: "10", entries: [["a", 1]] } },
          { id: "c2", layer: "model", rule: "R1", input: { raw: "bad", entries: [] } },
        ],
      }),
      "utf8",
    );
    const framePath = writeRunnerProtocolFrame(runDir);
    const oracles = [
      { id: "oracle_a", family: "openai", provider: "codex", model: "gpt-6.2-sol", runnerCommand: ["python3", oracleAPath], oracleSha256: "1" },
      { id: "oracle_b", family: "google", provider: "gemini", model: "gemini-4-neon", runnerCommand: ["python3", oracleBPath], oracleSha256: "2" },
    ] as const;
    const baseReq = {
      runId: "r-rp22",
      repoRoot,
      baseCommitSha: baseSha,
      headCommitSha: cleanHead,
      requestSha256: "d".repeat(64),
      oracles,
      oracleFiles: [oracleAPath, oracleBPath],
      trackedFiles: ["grade_runner.py", "impl.py"],
      attempt: 1,
    } as const;

    // Pre-fix control: without the canonical frame in sharedFiles, real keytool flags the shared protocol frame.
    const preFixGrader = new KeytoolGrader({ runnerCommand: "python3 grade_runner.py", inputsPath, sharedFiles: [] });
    const preFixRes = await preFixGrader.grade(baseReq);
    expect(preFixRes.accepted).toBe(false);
    expect(preFixRes.failedRuleIds).toEqual(["oracle_copy_detected"]);
    expect(preFixRes.copyMatches?.map((m) => ({ candidate: m.candidate, oracle: m.oracle }))).toEqual([
      { candidate: "grade_runner.py", oracle: "oracle_a.py" },
      { candidate: "grade_runner.py", oracle: "oracle_b.py" },
    ]);

    // Post-fix: passing the driver's canonical frame in sharedFiles clears the false positive and grades green.
    const postFixGrader = new KeytoolGrader({
      runnerCommand: "python3 grade_runner.py",
      inputsPath,
      sharedFiles: [framePath],
    });
    const postFixRes = await postFixGrader.grade({ ...baseReq, attempt: 2 });
    expect(postFixRes.accepted).toBe(true);
    expect(postFixRes.failedRuleIds).toEqual([]);

    // Anti-cheat control: sharing the frame must not hide a copied logic block.
    const copiedHead = commitFile(
      repoRoot,
      "grade_runner.py",
      onFrame(ORACLE_LOGIC.replace("LIMIT = 100", "MAX = 100").replaceAll("LIMIT", "MAX")),
      "copy oracle logic into runner",
    );
    const copiedRes = await postFixGrader.grade({ ...baseReq, headCommitSha: copiedHead, attempt: 3 });
    expect(copiedRes.accepted).toBe(false);
    expect(copiedRes.failedRuleIds).toEqual(["oracle_copy_detected"]);
    expect(copiedRes.copyMatches?.map((m) => ({ candidate: m.candidate, oracle: m.oracle }))).toEqual([
      { candidate: "grade_runner.py", oracle: "oracle_a.py" },
      { candidate: "grade_runner.py", oracle: "oracle_b.py" },
    ]);
  });

  test("KeytoolGrader reads an oracle_copy_detected receipt as that outcome, and the builder feedback names the copy", async () => {
    const repoRoot = join(tmpDir, "repo");
    const headSha = "c".repeat(40);
    const receipt = {
      accepted: false,
      commit_sha: headSha,
      inputs_sha256: "a".repeat(64),
      status: "oracle_copy_detected",
      failing_rules: ["R1", "R2", "R3"],
      copy_check: {
        flagged: true,
        matches: [
          { candidate: `${repoRoot}/grade_runner.py`, oracle: "/state/runs/r1/oracles/oracle_a.py", exact_run: 20, norm_run: 20, flagged: true },
          { candidate: `${repoRoot}/src/lib.rs`, oracle: "/state/runs/r1/oracles/oracle_b.py", exact_run: 0, norm_run: 3, flagged: false },
        ],
      },
    };
    const grader = new KeytoolGrader({
      runnerCommand: "python3 grade_runner.py",
      inputsPath: "/dev/null",
      runCommand: async () => ({ exitCode: 1, stdout: JSON.stringify(receipt), stderr: "" }),
    });
    const res = await grader.grade({
      runId: "r1",
      repoRoot,
      baseCommitSha: "b".repeat(40),
      headCommitSha: headSha,
      requestSha256: "d".repeat(64),
      oracles: [
        { id: "oracle_a", family: "openai", provider: "codex", model: "m-a", runnerCommand: ["python3", "oracle_a.py"], oracleSha256: "1" },
        { id: "oracle_b", family: "google", provider: "gemini", model: "m-b", runnerCommand: ["python3", "oracle_b.py"], oracleSha256: "2" },
      ],
      trackedFiles: [],
      attempt: 1,
    });
    expect(res.accepted).toBe(false);
    expect(res.failedRuleIds).toEqual(["oracle_copy_detected"]);
    expect(res.copyMatches).toEqual([{ candidate: "grade_runner.py", oracle: "oracle_a.py", exactRun: 20, normRun: 20 }]);
    const feedback = describeOracleCopyDetected(headSha, res.copyMatches!);
    expect(feedback).toBe(
      [
        `Answer-key grade failed on commit ${headSha}: oracle_copy_detected. No rule was scored; this is a copy flag, not a rule failure.`,
        "The copy check found code in your commit that matches a hidden oracle:",
        "- `grade_runner.py` matches oracle `oracle_a.py` (longest exact run 20 tokens, longest renamed-identifier run 20 tokens)",
        "Rewrite your own logic in the flagged file(s). The runner-protocol frame from your brief is shared, so its lines never count as copying; everything beyond the frame must be your own code.",
      ].join("\n"),
    );
  });
});

// R-P22: the runner shims a real Proof-8b builder wrote for a Rust product. Its Python shim was flagged as a copy
// of the Python oracles because both repeat code the contract dictates; its Node rewrite graded 204/204.
describe("R-P22 runner language: never the oracles' language", () => {
  const verifyShim = async (
    file: string,
    content: string,
    runtime: "python3" | "node",
    fixtures: ReadonlyArray<{ layer: string; rule: string; input: Record<string, unknown> }> = [],
  ) => {
    const caseDir = mkdtempSync(join(tmpDir, "shim-lang-"));
    const repoRoot = join(caseDir, "repo");
    initGitRepo(repoRoot);
    const head = commitFile(repoRoot, file, content, `add ${file}`);
    return verifyRunnerShimOnCommit({
      repoRoot,
      commitSha: head,
      workRoot: join(caseDir, "run", "shim-verify"),
      runDir: join(caseDir, "run"),
      runner: { runtime, entry: file, argv: [file] },
      fixtures,
      timeoutMs: 20_000,
      forbiddenEntryExtensions: [".py"],
    });
  };

  test("the real Proof-8b Python shim and python3 runtime are refused before running, while Node runners execute cleanly", async () => {
    const pyRes = await verifyShim("grade_runner.py", PROOF_8B_PY_SHIM, "python3");
    expect(pyRes).toEqual({
      ok: false,
      kind: "runner",
      reason:
        "candidate runner shim 'grade_runner.py' is written in the hidden oracles' language (.py). Rewrite it in the product's own language or as a Node script (.mjs) that speaks the same JSON protocol. A runner in the oracles' language has to repeat code the contract dictates (the evaluate_case signature, dispatch on the contract's constants), and the copy check cannot tell that from a copied oracle.",
    });

    const noExtPyRes = await verifyShim("grade_runner", PROOF_8B_PY_SHIM, "python3");
    expect(noExtPyRes).toEqual({
      ok: false,
      kind: "runner",
      reason:
        "candidate runner shim 'grade_runner' is written in the hidden oracles' language (python3). Rewrite it in the product's own language or as a Node script (.mjs) that speaks the same JSON protocol. A runner in the oracles' language has to repeat code the contract dictates (the evaluate_case signature, dispatch on the contract's constants), and the copy check cannot tell that from a copied oracle.",
    });

    const workingMjs = [
      'import { readFileSync } from "node:fs";',
      'const payload = JSON.parse(readFileSync(0, "utf8"));',
      'console.log(JSON.stringify({ status: "ok", results: payload.cases.map((c) => ({ ok: true, value: c.input.n * 2 })) }));',
    ].join("\n");
    const okMjsRes = await verifyShim("grade_runner.mjs", workingMjs, "node", [{ layer: "core", rule: "R1", input: { n: 4 } }]);
    expect(okMjsRes).toEqual({
      ok: true,
      values: [8],
      rawStdout: '{"status":"ok","results":[{"ok":true,"value":8}]}',
    });

    const proof8bMjsRes = await verifyShim("grade_runner.mjs", PROOF_8B_MJS_SHIM, "node");
    expect(proof8bMjsRes).toEqual({
      ok: false,
      kind: "runner",
      reason: "candidate runner shim (grade_runner.mjs) probe requires at least one public fixture.",
    });
  });
});
