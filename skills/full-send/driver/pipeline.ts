import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentTurnPhase, type AgentTurnProgress, type AgentTurnRef, runAgentTurn } from "./agent_turn.ts";
import { buildBuilderIntegrityRubricSection, buildLockedEntryPointBuilderSection, buildOwnerClarificationsSection, buildTestBudgetBuilderSection } from "./brief.ts";
import { createIsolatedCheckout, reconcileAllPendingCappedCheckers } from "./checker.ts";
import { isRecord, omitUndefined, readInt, readNumber, readString, readStringArray, readTrimmed } from "./codec.ts";
import { DriverConfigError, isRepoLocked, loadDriverConfig } from "./config.ts";
import { type DriverOptions, openMcpClient } from "./driver.ts";
import {
  createRunReporter,
  formatCrashQuestion,
  type RunHeartbeatHandle,
  type RunReportClock,
  type RunReporter,
  startRunHeartbeat,
} from "./run_report.ts";
import { DriverGitHubAppTokenProvider, GitHubAppAuthError, type GitHubAppTokenProvider } from "./github_app.ts";
import type { Grader } from "./grader.ts";
import { GhIssueFiler } from "./issue.ts";
import {
  acquireRunLock, acquireSharedCheckoutBuilderLock, appendJournalEvent, canonicalizePath, effectiveAssignment,
  effectiveLockForState, effectiveThread, isDynamicLock, type JournalEventPayloadMap, type JournalEventType,
  type JournalStage, type LockedKeySpecRecord, nonFinishedSlotsForState, PipelineInvariantError, repairJournalTail,
  replayJournal, type ReplayedRunState, resolveRunPaths, resolveStateDir, type RunLockHandle, type RunStoppedPayload,
  sha256Bytes, slotHistory, type SweepConfigRecord, writeFileAtomic, writeWorkerMeta,
} from "./journal.ts";
import type { BuildCompletedPayload, FixableStage, FixTurnRole, ProofRecordedPayload, SweepRecordedPayload } from "./journal_events.ts";
import { DEFAULT_REVIEWER_MAX_ROUNDS, defaultLockPath, type LockFile, matchesPinnedLockDigest, readLockFileRaw, type RoleLockConfig } from "./lock.ts";
import {
  bindWriteAttempt, executeWithSlotFailover, prepareIsolatedWriteAttempt, promoteWriteAttemptCas,
  reconcilePendingWriteAttempts, removeWorktreeBestEffort, validateAndReassignSlots, verifyWriteAttempt,
} from "./routing.ts";
import { ciMergeStage, reportStage } from "./pipeline_stages/ci_merge.ts";
import { type CorrectionRunner, correctionStage } from "./pipeline_stages/correction.ts";
import {
  certifiedReviewBaseSha, CheckpointCrashError, type DurableFixParams, hasPendingCappedCleanup,
  type PipelineContext, type PipelineStage, ReviewFixVerificationStoppedError,
} from "./pipeline_stages/context.ts";
import { earlyStages } from "./pipeline_stages/early.ts";
import { prStage, reviewStage, runPrStage, runReviewForHead } from "./pipeline_stages/review_pr.ts";
import { runVerificationCycle, verifyStage } from "./pipeline_stages/verify.ts";
import {
  DEFAULT_EMPTY_CHECKS_GRACE_MS, defaultGatePath, fetchOriginBaseBranch, GateMergeRunner, GhPrClient,
  type MergeMethod, MergePrecheckRefusedError, type MergeRunner, type PrClient, resolveEffectiveDiffBase,
} from "./pr.ts";
import { checkTokenExpiry, DEFAULT_TOKEN_WARN_WINDOW_MS, type PreflightResult, runPreflight } from "./preflight.ts";
import { buildRunReportFromState, hashRunReport } from "./report.ts";
import {
  BUILDER_GRADE_RUNNER_SCHEMA, composeBuilderGradeRunner, formatRunnerCommandForKeytool, FULL_SHA_RE,
  encodeRequireRulesArg, normalizeRuleIds, type ReviewerFinding, type RunnerDescriptor,
} from "./schemas.ts";
import type { BuilderReplyProvider, FixContext } from "./stages.ts";
import { errorToStop, evaluateStopResume, StageScopedError, type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";
import {
  launchGuardedThread, type McpClient, type McpToolCaller, type OrchestratorCapabilities,
  type TokenClaims, TokenExpiredError,
} from "./t3.ts";
import { createT3Port } from "./t3_port.ts";

export type PipelineCheckpoint =
  | `before_stage:${JournalStage}`
  | `after_stage:${JournalStage}`
  | "after_intent:intake"
  | "after_intent:issue"
  | "after_intent:preflight"
  | "after_dispatch:issue"
  | "after_created:issue"
  | "after_snapshot:preflight"
  | "after_dispatch:pr"
  | "after_created:pr"
  | "after_dispatch:merge"
  | "after_side_effect:merge"
  | "before_finalize";

export type BuilderRecoveryPhase = AgentTurnPhase;
export type BuilderProgressUpdate = AgentTurnProgress;

export class BuilderInvalidOutputError extends Error {
  readonly stage: JournalStage;
  readonly threadId: string;
  readonly firstThreadId: string;
  readonly lastError: string;
  readonly firstError?: string;
  readonly question: string;

  constructor(params: {
    readonly stage: JournalStage;
    readonly threadId: string;
    readonly firstThreadId: string;
    readonly lastError: string;
    readonly firstError?: string;
    readonly question: string;
  }) {
    super(params.question);
    this.name = "BuilderInvalidOutputError";
    this.stage = params.stage;
    this.threadId = params.threadId;
    this.firstThreadId = params.firstThreadId;
    this.lastError = params.lastError;
    this.firstError = params.firstError;
    this.question = params.question;
  }

  [TO_STOP_OUTCOME](): StopOutcome {
    return {
      stage: this.stage, stopReason: "builder_no_output", question: this.question,
      extra: omitUndefined({ threadId: this.threadId, firstThreadId: this.firstThreadId, lastError: this.lastError, firstError: this.firstError || undefined }),
    };
  }
}

export interface BuildContext {
  readonly runId: string;
  readonly runDir: string;
  readonly journalPath?: string;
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
  readonly existingWorktreePath?: string;
  readonly existingRecoveryPhase?: BuilderRecoveryPhase;
  readonly existingFirstThreadId?: string;
  readonly existingFirstError?: string;
  readonly resumedCycle?: number;
  readonly runtimeMode?: "auto" | "full-access";
  readonly lockedKeySpec?: LockedKeySpecRecord;
  readonly ownerClarifications?: ReadonlyArray<string>;
  readonly waitPollTimeoutMs?: number;
  readonly onThreadStarted?: (info: BuilderProgressUpdate) => void;
}

/** A build runner returns exactly what the build_completed journal entry records. */
export type BuildOutput = BuildCompletedPayload;

export type BuildRunner = (ctx: BuildContext) => Promise<BuildOutput> | BuildOutput;

export interface PipelineFixContext {
  readonly runId: string;
  readonly runDir?: string;
  readonly journalPath?: string;
  readonly stage: FixableStage;
  readonly attempt: number;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly baseBranch?: string;
  readonly headSha: string;
  readonly branch: string;
  readonly projectId?: string;
  readonly capabilities?: OrchestratorCapabilities;
  readonly builderThreadId?: string;
  readonly clientRequestId?: string;
  readonly existingThreadId?: string;
  readonly existingThreadRunId?: string;
  readonly existingWorktreePath?: string;
  readonly existingRecoveryPhase?: BuilderRecoveryPhase;
  readonly existingFirstThreadId?: string;
  readonly existingFirstError?: string;
  readonly resumedCycle?: number;
  readonly runtimeMode?: "auto" | "full-access";
  readonly lockedKeySpec?: LockedKeySpecRecord;
  readonly waitPollTimeoutMs?: number;
  readonly onDispatched?: (info: BuilderProgressUpdate) => void;
  readonly feedback: string;
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly findings?: ReadonlyArray<ReviewerFinding>;
  readonly failingChecks?: ReadonlyArray<string>;
  readonly client: McpToolCaller;
  readonly lock: LockFile;
  /**
   * Set when this fix turn runs on the lock's fix_builder role (review round FIX_BUILDER_FROM_ROUND on):
   * the turn launches in a fresh thread on that model instead of queueing on the builder's thread.
   */
  readonly fixBuilder?: RoleLockConfig;
  /** The run's request, carried into a fresh fix_builder thread, which has no earlier context. */
  readonly requestPath?: string;
  /** Saved owner clarifications from stop resumptions, carried into a fresh fix_builder thread. */
  readonly ownerClarifications?: ReadonlyArray<string>;
}

export interface PipelineFixOutput {
  readonly headSha: string;
  readonly threadId?: string;
  readonly worktreePath?: string;
  readonly claims?: ReadonlyArray<string>;
  readonly gradeRunner?: RunnerDescriptor;
  readonly summary?: string;
}

export type PipelineFixRunner = (ctx: PipelineFixContext) => Promise<PipelineFixOutput> | PipelineFixOutput;

export interface ProofContext {
  readonly runId: string;
  readonly runDir?: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly attempt: number;
  readonly commands: ReadonlyArray<string>;
}

export type ProofOutput = Omit<ProofRecordedPayload, "attempt" | "headSha"> & { readonly needsConfig?: boolean };

export type ProofRunner = (ctx: ProofContext) => Promise<ProofOutput> | ProofOutput;

export interface SweepContext {
  readonly runId: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly baseBranch?: string;
  readonly sweepConfig?: SweepConfigRecord;
  readonly gatePath?: string;
  readonly env?: Record<string, string | undefined>;
  readonly attempt: number;
}

export type SweepOutput = Omit<SweepRecordedPayload, "attempt" | "headSha"> & { readonly needsAdapter?: boolean };

export type SweepRunner = (ctx: SweepContext) => Promise<SweepOutput> | SweepOutput;

export interface IntegrityScanFlag {
  readonly id: string;
  readonly summary: string;
  readonly file?: string;
  readonly line?: number;
  readonly reasons?: ReadonlyArray<string>;
  readonly removed?: ReadonlyArray<string>;
  readonly added?: ReadonlyArray<string>;
  readonly removedTotal?: number;
  readonly addedTotal?: number;
  readonly contentHash?: string;
  readonly cacheable?: boolean;
}

export function formatIntegrityScanFlagForBrief(flag: IntegrityScanFlag): string {
  const location =
    flag.file && flag.line !== undefined
      ? `${flag.file}:${flag.line}`
      : flag.file || "";
  const reasonsText =
    flag.reasons && flag.reasons.length > 0 ? flag.reasons.join("; ") : undefined;
  const header = location
    ? `- [${flag.id}] ${location}${reasonsText ? `  [${reasonsText}]` : flag.summary ? `  [${flag.summary}]` : ""}`
    : `- [${flag.id}] ${flag.summary}`;
  const lines = [header];
  if (flag.removed && flag.removed.length > 0) {
    for (const line of flag.removed) {
      lines.push(`  - ${line}`);
    }
  }
  if (flag.added && flag.added.length > 0) {
    for (const line of flag.added) {
      lines.push(`  + ${line}`);
    }
  }
  const addedRest = (flag.addedTotal ?? flag.added?.length ?? 0) - (flag.added?.length ?? 0);
  if (addedRest > 0) {
    lines.push(`  (new file: ${addedRest} other added line(s) not shown)`);
  }
  const removedRest = (flag.removedTotal ?? flag.removed?.length ?? 0) - (flag.removed?.length ?? 0);
  if (removedRest > 0) {
    lines.push(`  (deleted file: ${removedRest} more line(s); read it at the base)`);
  }
  return lines.join("\n");
}


function readGitRawDiffEntries(
  checkoutDir: string,
  baseSha: string,
  headSha: string,
): Map<string, string> {
  const out = new Map<string, string>();
  const proc = Bun.spawnSync(
    ["git", "diff", "--raw", "--no-renames", "-z", baseSha, headSha],
    { cwd: checkoutDir, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) return out;
  const parts = proc.stdout.toString("utf8").split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] ?? "";
    const path = parts[i + 1] ?? "";
    if (meta.startsWith(":") && path.length > 0) {
      out.set(path, meta);
    }
  }
  return out;
}

export function computeIntegrityFlagContentHash(baseSha: string, flag: IntegrityScanFlag): string {
  const existing = readTrimmed(flag.contentHash);
  if (existing) return existing;
  return sha256Bytes(
    Buffer.from(
      JSON.stringify({
        baseSha,
        id: flag.id,
        summary: flag.summary,
        ...(flag.file !== undefined ? { file: flag.file } : {}),
        ...(flag.line !== undefined ? { line: flag.line } : {}),
        ...(flag.reasons !== undefined ? { reasons: flag.reasons } : {}),
        ...(flag.removed !== undefined ? { removed: flag.removed } : {}),
        ...(flag.added !== undefined ? { added: flag.added } : {}),
        ...(flag.addedTotal !== undefined ? { addedTotal: flag.addedTotal } : {}),
        ...(flag.removedTotal !== undefined ? { removedTotal: flag.removedTotal } : {}),
      }),
      "utf8",
    ),
  );
}


export interface IntegrityScanContext {
  readonly runId: string;
  readonly runDir: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly attempt: number;
}

export interface IntegrityScanResult {
  readonly flags: ReadonlyArray<IntegrityScanFlag>;
}

export type IntegrityScanner = (ctx: IntegrityScanContext) => Promise<IntegrityScanResult> | IntegrityScanResult;

export interface GateRecordContext {
  readonly runId: string;
  readonly repoRoot: string;
  readonly repoSlug: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly prNumber?: number;
  readonly requestPath?: string;
  readonly sharedFiles?: ReadonlyArray<string>;
  /** The run's folder; the gate reads the review loop's hard cap and progress from its journal. */
  readonly runDir?: string;
  readonly lock: LockFile;
  readonly state: ReplayedRunState;
}

export interface GateRecorder {
  recordAll(ctx: GateRecordContext): Promise<ReadonlyArray<string>> | ReadonlyArray<string>;
  recordAllAsync?(ctx: GateRecordContext): Promise<ReadonlyArray<string>>;
}

export type PushBranchRunner = (ctx: {
  readonly repoRoot: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly headSha: string;
}) => Promise<void> | void;

export interface ResumeInput {
  readonly answer?: string;
  readonly extraRounds?: number;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly sweepConfig?: SweepConfigRecord;
}

export interface PipelineOptions extends DriverOptions {
  readonly baseBranch?: string;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly resumeInput?: ResumeInput;
  readonly buildRunner?: BuildRunner;
  readonly fixRunner?: PipelineFixRunner;
  readonly proofRunner?: ProofRunner;
  readonly grader?: Grader;
  readonly sweepRunner?: SweepRunner;
  readonly integrityScanner?: IntegrityScanner;
  readonly gateRecorder?: GateRecorder;
  readonly requestBuilderReply?: BuilderReplyProvider;
  readonly prClient?: PrClient;
  readonly mergeRunner?: MergeRunner;
  readonly correctionRunner?: CorrectionRunner;
  readonly correctionCategoryThreshold?: number;
  readonly maxCorrectionCandidates?: number;
  readonly pushBranch?: PushBranchRunner;
  readonly fetchBase?: (
    repoRoot: string,
    baseBranch: string,
    env?: Record<string, string | undefined>,
    opts?: { readonly force?: boolean },
  ) => { readonly attempted: boolean; readonly ok: boolean; readonly detail: string };
  readonly mergeMethod?: MergeMethod;
  readonly gatePath?: string;
  readonly scanPath?: string;
  readonly maxProofFixRounds?: number;
  readonly maxGradeFixRounds?: number;
  readonly maxSweepFixRounds?: number;
  readonly maxIntegrityFixRounds?: number;
  readonly maxCiFixRounds?: number;
  readonly ciPollIntervalMs?: number;
  readonly ciTimeoutMs?: number;
  readonly emptyChecksGraceMs?: number;
  readonly nowMsFn?: () => number;
  readonly sleepMsFn?: (ms: number) => Promise<void>;
  readonly checkerRuntimeMode?: "approval-required" | "auto" | "full-access";
  readonly waitPollTimeoutMs?: number;
  readonly checkerNoProgressTimeoutMs?: number;
  readonly checkerWallTimeoutMs?: number;
  readonly onCheckpoint?: (point: PipelineCheckpoint) => Promise<void> | void;
  readonly oracleCrossCheckSeeds?: number;
  /** Blind differential harness against base (harness.ts); unset reads FULLSEND_DIFFERENTIAL_HARNESS=1. */
  readonly differentialHarness?: boolean;
  readonly reportClock?: RunReportClock;
  readonly reportTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly reportOpenClient?: () => Promise<{ readonly client: McpToolCaller; readonly owned?: McpClient }>;
  readonly reportSeenReasons?: Set<string>;
  readonly sendStartedOnProceed?: boolean;
  /** Enable dynamic model routing (Lock v2 via `t3_resolve_models`); unset reads FULLSEND_DYNAMIC_ROUTING=1. */
  readonly dynamicRouting?: boolean;
}

