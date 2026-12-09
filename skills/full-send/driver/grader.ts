import { spawn as spawnNodeChild } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedCheckoutAsync, createIsolatedCheckoutAtPathAsync } from "./checker.ts";
import { findOverflowingFloat, isRecord, NON_FINITE_MARKER } from "./codec.ts";
import type { JournalStage } from "./journal_events.ts";
import { encodeRequireRulesArg } from "./schemas.ts";
import { type StopConvertible, type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";
import {
  formatRunnerCommandForKeytool,
  FULL_SHA_RE,
  type OracleDisagreementCase,
  type PublicFixtureCase,
  type RunnerDescriptor,
  runnerDescriptorToExecArgv,
  validateRunnerDescriptor,
} from "./schemas.ts";

export interface OracleSpec {
  readonly id: string;
  readonly family: string;
  readonly provider: string;
  readonly model: string;
  readonly oracleSha256: string;
  readonly runnerCommand: ReadonlyArray<string>;
  readonly rawCommand?: string;
}

export interface GradeRequest {
  readonly runId: string;
  readonly repoRoot: string;
  readonly baseCommitSha: string;
  /** Base for the oracle copy check, after any base-drift merge; defaults to baseCommitSha. */
  readonly copyBaseSha?: string;
  readonly headCommitSha: string;
  readonly requestSha256: string;
  readonly keyPath?: string;
  readonly keySha256?: string;
  readonly oracles: ReadonlyArray<OracleSpec>;
  readonly oracleFiles?: ReadonlyArray<string>;
  readonly requiredRules?: ReadonlyArray<string>;
  readonly trackedFiles: ReadonlyArray<string>;
  readonly attempt: number;
  readonly seed?: string;
  readonly resolutionsPath?: string;
  readonly requestPath?: string;
  readonly sharedFiles?: ReadonlyArray<string>;
}

export interface OracleDisagreementReport {
  readonly status: "DISAGREEMENTS";
  readonly mode: "two_family_oracle";
  readonly attempt: number;
  readonly commitSha: string;
  readonly drawSeed: string;
  readonly inputsSha256: string;
  readonly modelA: string;
  readonly familyA: string;
  readonly modelB: string;
  readonly familyB: string;
  readonly agreedCount: number;
  readonly totalCount: number;
  readonly disagreements: ReadonlyArray<OracleDisagreementCase>;
  readonly rawStdout: string;
}

export class GradeOracleDisagreementError extends Error {
  constructor(readonly report: OracleDisagreementReport) {
    super(
      `keytool.py oracle-grade reported ${report.disagreements.length} oracle disagreement(s) ` +
        `(agreed ${report.agreedCount}/${report.totalCount}, draw_seed=${report.drawSeed}, ` +
        `ids=${report.disagreements.map((d) => d.id).join(", ")}).`,
    );
    this.name = "GradeOracleDisagreementError";
  }
}

/**
 * A grade input or oracle result that is not a finite number (#106). JSON has no Infinity or NaN, so
 * the value cannot be judged, repaired or arbitrated; the run stops with a classified, resumable reason.
 */
export class NonFiniteNumberError extends Error implements StopConvertible {
  readonly stopReason = "non_finite_number" as const;
  constructor(
    readonly detail: string,
    readonly drawSeed?: string,
  ) {
    super(
      `Hidden grading hit a value that is not a finite number: ${detail}. JSON has no Infinity or NaN, ` +
        "so the key's generators and oracles must produce finite numbers only.",
    );
    this.name = "NonFiniteNumberError";
  }

  [TO_STOP_OUTCOME](stage: JournalStage, runId: string): StopOutcome {
    return {
      stage,
      stopReason: this.stopReason,
      question: `${this.message} Resume with \`fullsend resume ${runId}\`.`,
      extra: {
        error: this.message,
        ...(this.drawSeed ? { drawSeed: this.drawSeed } : {}),
      },
    };
  }
}

/**
 * keytool's disagreement report is not JSON when Python wrote a non-finite float as bare Infinity/NaN.
 * Python reads it back, so the report is parsed structurally there and the containing record's id named.
 */
const NON_FINITE_REPORT_PY = String.raw`
import json, math, sys
def bad(v, path):
    if isinstance(v, float) and not math.isfinite(v):
        return path
    children = enumerate(v) if isinstance(v, list) else (v.items() if isinstance(v, dict) else ())
    for k, x in children:
        found = bad(x, f'{path}[{k}]' if isinstance(v, list) else f'{path}.{k}')
        if found:
            return found
    return None
report = json.loads(sys.stdin.read())
draw_seed = report.get('draw_seed') if isinstance(report, dict) and isinstance(report.get('draw_seed'), str) else None
for d in (report.get('disagreements') if isinstance(report, dict) else None) or []:
    for field in ('input', 'expected_a', 'expected_b'):
        path = bad(d.get(field), field) if isinstance(d, dict) else None
        if path:
            print(json.dumps({'id': str(d.get('id')), 'path': path, 'draw_seed': draw_seed}))
            sys.exit(0)
print('null')
`;

function nonFiniteInKeytoolReport(stdout: string): { readonly detail: string; readonly drawSeed?: string } | undefined {
  const proc = Bun.spawnSync(["python3", "-c", NON_FINITE_REPORT_PY], { stdin: Buffer.from(stdout), stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) return undefined;
  try {
    const hit = JSON.parse(proc.stdout.toString("utf8")) as { id: string; path: string; draw_seed?: string | null } | null;
    if (!hit) return undefined;
    const drawSeed = typeof hit.draw_seed === "string" && hit.draw_seed.trim() ? hit.draw_seed.trim() : undefined;
    return { detail: `disagreement ${hit.id} has ${hit.path} that is not a finite number`, ...(drawSeed ? { drawSeed } : {}) };
  } catch {
    return undefined;
  }
}

export interface GradeFailure {
  readonly ruleId: string;
  readonly summary?: string;
}

/** R-P22: one flagged candidate/oracle pair from keytool's copy check (candidate path is repo-relative). */
export interface OracleCopyMatch {
  readonly candidate: string;
  readonly oracle: string;
  readonly exactRun: number;
  readonly normRun: number;
}

export const ORACLE_COPY_DETECTED = "oracle_copy_detected";

export interface GradeResult {
  readonly accepted: boolean;
  /** Set when keytool refused to score the commit because its copy check flagged candidate code. */
  readonly copyMatches?: ReadonlyArray<OracleCopyMatch>;
  readonly headCommitSha: string;
  readonly keySha256: string;
  readonly casesSha256: string;
  readonly drawSeed?: string;
  readonly failedRuleIds: ReadonlyArray<string>;
  readonly failures?: ReadonlyArray<GradeFailure>;
  readonly canaryLeaked: boolean;
  readonly backend: "local" | "ci" | "remote";
  readonly receiptPath?: string;
  readonly gradedAt: string;
}

export interface Grader {
  readonly name: string;
  readonly backend: "local" | "ci" | "remote";
  grade(request: GradeRequest): Promise<GradeResult>;
}

export function assertCommitLockedGradeResult(request: GradeRequest, result: GradeResult): void {
  if (result.headCommitSha !== request.headCommitSha) {
    throw new Error(
      `Grade result commit mismatch: expected '${request.headCommitSha}', got '${result.headCommitSha}'.`,
    );
  }
  if (result.accepted && result.canaryLeaked) {
    throw new Error("Grade result cannot be accepted when canaryLeaked is true.");
  }
  if (result.accepted && result.failedRuleIds.length > 0) {
    throw new Error(
      `Grade result cannot be accepted with failed rules: ${result.failedRuleIds.join(", ")}.`,
    );
  }
}

export interface KeytoolCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type KeytoolCommandRunner = (
  cmd: ReadonlyArray<string>,
  cwd: string,
) => Promise<KeytoolCommandResult> | KeytoolCommandResult;

export interface KeytoolGraderOptions {
  readonly mode?: "oracle-grade" | "old-code-grade";
  readonly keytoolPath?: string;
  readonly pythonBin?: string;
  readonly runnerCommand?: string;
  readonly baseRunnerCommand?: string;
  readonly baseCwd?: string;
  readonly inputGen?: string;
  readonly inputsPath?: string;
  readonly seed?: string;
  readonly resolutionsPath?: string;
  readonly requestPath?: string;
  readonly sharedFiles?: ReadonlyArray<string>;
  readonly receiptOutDir?: string;
  readonly env?: Record<string, string | undefined>;
  readonly runCommand?: KeytoolCommandRunner;
}

function defaultKeytoolCommandRunner(cmd: ReadonlyArray<string>, cwd: string): KeytoolCommandResult {
  const proc = Bun.spawnSync([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

export function resolveKeytoolPath(
  explicitPath?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const direct = explicitPath?.trim() || env.TSTACK_ANSWER_KEY_TOOL?.trim();
  if (direct) {
    if (!existsSync(direct)) {
      throw new Error(`Configured keytool.py does not exist at '${direct}'.`);
    }
    return direct;
  }
  const driverDir = dirname(fileURLToPath(import.meta.url));
  const home = env.HOME?.trim() || homedir();
  const candidates = [
    join(driverDir, "..", "..", "answer-key", "keytool.py"),
    join(home, ".claude", "skills", "answer-key", "keytool.py"),
    join(home, ".codex", "skills", "answer-key", "keytool.py"),
    join(home, ".agents", "skills", "answer-key", "keytool.py"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "Could not locate answer-key/keytool.py; set TSTACK_ANSWER_KEY_TOOL or pass keytoolPath.",
  );
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function parseOracleDisagreementReport(
  stdout: string,
  fallback: {
    readonly attempt: number;
    readonly commitSha: string;
    readonly modelA: string;
    readonly familyA: string;
    readonly modelB: string;
    readonly familyB: string;
    readonly drawSeed?: string;
  },
): OracleDisagreementReport {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim());
  } catch (err) {
    const nonFinite = nonFiniteInKeytoolReport(stdout);
    if (nonFinite) {
      throw new NonFiniteNumberError(`keytool.py oracle-grade ${nonFinite.detail}`, nonFinite.drawSeed ?? fallback.drawSeed);
    }
    throw new Error(
      `keytool.py oracle-grade exited 3 (DISAGREEMENTS) with invalid JSON stdout (${err instanceof Error ? err.message : String(err)}): ${stdout.trim()}`,
    );
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`keytool.py oracle-grade exited 3 with non-object JSON stdout: ${stdout.trim()}`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.status !== "DISAGREEMENTS") {
    throw new Error(
      `keytool.py oracle-grade exited 3 with unexpected status '${String(obj.status)}': ${stdout.trim()}`,
    );
  }
  const drawSeed = typeof obj.draw_seed === "string" ? obj.draw_seed.trim() : "";
  if (!drawSeed) {
    throw new Error(`keytool.py oracle-grade exited 3 without required 'draw_seed': ${stdout.trim()}`);
  }
  if (!Array.isArray(obj.disagreements) || obj.disagreements.length === 0) {
    throw new Error(`keytool.py oracle-grade exited 3 without non-empty 'disagreements' array: ${stdout.trim()}`);
  }
  const rawLiteralsById = new Map<
    string,
    { readonly input_json?: string; readonly expected_a_json?: string; readonly expected_b_json?: string }
  >();
  try {
    const pyLit = Bun.spawnSync(
      [
        "python3",
        "-c",
        [
          "import json, sys",
          "def canon(o): return json.dumps(o, sort_keys=True, separators=(',', ':'))",
          "data = json.loads(sys.stdin.read())",
          "out = []",
          "for d in (data.get('disagreements') or []):",
          "    if isinstance(d, dict) and isinstance(d.get('id'), str):",
          "        out.append({'id': d['id'].strip(), 'input_json': canon(d.get('input')), 'expected_a_json': canon(d.get('expected_a')), 'expected_b_json': canon(d.get('expected_b'))})",
          "print(json.dumps(out))",
        ].join("\n"),
      ],
      { stdin: Buffer.from(stdout.trim(), "utf8"), stdout: "pipe", stderr: "pipe" },
    );
    if (pyLit.exitCode === 0) {
      const items = JSON.parse(pyLit.stdout.toString("utf8")) as Array<{
        id: string;
        input_json?: string;
        expected_a_json?: string;
        expected_b_json?: string;
      }>;
      for (const item of items) {
        rawLiteralsById.set(item.id, item);
      }
    }
  } catch {
    // Fallback to JS-serialized literals if Python helper is unavailable.
  }

  const disagreements: OracleDisagreementCase[] = [];
  for (let i = 0; i < obj.disagreements.length; i += 1) {
    const item = obj.disagreements[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`keytool.py oracle-grade disagreements[${i}] must be an object: ${stdout.trim()}`);
    }
    const d = item as Record<string, unknown>;
    const id = typeof d.id === "string" ? d.id.trim() : "";
    const layer = typeof d.layer === "string" ? d.layer.trim() : "";
    const ruleA = typeof d.rule_a === "string" ? d.rule_a.trim() : "";
    const ruleB = typeof d.rule_b === "string" ? d.rule_b.trim() : ruleA;
    if (!id || !layer || !ruleA || !("input" in d) || !("expected_a" in d) || !("expected_b" in d)) {
      throw new Error(`keytool.py oracle-grade disagreements[${i}] is missing required fields: ${stdout.trim()}`);
    }
    const lit = rawLiteralsById.get(id);
    disagreements.push({
      id,
      layer,
      rule_a: ruleA,
      rule_b: ruleB,
      input: d.input,
      expected_a: d.expected_a,
      expected_b: d.expected_b,
      ...(lit?.input_json ? { input_json: lit.input_json } : {}),
      ...(lit?.expected_a_json ? { expected_a_json: lit.expected_a_json } : {}),
      ...(lit?.expected_b_json ? { expected_b_json: lit.expected_b_json } : {}),
    });
  }
  return {
    status: "DISAGREEMENTS",
    mode: "two_family_oracle",
    attempt: typeof obj.attempt === "number" ? obj.attempt : fallback.attempt,
    commitSha: typeof obj.commit_sha === "string" && obj.commit_sha.trim() ? obj.commit_sha.trim() : fallback.commitSha,
    drawSeed,
    inputsSha256: typeof obj.inputs_sha256 === "string" ? obj.inputs_sha256.trim() : "",
    modelA: typeof obj.model_a === "string" && obj.model_a.trim() ? obj.model_a.trim() : fallback.modelA,
    familyA: typeof obj.family_a === "string" && obj.family_a.trim() ? obj.family_a.trim() : fallback.familyA,
    modelB: typeof obj.model_b === "string" && obj.model_b.trim() ? obj.model_b.trim() : fallback.modelB,
    familyB: typeof obj.family_b === "string" && obj.family_b.trim() ? obj.family_b.trim() : fallback.familyB,
    agreedCount: typeof obj.agreed_count === "number" ? obj.agreed_count : 0,
    totalCount: typeof obj.total_count === "number" ? obj.total_count : disagreements.length,
    disagreements,
    rawStdout: stdout.trim(),
  };
}

/**
 * Concrete local `Grader` backed by `keytool.py oracle-grade` / `old-code-grade`.
 * Always returns rule IDs only on failure (never leaks oracle internals or hidden inputs)
 * and enforces commit-SHA-locked grading via `assertCommitLockedGradeResult`.
 */
export class KeytoolGrader implements Grader {
  readonly name = "keytool";
  readonly backend = "local" as const;
  private readonly opts: KeytoolGraderOptions;
  private readonly runCmd: KeytoolCommandRunner;

  constructor(opts: KeytoolGraderOptions = {}) {
    this.opts = opts;
    this.runCmd = opts.runCommand ?? defaultKeytoolCommandRunner;
  }

  /**
   * Returns true when the grader has the required candidate runner and input source
   * (or an injected custom `runCommand` for testing).
   */
  isConfigured(): boolean {
    if (this.opts.runCommand) return true;
    const mode = this.opts.mode ?? "oracle-grade";
    const hasInputsPath = Boolean(this.opts.inputsPath?.trim());
    const hasInputGen = Boolean(this.opts.inputGen?.trim());
    const hasExclusiveInput = hasInputsPath !== hasInputGen;
    if (!hasExclusiveInput || !this.opts.runnerCommand?.trim()) return false;
    if (mode === "old-code-grade") {
      return Boolean(this.opts.baseRunnerCommand?.trim());
    }
    return true;
  }

  async grade(request: GradeRequest): Promise<GradeResult> {
    if (!FULL_SHA_RE.test(request.headCommitSha)) {
      throw new Error(`Invalid headCommitSha '${request.headCommitSha}' (expected 40-hex SHA).`);
    }
    if (!FULL_SHA_RE.test(request.baseCommitSha)) {
      throw new Error(`Invalid baseCommitSha '${request.baseCommitSha}' (expected 40-hex SHA).`);
    }
    if (request.copyBaseSha !== undefined && !FULL_SHA_RE.test(request.copyBaseSha)) {
      throw new Error(`Invalid copyBaseSha '${request.copyBaseSha}' (expected 40-hex SHA).`);
    }
    const env = this.opts.env ?? process.env;
    const keytoolPath = this.opts.runCommand
      ? this.opts.keytoolPath?.trim() || env.TSTACK_ANSWER_KEY_TOOL?.trim() || "keytool.py"
      : resolveKeytoolPath(this.opts.keytoolPath, env);
    const pythonBin = this.opts.pythonBin?.trim() || "python3";
    const mode = this.opts.mode ?? "oracle-grade";

    const args: string[] = [pythonBin, keytoolPath, mode];
    if (mode === "oracle-grade") {
      if (request.oracles.length < 2) {
        throw new Error(
          `KeytoolGrader (oracle-grade) requires 2 cross-family oracles; got ${request.oracles.length}.`,
        );
      }
      const [oracleA, oracleB] = request.oracles;
      if (oracleA!.family === oracleB!.family) {
        throw new Error(
          `KeytoolGrader cross-family violation: both oracles belong to family '${oracleA!.family}'.`,
        );
      }
      const cmdA = oracleA!.rawCommand !== undefined ? oracleA!.rawCommand : oracleA!.runnerCommand.join(" ");
      const cmdB = oracleB!.rawCommand !== undefined ? oracleB!.rawCommand : oracleB!.runnerCommand.join(" ");
      if (!cmdA.trim() || !cmdB.trim()) {
        throw new Error("KeytoolGrader requires non-empty oracle runner commands.");
      }
      if (!this.opts.runCommand && !this.opts.runnerCommand?.trim()) {
        throw new Error(
          "KeytoolGrader (oracle-grade) requires runnerCommand (--grade-runner) and inputs (--grade-inputs or --grade-input-gen).",
        );
      }
      args.push(
        "--oracle-a",
        cmdA,
        "--model-a",
        oracleA!.model,
        "--oracle-b",
        cmdB,
        "--model-b",
        oracleB!.model,
      );
      if (this.opts.runnerCommand?.trim()) {
        args.push("--runner", this.opts.runnerCommand.trim());
      }
    } else {
      if (!this.opts.baseRunnerCommand?.trim() || !this.opts.runnerCommand?.trim()) {
        throw new Error(
          "KeytoolGrader (old-code-grade) requires both baseRunnerCommand and runnerCommand.",
        );
      }
      args.push(
        "--base-runner",
        this.opts.baseRunnerCommand.trim(),
        "--runner",
        this.opts.runnerCommand.trim(),
        "--base-ref",
        request.baseCommitSha,
      );
      if (this.opts.baseCwd?.trim()) {
        args.push("--base-cwd", this.opts.baseCwd.trim());
      }
    }

    const hasInputsPath = Boolean(this.opts.inputsPath?.trim());
    const hasInputGen = Boolean(this.opts.inputGen?.trim());
    if (hasInputsPath && hasInputGen) {
      throw new Error(
        `KeytoolGrader (${mode}) accepts either --grade-inputs or --grade-input-gen, not both.`,
      );
    }
    if (!this.opts.runCommand && !hasInputGen && !hasInputsPath) {
      throw new Error(
        `KeytoolGrader (${mode}) requires an input source (--grade-inputs or --grade-input-gen).`,
      );
    }

    args.push(
      "--repo",
      request.repoRoot,
      "--commit-sha",
      request.headCommitSha,
      "--attempt",
      String(request.attempt),
    );
    if (this.opts.inputGen?.trim()) {
      args.push("--input-gen", this.opts.inputGen.trim());
    }
    if (this.opts.inputsPath?.trim()) {
      args.push("--inputs", this.opts.inputsPath.trim());
    }
    const effectiveSeed = request.seed?.trim() || this.opts.seed?.trim();
    if (effectiveSeed) {
      args.push("--seed", effectiveSeed);
    }
    const effectiveResolutionsPath = request.resolutionsPath?.trim() || this.opts.resolutionsPath?.trim();
    if (mode === "oracle-grade" && effectiveResolutionsPath) {
      args.push("--resolutions", effectiveResolutionsPath);
    }
    const effectiveRequestPath = request.requestPath?.trim() || this.opts.requestPath?.trim();
    if (mode === "oracle-grade" && effectiveRequestPath) {
      args.push("--request-file", effectiveRequestPath);
    }
    if (mode === "oracle-grade") {
      const seenShared = new Set<string>(effectiveRequestPath ? [effectiveRequestPath] : []);
      for (const rawShared of [...(this.opts.sharedFiles ?? []), ...(request.sharedFiles ?? [])]) {
        const trimmed = rawShared.trim();
        if (!trimmed || seenShared.has(trimmed)) continue;
        seenShared.add(trimmed);
        args.push("--shared-file", trimmed);
      }
    }
    if (request.requiredRules && request.requiredRules.length > 0) {
      const normalizedRules = [...new Set(request.requiredRules.map((r) => r.trim()).filter(Boolean))].sort();
      if (normalizedRules.length > 0) {
        args.push("--require-rules", encodeRequireRulesArg(normalizedRules));
      }
    }
    if (request.trackedFiles.length > 0) {
      args.push("--files", ...request.trackedFiles);
      if (mode === "oracle-grade" && request.oracleFiles && request.oracleFiles.length > 0) {
        const textCandidates = filterUtf8TextTrackedFiles(request.repoRoot, request.trackedFiles);
        if (textCandidates.length === 0) {
          throw new Error(
            "KeytoolGrader (oracle-grade) --oracle-files requires at least one UTF-8 text file in trackedFiles.",
          );
        }
        // #111: oracles are written on the base code; keytool ignores in-order runs both sides share with it.
        args.push("--copy-base-ref", request.copyBaseSha ?? request.baseCommitSha);
        args.push("--candidate-files", ...textCandidates, "--oracle-files", ...request.oracleFiles);
      }
    }
    const receiptPath = this.opts.receiptOutDir
      ? join(this.opts.receiptOutDir, `grade-attempt-${request.attempt}-${request.headCommitSha.slice(0, 12)}.json`)
      : undefined;
    if (receiptPath) {
      args.push("--receipt-out", receiptPath);
    }
    args.push("--json");

    const res = await this.runCmd(args, request.repoRoot);
    if (mode === "oracle-grade" && res.exitCode === 3) {
      const [oracleA, oracleB] = request.oracles;
      const report = parseOracleDisagreementReport(res.stdout, {
        attempt: request.attempt,
        commitSha: request.headCommitSha,
        modelA: oracleA?.model ?? "oracle_a",
        familyA: oracleA?.family ?? "unknown",
        modelB: oracleB?.model ?? "oracle_b",
        familyB: oracleB?.family ?? "unknown",
        ...(effectiveSeed ? { drawSeed: effectiveSeed } : {}),
      });
      throw new GradeOracleDisagreementError(report);
    }
    if (res.exitCode !== 0 && res.exitCode !== 1) {
      const stderrText = res.stderr.trim();
      if (
        mode === "oracle-grade" &&
        res.exitCode === 2 &&
        stderrText.includes("--copy-base-ref") &&
        stderrText.includes("unrecognized arguments")
      ) {
        throw new Error(
          `KeytoolGrader requires a newer b-stack answer-key/keytool.py that supports --copy-base-ref (resolved: ${keytoolPath}). Update your installed b-stack answer-key skill or point TSTACK_ANSWER_KEY_TOOL to an updated keytool.py.`,
        );
      }
      const stdoutText = res.stdout.trim();
      const detail =
        stderrText && stdoutText && stderrText !== stdoutText
          ? `stderr=${stderrText}\nstdout=${stdoutText}`
          : stderrText || stdoutText;
      const marked = detail.split("\n").find((l) => l.includes(NON_FINITE_MARKER));
      if (marked) {
        const seedMatch = marked.match(/\(seed=([^)]+?)(?::g\d+)?\)/u);
        const nonFiniteSeed = seedMatch?.[1]?.trim() || effectiveSeed;
        throw new NonFiniteNumberError(
          marked.slice(marked.indexOf(NON_FINITE_MARKER) + NON_FINITE_MARKER.length + 1).trim(),
          nonFiniteSeed,
        );
      }
      throw new Error(`keytool.py ${mode} failed with exit ${res.exitCode}: ${detail}`);
    }
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(res.stdout.trim()) as unknown;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new Error("expected JSON object");
      }
      parsed = raw as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `keytool.py ${mode} returned invalid JSON (exit ${res.exitCode}): ${err instanceof Error ? err.message : String(err)}; stderr=${res.stderr.trim()}; stdout=${res.stdout.trim()}`,
      );
    }

    // Strict receipt parsing: NEVER infer acceptance or commit SHA from missing/empty JSON fields.
    if (typeof parsed.accepted !== "boolean") {
      throw new Error(
        `keytool.py ${mode} JSON receipt missing required boolean 'accepted' field.`,
      );
    }
    const headCommitSha =
      typeof parsed.commit_sha === "string"
        ? parsed.commit_sha.trim()
        : typeof parsed.headCommitSha === "string"
          ? parsed.headCommitSha.trim()
          : "";
    if (!FULL_SHA_RE.test(headCommitSha)) {
      throw new Error(
        `keytool.py ${mode} JSON receipt missing valid 40-hex 'commit_sha' field (got '${headCommitSha}').`,
      );
    }

    // R-P22: a copy flag is its own outcome. keytool marks every rule failing because nothing was scored, so the
    // builder gets the flagged files instead of a list of rules it never failed.
    const copyMatches = parsed.status === ORACLE_COPY_DETECTED ? parseOracleCopyMatches(parsed.copy_check, request.repoRoot) : undefined;
    // Actual keytool.py field is 'failing_rules'; also accept 'failed_rule_ids' / 'failedRuleIds'.
    const failedRuleIds = copyMatches ? [ORACLE_COPY_DETECTED] : [
      ...new Set([
        ...parseStringArray(parsed.failing_rules),
        ...parseStringArray(parsed.failed_rule_ids),
        ...parseStringArray(parsed.failedRuleIds),
        ...parseStringArray(parsed.failed_rules),
      ]),
    ];
    const canaryLeaked = parsed.canary_leaked === true || parsed.canaryLeaked === true;
    const accepted = parsed.accepted && res.exitCode === 0 && !canaryLeaked && failedRuleIds.length === 0;

    // Actual keytool.py digest field is 'inputs_sha256'; also accept 'cases_sha256' / 'casesSha256'.
    const casesSha256 =
      typeof parsed.inputs_sha256 === "string" && parsed.inputs_sha256.trim().length > 0
        ? parsed.inputs_sha256.trim()
        : typeof parsed.cases_sha256 === "string" && parsed.cases_sha256.trim().length > 0
          ? parsed.cases_sha256.trim()
          : typeof parsed.casesSha256 === "string" && parsed.casesSha256.trim().length > 0
            ? parsed.casesSha256.trim()
            : "";
    if (!casesSha256) {
      throw new Error(
        `keytool.py ${mode} JSON receipt missing required 'inputs_sha256' / 'cases_sha256' digest.`,
      );
    }

    const keySha256 =
      typeof parsed.key_sha256 === "string" && parsed.key_sha256.trim().length > 0
        ? parsed.key_sha256.trim()
        : typeof parsed.keySha256 === "string" && parsed.keySha256.trim().length > 0
          ? parsed.keySha256.trim()
          : request.keySha256 ?? sha256Text(request.oracles.map((o) => o.oracleSha256).join(":"));

    const drawSeed =
      typeof parsed.draw_seed === "string" && parsed.draw_seed.trim().length > 0
        ? parsed.draw_seed.trim()
        : request.seed?.trim() || undefined;

    const result: GradeResult = {
      accepted,
      ...(copyMatches ? { copyMatches } : {}),
      headCommitSha,
      keySha256,
      casesSha256,
      ...(drawSeed ? { drawSeed } : {}),
      failedRuleIds,
      ...(failedRuleIds.length > 0
        ? { failures: failedRuleIds.map((ruleId) => ({ ruleId })) }
        : {}),
      canaryLeaked,
      backend: "local",
      ...(receiptPath ? { receiptPath } : {}),
      gradedAt: typeof parsed.graded_at === "string" ? parsed.graded_at : new Date().toISOString(),
    };

    assertCommitLockedGradeResult(request, result);
    return result;
  }
}

