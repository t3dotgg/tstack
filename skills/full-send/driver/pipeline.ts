import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assembleBrief } from "./brief.ts";
import { runChecker } from "./checker.ts";
import {
  createAndVerifyIssue,
  type DriverOptions,
  openMcpClient,
  resolveProjectIdForRepo,
} from "./driver.ts";
import {
  assertCommitLockedGradeResult,
  type Grader,
  type GradeRequest,
  KeytoolGrader,
  type OracleSpec,
} from "./grader.ts";
import {
  type FiledIssue,
  formatRequestIssueTitle,
  GhIssueFiler,
  resolveBaseShaFromGit,
  resolveRepoSlugFromGit,
} from "./issue.ts";
import {
  acquireRunLock,
  appendNextJournalEntry,
  type JournalEventType,
  type JournalStage,
  repairJournalTail,
  replayJournal,
  type ReplayedRunState,
  resolveGitTopLevel,
  resolveRunPaths,
  resolveStateDir,
  sha256Bytes,
  writeWorkerMeta,
} from "./journal.ts";
import { defaultLockPath, type LockFile } from "./lock.ts";
import {
  buildPullRequestBody,
  formatPullRequestTitle,
  GateMergeRunner,
  GhPrClient,
  type MergeMethod,
  type MergeRunner,
  type PrClient,
  type PullRequestInfo,
} from "./pr.ts";
import { checkTokenExpiry, DEFAULT_TOKEN_WARN_WINDOW_MS, type PreflightResult, runPreflight } from "./preflight.ts";
import { buildRunReportFromState, hashRunReport } from "./report.ts";
import { FULL_SHA_RE, type ReviewerFinding } from "./schemas.ts";
import { type BuilderReplyProvider, type KeyOracleSpec, runKeyStage, runReviewLoop } from "./stages.ts";
import {
  getFileModeOctal,
  launchGuardedThread,
  type McpClient,
  type McpToolCaller,
  type OrchestratorCapabilities,
  ThreadStalledError,
  type TokenClaims,
  waitWithStallDetection,
} from "./t3.ts";

export type PipelineCheckpoint =
  | `before_stage:${JournalStage}`
  | `after_stage:${JournalStage}`
  | "after_dispatch:pr"
  | "after_created:pr"
  | "after_dispatch:merge"
  | "after_side_effect:merge"
  | "before_finalize";

export interface BuildContext {
  readonly runId: string;
  readonly runDir: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly baseBranch: string;
  readonly requestPath: string;
  readonly requestSha256: string;
  readonly projectId: string;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly existingThreadId?: string;
  readonly existingThreadRunId?: string;
  readonly onThreadStarted?: (info: { readonly threadId: string; readonly threadRunId?: string }) => void;
}

export interface BuildOutput {
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly claims?: ReadonlyArray<string>;
}

export type BuildRunner = (ctx: BuildContext) => Promise<BuildOutput> | BuildOutput;

export interface PipelineFixContext {
  readonly runId: string;
  readonly stage: "proof" | "grade" | "sweep" | "integrity" | "review" | "ci_wait";
  readonly attempt: number;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly branch: string;
  readonly builderThreadId?: string;
  readonly feedback: string;
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly findings?: ReadonlyArray<ReviewerFinding>;
  readonly failingChecks?: ReadonlyArray<string>;
  readonly client: McpToolCaller;
  readonly lock: LockFile;
}

export interface PipelineFixOutput {
  readonly headSha: string;
  readonly claims?: ReadonlyArray<string>;
  readonly summary?: string;
}

export type PipelineFixRunner = (ctx: PipelineFixContext) => Promise<PipelineFixOutput> | PipelineFixOutput;

export interface ProofContext {
  readonly runId: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly attempt: number;
  readonly commands: ReadonlyArray<string>;
}

export interface ProofOutput {
  readonly passed: boolean;
  readonly commands: ReadonlyArray<string>;
  readonly summary: string;
  readonly failureReason?: string;
}

export type ProofRunner = (ctx: ProofContext) => Promise<ProofOutput> | ProofOutput;

export interface SweepContext {
  readonly runId: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly attempt: number;
}

export interface SweepOutput {
  readonly status: "passed" | "failed" | "skipped";
  readonly reason: string;
  readonly contractPath?: string;
  readonly groups?: ReadonlyArray<string>;
  readonly unexplainedGroups?: ReadonlyArray<string>;
}

export type SweepRunner = (ctx: SweepContext) => Promise<SweepOutput> | SweepOutput;

export interface IntegrityScanFlag {
  readonly id: string;
  readonly summary: string;
}

export interface IntegrityScanContext {
  readonly runId: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly attempt: number;
}

export interface IntegrityScanResult {
  readonly flags: ReadonlyArray<IntegrityScanFlag>;
}

export type IntegrityScanner = (ctx: IntegrityScanContext) => Promise<IntegrityScanResult> | IntegrityScanResult;

export type PushBranchRunner = (ctx: {
  readonly repoRoot: string;
  readonly branch: string;
  readonly headSha: string;
}) => Promise<void> | void;

export interface PipelineOptions extends Omit<DriverOptions, "onCheckpoint"> {
  readonly baseBranch?: string;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly buildRunner?: BuildRunner;
  readonly fixRunner?: PipelineFixRunner;
  readonly proofRunner?: ProofRunner;
  readonly grader?: Grader;
  readonly sweepRunner?: SweepRunner;
  readonly integrityScanner?: IntegrityScanner;
  readonly requestBuilderReply?: BuilderReplyProvider;
  readonly prClient?: PrClient;
  readonly mergeRunner?: MergeRunner;
  readonly pushBranch?: PushBranchRunner;
  readonly mergeMethod?: MergeMethod;
  readonly scanPath?: string;
  readonly maxProofFixRounds?: number;
  readonly maxGradeFixRounds?: number;
  readonly maxSweepFixRounds?: number;
  readonly maxIntegrityFixRounds?: number;
  readonly maxCiFixRounds?: number;
  readonly ciPollIntervalMs?: number;
  readonly ciTimeoutMs?: number;
  readonly checkerRuntimeMode?: "approval-required" | "auto";
  readonly waitPollTimeoutMs?: number;
  readonly onCheckpoint?: (point: PipelineCheckpoint) => Promise<void> | void;
}

const BUILD_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["head_sha", "branch", "claims"],
  properties: {
    head_sha: { type: "string" },
    branch: { type: "string" },
    claims: { type: "array", items: { type: "string" } },
  },
};

const FIX_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["head_sha", "claims"],
  properties: {
    head_sha: { type: "string" },
    claims: { type: "array", items: { type: "string" } },
  },
};

function runGitSync(args: ReadonlyArray<string>, cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8").trim(),
    stderr: proc.stderr.toString("utf8").trim(),
  };
}

