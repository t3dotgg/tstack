#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { type DriverOptions, getRunStatus, initializeRun, runDriver } from "./driver.ts";
import {
  type GradeConfigRecord,
  type PipelineMode,
  replayJournal,
  resolveRunPaths,
  resolveStateDir,
  type SweepConfigRecord,
  writeWorkerMeta,
} from "./journal.ts";
import { hasResumeInput, type PipelineOptions, prepareDetachedResume, type ResumeInput, runPipeline } from "./pipeline.ts";
import { runPreflight } from "./preflight.ts";
import { buildRunReport, formatRunReportMarkdown } from "./report.ts";
import { resolveBun } from "./t3.ts";

type OptionsConfig = NonNullable<ParseArgsConfig["options"]>;

const COMMON_OPTIONS: OptionsConfig = {
  "state-dir": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};

const PREFLIGHT_OPTIONS: OptionsConfig = {
  ...COMMON_OPTIONS,
  lock: { type: "string" },
  "mcp-url": { type: "string" },
};

const START_OPTIONS: OptionsConfig = {
  ...COMMON_OPTIONS,
  "request-file": { type: "string" },
  detach: { type: "boolean" },
  foreground: { type: "boolean" },
  mode: { type: "string" },
  "base-branch": { type: "string" },
  "proof-cmd": { type: "string", multiple: true },
  "grade-mode": { type: "string" },
  "grade-runner": { type: "string" },
  "grade-base-runner": { type: "string" },
  "grade-inputs": { type: "string" },
  "grade-input-gen": { type: "string" },
  "sweep-dir": { type: "string" },
  "sweep-new-cmd": { type: "string" },
  repo: { type: "string" },
  "repo-root": { type: "string" },
  "base-sha": { type: "string" },
  "run-id": { type: "string" },
  lock: { type: "string" },
  "mcp-url": { type: "string" },
  "project-id": { type: "string" },
};

const STATUS_OPTIONS: OptionsConfig = {
  ...COMMON_OPTIONS,
};

const REPORT_OPTIONS: OptionsConfig = {
  ...COMMON_OPTIONS,
};

const RESUME_OPTIONS: OptionsConfig = {
  ...COMMON_OPTIONS,
  detach: { type: "boolean" },
  foreground: { type: "boolean" },
  "allow-issue-retry": { type: "boolean" },
  answer: { type: "string" },
  "answer-file": { type: "string" },
  "extend-limit": { type: "string" },
  "proof-cmd": { type: "string", multiple: true },
  "grade-mode": { type: "string" },
  "grade-runner": { type: "string" },
  "grade-base-runner": { type: "string" },
  "grade-inputs": { type: "string" },
  "grade-input-gen": { type: "string" },
  "sweep-dir": { type: "string" },
  "sweep-new-cmd": { type: "string" },
  lock: { type: "string" },
  "mcp-url": { type: "string" },
  "project-id": { type: "string" },
};

const INTERNAL_RUN_OPTIONS: OptionsConfig = {
  "state-dir": { type: "string" },
  "allow-issue-retry": { type: "boolean" },
  lock: { type: "string" },
  "mcp-url": { type: "string" },
  "project-id": { type: "string" },
  help: { type: "boolean", short: "h" },
};

const STRICT_BOOLEAN_FLAGS = new Set(["allow-issue-retry", "detach", "foreground"]);

function parseSubcommandArgs(
  args: ReadonlyArray<string>,
  options: OptionsConfig,
  allowPositionals: boolean,
  allowSoleRunIdAfterNonStrictBool = false,
): {
  readonly values: Record<string, string | boolean | ReadonlyArray<string> | undefined>;
  readonly positionals: string[];
} {
  const parsed = parseArgs({
    args: [...args],
    options,
    strict: true,
    allowPositionals,
    allowNegative: true,
    tokens: true,
  });
  const values = parsed.values as Record<string, string | boolean | ReadonlyArray<string> | undefined>;
  if (values.help !== true) {
    const tokens = parsed.tokens ?? [];
    const seenSingleOptions = new Set<string>();
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.kind === "option-terminator") break;
      if (tok.kind === "option") {
        if (tok.name === "mode") {
          if (seenSingleOptions.has("mode")) {
            throw new Error("Option '--mode' may only be specified once.");
          }
          seenSingleOptions.add("mode");
        }
        if (options[tok.name]?.type === "boolean") {
          const next = tokens[i + 1];
          if (next?.kind === "positional") {
            const lowered = next.value.toLowerCase();
            const allowAsSoleRunId =
              allowSoleRunIdAfterNonStrictBool &&
              !STRICT_BOOLEAN_FLAGS.has(tok.name) &&
              parsed.positionals.length === 1;
            if (!allowAsSoleRunId && (lowered === "true" || lowered === "false")) {
              throw new Error(
                `Boolean option '${tok.rawName}' does not take a value ('${next.value}'); omit the value or use '--no-${tok.name}'.`,
              );
            }
          }
        }
      }
    }
    for (const [name, spec] of Object.entries(options)) {
      const val = values[name];
      if (spec.type === "string") {
        if (typeof val === "string" && val.trim() === "") {
          throw new Error(`Option '--${name}' requires a non-empty value.`);
        }
        if (Array.isArray(val) && val.some((v) => typeof v === "string" && v.trim() === "")) {
          throw new Error(`Option '--${name}' requires a non-empty value.`);
        }
      }
    }
  }
  return { values, positionals: parsed.positionals };
}