function parseOracleCopyMatches(raw: unknown, repoRoot: string): ReadonlyArray<OracleCopyMatch> {
  const matches =
    typeof raw === "object" && raw !== null && Array.isArray((raw as { matches?: unknown }).matches)
      ? ((raw as { matches: unknown[] }).matches)
      : [];
  const withSlash = (p: string): string => (p.endsWith("/") ? p : `${p}/`);
  let realRoot = repoRoot;
  try {
    realRoot = realpathSync(repoRoot);
  } catch {
    // The repo may be gone by now; the path as given is still worth trying.
  }
  const roots = [...new Set([withSlash(repoRoot), withSlash(realRoot)])];
  const relative = (p: string): string => {
    const root = roots.find((r) => p.startsWith(r));
    return root ? p.slice(root.length) : p;
  };
  const out: OracleCopyMatch[] = [];
  for (const m of matches) {
    if (typeof m !== "object" || m === null) continue;
    const rec = m as Record<string, unknown>;
    if (rec.flagged !== true || typeof rec.candidate !== "string" || typeof rec.oracle !== "string") continue;
    out.push({
      candidate: relative(rec.candidate),
      oracle: basename(rec.oracle),
      exactRun: typeof rec.exact_run === "number" ? rec.exact_run : 0,
      normRun: typeof rec.norm_run === "number" ? rec.norm_run : 0,
    });
  }
  return out;
}

