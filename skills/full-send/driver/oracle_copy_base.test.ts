import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_PROTOCOL_FRAME_PY } from "./brief.ts";
import { KeytoolGrader } from "./grader.ts";
import { commitFile, initGitRepo } from "./test_helpers/pipeline_scenario.ts";

// #111: oracles are written on top of the base code, so a candidate that keeps the base's wording shares long
// runs with every oracle. That shared base code is not evidence of copying; code only the oracle has still is,
// including a literal list whose order exists only in the oracle while its numbers sit in the base as assignments.

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "oracle-copy-base-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

const BASE_LIB = `
A, B, C, D, E, F = 11, 29, 47, 53, 61, 73
G, H, I, J, K, L = 89, 97, 101, 113, 127, 131


def read_float_pair(line):
    parts = line.strip().split(",")
    if len(parts) != 2:
        raise ValueError("expected two values, got " + str(len(parts)))
    return float(parts[0]), float(parts[1])


def compute_totals(rows):
    total_a = 0.0
    total_b = 0.0
    for a, b in rows:
        total_a += a
        total_b += b
    return {"a": total_a, "b": total_b, "count": len(rows)}


def format_stub(totals):
    return "a=%.2f b=%.2f n=%d" % (totals["a"], totals["b"], totals["count"])
`;

const program = (logic: string): string => {
  const [imports, rest] = RUNNER_PROTOCOL_FRAME_PY.split("\n\n\ndef main():");
  return `${imports}\n\n${BASE_LIB}\n\n${logic.trim()}\n\n\ndef main():${rest}`;
};

const BASE_LOGIC = `
def evaluate_case(layer, case_input):
    return format_stub(compute_totals(case_input["rows"]))
`;
const WEIGHTS = "[97, 11, 131, 53, 29, 113, 73, 47, 127, 61, 101, 89]";
const ORACLE_LOGIC = `
WEIGHTS = ${WEIGHTS}


def mean_ratio(rows):
    sums = compute_totals(rows)
    if sums["b"] == 0:
        return None
    return round(sums["a"] / sums["b"], 4)


def evaluate_case(layer, case_input):
    return mean_ratio(case_input["rows"])
`;
const CANDIDATE_LOGIC = `
def ratio_of_totals(rows):
    t = compute_totals(rows)
    return float("%.4f" % (t["a"] / t["b"])) if t["b"] else None


def evaluate_case(layer, case_input):
    return ratio_of_totals(case_input["rows"])
`;

describe("#111 oracle copy check discounts the base commit", () => {
  test("a candidate that keeps the base's wording grades green; copied oracle-only code or literal order is still flagged", async () => {
    const repoRoot = join(tmpDir, "repo");
    const oraclesDir = join(tmpDir, "oracles");
    mkdirSync(oraclesDir, { recursive: true });
    initGitRepo(repoRoot);
    const baseSha = commitFile(repoRoot, "app.py", program(BASE_LOGIC), "base");
    const cleanHead = commitFile(repoRoot, "app.py", program(CANDIDATE_LOGIC), "add ratio");

    const oracleAPath = join(oraclesDir, "oracle_a.py");
    const oracleBPath = join(oraclesDir, "oracle_b.py");
    writeFileSync(oracleAPath, program(ORACLE_LOGIC), "utf8");
    writeFileSync(oracleBPath, program(ORACLE_LOGIC), "utf8");
    const inputsPath = join(tmpDir, "inputs.json");
    writeFileSync(
      inputsPath,
      JSON.stringify({
        cases: [
          { id: "c1", layer: "model", rule: "R1", input: { rows: [[1, 2], [3, 4]] } },
          { id: "c2", layer: "model", rule: "R2", input: { rows: [[1, 0]] } },
        ],
      }),
      "utf8",
    );
    const grader = new KeytoolGrader({ runnerCommand: "python3 app.py", inputsPath });
    const req = {
      runId: "r-111",
      repoRoot,
      baseCommitSha: baseSha,
      headCommitSha: cleanHead,
      requestSha256: "d".repeat(64),
      oracles: [
        { id: "oracle_a", family: "openai", provider: "codex", model: "gpt-6.2-sol", runnerCommand: ["python3", oracleAPath], oracleSha256: "1" },
        { id: "oracle_b", family: "google", provider: "gemini", model: "gemini-4-neon", runnerCommand: ["python3", oracleBPath], oracleSha256: "2" },
      ],
      oracleFiles: [oracleAPath, oracleBPath],
      trackedFiles: ["app.py"],
      attempt: 1,
    } as const;

    const cleanRes = await grader.grade(req);
    expect(cleanRes.failedRuleIds).toEqual([]);
    expect(cleanRes.accepted).toBe(true);

    const copiedHead = commitFile(repoRoot, "app.py", program(ORACLE_LOGIC.replaceAll("sums", "acc")), "copy oracle");
    const copiedRes = await grader.grade({ ...req, headCommitSha: copiedHead, attempt: 2 });
    expect(copiedRes.accepted).toBe(false);
    expect(copiedRes.failedRuleIds).toEqual(["oracle_copy_detected"]);

    const tableHead = commitFile(repoRoot, "app.py", program(`TABLE = ${WEIGHTS}\n\n\n${CANDIDATE_LOGIC.trim()}`), "copy oracle weights");
    const tableRes = await grader.grade({ ...req, headCommitSha: tableHead, attempt: 3 });
    expect(tableRes.accepted).toBe(false);
    expect(tableRes.failedRuleIds).toEqual(["oracle_copy_detected"]);
  });
});