function listChangedFiles(repoRoot: string, baseSha: string, headSha: string): ReadonlyArray<string> {
  const res = runGitSync(["diff", "--name-only", `${baseSha}..${headSha}`], repoRoot);
  if (res.exitCode !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function resolveCurrentBranch(repoRoot: string): string {
  const res = runGitSync(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  if (res.exitCode === 0 && res.stdout && res.stdout !== "HEAD") return res.stdout;
  return "main";
}

function defaultPushBranch(ctx: { readonly repoRoot: string; readonly branch: string; readonly headSha: string }): void {
  // Fork hygiene: push strictly to 'origin', never 'upstream'.
  const res = runGitSync(["push", "-u", "origin", ctx.branch], ctx.repoRoot);
  if (res.exitCode !== 0) {
    throw new Error(`git push -u origin ${ctx.branch} failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
  }
}

async function runDefaultT3Build(ctx: BuildContext): Promise<BuildOutput> {
  const requestText = readFileSync(ctx.requestPath, "utf8");
  let threadId = ctx.existingThreadId;
  let threadRunId = ctx.existingThreadRunId;
  const clientRequestId = `fullsend:${ctx.runId}:build`;

  if (!threadId) {
    const prompt = [
      requestText,
      "",
      "---",
      "",
      "## Driven Build Instructions",
      "",
      `- Base commit: \`${ctx.baseSha}\` (base branch: \`${ctx.baseBranch}\`)`,
      "- Implement the requested change cleanly on a feature branch and commit your changes.",
      "- Do NOT skip required stages, close review blockers, or record gate receipts directly.",
      "- Submit your final commit SHA, branch name, and labelled claims via `t3_submit_output`.",
    ].join("\n");

    const launched = await launchGuardedThread(ctx.client, ctx.capabilities, {
      title: `fullsend-build-${ctx.runId}`,
      projectId: ctx.projectId,
      modelSelection: ctx.lock.roles.builder,
      clientRequestId,
      runtimeMode: "auto",
      workspaceStrategy: { type: "root" },
      outputSchema: BUILD_OUTPUT_SCHEMA,
      message: prompt,
    });
    threadId = typeof launched.threadId === "string" && launched.threadId.trim() ? launched.threadId.trim() : "";
    if (!threadId) throw new Error("t3_thread_launch for builder returned no threadId.");
    threadRunId = typeof launched.runId === "string" && launched.runId.trim() ? launched.runId.trim() : undefined;
    ctx.onThreadStarted?.({ threadId, threadRunId });
  }

  const waited = await waitWithStallDetection(ctx.client, {
    threadId,
    runId: threadRunId,
    untilOutput: true,
    timeoutMs: ctx.lock.roles.builder.timeoutMs,
    stage: "build",
  });
  const out = (waited.output ?? {}) as Record<string, unknown>;
  const headSha = typeof out.head_sha === "string" ? out.head_sha.trim() : "";
  const branch = typeof out.branch === "string" && out.branch.trim() ? out.branch.trim() : resolveCurrentBranch(ctx.repoRoot);
  if (!FULL_SHA_RE.test(headSha)) {
    throw new Error(`Builder output returned invalid head_sha '${String(out.head_sha)}'.`);
  }
  const claims = Array.isArray(out.claims)
    ? out.claims.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : [];
  return {
    headSha,
    branch,
    baseBranch: ctx.baseBranch,
    threadId,
    threadRunId,
    claims,
  };
}

async function runDefaultT3Fix(ctx: PipelineFixContext): Promise<PipelineFixOutput> {
  if (!ctx.builderThreadId) {
    throw new Error(`Cannot run default T3 fix for stage '${ctx.stage}' without builderThreadId.`);
  }
  const clientRequestId = `fullsend:${ctx.runId}:fix:${ctx.stage}:${ctx.attempt}:${ctx.headSha}`;
  const lines = [
    `## Fix Required (${ctx.stage}, attempt ${ctx.attempt})`,
    "",
    `- Current head: \`${ctx.headSha}\` on branch \`${ctx.branch}\``,
    "",
    ctx.feedback,
    "",
    "Commit your fix on the branch and submit the new 40-character `head_sha` and updated `claims` via `t3_submit_output`.",
  ];
  const sent = await ctx.client.callTool("t3_thread_send", {
    threadId: ctx.builderThreadId,
    mode: "queue",
    clientRequestId,
    outputSchema: FIX_OUTPUT_SCHEMA,
    message: lines.join("\n"),
  });
  const sentRunId = typeof sent.runId === "string" && sent.runId.trim() ? sent.runId.trim() : undefined;
  const waited = await waitWithStallDetection(ctx.client, {
    threadId: ctx.builderThreadId,
    runId: sentRunId,
    untilOutput: true,
    timeoutMs: ctx.lock.roles.builder.timeoutMs,
    stage: `fix:${ctx.stage}`,
  });
  const out = (waited.output ?? {}) as Record<string, unknown>;
  const headSha = typeof out.head_sha === "string" ? out.head_sha.trim() : "";
  if (!FULL_SHA_RE.test(headSha)) {
    throw new Error(`Fix output for '${ctx.stage}' returned invalid head_sha '${String(out.head_sha)}'.`);
  }
  const claims = Array.isArray(out.claims)
    ? out.claims.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : undefined;
  return { headSha, ...(claims ? { claims } : {}) };
}

function defaultProofRunner(ctx: ProofContext): ProofOutput {
  const cmds =
    ctx.commands.length > 0
      ? ctx.commands
      : existsSync(join(ctx.repoRoot, "scripts", "check.py"))
        ? ["python3 scripts/check.py"]
        : [];
  if (cmds.length === 0) {
    return {
      passed: true,
      commands: [],
      summary: "No fixed base-commit proof commands configured.",
    };
  }
  for (const cmd of cmds) {
    const proc = Bun.spawnSync(["sh", "-c", cmd], { cwd: ctx.repoRoot, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      const detail = (proc.stderr.toString("utf8") || proc.stdout.toString("utf8")).trim().slice(0, 400);
      return {
        passed: false,
        commands: cmds,
        summary: `Command failed (exit ${proc.exitCode}): ${cmd}`,
        failureReason: `${cmd} exited ${proc.exitCode}${detail ? `: ${detail}` : ""}`,
      };
    }
  }
  return {
    passed: true,
    commands: cmds,
    summary: `Passed ${cmds.length} proof command(s): ${cmds.join(" && ")}`,
  };
}

function pathMatchesSweepRule(changedPath: string, rule: string): boolean {
  if (rule.endsWith("/")) return changedPath.startsWith(rule);
  return changedPath === rule;
}

function defaultSweepRunner(ctx: SweepContext): SweepOutput {
  const findContracts = (ref: string): string[] => {
    const res = runGitSync(["ls-tree", "-r", "--name-only", ref], ctx.repoRoot);
    if (res.exitCode !== 0 || !res.stdout) return [];
    return res.stdout
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter((p) => p === "checkpoints.json" || p.endsWith("/checkpoints.json"));
  };
  const contracts = [...new Set([...findContracts(ctx.baseSha), ...findContracts(ctx.headSha)])];
  if (contracts.length === 0) {
    return { status: "skipped", reason: "Repository tracks no checkpoints.json contract." };
  }
  const changed = listChangedFiles(ctx.repoRoot, ctx.baseSha, ctx.headSha);
  for (const contractPath of contracts) {
    if (changed.includes(contractPath)) {
      return {
        status: "failed",
        reason: `Contract '${contractPath}' changed; regression sweep adapter required.`,
        contractPath,
        unexplainedGroups: [`contract-changed:${contractPath}`],
      };
    }
    const blob = runGitSync(["show", `${ctx.headSha}:${contractPath}`], ctx.repoRoot);
    if (blob.exitCode !== 0) continue;
    let parsed: { sweep_paths?: unknown };
    try {
      parsed = JSON.parse(blob.stdout) as { sweep_paths?: unknown };
    } catch {
      return {
        status: "failed",
        reason: `Contract '${contractPath}' is invalid JSON; regression sweep required.`,
        contractPath,
        unexplainedGroups: [`invalid-contract:${contractPath}`],
      };
    }
    const sweepPaths = parsed.sweep_paths;
    const validPaths =
      Array.isArray(sweepPaths) &&
      sweepPaths.length > 0 &&
      sweepPaths.every((p): p is string => typeof p === "string" && p.trim().length > 0);
    if (!validPaths) {
      return {
        status: "failed",
        reason: `Contract '${contractPath}' has no valid sweep_paths; regression sweep required for every PR.`,
        contractPath,
        unexplainedGroups: [`sweep-required:${contractPath}`],
      };
    }
    const touched = changed.filter((f) => sweepPaths.some((rule) => pathMatchesSweepRule(f, rule)));
    if (touched.length > 0) {
      return {
        status: "failed",
        reason: `Contract '${contractPath}' sweep_paths matched changed files (${touched.join(", ")}); regression sweep required.`,
        contractPath,
        unexplainedGroups: touched,
      };
    }
  }
  return {
    status: "skipped",
    reason: `No changed files matched sweep_paths in ${contracts.join(", ")}.`,
  };
}

function resolveScanScriptPath(
  explicitPath?: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const direct = explicitPath?.trim() || env.TSTACK_TEST_INTEGRITY_SCAN?.trim();
  if (direct && existsSync(direct)) return direct;
  const driverDir = dirname(fileURLToPath(import.meta.url));
  const home = env.HOME?.trim() || homedir();
  const candidates = [
    join(driverDir, "..", "..", "test-integrity", "scan.py"),
    join(home, ".claude", "skills", "test-integrity", "scan.py"),
    join(home, ".codex", "skills", "test-integrity", "scan.py"),
    join(home, ".agents", "skills", "test-integrity", "scan.py"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function makeDefaultIntegrityScanner(
  explicitScanPath?: string,
  env: Record<string, string | undefined> = process.env,
): IntegrityScanner {
  return (ctx) => {
    const scanPath = resolveScanScriptPath(explicitScanPath, env);
    if (!scanPath) {
      throw new Error(
        "Could not locate test-integrity/scan.py; set TSTACK_TEST_INTEGRITY_SCAN or pass scanPath.",
      );
    }
    const proc = Bun.spawnSync(
      ["python3", scanPath, "--repo", ctx.repoRoot, "--base", ctx.baseSha, "--json"],
      { cwd: ctx.repoRoot, stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      throw new Error(
        `test-integrity scan.py failed (exit ${proc.exitCode}): ${proc.stderr.toString("utf8").trim()}`,
      );
    }
    const parsed = JSON.parse(proc.stdout.toString("utf8")) as { flags?: unknown } | unknown[];
    const rawFlags = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { flags?: unknown }).flags)
        ? ((parsed as { flags: unknown[] }).flags)
        : [];
    const flags: IntegrityScanFlag[] = [];
    for (const item of rawFlags) {
      if (typeof item !== "object" || item === null) continue;
      const o = item as Record<string, unknown>;
      const id = typeof o.id === "string" ? o.id : typeof o.flag_id === "string" ? o.flag_id : "";
      if (!id) continue;
      const file = typeof o.file === "string" ? o.file : "";
      const kind = typeof o.kind === "string" ? o.kind : typeof o.reason === "string" ? o.reason : "flagged";
      flags.push({ id, summary: file ? `${file}: ${kind}` : kind });
    }
    return { flags };
  };
}

function buildOracleSpecsFromKeyStage(
  oracles: ReadonlyArray<KeyOracleSpec>,
  lock: LockFile,
): ReadonlyArray<OracleSpec> {
  return oracles.map((o) => {
    const roleCfg = lock.roles[o.role];
    return {
      id: o.role,
      family: roleCfg.family,
      provider: roleCfg.provider,
      model: roleCfg.model,
      oracleSha256: sha256Bytes(Buffer.from(`${o.role}:${o.oracleCommand}:${o.rules.join(",")}`, "utf8")),
      runnerCommand: o.oracleCommand.split(/\s+/u).filter(Boolean),
    };
  });
}

function checkResumeTokenExpiry(
  claims: TokenClaims | undefined,
  state: ReplayedRunState,
  nowMs: number,
  warnWindowMs: number,
  append: (type: JournalEventType, stage: JournalStage, transitionId: string, payload: Record<string, unknown>) => void,
  stage: JournalStage,
): void {
  if (!claims) return;
  const check = checkTokenExpiry(claims, nowMs, warnWindowMs);
  if (!check.ok && check.error) {
    throw new Error(`Token expired on resume: ${check.error}`);
  }
  if (check.warning && !state.warnings.includes(check.warning)) {
    append("token_warning_recorded", stage, `${state.runId}:token-warning:${stage}`, {
      tokenSid: claims.sid,
      tokenExpiresAt: check.expiresAt,
      warning: check.warning,
    });
  }
}

/**
 * Full end-to-end crash-resumable pipeline orchestrator (PR 9).
 *
 * Stages:
 *   intake -> issue -> preflight -> key -> build -> proof -> grade -> sweep ->
 *   integrity -> review (+ arbiter) -> pr -> ci_wait -> merge -> report
 */
export async function runPipeline(runId: string, opts: PipelineOptions = {}): Promise<ReplayedRunState> {
  const env = opts.env ?? process.env;
  const stateDir = resolveStateDir(opts.stateDir, env);
  const runPaths = resolveRunPaths(stateDir, runId);
  const issueFiler = opts.issueFiler ?? new GhIssueFiler();
  const prClient = opts.prClient ?? new GhPrClient();
  const mergeRunner = opts.mergeRunner ?? new GateMergeRunner({ prClient });
  const pushBranch = opts.pushBranch ?? defaultPushBranch;
  const buildRunner = opts.buildRunner ?? runDefaultT3Build;
  const fixRunner = opts.fixRunner ?? runDefaultT3Fix;
  const proofRunner = opts.proofRunner ?? defaultProofRunner;
  const grader = opts.grader ?? new KeytoolGrader({ env });
  const sweepRunner = opts.sweepRunner ?? defaultSweepRunner;
  const integrityScanner = opts.integrityScanner ?? makeDefaultIntegrityScanner(opts.scanPath, env);
  const cliLockPath = opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath();
  const maxProofFixRounds = opts.maxProofFixRounds ?? 3;
  const maxGradeFixRounds = opts.maxGradeFixRounds ?? 3;
  const maxSweepFixRounds = opts.maxSweepFixRounds ?? 2;
  const maxIntegrityFixRounds = opts.maxIntegrityFixRounds ?? 2;
  const maxCiFixRounds = opts.maxCiFixRounds ?? 2;
  const ciPollIntervalMs = opts.ciPollIntervalMs ?? 10_000;
  const ciTimeoutMs = opts.ciTimeoutMs ?? 1_800_000;
  const mergeMethod: MergeMethod = opts.mergeMethod ?? "merge";
  const warnWindowMs = opts.tokenWarnWindowMs ?? DEFAULT_TOKEN_WARN_WINDOW_MS;

  if (!existsSync(runPaths.runDir)) {
    throw new Error(`Run '${runId}' does not exist at '${runPaths.runDir}'.`);
  }

  const lockHandle = acquireRunLock(runPaths.lockPath);
  let ownedClient: McpClient | undefined;
  try {
    repairJournalTail(runPaths.journalPath);
    let replay = replayJournal(runPaths.journalPath);
    if (replay.state.status === "completed") {
      return replay.state;
    }
    const isResumableStop =
      replay.state.status === "stopped" &&
      (replay.state.runStopped?.stopReason === "stalled_on_approval" ||
        replay.state.runStopped?.stopReason === "wait_timeout");
    if (replay.state.status === "stopped" && !isResumableStop) {
      return replay.state;
    }

    const effectiveMcpUrl = opts.mcpUrl?.trim() || replay.state.mcpUrl || env.FULLSEND_MCP_URL?.trim();
    const driverOpts: DriverOptions = {
      ...opts,
      ...(effectiveMcpUrl ? { mcpUrl: effectiveMcpUrl } : {}),
    };

    const append = (
      type: JournalEventType,
      stage: JournalStage,
      transitionId: string,
      payload: Record<string, unknown>,
    ): void => {
      appendNextJournalEntry(runPaths.journalPath, {
        runId,
        type,
        stage,
        transitionId,
        payload,
      });
    };

    const emitReportMarker = (status: ReplayedRunState["status"]): void => {
      const current = replayJournal(runPaths.journalPath).state;
      const report = buildRunReportFromState(current, runPaths.runDir);
      append("report_emitted", "report", `${runId}:report:${status}`, {
        status,
        reportSha256: hashRunReport(report),
      });
    };

    const stopRun = (
      stage: JournalStage,
      stopReason: string,
      question: string,
      extra: Record<string, unknown> = {},
    ): ReplayedRunState => {
      const current = replayJournal(runPaths.journalPath).state;
      append("run_stopped", stage, `${runId}:${stage}:stopped:${stopReason}`, {
        stopReason,
        question,
        ...(current.pr ? { prNumber: current.pr.number, prUrl: current.pr.url } : {}),
        ...(current.headSha ? { headSha: current.headSha } : {}),
        ...extra,
      });
      emitReportMarker("stopped");
      return replayJournal(runPaths.journalPath).state;
    };

    writeWorkerMeta(runPaths.workerMetaPath, { pid: process.pid, startedAt: new Date().toISOString() });
    append("worker_started", replay.state.currentStage, `${runId}:worker:${process.pid}`, {
      pid: process.pid,
    });

    let activeClient: McpToolCaller | undefined;
    let activeTokenClaims: TokenClaims | undefined;
    let cachedPreflight: PreflightResult | undefined;

    const ensureMcp = async (stage: JournalStage): Promise<{ client: McpToolCaller; preflight: PreflightResult }> => {
      if (!activeClient) {
        const conn = await openMcpClient(driverOpts, stateDir, env);
        ownedClient = conn.owned;
        activeClient = conn.client;
        activeTokenClaims = conn.tokenClaims;
      }
      const currentState = replayJournal(runPaths.journalPath).state;
      checkResumeTokenExpiry(
        activeTokenClaims,
        currentState,
        opts.nowMs ?? Date.now(),
        warnWindowMs,
        append,
        stage,
      );
      if (!cachedPreflight) {
        const effectiveLockPath = currentState.lockPath ?? cliLockPath;
        const pf = await runPreflight({
          lockPath: effectiveLockPath,
          stateDir,
          t3Home: driverOpts.t3Home,
          mcpUrl: driverOpts.mcpUrl,
          token: driverOpts.token,
          tokenClaims: activeTokenClaims ?? driverOpts.tokenClaims,
          client: activeClient,
          env,
          nowMs: opts.nowMs,
          tokenWarnWindowMs: warnWindowMs,
          fetchImpl: opts.fetchImpl,
        });
        if (!pf.ok) {
          throw new Error(`Resume preflight refused execution: ${pf.errors.join("; ")}`);
        }
        if (currentState.lockSha256 && pf.lockSha256 !== currentState.lockSha256) {
          throw new Error(
            `Lock file digest changed since preflight: expected ${currentState.lockSha256}, observed ${pf.lockSha256 ?? "none"}.`,
          );
        }
        const newWarnings = pf.warnings.filter((w) => !currentState.warnings.includes(w));
        if (newWarnings.length > 0) {
          append("token_warning_recorded", stage, `${runId}:preflight-resume-warning`, {
            ...(pf.tokenSid ? { tokenSid: pf.tokenSid } : {}),
            ...(pf.tokenExpiresAt ? { tokenExpiresAt: pf.tokenExpiresAt } : {}),
            warnings: newWarnings,
          });
        }
        cachedPreflight = pf;
      }
      return { client: activeClient, preflight: cachedPreflight };
    };

    const runVerificationCycle = async (
      initialHeadSha: string,
      branch: string,
      baseBranch: string,
      initialClaims: ReadonlyArray<string> | undefined,
    ): Promise<
      | { readonly ok: true; readonly headSha: string; readonly claims?: ReadonlyArray<string> }
      | { readonly ok: false; readonly stoppedState: ReplayedRunState }
    > => {
      let headSha = initialHeadSha;
      let claims = initialClaims;

      while (true) {
        const state = replayJournal(runPaths.journalPath).state;
        const repoRoot = state.repoRoot!;
        const baseSha = state.baseSha!;
        const requestSha256 = state.requestSha256!;
        const { client, preflight } = await ensureMcp("proof");
        const lock = preflight.lock!;
        const caps = preflight.capabilities!;
        const builderThreadId = state.build?.threadId;

        // --- Stage: proof ---
        const passedProofOnHead = state.proofs.find((p) => p.headSha === headSha && p.passed);
        if (!passedProofOnHead) {
          await opts.onCheckpoint?.("before_stage:proof");
          const attempt = state.proofs.length + 1;
          const proofOut = await proofRunner({
            runId,
            repoRoot,
            baseSha,
            headSha,
            attempt,
            commands: opts.proofCommands ?? [],
          });
          append("proof_recorded", "proof", `${runId}:proof:${attempt}`, {
            attempt,
            headSha,
            passed: proofOut.passed,
            commands: proofOut.commands,
            summary: proofOut.summary,
            ...(proofOut.failureReason ? { failureReason: proofOut.failureReason } : {}),
          });
          if (!proofOut.passed) {
            const failedCount = replayJournal(runPaths.journalPath).state.proofs.filter((p) => !p.passed).length;
            if (failedCount > maxProofFixRounds) {
              return {
                ok: false,
                stoppedState: stopRun(
                  "proof",
                  "proof_fix_limit_reached",
                  `Proof failed on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s) (limit ${maxProofFixRounds}): ${proofOut.failureReason ?? proofOut.summary}. Please inspect and fix before resuming.`,
                  { headSha },
                ),
              };
            }
            const fixed = await fixRunner({
              runId,
              stage: "proof",
              attempt: failedCount,
              repoRoot,
              baseSha,
              headSha,
              branch,
              builderThreadId,
              feedback: `Proof failed on commit ${headSha}: ${proofOut.failureReason ?? proofOut.summary}`,
              client,
              lock,
            });
            if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === headSha) {
              throw new Error(`Fix runner for proof must advance headSha from '${headSha}'.`);
            }
            headSha = fixed.headSha;
            if (fixed.claims) claims = fixed.claims;
            append("build_completed", "build", `${runId}:build:fix-proof-${failedCount}`, {
              headSha,
              branch,
              baseBranch,
              ...(builderThreadId ? { threadId: builderThreadId } : {}),
              ...(claims ? { claims } : {}),
            });
            continue;
          }
          if (!state.completedStages.includes("proof")) {
            append("transition_completed", "proof", `${runId}:proof:completed`, { headSha, summary: proofOut.summary });
          }
          await opts.onCheckpoint?.("after_stage:proof");
        }

        // --- Stage: grade ---
        const postProofState = replayJournal(runPaths.journalPath).state;
        const passedGradeOnHead = postProofState.grades.find(
          (g) => g.headSha === headSha && (g.status === "passed" || g.status === "skipped_no_contract"),
        );
        if (!passedGradeOnHead) {
          await opts.onCheckpoint?.("before_stage:grade");
          const attempt = postProofState.grades.length + 1;
          if (postProofState.keyStage?.decision === "skipped_no_contract") {
            append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
              attempt,
              headSha,
              status: "skipped_no_contract",
              failedRuleIds: [],
              reason: "Both independent cross-family key writers returned no_contract.",
            });
          } else {
            const keyStage = postProofState.keyStage;
            if (!keyStage || keyStage.decision !== "contract_required") {
              throw new Error("Grade stage requires a completed key stage decision.");
            }
            const keyOracles: KeyOracleSpec[] = [
              {
                role: "key_writer_a",
                family: keyStage.keyWriterA.family,
                oracleCommand: keyStage.keyWriterA.oracleCommand ?? "",
                rules: keyStage.keyWriterA.rules,
                reason: keyStage.keyWriterA.reason,
              },
              {
                role: "key_writer_b",
                family: keyStage.keyWriterB.family,
                oracleCommand: keyStage.keyWriterB.oracleCommand ?? "",
                rules: keyStage.keyWriterB.rules,
                reason: keyStage.keyWriterB.reason,
              },
            ];
            const gradeReq: GradeRequest = {
              runId,
              repoRoot,
              baseCommitSha: baseSha,
              headCommitSha: headSha,
              requestSha256,
              oracles: buildOracleSpecsFromKeyStage(keyOracles, lock),
              trackedFiles: listChangedFiles(repoRoot, baseSha, headSha),
              attempt,
            };
            const gradeRes = await grader.grade(gradeReq);
            assertCommitLockedGradeResult(gradeReq, gradeRes);

            append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
              attempt,
              headSha: gradeRes.headCommitSha,
              status: gradeRes.accepted ? "passed" : "failed",
              backend: gradeRes.backend,
              keySha256: gradeRes.keySha256,
              casesSha256: gradeRes.casesSha256,
              failedRuleIds: gradeRes.failedRuleIds,
              canaryLeaked: gradeRes.canaryLeaked,
              ...(gradeRes.receiptPath ? { receiptPath: gradeRes.receiptPath } : {}),
            });

            if (!gradeRes.accepted) {
              const failedCount = replayJournal(runPaths.journalPath).state.grades.filter(
                (g) => g.status === "failed",
              ).length;
              if (failedCount > maxGradeFixRounds) {
                return {
                  ok: false,
                  stoppedState: stopRun(
                    "grade",
                    "grade_fix_limit_reached",
                    `Grading failed on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s) (failed rules: ${gradeRes.failedRuleIds.join(", ") || "canary/unknown"}). Please inspect and decide how to proceed.`,
                    { headSha, failedRuleIds: gradeRes.failedRuleIds },
                  ),
                };
              }
              // Rule-ID-only feedback: never leak oracle internals or hidden inputs to the builder.
              const ruleList = gradeRes.failedRuleIds.join(", ");
              const fixed = await fixRunner({
                runId,
                stage: "grade",
                attempt: failedCount,
                repoRoot,
                baseSha,
                headSha,
                branch,
                builderThreadId,
                failedRuleIds: gradeRes.failedRuleIds,
                feedback: `Answer-key grade failed on commit ${headSha}. Failed rule IDs: ${ruleList || "(none)"}.`,
                client,
                lock,
              });
              if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === headSha) {
                throw new Error(`Fix runner for grade must advance headSha from '${headSha}'.`);
              }
              headSha = fixed.headSha;
              if (fixed.claims) claims = fixed.claims;
              append("build_completed", "build", `${runId}:build:fix-grade-${failedCount}`, {
                headSha,
                branch,
                baseBranch,
                ...(builderThreadId ? { threadId: builderThreadId } : {}),
                ...(claims ? { claims } : {}),
              });
              continue;
            }
          }
          if (!postProofState.completedStages.includes("grade")) {
            append("transition_completed", "grade", `${runId}:grade:completed`, { headSha });
          }
          await opts.onCheckpoint?.("after_stage:grade");
        }

        // --- Stage: sweep ---
        const postGradeState = replayJournal(runPaths.journalPath).state;
        const passedSweepOnHead = postGradeState.sweeps.find(
          (s) => s.headSha === headSha && (s.status === "passed" || s.status === "skipped"),
        );
        if (!passedSweepOnHead) {
          await opts.onCheckpoint?.("before_stage:sweep");
          const attempt = postGradeState.sweeps.length + 1;
          const sweepOut = await sweepRunner({ runId, repoRoot, baseSha, headSha, attempt });
          const unexplained = sweepOut.unexplainedGroups ?? [];
          const sweepPassed = sweepOut.status === "skipped" || (sweepOut.status === "passed" && unexplained.length === 0);
          append("sweep_recorded", "sweep", `${runId}:sweep:${attempt}`, {
            attempt,
            headSha,
            status: sweepPassed ? sweepOut.status : "failed",
            reason: sweepOut.reason,
            ...(sweepOut.contractPath ? { contractPath: sweepOut.contractPath } : {}),
            groups: sweepOut.groups ?? [],
            unexplainedGroups: unexplained,
          });
          if (!sweepPassed) {
            const failedCount = replayJournal(runPaths.journalPath).state.sweeps.filter(
              (s) => s.status === "failed",
            ).length;
            if (failedCount > maxSweepFixRounds) {
              return {
                ok: false,
                stoppedState: stopRun(
                  "sweep",
                  "sweep_fix_limit_reached",
                  `Regression sweep found unexplained groups on head ${headSha.slice(0, 12)} (${unexplained.join(", ") || sweepOut.reason}) after ${failedCount} attempt(s).`,
                  { headSha, unexplainedGroups: unexplained },
                ),
              };
            }
            const fixed = await fixRunner({
              runId,
              stage: "sweep",
              attempt: failedCount,
              repoRoot,
              baseSha,
              headSha,
              branch,
              builderThreadId,
              feedback: `Regression sweep failed on commit ${headSha}: ${sweepOut.reason}${unexplained.length > 0 ? ` (unexplained: ${unexplained.join(", ")})` : ""}`,
              client,
              lock,
            });
            if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === headSha) {
              throw new Error(`Fix runner for sweep must advance headSha from '${headSha}'.`);
            }
            headSha = fixed.headSha;
            if (fixed.claims) claims = fixed.claims;
            append("build_completed", "build", `${runId}:build:fix-sweep-${failedCount}`, {
              headSha,
              branch,
              baseBranch,
              ...(builderThreadId ? { threadId: builderThreadId } : {}),
              ...(claims ? { claims } : {}),
            });
            continue;
          }
          if (!postGradeState.completedStages.includes("sweep")) {
            append("transition_completed", "sweep", `${runId}:sweep:completed`, { headSha, status: sweepOut.status });
          }
          await opts.onCheckpoint?.("after_stage:sweep");
        }

        // --- Stage: integrity ---
        const postSweepState = replayJournal(runPaths.journalPath).state;
        const passedIntegrityOnHead = postSweepState.integrityRuns.find(
          (i) => i.headSha === headSha && (i.status === "clean" || i.status === "passed"),
        );
        if (!passedIntegrityOnHead) {
          await opts.onCheckpoint?.("before_stage:integrity");
          const attempt = postSweepState.integrityRuns.length + 1;
          const scan = await integrityScanner({ runId, repoRoot, baseSha, headSha, attempt });
          if (scan.flags.length === 0) {
            append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
              attempt,
              headSha,
              status: "clean",
              flags: [],
              rulings: [],
            });
          } else {
            const flagLines = scan.flags.map((f) => `- [${f.id}] ${f.summary}`).join("\n");
            const briefId = `integrity-${attempt}-${headSha.slice(0, 12)}`;
            const brief = assembleBrief({
              runDir: runPaths.runDir,
              requestPath: runPaths.requestPath,
              expectedRequestSha256: requestSha256,
              role: "integrity_judge",
              briefId,
              baseSha,
              headSha,
              findingContext: `Test-integrity scan flags:\n${flagLines}`,
              builderClaims: claims,
            });
            const checked = await runChecker({
              runId,
              runDir: runPaths.runDir,
              requestPath: runPaths.requestPath,
              journalPath: runPaths.journalPath,
              repoRoot,
              role: "integrity_judge",
              commitSha: headSha,
              baseSha,
              brief: {
                briefId: brief.briefId,
                briefPath: brief.briefPath,
                briefSha256: brief.briefSha256,
                requestSha256: brief.requestSha256,
              },
              lock,
              capabilities: caps,
              client,
              clientRequestId: `fullsend:${runId}:integrity:${attempt}:${headSha}`,
              waitPollTimeoutMs: opts.waitPollTimeoutMs,
              runtimeMode: opts.checkerRuntimeMode,
            });
            const rulings = checked.output.rulings.map((r) => ({
              flagId: r.flag_id,
              ruling: r.ruling,
              reason: r.reason,
            }));
            const blocking = rulings.filter((r) => r.ruling === "REPLACE" || r.ruling === "REVERT");
            const status = checked.output.verdict === "PASS" && blocking.length === 0 ? "passed" : "changes_required";
            append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
              attempt,
              headSha,
              status,
              flags: scan.flags.map((f) => f.id),
              rulings,
              judgeModel: checked.model,
            });
            if (status === "changes_required") {
              const failedCount = replayJournal(runPaths.journalPath).state.integrityRuns.filter(
                (i) => i.status === "changes_required",
              ).length;
              if (failedCount > maxIntegrityFixRounds) {
                return {
                  ok: false,
                  stoppedState: stopRun(
                    "integrity",
                    "integrity_fix_limit_reached",
                    `Test-integrity judge ruled REPLACE/REVERT on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s): ${blocking.map((b) => `${b.flagId}=${b.ruling}`).join(", ")}.`,
                    { headSha, blockingRulings: blocking },
                  ),
                };
              }
              const fixed = await fixRunner({
                runId,
                stage: "integrity",
                attempt: failedCount,
                repoRoot,
                baseSha,
                headSha,
                branch,
                builderThreadId,
                feedback: `Test-integrity rulings require changes on commit ${headSha}:\n${blocking.map((b) => `- ${b.flagId} ${b.ruling}: ${b.reason}`).join("\n")}`,
                client,
                lock,
              });
              if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === headSha) {
                throw new Error(`Fix runner for integrity must advance headSha from '${headSha}'.`);
              }
              headSha = fixed.headSha;
              if (fixed.claims) claims = fixed.claims;
              append("build_completed", "build", `${runId}:build:fix-integrity-${failedCount}`, {
                headSha,
                branch,
                baseBranch,
                ...(builderThreadId ? { threadId: builderThreadId } : {}),
                ...(claims ? { claims } : {}),
              });
              continue;
            }
          }
          if (!postSweepState.completedStages.includes("integrity")) {
            append("transition_completed", "integrity", `${runId}:integrity:completed`, { headSha });
          }
          await opts.onCheckpoint?.("after_stage:integrity");
        }

        return { ok: true, headSha, claims };
      }
    };

    const runPrStage = async (
      headSha: string,
      branch: string,
      baseBranch: string,
    ): Promise<PullRequestInfo> => {
      await opts.onCheckpoint?.("before_stage:pr");
      const current = replayJournal(runPaths.journalPath).state;
      const repo = current.repoSlug!;
      const repoRoot = current.repoRoot!;
      const requestBytes = readFileSync(runPaths.requestPath);
      const title = formatPullRequestTitle(runId, requestBytes);
      const body = buildPullRequestBody(current, { headSha, baseBranch });

      await pushBranch({ repoRoot, branch, headSha });

      let prInfo: PullRequestInfo;
      if (current.pr) {
        if (current.pr.headSha === headSha) {
          prInfo = {
            number: current.pr.number,
            url: current.pr.url,
            state: "OPEN",
            headSha: current.pr.headSha,
          };
        } else {
          prInfo = await prClient.updatePr({ repo, number: current.pr.number, body });
          append("pr_progress", "pr", `${runId}:pr:updated:${headSha.slice(0, 12)}`, {
            phase: "updated",
            number: prInfo.number,
            url: prInfo.url,
            headSha,
            branch,
            baseBranch,
          });
          append("pr_recorded", "pr", `${runId}:pr:recorded:${headSha.slice(0, 12)}`, {
            number: prInfo.number,
            url: prInfo.url,
            headSha,
            branch,
            baseBranch,
            title,
            decisionsCount: current.decisionsMade.length,
          });
        }
      } else if (current.prProgress?.phase === "created" && current.prProgress.number !== undefined) {
        // Crash after PR created before pr_recorded: adopt existing PR without duplicating!
        prInfo = await prClient.updatePr({ repo, number: current.prProgress.number, body });
        append("pr_recorded", "pr", `${runId}:pr:recorded`, {
          number: prInfo.number,
          url: prInfo.url,
          headSha,
          branch,
          baseBranch,
          title,
          decisionsCount: current.decisionsMade.length,
        });
      } else if (current.prProgress?.phase === "create_dispatched") {
        // Crash during PR create dispatch: reconcile via branch lookup before creating!
        const existing = await prClient.findExistingPr({ repo, branch, baseBranch });
        if (existing) {
          prInfo = await prClient.updatePr({ repo, number: existing.number, body });
          append("pr_progress", "pr", `${runId}:pr:created`, {
            phase: "created",
            number: prInfo.number,
            url: prInfo.url,
            headSha,
            branch,
            baseBranch,
          });
        } else {
          prInfo = await prClient.createPr({ repo, branch, baseBranch, title, body });
          append("pr_progress", "pr", `${runId}:pr:created`, {
            phase: "created",
            number: prInfo.number,
            url: prInfo.url,
            headSha,
            branch,
            baseBranch,
          });
          await opts.onCheckpoint?.("after_created:pr");
        }
        append("pr_recorded", "pr", `${runId}:pr:recorded`, {
          number: prInfo.number,
          url: prInfo.url,
          headSha,
          branch,
          baseBranch,
          title,
          decisionsCount: current.decisionsMade.length,
        });
      } else {
        append("pr_progress", "pr", `${runId}:pr:dispatch`, {
          phase: "create_dispatched",
          headSha,
          branch,
          baseBranch,
        });
        await opts.onCheckpoint?.("after_dispatch:pr");
        const existing = await prClient.findExistingPr({ repo, branch, baseBranch });
        if (existing) {
          prInfo = await prClient.updatePr({ repo, number: existing.number, body });
        } else {
          prInfo = await prClient.createPr({ repo, branch, baseBranch, title, body });
        }
        append("pr_progress", "pr", `${runId}:pr:created`, {
          phase: "created",
          number: prInfo.number,
          url: prInfo.url,
          headSha,
          branch,
          baseBranch,
        });
        await opts.onCheckpoint?.("after_created:pr");
        append("pr_recorded", "pr", `${runId}:pr:recorded`, {
          number: prInfo.number,
          url: prInfo.url,
          headSha,
          branch,
          baseBranch,
          title,
          decisionsCount: current.decisionsMade.length,
        });
      }

      if (!replayJournal(runPaths.journalPath).state.completedStages.includes("pr")) {
        append("transition_completed", "pr", `${runId}:pr:completed`, {
          number: prInfo.number,
          url: prInfo.url,
          headSha,
        });
      }
      await opts.onCheckpoint?.("after_stage:pr");
      return prInfo;
    };

    let currentStage: JournalStage = "intake";
    try {
      // === Stage 1: intake ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("intake")) {
        currentStage = "intake";
        await opts.onCheckpoint?.("before_stage:intake");
        const tid = `${runId}:intake:1`;
        append("transition_started", "intake", tid, { clientRequestId: `fullsend:${runId}:intake`, attempt: 1 });
        const requestBytes = readFileSync(runPaths.requestPath);
        const actualSha = sha256Bytes(requestBytes);
        if (replay.state.requestSha256 && actualSha !== replay.state.requestSha256) {
          throw new Error(
            `Request hash mismatch on disk: expected ${replay.state.requestSha256}, observed ${actualSha}.`,
          );
        }
        const mode = getFileModeOctal(runPaths.requestPath);
        if (mode !== 0o600) {
          throw new Error(`Expected request.txt mode 0600, got 0${mode.toString(8)}.`);
        }
        const repoRoot = replay.state.repoRoot ?? resolveGitTopLevel(process.cwd());
        const baseSha = replay.state.baseSha ?? resolveBaseShaFromGit(repoRoot);
        const repoSlug = replay.state.repoSlug ?? resolveRepoSlugFromGit(repoRoot);
        const projectId =
          driverOpts.projectId?.trim() ||
          replay.state.projectId ||
          env.FULLSEND_PROJECT_ID?.trim() ||
          (await resolveProjectIdForRepo(repoRoot, driverOpts, stateDir, env));
        append("transition_completed", "intake", tid, {
          requestPath: runPaths.requestPath,
          requestSha256: actualSha,
          requestBytesLength: requestBytes.byteLength,
          repoRoot,
          repoSlug,
          baseSha,
          projectId,
        });
        await opts.onCheckpoint?.("after_stage:intake");
      }

      // === Stage 2: issue ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("issue")) {
        currentStage = "issue";
        await opts.onCheckpoint?.("before_stage:issue");
        const tid = `${runId}:issue:1`;
        const progress = replay.state.inFlightTransition?.stage === "issue" ? replay.state.inFlightTransition.progress : undefined;
        if (replay.state.inFlightTransition?.stage !== "issue") {
          append("transition_started", "issue", tid, { clientRequestId: `fullsend:${runId}:issue`, attempt: 1 });
        }
        const requestBytes = readFileSync(runPaths.requestPath);
        const requestSha256 = replay.state.requestSha256 ?? sha256Bytes(requestBytes);
        const repoSlug = replay.state.repoSlug!;
        const phase = typeof progress?.phase === "string" ? progress.phase : undefined;
        const persistedNumber = typeof progress?.number === "number" ? progress.number : undefined;
        let filed: FiledIssue | null = null;

        if (phase === "created" && persistedNumber !== undefined && issueFiler.verifyRequestIssue) {
          filed = await issueFiler.verifyRequestIssue({
            repo: repoSlug,
            number: persistedNumber,
            requestBytes,
            requestSha256,
          });
        } else if (phase === "create_dispatched" && issueFiler.findExistingIssue) {
          filed = await issueFiler.findExistingIssue({
            runId,
            transitionId: tid,
            repo: repoSlug,
            requestBytes,
            requestSha256,
          });
        }
        if (!filed) {
          if (phase === "create_dispatched" && !opts.allowIssueRetry) {
            throw new Error(
              `Pending issue creation for run '${runId}' is ambiguous; re-run resume or pass --allow-issue-retry.`,
            );
          }
          append("transition_progress", "issue", tid, { phase: "create_dispatched" });
          filed = await createAndVerifyIssue(
            issueFiler,
            {
              runId,
              transitionId: tid,
              repo: repoSlug,
              title: formatRequestIssueTitle(runId, requestBytes),
              requestBytes,
              requestSha256,
            },
            (created) => {
              append("transition_progress", "issue", tid, {
                phase: "created",
                number: created.number,
                url: created.url,
              });
            },
            () => undefined,
          );
        }
        if (filed.bodySha256 !== requestSha256) {
          throw new Error(`Filed issue body digest ${filed.bodySha256} does not match ${requestSha256}.`);
        }
        append("transition_completed", "issue", tid, { issue: filed });
        await opts.onCheckpoint?.("after_stage:issue");
      }

      // === Stage 3: preflight ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("preflight")) {
        currentStage = "preflight";
        await opts.onCheckpoint?.("before_stage:preflight");
        const tid = `${runId}:preflight:1`;
        append("transition_started", "preflight", tid, { clientRequestId: `fullsend:${runId}:preflight`, attempt: 1 });
        const effectiveLockPath = replay.state.lockPath ?? cliLockPath;
        const preflight = await runPreflight({
          lockPath: effectiveLockPath,
          stateDir,
          t3Home: driverOpts.t3Home,
          mcpUrl: driverOpts.mcpUrl,
          token: driverOpts.token,
          tokenClaims: driverOpts.tokenClaims,
          client: driverOpts.client,
          env,
          nowMs: opts.nowMs,
          tokenWarnWindowMs: warnWindowMs,
          fetchImpl: opts.fetchImpl,
        });
        if (!preflight.ok) {
          throw new Error(`Preflight refused run: ${preflight.errors.join("; ")}`);
        }
        cachedPreflight = preflight;
        append("transition_completed", "preflight", tid, {
          bunPath: preflight.bunPath,
          lockPath: preflight.lockPath,
          lockSha256: preflight.lockSha256,
          origin: preflight.origin,
          tokenSid: preflight.tokenSid,
          tokenExpiresAt: preflight.tokenExpiresAt,
          warnings: preflight.warnings,
          roles: preflight.roles,
        });
        await opts.onCheckpoint?.("after_stage:preflight");
      }

      // === Stage 4: key ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("key")) {
        currentStage = "key";
        await opts.onCheckpoint?.("before_stage:key");
        const { client, preflight } = await ensureMcp("key");
        const keyResult = await runKeyStage({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: replay.state.repoRoot!,
          baseSha: replay.state.baseSha!,
          expectedRequestSha256: replay.state.requestSha256!,
          lock: preflight.lock!,
          capabilities: preflight.capabilities!,
          client,
          waitPollTimeoutMs: opts.waitPollTimeoutMs,
          runtimeMode: opts.checkerRuntimeMode,
        });
        if (keyResult.status === "key_writer_disagreement") {
          return stopRun(
            "key",
            "key_writer_disagreement",
            `Independent cross-family key writers disagreed on whether this request has a deterministic contract (${keyResult.keyWriterA.model}=${keyResult.keyWriterA.status}, ${keyResult.keyWriterB.model}=${keyResult.keyWriterB.status}). Clarify whether an answer-key contract is required.`,
            {
              keyWriterA: keyResult.keyWriterA,
              keyWriterB: keyResult.keyWriterB,
            },
          );
        }
        append("transition_completed", "key", `${runId}:key:completed`, {
          decision: keyResult.status,
        });
        await opts.onCheckpoint?.("after_stage:key");
      }

      // === Stage 5: build ===
      replay = replayJournal(runPaths.journalPath);
      const baseBranch = opts.baseBranch?.trim() || replay.state.baseBranch || "main";
      if (!replay.state.build) {
        currentStage = "build";
        await opts.onCheckpoint?.("before_stage:build");
        const tid = `${runId}:build:1`;
        const inFlightBuildProgress =
          replay.state.transitions[tid]?.progress ??
          (replay.state.inFlightTransition?.stage === "build" ? replay.state.inFlightTransition.progress : undefined);
        const existingThreadId =
          typeof inFlightBuildProgress?.threadId === "string"
            ? inFlightBuildProgress.threadId
            : replay.state.runStopped?.stage === "build"
              ? replay.state.runStopped.threadId
              : undefined;
        const existingThreadRunId =
          typeof inFlightBuildProgress?.threadRunId === "string"
            ? inFlightBuildProgress.threadRunId
            : replay.state.runStopped?.stage === "build"
              ? replay.state.runStopped.threadRunId
              : undefined;
        append("transition_started", "build", tid, { clientRequestId: `fullsend:${runId}:build`, attempt: 1 });
        const { client, preflight } = await ensureMcp("build");
        const built = await buildRunner({
          runId,
          runDir: runPaths.runDir,
          repoRoot: replay.state.repoRoot!,
          baseSha: replay.state.baseSha!,
          baseBranch,
          requestPath: runPaths.requestPath,
          requestSha256: replay.state.requestSha256!,
          projectId: replay.state.projectId!,
          lock: preflight.lock!,
          capabilities: preflight.capabilities!,
          client,
          existingThreadId,
          existingThreadRunId,
          onThreadStarted: ({ threadId, threadRunId }) => {
            append("transition_progress", "build", tid, {
              threadId,
              ...(threadRunId ? { threadRunId } : {}),
            });
          },
        });
        if (!FULL_SHA_RE.test(built.headSha)) {
          throw new Error(`Build runner returned invalid headSha '${built.headSha}'.`);
        }
        append("build_completed", "build", `${runId}:build:record`, {
          headSha: built.headSha,
          branch: built.branch,
          baseBranch: built.baseBranch ?? baseBranch,
          ...(built.threadId ? { threadId: built.threadId } : {}),
          ...(built.threadRunId ? { threadRunId: built.threadRunId } : {}),
          ...(built.claims ? { claims: built.claims } : {}),
        });
        append("transition_completed", "build", tid, {
          headSha: built.headSha,
          branch: built.branch,
        });
        await opts.onCheckpoint?.("after_stage:build");
      }

      replay = replayJournal(runPaths.journalPath);
      let headSha = replay.state.headSha ?? replay.state.build!.headSha;
      const branch = replay.state.branch ?? replay.state.build!.branch;
      let claims = replay.state.build?.claims;

      // === Stages 6-9: proof -> grade -> sweep -> integrity ===
      currentStage = "proof";
      const verified = await runVerificationCycle(headSha, branch, baseBranch, claims);
      if (!verified.ok) {
        return verified.stoppedState;
      }
      headSha = verified.headSha;
      claims = verified.claims;

      // === Stage 10: review (+ arbiter) ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("review")) {
        currentStage = "review";
        await opts.onCheckpoint?.("before_stage:review");
        const { client, preflight } = await ensureMcp("review");
        const lock = preflight.lock!;
        const caps = preflight.capabilities!;
        const latestProof = replay.state.proofs.at(-1);
        const latestSweep = replay.state.sweeps.at(-1);
        const latestIntegrity = replay.state.integrityRuns.at(-1);

        const reviewResult = await runReviewLoop({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: replay.state.repoRoot!,
          baseSha: replay.state.baseSha!,
          headSha,
          expectedRequestSha256: replay.state.requestSha256!,
          lock,
          capabilities: caps,
          client,
          builderThreadId: replay.state.build?.threadId,
          requestBuilderReply: opts.requestBuilderReply,
          enableArbiter: true,
          proofSummary: latestProof?.summary,
          sweepGroups: latestSweep?.groups,
          integrityRulings: latestIntegrity?.rulings.map((r) => `${r.flagId} ${r.ruling}: ${r.reason}`),
          builderClaims: claims,
          waitPollTimeoutMs: opts.waitPollTimeoutMs,
          runtimeMode: opts.checkerRuntimeMode,
          onFix: async (fixCtx) => {
            const fixed = await fixRunner({
              runId,
              stage: "review",
              attempt: fixCtx.round,
              repoRoot: replay.state.repoRoot!,
              baseSha: fixCtx.baseSha,
              headSha: fixCtx.headSha,
              branch,
              builderThreadId: replay.state.build?.threadId,
              findings: fixCtx.reviewOutput.findings,
              feedback: `Address review round ${fixCtx.round} findings on ${fixCtx.headSha}.`,
              client,
              lock,
            });
            if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === fixCtx.headSha) {
              return { proofPassed: false, headSha: fixCtx.headSha, failureReason: "Fix did not advance headSha." };
            }
            const recheck = await runVerificationCycle(fixed.headSha, branch, baseBranch, fixed.claims ?? claims);
            if (!recheck.ok) {
              return {
                proofPassed: false,
                headSha: fixed.headSha,
                failureReason: recheck.stoppedState.runStopped?.question ?? "Post-fix verification stopped.",
              };
            }
            const refreshed = replayJournal(runPaths.journalPath).state;
            claims = recheck.claims;
            return {
              proofPassed: true,
              headSha: recheck.headSha,
              proofSummary: refreshed.proofs.at(-1)?.summary,
              sweepGroups: refreshed.sweeps.at(-1)?.groups,
              integrityRulings: refreshed.integrityRuns
                .at(-1)
                ?.rulings.map((r) => `${r.flagId} ${r.ruling}: ${r.reason}`),
              builderClaims: recheck.claims,
            };
          },
        });

        if (reviewResult.status === "stopped") {
          const ownerQ =
            typeof reviewResult.details?.ownerQuestion === "string" && reviewResult.details.ownerQuestion.trim()
              ? reviewResult.details.ownerQuestion.trim()
              : `Review stopped after ${reviewResult.roundsUsed} round(s) (${reviewResult.reason}) with ${reviewResult.openFindings.length} open finding(s) on head ${reviewResult.headSha.slice(0, 12)}. Please review and decide.`;
          return stopRun("review", reviewResult.reason, ownerQ, {
            headSha: reviewResult.headSha,
            roundsUsed: reviewResult.roundsUsed,
            ...(reviewResult.details ? { details: reviewResult.details } : {}),
          });
        }
        if (reviewResult.status !== "approved") {
          throw new Error(`Unexpected review loop status '${reviewResult.status}'.`);
        }
        headSha = reviewResult.headSha;
        append("transition_completed", "review", `${runId}:review:completed`, {
          headSha,
          roundsUsed: reviewResult.roundsUsed,
        });
        await opts.onCheckpoint?.("after_stage:review");
      }

      // === Stage 11: pr ===
      replay = replayJournal(runPaths.journalPath);
      headSha = replay.state.headSha ?? headSha;
      currentStage = "pr";
      let prInfo: PullRequestInfo;
      if (replay.state.completedStages.includes("pr") && replay.state.pr && replay.state.pr.headSha === headSha) {
        prInfo = {
          number: replay.state.pr.number,
          url: replay.state.pr.url,
          state: "OPEN",
          headSha: replay.state.pr.headSha,
        };
      } else {
        prInfo = await runPrStage(headSha, branch, baseBranch);
      }

      // === Stage 12: ci_wait ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("ci_wait")) {
        currentStage = "ci_wait";
        await opts.onCheckpoint?.("before_stage:ci_wait");
        const repo = replay.state.repoSlug!;
        const repoRoot = replay.state.repoRoot!;
        const baseSha = replay.state.baseSha!;
        let ciFixAttempts = replay.state.ciChecks.filter((c) => c.status === "failed").length;

        while (true) {
          const deadline = Date.now() + ciTimeoutMs;
          let finalSnap: Awaited<ReturnType<PrClient["getCheckRuns"]>> | undefined;
          while (true) {
            const snap = await prClient.getCheckRuns({ repo, number: prInfo.number, headSha });
            if (snap.state !== "pending") {
              finalSnap = snap;
              break;
            }
            if (Date.now() >= deadline) {
              const attempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
              append("ci_check_recorded", "ci_wait", `${runId}:ci:${attempt}`, {
                attempt,
                prNumber: prInfo.number,
                headSha,
                status: "timed_out",
                checks: snap.checks,
                failingChecks: snap.failingChecks,
                summary: `CI wait timed out after ${ciTimeoutMs}ms: ${snap.summary}`,
              });
              return stopRun(
                "ci_wait",
                "ci_wait_timeout",
                `CI checks on PR #${prInfo.number} (${prInfo.url}) timed out after ${ciTimeoutMs}ms on head ${headSha.slice(0, 12)}. Leaving PR open for owner inspection.`,
                { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
              );
            }
            if (ciPollIntervalMs > 0) {
              await Bun.sleep(ciPollIntervalMs);
            }
          }

          const attempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
          append("ci_check_recorded", "ci_wait", `${runId}:ci:${attempt}`, {
            attempt,
            prNumber: prInfo.number,
            headSha,
            status: finalSnap.state === "green" ? "green" : "failed",
            checks: finalSnap.checks,
            failingChecks: finalSnap.failingChecks,
            summary: finalSnap.summary,
          });

          if (finalSnap.state === "green") {
            append("transition_completed", "ci_wait", `${runId}:ci_wait:completed`, {
              prNumber: prInfo.number,
              headSha,
              summary: finalSnap.summary,
            });
            await opts.onCheckpoint?.("after_stage:ci_wait");
            break;
          }

          ciFixAttempts += 1;
          if (ciFixAttempts > maxCiFixRounds) {
            return stopRun(
              "ci_wait",
              "ci_fix_limit_reached",
              `CI checks failed on PR #${prInfo.number} (${prInfo.url}) on head ${headSha.slice(0, 12)} after ${maxCiFixRounds} fix round(s): ${finalSnap.failingChecks.join(", ") || finalSnap.summary}. Leaving PR open (not merged).`,
              {
                prNumber: prInfo.number,
                prUrl: prInfo.url,
                headSha,
                failingChecks: finalSnap.failingChecks,
              },
            );
          }

          const { client, preflight } = await ensureMcp("ci_wait");
          const fixed = await fixRunner({
            runId,
            stage: "ci_wait",
            attempt: ciFixAttempts,
            repoRoot,
            baseSha,
            headSha,
            branch,
            builderThreadId: replayJournal(runPaths.journalPath).state.build?.threadId,
            failingChecks: finalSnap.failingChecks,
            feedback: `CI failed on PR #${prInfo.number} (head ${headSha}): ${finalSnap.summary}`,
            client,
            lock: preflight.lock!,
          });
          if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === headSha) {
            throw new Error(`Fix runner for ci_wait must advance headSha from '${headSha}'.`);
          }
          const recheck = await runVerificationCycle(fixed.headSha, branch, baseBranch, fixed.claims ?? claims);
          if (!recheck.ok) {
            return recheck.stoppedState;
          }
          headSha = recheck.headSha;
          claims = recheck.claims;
          prInfo = await runPrStage(headSha, branch, baseBranch);
        }
      }

      // === Stage 13: merge ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("merge")) {
        currentStage = "merge";
        await opts.onCheckpoint?.("before_stage:merge");
        const repo = replay.state.repoSlug!;
        const repoRoot = replay.state.repoRoot!;
        const prRec = replay.state.pr!;
        const currentHeadSha = replay.state.headSha ?? prRec.headSha;

        if (!replay.state.merge) {
          // Idempotent check before calling gate merge: if PR is already MERGED, adopt its merge SHA.
          const livePr = await prClient.getPr({ repo, number: prRec.number });
          if (livePr.state === "MERGED") {
            if (!livePr.mergeCommitSha || !FULL_SHA_RE.test(livePr.mergeCommitSha)) {
              throw new Error(
                `PR #${prRec.number} is already MERGED, but GitHub returned no valid 40-hex mergeCommitSha.`,
              );
            }
            append("merge_recorded", "merge", `${runId}:merge:recorded`, {
              prNumber: prRec.number,
              prUrl: prRec.url,
              headSha: currentHeadSha,
              mergeCommitSha: livePr.mergeCommitSha,
              method: mergeMethod,
              alreadyMerged: true,
            });
          } else {
            append("merge_progress", "merge", `${runId}:merge:dispatch`, {
              phase: "merge_dispatched",
              prNumber: prRec.number,
              headSha: currentHeadSha,
              method: mergeMethod,
            });
            await opts.onCheckpoint?.("after_dispatch:merge");
            const merged = await mergeRunner.mergePr({
              repo,
              prNumber: prRec.number,
              headSha: currentHeadSha,
              method: mergeMethod,
              repoRoot,
            });
            if (!merged.merged || !FULL_SHA_RE.test(merged.mergeCommitSha)) {
              throw new Error(
                `Merge runner failed to produce a valid 40-hex mergeCommitSha for PR #${prRec.number}.`,
              );
            }
            await opts.onCheckpoint?.("after_side_effect:merge");
            append("merge_recorded", "merge", `${runId}:merge:recorded`, {
              prNumber: prRec.number,
              prUrl: prRec.url,
              headSha: currentHeadSha,
              mergeCommitSha: merged.mergeCommitSha,
              method: merged.method,
              alreadyMerged: merged.alreadyMerged,
            });
          }
        }
        append("transition_completed", "merge", `${runId}:merge:completed`, {
          prNumber: prRec.number,
          mergeCommitSha: replayJournal(runPaths.journalPath).state.merge!.mergeCommitSha,
        });
        await opts.onCheckpoint?.("after_stage:merge");
      }

      // === Stage 14: report & finalize ===
      currentStage = "report";
      await opts.onCheckpoint?.("before_finalize");
      emitReportMarker("completed");
      append("transition_completed", "report", `${runId}:report:completed`, { status: "completed" });
      append("run_completed", "report", `${runId}:complete`, {
        completedStages: replayJournal(runPaths.journalPath).state.completedStages,
      });
      return replayJournal(runPaths.journalPath).state;
    } catch (err) {
      if (err instanceof ThreadStalledError) {
        return stopRun(currentStage, err.stopReason, err.question, {
          threadId: err.threadId,
          ...(err.runId ? { threadRunId: err.runId } : {}),
          pendingRequestCount: err.pendingRequestCount,
          ...(err.threadStatus ? { threadStatus: err.threadStatus } : {}),
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      append("transition_failed", currentStage, `${runId}:${currentStage}:failed`, { error: message });
      append("run_failed", currentStage, `${runId}:${currentStage}:failed`, { error: message });
      emitReportMarker("failed");
      throw err;
    }
  } finally {
    if (ownedClient) {
      await ownedClient.close();
    }
    lockHandle.release();
  }
}