/** R-P22: the builder's feedback for a copy flag names each flagged file and the oracle it matched. */
export function describeOracleCopyDetected(headSha: string, matches: ReadonlyArray<OracleCopyMatch>): string {
  const lines = [
    `Answer-key grade failed on commit ${headSha}: ${ORACLE_COPY_DETECTED}. No rule was scored; this is a copy flag, not a rule failure.`,
    "The copy check found code in your commit that matches a hidden oracle:",
    ...(matches.length > 0
      ? matches.map(
          (m) => `- \`${m.candidate}\` matches oracle \`${m.oracle}\` (longest exact run ${m.exactRun} tokens, longest renamed-identifier run ${m.normRun} tokens)`,
        )
      : ["- (keytool did not name the flagged file)"]),
    "Rewrite your own logic in the flagged file(s). The runner-protocol frame from your brief is shared, so its lines never count as copying; everything beyond the frame must be your own code.",
  ];
  return lines.join("\n");
}

export interface SubprocessTimeoutResult {
  readonly spawned: boolean;
  readonly spawnError?: string;
  readonly timedOut: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs a subprocess directly via execv (NO shell) in its own process group (`detached: true` on POSIX)
 * with bounded stream reads and process-group `SIGTERM` -> bounded `SIGKILL` cleanup so even
 * pipe-holding descendants are terminated cleanly on timeout.
 */
export async function runSubprocessWithTimeout(params: {
  readonly argv: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly stdin?: string | Uint8Array;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly signal?: AbortSignal;
  /** Called with the child's process-group id (its pid) right after spawn, so callers can reap leftover descendants. */
  readonly onSpawn?: (processGroupId: number) => void;
}): Promise<SubprocessTimeoutResult> {
  const timeoutMs = params.timeoutMs ?? 30_000;
  const killGraceMs = params.killGraceMs ?? 1_500;
  if (params.argv.length === 0) {
    return { spawned: false, spawnError: "empty argv", timedOut: false, exitCode: -1, stdout: "", stderr: "" };
  }
  if (params.signal?.aborted) {
    return { spawned: false, spawnError: "aborted", timedOut: true, exitCode: -1, stdout: "", stderr: "" };
  }
  const useProcessGroup = process.platform !== "win32";

  return new Promise<SubprocessTimeoutResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let exitCode = -1;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    let child: ReturnType<typeof spawnNodeChild>;
    try {
      child = spawnNodeChild(params.argv[0]!, params.argv.slice(1), {
        ...(params.cwd ? { cwd: params.cwd } : {}),
        env: {
          ...process.env,
          ...(params.env ?? {}),
          PYTHONHASHSEED: "0",
          TZ: "UTC",
          PYTHONUTF8: "1",
          PYTHONDONTWRITEBYTECODE: "1",
        },
        detached: useProcessGroup,
        stdio: [params.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        spawned: false,
        spawnError: err instanceof Error ? err.message : String(err),
        timedOut: false,
        exitCode: -1,
        stdout: "",
        stderr: "",
      });
      return;
    }
    if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
      params.onSpawn?.(child.pid);
    }

    const signalTree = (sig: NodeJS.Signals): void => {
      const pid = child.pid;
      if (useProcessGroup && typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, sig);
        } catch {
          // Process group may already have exited.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Child may already have exited.
      }
    };