function strOpt(
  values: Record<string, string | boolean | ReadonlyArray<string> | undefined>,
  name: string,
): string | undefined {
  const val = values[name];
  return typeof val === "string" ? val : undefined;
}

function strArrayOpt(
  values: Record<string, string | boolean | ReadonlyArray<string> | undefined>,
  name: string,
): ReadonlyArray<string> | undefined {
  const val = values[name];
  if (Array.isArray(val)) return val.filter((v): v is string => typeof v === "string");
  if (typeof val === "string") return [val];
  return undefined;
}

function parseGradeAndSweepOptions(
  values: Record<string, string | boolean | ReadonlyArray<string> | undefined>,
): {
  readonly proofCommands?: ReadonlyArray<string>;
  readonly gradeConfig?: GradeConfigRecord;
  readonly sweepConfig?: SweepConfigRecord;
} {
  const rawGradeMode = strOpt(values, "grade-mode");
  if (rawGradeMode !== undefined && rawGradeMode !== "oracle-grade" && rawGradeMode !== "old-code-grade") {
    throw new Error(`Invalid --grade-mode '${rawGradeMode}'; expected 'oracle-grade' or 'old-code-grade'.`);
  }
  const gradeRunner = strOpt(values, "grade-runner");
  const gradeBaseRunner = strOpt(values, "grade-base-runner");
  const gradeInputs = strOpt(values, "grade-inputs");
  const gradeInputGen = strOpt(values, "grade-input-gen");
  if (gradeInputs && gradeInputGen) {
    throw new Error("Pass either --grade-inputs or --grade-input-gen, not both.");
  }
  const gradeConfig: GradeConfigRecord | undefined =
    rawGradeMode || gradeRunner || gradeBaseRunner || gradeInputs || gradeInputGen
      ? {
          ...(rawGradeMode ? { mode: rawGradeMode } : {}),
          ...(gradeRunner ? { runnerCommand: gradeRunner } : {}),
          ...(gradeBaseRunner ? { baseRunnerCommand: gradeBaseRunner } : {}),
          ...(gradeInputs ? { inputsPath: gradeInputs } : {}),
          ...(gradeInputGen ? { inputGen: gradeInputGen } : {}),
        }
      : undefined;
  const sweepDir = strOpt(values, "sweep-dir");
  const sweepNewCmd = strOpt(values, "sweep-new-cmd");
  if (Boolean(sweepDir) !== Boolean(sweepNewCmd)) {
    throw new Error("Options --sweep-dir and --sweep-new-cmd must be provided together.");
  }
  const sweepConfig: SweepConfigRecord | undefined =
    sweepDir && sweepNewCmd ? { dir: sweepDir, newCmd: sweepNewCmd } : undefined;
  const proofCommands = strArrayOpt(values, "proof-cmd");
  return {
    ...(proofCommands && proofCommands.length > 0 ? { proofCommands } : {}),
    ...(gradeConfig ? { gradeConfig } : {}),
    ...(sweepConfig ? { sweepConfig } : {}),
  };
}