export const BUILD_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["claims", "grade_runner"],
  properties: {
    claims: { type: "array", items: { type: "string" } },
    grade_runner: { anyOf: [BUILDER_GRADE_RUNNER_SCHEMA, { type: "null" }] },
  },
};

/** A fix turn submits the same fields as the build turn. */
export const FIX_OUTPUT_SCHEMA: Record<string, unknown> = BUILD_OUTPUT_SCHEMA;

const RESERVED_BRANCHES = new Set(["main", "master", "HEAD"]);

export function runGitSync(args: ReadonlyArray<string>, cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8").trim(),
    stderr: proc.stderr.toString("utf8").trim(),
  };
}

export function detectRemoteDefaultBranch(repoRoot: string): string | undefined {
  const localOriginHead = runGitSync(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repoRoot);
  if (localOriginHead.exitCode === 0 && localOriginHead.stdout.startsWith("origin/")) {
    return localOriginHead.stdout.slice("origin/".length).trim() || undefined;
  }
  const remoteSymref = runGitSync(["ls-remote", "--symref", "origin", "HEAD"], repoRoot);
  if (remoteSymref.exitCode === 0 && remoteSymref.stdout) {
    const match = remoteSymref.stdout.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/mu);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

export function assertValidFeatureBranch(
  branch: string,
  baseBranch: string,
  remoteDefaultBranch?: string,
): string {
  const trimmed = branch.trim();
  if (!trimmed) {
    throw new Error("Builder must report a non-empty feature branch name.");
  }
  if (
    trimmed === baseBranch.trim() ||
    (remoteDefaultBranch && trimmed === remoteDefaultBranch.trim()) ||
    RESERVED_BRANCHES.has(trimmed)
  ) {
    throw new Error(
      `Refusing to use protected/base/default branch '${trimmed}' (baseBranch='${baseBranch}'${remoteDefaultBranch ? `, remoteDefault='${remoteDefaultBranch}'` : ""}); use a dedicated feature branch.`,
    );
  }
  if (/[\s~^:?*[\]\\]/u.test(trimmed) || trimmed.startsWith("-") || trimmed.includes("..")) {
    throw new Error(`Invalid feature branch name '${trimmed}'.`);
  }
  return trimmed;
}

function assertCleanCheckoutAtSha(repoRoot: string, expectedSha: string, contextLabel: string): void {
  const head = runGitSync(["rev-parse", "HEAD"], repoRoot);
  if (head.exitCode !== 0 || head.stdout !== expectedSha) {
    throw new Error(
      `${contextLabel} refused: checkout HEAD (${head.stdout || "unknown"}) does not match expected commit '${expectedSha}'.`,
    );
  }
  const status = runGitSync(["status", "--porcelain"], repoRoot);
  if (status.exitCode !== 0 || status.stdout !== "") {
    throw new Error(
      `${contextLabel} refused: working tree in '${repoRoot}' is dirty (commit or clean before verification).`,
    );
  }
}

function runGitZ(args: ReadonlyArray<string>, cwd: string): ReadonlyArray<string> {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0 || proc.stdout.length === 0) return [];
  return proc.stdout
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
}

/**
 * Matches `skills/full-send/scripts/gate` (`git diff --name-only -z --no-renames --no-relative`):
 * preserves leading/trailing whitespace and lists both sides of a rename so moving a file out
 * of a `sweep_paths` directory still triggers the required sweep.
 */
function listChangedFiles(repoRoot: string, baseSha: string, headSha: string): ReadonlyArray<string> {
  return runGitZ(["diff", "--name-only", "-z", "--no-renames", "--no-relative", baseSha, headSha], repoRoot);
}

/**
 * Changed files that still exist at `headSha` (excludes deleted files `D` so `keytool.py --files`
 * never aborts on a path deleted by the candidate commit).
 */
export function listExistingChangedFiles(repoRoot: string, baseSha: string, headSha: string): ReadonlyArray<string> {
  return runGitZ(
    ["diff", "--name-only", "-z", "--no-renames", "--no-relative", "--diff-filter=ACMR", baseSha, headSha],
    repoRoot,
  );
}

/**
 * Changed files that still exist at `headSha` (excludes deleted files `D` so `keytool.py --files`
 * never aborts on a path deleted by the candidate commit).
 */

export function defaultPushBranch(ctx: {
  readonly repoRoot: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly headSha: string;
}): void {
  const remoteDefault = detectRemoteDefaultBranch(ctx.repoRoot);
  const branch = assertValidFeatureBranch(ctx.branch, ctx.baseBranch, remoteDefault);
  if (!FULL_SHA_RE.test(ctx.headSha)) {
    throw new Error(`Refusing to push invalid headSha '${ctx.headSha}'.`);
  }
  const tip = runGitSync(["rev-parse", "--verify", `refs/heads/${branch}`], ctx.repoRoot);
  if (tip.exitCode !== 0 || tip.stdout !== ctx.headSha) {
    throw new Error(
      `Refusing to push branch '${branch}': local ref tip (${tip.stdout || "missing"}) does not match journaled headSha '${ctx.headSha}'.`,
    );
  }
  // Fork hygiene: push the exact journaled SHA to origin's explicit feature branch ref (NEVER upstream or base/default branch).
  const res = runGitSync(["push", "-u", "origin", `${ctx.headSha}:refs/heads/${branch}`], ctx.repoRoot);
  if (res.exitCode !== 0) {
    throw new Error(
      `git push -u origin ${ctx.headSha}:refs/heads/${branch} failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`,
    );
  }
}

export function isTypeScriptStarterRepo(repoRoot: string, baseSha: string): boolean {
  const hasTsConfig = runGitSync(["cat-file", "-e", `${baseSha}:tsconfig.base.json`], repoRoot).exitCode === 0;
  const hasArchScript = runGitSync(["cat-file", "-e", `${baseSha}:scripts/arch.py`], repoRoot).exitCode === 0;
  return hasTsConfig && hasArchScript;
}

