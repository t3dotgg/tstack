import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelFamily } from "./lock.ts";
import { FULL_SHA_RE } from "./schemas.ts";

export interface OracleSpec {
  readonly id: string;
  readonly family: ModelFamily;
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
  readonly headCommitSha: string;
  readonly requestSha256: string;
  readonly keyPath?: string;
  readonly keySha256?: string;
  readonly oracles: ReadonlyArray<OracleSpec>;
  readonly requiredRules?: ReadonlyArray<string>;
  readonly trackedFiles: ReadonlyArray<string>;
  readonly attempt: number;
}

export interface GradeFailure {
  readonly ruleId: string;
  readonly summary?: string;
}

export interface GradeResult {
  readonly accepted: boolean;
  readonly headCommitSha: string;
  readonly keySha256: string;
  readonly casesSha256: string;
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
  readonly inputGen?: string;
  readonly inputsPath?: string;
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
    if (request.requiredRules && request.requiredRules.length > 0) {
      const normalizedRules = [...new Set(request.requiredRules.map((r) => r.trim()).filter(Boolean))].sort();
      if (normalizedRules.length > 0) {
        args.push("--require-rules", normalizedRules.join(","));
      }
    }
    if (request.trackedFiles.length > 0) {
      args.push("--files", ...request.trackedFiles);
    }
    const receiptPath = this.opts.receiptOutDir
      ? join(this.opts.receiptOutDir, `grade-attempt-${request.attempt}-${request.headCommitSha.slice(0, 12)}.json`)
      : undefined;
    if (receiptPath) {
      args.push("--receipt-out", receiptPath);
    }
    args.push("--json");

    const res = await this.runCmd(args, request.repoRoot);
    if (res.exitCode !== 0 && res.exitCode !== 1) {
      throw new Error(
        `keytool.py ${mode} failed with exit ${res.exitCode}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
      );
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
        `keytool.py ${mode} returned invalid JSON (exit ${res.exitCode}): ${err instanceof Error ? err.message : String(err)}; stderr=${res.stderr.trim().slice(0, 300)}`,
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

    // Actual keytool.py field is 'failing_rules'; also accept 'failed_rule_ids' / 'failedRuleIds'.
    const failedRuleIds = [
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

    const result: GradeResult = {
      accepted,
      headCommitSha,
      keySha256,
      casesSha256,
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