function usage(): string {
  return [
    "Usage:",
    "  fullsend start [\"<request>\" | --request-file <path>] [--mode full|skeleton] [--base-branch <branch>] [--base-sha <sha>] [--proof-cmd <cmd>...] [--grade-mode oracle-grade|old-code-grade] [--grade-runner <cmd>] [--grade-base-runner <cmd>] [--grade-inputs <path> | --grade-input-gen <cmd>] [--sweep-dir <dir> --sweep-new-cmd <cmd>] [--detach | --foreground] [--state-dir <dir>] [--repo <owner/repo>] [--repo-root <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]",
    "  fullsend status <run-id> [--state-dir <dir>] [--json]",
    "  fullsend resume <run-id> [--answer <text> | --answer-file <path>] [--extend-limit <N>] [--proof-cmd <cmd>...] [--grade-mode oracle-grade|old-code-grade] [--grade-runner <cmd>] [--grade-base-runner <cmd>] [--grade-inputs <path> | --grade-input-gen <cmd>] [--sweep-dir <dir> --sweep-new-cmd <cmd>] [--detach | --foreground] [--allow-issue-retry] [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]",
    "  fullsend report <run-id> [--state-dir <dir>] [--json]",
    "  fullsend preflight [--lock <path>] [--state-dir <dir>] [--mcp-url <url>] [--json]",
    "",
    "Notes:",
    "  - --base-sha defaults to local git HEAD; when starting from a feature checkout away from the PR merge base, pass --base-sha <merge-base-sha>.",
    "  - --grade-mode old-code-grade requires --grade-base-runner, --grade-runner, and either --grade-inputs or --grade-input-gen (mutually exclusive).",
    "  - Stops exit 2; every Stop is resumable via `fullsend resume <run-id>` (transient stops bare; ambiguity/owner stops with --answer/--answer-file; limit stops with --extend-limit <N> or --answer; missing-config stops with --proof-cmd / --grade-* / --sweep-*).",
  ].join("\n");
}

function parsePipelineMode(raw: string | undefined): PipelineMode {
  if (raw === undefined) return "skeleton";
  if (raw === "full" || raw === "skeleton") return raw;
  throw new Error(`Invalid --mode '${raw}'; expected 'full' or 'skeleton'.`);
}

export interface CliExecutionOverrides {
  readonly pipeline?: Partial<PipelineOptions>;
  readonly driver?: Partial<DriverOptions>;
}

function executeRunForMode(
  runId: string,
  stateDir: string,
  opts: {
    readonly lockPath?: string;
    readonly mcpUrl?: string;
    readonly projectId?: string;
    readonly allowIssueRetry?: boolean;
    readonly resumeInput?: ResumeInput;
  },
  overrides?: CliExecutionOverrides,
) {
  const runPaths = resolveRunPaths(stateDir, runId);
  const mode = replayJournal(runPaths.journalPath).state.pipelineMode;
  if (mode === "full") {
    return runPipeline(runId, { ...(overrides?.pipeline ?? {}), stateDir, ...opts });
  }
  if (hasResumeInput(opts.resumeInput)) {
    throw new Error("Resume inputs (--answer, --extend-limit, config overrides) are supported only in --mode full runs.");
  }
  return runDriver(runId, { ...(overrides?.driver ?? {}), stateDir, ...opts });
}