function deriveBuilderGitFacts(params: {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly baseBranch: string;
  readonly priorHeadSha?: string;
  readonly expectedBranch?: string;
  readonly detachedFallbackBranch?: string;
}): { readonly ok: true; readonly headSha: string; readonly branch: string } | { readonly ok: false; readonly errors: string[] } {
  const errors: string[] = [];
  const headRes = runGitSync(["rev-parse", "--verify", "HEAD^{commit}"], params.repoRoot);
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
  if (!FULL_SHA_RE.test(headSha)) {
    errors.push(
      `Could not read valid commit SHA from git HEAD in '${params.repoRoot}'${headRes.stderr ? `: ${headRes.stderr}` : ""}.`,
    );
  }
  const branchRes = runGitSync(["rev-parse", "--abbrev-ref", "HEAD"], params.repoRoot);
  const rawBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
  let branch = "";
  if (!rawBranch || rawBranch === "HEAD") {
    if (params.detachedFallbackBranch) {
      try {
        const remoteDefault = detectRemoteDefaultBranch(params.repoRoot);
        branch = assertValidFeatureBranch(params.detachedFallbackBranch, params.baseBranch, remoteDefault);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    } else {
      errors.push(
        `Working tree '${params.repoRoot}' is on a detached HEAD; checkout a dedicated feature branch before submitting.`,
      );
    }
  } else {
    try {
      const remoteDefault = detectRemoteDefaultBranch(params.repoRoot);
      branch = assertValidFeatureBranch(rawBranch, params.baseBranch, remoteDefault);
      if (params.expectedBranch && branch !== params.expectedBranch) {
        errors.push(
          `Expected fix commits on branch '${params.expectedBranch}', but git HEAD is checked out on '${branch}'.`,
        );
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  const statusRes = runGitSync(["status", "--porcelain"], params.repoRoot);
  if (statusRes.exitCode !== 0) {
    errors.push(`git status --porcelain failed in '${params.repoRoot}': ${statusRes.stderr || "unknown error"}.`);
  } else if (statusRes.stdout !== "") {
    errors.push(
      `Working tree in '${params.repoRoot}' has uncommitted or untracked changes; commit or clean all files before submitting.`,
    );
  }
  if (FULL_SHA_RE.test(headSha)) {
    const ancestorRes = runGitSync(["merge-base", "--is-ancestor", params.baseSha, headSha], params.repoRoot);
    if (ancestorRes.exitCode !== 0) {
      errors.push(`Current git HEAD '${headSha}' does not descend from base commit '${params.baseSha}'.`);
    }
    if (headSha === params.baseSha) {
      errors.push(
        `No new commit was created beyond base commit '${params.baseSha}'; commit your changes on your feature branch before submitting.`,
      );
    }
    if (params.priorHeadSha) {
      if (headSha === params.priorHeadSha) {
        errors.push(
          `Fix turn did not advance git HEAD past '${params.priorHeadSha}'; commit your fix on branch '${params.expectedBranch ?? branch}' before submitting.`,
        );
      } else {
        const rewindRes = runGitSync(["merge-base", "--is-ancestor", headSha, params.priorHeadSha], params.repoRoot);
        if (rewindRes.exitCode === 0) {
          errors.push(
            `Fix turn rewound git HEAD to ancestor '${headSha}' of previous head '${params.priorHeadSha}'; commit a new fix instead of resetting to an earlier commit.`,
          );
        }
      }
    }
  }
  if (errors.length > 0 || !branch || !FULL_SHA_RE.test(headSha)) {
    return { ok: false, errors };
  }
  return { ok: true, headSha, branch };
}

export function validateBuilderTurnSubmission(params: {
  readonly waited: { readonly status?: unknown; readonly output?: unknown };
  readonly label: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly baseBranch: string;
  readonly priorHeadSha?: string;
  readonly expectedBranch?: string;
  readonly detachedFallbackBranch?: string;
}):
  | {
      readonly ok: true;
      readonly headSha: string;
      readonly branch: string;
      readonly claims: string[];
      readonly gradeRunner?: RunnerDescriptor;
    }
  | { readonly ok: false; readonly error: string } {
  const errors: string[] = [];
  if (params.waited.status && params.waited.status !== "completed") {
    errors.push(`Builder turn ended with non-completed status '${params.waited.status}'.`);
  }
  const rawOut = params.waited.output;
  let claims: string[] = [];
  let gradeRunner: RunnerDescriptor | undefined;
  if (!isRecord(rawOut)) {
    errors.push("Builder did not submit a structured JSON object via t3_submit_output.");
  } else {
    const rawClaims = readStringArray(rawOut.claims);
    if (!rawClaims) {
      errors.push(`${params.label}.claims must be an array of strings.`);
    } else {
      claims = rawClaims.map((c) => c.trim()).filter(Boolean);
    }
    if (rawOut.grade_runner !== undefined && rawOut.grade_runner !== null) {
      const runnerErrors: string[] = [];
      const composed = composeBuilderGradeRunner(rawOut.grade_runner, `${params.label}.grade_runner`, runnerErrors);
      if (runnerErrors.length > 0 || !composed) {
        errors.push(`Invalid ${params.label}.grade_runner: ${runnerErrors.join("; ")}`);
      } else {
        gradeRunner = composed;
      }
    }
  }
  const gitFacts = deriveBuilderGitFacts({
    repoRoot: params.repoRoot,
    baseSha: params.baseSha,
    baseBranch: params.baseBranch,
    priorHeadSha: params.priorHeadSha,
    expectedBranch: params.expectedBranch,
    ...(params.detachedFallbackBranch ? { detachedFallbackBranch: params.detachedFallbackBranch } : {}),
  });
  if (!gitFacts.ok) {
    errors.push(...gitFacts.errors);
  }
  if (errors.length > 0 || !gitFacts.ok) {
    return { ok: false, error: errors.join("; ") };
  }
  return {
    ok: true,
    headSha: gitFacts.headSha,
    branch: gitFacts.branch,
    claims,
    ...(gradeRunner ? { gradeRunner } : {}),
  };
}

function buildBuilderRepairPrompt(params: {
  readonly stageLabel: string;
  readonly defect: string;
}): string {
  return [
    `### Invalid Output / Working Tree Defect (${params.stageLabel} — Same-Thread Repair Turn)`,
    "",
    "Your previous submission was rejected with the following defect(s):",
    `- ${params.defect}`,
    "",
    "Fix every defect above now:",
    "- Ensure your changes are committed cleanly on your feature branch (never on the base branch, no uncommitted/untracked files). The driver derives `head_sha` and `branch` directly from `git rev-parse`; do NOT include `head_sha` or `branch` in your JSON.",
    "- If submitting `grade_runner`, supply ONLY `{ \"runtime\", \"entry\", \"args\" }` where `args` contains only extra arguments (use `[]` when none are needed; do NOT repeat `runtime`, `\"run\"`, or `entry`, and do NOT use `argv`). Pass `null` if no contract entry point applies or if unchanged.",
    "- Submit your corrected `{ \"claims\": [...], \"grade_runner\": ... }` via `t3_submit_output`.",
  ].join("\n");
}

// A builder turn starts as a queued turn on an existing thread or as a freshly launched thread.
type BuilderTurnTarget =
  | { readonly threadId: string }
  | {
      readonly launchTitle: string;
      readonly projectId: string;
      readonly capabilities: OrchestratorCapabilities;
      readonly noThreadError: string;
    };

async function executeBuilderTurnWithRecovery(ctx: BuildContext | PipelineFixContext, params: {
  readonly stage: JournalStage;
  readonly waitStage: string;
  readonly label: string;
  readonly baseBranch: string;
  readonly priorHeadSha?: string;
  readonly expectedBranch?: string;
  readonly baseClientRequestId: string;
  readonly outputSchema: Record<string, unknown>;
  readonly initial: BuilderTurnTarget;
  readonly buildMessage: (retryDefect?: string, opts?: { readonly rehydrated?: boolean; readonly worktreePath?: string }) => string;
  readonly retryTitle: string;
  readonly resume: Partial<BuilderProgressUpdate>;
  readonly onProgress?: (update: BuilderProgressUpdate) => void;
  /** The role that launches fresh threads and bounds the wait; the builder unless a fix runs on fix_builder. */
  readonly role?: RoleLockConfig;
  readonly slot?: "builder" | "fix_builder";
  readonly existingWorktreePath?: string;
}): Promise<{
  readonly headSha: string;
  readonly branch: string;
  readonly claims: string[];
  readonly gradeRunner?: RunnerDescriptor;
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly worktreePath?: string;
}> {
  const slot: "builder" | "fix_builder" = params.slot ?? "builder";
  const journalPath = ctx.journalPath ?? (ctx.runDir ? join(ctx.runDir, "journal.jsonl") : undefined);

  // Dynamic Lock v2 isolated write attempt protocol with validated dispatch, failover,
  // fresh-thread rehydration on reassignment, Turn Verification Gate, and atomic CAS promotion.
  if (isDynamicLock(ctx.lock) && ctx.runDir && journalPath) {
    const runDir = ctx.runDir;
    let currentAttemptId: string | undefined;
    const baseHeadSha = params.priorHeadSha ?? ctx.baseSha;
    const fallbackBranch = params.expectedBranch ?? `feat/${ctx.runId}`;

    return executeWithSlotFailover({
      runId: ctx.runId,
      stage: params.stage,
      journalPath,
      client: ctx.client,
      baseLock: ctx.lock,
      slot,
      clientRequestId: params.baseClientRequestId,
      attemptIdForQuarantine: () => currentAttemptId,
      run: async ({ role, epoch, reassigned }) => {
        const attemptId = `${params.baseClientRequestId}:e${epoch}`;
        currentAttemptId = attemptId;
        const attemptCid = epoch > 0 ? `${params.baseClientRequestId}:e${epoch}` : params.baseClientRequestId;
        const resolvedRoute = "resolvedRoute" in role ? role.resolvedRoute : undefined;

        const existingState = replayJournal(journalPath).state;
        const existingAttempt = existingState.routing?.attempts[attemptId];
        if (existingAttempt?.status === "accepted" && existingAttempt.candidateHeadSha && existingAttempt.branch) {
          return {
            headSha: existingAttempt.candidateHeadSha,
            branch: existingAttempt.branch,
            claims: [],
            threadId: existingAttempt.threadId ?? "",
            threadRunId: existingAttempt.threadRunId,
          };
        }
        if (existingAttempt?.status === "verified" && existingAttempt.candidateHeadSha && existingAttempt.branch) {
          promoteWriteAttemptCas({
            runId: ctx.runId,
            stage: params.stage,
            journalPath,
            repoRoot: ctx.repoRoot,
            attemptId,
            slot,
            epoch,
            clientRequestId: attemptCid,
            threadId: existingAttempt.threadId,
            baseHeadSha: existingAttempt.baseHeadSha,
            candidateHeadSha: existingAttempt.candidateHeadSha,
            acceptedRef: existingAttempt.acceptedRef,
            branch: existingAttempt.branch,
            worktreePath: existingAttempt.worktreePath,
            provider: existingAttempt.provider,
            model: existingAttempt.model,
            family: existingAttempt.family,
            canonicalModel: existingAttempt.canonicalModel,
            resolvedRoute: existingAttempt.resolvedRoute,
            allowCreateRef: !params.expectedBranch,
          });
          return {
            headSha: existingAttempt.candidateHeadSha,
            branch: existingAttempt.branch,
            claims: [],
            threadId: existingAttempt.threadId ?? "",
            threadRunId: existingAttempt.threadRunId,
          };
        }

        const activeSlotThread = effectiveThread(existingState, slot, ctx.lock);
        const needsRehydration = reassigned || (!activeSlotThread && "threadId" in params.initial);
        const prepared =
          existingAttempt && existingAttempt.worktreePath && existsSync(existingAttempt.worktreePath)
            ? {
                attemptId,
                worktreePath: existingAttempt.worktreePath,
                acceptedRef: existingAttempt.acceptedRef,
              }
            : prepareIsolatedWriteAttempt({
                runId: ctx.runId,
                runDir,
                stage: params.stage,
                journalPath,
                repoRoot: ctx.repoRoot,
                attemptId,
                slot,
                epoch,
                clientRequestId: attemptCid,
                baseHeadSha,
                branch: fallbackBranch,
                role,
                rehydrated: needsRehydration,
              });

        const worktreePath = prepared.worktreePath;
        const effectiveInitialTarget: BuilderTurnTarget = (() => {
          if (!needsRehydration && "threadId" in params.initial && activeSlotThread?.threadId === params.initial.threadId) {
            return params.initial;
          }
          if (ctx.projectId && ctx.capabilities) {
            return {
              launchTitle: `${params.retryTitle.replace(/-retry$/u, "")}-e${epoch}`,
              projectId: ctx.projectId,
              capabilities: ctx.capabilities,
              noThreadError: `t3_thread_launch for ${slot} (${params.waitStage}) returned no threadId.`,
            };
          }
          return params.initial;
        })();

        const startTurn = async (target: BuilderTurnTarget, clientRequestId: string, message: string): Promise<AgentTurnRef> => {
          if ("threadId" in target) {
            const sent = await createT3Port(ctx.client).sendThread({
              threadId: target.threadId,
              mode: "queue",
              clientRequestId,
              outputSchema: params.outputSchema,
              message,
              ...(resolvedRoute !== undefined ? { resolvedRoute } : {}),
            });
            bindWriteAttempt({
              runId: ctx.runId,
              stage: params.stage,
              journalPath,
              attemptId,
              slot,
              epoch,
              clientRequestId,
              threadId: target.threadId,
              threadRunId: sent.runId,
              worktreePath,
            });
            return { threadId: target.threadId, threadRunId: sent.runId };
          }
          const launched = await launchGuardedThread(ctx.client, target.capabilities, {
            title: target.launchTitle,
            projectId: target.projectId,
            modelSelection: role,
            ...(resolvedRoute !== undefined ? { resolvedRoute } : {}),
            clientRequestId,
            runtimeMode: ctx.runtimeMode ?? "full-access",
            workspaceStrategy: { type: "existing_worktree", worktreePath },
            outputSchema: params.outputSchema,
            message,
          });
          if (!launched.threadId) throw new Error(target.noThreadError);
          bindWriteAttempt({
            runId: ctx.runId,
            stage: params.stage,
            journalPath,
            attemptId,
            slot,
            epoch,
            clientRequestId,
            threadId: launched.threadId,
            threadRunId: launched.runId,
            worktreePath,
          });
          return { threadId: launched.threadId, threadRunId: launched.runId };
        };

        try {
          const resumeForEpoch =
            reassigned || (existingAttempt?.epoch !== undefined && existingAttempt.epoch !== epoch)
              ? {}
              : {
                  ...params.resume,
                  ...(existingAttempt?.threadId && !params.resume.threadId
                    ? { threadId: existingAttempt.threadId, threadRunId: existingAttempt.threadRunId }
                    : {}),
                };
          const result = await runAgentTurn({
            client: ctx.client,
            stage: params.waitStage,
            wait: () => ({
              failFastOnIdleMissingOutput: true,
              timeoutMs: role.timeoutMs,
              ...(ctx.waitPollTimeoutMs !== undefined ? { pollCapMs: ctx.waitPollTimeoutMs } : {}),
              stage: params.waitStage,
            }),
            idleNoOutputDefect: "Builder turn completed without submitting required structured output via t3_submit_output.",
            dispatch: () =>
              startTurn(
                effectiveInitialTarget,
                attemptCid,
                params.buildMessage(undefined, { rehydrated: needsRehydration, worktreePath }),
              ),
            validate: (waited) => {
              const checked = validateBuilderTurnSubmission({
                waited,
                label: params.label,
                repoRoot: worktreePath,
                baseSha: ctx.baseSha,
                baseBranch: params.baseBranch,
                priorHeadSha: params.priorHeadSha,
                expectedBranch: params.expectedBranch,
                detachedFallbackBranch: fallbackBranch,
              });
              return checked.ok ? { ok: true, value: checked } : checked;
            },
            recovery: {
              repair: ({ threadId }, defect) =>
                startTurn(
                  { threadId },
                  `${attemptCid}:repair`,
                  buildBuilderRepairPrompt({ stageLabel: params.waitStage, defect }),
                ),
              retry: ({ threadId }, defect) =>
                startTurn(
                  ctx.projectId && ctx.capabilities
                    ? {
                        launchTitle: `${params.retryTitle}-e${epoch}`,
                        projectId: ctx.projectId,
                        capabilities: ctx.capabilities,
                        noThreadError: `t3_thread_launch for builder retry (${params.waitStage}) returned no threadId.`,
                      }
                    : { threadId },
                  `${attemptCid}:retry`,
                  params.buildMessage(defect, { rehydrated: true, worktreePath }),
                ),
              exhausted: ({ threadId, firstThreadId, lastError, firstError }) =>
                new BuilderInvalidOutputError({
                  stage: params.stage,
                  threadId,
                  firstThreadId,
                  lastError,
                  ...(firstError ? { firstError } : {}),
                  question: `Builder failed to produce valid committed output in stage '${params.waitStage}' after a same-thread repair turn and one fresh retry (${lastError}). Inspect thread ${threadId} (initial thread ${firstThreadId}) and resume with \`fullsend resume ${ctx.runId}\`.`,
                }),
            },
            resume: resumeForEpoch,
            onProgress: params.onProgress,
          });

          const finalBranch = result.value.branch;
          const finalAcceptedRef = finalBranch.startsWith("refs/") ? finalBranch : `refs/heads/${finalBranch}`;
          await verifyWriteAttempt({
            runId: ctx.runId,
            stage: params.stage,
            journalPath,
            repoRoot: ctx.repoRoot,
            worktreePath,
            attemptId,
            slot,
            epoch,
            clientRequestId: attemptCid,
            threadId: result.threadId,
            threadRunId: result.threadRunId,
            baseHeadSha,
            candidateHeadSha: result.value.headSha,
            acceptedRef: finalAcceptedRef,
            branch: finalBranch,
            role,
            client: ctx.client,
            capabilities: ctx.capabilities,
          });

          const v2Role = "canonicalModel" in role ? role : undefined;
          promoteWriteAttemptCas({
            runId: ctx.runId,
            stage: params.stage,
            journalPath,
            repoRoot: ctx.repoRoot,
            attemptId,
            slot,
            epoch,
            clientRequestId: attemptCid,
            threadId: result.threadId,
            baseHeadSha,
            candidateHeadSha: result.value.headSha,
            acceptedRef: finalAcceptedRef,
            branch: finalBranch,
            worktreePath,
            provider: role.provider,
            model: role.model,
            family: role.family,
            canonicalModel: v2Role?.canonicalModel,
            resolvedRoute,
            allowCreateRef: !params.expectedBranch,
          });

          return { ...result.value, threadId: result.threadId, threadRunId: result.threadRunId };
        } catch (err) {
          removeWorktreeBestEffort(ctx.repoRoot, worktreePath);
          throw err;
        }
      },
    });
  }

  const role = params.role ?? ctx.lock.roles.builder;
  const canonicalRepoRoot = canonicalizePath(ctx.repoRoot);
  const stateDirForLock = ctx.runDir ? dirname(dirname(ctx.runDir)) : resolveStateDir();
  let activeWorktreePath: string | undefined = params.resume.worktreePath ?? params.existingWorktreePath;
  let sharedCheckoutLock: RunLockHandle | undefined;

  const isIsolatedWorktree = (candidate: string | undefined): candidate is string =>
    Boolean(candidate && candidate.trim().length > 0 && canonicalizePath(candidate) !== canonicalRepoRoot);

  const ensureSharedCheckoutLock = (): void => {
    if (sharedCheckoutLock) return;
    sharedCheckoutLock = acquireSharedCheckoutBuilderLock(stateDirForLock, ctx.repoRoot, ctx.runId);
  };

  const resolveThreadWorktreePath = async (
    threadId: string,
    launchWorktreePath?: string,
  ): Promise<string | undefined> => {
    if (launchWorktreePath && launchWorktreePath.trim().length > 0) {
      return launchWorktreePath.trim();
    }
    try {
      const read = await createT3Port(ctx.client).readThread({ threadId, limit: 1 });
      return read.thread?.worktreePath;
    } catch {
      return undefined;
    }
  };

  const workspaceStrategyForFreshLaunch = (): Record<string, unknown> => {
    if (isIsolatedWorktree(activeWorktreePath) && existsSync(activeWorktreePath)) {
      return { type: "existing_worktree", worktreePath: activeWorktreePath };
    }
    return {
      type: "worktree",
      baseRef: params.priorHeadSha ?? ctx.baseSha,
      startFromOrigin: false,
    };
  };

  const startTurn = async (target: BuilderTurnTarget, clientRequestId: string, message: string): Promise<AgentTurnRef> => {
    if ("threadId" in target) {
      if (!isIsolatedWorktree(activeWorktreePath)) {
        const discovered = await resolveThreadWorktreePath(target.threadId);
        if (isIsolatedWorktree(discovered)) {
          activeWorktreePath = discovered;
        } else {
          ensureSharedCheckoutLock();
        }
      }
      const sent = await createT3Port(ctx.client).sendThread({
        threadId: target.threadId,
        mode: "queue",
        clientRequestId,
        outputSchema: params.outputSchema,
        message,
      });
      return {
        threadId: target.threadId,
        threadRunId: sent.runId,
        ...(isIsolatedWorktree(activeWorktreePath) ? { worktreePath: activeWorktreePath } : {}),
      };
    }
    const workspaceStrategy = workspaceStrategyForFreshLaunch();
    const launched = await launchGuardedThread(ctx.client, target.capabilities, {
      title: target.launchTitle,
      projectId: target.projectId,
      modelSelection: role,
      clientRequestId,
      runtimeMode: ctx.runtimeMode ?? "full-access",
      workspaceStrategy,
      outputSchema: params.outputSchema,
      message,
    });
    if (!launched.threadId) throw new Error(target.noThreadError);
    const discovered = await resolveThreadWorktreePath(launched.threadId, launched.worktreePath);
    if (isIsolatedWorktree(discovered)) {
      activeWorktreePath = discovered;
    } else if (!isIsolatedWorktree(activeWorktreePath)) {
      try {
        ensureSharedCheckoutLock();
      } catch (lockErr) {
        try {
          await createT3Port(ctx.client).interruptThread({
            threadId: launched.threadId,
            stop: true,
            reason: "Shared checkout builder lock is held by another active run.",
          });
        } catch {
          // Best-effort interrupt before failing fast on shared-checkout lock contention.
        }
        throw lockErr;
      }
    }
    return {
      threadId: launched.threadId,
      threadRunId: launched.runId,
      ...(isIsolatedWorktree(activeWorktreePath) ? { worktreePath: activeWorktreePath } : {}),
    };
  };

  try {
    if (params.resume.threadId && params.resume.threadRunId && !isIsolatedWorktree(activeWorktreePath)) {
      const discovered = await resolveThreadWorktreePath(params.resume.threadId);
      if (isIsolatedWorktree(discovered)) {
        activeWorktreePath = discovered;
      } else {
        ensureSharedCheckoutLock();
      }
    }
    const result = await runAgentTurn({
      client: ctx.client,
      stage: params.waitStage,
      wait: () => ({
        failFastOnIdleMissingOutput: true,
        timeoutMs: role.timeoutMs,
        ...(ctx.waitPollTimeoutMs !== undefined ? { pollCapMs: ctx.waitPollTimeoutMs } : {}),
        stage: params.waitStage,
      }),
      idleNoOutputDefect: "Builder turn completed without submitting required structured output via t3_submit_output.",
      dispatch: () =>
        startTurn(
          params.initial,
          params.baseClientRequestId,
          params.buildMessage(undefined, isIsolatedWorktree(activeWorktreePath) ? { worktreePath: activeWorktreePath } : undefined),
        ),
      validate: (waited) => {
        const effectiveCheckoutDir =
          isIsolatedWorktree(activeWorktreePath) && existsSync(activeWorktreePath)
            ? activeWorktreePath
            : ctx.repoRoot;
        const checked = validateBuilderTurnSubmission({
          waited,
          label: params.label,
          repoRoot: effectiveCheckoutDir,
          baseSha: ctx.baseSha,
          baseBranch: params.baseBranch,
          priorHeadSha: params.priorHeadSha,
          expectedBranch: params.expectedBranch,
        });
        return checked.ok ? { ok: true, value: checked } : checked;
      },
      recovery: {
        // One same-thread repair turn naming the exact defect.
        repair: ({ threadId }, defect) =>
          startTurn(
            { threadId },
            `${params.baseClientRequestId}:repair`,
            buildBuilderRepairPrompt({ stageLabel: params.waitStage, defect }),
          ),
        // One fresh retry: a fresh thread when projectId+capabilities are available, else a fresh queued turn.
        retry: ({ threadId }, defect) =>
          startTurn(
            ctx.projectId && ctx.capabilities
              ? {
                  launchTitle: params.retryTitle,
                  projectId: ctx.projectId,
                  capabilities: ctx.capabilities,
                  noThreadError: `t3_thread_launch for builder retry (${params.waitStage}) returned no threadId.`,
                }
              : { threadId },
            `${params.baseClientRequestId}:retry`,
            params.buildMessage(defect, isIsolatedWorktree(activeWorktreePath) ? { worktreePath: activeWorktreePath } : undefined),
          ),
        // Resumable stop (NEVER a raw throw / unclassified_stage_error / run_failed).
        exhausted: ({ threadId, firstThreadId, lastError, firstError }) =>
          new BuilderInvalidOutputError({
            stage: params.stage,
            threadId,
            firstThreadId,
            lastError,
            ...(firstError ? { firstError } : {}),
            question: `Builder failed to produce valid committed output in stage '${params.waitStage}' after a same-thread repair turn and one fresh retry (${lastError}). Inspect thread ${threadId} (initial thread ${firstThreadId}) and resume with \`fullsend resume ${ctx.runId}\`.`,
          }),
      },
      resume: {
        ...params.resume,
        ...(isIsolatedWorktree(activeWorktreePath) ? { worktreePath: activeWorktreePath } : {}),
      },
      onProgress: params.onProgress,
    });
    const finalWorktreePath = result.worktreePath ?? (isIsolatedWorktree(activeWorktreePath) ? activeWorktreePath : undefined);
    return {
      ...result.value,
      threadId: result.threadId,
      threadRunId: result.threadRunId,
      ...(finalWorktreePath ? { worktreePath: finalWorktreePath } : {}),
    };
  } finally {
    sharedCheckoutLock?.release();
  }
}

export async function runDefaultT3Build(ctx: BuildContext): Promise<BuildOutput> {
  const requestText = readFileSync(ctx.requestPath, "utf8");
  const baseClientRequestId =
    ctx.resumedCycle && ctx.resumedCycle > 0
      ? `fullsend:${ctx.runId}:build:resumed-${ctx.resumedCycle}`
      : `fullsend:${ctx.runId}:build`;

  const buildPrompt = (extraRetryDefect?: string): string => {
    const promptLines = [
      requestText,
      "",
      "---",
      "",
      "## Driven Build Instructions",
      "",
      `- Base commit: \`${ctx.baseSha}\` (base branch: \`${ctx.baseBranch}\`)`,
      "- Create a dedicated feature branch (never commit directly to the base/default branch) and commit your changes cleanly.",
      "- Do NOT skip required stages, close review blockers, or record gate receipts directly (except `gate record bugfix-test` on your final commit when verifying a bug-fix test outside the feature budget).",
      "- Code derives `head_sha` and `branch` directly from `git rev-parse` in the repo; submit ONLY labelled `claims` and `grade_runner` (or `null` when no contract entry point was locked) via `t3_submit_output`.",
      "",
      buildBuilderIntegrityRubricSection(),
    ];
    if (ctx.lockedKeySpec) {
      const budgetSection = buildTestBudgetBuilderSection(ctx.lockedKeySpec.rules);
      if (budgetSection) {
        promptLines.push("", budgetSection);
      }
      promptLines.push(
        "",
        buildLockedEntryPointBuilderSection({
          gradeMode: ctx.lockedKeySpec.gradeMode,
          entryPoint: ctx.lockedKeySpec.entryPoint,
          rules: ctx.lockedKeySpec.rules,
          publicFixtures: ctx.lockedKeySpec.publicFixtures,
          isTypeScriptRepo: isTypeScriptStarterRepo(ctx.repoRoot, ctx.baseSha),
          oracleFiles: ctx.lockedKeySpec.oracleFiles,
        }),
      );
    }
    const ownerSection = ctx.ownerClarifications
      ? buildOwnerClarificationsSection(ctx.ownerClarifications)
      : undefined;
    if (ownerSection) {
      promptLines.push("", ownerSection);
    }
    if (extraRetryDefect) {
      promptLines.push(
        "",
        "### Previous Builder Attempt Failed Validation (Fresh Retry)",
        "",
        `The previous attempt failed validation with: ${extraRetryDefect}`,
        "Check git status/branch/HEAD in the repo, fix the defect cleanly on a dedicated feature branch, commit your work, and submit valid `{ \"claims\", \"grade_runner\" }` via `t3_submit_output`.",
      );
    }
    return promptLines.join("\n");
  };

  const result = await executeBuilderTurnWithRecovery(ctx, {
    stage: "build",
    waitStage: "build",
    label: "builder",
    slot: "builder",
    baseBranch: ctx.baseBranch,
    baseClientRequestId,
    outputSchema: BUILD_OUTPUT_SCHEMA,
    initial: {
      launchTitle: `fullsend-build-${ctx.runId}`,
      projectId: ctx.projectId,
      capabilities: ctx.capabilities,
      noThreadError: "t3_thread_launch for builder returned no threadId.",
    },
    buildMessage: buildPrompt,
    retryTitle: `fullsend-build-${ctx.runId}-retry`,
    existingWorktreePath: ctx.existingWorktreePath,
    resume: {
      threadId: ctx.existingThreadId,
      threadRunId: ctx.existingThreadRunId,
      worktreePath: ctx.existingWorktreePath,
      recoveryPhase: ctx.existingRecoveryPhase,
      firstThreadId: ctx.existingFirstThreadId,
      firstError: ctx.existingFirstError,
    },
    onProgress: ctx.onThreadStarted,
  });

  return {
    headSha: result.headSha,
    branch: result.branch,
    baseBranch: ctx.baseBranch,
    threadId: result.threadId,
    threadRunId: result.threadRunId,
    ...(result.worktreePath ? { worktreePath: result.worktreePath } : {}),
    claims: result.claims,
    ...(result.gradeRunner ? { gradeRunner: result.gradeRunner } : {}),
  };
}

export async function runDefaultT3Fix(ctx: PipelineFixContext): Promise<PipelineFixOutput> {
  const fixBuilder = ctx.fixBuilder;
  // A fix_builder turn never reuses the builder's thread: it resumes its own recorded thread or launches a fresh one.
  const initialThreadId = fixBuilder ? ctx.existingThreadId : (ctx.existingThreadId ?? ctx.builderThreadId);
  const canLaunchFreshBuilderFix = isDynamicLock(ctx.lock) && Boolean(ctx.projectId && ctx.capabilities);
  if (!initialThreadId && !fixBuilder && !canLaunchFreshBuilderFix) {
    throw new Error(`Cannot run default T3 fix for stage '${ctx.stage}' without builderThreadId.`);
  }
  if (fixBuilder && !initialThreadId && (!ctx.projectId || !ctx.capabilities)) {
    throw new Error(`Cannot launch a fix_builder thread for stage '${ctx.stage}' without projectId and capabilities.`);
  }
  const rawBaseCid =
    ctx.clientRequestId ?? `fullsend:${ctx.runId}:fix:${ctx.stage}:${ctx.attempt}:${ctx.headSha}`;
  const baseClientRequestId =
    ctx.resumedCycle && ctx.resumedCycle > 0 ? `${rawBaseCid}:resumed-${ctx.resumedCycle}` : rawBaseCid;

  const buildFixPrompt = (
    extraRetryDefect?: string,
    turnOpts?: { readonly rehydrated?: boolean; readonly worktreePath?: string },
  ): string => {
    const lines = [
      `## Fix Required (${ctx.stage}, attempt ${ctx.attempt})`,
      "",
      `- Current head: \`${ctx.headSha}\` on branch \`${ctx.branch}\``,
      "",
      ctx.feedback,
    ];
    if (fixBuilder || turnOpts?.rehydrated) {
      lines.splice(1, 0, ...buildFreshFixThreadContext(ctx, turnOpts?.worktreePath));
    }
    if (ctx.lockedKeySpec) {
      const budgetSection = buildTestBudgetBuilderSection(ctx.lockedKeySpec.rules);
      if (budgetSection) {
        lines.push("", budgetSection);
      }
    }
    if (ctx.stage === "grade" && ctx.lockedKeySpec) {
      lines.push(
        "",
        buildLockedEntryPointBuilderSection({
          gradeMode: ctx.lockedKeySpec.gradeMode,
          entryPoint: ctx.lockedKeySpec.entryPoint,
          rules: ctx.lockedKeySpec.rules,
          publicFixtures: ctx.lockedKeySpec.publicFixtures,
          isTypeScriptRepo: isTypeScriptStarterRepo(ctx.repoRoot, ctx.baseSha),
          oracleFiles: ctx.lockedKeySpec.oracleFiles,
        }),
      );
    }
    if (extraRetryDefect) {
      lines.push(
        "",
        buildBuilderIntegrityRubricSection(),
        "",
        "### Previous Fix Attempt Failed Validation (Fresh Retry)",
        "",
        `The previous fix attempt failed validation with: ${extraRetryDefect}`,
        `Inspect branch \`${ctx.branch}\` in \`${turnOpts?.worktreePath ?? ctx.existingWorktreePath ?? ctx.repoRoot}\`, resolve the defect cleanly, and commit your fix.`,
      );
    }
    lines.push(
      "",
      "Commit your fix cleanly on the branch. Code derives the new `head_sha` and `branch` directly from `git rev-parse`; submit ONLY updated `claims` and `grade_runner` (or `null` if unchanged) via `t3_submit_output`.",
    );
    return lines.join("\n");
  };

  const result = await executeBuilderTurnWithRecovery(ctx, {
    stage: ctx.stage,
    waitStage: `fix:${ctx.stage}`,
    label: "fix",
    baseBranch: ctx.baseBranch ?? "main",
    priorHeadSha: ctx.headSha,
    expectedBranch: ctx.branch,
    baseClientRequestId,
    outputSchema: FIX_OUTPUT_SCHEMA,
    initial: initialThreadId
      ? { threadId: initialThreadId }
      : {
          launchTitle: `fullsend-fix-builder-${ctx.runId}-${ctx.stage}-${ctx.attempt}`,
          projectId: ctx.projectId!,
          capabilities: ctx.capabilities!,
          noThreadError: `t3_thread_launch for fix_builder (${ctx.stage} round ${ctx.attempt}) returned no threadId.`,
        },
    ...(fixBuilder ? { role: fixBuilder, slot: "fix_builder" as const } : { slot: "builder" as const }),
    buildMessage: buildFixPrompt,
    retryTitle: `fullsend-fix-${ctx.runId}-${ctx.stage}-${ctx.attempt}-retry`,
    existingWorktreePath: ctx.existingWorktreePath,
    resume: {
      threadId: ctx.existingThreadRunId ? initialThreadId : undefined,
      threadRunId: ctx.existingThreadRunId,
      worktreePath: ctx.existingWorktreePath,
      recoveryPhase: ctx.existingRecoveryPhase,
      firstThreadId: ctx.existingFirstThreadId ?? initialThreadId ?? undefined,
      firstError: ctx.existingFirstError,
    },
    onProgress: ctx.onDispatched,
  });

  return {
    headSha: result.headSha,
    threadId: result.threadId,
    ...(result.worktreePath ? { worktreePath: result.worktreePath } : {}),
    claims: result.claims,
    ...(result.gradeRunner ? { gradeRunner: result.gradeRunner } : {}),
  };
}

/**
 * A fresh fix_builder thread starts with no history: give it the request, the repo, the branch it must commit on,
 * every finding of the current round in full, and the integrity rubric. The must-stay-fixed list rides in the feedback.
 */
function buildFreshFixThreadContext(ctx: PipelineFixContext, worktreePath?: string): string[] {
  const effectiveRepoDir = worktreePath ?? ctx.existingWorktreePath ?? ctx.repoRoot;
  const lines: string[] = [
    "",
    "You are taking over the fixes on a branch another builder wrote. Work in this repository and commit on this branch.",
    "",
    `- Repository: \`${effectiveRepoDir}\``,
    `- Base commit: \`${ctx.baseSha}\` (base branch: \`${ctx.baseBranch ?? "main"}\`)`,
    `- Branch: \`${ctx.branch}\` (check it out; never commit to the base branch)`,
  ];
  if (ctx.requestPath && existsSync(ctx.requestPath)) {
    lines.push("", "### The original request", "", readFileSync(ctx.requestPath, "utf8").trim());
  }
  const ownerSection = ctx.ownerClarifications ? buildOwnerClarificationsSection(ctx.ownerClarifications) : undefined;
  if (ownerSection) {
    lines.push("", ownerSection);
  }
  if (ctx.findings && ctx.findings.length > 0) {
    lines.push("", "### Every finding from this review round");
    for (const f of ctx.findings) {
      const loc = f.line !== null ? `${f.file}:${f.line}` : f.file;
      const scope = f.in_scope === false ? ", out of scope" : "";
      lines.push(`- [${f.id}] (${f.severity}${scope}, ${f.category}) ${loc}: ${f.summary}`);
    }
  }
  lines.push("", buildBuilderIntegrityRubricSection(), "");
  return lines;
}

function defaultProofRunner(ctx: ProofContext): ProofOutput {
  let cmds = [...ctx.commands];
  if (cmds.length === 0) {
    // Resolve default proof command strictly from the pinned base commit, never the mutable working tree.
    const baseCheckScript = runGitSync(["cat-file", "-e", `${ctx.baseSha}:scripts/check.py`], ctx.repoRoot);
    if (baseCheckScript.exitCode === 0) {
      cmds = ["python3 scripts/check.py"];
    }
  }
  if (cmds.length === 0) {
    return {
      passed: false,
      needsConfig: true,
      commands: [],
      summary: "No fixed base-commit proof commands configured.",
      failureReason: "No fixed base-commit proof commands configured; pass --proof-cmd <cmd>.",
    };
  }

  const workRoot = ctx.runDir ? join(ctx.runDir, "proof-checkouts") : join(dirname(ctx.repoRoot), ".fullsend-proof-checkouts");
  const checkout = createIsolatedCheckout(ctx.repoRoot, ctx.headSha, workRoot);
  try {
    for (const cmd of cmds) {
      const proc = Bun.spawnSync(["sh", "-c", cmd], { cwd: checkout.checkoutDir, stdout: "pipe", stderr: "pipe" });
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
  } finally {
    rmSync(checkout.checkoutDir, { recursive: true, force: true });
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

function runConfiguredSweepViaGate(ctx: SweepContext, contractPath: string): SweepOutput {
  if (!ctx.sweepConfig) {
    return {
      status: "failed",
      needsAdapter: true,
      reason: `Contract '${contractPath}' requires a regression sweep; pass --sweep-dir <work folder> --sweep-new-cmd '<cmd>'.`,
      contractPath,
      unexplainedGroups: [`sweep-required:${contractPath}`],
    };
  }
  assertCleanCheckoutAtSha(ctx.repoRoot, ctx.headSha, "Sweep verification");
  const gatePath = ctx.gatePath?.trim() || defaultGatePath();
  const args = [
    "python3",
    gatePath,
    "record",
    "sweep",
    "--dir",
    ctx.sweepConfig.dir,
    "--new-cmd",
    ctx.sweepConfig.newCmd,
  ];
  if (ctx.baseBranch) {
    args.push("--base", ctx.baseBranch);
  }
  const proc = Bun.spawnSync(args, {
    cwd: ctx.repoRoot,
    env: ctx.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const detail = [proc.stderr.toString("utf8").trim(), proc.stdout.toString("utf8").trim()]
    .filter(Boolean)
    .join(" | ")
    .slice(0, 400);
  if (proc.exitCode === 0) {
    return {
      status: "passed",
      reason: `Regression sweep passed for '${contractPath}' (${ctx.sweepConfig.dir}).`,
      contractPath,
      groups: [],
    };
  }
  return {
    status: "failed",
    reason: `Regression sweep failed for '${contractPath}' (exit ${proc.exitCode}): ${detail}`,
    contractPath,
    unexplainedGroups: [detail || `sweep-failed:${contractPath}`],
  };
}

function defaultSweepRunner(ctx: SweepContext): SweepOutput {
  const findContracts = (ref: string): string[] =>
    runGitZ(["ls-tree", "-rz", "--full-tree", "--name-only", ref], ctx.repoRoot).filter(
      (p) => p === "checkpoints.json" || p.endsWith("/checkpoints.json"),
    );
  const contracts = [...new Set([...findContracts(ctx.baseSha), ...findContracts(ctx.headSha)])];
  if (contracts.length === 0) {
    return { status: "skipped", reason: "Repository tracks no checkpoints.json contract." };
  }
  const changed = listChangedFiles(ctx.repoRoot, ctx.baseSha, ctx.headSha);
  for (const contractPath of contracts) {
    if (changed.includes(contractPath)) {
      if (ctx.sweepConfig) return runConfiguredSweepViaGate(ctx, contractPath);
      return {
        status: "failed",
        needsAdapter: true,
        reason: `Contract '${contractPath}' changed; pass --sweep-dir <work folder> --sweep-new-cmd '<cmd>'.`,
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
      if (ctx.sweepConfig) return runConfiguredSweepViaGate(ctx, contractPath);
      return {
        status: "failed",
        needsAdapter: true,
        reason: `Contract '${contractPath}' is invalid JSON; pass --sweep-dir <work folder> --sweep-new-cmd '<cmd>'.`,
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
      if (ctx.sweepConfig) return runConfiguredSweepViaGate(ctx, contractPath);
      return {
        status: "failed",
        needsAdapter: true,
        reason: `Contract '${contractPath}' has no valid sweep_paths; pass --sweep-dir <work folder> --sweep-new-cmd '<cmd>'.`,
        contractPath,
        unexplainedGroups: [`sweep-required:${contractPath}`],
      };
    }
    const touched = changed.filter((f) => sweepPaths.some((rule) => pathMatchesSweepRule(f, rule)));
    if (touched.length > 0) {
      if (ctx.sweepConfig) return runConfiguredSweepViaGate(ctx, contractPath);
      return {
        status: "failed",
        needsAdapter: true,
        reason: `Contract '${contractPath}' sweep_paths matched changed files (${touched.join(", ")}); pass --sweep-dir <work folder> --sweep-new-cmd '<cmd>'.`,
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

export function resolveScanScriptPath(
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

export function makeDefaultIntegrityScanner(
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
    // Scan an isolated detached checkout pinned to ctx.headSha so untracked/dirty files cannot pollute the scan.
    const workRoot = join(ctx.runDir, "integrity-scans");
    const checkout = createIsolatedCheckout(ctx.repoRoot, ctx.headSha, workRoot);
    try {
      const proc = Bun.spawnSync(
        ["python3", scanPath, "--repo", checkout.checkoutDir, "--base", ctx.baseSha, "--json"],
        { cwd: checkout.checkoutDir, stdout: "pipe", stderr: "pipe" },
      );
      // scan.py exits 0 when clean (0 flags), 1 when flags are found (with valid JSON on stdout), and 2 on error.
      if (proc.exitCode !== 0 && proc.exitCode !== 1) {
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
      let gitRawEntries: Map<string, string> | undefined;
      const flags: IntegrityScanFlag[] = [];
      for (const item of rawFlags) {
        if (!isRecord(item)) continue;
        const id = readString(item.id) ?? readString(item.flag_id) ?? "";
        if (!id) continue;
        const file = readString(item.file) ?? "";
        const line = readInt(item.line);
        const reasons = Array.isArray(item.reasons) ? item.reasons.filter((r): r is string => typeof r === "string") : [];
        const kind = reasons.length > 0 ? reasons.join("; ") : readString(item.kind) ?? readString(item.reason) ?? "flagged";
        const removed = Array.isArray(item.removed) ? item.removed.filter((l): l is string => typeof l === "string") : [];
        const added = Array.isArray(item.added) ? item.added.filter((l): l is string => typeof l === "string") : [];
        const addedTotal = readNumber(item.added_total) ?? added.length;
        const removedTotal = readNumber(item.removed_total) ?? removed.length;
        const baseFlagFields = omitUndefined({
          id,
          summary: file ? `${file}: ${kind}` : kind,
          file: file || undefined,
          line,
          reasons: reasons.length > 0 ? reasons : undefined,
          removed,
          added,
          removedTotal,
          addedTotal,
        });
        const isNoTextDiff =
          (removed.length === 0 && added.length === 0) ||
          reasons.some((r) => r.includes("binary or mode change"));
        let gitRawEntry: string | undefined;
        if (isNoTextDiff && file) {
          gitRawEntries ??= readGitRawDiffEntries(checkout.checkoutDir, ctx.baseSha, ctx.headSha);
          gitRawEntry = gitRawEntries.get(file);
        }
        if (isNoTextDiff && !gitRawEntry) {
          // If Git blob/mode metadata cannot be resolved for a no-text-diff flag, never cache it.
          flags.push({ ...baseFlagFields, cacheable: false });
          continue;
        }
        const contentHash = sha256Bytes(
          Buffer.from(
            JSON.stringify({
              baseSha: ctx.baseSha,
              id,
              file,
              reasons,
              removed,
              added,
              added_total: addedTotal,
              removed_total: removedTotal,
              ...(gitRawEntry ? { gitRawEntry } : {}),
            }),
            "utf8",
          ),
        );
        flags.push({ ...baseFlagFields, contentHash });
      }
      if (proc.exitCode === 1 && flags.length === 0) {
        throw new Error("test-integrity scan.py exited 1 but reported zero parseable flags.");
      }
      return { flags };
    } finally {
      rmSync(checkout.checkoutDir, { recursive: true, force: true });
    }
  };
}

/**
 * Default `GateRecorder` invoking `skills/full-send/scripts/gate record ...` for all 5 receipts
 * (proof, answer-key, sweep, integrity, review) on the exact verified `headSha` so `gate merge` succeeds.
 */

export class ShellGateRecorder implements GateRecorder {
  private readonly gatePath: string;
  private readonly pythonBin: string;
  private readonly env: Record<string, string | undefined>;

  constructor(opts?: {
    readonly gatePath?: string;
    readonly pythonBin?: string;
    readonly env?: Record<string, string | undefined>;
  }) {
    this.gatePath = opts?.gatePath?.trim() || defaultGatePath();
    this.pythonBin = opts?.pythonBin?.trim() || "python3";
    this.env = opts?.env ?? process.env;
  }

  private runGate(args: ReadonlyArray<string>, cwd: string, stdin?: string): void {
    const proc = Bun.spawnSync([this.pythonBin, this.gatePath, ...args], {
      cwd,
      env: this.env,
      stdin: stdin !== undefined ? Buffer.from(stdin, "utf8") : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(
        `gate ${args.join(" ")} failed (exit ${proc.exitCode}): ${(proc.stderr.toString("utf8") || proc.stdout.toString("utf8")).trim()}`,
      );
    }
  }

  private async runGateAsync(args: ReadonlyArray<string>, cwd: string, stdin?: string): Promise<void> {
    const proc = Bun.spawn([this.pythonBin, this.gatePath, ...args], {
      cwd,
      env: this.env,
      stdin: stdin !== undefined ? Buffer.from(stdin, "utf8") : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdoutText, stderrText] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (exitCode !== 0) {
      throw new Error(
        `gate ${args.join(" ")} failed (exit ${exitCode}): ${(stderrText || stdoutText).trim()}`,
      );
    }
  }

  private buildRecordPlan(ctx: GateRecordContext): {
    readonly proofCmds: ReadonlyArray<ReadonlyArray<string>>;
    readonly parallelSteps: ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string>; readonly stdin?: string }>;
    readonly canaryArgs?: ReadonlyArray<string>;
  } {
    assertCleanCheckoutAtSha(ctx.repoRoot, ctx.headSha, "Gate receipt recording");
    // Fetch origin/<baseBranch> first so GitHub's latest baseRefOid exists in the local object store
    // before `gate record sweep|integrity|review` verifies it via `pr_scope_base`.
    fetchOriginBaseBranch(ctx.repoRoot, ctx.baseBranch, this.env);
    const prArgs = ctx.prNumber !== undefined ? ["--pr", String(ctx.prNumber)] : [];
    const approved = ctx.state.reviewLoop?.approved;
    const approvedBaseSha = certifiedReviewBaseSha(ctx.state, ctx.baseSha);
    const liveMergeBase = resolveEffectiveDiffBase(ctx.repoRoot, ctx.baseBranch, ctx.headSha, ctx.baseSha, this.env);
    if (!approved || approved.headSha !== ctx.headSha) {
      throw new Error(`Cannot record gate review receipt: no APPROVED review on head '${ctx.headSha}'.`);
    }
    if (liveMergeBase !== approvedBaseSha) {
      throw new MergePrecheckRefusedError(
        ctx.prNumber ?? 0,
        `PR merge-base is '${liveMergeBase}', but the approved review on head '${ctx.headSha}' covered base '${approvedBaseSha}'; a fresh review is required before certifying this diff.`,
      );
    }
    const diffBaseSha = approvedBaseSha;

    // 1. proof
    const latestProof = ctx.state.proofs.filter((p) => p.headSha === ctx.headSha && p.passed).at(-1);
    if (!latestProof || latestProof.commands.length === 0) {
      throw new Error(`Cannot record gate proof receipt: no passing proof commands recorded on ${ctx.headSha}.`);
    }
    const proofCmds = latestProof.commands.map((cmd) => ["record", "proof", "--", "sh", "-c", cmd]);

    // 2. answer-key
    let akArgs: string[];
    if (ctx.state.keyStage?.decision === "skipped_no_contract") {
      akArgs = ["record", "answer-key", "--skip-reason", ctx.state.keyStage.skipReason ?? "Two independent cross-family key writers returned no_contract."];
    } else if (ctx.state.keyStage?.decision === "contract_required") {
      const latestGrade = ctx.state.grades.filter((g) => g.headSha === ctx.headSha && g.status === "passed").at(-1);
      if (!latestGrade) throw new Error(`Cannot record gate answer-key receipt: no passing grade recorded on ${ctx.headSha}.`);
      const plan = ctx.state.gradePlans?.[ctx.headSha];
      const lockedSpec = ctx.state.keyStage.lockedSpec;
      const gradeMode = plan?.mode ?? lockedSpec?.gradeMode ?? "oracle-grade";
      const runnerCommand = plan?.runnerCommand ?? (ctx.state.build?.gradeRunner ? formatRunnerCommandForKeytool(ctx.state.build.gradeRunner) : undefined);
      const baseRunnerCommand = plan?.baseRunnerCommand ?? (lockedSpec?.baseRunner ? formatRunnerCommandForKeytool(lockedSpec.baseRunner) : undefined);
      const inputsPath = plan ? plan.inputsPath : undefined;
      const inputGen = plan ? plan.inputGen : lockedSpec?.inputGenCommand || undefined;
      if (!runnerCommand?.trim() || Boolean(inputsPath?.trim()) === Boolean(inputGen?.trim())) {
        throw new Error(`Cannot record gate answer-key receipt (${gradeMode}): missing grade runner or exclusive inputs/input generator.`);
      }
      akArgs = ["record", "answer-key", "--grade-mode", gradeMode, "--runner", runnerCommand.trim(), "--attempt", String(latestGrade.attempt)];
      if (gradeMode === "oracle-grade") {
        const oracleA = ctx.state.keyStage.keyWriterA.oracleCommand;
        const oracleB = ctx.state.keyStage.keyWriterB.oracleCommand;
        if (!oracleA?.trim() || !oracleB?.trim()) throw new Error("Cannot record gate answer-key (oracle-grade): missing key-writer oracle commands.");
        akArgs.push("--oracle-a", oracleA, "--model-a", ctx.state.keyStage.keyWriterA.model, "--oracle-b", oracleB, "--model-b", ctx.state.keyStage.keyWriterB.model);
        if (isDynamicLock(ctx.lock)) {
          akArgs.push("--family-a", ctx.state.keyStage.keyWriterA.family, "--family-b", ctx.state.keyStage.keyWriterB.family);
          if (ctx.runDir) akArgs.push("--run-dir", ctx.runDir);
        }
      } else {
        if (!baseRunnerCommand?.trim()) throw new Error("Cannot record gate answer-key (old-code-grade): missing --grade-base-runner.");
        akArgs.push("--base-runner", baseRunnerCommand.trim(), "--base-ref", ctx.baseSha);
      }
      if (inputsPath?.trim()) akArgs.push("--inputs", inputsPath.trim());
      if (inputGen?.trim()) akArgs.push("--input-gen", inputGen.trim());
      const effectiveSeed = latestGrade.drawSeed?.trim() || plan?.drawSeed?.trim();
      if (effectiveSeed) akArgs.push("--seed", effectiveSeed);
      const effectiveResolutions = latestGrade.resolutionsPath?.trim() || ctx.state.oracleResolutionsPath?.trim() || lockedSpec?.resolutionsPath?.trim() || plan?.resolutionsPath?.trim();
      if (gradeMode === "oracle-grade" && effectiveResolutions) akArgs.push("--resolutions", effectiveResolutions);
      if (gradeMode === "oracle-grade" && ctx.requestPath?.trim()) akArgs.push("--request-file", ctx.requestPath.trim());
      if (gradeMode === "oracle-grade" && ctx.sharedFiles && ctx.sharedFiles.length > 0) {
        const seenShared = new Set<string>(ctx.requestPath?.trim() ? [ctx.requestPath.trim()] : []);
        for (const rawShared of ctx.sharedFiles) {
          const trimmed = rawShared.trim();
          if (!trimmed || seenShared.has(trimmed)) continue;
          seenShared.add(trimmed);
          akArgs.push("--shared-file", trimmed);
        }
      }
      const requiredRules = plan && plan.requiredRules.length > 0
        ? normalizeRuleIds(plan.requiredRules)
        : lockedSpec && lockedSpec.rules.length > 0
          ? normalizeRuleIds(lockedSpec.rules)
          : normalizeRuleIds([...ctx.state.keyStage.keyWriterA.rules, ...ctx.state.keyStage.keyWriterB.rules]);
      if (requiredRules.length > 0) akArgs.push("--require-rules", encodeRequireRulesArg(requiredRules));
      const trackedFiles = listExistingChangedFiles(ctx.repoRoot, diffBaseSha, ctx.headSha);
      if (trackedFiles.length > 0) {
        akArgs.push("--files", ...trackedFiles);
        const oracleFiles = gradeMode === "oracle-grade" ? (lockedSpec?.oracleFiles ?? plan?.oracleFiles) : undefined;
        if (gradeMode === "oracle-grade" && oracleFiles && oracleFiles.length > 0) {
          akArgs.push("--oracle-files", ...oracleFiles, "--copy-base-ref", ctx.baseSha);
        }
      }
    } else {
      throw new Error("Cannot record gate answer-key receipt: key stage decision is missing or unresolved.");
    }

    // 3. sweep
    const latestSweep = ctx.state.sweeps.filter((s) => s.headSha === ctx.headSha).at(-1);
    let sweepArgs: string[];
    if (latestSweep?.status === "skipped") {
      sweepArgs = ["record", "sweep", "--skip-reason", latestSweep.reason, "--base", ctx.baseBranch, ...prArgs];
    } else if (latestSweep?.status === "passed" && ctx.state.sweepConfig) {
      sweepArgs = ["record", "sweep", "--dir", ctx.state.sweepConfig.dir, "--new-cmd", ctx.state.sweepConfig.newCmd, "--base", ctx.baseBranch, ...prArgs];
    } else {
      throw new Error(`Cannot record automatic gate sweep receipt on ${ctx.headSha}: status is '${latestSweep?.status ?? "missing"}' (pass --sweep-dir and --sweep-new-cmd for required sweeps).`);
    }

    // Collect author provenance across builder + fix_builder (current + accepted history).
    const builderCfg = effectiveAssignment(ctx.state, "builder", ctx.lock) ?? ctx.lock.roles.builder;
    const fixBuilderCfg = effectiveAssignment(ctx.state, "fix_builder", ctx.lock);
    const judgeCfg = effectiveAssignment(ctx.state, "integrity_judge", ctx.lock) ?? ctx.lock.roles.integrity_judge;
    const reviewerCfg = effectiveAssignment(ctx.state, "reviewer", ctx.lock) ?? ctx.lock.roles.reviewer;
    const builderHist = slotHistory(ctx.state, "builder");
    const fixBuilderHist = slotHistory(ctx.state, "fix_builder");
    const authorModels: string[] = [];
    const authorFamilies: string[] = [];
    const pushAuthor = (m?: string, f?: string): void => {
      if (m && !authorModels.includes(m)) authorModels.push(m);
      if (f && !authorFamilies.includes(f)) authorFamilies.push(f);
    };
    pushAuthor(builderCfg.model, builderCfg.family);
    for (const att of [...builderHist.attempts, ...fixBuilderHist.attempts]) {
      pushAuthor(att.model, att.family);
    }
    for (const f of [...builderHist.families, ...fixBuilderHist.families]) {
      pushAuthor(undefined, f);
    }
    if (fixBuilderCfg && fixBuilderHist.attempts.length > 0) {
      pushAuthor(fixBuilderCfg.model, fixBuilderCfg.family);
    }
    const authorModelArgs = authorModels.flatMap((m) => ["--author-model", m]);
    const authorFamilyArgs = isDynamicLock(ctx.lock)
      ? authorFamilies.flatMap((f) => ["--author-family", f])
      : [];

    // 4. integrity
    const latestIntegrity = ctx.state.integrityRuns.filter((i) => i.headSha === ctx.headSha).at(-1);
    if (!latestIntegrity || (latestIntegrity.status !== "clean" && latestIntegrity.status !== "passed")) {
      throw new Error(`Cannot record gate integrity receipt: no clean/passed integrity run on ${ctx.headSha}.`);
    }
    const integrityArgs = [
      "record", "integrity", "--base", ctx.baseBranch, ...authorModelArgs, ...authorFamilyArgs,
      ...(isDynamicLock(ctx.lock) && ctx.runDir ? ["--run-dir", ctx.runDir] : []),
      ...prArgs,
    ];
    let integrityStdin: string | undefined;
    if (latestIntegrity.flags.length > 0) {
      integrityStdin = latestIntegrity.rulings.map((r) => `${r.flagId} ${r.ruling} ${r.reason}`).join("\n") + "\n";
      integrityArgs.push(
        "--judge-model", latestIntegrity.judgeModel ?? judgeCfg.model,
        ...(isDynamicLock(ctx.lock) ? ["--checker-family", judgeCfg.family] : []),
        "--rulings", "-",
      );
    }

    // 5. review
    const reviewArgs = [
      "record", "review", "--model", reviewerCfg.model, ...authorModelArgs, ...authorFamilyArgs,
      ...(isDynamicLock(ctx.lock) ? ["--checker-family", reviewerCfg.family] : []),
      "--verdict", "APPROVE", "--rounds", String(approved.round), "--reviewed-base", approvedBaseSha, "--reviewed-head", ctx.headSha,
      ...(ctx.runDir ? ["--run-dir", ctx.runDir] : []), ...prArgs,
    ];

    // 6. canary (Tier 1 replay canary): automatically record when PR touches driver, gate/scripts, keytool, or scan
    const canaryDiff = Bun.spawnSync(
      ["git", "-C", ctx.repoRoot, "diff", "--no-relative", "--no-renames", "--name-only", "-z", approvedBaseSha, ctx.headSha],
      { stdout: "pipe", stderr: "pipe", env: this.env },
    );
    if (canaryDiff.exitCode !== 0) {
      throw new Error(`Cannot determine canary scope on ${ctx.headSha}: git diff failed: ${canaryDiff.stderr.toString("utf8").trim()}`);
    }
    const canaryScopePrefixes = ["skills/full-send/driver/", "skills/full-send/scripts/", "skills/answer-key/", "skills/test-integrity/"];
    const touchedCanaryPaths = canaryDiff.stdout.toString("utf8").split("\0").filter((p) => p.length > 0 && canaryScopePrefixes.some((prefix) => p.startsWith(prefix)));
    const canaryArgs = touchedCanaryPaths.length > 0 ? ["record", "canary"] : undefined;

    return {
      proofCmds,
      parallelSteps: [
        { name: "answer-key", args: akArgs },
        { name: "sweep", args: sweepArgs },
        { name: "integrity", args: integrityArgs, ...(integrityStdin !== undefined ? { stdin: integrityStdin } : {}) },
        { name: "review", args: reviewArgs },
      ],
      ...(canaryArgs ? { canaryArgs } : {}),
    };
  }

  recordAll(ctx: GateRecordContext): ReadonlyArray<string> {
    const checkoutDir =
      ctx.state.build?.worktreePath && existsSync(ctx.state.build.worktreePath)
        ? ctx.state.build.worktreePath
        : ctx.repoRoot;
    const effectiveCtx = checkoutDir === ctx.repoRoot ? ctx : { ...ctx, repoRoot: checkoutDir };
    const plan = this.buildRecordPlan(effectiveCtx);
    const recorded: string[] = [];
    for (const args of plan.proofCmds) {
      this.runGate(args, checkoutDir);
    }
    recorded.push("proof");
    for (const step of plan.parallelSteps) {
      this.runGate(step.args, checkoutDir, step.stdin);
      recorded.push(step.name);
    }
    if (plan.canaryArgs) {
      this.runGate(plan.canaryArgs, checkoutDir);
      recorded.push("canary");
    }
    return recorded;
  }

  async recordAllAsync(ctx: GateRecordContext): Promise<ReadonlyArray<string>> {
    const checkoutDir =
      ctx.state.build?.worktreePath && existsSync(ctx.state.build.worktreePath)
        ? ctx.state.build.worktreePath
        : ctx.repoRoot;
    const effectiveCtx = checkoutDir === ctx.repoRoot ? ctx : { ...ctx, repoRoot: checkoutDir };
    const plan = this.buildRecordPlan(effectiveCtx);
    const recorded: string[] = [];
    for (const args of plan.proofCmds) {
      await this.runGateAsync(args, checkoutDir);
    }
    recorded.push("proof");
    // Read-only verifiers (answer-key, sweep, integrity, review) run concurrently and serialize receipt writes via gate's flock.
    await Promise.all(plan.parallelSteps.map((step) => this.runGateAsync(step.args, checkoutDir, step.stdin)));
    for (const step of plan.parallelSteps) {
      recorded.push(step.name);
    }
    if (plan.canaryArgs) {
      await this.runGateAsync(plan.canaryArgs, checkoutDir);
      recorded.push("canary");
    }
    return recorded;
  }
}


function syncResumeTokenMetadata(
  claims: TokenClaims | undefined,
  state: ReplayedRunState,
  nowMs: number,
  warnWindowMs: number,
  append: <T extends JournalEventType>(
    type: T,
    stage: JournalStage,
    transitionId: string,
    payload: JournalEventPayloadMap[T],
  ) => void,
  stage: JournalStage,
): void {
  if (!claims) return;
  const check = checkTokenExpiry(claims, nowMs, warnWindowMs);
  if (!check.ok && check.error) {
    throw new Error(`Token expired on resume: ${check.error}`);
  }
  const sidChanged = state.tokenSid !== claims.sid;
  const expChanged = state.tokenExpiresAt !== check.expiresAt;
  const tokenWarnKey = `${claims.sid}:${check.expiresAt}`;
  const alreadyWarnedForToken = (state.recordedTokenWarningKeys ?? []).includes(tokenWarnKey);
  const newWarning =
    check.warning && !alreadyWarnedForToken && !state.warnings.includes(check.warning)
      ? check.warning
      : undefined;
  if (sidChanged || expChanged || newWarning) {
    append("token_metadata_updated", stage, `${state.runId}:token-meta:${stage}`, {
      tokenSid: claims.sid,
      tokenExpiresAt: check.expiresAt,
      ...(sidChanged && !check.warning ? { clearPreviousTokenWarnings: true } : {}),
      ...(newWarning ? { warning: newWarning } : {}),
    });
  }
}

function wrapClientWithPerRpcTokenExpiryGuard(
  client: McpToolCaller,
  claims: TokenClaims | undefined,
  getNowMs: () => number,
  warnWindowMs: number,
): McpToolCaller {
  if (!claims) return client;
  const assertTokenFresh = (name: string): void => {
    const check = checkTokenExpiry(claims, getNowMs(), warnWindowMs);
    if (!check.ok && check.error) {
      throw new TokenExpiredError(`T3 token expired before MCP RPC '${name}': ${check.error}`, {
        rpcName: name,
        tokenSid: claims.sid,
        tokenExpiresAt: check.expiresAt,
      });
    }
  };
  return {
    supportsBeforeForwardHook: true as const,
    async callTool(name: string, args: Record<string, unknown>, hooks): Promise<Record<string, unknown>> {
      // Fast-fail before transport initialization if token is already expired.
      assertTokenFresh(name);
      if (client.supportsBeforeForwardHook) {
        // Run the final expiry check and caller's pre-dispatch hook atomically at the transport
        // boundary AFTER initialization completes and IMMEDIATELY BEFORE forwarding the RPC.
        return client.callTool(name, args, {
          onBeforeForward: () => {
            assertTokenFresh(name);
            hooks?.onBeforeForward?.();
          },
        });
      }
      hooks?.onBeforeForward?.();
      return client.callTool(name, args);
    },
  };
}


export { PipelineInvariantError };

export function hasResumeInput(input?: ResumeInput): boolean {
  if (!input) return false;
  return Boolean(
    input.answer?.trim() ||
      input.extraRounds !== undefined ||
      (input.proofCommands && input.proofCommands.length > 0) ||
      (input.sweepConfig?.dir?.trim() && input.sweepConfig?.newCmd?.trim()),
  );
}

function validateResumeInput(input?: ResumeInput): ResumeInput | undefined {
  if (!input || !hasResumeInput(input)) return undefined;
  const answer = input.answer !== undefined ? input.answer.trim() : undefined;
  if (input.answer !== undefined && !answer) {
    throw new Error("Resume --answer must be non-empty.");
  }
  let extraRounds: number | undefined;
  if (input.extraRounds !== undefined) {
    if (!Number.isInteger(input.extraRounds) || input.extraRounds < 1) {
      throw new Error(`Invalid --extend-limit '${String(input.extraRounds)}': expected a positive integer.`);
    }
    extraRounds = input.extraRounds;
  }
  let proofCommands: ReadonlyArray<string> | undefined;
  if (input.proofCommands !== undefined) {
    const cleaned = input.proofCommands.map((c) => c.trim()).filter(Boolean);
    if (cleaned.length !== input.proofCommands.length || cleaned.length === 0) {
      throw new Error("Resume --proof-cmd values must be non-empty.");
    }
    proofCommands = cleaned;
  }
  let sweepConfig: SweepConfigRecord | undefined;
  if (input.sweepConfig) {
    const dir = readTrimmed(input.sweepConfig.dir);
    const newCmd = readTrimmed(input.sweepConfig.newCmd);
    if (!dir || !newCmd) {
      throw new Error("Options --sweep-dir and --sweep-new-cmd must both be non-empty.");
    }
    sweepConfig = { dir, newCmd };
  }
  return omitUndefined({ answer: answer || undefined, extraRounds, proofCommands, sweepConfig });
}

function applyStopResumptionInLock(
  runId: string,
  journalPath: string,
  state: ReplayedRunState,
  rawInput?: ResumeInput,
): { readonly canResume: boolean; readonly state: ReplayedRunState } {
  const input = validateResumeInput(rawInput);
  if (state.status !== "stopped") {
    if (input) {
      throw new Error(
        `Run '${runId}' is '${state.status}', not 'stopped'; resume inputs (--answer, --extend-limit, config overrides) apply only to stopped runs.`,
      );
    }
    return { canResume: state.status !== "completed", state };
  }
  const stop = state.runStopped;
  if (!stop) return { canResume: false, state };
  const decision = evaluateStopResume(stop, input, state.reviewLoop, DEFAULT_REVIEWER_MAX_ROUNDS);
  if (!decision.canResume) return { canResume: false, state };
  const answerSha256 = input?.answer ? sha256Bytes(Buffer.from(input.answer, "utf8")) : undefined;
  appendJournalEvent(journalPath, {
    runId,
    type: "stop_resumed",
    stage: stop.stage,
    transitionId: `${runId}:stop-resumed:${stop.stoppedSeq}`,
    payload: {
      stopSeq: stop.stoppedSeq,
      stopReason: stop.stopReason,
      checkerClientRequestId: stop.checkerClientRequestId || undefined,
      exhaustedCycle: stop.exhaustedCycle,
      answer: input?.answer || undefined,
      answerSha256: input?.answer ? answerSha256 : undefined,
      extraRounds: decision.grantedExtraRounds,
      proofCommands: input?.proofCommands,
      sweepConfig: input?.sweepConfig,
    },
  });
  return { canResume: true, state: replayJournal(journalPath).state };
}

/**
 * Validates and persists a `stop_resumed` journal event before spawning a detached resume worker,
 * ensuring invalid/insufficient resume flags fail synchronously without detaching and avoiding
 * leaking arbitrary owner `--answer` text on child process command lines.
 */
export function prepareDetachedResume(
  runId: string,
  stateDir: string,
  resumeInput?: ResumeInput,
): { readonly ready: boolean; readonly state: ReplayedRunState } {
  const runPaths = resolveRunPaths(stateDir, runId);
  if (!existsSync(runPaths.runDir)) {
    throw new Error(`Run '${runId}' does not exist at '${runPaths.runDir}'.`);
  }
  const lockHandle = acquireRunLock(runPaths.lockPath);
  try {
    repairJournalTail(runPaths.journalPath);
    const replay = replayJournal(runPaths.journalPath);
    if (replay.state.status === "completed") {
      if (hasResumeInput(resumeInput)) {
        throw new Error(`Run '${runId}' is already 'completed'; cannot apply resume inputs.`);
      }
      return { ready: hasPendingCappedCleanup(replay.state), state: replay.state };
    }
    if (replay.state.status !== "stopped") {
      if (hasResumeInput(resumeInput)) {
        throw new Error(
          `Run '${runId}' is '${replay.state.status}', not 'stopped'; resume inputs (--answer, --extend-limit, config overrides) apply only to stopped runs.`,
        );
      }
      return { ready: true, state: replay.state };
    }
    const res = applyStopResumptionInLock(runId, runPaths.journalPath, replay.state, resumeInput);
    return { ready: res.canResume, state: res.state };
  } finally {
    lockHandle.release();
  }
}

/**
 * Full end-to-end crash-resumable pipeline orchestrator (PR 9).
 *
 * Stages:
 *   intake -> issue -> preflight -> key -> build -> proof -> grade -> sweep ->
 *   integrity -> review (+ arbiter) -> pr -> ci_wait -> merge -> report
 */
export function buildReviewFixFeedback(fixCtx: FixContext): string {
  const lines: string[] = [`Address review round ${fixCtx.round} findings on ${fixCtx.headSha}.`];
  const findingById = new Map(fixCtx.reviewOutput.findings.map((f) => [f.id, f] as const));
  const formatLoc = (id: string): string => {
    const f = findingById.get(id);
    if (!f) return `[${id}]`;
    const loc = f.line !== null ? `${f.file}:${f.line}` : f.file;
    return `[${f.id}] (${f.severity}) ${loc}: ${f.summary}`;
  };

  const dispute = fixCtx.disputeResolution?.action === "fix" ? fixCtx.disputeResolution : undefined;
  const rulings = dispute?.rulings ?? [];
  const rulingById = new Map(rulings.map((r) => [r.findingId, r] as const));
  const mandatoryIds: string[] = [];
  const mandatoryIdSet = new Set<string>();
  for (const id of dispute?.fixFindingIds ?? []) {
    if (!mandatoryIdSet.has(id)) {
      mandatoryIdSet.add(id);
      mandatoryIds.push(id);
    }
  }
  const dismissedRulings = rulings.filter(
    (r) => !mandatoryIdSet.has(r.findingId) && (r.outcome === "dismissed" || r.outcome === "decided_for_builder"),
  );
  const downgradedRulings = rulings.filter(
    (r) => !mandatoryIdSet.has(r.findingId) && (r.outcome === "upheld" || r.outcome === "decided_for_reviewer"),
  );

  if (mandatoryIds.length > 0) {
    lines.push("", "Arbiter-upheld blockers (MUST FIX):");
    for (const id of mandatoryIds) {
      const r = rulingById.get(id);
      if (r) {
        const decisionSuffix = r.decision.trim() ? ` | Decision: ${r.decision.trim()}` : "";
        lines.push(`- ${formatLoc(id)} — Arbiter upheld — MUST FIX: ${r.reason.trim()}${decisionSuffix}`);
      } else {
        lines.push(`- ${formatLoc(id)} — Arbiter upheld — MUST FIX.`);
      }
    }
  }

  const agreedFixes = fixCtx.responses.filter((resp) => resp.action === "fix" && !mandatoryIdSet.has(resp.finding_id));
  if (agreedFixes.length > 0) {
    lines.push("", "Agreed findings to fix:");
    for (const resp of agreedFixes) {
      const note = resp.reason.trim() ? ` (planned fix: ${resp.reason.trim()})` : "";
      lines.push(`- ${formatLoc(resp.finding_id)}${note}`);
    }
  }

  if (downgradedRulings.length > 0) {
    lines.push("", "Arbiter-downgraded findings (non-mandatory — fix optional):");
    for (const r of downgradedRulings) {
      const decisionSuffix = r.decision.trim() ? ` | Decision: ${r.decision.trim()}` : "";
      lines.push(`- [${r.findingId}] Arbiter upheld but downgraded to non-mandatory (fix optional): ${r.reason.trim()}${decisionSuffix}`);
    }
  }

  if (dismissedRulings.length > 0) {
    lines.push("", "Arbiter-dismissed disputes (settled — no fix required unless needed for another fix):");
    for (const r of dismissedRulings) {
      const decisionSuffix = r.decision.trim() ? ` | Decision: ${r.decision.trim()}` : "";
      lines.push(`- [${r.findingId}] Arbiter dismissed (settled): ${r.reason.trim()}${decisionSuffix}`);
    }
  }

  if (fixCtx.generalRuleInstruction?.trim()) {
    lines.push("", fixCtx.generalRuleInstruction.trim());
  }

  if (fixCtx.earlierFindings && fixCtx.earlierFindings.length > 0) {
    lines.push("", "Findings from earlier review rounds (MUST STAY FIXED; do not regress any of them while fixing this round):");
    for (const { round, finding: f } of fixCtx.earlierFindings) {
      const loc = f.line !== null ? `${f.file}:${f.line}` : f.file;
      lines.push(`- round ${round} [${f.id}] (${f.severity}) ${loc}: ${f.summary}`);
    }
  }

  return lines.join("\n");
}

function buildPipelineContext(params: {
  readonly runId: string;
  readonly opts: PipelineOptions;
  readonly env: Record<string, string | undefined>;
  readonly stateDir: string;
  readonly runPaths: ReturnType<typeof resolveRunPaths>;
  readonly replayState: ReplayedRunState;
  readonly priorStoppedBeforeResume?: ReplayedRunState["runStopped"];
  readonly driverOpts: DriverOptions;
  readonly cliLockPath: string;
  readonly warnWindowMs: number;
  readonly setOwnedClient: (client: McpClient | undefined) => void;
}): { readonly ctx: PipelineContext; readonly startupConfigError?: Error } {
  const { runId, opts, env, stateDir, runPaths, replayState, priorStoppedBeforeResume, driverOpts, cliLockPath, warnWindowMs, setOwnedClient } = params;
  let lockedRepo = false;
  let appTokenProvider: GitHubAppTokenProvider | undefined;
  let startupConfigError: Error | undefined;
  try {
    const driverConfig = loadDriverConfig(env);
    const repoForLock = replayState.repoSlug?.trim() || "";
    lockedRepo = repoForLock ? isRepoLocked(driverConfig, repoForLock) : false;
    if (lockedRepo) {
      appTokenProvider = new DriverGitHubAppTokenProvider({ app: driverConfig.githubApp });
    }
  } catch (err) {
    if (err instanceof DriverConfigError || err instanceof GitHubAppAuthError) {
      startupConfigError = err;
    } else {
      throw err;
    }
  }

  const issueFiler = opts.issueFiler ?? new GhIssueFiler();
  const prClient = opts.prClient ?? new GhPrClient(appTokenProvider ? { appTokenProvider } : undefined);
  const mergeRunner =
    opts.mergeRunner ??
    new GateMergeRunner({
      prClient,
      gatePath: opts.gatePath,
      ...(lockedRepo ? { locked: true, appTokenProvider } : {}),
    });
  const pushBranch = opts.pushBranch ?? defaultPushBranch;
  const buildRunner = opts.buildRunner ?? runDefaultT3Build;
  const fixRunner = opts.fixRunner ?? runDefaultT3Fix;
  const proofRunner = opts.proofRunner ?? defaultProofRunner;
  const sweepRunner = opts.sweepRunner ?? defaultSweepRunner;
  const integrityScanner = opts.integrityScanner ?? makeDefaultIntegrityScanner(opts.scanPath, env);
  const effectiveGateRecorder: GateRecorder | undefined =
    opts.gateRecorder ?? (opts.mergeRunner ? undefined : new ShellGateRecorder({ gatePath: opts.gatePath, env }));
  const fetchBase = opts.fetchBase ?? fetchOriginBaseBranch;
  const state = (): ReplayedRunState => replayJournal(runPaths.journalPath).state;

  const checkpoint = async (point: PipelineCheckpoint): Promise<void> => {
    if (!opts.onCheckpoint) return;
    try { await opts.onCheckpoint(point); } catch (err) { throw new CheckpointCrashError(point, err); }
  };

  const append = <T extends JournalEventType>(type: T, stage: JournalStage, transitionId: string, payload: JournalEventPayloadMap[T]): void => {
    appendJournalEvent(runPaths.journalPath, { runId, type, stage, transitionId, payload });
  };

  const emitReportMarker = (status: ReplayedRunState["status"]): void => {
    const report = buildRunReportFromState(state(), runPaths.runDir);
    append("report_emitted", "report", `${runId}:report:${status}`, { status, reportSha256: hashRunReport(report) });
  };

  const stopRun = (
    stage: JournalStage, stopReason: string, question: string, extra: Partial<Omit<RunStoppedPayload, "stopReason" | "question">> = {},
  ): ReplayedRunState => {
    const current = state();
    append("run_stopped", stage, `${runId}:${stage}:stopped:${stopReason}`, {
      stopReason, question, prNumber: current.pr?.number, prUrl: current.pr?.url, headSha: current.headSha || undefined, ...extra,
    });
    emitReportMarker("stopped");
    return state();
  };

  const stopCycle = (
    stage: JournalStage, stopReason: string, question: string, extra?: Partial<Omit<RunStoppedPayload, "stopReason" | "question">>,
  ): { readonly ok: false; readonly stoppedState: ReplayedRunState } => ({ ok: false, stoppedState: stopRun(stage, stopReason, question, extra) });

  let activeClient: McpToolCaller | undefined;
  let activeTokenClaims: TokenClaims | undefined;
  let cachedPreflight: PreflightResult | undefined;

  const verifyPinnedLockOnDisk = (currentState: ReplayedRunState): void => {
    if (!currentState.completedStages.includes("preflight")) return;
    const effectiveLockPath = existsSync(runPaths.lockSnapshotPath) ? runPaths.lockSnapshotPath : (currentState.lockPath ?? cliLockPath);
    let raw: ReturnType<typeof readLockFileRaw>;
    try { raw = readLockFileRaw(effectiveLockPath); } catch (err) {
      throw new PipelineInvariantError(`Failed to read lock file (${effectiveLockPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!matchesPinnedLockDigest(currentState.lockSha256, raw.lockSha256)) {
      throw new PipelineInvariantError(`Lock file digest changed since preflight: expected ${currentState.lockSha256}, observed ${raw.lockSha256}.`);
    }
  };

  const ensureMcp = async (stage: JournalStage): Promise<{ client: McpToolCaller; preflight: PreflightResult; baseLock?: LockFile }> => {
    if (!activeClient) {
      const conn = await openMcpClient(driverOpts, stateDir, env);
      setOwnedClient(conn.owned);
      activeTokenClaims = conn.tokenClaims;
      activeClient = wrapClientWithPerRpcTokenExpiryGuard(conn.client, activeTokenClaims, () => opts.nowMs ?? Date.now(), warnWindowMs);
    }
    const currentState = state();
    syncResumeTokenMetadata(activeTokenClaims, currentState, opts.nowMs ?? Date.now(), warnWindowMs, append, stage);
    if (!cachedPreflight) {
      const snapshotOnDisk = existsSync(runPaths.lockSnapshotPath);
      const effectiveLockPath = snapshotOnDisk ? runPaths.lockSnapshotPath : (currentState.lockPath ?? cliLockPath);
      let isV2LockOnDisk = false;
      try {
        const peek = readLockFileRaw(effectiveLockPath);
        isV2LockOnDisk = isRecord(peek.parsed) && peek.parsed.version === 2;
      } catch {
        isV2LockOnDisk = false;
      }
      const pf = await runPreflight({
        lockPath: effectiveLockPath, stateDir, t3Home: driverOpts.t3Home, mcpUrl: driverOpts.mcpUrl, token: driverOpts.token,
        tokenClaims: activeTokenClaims ?? driverOpts.tokenClaims, client: activeClient, env, nowMs: opts.nowMs,
        tokenWarnWindowMs: warnWindowMs, fetchImpl: opts.fetchImpl,
        fromRunSnapshot: snapshotOnDisk,
        skipLockCapabilityValidation: isV2LockOnDisk,
      });
      if (!pf.ok) {
        if (pf.stopError) throw pf.stopError;
        if (pf.errors.some((e) => e.startsWith("Failed to read lock file"))) {
          throw new PipelineInvariantError(`Resume preflight refused execution: ${pf.errors.join("; ")}`);
        }
        throw new Error(`Resume preflight refused execution: ${pf.errors.join("; ")}`);
      }
      if (!matchesPinnedLockDigest(currentState.lockSha256, pf.lockSha256)) {
        throw new PipelineInvariantError(`Lock file digest changed since preflight: expected ${currentState.lockSha256}, observed ${pf.lockSha256 ?? "none"}.`);
      }
      const refreshedState = state();
      const tokenWarnKey = pf.tokenSid && pf.tokenExpiresAt ? `${pf.tokenSid}:${pf.tokenExpiresAt}` : undefined;
      const alreadyWarnedForToken = tokenWarnKey ? (refreshedState.recordedTokenWarningKeys ?? []).includes(tokenWarnKey) : false;
      const newWarnings = alreadyWarnedForToken ? [] : pf.warnings.filter((w) => !refreshedState.warnings.includes(w));
      if (newWarnings.length > 0) {
        append("token_warning_recorded", stage, `${runId}:preflight-resume-warning`, {
          tokenSid: pf.tokenSid || undefined, tokenExpiresAt: pf.tokenExpiresAt || undefined, warnings: newWarnings,
        });
      }
      if (pf.lock && isDynamicLock(pf.lock)) {
        // 1. Idempotently reconcile any pending verified CAS promotion or missing prepared thread binding.
        if (refreshedState.repoRoot) {
          await reconcilePendingWriteAttempts({
            runId,
            journalPath: runPaths.journalPath,
            repoRoot: refreshedState.repoRoot,
            projectId: refreshedState.projectId,
            client: activeClient,
          });
        }
        // 2. Validate ONLY non-finished slots via t3_validate_assignment (triggering resolve_remaining on replaceable refusals).
        const afterReconcile = state();
        const nonFinished = nonFinishedSlotsForState(afterReconcile);
        if (nonFinished.length > 0) {
          await validateAndReassignSlots({
            runId,
            stage,
            journalPath: runPaths.journalPath,
            client: activeClient,
            baseLock: pf.lock,
            slots: nonFinished,
          });
        }
      }
      cachedPreflight = pf;
      await reconcileAllPendingCappedCheckers(activeClient, runPaths.journalPath, runId);
    } else {
      verifyPinnedLockOnDisk(currentState);
    }
    const latestState = state();
    const effectivePreflight: PreflightResult = cachedPreflight.lock && isDynamicLock(cachedPreflight.lock)
      ? { ...cachedPreflight, lock: effectiveLockForState(cachedPreflight.lock, latestState) }
      : cachedPreflight;
    return { client: activeClient, preflight: effectivePreflight, baseLock: cachedPreflight.lock };
  };

  const inStage = async <T>(stage: JournalStage, fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (err) {
      if (err instanceof CheckpointCrashError || err instanceof PipelineInvariantError || err instanceof ReviewFixVerificationStoppedError || err instanceof StageScopedError) {
        throw err;
      }
      throw new StageScopedError(stage, err);
    }
  };

  const executeDurableFix = async (p: DurableFixParams): Promise<{ readonly newHeadSha: string; readonly claims?: ReadonlyArray<string>; readonly unchanged?: boolean }> => {
    const current = state();
    const repoRoot = current.repoRoot!;
    const baseSha = p.baseShaOverride ?? current.baseSha!;
    const { client, preflight } = await ensureMcp(p.stage);
    const lock = preflight.lock!;
    const freshState = state();
    const builderThreadId = effectiveThread(freshState, "builder", lock)?.threadId ?? freshState.build?.threadId;
    const clientRequestId = p.existingPending?.clientRequestId ?? p.clientRequestIdOverride ?? `fullsend:${runId}:fix:${p.stage}:${p.attempt}:${p.headSha}`;
    // A resumed pending fix keeps the role it started on (no fixRole: written before fix_builder, so the builder);
    // a new one picks fix_builder when asked and the lock has it.
    const wantsFixBuilder = p.existingPending ? p.existingPending.fixRole === "fix_builder" : p.useFixBuilder;
    const fixBuilder = wantsFixBuilder ? effectiveAssignment(freshState, "fix_builder", lock) : undefined;
    const fixRole: FixTurnRole = fixBuilder ? "fix_builder" : "builder";
    const fixModel = fixBuilder ?? effectiveAssignment(freshState, "builder", lock) ?? lock.roles.builder;

    const existingWorktreePath = p.existingPending?.worktreePath ?? freshState.build?.worktreePath;
    if (!p.existingPending) {
      append("pending_fix_started", p.stage, `${runId}:fix:${p.stage}:${p.attempt}:start`, {
        stage: p.stage, attempt: p.attempt, headSha: p.headSha, branch: p.branch, clientRequestId,
        feedback: p.feedback, failedRuleIds: p.failedRuleIds, failingChecks: p.failingChecks,
        threadId: fixBuilder ? undefined : builderThreadId || undefined,
        worktreePath: existingWorktreePath || undefined,
        fixRole, provider: fixModel.provider, model: fixModel.model,
      });
    }

    const fixNoOutputResumptions = current.stopResumptions.filter(
      (r) => r.stopReason === "builder_no_output" && r.stage === p.stage && r.recordedSeq >= (p.existingPending?.startedSeq ?? 0),
    );
    const fixBuilderNoOutputResumptions = fixNoOutputResumptions.length;
    const latestFixNoOutputResume = fixNoOutputResumptions.at(-1);
    const fixResumedFromBuilderNoOutput =
      latestFixNoOutputResume !== undefined && (p.existingPending?.lastProgressSeq ?? 0) < latestFixNoOutputResume.recordedSeq;
    // A fix_builder turn resumed after builder_no_output relaunches fresh rather than falling back to the builder's thread.
    const resumeThreadId = fixResumedFromBuilderNoOutput ? (fixBuilder ? undefined : builderThreadId) : p.existingPending?.threadId;

    const ownerClarifications = current.stopResumptions.flatMap((r) => (r.answer ? [r.answer] : []));
    const fixed = await fixRunner({
      runId, runDir: runPaths.runDir, journalPath: runPaths.journalPath,
      stage: p.stage, attempt: p.attempt, repoRoot, baseSha, baseBranch: p.baseBranch, headSha: p.headSha,
      branch: p.branch, projectId: current.projectId, capabilities: preflight.capabilities, runtimeMode: "full-access",
      builderThreadId, clientRequestId,
      existingThreadId: resumeThreadId,
      existingThreadRunId: fixResumedFromBuilderNoOutput ? undefined : p.existingPending?.threadRunId,
      existingWorktreePath,
      existingRecoveryPhase: fixResumedFromBuilderNoOutput ? undefined : p.existingPending?.recoveryPhase,
      existingFirstThreadId: fixResumedFromBuilderNoOutput ? undefined : p.existingPending?.firstThreadId,
      existingFirstError: fixResumedFromBuilderNoOutput ? undefined : p.existingPending?.firstError,
      ...(fixBuilderNoOutputResumptions > 0 ? { resumedCycle: fixBuilderNoOutputResumptions } : {}),
      ...(current.keyStage?.lockedSpec ? { lockedKeySpec: current.keyStage.lockedSpec } : {}),
      ...(opts.waitPollTimeoutMs !== undefined ? { waitPollTimeoutMs: opts.waitPollTimeoutMs } : {}),
      onDispatched: ({ threadId, threadRunId, worktreePath, recoveryPhase, firstThreadId, firstError }) => {
        append("pending_fix_progress", p.stage, `${runId}:fix:${p.stage}:${p.attempt}:progress`, {
          clientRequestId, threadId, threadRunId: threadRunId || undefined,
          worktreePath: worktreePath || undefined,
          recoveryPhase,
          firstThreadId: firstThreadId || undefined, firstError: firstError || undefined,
        });
      },
      feedback: p.feedback,
      ...(p.failedRuleIds ? { failedRuleIds: p.failedRuleIds } : {}),
      ...(p.findings ? { findings: p.findings } : {}),
      ...(p.failingChecks ? { failingChecks: p.failingChecks } : {}),
      requestPath: runPaths.requestPath,
      ...(ownerClarifications.length > 0 ? { ownerClarifications } : {}),
      ...(fixBuilder ? { fixBuilder } : {}),
      client, lock,
    });

    if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === p.headSha) {
      if (p.allowUnchangedHeadReturn) return { newHeadSha: p.headSha, unchanged: true };
      throw new Error(`Fix runner for ${p.stage} must advance headSha from '${p.headSha}'.`);
    }

    // The builder's thread stays the builder's: a fix_builder thread never becomes the thread later turns queue on.
    const effectiveBuilderThreadId = fixBuilder ? builderThreadId : (fixed.threadId ?? builderThreadId);
    const effectiveWorktreePath = fixed.worktreePath ?? existingWorktreePath;
    append("pending_fix_completed", p.stage, `${runId}:fix:${p.stage}:${p.attempt}:done`, {
      clientRequestId, previousHeadSha: p.headSha, newHeadSha: fixed.headSha, claims: fixed.claims, gradeRunner: fixed.gradeRunner,
      fixRole, provider: fixModel.provider, model: fixModel.model, threadId: fixed.threadId || undefined,
      worktreePath: effectiveWorktreePath || undefined,
    });
    append("build_completed", "build", `${runId}:build:fix-${p.stage}-${p.attempt}`, {
      headSha: fixed.headSha, branch: p.branch, baseBranch: p.baseBranch,
      threadId: effectiveBuilderThreadId || undefined,
      worktreePath: effectiveWorktreePath || undefined,
      claims: fixed.claims, gradeRunner: fixed.gradeRunner,
    });
    return { newHeadSha: fixed.headSha, claims: fixed.claims };
  };

  const ctx: PipelineContext = {
    runId, opts, env, lockedRepo, stateDir, runPaths, issueFiler, prClient, mergeRunner, pushBranch,
    buildRunner, fixRunner, proofRunner, sweepRunner, integrityScanner, effectiveGateRecorder,
    ...(opts.correctionRunner ? { correctionRunner: opts.correctionRunner } : {}),
    fetchBase, cliLockPath, driverOpts, warnWindowMs,
    ciPollIntervalMs: opts.ciPollIntervalMs ?? 10_000,
    ciTimeoutMs: opts.ciTimeoutMs ?? 1_800_000,
    emptyChecksGraceMs: opts.emptyChecksGraceMs ?? DEFAULT_EMPTY_CHECKS_GRACE_MS,
    clockNow: opts.nowMsFn ?? (() => Date.now()),
    sleepMs: opts.sleepMsFn ?? ((ms: number) => Bun.sleep(ms)),
    mergeMethod: opts.mergeMethod ?? "merge",
    maxProofFixRounds: (opts.maxProofFixRounds ?? 3) + (replayState.extraLimits.proof ?? 0),
    maxGradeFixRounds: (opts.maxGradeFixRounds ?? 3) + (replayState.extraLimits.grade ?? 0),
    maxSweepFixRounds: (opts.maxSweepFixRounds ?? 2) + (replayState.extraLimits.sweep ?? 0),
    maxIntegrityFixRounds: (opts.maxIntegrityFixRounds ?? 2) + (replayState.extraLimits.integrity ?? 0),
    maxCiFixRounds: (opts.maxCiFixRounds ?? 2) + (replayState.extraLimits.ci_wait ?? 0),
    effectiveProofCommands: opts.proofCommands ?? replayState.proofCommands ?? [],
    priorStoppedBeforeResume,
    baseBranch: opts.baseBranch?.trim() || replayState.baseBranch || "main",
    headSha: replayState.headSha ?? "",
    branch: replayState.branch ?? "",
    claims: replayState.build?.claims,
    setCachedPreflight: (pf) => { cachedPreflight = pf; },
    state, append, checkpoint, emitReportMarker, stopRun, stopCycle, ensureMcp, verifyPinnedLockOnDisk, inStage, executeDurableFix,
    runVerificationCycle: (h, b, bb, c) => runVerificationCycle(ctx, h, b, bb, c),
    runReviewForHead: (h, b, bb, c) => runReviewForHead(ctx, h, b, bb, c),
    runPrStage: (h, b, bb) => runPrStage(ctx, h, b, bb),
  };
  return { ctx, startupConfigError };
}

const PIPELINE_STAGES: ReadonlyArray<PipelineStage> = [
  earlyStages, verifyStage, reviewStage, prStage, ciMergeStage, correctionStage, reportStage,
];

export async function runPipeline(runId: string, opts: PipelineOptions = {}): Promise<ReplayedRunState> {
  const env = opts.env ?? process.env;
  const stateDir = resolveStateDir(opts.stateDir, env);
  const runPaths = resolveRunPaths(stateDir, runId);
  const cliLockPath = opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath();
  const warnWindowMs = opts.tokenWarnWindowMs ?? DEFAULT_TOKEN_WARN_WINDOW_MS;

  if (!existsSync(runPaths.runDir)) {
    throw new Error(`Run '${runId}' does not exist at '${runPaths.runDir}'.`);
  }

  // D7: every `started` must be followed by a terminal report on every exit path, including errors
  // thrown while the run is still being set up (lock, journal repair/replay, context). `fullsend start`
  // (foreground) and the detached worker run after `started` was already sent; a resume that sends its
  // own `started` (sendStartedOnProceed) counts only once that report has gone out, so a resume that
  // never proceeds stays silent.
  const reportCtl: {
    startedEmitted: boolean;
    terminalSent: boolean;
    reporter?: RunReporter;
    originThreadId?: string;
    stage?: JournalStage;
  } = { startedEmitted: opts.sendStartedOnProceed !== true, terminalSent: false };
  const reportUnhandledError = async (err: unknown): Promise<void> => {
    if (!reportCtl.startedEmitted || reportCtl.terminalSent) return;
    reportCtl.terminalSent = true;
    try {
      let { reporter, originThreadId, stage } = reportCtl;
      if (!reporter || !originThreadId) {
        const state = replayJournal(runPaths.journalPath).state;
        // A completed run (e.g. a cleanup-only worker) never had `started` sent; child runs never report.
        if (state.status === "completed" || state.splitParent || !state.originThreadId) return;
        originThreadId = state.originThreadId;
        stage = state.currentStage;
        const effectiveMcpUrl = opts.mcpUrl?.trim() || state.mcpUrl || env.FULLSEND_MCP_URL?.trim();
        reporter = createRunReporter({
          driverOpts: { ...opts, ...(effectiveMcpUrl ? { mcpUrl: effectiveMcpUrl } : {}) },
          stateDir,
          env,
          runId,
          journalPath: runPaths.journalPath,
          clock: opts.reportClock,
          timeoutMs: opts.reportTimeoutMs,
          seenReasons: opts.reportSeenReasons,
          openClient: opts.reportOpenClient,
        });
      }
      await reporter.report(
        { status: "stopped", runId, originThreadId, question: formatCrashQuestion(runId, err) },
        stage,
      );
    } catch {
      // Reporting is best effort and must never mask the original error.
    }
  };

  let lockHandle: ReturnType<typeof acquireRunLock>;
  try {
    lockHandle = acquireRunLock(runPaths.lockPath);
  } catch (err) {
    await reportUnhandledError(err);
    throw err;
  }
  let ownedClient: McpClient | undefined;
  try {
    repairJournalTail(runPaths.journalPath);
    let replay = replayJournal(runPaths.journalPath);
    if (replay.state.status === "completed") {
      if (hasResumeInput(opts.resumeInput)) {
        throw new Error(`Run '${runId}' is already 'completed'; cannot apply resume inputs.`);
      }
      if (hasPendingCappedCleanup(replay.state)) {
        const effectiveMcpUrl = opts.mcpUrl?.trim() || replay.state.mcpUrl || env.FULLSEND_MCP_URL?.trim();
        const conn = await openMcpClient({ ...opts, ...(effectiveMcpUrl ? { mcpUrl: effectiveMcpUrl } : {}) }, stateDir, env);
        ownedClient = conn.owned;
        const guardedClient = wrapClientWithPerRpcTokenExpiryGuard(conn.client, conn.tokenClaims, () => opts.nowMs ?? Date.now(), warnWindowMs);
        await reconcileAllPendingCappedCheckers(guardedClient, runPaths.journalPath, runId);
        replay = replayJournal(runPaths.journalPath);
      }
      if (replay.state.reportEmitted?.status !== "completed") {
        const finalReport = buildRunReportFromState(replay.state, runPaths.runDir);
        appendJournalEvent(runPaths.journalPath, {
          runId, type: "report_emitted", stage: "report", transitionId: `${runId}:report:completed`,
          payload: { status: "completed", reportSha256: hashRunReport(finalReport) },
        });
        replay = replayJournal(runPaths.journalPath);
      }
      return replay.state;
    }

    const priorStoppedBeforeResume = replay.state.runStopped;
    if (replay.state.status === "stopped") {
      const resumed = applyStopResumptionInLock(runId, runPaths.journalPath, replay.state, opts.resumeInput);
      if (!resumed.canResume) return resumed.state;
      replay = replayJournal(runPaths.journalPath);
    } else if (hasResumeInput(opts.resumeInput)) {
      throw new Error(`Run '${runId}' is '${replay.state.status}', not 'stopped'; resume inputs (--answer, --extend-limit, config overrides) apply only to stopped runs.`);
    }

    const effectiveMcpUrl = opts.mcpUrl?.trim() || replay.state.mcpUrl || env.FULLSEND_MCP_URL?.trim();
    const driverOpts: DriverOptions = { ...opts, ...(effectiveMcpUrl ? { mcpUrl: effectiveMcpUrl } : {}) };
    const { ctx, startupConfigError } = buildPipelineContext({
      runId, opts, env, stateDir, runPaths, replayState: replay.state, priorStoppedBeforeResume,
      driverOpts, cliLockPath, warnWindowMs, setOwnedClient: (c) => { ownedClient = c; },
    });

    const originThreadId = replay.state.splitParent ? undefined : replay.state.originThreadId;
    const reporter: RunReporter | undefined = originThreadId
      ? createRunReporter({
          driverOpts,
          stateDir,
          env,
          runId,
          journalPath: runPaths.journalPath,
          clock: opts.reportClock,
          timeoutMs: opts.reportTimeoutMs,
          seenReasons: opts.reportSeenReasons,
          openClient: opts.reportOpenClient,
        })
      : undefined;

    if (reporter && originThreadId) {
      reportCtl.reporter = reporter;
      reportCtl.originThreadId = originThreadId;
      reportCtl.stage = replay.state.currentStage;
    }

    if (reporter && originThreadId && opts.sendStartedOnProceed) {
      reportCtl.startedEmitted = true;
      await reporter.report({ status: "started", runId, originThreadId }, replay.state.currentStage);
    }

    let heartbeat: RunHeartbeatHandle | undefined;

    const sendTerminalReport = async (finalState: ReplayedRunState): Promise<ReplayedRunState> => {
      heartbeat?.stop();
      if (reporter && originThreadId && !reportCtl.terminalSent) {
        reportCtl.terminalSent = true;
        if (finalState.status === "completed") {
          await reporter.report({ status: "completed", runId, originThreadId }, finalState.currentStage);
        } else if (finalState.status === "stopped") {
          const question = finalState.runStopped?.question ?? finalState.lastError ?? "Run stopped.";
          await reporter.report({ status: "stopped", runId, originThreadId, question }, finalState.currentStage);
        }
      }
      return finalState;
    };

    const sendCrashReport = async (err: unknown): Promise<void> => {
      heartbeat?.stop();
      if (reporter && originThreadId && !reportCtl.terminalSent) {
        reportCtl.terminalSent = true;
        await reporter.report(
          { status: "stopped", runId, originThreadId, question: formatCrashQuestion(runId, err) },
          replay.state.currentStage,
        );
      }
    };

    try {
      writeWorkerMeta(runPaths.workerMetaPath, { pid: process.pid, startedAt: new Date().toISOString() });
      ctx.append("worker_started", replay.state.currentStage, `${runId}:worker:${process.pid}`, { pid: process.pid });

      if (reporter && originThreadId) {
        heartbeat = startRunHeartbeat({
          reporter,
          runId,
          originThreadId,
          clock: opts.reportClock,
          intervalMs: opts.heartbeatIntervalMs,
        });
      }

      try {
        if (startupConfigError) {
          throw startupConfigError;
        }
        for (const stage of PIPELINE_STAGES) {
          const terminal = await stage.run(ctx);
          if (terminal) return await sendTerminalReport(terminal);
        }
        return await sendTerminalReport(ctx.state());
      } catch (err) {
        if (err instanceof CheckpointCrashError) {
          await sendCrashReport(err.causeError);
          throw err.causeError;
        }
        if (err instanceof PipelineInvariantError) {
          await sendCrashReport(err);
          throw err;
        }
        const stage = err instanceof StageScopedError ? err.stage : "intake";
        const cause = err instanceof StageScopedError ? err.causeError : err;
        const outcome = errorToStop(stage, runId, cause, {
          runDir: runPaths.runDir,
          nextSeq: () => { try { return ctx.state().lastSeq + 1; } catch { return Date.now(); } },
          writeAtomic: writeFileAtomic,
        });
        const keptHarness =
          outcome.stage === "key"
            ? Object.values(ctx.state().checkers)
                .filter(
                  (c) =>
                    c.clientRequestId.includes(":key:harness:") &&
                    (c.status === "started" || (c.status === "prepared" && c.launchDispatched === true)) &&
                    !c.cleanedUp &&
                    (!outcome.extra?.threadId || c.threadId !== outcome.extra.threadId),
                )
                .map((c) => c.clientRequestId)
            : [];
        const extra =
          keptHarness.length > 0
            ? { ...(outcome.extra ?? {}), pendingHarnessCheckers: keptHarness }
            : outcome.extra;
        return await sendTerminalReport(ctx.stopRun(outcome.stage, outcome.stopReason, outcome.question, extra));
      }
    } catch (err) {
      await sendCrashReport(err);
      throw err;
    } finally {
      heartbeat?.stop();
    }
  } catch (err) {
    // Setup errors (journal repair/replay, context) escape before the inner crash catch.
    await reportUnhandledError(err);
    throw err;
  } finally {
    if (ownedClient) await ownedClient.close();
    lockHandle.release();
  }
}
