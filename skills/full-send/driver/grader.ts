import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedCheckout } from "./checker.ts";
import type { ModelFamily } from "./lock.ts";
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
  readonly oracleFiles?: ReadonlyArray<string>;
  readonly requiredRules?: ReadonlyArray<string>;
  readonly trackedFiles: ReadonlyArray<string>;
  readonly attempt: number;
  readonly seed?: string;
  readonly resolutionsPath?: string;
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

export interface GradeFailure {
  readonly ruleId: string;
  readonly summary?: string;
}

export interface GradeResult {
  readonly accepted: boolean;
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
  readonly inputGen?: string;
  readonly inputsPath?: string;
  readonly seed?: string;
  readonly resolutionsPath?: string;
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
  },
): OracleDisagreementReport {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim());
  } catch (err) {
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
    disagreements.push({
      id,
      layer,
      rule_a: ruleA,
      rule_b: ruleB,
      input: d.input,
      expected_a: d.expected_a,
      expected_b: d.expected_b,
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
    const effectiveSeed = request.seed?.trim() || this.opts.seed?.trim();
    if (effectiveSeed) {
      args.push("--seed", effectiveSeed);
    }
    const effectiveResolutionsPath = request.resolutionsPath?.trim() || this.opts.resolutionsPath?.trim();
    if (mode === "oracle-grade" && effectiveResolutionsPath) {
      args.push("--resolutions", effectiveResolutionsPath);
    }
    if (request.requiredRules && request.requiredRules.length > 0) {
      const normalizedRules = [...new Set(request.requiredRules.map((r) => r.trim()).filter(Boolean))].sort();
      if (normalizedRules.length > 0) {
        args.push("--require-rules", normalizedRules.join(","));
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
      });
      throw new GradeOracleDisagreementError(report);
    }
    if (res.exitCode !== 0 && res.exitCode !== 1) {
      const stderrText = res.stderr.trim();
      const stdoutText = res.stdout.trim();
      const detail =
        stderrText && stdoutText && stderrText !== stdoutText
          ? `stderr=${stderrText}\nstdout=${stdoutText}`
          : stderrText || stdoutText;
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

    const drawSeed =
      typeof parsed.draw_seed === "string" && parsed.draw_seed.trim().length > 0
        ? parsed.draw_seed.trim()
        : request.seed?.trim() || undefined;

    const result: GradeResult = {
      accepted,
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

export interface SubprocessTimeoutResult {
  readonly spawned: boolean;
  readonly spawnError?: string;
  readonly timedOut: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs a subprocess directly via execv (NO shell) with bounded owned-stream reads and
 * SIGTERM -> bounded SIGKILL cleanup so a stuck child holding inherited pipes can never hang.
 */
export async function runSubprocessWithTimeout(params: {
  readonly argv: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly stdin?: string | Uint8Array;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
}): Promise<SubprocessTimeoutResult> {
  const timeoutMs = params.timeoutMs ?? 30_000;
  const killGraceMs = params.killGraceMs ?? 2_500;

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...params.argv], {
      ...(params.cwd ? { cwd: params.cwd } : {}),
      env: { ...process.env, ...(params.env ?? {}), PYTHONDONTWRITEBYTECODE: "1" },
      ...(params.stdin !== undefined
        ? { stdin: typeof params.stdin === "string" ? Buffer.from(params.stdin, "utf8") : params.stdin }
        : {}),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    return {
      spawned: false,
      spawnError: err instanceof Error ? err.message : String(err),
      timedOut: false,
      exitCode: -1,
      stdout: "",
      stderr: "",
    };
  }

  const readOwnedStream = (
    stream: ReadableStream<Uint8Array> | number | null | undefined,
  ): { readonly promise: Promise<string>; readonly cancel: () => void } => {
    if (!stream || typeof stream === "number") {
      return { promise: Promise.resolve(""), cancel: () => undefined };
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    const promise = (async () => {
      let out = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) out += decoder.decode(value, { stream: true });
        }
        out += decoder.decode();
      } catch {
        // stream cancelled on timeout
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      return out;
    })();
    return {
      promise,
      cancel: () => {
        void reader.cancel().catch(() => undefined);
      },
    };
  };

  const stdoutReader = readOwnedStream(proc.stdout);
  const stderrReader = readOwnedStream(proc.stderr);

  let timedOut = false;
  let timeoutResolve: (() => void) | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timeoutResolve = resolve;
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    stdoutReader.cancel();
    stderrReader.cancel();
    killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      timeoutResolve?.();
    }, killGraceMs);
    killTimer.unref?.();
    void proc.exited.then(() => {
      if (killTimer) clearTimeout(killTimer);
      timeoutResolve?.();
    });
  }, timeoutMs);

  let exitCode = -1;
  let stdout = "";
  let stderr = "";
  try {
    const donePromise = Promise.all([proc.exited, stdoutReader.promise, stderrReader.promise]).then(
      ([code, outText, errText]) => {
        exitCode = code;
        stdout = outText;
        stderr = errText;
      },
    );
    await Promise.race([donePromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
  }

  return { spawned: true, timedOut, exitCode, stdout, stderr };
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
  return { ok: true, values, rawStdout: stdout.trim() };
}

/**
 * Merges and deduplicates raw JSON case lists using Python's exact `_canon` (preserving
 * int vs float distinctions like `1` vs `1.0` that JS `JSON.parse` collapses) and builds
 * the exact runner stdin JSON payload `{"cases": [{"layer": ..., "input": ...}, ...]}`.
 */
export async function mergeRawCasesWithPython(params: {
  readonly rawSources: ReadonlyArray<string>;
  readonly timeoutMs?: number;
}): Promise<
  | {
      readonly ok: true;
      readonly casesJson: string;
      readonly runnerPayloadJson: string;
      readonly caseCount: number;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const pyScript = [
    "import json, sys",
    "def canon(obj): return json.dumps(obj, sort_keys=True, separators=(',', ':'))",
    "sources = json.loads(sys.stdin.read())",
    "merged = []",
    "seen = set()",
    "for raw_src in sources:",
    "    parsed = json.loads(raw_src)",
    "    cases = parsed.get('cases') if isinstance(parsed, dict) else parsed",
    "    if not isinstance(cases, list):",
    "        raise ValueError('raw case source must be a list or {\"cases\": [...]}')",
    "    for c in cases:",
    "        if not isinstance(c, dict):",
    "            raise ValueError('case must be a JSON object')",
    "        layer = c.get('layer')",
    "        rule = c.get('rule')",
    "        inp = c.get('input')",
    "        if not isinstance(layer, str) or not layer.strip() or not isinstance(rule, str) or not rule.strip() or not isinstance(inp, dict):",
    "            raise ValueError('case missing string layer/rule or dict input')",
    "        layer = layer.strip()",
    "        rule = rule.strip()",
    "        key = (layer, canon(inp))",
    "        if key in seen:",
    "            continue",
    "        seen.add(key)",
    "        merged.append({'layer': layer, 'rule': rule, 'input': inp})",
    "runner_payload = {'cases': [{'layer': c['layer'], 'input': c['input']} for c in merged]}",
    "print(json.dumps({",
    "    'cases_json': json.dumps(merged, separators=(',', ':')),",
    "    'runner_payload_json': json.dumps(runner_payload, separators=(',', ':')),",
    "    'case_count': len(merged),",
    "}))",
  ].join("\n");
  const res = await runSubprocessWithTimeout({
    argv: ["python3", "-c", pyScript],
    stdin: JSON.stringify(params.rawSources),
    timeoutMs: params.timeoutMs ?? 15_000,
  });
  if (!res.spawned || res.timedOut || res.exitCode !== 0) {
    return {
      ok: false,
      reason: `Python case merge failed: ${res.spawnError ?? (res.timedOut ? "timed out" : (res.stderr || res.stdout).trim())}`,
    };
  }
  const out = JSON.parse(res.stdout.trim()) as {
    cases_json: string;
    runner_payload_json: string;
    case_count: number;
  };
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
    "    did = disagreement_id(req['model_a'], req['model_b'], c['layer'], canon(c['input']), c['rule'], va, c['rule'], vb)",
    "    if did in seen:",
    "        continue",
    "    seen.add(did)",
    "    diffs.append({'id': did, 'layer': c['layer'], 'rule_a': c['rule'], 'rule_b': c['rule'], 'input': c['input'], 'expected_a': va, 'expected_b': vb})",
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
    "                    inst.terminate()",
    "                except OSError:",
    "                    pass",
    "                try:",
    "                    inst.wait(timeout=2.0)",
    "                except subprocess.TimeoutExpired:",
    "                    try:",
    "                        os.killpg(inst.pid, signal.SIGKILL)",
    "                    except OSError:",
    "                        pass",
    "                    try:",
    "                        inst.wait(timeout=0.5)",
    "                    except subprocess.TimeoutExpired:",
    "                        pass",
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

/**
 * Verifies a candidate or base runner shim on an exact committed git SHA:
 * 1) `runner` validates cleanly against RunnerDescriptor rules (safe runtime, repo-relative entry, bound argv)
 * 2) `runner.entry` exists as a regular tracked file blob on `commitSha` (`git ls-tree`)
 * 3) Running the exact effective runner argv in a clean isolated checkout of `commitSha` (NO shell) speaks the
 *    exact `keytool.py` JSON protocol across all `fixtures`.
 */
export async function verifyRunnerShimOnCommit(params: {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly workRoot: string;
  readonly runDir?: string;
  readonly runner: RunnerDescriptor;
  readonly fixtures: ReadonlyArray<PublicFixtureCase>;
  readonly timeoutMs?: number;
  readonly label?: string;
}): Promise<JsonProtocolCheckResult> {
  const label = params.label ?? "candidate runner shim";
  if (!FULL_SHA_RE.test(params.commitSha)) {
    return { ok: false, reason: `Invalid commit SHA '${params.commitSha}' for ${label} verification.` };
  }
  const errors: string[] = [];
  const validated = validateRunnerDescriptor(params.runner, label, errors);
  if (errors.length > 0 || !validated) {
    return { ok: false, reason: errors.join("; ") || `Invalid ${label} descriptor.` };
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
      reason: `${label} entry '${validated.entry}' is missing, untracked, or not a regular file blob on commit ${params.commitSha.slice(0, 12)}.`,
    };
  }
  const checkout = createIsolatedCheckout(params.repoRoot, params.commitSha, params.workRoot);
  try {
    const argv = buildEffectiveRunnerExecArgv(validated, {
      repoRoot: params.repoRoot,
      commitSha: params.commitSha,
      runDir: params.runDir ?? dirname(params.workRoot),
    });
    return await runJsonProtocolCommand({
      argv,
      cwd: checkout.checkoutDir,
      fixtures: params.fixtures,
      timeoutMs: params.timeoutMs,
      label: `${label} (${validated.entry})`,
    });
  } finally {
    rmSync(checkout.checkoutDir, { recursive: true, force: true });
  }
}