function spawnDetachedWorker(
  runId: string,
  stateDir: string,
  opts: {
    readonly lockPath?: string;
    readonly mcpUrl?: string;
    readonly projectId?: string;
    readonly allowIssueRetry?: boolean;
  },
): { readonly pid: number } {
  const bunBin = resolveBun(process.env);
  const entryPath = fileURLToPath(import.meta.url);
  const runPaths = resolveRunPaths(stateDir, runId);
  const workerArgs = [entryPath, "_run", "--state-dir", stateDir];
  if (opts.lockPath) workerArgs.push("--lock", opts.lockPath);
  if (opts.mcpUrl) workerArgs.push("--mcp-url", opts.mcpUrl);
  if (opts.projectId) workerArgs.push("--project-id", opts.projectId);
  if (opts.allowIssueRetry) workerArgs.push("--allow-issue-retry");
  workerArgs.push("--", runId);

  const logFd = openSync(runPaths.workerLogPath, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY, 0o600);
  try {
    const child = spawn(bunBin, workerArgs, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
    if (!child.pid) {
      throw new Error("Failed to spawn detached fullsend worker (no PID returned).");
    }
    writeWorkerMeta(runPaths.workerMetaPath, {
      pid: child.pid,
      startedAt: new Date().toISOString(),
    });
    child.unref();
    return { pid: child.pid };
  } finally {
    closeSync(logFd);
  }
}

export async function runCli(
  argv: ReadonlyArray<string>,
  overrides?: CliExecutionOverrides,
): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(usage());
    return 0;
  }

  const rest = argv.slice(1);

  if (sub === "preflight") {
    const { values } = parseSubcommandArgs(rest, PREFLIGHT_OPTIONS, false);
    if (values.help === true) {
      console.log(usage());
      return 0;
    }
    const asJson = values.json === true;
    const stateDir = resolveStateDir(strOpt(values, "state-dir"), process.env);
    const lockPath = strOpt(values, "lock");
    const mcpUrl = strOpt(values, "mcp-url");
    const res = await runPreflight({ lockPath, stateDir, mcpUrl });
    const summary = {
      ok: res.ok,
      bunPath: res.bunPath,
      lockPath: res.lockPath,
      lockSha256: res.lockSha256,
      origin: res.origin,
      tokenSid: res.tokenSid,
      tokenExpiresAt: res.tokenExpiresAt,
      tokenRemainingMs: res.tokenRemainingMs,
      warnings: res.warnings,
      errors: res.errors,
      roles: res.roles,
    };
    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`preflight: ${res.ok ? "OK" : "FAILED"}`);
      if (res.bunPath) console.log(`  bun: ${res.bunPath}`);
      console.log(`  lock: ${res.lockPath}${res.lockSha256 ? ` (${res.lockSha256.slice(0, 12)})` : ""}`);
      if (res.origin) console.log(`  t3: ${res.origin}`);
      if (res.tokenExpiresAt) console.log(`  token_expires_at: ${res.tokenExpiresAt}`);
      for (const w of res.warnings) console.log(`  warning: ${w}`);
      for (const e of res.errors) console.error(`  error: ${e}`);
    }
    return res.ok ? 0 : 1;
  }

  if (sub === "start") {
    const { values, positionals } = parseSubcommandArgs(rest, START_OPTIONS, true);
    if (values.help === true) {
      console.log(usage());
      return 0;
    }
    const asJson = values.json === true;
    const stateDir = resolveStateDir(strOpt(values, "state-dir"), process.env);
    const lockPath = strOpt(values, "lock");
    const mcpUrl = strOpt(values, "mcp-url");
    const projectId = strOpt(values, "project-id");
    const requestFile = strOpt(values, "request-file");

    if (requestFile !== undefined && positionals.length > 0) {
      throw new Error("Pass either a positional request string or --request-file, not both.");
    }
    let requestBytes: Uint8Array;
    if (requestFile !== undefined) {
      requestBytes = readFileSync(requestFile);
    } else if (positionals.length === 1) {
      requestBytes = Buffer.from(positionals[0]!, "utf8");
    } else if (positionals.length > 1) {
      throw new Error(`start takes at most one positional request argument; unexpected: ${positionals.slice(1).join(" ")}`);
    } else {
      throw new Error("start requires a request string or --request-file <path>.");
    }
    if (requestBytes.byteLength === 0) {
      throw new Error("Request must be non-empty.");
    }
    if (values.detach === true && values.foreground === true) {
      throw new Error("Pass either --detach or --foreground, not both.");
    }
    const detach = values.foreground === true ? false : values.detach === false ? false : true;

    const mode = parsePipelineMode(strOpt(values, "mode"));
    const { proofCommands, gradeConfig, sweepConfig } = parseGradeAndSweepOptions(values);
    const init = initializeRun({
      requestBytes,
      repoRoot: strOpt(values, "repo-root"),
      repoSlug: strOpt(values, "repo"),
      baseSha: strOpt(values, "base-sha"),
      baseBranch: strOpt(values, "base-branch"),
      ...(proofCommands && proofCommands.length > 0 ? { proofCommands } : {}),
      ...(gradeConfig ? { gradeConfig } : {}),
      ...(sweepConfig ? { sweepConfig } : {}),
      projectId,
      lockPath,
      mcpUrl,
      stateDir,
      runId: strOpt(values, "run-id"),
      mode,
    });

    if (detach) {
      const { pid } = spawnDetachedWorker(init.runId, stateDir, { lockPath, mcpUrl, projectId });
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              runId: init.runId,
              pid,
              detached: true,
              mode,
              requestSha256: init.requestSha256,
              runDir: init.runPaths.runDir,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(init.runId);
      }
      return 0;
    }

    const finalState = await executeRunForMode(
      init.runId,
      stateDir,
      { lockPath, mcpUrl, projectId },
      overrides,
    );
    if (asJson) {
      console.log(JSON.stringify(getRunStatus(init.runId, stateDir), null, 2));
    } else {
      console.log(`${finalState.runId}: ${finalState.status} (stage=${finalState.currentStage})`);
    }
    return finalState.status === "completed" ? 0 : finalState.status === "stopped" ? 2 : 1;
  }

  if (sub === "status") {
    const { values, positionals } = parseSubcommandArgs(rest, STATUS_OPTIONS, true, true);
    if (values.help === true) {
      console.log(usage());
      return 0;
    }
    if (positionals.length !== 1) {
      throw new Error(
        positionals.length === 0
          ? "status requires <run-id>."
          : `status takes exactly one <run-id> argument; unexpected: ${positionals.slice(1).join(" ")}`,
      );
    }
    const asJson = values.json === true;
    const stateDir = resolveStateDir(strOpt(values, "state-dir"), process.env);
    const runId = positionals[0]!;
    const status = getRunStatus(runId, stateDir);
    if (asJson) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`run: ${status.runId}`);
      console.log(`  status: ${status.status} (mode: ${status.pipelineMode})`);
      console.log(`  stage: ${status.stage} (completed: ${status.completedStages.join(", ") || "none"})`);
      if (status.requestSha256) console.log(`  request_sha256: ${status.requestSha256}`);
      if (status.baseSha) console.log(`  base_sha: ${status.baseSha}`);
      if (status.headSha) console.log(`  head_sha: ${status.headSha}`);
      if (status.issueUrl) console.log(`  issue_url: ${status.issueUrl}`);
      if (status.prUrl) console.log(`  pr_url: ${status.prUrl}`);
      if (status.mergeSha) console.log(`  merge_sha: ${status.mergeSha}`);
      if (status.tokenExpiresAt) console.log(`  token_expires_at: ${status.tokenExpiresAt}`);
      for (const w of status.warnings) console.log(`  warning: ${w}`);
      if (status.stopReason) console.log(`  stop_reason: ${status.stopReason}`);
      if (status.stopQuestion) console.log(`  stop_question: ${status.stopQuestion}`);
      if (status.bunPath) console.log(`  bun_path: ${status.bunPath}`);
      if (status.activeTransition) console.log(`  active_transition: ${status.activeTransition}`);
      if (status.activeThreadId) console.log(`  active_thread: ${status.activeThreadId}`);
      if (status.workerPid !== undefined) {
        console.log(`  worker_pid: ${status.workerPid} (${status.workerAlive ? "alive" : "stopped"})`);
      }
      if (status.truncatedTail) console.log("  journal_note: truncated trailing line detected (recoverable)");
      if (status.lastError) console.log(`  last_error: ${status.lastError}`);
    }
    return 0;
  }

  if (sub === "report") {
    const { values, positionals } = parseSubcommandArgs(rest, REPORT_OPTIONS, true, true);
    if (values.help === true) {
      console.log(usage());
      return 0;
    }
    if (positionals.length !== 1) {
      throw new Error(
        positionals.length === 0
          ? "report requires <run-id>."
          : `report takes exactly one <run-id> argument; unexpected: ${positionals.slice(1).join(" ")}`,
      );
    }
    const asJson = values.json === true;
    const stateDir = resolveStateDir(strOpt(values, "state-dir"), process.env);
    const runId = positionals[0]!;
    const runPaths = resolveRunPaths(stateDir, runId);
    if (!existsSync(runPaths.runDir)) {
      throw new Error(`Run '${runId}' does not exist at '${runPaths.runDir}'.`);
    }
    const report = buildRunReport(runId, stateDir);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      process.stdout.write(formatRunReportMarkdown(report));
    }
    return 0;
  }

  if (sub === "resume") {
    const { values, positionals } = parseSubcommandArgs(rest, RESUME_OPTIONS, true, true);
    if (values.help === true) {
      console.log(usage());
      return 0;
    }
    if (positionals.length !== 1) {
      throw new Error(
        positionals.length === 0
          ? "resume requires <run-id>."
          : `resume takes exactly one <run-id> argument; unexpected: ${positionals.slice(1).join(" ")}`,
      );
    }
    if (values.detach === true && values.foreground === true) {
      throw new Error("Pass either --detach or --foreground, not both.");
    }
    const asJson = values.json === true;
    const stateDir = resolveStateDir(strOpt(values, "state-dir"), process.env);
    const lockPath = strOpt(values, "lock");
    const mcpUrl = strOpt(values, "mcp-url");
    const projectId = strOpt(values, "project-id");
    const runId = positionals[0]!;
    const runPaths = resolveRunPaths(stateDir, runId);
    if (!existsSync(runPaths.runDir)) {
      throw new Error(`Run '${runId}' does not exist at '${runPaths.runDir}'.`);
    }
    const allowIssueRetry = values["allow-issue-retry"] === true;
    const rawAnswer = strOpt(values, "answer");
    const answerFile = strOpt(values, "answer-file");
    if (rawAnswer !== undefined && answerFile !== undefined) {
      throw new Error("Pass either --answer or --answer-file, not both.");
    }
    let answer = rawAnswer;
    if (answerFile !== undefined) {
      answer = readFileSync(answerFile, "utf8").trim();
      if (!answer) {
        throw new Error(`Answer file '${answerFile}' is empty.`);
      }
    }
    const rawExtendLimit = strOpt(values, "extend-limit");
    let extraRounds: number | undefined;
    if (rawExtendLimit !== undefined) {
      if (!/^[1-9][0-9]*$/u.test(rawExtendLimit.trim())) {
        throw new Error(`Invalid --extend-limit '${rawExtendLimit}'; expected a positive integer.`);
      }
      extraRounds = Number(rawExtendLimit.trim());
    }
    const { proofCommands, gradeConfig, sweepConfig } = parseGradeAndSweepOptions(values);
    const resumeInput: ResumeInput | undefined =
      answer !== undefined || extraRounds !== undefined || proofCommands || gradeConfig || sweepConfig
        ? {
            ...(answer !== undefined ? { answer } : {}),
            ...(extraRounds !== undefined ? { extraRounds } : {}),
            ...(proofCommands ? { proofCommands } : {}),
            ...(gradeConfig ? { gradeConfig } : {}),
            ...(sweepConfig ? { sweepConfig } : {}),
          }
        : undefined;

    if (values.detach === true) {
      const mode = replayJournal(runPaths.journalPath).state.pipelineMode;
      if (mode === "full") {
        const prep = prepareDetachedResume(runId, stateDir, resumeInput);
        if (!prep.ready) {
          if (asJson) {
            console.log(JSON.stringify(getRunStatus(runId, stateDir), null, 2));
          } else {
            console.log(`${prep.state.runId}: ${prep.state.status} (stage=${prep.state.currentStage})`);
          }
          return prep.state.status === "completed" ? 0 : prep.state.status === "stopped" ? 2 : 1;
        }
      } else if (hasResumeInput(resumeInput)) {
        throw new Error("Resume inputs (--answer, --extend-limit, config overrides) are supported only in --mode full runs.");
      }
      const { pid } = spawnDetachedWorker(runId, stateDir, { lockPath, mcpUrl, projectId, allowIssueRetry });
      if (asJson) {
        console.log(JSON.stringify({ runId, pid, detached: true }, null, 2));
      } else {
        console.log(runId);
      }
      return 0;
    }
    const finalState = await executeRunForMode(
      runId,
      stateDir,
      {
        lockPath,
        mcpUrl,
        projectId,
        allowIssueRetry,
        ...(resumeInput ? { resumeInput } : {}),
      },
      overrides,
    );
    if (asJson) {
      console.log(JSON.stringify(getRunStatus(runId, stateDir), null, 2));
    } else {
      console.log(`${finalState.runId}: ${finalState.status} (stage=${finalState.currentStage})`);
    }
    return finalState.status === "completed" ? 0 : finalState.status === "stopped" ? 2 : 1;
  }

  if (sub === "_run") {
    const { values, positionals } = parseSubcommandArgs(rest, INTERNAL_RUN_OPTIONS, true);
    if (values.help === true) {
      console.log(usage());
      return 0;
    }
    if (positionals.length !== 1) {
      throw new Error(
        positionals.length === 0
          ? "_run requires <run-id>."
          : `_run takes exactly one <run-id> argument; unexpected: ${positionals.slice(1).join(" ")}`,
      );
    }
    const stateDir = resolveStateDir(strOpt(values, "state-dir"), process.env);
    const lockPath = strOpt(values, "lock");
    const mcpUrl = strOpt(values, "mcp-url");
    const projectId = strOpt(values, "project-id");
    const runId = positionals[0]!;
    const allowIssueRetry = values["allow-issue-retry"] === true;
    const finalState = await executeRunForMode(runId, stateDir, { lockPath, mcpUrl, projectId, allowIssueRetry });
    return finalState.status === "completed" ? 0 : finalState.status === "stopped" ? 2 : 1;
  }

  throw new Error(`Unknown subcommand '${sub}'.\n${usage()}`);
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error(`fullsend: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