    const isProcessGroupAlive = (pid: number): boolean => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    };

    let onAbort: (() => void) | undefined;
    const finish = (result: SubprocessTimeoutResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (onAbort && params.signal) params.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    if (params.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(typeof params.stdin === "string" ? Buffer.from(params.stdin, "utf8") : params.stdin);
    }

    child.once("error", (err) => {
      finish({
        spawned: false,
        spawnError: err.message,
        timedOut: false,
        exitCode: -1,
        stdout,
        stderr,
      });
    });

    child.once("close", (code) => {
      exitCode = typeof code === "number" ? code : -1;
      const pid = child.pid;
      if (timedOut && useProcessGroup && typeof pid === "number" && pid > 0 && isProcessGroupAlive(pid)) {
        // Leader exited after SIGTERM, but descendants in the process group are still running (e.g. ignoring SIGTERM).
        // Keep the escalation timer active so SIGKILL terminates the entire process group.
        return;
      }
      finish({ spawned: true, timedOut, exitCode, stdout, stderr });
    });

    const triggerTermination = (): void => {
      if (settled || timedOut) return;
      timedOut = true;
      if (timer) clearTimeout(timer);
      signalTree("SIGTERM");
      child.stdout?.destroy();
      child.stderr?.destroy();
      const pid = child.pid;
      if (!useProcessGroup || typeof pid !== "number" || pid <= 0) {
        killTimer = setTimeout(() => {
          signalTree("SIGKILL");
          killTimer = setTimeout(() => {
            finish({ spawned: true, timedOut: true, exitCode: -1, stdout, stderr });
          }, 50);
        }, killGraceMs);
        return;
      }
      const deadline = Date.now() + killGraceMs;
      let sigkillSent = false;
      let sigkillDeadline = 0;
      const pollCleanup = (): void => {
        if (settled) return;
        if (!isProcessGroupAlive(pid)) {
          finish({ spawned: true, timedOut: true, exitCode: -1, stdout, stderr });
          return;
        }
        const now = Date.now();
        if (!sigkillSent && now >= deadline) {
          sigkillSent = true;
          signalTree("SIGKILL");
          sigkillDeadline = now + 500;
        } else if (sigkillSent && now >= sigkillDeadline) {
          finish({ spawned: true, timedOut: true, exitCode: -1, stdout, stderr });
          return;
        }
        killTimer = setTimeout(pollCleanup, 25);
      };
      killTimer = setTimeout(pollCleanup, 25);
    };

    timer = setTimeout(triggerTermination, timeoutMs);
    if (params.signal) {
      onAbort = triggerTermination;
      if (params.signal.aborted) {
        triggerTermination();
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

export type JsonProtocolCheckResult =
  | { readonly ok: true; readonly values: ReadonlyArray<unknown>; readonly rawStdout: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Runs a keytool-compatible JSON runner or oracle directly via execv (NO shell),
 * feeding `{ cases: [{ layer, input }, ...] }` on stdin and validating
 * `{ status: "ok", results: [{ ok: true, value: ... }, ...] }` on stdout.
 */
export async function runJsonProtocolCommand(params: {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly fixtures: ReadonlyArray<PublicFixtureCase>;
  readonly casesPayloadJson?: string;
  readonly expectedCaseCount?: number;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
  readonly label?: string;
  readonly signal?: AbortSignal;
  readonly onSpawn?: (processGroupId: number) => void;
}): Promise<JsonProtocolCheckResult> {
  const label = params.label ?? "runner";
  if (params.argv.length === 0) {
    return { ok: false, reason: `${label} argv is empty.` };
  }
  const expectedCount = params.expectedCaseCount ?? params.fixtures.length;
  if (!params.casesPayloadJson && params.fixtures.length === 0) {
    return { ok: false, reason: `${label} probe requires at least one public fixture.` };
  }
  const payload =
    params.casesPayloadJson ??
    JSON.stringify({
      cases: params.fixtures.map((f) => ({ layer: f.layer, input: f.input })),
    });
  const timeoutMs = params.timeoutMs ?? 30_000;

  const sub = await runSubprocessWithTimeout({
    argv: params.argv,
    cwd: params.cwd,
    stdin: payload,
    env: params.env,
    timeoutMs,
    signal: params.signal,
    onSpawn: params.onSpawn,
  });
  if (!sub.spawned) {
    return {
      ok: false,
      reason: `Failed to spawn ${label} (${params.argv[0]}): ${sub.spawnError ?? "unknown error"}`,
    };
  }
  if (sub.timedOut) {
    return { ok: false, reason: `${label} timed out after ${timeoutMs}ms.` };
  }
  const { exitCode, stdout, stderr } = sub;
  if (exitCode !== 0) {
    const stderrText = stderr.trim();
    const stdoutText = stdout.trim();
    const detail =
      stderrText && stdoutText && stderrText !== stdoutText
        ? `stderr=${stderrText}\nstdout=${stdoutText}`
        : stderrText || stdoutText;
    return { ok: false, reason: `${label} exited ${exitCode}${detail ? `: ${detail}` : ""}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch (err) {
    return {
      ok: false,
      reason: `${label} wrote non-JSON stdout (${err instanceof Error ? err.message : String(err)}): ${stdout.trim()}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: `${label} stdout must be a JSON object.` };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.status !== "ok") {
    return { ok: false, reason: `${label} returned status '${String(obj.status)}' (expected 'ok').` };
  }
  if (!Array.isArray(obj.results) || obj.results.length !== expectedCount) {
    return {
      ok: false,
      reason: `${label} returned ${Array.isArray(obj.results) ? obj.results.length : "non-array"} result(s), expected ${expectedCount}.`,
    };
  }
  const values: unknown[] = [];
  for (let i = 0; i < obj.results.length; i += 1) {
    const item = obj.results[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, reason: `${label} results[${i}] must be a JSON object.` };
    }
    const r = item as Record<string, unknown>;
    if (r.ok !== true) {
      return {
        ok: false,
        reason: `${label} results[${i}] reported ok=${String(r.ok)}${typeof r.error === "string" ? ` (${r.error})` : ""}.`,
      };
    }
    if (!("value" in r)) {
      return { ok: false, reason: `${label} results[${i}] is missing required 'value' field.` };
    }
    values.push(r.value);
  }
  const overflow = findOverflowingFloat(stdout.trim(), (p) => ({
    results: (isRecord(p) && Array.isArray(p.results) ? p.results : []).map((r) => ({ value: isRecord(r) ? r.value : undefined })),
  }));
  if (overflow) {
    return {
      ok: false,
      reason: `${label} output ${overflow} is a number literal that overflows to infinity. JSON has no Infinity or NaN; return finite numbers only.`,
    };
  }
  return { ok: true, values, rawStdout: stdout.trim() };
}

/**
 * Merges and deduplicates raw JSON case lists using Python's exact `_canon` (preserving
 * int vs float distinctions like `1` vs `1.0` that JS `JSON.parse` collapses) and builds
 * the exact runner stdin JSON payload `{"cases": [{"layer": ..., "input": ...}, ...]}`.
 *
 * When `draws` is provided, each draw is merged with the EXACT `input-gen-wrapper.py`
 * dedup, rule-reassignment, and post-dedup `requiredRules` coverage rules so pre-build
 * cross-check sees identical `(layer, rule, input)` triples to `keytool.py`.
 */
export async function mergeRawCasesWithPython(params: {
  readonly rawSources?: ReadonlyArray<string>;
  readonly draws?: ReadonlyArray<{
    readonly seed: string;
    readonly sources: ReadonlyArray<string>;
    readonly includeInMerged?: boolean;
  }>;
  readonly publicFixturesJson?: string;
  readonly requiredRules?: ReadonlyArray<string>;
  readonly timeoutMs?: number;
}): Promise<
  | {
      readonly ok: true;
      readonly casesJson: string;
      readonly runnerPayloadJson: string;
      readonly caseCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly missingByDraw?: ReadonlyArray<{ readonly seed: string; readonly missing: ReadonlyArray<string> }>;
    }
> {
  const pyScript = [
    "import json, sys",
    "def canon(obj): return json.dumps(obj, sort_keys=True, separators=(',', ':'))",
    "def parse_cases(raw_src):",
    "    parsed = json.loads(raw_src)",
    "    cases = parsed.get('cases') if isinstance(parsed, dict) else parsed",
    "    if not isinstance(cases, list):",
    "        raise ValueError('raw case source must be a list or {\"cases\": [...]}')",
    "    out = []",
    "    for c in cases:",
    "        if not isinstance(c, dict):",
    "            raise ValueError('case must be a JSON object')",
    "        layer = c.get('layer')",
    "        rule = c.get('rule')",
    "        inp = c.get('input')",
    "        if not isinstance(layer, str) or not layer.strip() or not isinstance(rule, str) or not rule.strip() or not isinstance(inp, dict):",
    "            raise ValueError('case missing string layer/rule or dict input')",
    "        out.append({'layer': layer.strip(), 'rule': rule.strip(), 'input': inp})",
    "    return out",
    "def merge_one_draw(sources, req_rules):",
    "    merged = []",
    "    key_to_idx = {}",
    "    rule_counts = {}",
    "    for raw_src in sources:",
    "        for c in parse_cases(raw_src):",
    "            key = (c['layer'], canon(c['input']))",
    "            rule = c['rule']",
    "            if key in key_to_idx:",
    "                prev_idx = key_to_idx[key]",
    "                prev_rule = merged[prev_idx]['rule']",
    "                if prev_rule != rule and rule_counts.get(rule, 0) == 0 and rule_counts.get(prev_rule, 0) > 1:",
    "                    rule_counts[prev_rule] -= 1",
    "                    merged[prev_idx]['rule'] = rule",
    "                    rule_counts[rule] = rule_counts.get(rule, 0) + 1",
    "                continue",
    "            key_to_idx[key] = len(merged)",
    "            rule_counts[rule] = rule_counts.get(rule, 0) + 1",
    "            merged.append({'layer': c['layer'], 'rule': rule, 'input': c['input']})",
    "    missing = [r for r in req_rules if rule_counts.get(r, 0) == 0]",
    "    return merged, missing",
    "req = json.loads(sys.stdin.read())",
    "req_rules = req.get('required_rules') or []",
    "draws = req.get('draws') or []",
    "all_cases = []",
    "seen_global = set()",
    "missing_by_draw = []",
    "for d in draws:",
    "    draw_merged, missing = merge_one_draw(d['sources'], req_rules)",
    "    if missing:",
    "        missing_by_draw.append({'seed': d['seed'], 'missing': missing})",
    "    if d.get('include_in_merged', True):",
    "        for c in draw_merged:",
    "            gkey = (c['layer'], c['rule'], canon(c['input']))",
    "            if gkey in seen_global:",
    "                continue",
    "            seen_global.add(gkey)",
    "            all_cases.append(c)",
    "if missing_by_draw:",
    "    print(json.dumps({'ok': False, 'missing_by_draw': missing_by_draw}))",
    "    sys.exit(0)",
    "pub_json = req.get('public_fixtures_json')",
    "if pub_json:",
    "    for c in parse_cases(pub_json):",
    "        gkey = (c['layer'], c['rule'], canon(c['input']))",
    "        if gkey in seen_global:",
    "            continue",
    "        seen_global.add(gkey)",
    "        all_cases.append(c)",
    "for raw_src in (req.get('raw_sources') or []):",
    "    for c in parse_cases(raw_src):",
    "        gkey = (c['layer'], c['rule'], canon(c['input']))",
    "        if gkey in seen_global:",
    "            continue",
    "        seen_global.add(gkey)",
    "        all_cases.append(c)",
    "runner_payload = {'cases': [{'layer': c['layer'], 'input': c['input']} for c in all_cases]}",
    "print(json.dumps({",
    "    'ok': True,",
    "    'cases_json': json.dumps(all_cases, separators=(',', ':')),",
    "    'runner_payload_json': json.dumps(runner_payload, separators=(',', ':')),",
    "    'case_count': len(all_cases),",
    "}))",
  ].join("\n");
  const res = await runSubprocessWithTimeout({
    argv: ["python3", "-c", pyScript],
    stdin: JSON.stringify({
      raw_sources: params.rawSources ?? [],
      draws: (params.draws ?? []).map((d) => ({
        seed: d.seed,
        sources: d.sources,
        include_in_merged: d.includeInMerged ?? true,
      })),
      public_fixtures_json: params.publicFixturesJson ?? "",
      required_rules: params.requiredRules ?? [],
    }),
    timeoutMs: params.timeoutMs ?? 15_000,
  });
  if (!res.spawned || res.timedOut || res.exitCode !== 0) {
    return {
      ok: false,
      reason: `Python case merge failed: ${res.spawnError ?? (res.timedOut ? "timed out" : (res.stderr || res.stdout).trim())}`,
    };
  }
  const out = JSON.parse(res.stdout.trim()) as
    | { ok: true; cases_json: string; runner_payload_json: string; case_count: number }
    | { ok: false; missing_by_draw: Array<{ seed: string; missing: string[] }> };
  if (!out.ok) {
    const summary = out.missing_by_draw.map((m) => `seed=${m.seed}: ${m.missing.join(", ")}`).join("; ");
    return {
      ok: false,
      reason: `Merged draw failed post-dedup required rule coverage (${summary}).`,
      missingByDraw: out.missing_by_draw,
    };
  }
  return {
    ok: true,
    casesJson: out.cases_json,
    runnerPayloadJson: out.runner_payload_json,
    caseCount: out.case_count,
  };
}

/**
 * Cross-checks raw JSON stdouts of Oracle A and Oracle B against `casesJson` using the EXACT
 * Python `keytool.py` `_json_equal` (`type(a) is not type(b)` so `1 != 1.0`), `_canon`, and
 * `_disagreement_id` implementation so pre-build rulings match grade-time IDs bit-for-bit.
 */
export async function crossCheckOracleOutputsWithPython(params: {
  readonly casesJson: string;
  readonly oracleAStdout: string;
  readonly oracleBStdout: string;
  readonly modelA: string;
  readonly modelB: string;
  readonly timeoutMs?: number;
}): Promise<ReadonlyArray<OracleDisagreementCase>> {
  const pyScript = [
    "import hashlib, json, sys",
    "def canon(obj): return json.dumps(obj, sort_keys=True, separators=(',', ':'))",
    "def json_equal(a, b):",
    "    if isinstance(a, bool) or isinstance(b, bool): return type(a) is type(b) and a == b",
    "    if isinstance(a, (int, float)) and isinstance(b, (int, float)): return a == b",
    "    if type(a) is not type(b): return False",
    "    if isinstance(a, list): return len(a) == len(b) and all(json_equal(x, y) for x, y in zip(a, b))",
    "    if isinstance(a, dict): return a.keys() == b.keys() and all(json_equal(a[k], b[k]) for k in a)",
    "    return a == b",
    "def disagreement_id(ma, mb, layer, inp_c, ra, ea, rb, eb):",
    "    payload = [ma, mb, layer, inp_c, ra, canon(ea), rb, canon(eb)]",
    "    return 'D-' + hashlib.sha256(canon(payload).encode()).hexdigest()[:10]",
    "req = json.loads(sys.stdin.read())",
    "cases = json.loads(req['cases_json'])",
    "vals_a = [r['value'] for r in json.loads(req['stdout_a'])['results']]",
    "vals_b = [r['value'] for r in json.loads(req['stdout_b'])['results']]",
    "if len(cases) != len(vals_a) or len(cases) != len(vals_b):",
    "    raise ValueError(f'length mismatch: cases={len(cases)}, a={len(vals_a)}, b={len(vals_b)}')",
    "diffs = []",
    "seen = set()",
    "for c, va, vb in zip(cases, vals_a, vals_b):",
    "    if json_equal(va, vb):",
    "        continue",
    "    inp_c = canon(c['input'])",
    "    ea_c = canon(va)",
    "    eb_c = canon(vb)",
    "    did = disagreement_id(req['model_a'], req['model_b'], c['layer'], inp_c, c['rule'], va, c['rule'], vb)",
    "    if did in seen:",
    "        continue",
    "    seen.add(did)",
    "    diffs.append({'id': did, 'layer': c['layer'], 'rule_a': c['rule'], 'rule_b': c['rule'], 'input': c['input'], 'expected_a': va, 'expected_b': vb, 'input_json': inp_c, 'expected_a_json': ea_c, 'expected_b_json': eb_c})",
    "print(json.dumps(diffs))",
  ].join("\n");
  const res = await runSubprocessWithTimeout({
    argv: ["python3", "-c", pyScript],
    stdin: JSON.stringify({
      cases_json: params.casesJson,
      stdout_a: params.oracleAStdout,
      stdout_b: params.oracleBStdout,
      model_a: params.modelA,
      model_b: params.modelB,
    }),
    timeoutMs: params.timeoutMs ?? 15_000,
  });
  if (!res.spawned || res.timedOut || res.exitCode !== 0) {
    throw new Error(
      `Python oracle cross-check failed: ${res.spawnError ?? (res.timedOut ? "timed out" : (res.stderr || res.stdout).trim())}`,
    );
  }
  return JSON.parse(res.stdout.trim()) as ReadonlyArray<OracleDisagreementCase>;
}

function filterUtf8TextTrackedFiles(repoRoot: string, trackedFiles: ReadonlyArray<string>): string[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const textFiles: string[] = [];
  for (const rel of trackedFiles) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      decoder.decode(buf);
      textFiles.push(rel);
    } catch {
      // Binary or non-UTF-8 asset: stays hashed in `--files`, excluded from text-only copy scan.
    }
  }
  return textFiles;
}

function quotePosixShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/u.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function commitHasTypeScriptStarterTools(repoRoot: string, commitSha: string): boolean {
  const hasTools =
    Bun.spawnSync(["git", "cat-file", "-e", `${commitSha}:scripts/tools.py`], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode === 0;
  const hasLock =
    Bun.spawnSync(["git", "cat-file", "-e", `${commitSha}:pnpm-lock.yaml`], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode === 0;
  return hasTools && hasLock;
}

export const PROVISION_TIMEOUT_MS = 600_000;
const PROVISION_KILL_GRACE_MS = 10_000;
const PROVISION_STDERR_TAIL_BYTES = 4096;

export type ProvisionTypeScriptStarterResult =
  | {
      readonly ok: true;
      readonly dir: string;
      readonly env: Record<string, string | undefined>;
      readonly nodePath?: string;
    }
  | {
      readonly ok: false;
      readonly kind: "provision";
      readonly reason: string;
    };

function tailStderr(stderr: string, maxChars = PROVISION_STDERR_TAIL_BYTES): string {
  const trimmed = stderr.trim();
  if (!trimmed) return "";
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(-maxChars);
}

/**
 * Provisions TypeScript starter dependencies (`scripts/tools.py install`, and `scripts/tools.py node`
 * for `node` runtimes) on its own bounded timeout so timed runner calls measure only the runner.
 */
export async function provisionTypeScriptStarter(params: {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly dir: string;
  readonly runtime: string;
  readonly env?: Record<string, string | undefined>;
  readonly runDir: string;
  readonly kept?: boolean;
  readonly timeoutMs?: number;
  readonly onSpawn?: (processGroupId: number) => void;
}): Promise<ProvisionTypeScriptStarterResult> {
  const callerEnv: Record<string, string | undefined> = params.env ? { ...params.env } : {};
  if (
    (params.runtime !== "bun" && params.runtime !== "node") ||
    !commitHasTypeScriptStarterTools(params.repoRoot, params.commitSha)
  ) {
    return { ok: true, dir: params.dir, env: callerEnv };
  }

  const callerToolsDir = typeof callerEnv.BSTACK_TOOLS_DIR === "string" ? callerEnv.BSTACK_TOOLS_DIR.trim() : "";
  let toolsDir: string;
  if (callerToolsDir.length > 0) {
    toolsDir = callerEnv.BSTACK_TOOLS_DIR!;
  } else {
    toolsDir = join(params.runDir, "provision-tools");
    mkdirSync(toolsDir, { recursive: true, mode: 0o700 });
    chmodSync(toolsDir, 0o700);
  }

  const timeoutMs = params.timeoutMs ?? PROVISION_TIMEOUT_MS;
  const installEnv: Record<string, string | undefined> = {
    ...callerEnv,
    CI: "1",
    BSTACK_TOOLS_DIR: toolsDir,
  };

  const inst = await runSubprocessWithTimeout({
    argv: ["python3", "scripts/tools.py", "install"],
    cwd: params.dir,
    env: installEnv,
    timeoutMs,
    killGraceMs: PROVISION_KILL_GRACE_MS,
    onSpawn: params.onSpawn,
  });

  if (!inst.spawned || inst.timedOut || inst.exitCode !== 0) {
    // Note: this does not remove nested apps/*/node_modules or the pnpm virtual store;
    // kept dirs reinstall every time anyway.
    rmSync(join(params.dir, "node_modules"), { recursive: true, force: true });
    const stderrTail = tailStderr(inst.stderr);
    const detail = stderrTail ? `\n${stderrTail}` : "";
    if (!inst.spawned) {
      return {
        ok: false,
        kind: "provision",
        reason: `Provisioning TypeScript starter dependencies failed to spawn scripts/tools.py install: ${inst.spawnError ?? "unknown error"}${detail}`,
      };
    }
    if (inst.timedOut) {
      return {
        ok: false,
        kind: "provision",
        reason: `Provisioning TypeScript starter dependencies timed out after ${timeoutMs}ms.${detail}`,
      };
    }
    return {
      ok: false,
      kind: "provision",
      reason: `Provisioning TypeScript starter dependencies failed (scripts/tools.py install exited ${inst.exitCode}).${detail}`,
    };
  }

  const resultEnv: Record<string, string | undefined> = {
    ...callerEnv,
    BSTACK_TOOLS_DIR: toolsDir,
  };

  let resolvedNodePath: string | undefined;
  if (params.runtime === "node") {
    const nodeProc = await runSubprocessWithTimeout({
      argv: ["python3", "scripts/tools.py", "node"],
      cwd: params.dir,
      env: installEnv,
      timeoutMs,
      killGraceMs: PROVISION_KILL_GRACE_MS,
      onSpawn: params.onSpawn,
    });
    const nodePath = nodeProc.stdout.trim();
    if (!nodeProc.spawned || nodeProc.timedOut || nodeProc.exitCode !== 0 || !nodePath) {
      const stderrTail = tailStderr(nodeProc.stderr);
      const detail = stderrTail ? `\n${stderrTail}` : "";
      if (!nodeProc.spawned) {
        return {
          ok: false,
          kind: "provision",
          reason: `Provisioning failed to spawn scripts/tools.py node: ${nodeProc.spawnError ?? "unknown error"}${detail}`,
        };
      }
      if (nodeProc.timedOut) {
        return {
          ok: false,
          kind: "provision",
          reason: `Provisioning timed out resolving pinned node after ${timeoutMs}ms.${detail}`,
        };
      }
      if (nodeProc.exitCode !== 0) {
        return {
          ok: false,
          kind: "provision",
          reason: `Provisioning failed resolving pinned node (scripts/tools.py node exited ${nodeProc.exitCode}).${detail}`,
        };
      }
      return {
        ok: false,
        kind: "provision",
        reason: `Provisioning failed resolving pinned node: scripts/tools.py node produced empty output.${detail}`,
      };
    }
    const nodeDir = dirname(nodePath);
    const existingPath = resultEnv.PATH ?? process.env.PATH ?? "";
    resultEnv.PATH = existingPath ? `${nodeDir}${delimiter}${existingPath}` : nodeDir;
    resolvedNodePath = nodePath;
  }

  if (params.kept) {
    const status = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all"], {
      cwd: params.dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const porcelain = status.stdout.toString("utf8").trimEnd();
    if (status.exitCode !== 0 || porcelain.length > 0) {
      return {
        ok: false,
        kind: "provision",
        reason: `Provisioning left kept directory dirty:\n${porcelain || status.stderr.toString("utf8").trim()}`,
      };
    }
  }

  return resolvedNodePath
    ? { ok: true, dir: params.dir, env: resultEnv, nodePath: resolvedNodePath }
    : { ok: true, dir: params.dir, env: resultEnv };
}

export type BaseCheckoutResult =
  | { readonly ok: true; readonly applicable: false }
  | {
      readonly ok: true;
      readonly applicable: true;
      readonly dir: string;
      readonly env: Record<string, string | undefined>;
      readonly nodePath?: string;
      readonly reused: boolean;
    }
  | {
      readonly ok: false;
      readonly kind: "provision";
      readonly reason: string;
    };

export function removeProvisionedBaseCheckout(runDir: string): void {
  rmSync(join(runDir, "base-checkout.ready"), { force: true });
  rmSync(join(runDir, "base-checkout"), { recursive: true, force: true });
}

export async function ensureProvisionedBaseCheckout(params: {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly runDir: string;
  readonly runtime: string;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
}): Promise<BaseCheckoutResult> {
  if (
    (params.runtime !== "bun" && params.runtime !== "node") ||
    !commitHasTypeScriptStarterTools(params.repoRoot, params.baseSha)
  ) {
    return { ok: true, applicable: false };
  }

  const checkoutDir = join(params.runDir, "base-checkout");
  const markerPath = join(params.runDir, "base-checkout.ready");

  const assertCleanTree = (): string | undefined => {
    const status = Bun.spawnSync(["git", "-C", checkoutDir, "status", "--porcelain", "--untracked-files=all"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const porcelain = status.stdout.toString("utf8").trimEnd();
    if (status.exitCode !== 0 || porcelain.length > 0) {
      return `Base checkout is dirty after provisioning:\n${porcelain || status.stderr.toString("utf8").trim()}`;
    }
    return undefined;
  };

  try {
    let canReuse = false;
    if (existsSync(markerPath) && existsSync(checkoutDir)) {
      try {
        const markerSha = readFileSync(markerPath, "utf8").trim();
        if (markerSha === params.baseSha) {
          const headProc = Bun.spawnSync(["git", "-C", checkoutDir, "rev-parse", "HEAD"], {
            stdout: "pipe",
            stderr: "pipe",
          });
          const statusProc = Bun.spawnSync(["git", "-C", checkoutDir, "status", "--porcelain", "--untracked-files=all"], {
            stdout: "pipe",
            stderr: "pipe",
          });
          if (
            headProc.exitCode === 0 &&
            headProc.stdout.toString("utf8").trim() === params.baseSha &&
            statusProc.exitCode === 0 &&
            statusProc.stdout.toString("utf8").trim().length === 0
          ) {
            canReuse = true;
          }
        }
      } catch {
        canReuse = false;
      }
    }

    if (canReuse) {
      rmSync(markerPath, { force: true });
      const prov = await provisionTypeScriptStarter({
        repoRoot: params.repoRoot,
        commitSha: params.baseSha,
        dir: checkoutDir,
        runtime: params.runtime,
        env: params.env,
        runDir: params.runDir,
        kept: true,
        timeoutMs: params.timeoutMs,
      });
      if (!prov.ok) {
        removeProvisionedBaseCheckout(params.runDir);
        return prov;
      }
      const dirtyReason = assertCleanTree();
      if (dirtyReason) {
        removeProvisionedBaseCheckout(params.runDir);
        return { ok: false, kind: "provision", reason: dirtyReason };
      }
      writeFileSync(markerPath, `${params.baseSha}\n`, { encoding: "utf8", mode: 0o600 });
      return {
        ok: true,
        applicable: true,
        dir: prov.dir,
        env: prov.env,
        ...(prov.nodePath ? { nodePath: prov.nodePath } : {}),
        reused: true,
      };
    }

    removeProvisionedBaseCheckout(params.runDir);
    await createIsolatedCheckoutAtPathAsync(params.repoRoot, params.baseSha, checkoutDir);

    const prov = await provisionTypeScriptStarter({
      repoRoot: params.repoRoot,
      commitSha: params.baseSha,
      dir: checkoutDir,
      runtime: params.runtime,
      env: params.env,
      runDir: params.runDir,
      kept: true,
      timeoutMs: params.timeoutMs,
    });
    if (!prov.ok) {
      removeProvisionedBaseCheckout(params.runDir);
      return prov;
    }
    const dirtyReason = assertCleanTree();
    if (dirtyReason) {
      removeProvisionedBaseCheckout(params.runDir);
      return { ok: false, kind: "provision", reason: dirtyReason };
    }

    writeFileSync(markerPath, `${params.baseSha}\n`, { encoding: "utf8", mode: 0o600 });
    return {
      ok: true,
      applicable: true,
      dir: prov.dir,
      env: prov.env,
      ...(prov.nodePath ? { nodePath: prov.nodePath } : {}),
      reused: false,
    };
  } catch (err) {
    removeProvisionedBaseCheckout(params.runDir);
    return {
      ok: false,
      kind: "provision",
      reason: `Failed to provision base checkout at ${checkoutDir}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Writes a driver-owned wrapper under `<runDir>/oracles/ts-runner-wrapper.py` so probe,
 * hidden grading (both oracle-grade and old-code-grade exported base trees), and gate
 * receipt recording all provision pinned TS starter dependencies identically before running
 * `bun`/`node` shims.
 */
export function ensureTypeScriptRunnerWrapper(runDir: string): string {
  const dir = join(runDir, "oracles");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const wrapperPath = join(dir, "ts-runner-wrapper.py");
  const src = [
    "#!/usr/bin/env python3",
    "import os",
    "import signal",
    "import subprocess",
    "import sys",
    "import time",
    "",
    "def main() -> int:",
    "    argv = sys.argv[1:]",
    "    if not argv:",
    "        sys.stderr.write('ts-runner-wrapper: missing runner argv\\n')",
    "        return 2",
    "    env = dict(os.environ)",
    "    env['PYTHONDONTWRITEBYTECODE'] = '1'",
    "    if os.path.isfile('scripts/tools.py') and os.path.isfile('pnpm-lock.yaml'):",
    "        if not os.path.isdir('node_modules'):",
    "            class _Terminated(BaseException):",
    "                pass",
    "            inst = subprocess.Popen([sys.executable, 'scripts/tools.py', 'install'], stdout=sys.stderr, stderr=sys.stderr, env=env, start_new_session=True)",
    "            def _on_term(_sig, _frame):",
    "                raise _Terminated()",
    "            signal.signal(signal.SIGTERM, _on_term)",
    "            try:",
    "                rc = inst.wait()",
    "            except _Terminated:",
    "                signal.signal(signal.SIGTERM, signal.SIG_IGN)",
    "                try:",
    "                    os.killpg(inst.pid, signal.SIGTERM)",
    "                except ProcessLookupError:",
    "                    pass",
    "                except OSError:",
    "                    pass",
    "                deadline = time.monotonic() + 0.5",
    "                while time.monotonic() < deadline:",
    "                    try:",
    "                        os.killpg(inst.pid, 0)",
    "                    except ProcessLookupError:",
    "                        break",
    "                    except OSError:",
    "                        break",
    "                    time.sleep(0.02)",
    "                try:",
    "                    os.killpg(inst.pid, signal.SIGKILL)",
    "                except ProcessLookupError:",
    "                    pass",
    "                except OSError:",
    "                    pass",
    "                try:",
    "                    inst.wait(timeout=0.5)",
    "                except subprocess.TimeoutExpired:",
    "                    pass",
    "                sys.exit(124)",
    "            finally:",
    "                signal.signal(signal.SIGTERM, signal.SIG_DFL)",
    "            if rc != 0:",
    "                return rc",
    "        if argv[0] == 'node':",
    "            np = subprocess.run([sys.executable, 'scripts/tools.py', 'node'], capture_output=True, text=True, env=env)",
    "            node_bin = np.stdout.strip() if np.returncode == 0 else ''",
    "            if node_bin:",
    "                env['PATH'] = os.path.dirname(node_bin) + os.pathsep + env.get('PATH', '')",
    "    os.execvpe(argv[0], argv, env)",
    "",
    "if __name__ == '__main__':",
    "    sys.exit(main())",
    "",
  ].join("\n");
  writeFileSync(wrapperPath, src, { encoding: "utf8", mode: 0o700 });
  chmodSync(wrapperPath, 0o700);
  return wrapperPath;
}

export function buildEffectiveRunnerExecArgv(
  desc: RunnerDescriptor,
  ctx: { readonly repoRoot: string; readonly commitSha: string; readonly runDir?: string },
): string[] {
  const baseArgv = runnerDescriptorToExecArgv(desc);
  if (
    ctx.runDir &&
    (desc.runtime === "bun" || desc.runtime === "node") &&
    commitHasTypeScriptStarterTools(ctx.repoRoot, ctx.commitSha)
  ) {
    return ["python3", ensureTypeScriptRunnerWrapper(ctx.runDir), ...baseArgv];
  }
  return baseArgv;
}

export function formatEffectiveRunnerCommand(
  desc: RunnerDescriptor,
  ctx: { readonly repoRoot: string; readonly commitSha: string; readonly runDir?: string },
): string {
  const argv = buildEffectiveRunnerExecArgv(desc, ctx);
  if (argv[0] === desc.runtime) {
    return formatRunnerCommandForKeytool(desc);
  }
  return argv.map(quotePosixShellArg).join(" ");
}

/** Maps forbidden oracle file extensions to the runner runtimes that execute those languages. */
function forbiddenRuntimesForExtensions(exts: ReadonlyArray<string>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const raw of exts) {
    const ext = raw.toLowerCase();
    if (ext === ".py") out.add("python3");
    else if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") out.add("bun");
    else if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      out.add("node");
      out.add("bun");
    }
  }
  return out;
}

/** The distinct lower-case extensions of the hidden oracle files: the languages a runner must not be written in. */
export function oracleFileExtensions(oracleFiles: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(oracleFiles.map((f) => extname(f).toLowerCase()).filter(Boolean))];
}

export interface PreparedCheckout {
  readonly dir: string;
  readonly env?: Record<string, string | undefined>;
  readonly nodePath?: string;
}

export type StaticRunnerShimCheckResult =
  | { readonly ok: true; readonly validated: RunnerDescriptor }
  | { readonly ok: false; readonly kind: "runner"; readonly reason: string };

/**
 * Static pre-check for a candidate or base runner shim on an exact committed git SHA:
 * 1) `commitSha` is a 40-hex full SHA
 * 2) `runner` validates cleanly against RunnerDescriptor rules
 * 3) `runner.entry` exists as a regular tracked file blob on `commitSha`
 * 4) `runner` is not written in a forbidden oracle language
 * Touches no checkout and runs no install.
 */
export function validateRunnerShimStatic(params: {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly runner: RunnerDescriptor;
  readonly label?: string;
  readonly forbiddenEntryExtensions?: ReadonlyArray<string>;
}): StaticRunnerShimCheckResult {
  const label = params.label ?? "candidate runner shim";
  if (!FULL_SHA_RE.test(params.commitSha)) {
    return { ok: false, kind: "runner", reason: `Invalid commit SHA '${params.commitSha}' for ${label} verification.` };
  }
  const errors: string[] = [];
  const validated = validateRunnerDescriptor(params.runner, label, errors);
  if (errors.length > 0 || !validated) {
    return { ok: false, kind: "runner", reason: errors.join("; ") || `Invalid ${label} descriptor.` };
  }
  // Verify `validated.entry` is a regular tracked file blob (mode 100644/100755, NOT symlink/submodule/tree) on `commitSha`.
  const tree = Bun.spawnSync(["git", "ls-tree", "-z", params.commitSha, "--", validated.entry], {
    cwd: params.repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const treeEntry = tree.exitCode === 0 ? tree.stdout.toString("utf8").split("\0").find(Boolean) : undefined;
  const tabIdx = treeEntry ? treeEntry.indexOf("\t") : -1;
  const metaParts = tabIdx > 0 ? treeEntry!.slice(0, tabIdx).split(/\s+/u) : [];
  const treeMode = metaParts[0];
  const treeType = metaParts[1];
  const treePath = tabIdx > 0 ? treeEntry!.slice(tabIdx + 1) : "";
  if (
    tree.exitCode !== 0 ||
    treePath !== validated.entry ||
    treeType !== "blob" ||
    (treeMode !== "100644" && treeMode !== "100755")
  ) {
    return {
      ok: false,
      kind: "runner",
      reason: `${label} entry '${validated.entry}' is missing, untracked, or not a regular file blob on commit ${params.commitSha.slice(0, 12)}.`,
    };
  }
  const forbiddenExts = (params.forbiddenEntryExtensions ?? []).map((f) => f.toLowerCase()).filter(Boolean);
  const ext = extname(validated.entry).toLowerCase();
  const extForbidden = Boolean(ext) && forbiddenExts.includes(ext);
  const runtimeForbidden = forbiddenRuntimesForExtensions(forbiddenExts).has(validated.runtime);
  if (extForbidden || runtimeForbidden) {
    const matchedLang = extForbidden ? ext : validated.runtime;
    const suggestion =
      forbiddenExts.includes(".py") || validated.runtime === "python3"
        ? "the product's own language or as a Node script (.mjs)"
        : "the product's own language or in Python (.py)";
    return {
      ok: false,
      kind: "runner",
      reason: `${label} '${validated.entry}' is written in the hidden oracles' language (${matchedLang}). Rewrite it in ${suggestion} that speaks the same JSON protocol. A runner in the oracles' language has to repeat code the contract dictates (the evaluate_case signature, dispatch on the contract's constants), and the copy check cannot tell that from a copied oracle.`,
    };
  }
  return { ok: true, validated };
}

export type VerifyRunnerShimResult =
  | { readonly ok: true; readonly values: ReadonlyArray<unknown>; readonly rawStdout: string }
  | { readonly ok: false; readonly kind: "provision" | "runner"; readonly reason: string };

/**
 * Verifies a candidate or base runner shim on an exact committed git SHA:
 * 1) Static pre-check (`validateRunnerShimStatic`)
 * 2) Provisioning (if no `preparedCheckout` is supplied) on its own bounded timeout
 * 3) Running the bare runner argv (with pinned node path for `node` runtimes) under the unchanged 30 s default limit.
 */
export async function verifyRunnerShimOnCommit(params: {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly workRoot: string;
  readonly runDir?: string;
  readonly runner: RunnerDescriptor;
  readonly fixtures: ReadonlyArray<PublicFixtureCase>;
  readonly timeoutMs?: number;
  readonly provisionTimeoutMs?: number;
  readonly env?: Record<string, string | undefined>;
  readonly preparedCheckout?: PreparedCheckout;
  readonly label?: string;
  readonly forbiddenEntryExtensions?: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
  /** Receives the process-group id of every subprocess it starts (provisioning and the timed runner). */
  readonly onSpawn?: (processGroupId: number) => void;
}): Promise<VerifyRunnerShimResult> {
  const label = params.label ?? "candidate runner shim";
  const staticCheck = validateRunnerShimStatic({
    repoRoot: params.repoRoot,
    commitSha: params.commitSha,
    runner: params.runner,
    label,
    forbiddenEntryExtensions: params.forbiddenEntryExtensions,
  });
  if (!staticCheck.ok) {
    return staticCheck;
  }
  const validated = staticCheck.validated;
  const bareArgv = runnerDescriptorToExecArgv(validated);
  const execArgvFor = (nodePath?: string): ReadonlyArray<string> =>
    validated.runtime === "node" && nodePath ? [nodePath, ...bareArgv.slice(1)] : bareArgv;

  if (params.preparedCheckout) {
    const res = await runJsonProtocolCommand({
      argv: execArgvFor(params.preparedCheckout.nodePath),
      cwd: params.preparedCheckout.dir,
      env: params.preparedCheckout.env,
      fixtures: params.fixtures,
      timeoutMs: params.timeoutMs,
      label: `${label} (${validated.entry})`,
      signal: params.signal,
      onSpawn: params.onSpawn,
    });
    return res.ok ? res : { ok: false, kind: "runner", reason: res.reason };
  }

  const checkout = await createIsolatedCheckoutAsync(params.repoRoot, params.commitSha, params.workRoot);
  try {
    const prov = await provisionTypeScriptStarter({
      repoRoot: params.repoRoot,
      commitSha: params.commitSha,
      dir: checkout.checkoutDir,
      runtime: validated.runtime,
      env: params.env,
      runDir: params.runDir ?? dirname(params.workRoot),
      kept: false,
      timeoutMs: params.provisionTimeoutMs,
      onSpawn: params.onSpawn,
    });
    if (!prov.ok) {
      return prov;
    }
    const res = await runJsonProtocolCommand({
      argv: execArgvFor(prov.nodePath),
      cwd: prov.dir,
      env: prov.env,
      fixtures: params.fixtures,
      timeoutMs: params.timeoutMs,
      label: `${label} (${validated.entry})`,
      signal: params.signal,
      onSpawn: params.onSpawn,
    });
    return res.ok ? res : { ok: false, kind: "runner", reason: res.reason };
  } finally {
    rmSync(checkout.checkoutDir, { recursive: true, force: true });
  }
}

/**
 * Compares and renders in Python so integers keep their exact value, as keytool sees them (JavaScript's
 * JSON.parse would round large integers). Equality is keytool's `_json_equal`: bool never equals a number,
 * other numbers compare by value (1 == 1.0), lists and objects recursively.
 */
const FIXTURE_FEEDBACK_PY = String.raw`
import json, sys
MAX = 1500
def clip(v):
    t = json.dumps(v, sort_keys=True)
    return t if len(t) <= MAX else t[:MAX] + "... (%d chars in all)" % len(t)
def same(a, b):
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if type(a) is not type(b):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    return a == b
req = json.load(sys.stdin)
oracles = [[r["value"] for r in json.loads(raw)["results"]] for raw in req["oracles"]]
runner = [r["value"] for r in json.loads(req["runner"])["results"]] if req["runner"] is not None else None
lines = []
for i, f in enumerate(req["fixtures"]):
    expected = oracles[0][i]
    if not all(same(o[i], expected) for o in oracles[1:]):
        continue
    line = "- [%s] input %s: expected %s" % (f["rule"], clip(f["input"]), clip(expected))
    if runner is not None:
        line += "; your runner returned %s (%s)" % (clip(runner[i]), "matches" if same(runner[i], expected) else "differs")
    lines.append(line)
if lines:
    out = ["Public fixtures for the failed rule(s): the output every oracle agrees on, and what your runner returned. Make your code and runner return exactly the expected output for these, and for every hidden input of the same rules:"]
    out += lines
    if runner is None:
        err = " ".join((req["runnerError"] or "unknown error").split())
        out.append("- Your runner failed on these fixtures: " + (err if len(err) <= 500 else err[:500] + "..."))
    sys.stdout.write("\n".join(out))
`;

const FIXTURE_FEEDBACK_DEADLINE_MS = 120_000;

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalProcessGroup(pgid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pgid, sig);
  } catch {
    // The group may already be empty.
  }
}

/**
 * Terminates whatever is still running in the given process groups (including groups whose leader already
 * exited): SIGTERM, up to `graceMs` for it to exit, then SIGKILL, and waits until every group is empty
 * (bounded by `graceMs` again after SIGKILL). Safe to call concurrently and repeatedly.
 */
async function terminateProcessGroups(groups: ReadonlySet<number>, graceMs = 1_500): Promise<void> {
  if (process.platform === "win32") return;
  const alive = (): number[] => [...groups].filter((pgid) => isProcessGroupAlive(pgid));
  const waitUntilEmpty = async (untilMs: number): Promise<boolean> => {
    while (alive().length > 0) {
      if (Date.now() >= untilMs) return false;
      await new Promise((r) => setTimeout(r, 25));
    }
    return true;
  };
  let remaining = alive();
  if (remaining.length === 0) return;
  for (const pgid of remaining) signalProcessGroup(pgid, "SIGTERM");
  if (await waitUntilEmpty(Date.now() + graceMs)) return;
  remaining = alive();
  for (const pgid of remaining) signalProcessGroup(pgid, "SIGKILL");
  await waitUntilEmpty(Date.now() + graceMs);
}

function splitShellWords(command: string): ReadonlyArray<string> | undefined {
  if (!/['"\\#]/u.test(command)) {
    const words = command.trim().split(/\s+/u).filter(Boolean);
    return words.length > 0 ? words : undefined;
  }
  const proc = Bun.spawnSync(
    ["python3", "-c", "import json, shlex, sys; print(json.dumps(shlex.split(sys.argv[1])))", command],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) return undefined;
  const argv = JSON.parse(proc.stdout.toString("utf8")) as unknown;
  return Array.isArray(argv) && argv.length > 0 && argv.every((a) => typeof a === "string") ? argv : undefined;
}

export interface FixtureFeedbackSettlement {
  readonly settled: Promise<void>;
  readonly abort: () => void;
}

/**
 * R-P21: when hidden grading fails, show the builder each failed rule's public fixtures with the output every
 * oracle agrees on next to what its runner returned. Rule IDs alone can't tell a builder what output shape the
 * oracles expect. Public fixtures are spec examples; the hidden draw stays hidden. Returns undefined (rule IDs
 * only) when there is nothing to show, an oracle can't run, or the whole probe exceeds its deadline.
 */
export async function describePublicFixtureMismatches(params: {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly workRoot: string;
  readonly runDir: string;
  readonly runner: RunnerDescriptor;
  readonly oracles: ReadonlyArray<Pick<OracleSpec, "runnerCommand" | "rawCommand">>;
  readonly fixtures: ReadonlyArray<PublicFixtureCase>;
  readonly failedRuleIds: ReadonlyArray<string>;
  readonly preparedCheckout?: PreparedCheckout;
  readonly timeoutMs?: number;
  readonly deadlineMs?: number;
  readonly onSettlement?: (handle: FixtureFeedbackSettlement) => void;
}): Promise<string | undefined> {
  const failed = new Set(params.failedRuleIds);
  const fixtures = params.fixtures.filter((f) => failed.has(f.rule));
  if (fixtures.length === 0 || params.oracles.length === 0) {
    params.onSettlement?.({ settled: Promise.resolve(), abort: () => undefined });
    return undefined;
  }
  const abortController = new AbortController();
  // Every subprocess the probe starts leads its own process group. A leader can exit (or be killed) while
  // descendants it started keep running in its group, so settlement reaps the groups, not just the leaders.
  const processGroups = new Set<number>();
  const trackGroup = (pgid: number): void => {
    processGroups.add(pgid);
  };
  const probe = async (): Promise<string | undefined> => {
    const oracleArgvs = params.oracles.map((o) => (o.rawCommand ? splitShellWords(o.rawCommand) : o.runnerCommand));
    if (oracleArgvs.some((argv) => !argv || argv.length === 0)) return undefined;
    const oracleTasks = oracleArgvs.map((argv) =>
      runJsonProtocolCommand({
        argv: argv!,
        cwd: params.runDir,
        fixtures,
        timeoutMs: params.timeoutMs,
        label: "oracle",
        signal: abortController.signal,
        onSpawn: trackGroup,
      }).catch((err) => {
        abortController.abort();
        throw err;
      }),
    );
    const runnerTask = verifyRunnerShimOnCommit({
      repoRoot: params.repoRoot,
      commitSha: params.commitSha,
      workRoot: params.workRoot,
      runDir: params.runDir,
      runner: params.runner,
      fixtures,
      preparedCheckout: params.preparedCheckout,
      timeoutMs: params.timeoutMs,
      label: "your runner",
      signal: abortController.signal,
      onSpawn: trackGroup,
    }).catch((err) => {
      abortController.abort();
      throw err;
    });
    const settledTasks = await Promise.allSettled([...oracleTasks, runnerTask]);
    if (abortController.signal.aborted || settledTasks.some((r) => r.status === "rejected")) {
      return undefined;
    }
    const oracleRuns = settledTasks
      .slice(0, oracleTasks.length)
      .map((r) => (r as PromiseFulfilledResult<JsonProtocolCheckResult>).value);
    const runnerRun = (settledTasks[oracleTasks.length] as PromiseFulfilledResult<VerifyRunnerShimResult>).value;
    if (abortController.signal.aborted) return undefined;
    const oracleRaw: string[] = [];
    for (const run of oracleRuns) {
      if (!run.ok) return undefined;
      oracleRaw.push(run.rawStdout);
    }
    const rendered = await runSubprocessWithTimeout({
      argv: ["python3", "-c", FIXTURE_FEEDBACK_PY],
      cwd: params.runDir,
      stdin: JSON.stringify({
        fixtures: fixtures.map((f) => ({ rule: f.rule, input: f.input })),
        oracles: oracleRaw,
        runner: runnerRun.ok ? runnerRun.rawStdout : null,
        runnerError: runnerRun.ok ? null : runnerRun.reason,
      }),
      timeoutMs: params.timeoutMs ?? 30_000,
      signal: abortController.signal,
      onSpawn: trackGroup,
    });
    if (!rendered.spawned || rendered.timedOut || rendered.exitCode !== 0) return undefined;
    return rendered.stdout.trim() || undefined;
  };
  const probePromise = probe().catch(() => undefined);
  // Resolves only once every leader has exited and every tracked process group is empty.
  const settled = probePromise.then(() => terminateProcessGroups(processGroups));
  params.onSettlement?.({
    settled,
    abort: () => {
      abortController.abort();
      void terminateProcessGroups(processGroups);
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolveDeadline) => {
    timer = setTimeout(() => {
      abortController.abort();
      resolveDeadline(undefined);
    }, params.deadlineMs ?? FIXTURE_FEEDBACK_DEADLINE_MS);
  });
  try {
    return await Promise.race([probePromise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
