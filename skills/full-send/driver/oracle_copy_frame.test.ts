import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_PROTOCOL_FRAME_PY, writeRunnerProtocolFrame } from "./brief.ts";
import { describeOracleCopyDetected, KeytoolGrader, resolveKeytoolPath } from "./grader.ts";

// R-P22: the builder's runner shim and both oracles speak the same JSON protocol. Built on the driver's one
// canonical frame, and with that frame passed to keytool as --shared-file, the shared protocol text is never
// evidence of copying, while copied logic still is. These run the real keytool.py copy check.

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

// The builder's shim drives a compiled binary; the oracle computes the answer itself. Different logic, same frame.
const SHIM_LOGIC = `
import subprocess


def evaluate_case(layer, case_input):
    argv = ["cargo", "run", "--quiet", "--bin", "harness", "--", layer]
    proc = subprocess.run(argv, input=json.dumps(case_input), capture_output=True, text=True, check=True)
    return json.loads(proc.stdout)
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

function copyCheck(candidate: string, oracle: string, sharedFiles: ReadonlyArray<string>): { flagged: boolean } {
  const keytool = resolveKeytoolPath(undefined, process.env);
  const args = ["python3", keytool, "copy-check", "--candidate", candidate, "--oracle", oracle, "--json"];
  for (const f of sharedFiles) args.push("--shared-file", f);
  const res = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  return JSON.parse(res.stdout.toString("utf8")) as { flagged: boolean };
}

function writeProgram(name: string, text: string): string {
  const p = join(tmpDir, name);
  writeFileSync(p, text, "utf8");
  return p;
}

describe("R-P22 canonical runner-protocol frame", () => {
  test("a runner shim and an oracle both built on the frame are not flagged when the frame is a --shared-file", () => {
    const runDir = mkdtempSync(join(tmpDir, "run-"));
    const framePath = writeRunnerProtocolFrame(runDir);
    const shim = writeProgram("grade_runner.py", onFrame(SHIM_LOGIC));
    const oracle = writeProgram("oracle_a.py", onFrame(ORACLE_LOGIC));
    // Control: the frame alone is a long exact run, so without the shared file keytool flags the pair.
    expect(copyCheck(shim, oracle, []).flagged).toBe(true);
    expect(copyCheck(shim, oracle, [framePath]).flagged).toBe(false);
  });

  test("a copied logic block is still flagged with the frame shared", () => {
    const runDir = mkdtempSync(join(tmpDir, "run-"));
    const framePath = writeRunnerProtocolFrame(runDir);
    const copiedShim = writeProgram("copied_runner.py", onFrame(ORACLE_LOGIC.replace("LIMIT = 100", "MAX = 100").replaceAll("LIMIT", "MAX")));
    const oracle = writeProgram("oracle_b.py", onFrame(ORACLE_LOGIC));
    expect(copyCheck(copiedShim, oracle, [framePath]).flagged).toBe(true);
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
    expect(feedback).toContain("`grade_runner.py` matches oracle `oracle_a.py`");
    expect(feedback).toContain("The runner-protocol frame from your brief is shared");
    expect(feedback).not.toContain("R1");
  });
});
