import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assembleBrief,
  buildBuilderIntegrityRubricSection,
  buildLockedEntryPointBuilderSection,
  buildOwnerClarificationsSection,
  SHARED_RUNNER_PROTOCOL_SNIPPET,
  writeSharedContractBrief,
} from "./brief.ts";
import {
  CheckerCapCleanupError,
  CheckerNoOutputError,
  CheckerRunawayError,
  createIsolatedCheckout,
  reconcileAllPendingCappedCheckers,
  runChecker,
} from "./checker.ts";
import {
  createAndVerifyIssue,
  type DriverOptions,
  openMcpClient,
  resolveProjectIdForRepo,
} from "./driver.ts";
import {
  assertCommitLockedGradeResult,
  formatEffectiveRunnerCommand,
  GradeOracleDisagreementError,
  type Grader,
  type GradeRequest,
  type GradeResult,
  KeytoolGrader,
  mergeRawCasesWithPython,
  type OracleDisagreementReport,
  type OracleSpec,
  verifyRunnerShimOnCommit,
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
  applyCategoryGeneralRulePolicy,
  computeCategoryStateBeforeSeq,
  type GradeConfigRecord,
  type IntegrityRunRecord,
  type JournalEventType,
  type JournalStage,
  type LockedKeySpecRecord,
  parseJournalFile,
  type PendingFixRecord,
  PipelineInvariantError,
  receiptScopeKey,
  repairJournalTail,
  replayJournal,
  type ReplayedRunState,
  resolveGitTopLevel,
  resolveRunPaths,
  resolveStateDir,
  sha256Bytes,
  type SweepConfigRecord,
  writeFileAtomic,
  writeWorkerMeta,
} from "./journal.ts";
import {
  DEFAULT_REVIEWER_MAX_ROUNDS,
  defaultLockPath,
  type LockFile,
  matchesPinnedLockDigest,
  readLockFileRaw,
} from "./lock.ts";
import {
  assertPullRequestIdentity,
  buildPullRequestBody,
  DEFAULT_EMPTY_CHECKS_GRACE_MS,
  defaultGatePath,
  fetchOriginBaseBranch,
  formatPullRequestTitle,
  type GateCheckItem,
  GateMergeRunner,
  GhPrClient,
  GitHubApiError,
  MergeBaseFetchRequiredError,
  MergeBaseUpdateRequiredError,
  MergeChecksNotReadyError,
  type MergeMethod,
  MergeOwnerActionError,
  MergePrecheckRefusedError,
  type MergeRunner,
  PR_READY_MERGE_STATES,
  type PrClient,
  prMatchesIdentity,
  type PullRequestInfo,
  type RepoChecksPolicy,
  resolveEffectiveDiffBase,
  runIdPrMarker,
} from "./pr.ts";
import { checkTokenExpiry, DEFAULT_TOKEN_WARN_WINDOW_MS, type PreflightResult, runPreflight } from "./preflight.ts";
import { buildRunReportFromState, hashRunReport } from "./report.ts";
import {
  BUILDER_GRADE_RUNNER_SCHEMA,
  buildGeneralRuleBuilderInstruction,
  CATEGORY_GENERAL_RULE_THRESHOLD,
  composeBuilderGradeRunner,
  formatRunnerCommandForKeytool,
  FULL_SHA_RE,
  getIntegrityJudgeOutputSchema,
  type IntegrityRule,
  normalizeRuleIds,
  type PublicFixtureCase,
  type ReviewerFinding,
  type RunnerDescriptor,
  validateIntegrityJudgeOutput,
} from "./schemas.ts";
import {
  assertReplayedKeyStageValid,
  type BuilderReplyProvider,
  drawSeededInputCasesFromCommand,
  type FixContext,
  inferOracleLanguageFromPath,
  type KeyOracleSpec,
  repairOracleAuthorsForDisagreements,
  resolveOracleDisagreementsWithArbiter,
  runKeyStage,
  runReviewLoop,
} from "./stages.ts";
import {
  getFileModeOctal,
  launchGuardedThread,
  type McpClient,
  type McpToolCaller,
  type OrchestratorCapabilities,
  ThreadStalledError,
  type TokenClaims,
  TokenExpiredError,
  waitWithStallDetection,
} from "./t3.ts";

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

export type BuilderRecoveryPhase = "initial" | "repair" | "retry";

export interface BuilderProgressUpdate {
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly recoveryPhase?: BuilderRecoveryPhase;
  readonly firstThreadId?: string;
  readonly firstError?: string;
}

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
}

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

export interface BuildOutput {
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly claims?: ReadonlyArray<string>;
  readonly gradeRunner?: RunnerDescriptor;
}

export type BuildRunner = (ctx: BuildContext) => Promise<BuildOutput> | BuildOutput;

export interface PipelineFixContext {
  readonly runId: string;
  readonly stage: "proof" | "grade" | "sweep" | "integrity" | "review" | "ci_wait" | "merge";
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
}

export interface PipelineFixOutput {
  readonly headSha: string;
  readonly threadId?: string;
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

export interface ProofOutput {
  readonly passed: boolean;
  readonly commands: ReadonlyArray<string>;
  readonly summary: string;
  readonly failureReason?: string;
  readonly needsConfig?: boolean;
}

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

export interface SweepOutput {
  readonly status: "passed" | "failed" | "skipped";
  readonly reason: string;
  readonly contractPath?: string;
  readonly groups?: ReadonlyArray<string>;
  readonly unexplainedGroups?: ReadonlyArray<string>;
  readonly needsAdapter?: boolean;
}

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

function extractDispatchedIntegrityFlagIds(
  briefBytes: Buffer,
  requestBytes: Buffer,
): ReadonlyArray<string> | null {
  if (
    briefBytes.byteLength < requestBytes.byteLength ||
    !briefBytes.subarray(0, requestBytes.byteLength).equals(requestBytes)
  ) {
    return null;
  }
  const suffixText = briefBytes.subarray(requestBytes.byteLength).toString("utf8");
  const claimsMarker = "\n## Builder's claims:";
  const claimsIdx = suffixText.indexOf(claimsMarker);
  const beforeClaims = claimsIdx === -1 ? suffixText : suffixText.slice(0, claimsIdx);
  const scanHeaderIdx = beforeClaims.indexOf("### Finding / Scan Context");
  if (scanHeaderIdx === -1) return null;
  const afterScanHeader = beforeClaims.slice(scanHeaderIdx);
  const earlierIdx = afterScanHeader.indexOf("\nEarlier rulings");
  const instructionsIdx = afterScanHeader.indexOf("\nInstructions:");
  const cutoff =
    earlierIdx !== -1 && (instructionsIdx === -1 || earlierIdx < instructionsIdx)
      ? earlierIdx
      : instructionsIdx;
  const scanSection = cutoff === -1 ? afterScanHeader : afterScanHeader.slice(0, cutoff);
  const ids: string[] = [];
  for (const line of scanSection.split("\n")) {
    const m = line.match(/^- \[([^\]]+)\]\s/u);
    if (m?.[1]) ids.push(m[1]);
  }
  return ids.length > 0 ? ids : null;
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

function baseIntegrityFlagId(flagId: string): string {
  return flagId.replace(/-\d+$/u, "");
}

export function computeIntegrityFlagContentHash(baseSha: string, flag: IntegrityScanFlag): string {
  if (typeof flag.contentHash === "string" && flag.contentHash.trim().length > 0) {
    return flag.contentHash.trim();
  }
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

interface CachedIntegrityKeepRuling {
  readonly flagId: string;
  readonly ruling: "KEEP";
  readonly rule?: IntegrityRule;
  readonly category?: string;
  readonly reason: string;
  readonly contentHash: string;
  readonly judgeModel?: string;
}

function buildIntegrityKeepCache(
  integrityRuns: ReadonlyArray<IntegrityRunRecord>,
  baseSha: string,
  expectedJudgeModel: string,
): Map<string, CachedIntegrityKeepRuling> {
  const byExactHash = new Map<string, CachedIntegrityKeepRuling>();
  const evictBaseId = (baseId: string): void => {
    for (const [k, v] of byExactHash.entries()) {
      if (baseIntegrityFlagId(v.flagId) === baseId) byExactHash.delete(k);
    }
  };
  for (const run of integrityRuns) {
    if (run.judgeModel && run.judgeModel !== expectedJudgeModel) continue;
    if (run.baseSha && run.baseSha !== baseSha) continue;
    const blockedBaseIds = new Set<string>();
    for (const r of run.rulings) {
      if (r.ruling !== "KEEP" || r.downgradedToNit === true) {
        blockedBaseIds.add(baseIntegrityFlagId(r.flagId));
      }
    }
    for (const b of blockedBaseIds) {
      evictBaseId(b);
    }
    for (const r of run.rulings) {
      if (r.ruling !== "KEEP" || r.downgradedToNit === true) continue;
      if (!r.contentHash) continue;
      if (blockedBaseIds.has(baseIntegrityFlagId(r.flagId))) continue;
      byExactHash.set(`${r.flagId}:${r.contentHash}`, {
        flagId: r.flagId,
        ruling: "KEEP",
        ...(r.rule ? { rule: r.rule } : {}),
        ...(r.category ? { category: r.category } : {}),
        reason: r.reason,
        contentHash: r.contentHash,
        ...(run.judgeModel ? { judgeModel: run.judgeModel } : {}),
      });
    }
  }
  return byExactHash;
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
  readonly lock: LockFile;
  readonly state: ReplayedRunState;
}

export interface GateRecorder {
  recordAll(ctx: GateRecordContext): Promise<ReadonlyArray<string>> | ReadonlyArray<string>;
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
  readonly gradeConfig?: GradeConfigRecord;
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
  readonly checkerRuntimeMode?: "approval-required" | "auto";
  readonly waitPollTimeoutMs?: number;
  readonly checkerNoProgressTimeoutMs?: number;
  readonly checkerWallTimeoutMs?: number;
  readonly onCheckpoint?: (point: PipelineCheckpoint) => Promise<void> | void;
  readonly oracleCrossCheckSeeds?: number;
}

const BUILD_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["claims", "grade_runner"],
  properties: {
    claims: { type: "array", items: { type: "string" } },
    grade_runner: { anyOf: [BUILDER_GRADE_RUNNER_SCHEMA, { type: "null" }] },
  },
};

const FIX_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["claims", "grade_runner"],
  properties: {
    claims: { type: "array", items: { type: "string" } },
    grade_runner: { anyOf: [BUILDER_GRADE_RUNNER_SCHEMA, { type: "null" }] },
  },
};

const RESERVED_BRANCHES = new Set(["main", "master", "HEAD"]);

function runGitSync(args: ReadonlyArray<string>, cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8").trim(),
    stderr: proc.stderr.toString("utf8").trim(),
  };
}

export function detectRemoteDefaultBranch(repoRoot: string): string | undefined {
  const remoteSymref = runGitSync(["ls-remote", "--symref", "origin", "HEAD"], repoRoot);
  if (remoteSymref.exitCode === 0 && remoteSymref.stdout) {
    const match = remoteSymref.stdout.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/mu);
    if (match?.[1]) return match[1].trim();
  }
  const localOriginHead = runGitSync(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repoRoot);
  if (localOriginHead.exitCode === 0 && localOriginHead.stdout.startsWith("origin/")) {
    return localOriginHead.stdout.slice("origin/".length).trim() || undefined;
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
function listExistingChangedFiles(repoRoot: string, baseSha: string, headSha: string): ReadonlyArray<string> {
  return runGitZ(
    ["diff", "--name-only", "-z", "--no-renames", "--no-relative", "--diff-filter=ACMR", baseSha, headSha],
    repoRoot,
  );
}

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

function isTypeScriptStarterRepo(repoRoot: string, baseSha: string): boolean {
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
    errors.push(
      `Working tree '${params.repoRoot}' is on a detached HEAD; checkout a dedicated feature branch before submitting.`,
    );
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

function validateBuilderTurnSubmission(params: {
  readonly waited: { readonly status?: unknown; readonly output?: unknown };
  readonly label: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly baseBranch: string;
  readonly priorHeadSha?: string;
  readonly expectedBranch?: string;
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
  if (typeof params.waited.status === "string" && params.waited.status !== "completed") {
    errors.push(`Builder turn ended with non-completed status '${params.waited.status}'.`);
  }
  const rawOut = params.waited.output;
  if (typeof rawOut !== "object" || rawOut === null || Array.isArray(rawOut)) {
    errors.push("Builder did not submit a structured JSON object via t3_submit_output.");
  }
  let claims: string[] = [];
  let gradeRunner: RunnerDescriptor | undefined;
  if (typeof rawOut === "object" && rawOut !== null && !Array.isArray(rawOut)) {
    const out = rawOut as Record<string, unknown>;
    if (!Array.isArray(out.claims) || !out.claims.every((c) => typeof c === "string")) {
      errors.push(`${params.label}.claims must be an array of strings.`);
    } else {
      claims = out.claims.map((c) => c.trim()).filter((c) => c.length > 0);
    }
    if (out.grade_runner !== undefined && out.grade_runner !== null) {
      const runnerErrors: string[] = [];
      const composed = composeBuilderGradeRunner(out.grade_runner, `${params.label}.grade_runner`, runnerErrors);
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

async function executeBuilderTurnWithRecovery(params: {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly waitStage: string;
  readonly label: string;
  readonly client: McpToolCaller;
  readonly lock: LockFile;
  readonly capabilities?: OrchestratorCapabilities;
  readonly projectId?: string;
  readonly runtimeMode?: "auto" | "full-access";
  readonly waitPollTimeoutMs?: number;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly baseBranch: string;
  readonly priorHeadSha?: string;
  readonly expectedBranch?: string;
  readonly baseClientRequestId: string;
  readonly outputSchema: Record<string, unknown>;
  readonly initialDispatch: () => Promise<{ readonly threadId: string; readonly threadRunId?: string }>;
  readonly buildFreshRetryPrompt: (defect: string) => string;
  readonly retryTitle: string;
  readonly existingThreadId?: string;
  readonly existingThreadRunId?: string;
  readonly existingRecoveryPhase?: BuilderRecoveryPhase;
  readonly existingFirstThreadId?: string;
  readonly existingFirstError?: string;
  readonly onProgress?: (update: BuilderProgressUpdate) => void;
}): Promise<{
  readonly headSha: string;
  readonly branch: string;
  readonly claims: string[];
  readonly gradeRunner?: RunnerDescriptor;
  readonly threadId: string;
  readonly threadRunId?: string;
}> {
  let phase: BuilderRecoveryPhase = params.existingRecoveryPhase ?? "initial";
  let threadId = params.existingThreadId;
  let threadRunId = params.existingThreadRunId;
  let firstThreadId = params.existingFirstThreadId ?? params.existingThreadId;
  let firstError = params.existingFirstError;

  const waitAndValidate = async (tid: string, rid: string | undefined) => {
    let waited: Record<string, unknown>;
    try {
      waited = await waitWithStallDetection(params.client, {
        threadId: tid,
        runId: rid,
        untilOutput: true,
        failFastOnIdleMissingOutput: true,
        timeoutMs: params.lock.roles.builder.timeoutMs,
        ...(params.waitPollTimeoutMs !== undefined ? { pollCapMs: params.waitPollTimeoutMs } : {}),
        stage: params.waitStage,
      });
    } catch (waitErr) {
      if (waitErr instanceof ThreadStalledError && waitErr.idleMissingOutput === true) {
        return {
          ok: false as const,
          error: "Builder turn completed without submitting required structured output via t3_submit_output.",
        };
      }
      throw waitErr;
    }
    return validateBuilderTurnSubmission({
      waited,
      label: params.label,
      repoRoot: params.repoRoot,
      baseSha: params.baseSha,
      baseBranch: params.baseBranch,
      priorHeadSha: params.priorHeadSha,
      expectedBranch: params.expectedBranch,
    });
  };

  if (phase === "initial") {
    if (!threadId || !threadRunId) {
      const dispatched = await params.initialDispatch();
      threadId = dispatched.threadId;
      threadRunId = dispatched.threadRunId;
      firstThreadId = firstThreadId ?? threadId;
      params.onProgress?.({
        threadId,
        ...(threadRunId ? { threadRunId } : {}),
        recoveryPhase: "initial",
        firstThreadId,
      });
    }
    const res1 = await waitAndValidate(threadId, threadRunId);
    if (res1.ok) {
      return { ...res1, threadId, threadRunId };
    }
    firstError = res1.error;
    // Step 1: One same-thread repair turn naming the exact defect.
    const repairSent = await params.client.callTool("t3_thread_send", {
      threadId,
      mode: "queue",
      clientRequestId: `${params.baseClientRequestId}:repair`,
      outputSchema: params.outputSchema,
      message: buildBuilderRepairPrompt({ stageLabel: params.waitStage, defect: res1.error }),
    });
    threadRunId = typeof repairSent.runId === "string" && repairSent.runId.trim() ? repairSent.runId.trim() : undefined;
    phase = "repair";
    params.onProgress?.({
      threadId,
      ...(threadRunId ? { threadRunId } : {}),
      recoveryPhase: "repair",
      firstThreadId: firstThreadId ?? threadId,
      firstError,
    });
  }

  let repairDefect = firstError ?? "Previous builder turn produced invalid output.";
  if (phase === "repair") {
    if (!threadId) {
      throw new Error(`Cannot wait on builder repair turn for '${params.waitStage}' without threadId.`);
    }
    const res2 = await waitAndValidate(threadId, threadRunId);
    if (res2.ok) {
      return { ...res2, threadId, threadRunId };
    }
    repairDefect = res2.error;
    // Step 2: One fresh retry (fresh thread when projectId+capabilities are available, else fresh queued turn).
    const retryCid = `${params.baseClientRequestId}:retry`;
    const retryMessage = params.buildFreshRetryPrompt(repairDefect);
    if (params.projectId && params.capabilities) {
      const launched = await launchGuardedThread(params.client, params.capabilities, {
        title: params.retryTitle,
        projectId: params.projectId,
        modelSelection: params.lock.roles.builder,
        clientRequestId: retryCid,
        runtimeMode: params.runtimeMode ?? "full-access",
        workspaceStrategy: { type: "root" },
        outputSchema: params.outputSchema,
        message: retryMessage,
      });
      const retryThreadId =
        typeof launched.threadId === "string" && launched.threadId.trim() ? launched.threadId.trim() : "";
      if (!retryThreadId) {
        throw new Error(`t3_thread_launch for builder retry (${params.waitStage}) returned no threadId.`);
      }
      threadId = retryThreadId;
      threadRunId = typeof launched.runId === "string" && launched.runId.trim() ? launched.runId.trim() : undefined;
    } else {
      const retrySent = await params.client.callTool("t3_thread_send", {
        threadId,
        mode: "queue",
        clientRequestId: retryCid,
        outputSchema: params.outputSchema,
        message: retryMessage,
      });
      threadRunId =
        typeof retrySent.runId === "string" && retrySent.runId.trim() ? retrySent.runId.trim() : undefined;
    }
    phase = "retry";
    params.onProgress?.({
      threadId,
      ...(threadRunId ? { threadRunId } : {}),
      recoveryPhase: "retry",
      firstThreadId: firstThreadId ?? threadId,
      firstError,
    });
  }

  if (!threadId) {
    throw new Error(`Cannot wait on builder fresh retry for '${params.waitStage}' without threadId.`);
  }
  const res3 = await waitAndValidate(threadId, threadRunId);
  if (res3.ok) {
    return { ...res3, threadId, threadRunId };
  }

  // Step 3: Resumable stop (NEVER a raw throw / unclassified_stage_error / run_failed).
  const question = `Builder failed to produce valid committed output in stage '${params.waitStage}' after a same-thread repair turn and one fresh retry (${res3.error}). Inspect thread ${threadId} (initial thread ${firstThreadId ?? threadId}) and resume with \`fullsend resume ${params.runId}\`.`;
  throw new BuilderInvalidOutputError({
    stage: params.stage,
    threadId,
    firstThreadId: firstThreadId ?? threadId,
    lastError: res3.error,
    ...(firstError ? { firstError } : {}),
    question,
  });
}

async function runDefaultT3Build(ctx: BuildContext): Promise<BuildOutput> {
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
      "- Do NOT skip required stages, close review blockers, or record gate receipts directly.",
      "- Code derives `head_sha` and `branch` directly from `git rev-parse` in the repo; submit ONLY labelled `claims` and `grade_runner` (or `null` when no contract entry point was locked) via `t3_submit_output`.",
      "",
      buildBuilderIntegrityRubricSection(),
    ];
    if (ctx.lockedKeySpec) {
      promptLines.push(
        "",
        buildLockedEntryPointBuilderSection({
          gradeMode: ctx.lockedKeySpec.gradeMode,
          entryPoint: ctx.lockedKeySpec.entryPoint,
          rules: ctx.lockedKeySpec.rules,
          publicFixtures: ctx.lockedKeySpec.publicFixtures,
          isTypeScriptRepo: isTypeScriptStarterRepo(ctx.repoRoot, ctx.baseSha),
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

  const result = await executeBuilderTurnWithRecovery({
    runId: ctx.runId,
    stage: "build",
    waitStage: "build",
    label: "builder",
    client: ctx.client,
    lock: ctx.lock,
    capabilities: ctx.capabilities,
    projectId: ctx.projectId,
    runtimeMode: ctx.runtimeMode ?? "full-access",
    waitPollTimeoutMs: ctx.waitPollTimeoutMs,
    repoRoot: ctx.repoRoot,
    baseSha: ctx.baseSha,
    baseBranch: ctx.baseBranch,
    baseClientRequestId,
    outputSchema: BUILD_OUTPUT_SCHEMA,
    initialDispatch: async () => {
      const launched = await launchGuardedThread(ctx.client, ctx.capabilities, {
        title: `fullsend-build-${ctx.runId}`,
        projectId: ctx.projectId,
        modelSelection: ctx.lock.roles.builder,
        clientRequestId: baseClientRequestId,
        runtimeMode: ctx.runtimeMode ?? "full-access",
        workspaceStrategy: { type: "root" },
        outputSchema: BUILD_OUTPUT_SCHEMA,
        message: buildPrompt(),
      });
      const tid = typeof launched.threadId === "string" && launched.threadId.trim() ? launched.threadId.trim() : "";
      if (!tid) throw new Error("t3_thread_launch for builder returned no threadId.");
      const rid = typeof launched.runId === "string" && launched.runId.trim() ? launched.runId.trim() : undefined;
      return { threadId: tid, threadRunId: rid };
    },
    buildFreshRetryPrompt: (defect) => buildPrompt(defect),
    retryTitle: `fullsend-build-${ctx.runId}-retry`,
    existingThreadId: ctx.existingThreadId,
    existingThreadRunId: ctx.existingThreadRunId,
    existingRecoveryPhase: ctx.existingRecoveryPhase,
    existingFirstThreadId: ctx.existingFirstThreadId,
    existingFirstError: ctx.existingFirstError,
    onProgress: ctx.onThreadStarted,
  });

  return {
    headSha: result.headSha,
    branch: result.branch,
    baseBranch: ctx.baseBranch,
    threadId: result.threadId,
    threadRunId: result.threadRunId,
    claims: result.claims,
    ...(result.gradeRunner ? { gradeRunner: result.gradeRunner } : {}),
  };
}

async function runDefaultT3Fix(ctx: PipelineFixContext): Promise<PipelineFixOutput> {
  const initialThreadId = ctx.existingThreadId ?? ctx.builderThreadId;
  if (!initialThreadId) {
    throw new Error(`Cannot run default T3 fix for stage '${ctx.stage}' without builderThreadId.`);
  }
  const rawBaseCid =
    ctx.clientRequestId ?? `fullsend:${ctx.runId}:fix:${ctx.stage}:${ctx.attempt}:${ctx.headSha}`;
  const baseClientRequestId =
    ctx.resumedCycle && ctx.resumedCycle > 0 ? `${rawBaseCid}:resumed-${ctx.resumedCycle}` : rawBaseCid;

  const buildFixPrompt = (extraRetryDefect?: string): string => {
    const lines = [
      `## Fix Required (${ctx.stage}, attempt ${ctx.attempt})`,
      "",
      `- Current head: \`${ctx.headSha}\` on branch \`${ctx.branch}\``,
      "",
      ctx.feedback,
    ];
    if (ctx.stage === "grade" && ctx.lockedKeySpec) {
      lines.push(
        "",
        buildLockedEntryPointBuilderSection({
          gradeMode: ctx.lockedKeySpec.gradeMode,
          entryPoint: ctx.lockedKeySpec.entryPoint,
          rules: ctx.lockedKeySpec.rules,
          publicFixtures: ctx.lockedKeySpec.publicFixtures,
          isTypeScriptRepo: isTypeScriptStarterRepo(ctx.repoRoot, ctx.baseSha),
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
        `Inspect branch \`${ctx.branch}\` in \`${ctx.repoRoot}\`, resolve the defect cleanly, and commit your fix.`,
      );
    }
    lines.push(
      "",
      "Commit your fix cleanly on the branch. Code derives the new `head_sha` and `branch` directly from `git rev-parse`; submit ONLY updated `claims` and `grade_runner` (or `null` if unchanged) via `t3_submit_output`.",
    );
    return lines.join("\n");
  };

  const result = await executeBuilderTurnWithRecovery({
    runId: ctx.runId,
    stage: ctx.stage,
    waitStage: `fix:${ctx.stage}`,
    label: "fix",
    client: ctx.client,
    lock: ctx.lock,
    capabilities: ctx.capabilities,
    projectId: ctx.projectId,
    runtimeMode: ctx.runtimeMode ?? "full-access",
    waitPollTimeoutMs: ctx.waitPollTimeoutMs,
    repoRoot: ctx.repoRoot,
    baseSha: ctx.baseSha,
    baseBranch: ctx.baseBranch ?? "main",
    priorHeadSha: ctx.headSha,
    expectedBranch: ctx.branch,
    baseClientRequestId,
    outputSchema: FIX_OUTPUT_SCHEMA,
    initialDispatch: async () => {
      const sent = await ctx.client.callTool("t3_thread_send", {
        threadId: initialThreadId,
        mode: "queue",
        clientRequestId: baseClientRequestId,
        outputSchema: FIX_OUTPUT_SCHEMA,
        message: buildFixPrompt(),
      });
      const rid = typeof sent.runId === "string" && sent.runId.trim() ? sent.runId.trim() : undefined;
      return { threadId: initialThreadId, threadRunId: rid };
    },
    buildFreshRetryPrompt: (defect) => buildFixPrompt(defect),
    retryTitle: `fullsend-fix-${ctx.runId}-${ctx.stage}-${ctx.attempt}-retry`,
    existingThreadId: ctx.existingThreadRunId ? initialThreadId : undefined,
    existingThreadRunId: ctx.existingThreadRunId,
    existingRecoveryPhase: ctx.existingRecoveryPhase,
    existingFirstThreadId: ctx.existingFirstThreadId ?? initialThreadId,
    existingFirstError: ctx.existingFirstError,
    onProgress: ctx.onDispatched,
  });

  return {
    headSha: result.headSha,
    threadId: result.threadId,
    claims: result.claims,
    ...(result.gradeRunner ? { gradeRunner: result.gradeRunner } : {}),
  };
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
        if (typeof item !== "object" || item === null) continue;
        const o = item as Record<string, unknown>;
        const id = typeof o.id === "string" ? o.id : typeof o.flag_id === "string" ? o.flag_id : "";
        if (!id) continue;
        const file = typeof o.file === "string" ? o.file : "";
        const line = typeof o.line === "number" && Number.isInteger(o.line) ? o.line : undefined;
        const reasons = Array.isArray(o.reasons) ? o.reasons.filter((r): r is string => typeof r === "string") : [];
        const kind =
          reasons.length > 0
            ? reasons.join("; ")
            : typeof o.kind === "string"
              ? o.kind
              : typeof o.reason === "string"
                ? o.reason
                : "flagged";
        const removed = Array.isArray(o.removed) ? o.removed.filter((l): l is string => typeof l === "string") : [];
        const added = Array.isArray(o.added) ? o.added.filter((l): l is string => typeof l === "string") : [];
        const addedTotal = typeof o.added_total === "number" ? o.added_total : added.length;
        const removedTotal = typeof o.removed_total === "number" ? o.removed_total : removed.length;
        const baseFlagFields = {
          id,
          summary: file ? `${file}: ${kind}` : kind,
          ...(file ? { file } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(reasons.length > 0 ? { reasons } : {}),
          removed,
          added,
          removedTotal,
          addedTotal,
        };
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
function certifiedReviewBaseSha(state: ReplayedRunState, fallbackBaseSha: string): string {
  const approved = state.reviewLoop?.approved;
  const approvedRound = approved
    ? state.reviewLoop?.rounds.find((r) => r.round === approved.round)
    : undefined;
  return approvedRound?.baseSha || state.reviewLoop?.baseSha || fallbackBaseSha;
}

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

  recordAll(ctx: GateRecordContext): ReadonlyArray<string> {
    assertCleanCheckoutAtSha(ctx.repoRoot, ctx.headSha, "Gate receipt recording");
    // Fetch origin/<baseBranch> first so GitHub's latest baseRefOid exists in the local object store
    // before `gate record sweep|integrity|review` verifies it via `pr_scope_base`.
    fetchOriginBaseBranch(ctx.repoRoot, ctx.baseBranch, this.env);
    const recorded: string[] = [];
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
    for (const cmd of latestProof.commands) {
      this.runGate(["record", "proof", "--", "sh", "-c", cmd], ctx.repoRoot);
    }
    recorded.push("proof");

    // 2. answer-key
    if (ctx.state.keyStage?.decision === "skipped_no_contract") {
      this.runGate(
        [
          "record",
          "answer-key",
          "--skip-reason",
          ctx.state.keyStage.skipReason ?? "Two independent cross-family key writers returned no_contract.",
        ],
        ctx.repoRoot,
      );
      recorded.push("answer-key");
    } else if (ctx.state.keyStage?.decision === "contract_required") {
      const latestGrade = ctx.state.grades.filter((g) => g.headSha === ctx.headSha && g.status === "passed").at(-1);
      if (!latestGrade) {
        throw new Error(`Cannot record gate answer-key receipt: no passing grade recorded on ${ctx.headSha}.`);
      }
      const plan = ctx.state.gradePlans?.[ctx.headSha];
      const gc = ctx.state.gradeConfig;
      const lockedSpec = ctx.state.keyStage.lockedSpec;
      const gradeMode = plan?.mode ?? lockedSpec?.gradeMode ?? gc?.mode ?? "oracle-grade";
      const runnerCommand =
        plan?.runnerCommand ??
        gc?.runnerCommand?.trim() ??
        (ctx.state.build?.gradeRunner ? formatRunnerCommandForKeytool(ctx.state.build.gradeRunner) : undefined);
      const baseRunnerCommand =
        plan?.baseRunnerCommand ??
        gc?.baseRunnerCommand?.trim() ??
        (lockedSpec?.baseRunner ? formatRunnerCommandForKeytool(lockedSpec.baseRunner) : undefined);
      const inputsPath = plan ? plan.inputsPath : gc?.inputsPath?.trim() || undefined;
      const inputGen = plan
        ? plan.inputGen
        : inputsPath
          ? undefined
          : gc?.inputGen?.trim() || lockedSpec?.inputGenCommand || undefined;
      if (!runnerCommand?.trim() || Boolean(inputsPath?.trim()) === Boolean(inputGen?.trim())) {
        throw new Error(
          `Cannot record gate answer-key receipt (${gradeMode}): missing persisted --grade-runner or exclusive --grade-inputs/--grade-input-gen.`,
        );
      }
      const akArgs: string[] = [
        "record",
        "answer-key",
        "--grade-mode",
        gradeMode,
        "--runner",
        runnerCommand.trim(),
        "--attempt",
        String(latestGrade.attempt),
      ];
      if (gradeMode === "oracle-grade") {
        const oracleA = ctx.state.keyStage.keyWriterA.oracleCommand;
        const oracleB = ctx.state.keyStage.keyWriterB.oracleCommand;
        if (!oracleA?.trim() || !oracleB?.trim()) {
          throw new Error("Cannot record gate answer-key (oracle-grade): missing key-writer oracle commands.");
        }
        akArgs.push(
          "--oracle-a",
          oracleA,
          "--model-a",
          ctx.state.keyStage.keyWriterA.model,
          "--oracle-b",
          oracleB,
          "--model-b",
          ctx.state.keyStage.keyWriterB.model,
        );
      } else {
        if (!baseRunnerCommand?.trim()) {
          throw new Error("Cannot record gate answer-key (old-code-grade): missing --grade-base-runner.");
        }
        akArgs.push("--base-runner", baseRunnerCommand.trim(), "--base-ref", ctx.baseSha);
      }
      if (inputsPath?.trim()) akArgs.push("--inputs", inputsPath.trim());
      if (inputGen?.trim()) akArgs.push("--input-gen", inputGen.trim());
      const effectiveSeed = latestGrade.drawSeed?.trim() || plan?.drawSeed?.trim();
      if (effectiveSeed) {
        akArgs.push("--seed", effectiveSeed);
      }
      const effectiveResolutions =
        latestGrade.resolutionsPath?.trim() ||
        ctx.state.oracleResolutionsPath?.trim() ||
        lockedSpec?.resolutionsPath?.trim() ||
        plan?.resolutionsPath?.trim();
      if (gradeMode === "oracle-grade" && effectiveResolutions) {
        akArgs.push("--resolutions", effectiveResolutions);
      }
      if (gradeMode === "oracle-grade" && ctx.requestPath?.trim()) {
        akArgs.push("--request-file", ctx.requestPath.trim());
      }
      if (gradeMode === "oracle-grade" && ctx.sharedFiles && ctx.sharedFiles.length > 0) {
        const seenShared = new Set<string>(ctx.requestPath?.trim() ? [ctx.requestPath.trim()] : []);
        for (const rawShared of ctx.sharedFiles) {
          const trimmed = rawShared.trim();
          if (!trimmed || seenShared.has(trimmed)) continue;
          seenShared.add(trimmed);
          akArgs.push("--shared-file", trimmed);
        }
      }
      const requiredRules =
        plan && plan.requiredRules.length > 0
          ? normalizeRuleIds(plan.requiredRules)
          : lockedSpec && lockedSpec.rules.length > 0
            ? normalizeRuleIds(lockedSpec.rules)
            : normalizeRuleIds([...ctx.state.keyStage.keyWriterA.rules, ...ctx.state.keyStage.keyWriterB.rules]);
      if (requiredRules.length > 0) {
        akArgs.push("--require-rules", requiredRules.join(","));
      }
      const trackedFiles = listExistingChangedFiles(ctx.repoRoot, diffBaseSha, ctx.headSha);
      if (trackedFiles.length > 0) {
        akArgs.push("--files", ...trackedFiles);
        const oracleFiles =
          gradeMode === "oracle-grade" ? (lockedSpec?.oracleFiles ?? plan?.oracleFiles) : undefined;
        if (gradeMode === "oracle-grade" && oracleFiles && oracleFiles.length > 0) {
          akArgs.push("--oracle-files", ...oracleFiles);
        }
      }
      this.runGate(akArgs, ctx.repoRoot);
      recorded.push("answer-key");
    } else {
      throw new Error("Cannot record gate answer-key receipt: key stage decision is missing or unresolved.");
    }

    // 3. sweep
    const latestSweep = ctx.state.sweeps.filter((s) => s.headSha === ctx.headSha).at(-1);
    if (latestSweep?.status === "skipped") {
      this.runGate(
        ["record", "sweep", "--skip-reason", latestSweep.reason, "--base", ctx.baseBranch, ...prArgs],
        ctx.repoRoot,
      );
      recorded.push("sweep");
    } else if (latestSweep?.status === "passed" && ctx.state.sweepConfig) {
      this.runGate(
        [
          "record",
          "sweep",
          "--dir",
          ctx.state.sweepConfig.dir,
          "--new-cmd",
          ctx.state.sweepConfig.newCmd,
          "--base",
          ctx.baseBranch,
          ...prArgs,
        ],
        ctx.repoRoot,
      );
      recorded.push("sweep");
    } else {
      throw new Error(
        `Cannot record automatic gate sweep receipt on ${ctx.headSha}: status is '${latestSweep?.status ?? "missing"}' (pass --sweep-dir and --sweep-new-cmd for required sweeps).`,
      );
    }

    // 4. integrity
    const latestIntegrity = ctx.state.integrityRuns.filter((i) => i.headSha === ctx.headSha).at(-1);
    if (!latestIntegrity || (latestIntegrity.status !== "clean" && latestIntegrity.status !== "passed")) {
      throw new Error(`Cannot record gate integrity receipt: no clean/passed integrity run on ${ctx.headSha}.`);
    }
    const integrityArgs = [
      "record",
      "integrity",
      "--base",
      ctx.baseBranch,
      "--author-model",
      ctx.lock.roles.builder.model,
      ...prArgs,
    ];
    if (latestIntegrity.flags.length > 0) {
      const rulingsText = latestIntegrity.rulings.map((r) => `${r.flagId} ${r.ruling} ${r.reason}`).join("\n") + "\n";
      integrityArgs.push("--judge-model", latestIntegrity.judgeModel ?? ctx.lock.roles.integrity_judge.model, "--rulings", "-");
      this.runGate(integrityArgs, ctx.repoRoot, rulingsText);
    } else {
      this.runGate(integrityArgs, ctx.repoRoot);
    }
    recorded.push("integrity");

    // 5. review
    this.runGate(
      [
        "record",
        "review",
        "--model",
        ctx.lock.roles.reviewer.model,
        "--author-model",
        ctx.lock.roles.builder.model,
        "--verdict",
        "APPROVE",
        "--rounds",
        String(approved.round),
        "--reviewed-base",
        approvedBaseSha,
        "--reviewed-head",
        ctx.headSha,
        ...prArgs,
      ],
      ctx.repoRoot,
    );
    recorded.push("review");

    // 6. canary (Tier 1 replay canary): automatically record when PR touches driver, gate/scripts, keytool, or scan
    const canaryDiff = Bun.spawnSync(
      ["git", "-C", ctx.repoRoot, "diff", "--no-relative", "--no-renames", "--name-only", "-z", approvedBaseSha, ctx.headSha],
      { stdout: "pipe", stderr: "pipe", env: this.env },
    );
    if (canaryDiff.exitCode !== 0) {
      throw new Error(
        `Cannot determine canary scope on ${ctx.headSha}: git diff failed: ${canaryDiff.stderr.toString("utf8").trim()}`,
      );
    }
    const canaryScopePrefixes = [
      "skills/full-send/driver/",
      "skills/full-send/scripts/",
      "skills/answer-key/",
      "skills/test-integrity/",
    ];
    const touchedCanaryPaths = canaryDiff.stdout
      .toString("utf8")
      .split("\0")
      .filter((p) => p.length > 0 && canaryScopePrefixes.some((prefix) => p.startsWith(prefix)));
    if (touchedCanaryPaths.length > 0) {
      this.runGate(["record", "canary"], ctx.repoRoot);
      recorded.push("canary");
    }

    return recorded;
  }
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
      runnerCommand: o.oracleCommand.trim().split(/\s+/u).filter(Boolean),
      rawCommand: o.oracleCommand,
    };
  });
}

function syncResumeTokenMetadata(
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

class ReviewFixVerificationStoppedError extends Error {
  constructor(readonly stoppedState: ReplayedRunState) {
    super(stoppedState.runStopped?.question ?? "Verification stopped during review fix.");
    this.name = "ReviewFixVerificationStoppedError";
  }
}

class CheckpointCrashError extends Error {
  constructor(
    readonly point: PipelineCheckpoint,
    readonly causeError: unknown,
  ) {
    super(`Test checkpoint '${point}' threw: ${causeError instanceof Error ? causeError.message : String(causeError)}`);
    this.name = "CheckpointCrashError";
  }
}

export { PipelineInvariantError };

const AUTO_RESUMABLE_STOP_REASONS = new Set([
  "stalled_on_approval",
  "wait_timeout",
  "checker_runaway",
  "checker_no_output",
  "builder_no_output",
  "checker_cleanup_uncertain",
  "approval_required",
  "merge_checks_not_ready",
  "merge_precheck_refused",
  "merge_blocked_reviews",
  "merge_unresolved_threads",
  "merge_method_not_allowed",
  "merge_base_update_required",
  "token_expired",
  "ci_wait_timeout",
  "github_api_error",
  "key_oracle_protocol_failed",
  "unclassified_stage_error",
]);

const LIMIT_STOP_REASONS = new Set([
  "proof_fix_limit_reached",
  "grade_fix_limit_reached",
  "sweep_fix_limit_reached",
  "integrity_fix_limit_reached",
  "review_round_limit_reached",
  "ci_fix_limit_reached",
]);

const AMBIGUITY_STOP_REASONS = new Set([
  "key_spec_ambiguous",
  "key_writer_disagreement",
  "key_oracle_ambiguous",
  "ambiguous_requires_owner",
  "no_fixes_for_changes_verdict",
]);

function hasGradeConfigValue(gc?: GradeConfigRecord): boolean {
  if (!gc) return false;
  return Boolean(
    gc.mode ||
      gc.runnerCommand?.trim() ||
      gc.baseRunnerCommand?.trim() ||
      gc.inputsPath?.trim() ||
      gc.inputGen?.trim(),
  );
}

export function hasResumeInput(input?: ResumeInput): boolean {
  if (!input) return false;
  return Boolean(
    input.answer?.trim() ||
      input.extraRounds !== undefined ||
      (input.proofCommands && input.proofCommands.length > 0) ||
      hasGradeConfigValue(input.gradeConfig) ||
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
  let gradeConfig: GradeConfigRecord | undefined;
  if (hasGradeConfigValue(input.gradeConfig)) {
    const gc = input.gradeConfig!;
    if (gc.inputsPath?.trim() && gc.inputGen?.trim()) {
      throw new Error("Pass either --grade-inputs or --grade-input-gen, not both.");
    }
    gradeConfig = {
      ...(gc.mode ? { mode: gc.mode } : {}),
      ...(gc.runnerCommand?.trim() ? { runnerCommand: gc.runnerCommand.trim() } : {}),
      ...(gc.baseRunnerCommand?.trim() ? { baseRunnerCommand: gc.baseRunnerCommand.trim() } : {}),
      ...(gc.inputsPath?.trim() ? { inputsPath: gc.inputsPath.trim() } : {}),
      ...(gc.inputGen?.trim() ? { inputGen: gc.inputGen.trim() } : {}),
    };
  }
  let sweepConfig: SweepConfigRecord | undefined;
  if (input.sweepConfig) {
    const dir = input.sweepConfig.dir?.trim();
    const newCmd = input.sweepConfig.newCmd?.trim();
    if (!dir || !newCmd) {
      throw new Error("Options --sweep-dir and --sweep-new-cmd must both be non-empty.");
    }
    sweepConfig = { dir, newCmd };
  }
  return {
    ...(answer ? { answer } : {}),
    ...(extraRounds !== undefined ? { extraRounds } : {}),
    ...(proofCommands ? { proofCommands } : {}),
    ...(gradeConfig ? { gradeConfig } : {}),
    ...(sweepConfig ? { sweepConfig } : {}),
  };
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
  if (!stop) {
    return { canResume: false, state };
  }
  const reason = stop.stopReason;
  const stage = stop.stage;
  const hasAnswer = Boolean(input?.answer);
  const hasExtraRounds = Boolean(input?.extraRounds && input.extraRounds >= 1);
  const hasProofCfg = Boolean(input?.proofCommands && input.proofCommands.length > 0);
  const hasGradeCfg = Boolean(input?.gradeConfig);
  const hasSweepCfg = Boolean(input?.sweepConfig);
  const hasAnyInput = Boolean(input);

  let canResume = false;
  let grantedExtraRounds = input?.extraRounds;

  if (AUTO_RESUMABLE_STOP_REASONS.has(reason)) {
    canResume = true;
  } else if (reason === "proof_command_required") {
    canResume = hasProofCfg;
    if (canResume) {
      grantedExtraRounds = Math.max(grantedExtraRounds ?? 0, 1);
    }
  } else if (reason === "grade_config_required") {
    canResume = hasGradeCfg || hasAnswer;
  } else if (reason === "sweep_adapter_required") {
    canResume = hasSweepCfg;
    if (canResume) {
      grantedExtraRounds = Math.max(grantedExtraRounds ?? 0, 1);
    }
  } else if (LIMIT_STOP_REASONS.has(reason)) {
    canResume = hasExtraRounds || hasAnswer;
    if (canResume && !grantedExtraRounds) {
      grantedExtraRounds = 1;
    }
  } else if (reason === "fix_proof_failed") {
    canResume = hasAnyInput;
  } else if (AMBIGUITY_STOP_REASONS.has(reason)) {
    canResume = hasAnswer;
  } else {
    // General fallback: any stop reason not listed above can be resumed by providing an answer, limit extension, or config update.
    canResume = hasAnyInput;
  }

  if (!canResume) {
    return { canResume: false, state };
  }

  // Ensure a resumed review stop at or beyond maxRounds has room for at least one follow-up review round.
  if (stage === "review" && !AUTO_RESUMABLE_STOP_REASONS.has(reason)) {
    const usedRounds = state.reviewLoop?.rounds.length ?? 0;
    const currentMax = state.reviewLoop?.maxRounds ?? DEFAULT_REVIEWER_MAX_ROUNDS;
    if (usedRounds >= currentMax && !grantedExtraRounds) {
      grantedExtraRounds = 1;
    }
  }

  const answerSha256 = input?.answer ? sha256Bytes(Buffer.from(input.answer, "utf8")) : undefined;
  appendNextJournalEntry(journalPath, {
    runId,
    type: "stop_resumed",
    stage,
    transitionId: `${runId}:stop-resumed:${stop.stoppedSeq}`,
    payload: {
      stopSeq: stop.stoppedSeq,
      stopReason: reason,
      ...(stop.checkerClientRequestId ? { checkerClientRequestId: stop.checkerClientRequestId } : {}),
      ...(stop.exhaustedCycle !== undefined ? { exhaustedCycle: stop.exhaustedCycle } : {}),
      ...(input?.answer ? { answer: input.answer, answerSha256 } : {}),
      ...(grantedExtraRounds !== undefined ? { extraRounds: grantedExtraRounds } : {}),
      ...(input?.proofCommands ? { proofCommands: input.proofCommands } : {}),
      ...(input?.gradeConfig ? { gradeConfig: input.gradeConfig } : {}),
      ...(input?.sweepConfig ? { sweepConfig: input.sweepConfig } : {}),
    },
  });
  return { canResume: true, state: replayJournal(journalPath).state };
}

function hasPendingCappedCleanup(state: ReplayedRunState): boolean {
  return Object.values(state.checkers).some(
    (c) => c.status === "capped" && !c.cleanedUp && (!c.interrupted || Boolean(c.projectId || c.checkoutDir)),
  );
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

  return lines.join("\n");
}

export async function runPipeline(runId: string, opts: PipelineOptions = {}): Promise<ReplayedRunState> {
  const env = opts.env ?? process.env;
  const stateDir = resolveStateDir(opts.stateDir, env);
  const runPaths = resolveRunPaths(stateDir, runId);
  const issueFiler = opts.issueFiler ?? new GhIssueFiler();
  const prClient = opts.prClient ?? new GhPrClient();
  const mergeRunner = opts.mergeRunner ?? new GateMergeRunner({ prClient, gatePath: opts.gatePath });
  const pushBranch = opts.pushBranch ?? defaultPushBranch;
  const buildRunner = opts.buildRunner ?? runDefaultT3Build;
  const fixRunner = opts.fixRunner ?? runDefaultT3Fix;
  const proofRunner = opts.proofRunner ?? defaultProofRunner;
  const sweepRunner = opts.sweepRunner ?? defaultSweepRunner;
  const integrityScanner = opts.integrityScanner ?? makeDefaultIntegrityScanner(opts.scanPath, env);
  const effectiveGateRecorder: GateRecorder | undefined =
    opts.gateRecorder ?? (opts.mergeRunner ? undefined : new ShellGateRecorder({ gatePath: opts.gatePath, env }));
  const fetchBase = opts.fetchBase ?? fetchOriginBaseBranch;
  const cliLockPath = opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath();
  const baseMaxProofFixRounds = opts.maxProofFixRounds ?? 3;
  const baseMaxGradeFixRounds = opts.maxGradeFixRounds ?? 3;
  const baseMaxSweepFixRounds = opts.maxSweepFixRounds ?? 2;
  const baseMaxIntegrityFixRounds = opts.maxIntegrityFixRounds ?? 2;
  const baseMaxCiFixRounds = opts.maxCiFixRounds ?? 2;
  const ciPollIntervalMs = opts.ciPollIntervalMs ?? 10_000;
  const ciTimeoutMs = opts.ciTimeoutMs ?? 1_800_000;
  const emptyChecksGraceMs = opts.emptyChecksGraceMs ?? DEFAULT_EMPTY_CHECKS_GRACE_MS;
  const clockNow = opts.nowMsFn ?? (() => Date.now());
  const sleepMs = opts.sleepMsFn ?? ((ms: number) => Bun.sleep(ms));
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
      if (hasResumeInput(opts.resumeInput)) {
        throw new Error(`Run '${runId}' is already 'completed'; cannot apply resume inputs.`);
      }
      if (hasPendingCappedCleanup(replay.state)) {
        const effectiveMcpUrl = opts.mcpUrl?.trim() || replay.state.mcpUrl || env.FULLSEND_MCP_URL?.trim();
        const completedDriverOpts: DriverOptions = {
          ...opts,
          ...(effectiveMcpUrl ? { mcpUrl: effectiveMcpUrl } : {}),
        };
        const conn = await openMcpClient(completedDriverOpts, stateDir, env);
        ownedClient = conn.owned;
        const guardedClient = wrapClientWithPerRpcTokenExpiryGuard(
          conn.client,
          conn.tokenClaims,
          () => opts.nowMs ?? Date.now(),
          warnWindowMs,
        );
        await reconcileAllPendingCappedCheckers(guardedClient, runPaths.journalPath, runId);
        replay = replayJournal(runPaths.journalPath);
      }
      if (replay.state.reportEmitted?.status !== "completed") {
        const finalReport = buildRunReportFromState(replay.state, runPaths.runDir);
        appendNextJournalEntry(runPaths.journalPath, {
          runId,
          type: "report_emitted",
          stage: "report",
          transitionId: `${runId}:report:completed`,
          payload: {
            status: "completed",
            reportSha256: hashRunReport(finalReport),
          },
        });
        replay = replayJournal(runPaths.journalPath);
      }
      return replay.state;
    }
    const priorStoppedBeforeResume = replay.state.runStopped;
    if (replay.state.status === "stopped") {
      const resumed = applyStopResumptionInLock(runId, runPaths.journalPath, replay.state, opts.resumeInput);
      if (!resumed.canResume) {
        return resumed.state;
      }
      replay = replayJournal(runPaths.journalPath);
    } else if (hasResumeInput(opts.resumeInput)) {
      throw new Error(
        `Run '${runId}' is '${replay.state.status}', not 'stopped'; resume inputs (--answer, --extend-limit, config overrides) apply only to stopped runs.`,
      );
    }

    const maxProofFixRounds = baseMaxProofFixRounds + (replay.state.extraLimits.proof ?? 0);
    const maxGradeFixRounds = baseMaxGradeFixRounds + (replay.state.extraLimits.grade ?? 0);
    const maxSweepFixRounds = baseMaxSweepFixRounds + (replay.state.extraLimits.sweep ?? 0);
    const maxIntegrityFixRounds = baseMaxIntegrityFixRounds + (replay.state.extraLimits.integrity ?? 0);
    const maxCiFixRounds = baseMaxCiFixRounds + (replay.state.extraLimits.ci_wait ?? 0);

    const effectiveProofCommands = opts.proofCommands ?? replay.state.proofCommands ?? [];
    const persistedGradeCfg = replay.state.gradeConfig;

    const effectiveMcpUrl = opts.mcpUrl?.trim() || replay.state.mcpUrl || env.FULLSEND_MCP_URL?.trim();
    const driverOpts: DriverOptions = {
      ...opts,
      ...(effectiveMcpUrl ? { mcpUrl: effectiveMcpUrl } : {}),
    };

    const checkpoint = async (point: PipelineCheckpoint): Promise<void> => {
      if (!opts.onCheckpoint) return;
      try {
        await opts.onCheckpoint(point);
      } catch (err) {
        throw new CheckpointCrashError(point, err);
      }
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

    const verifyPinnedLockOnDisk = (currentState: ReplayedRunState): void => {
      if (!currentState.completedStages.includes("preflight")) return;
      const effectiveLockPath = existsSync(runPaths.lockSnapshotPath)
        ? runPaths.lockSnapshotPath
        : (currentState.lockPath ?? cliLockPath);
      let raw: ReturnType<typeof readLockFileRaw>;
      try {
        raw = readLockFileRaw(effectiveLockPath);
      } catch (err) {
        throw new PipelineInvariantError(
          `Failed to read lock file (${effectiveLockPath}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!matchesPinnedLockDigest(currentState.lockSha256, raw.lockSha256, raw.legacyLockSha256Candidates)) {
        throw new PipelineInvariantError(
          `Lock file digest changed since preflight: expected ${currentState.lockSha256}, observed ${raw.lockSha256}.`,
        );
      }
    };

    const ensureMcp = async (stage: JournalStage): Promise<{ client: McpToolCaller; preflight: PreflightResult }> => {
      if (!activeClient) {
        const conn = await openMcpClient(driverOpts, stateDir, env);
        ownedClient = conn.owned;
        activeTokenClaims = conn.tokenClaims;
        activeClient = wrapClientWithPerRpcTokenExpiryGuard(
          conn.client,
          activeTokenClaims,
          () => opts.nowMs ?? Date.now(),
          warnWindowMs,
        );
      }
      const currentState = replayJournal(runPaths.journalPath).state;
      syncResumeTokenMetadata(
        activeTokenClaims,
        currentState,
        opts.nowMs ?? Date.now(),
        warnWindowMs,
        append,
        stage,
      );
      if (!cachedPreflight) {
        const effectiveLockPath = existsSync(runPaths.lockSnapshotPath)
          ? runPaths.lockSnapshotPath
          : (currentState.lockPath ?? cliLockPath);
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
          if (pf.errors.some((e) => e.startsWith("Failed to read lock file"))) {
            throw new PipelineInvariantError(`Resume preflight refused execution: ${pf.errors.join("; ")}`);
          }
          throw new Error(`Resume preflight refused execution: ${pf.errors.join("; ")}`);
        }
        if (!matchesPinnedLockDigest(currentState.lockSha256, pf.lockSha256, pf.legacyLockSha256Candidates)) {
          throw new PipelineInvariantError(
            `Lock file digest changed since preflight: expected ${currentState.lockSha256}, observed ${pf.lockSha256 ?? "none"}.`,
          );
        }
        const refreshedState = replayJournal(runPaths.journalPath).state;
        const tokenWarnKey = pf.tokenSid && pf.tokenExpiresAt ? `${pf.tokenSid}:${pf.tokenExpiresAt}` : undefined;
        const alreadyWarnedForToken = tokenWarnKey
          ? (refreshedState.recordedTokenWarningKeys ?? []).includes(tokenWarnKey)
          : false;
        const newWarnings = alreadyWarnedForToken
          ? []
          : pf.warnings.filter((w) => !refreshedState.warnings.includes(w));
        if (newWarnings.length > 0) {
          append("token_warning_recorded", stage, `${runId}:preflight-resume-warning`, {
            ...(pf.tokenSid ? { tokenSid: pf.tokenSid } : {}),
            ...(pf.tokenExpiresAt ? { tokenExpiresAt: pf.tokenExpiresAt } : {}),
            warnings: newWarnings,
          });
        }
        cachedPreflight = pf;
        await reconcileAllPendingCappedCheckers(activeClient, runPaths.journalPath, runId);
      } else {
        verifyPinnedLockOnDisk(currentState);
      }
      return { client: activeClient, preflight: cachedPreflight };
    };

    /**
     * Journals and runs (or resumes) a durable pending fix so approval stalls / crashes
     * never re-count the same failure or dispatch a duplicate fix.
     */
    const isReviewRoundPendingFix = (pf: PendingFixRecord): boolean =>
      pf.stage === "review" && pf.clientRequestId.includes(":fix:review:round-");

    const executeDurableFix = async (params: {
      readonly stage: PendingFixRecord["stage"];
      readonly attempt: number;
      readonly headSha: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly baseShaOverride?: string;
      readonly clientRequestIdOverride?: string;
      readonly feedback: string;
      readonly failedRuleIds?: ReadonlyArray<string>;
      readonly findings?: ReadonlyArray<ReviewerFinding>;
      readonly failingChecks?: ReadonlyArray<string>;
      readonly existingPending?: PendingFixRecord;
      readonly allowUnchangedHeadReturn?: boolean;
    }): Promise<{
      readonly newHeadSha: string;
      readonly claims?: ReadonlyArray<string>;
      readonly unchanged?: boolean;
    }> => {
      const state = replayJournal(runPaths.journalPath).state;
      const repoRoot = state.repoRoot!;
      const baseSha = params.baseShaOverride ?? state.baseSha!;
      const builderThreadId = state.build?.threadId;
      const { client, preflight } = await ensureMcp(params.stage);
      const lock = preflight.lock!;
      const clientRequestId =
        params.existingPending?.clientRequestId ??
        params.clientRequestIdOverride ??
        `fullsend:${runId}:fix:${params.stage}:${params.attempt}:${params.headSha}`;

      if (!params.existingPending) {
        append("pending_fix_started", params.stage, `${runId}:fix:${params.stage}:${params.attempt}:start`, {
          stage: params.stage,
          attempt: params.attempt,
          headSha: params.headSha,
          branch: params.branch,
          clientRequestId,
          feedback: params.feedback,
          ...(params.failedRuleIds ? { failedRuleIds: params.failedRuleIds } : {}),
          ...(params.failingChecks ? { failingChecks: params.failingChecks } : {}),
          ...(builderThreadId ? { threadId: builderThreadId } : {}),
        });
      }

      const fixNoOutputResumptions = state.stopResumptions.filter(
        (r) =>
          r.stopReason === "builder_no_output" &&
          r.stage === params.stage &&
          r.recordedSeq >= (params.existingPending?.startedSeq ?? 0),
      );
      const fixBuilderNoOutputResumptions = fixNoOutputResumptions.length;
      const latestFixNoOutputResume = fixNoOutputResumptions.at(-1);
      const fixResumedFromBuilderNoOutput =
        latestFixNoOutputResume !== undefined &&
        (params.existingPending?.lastProgressSeq ?? 0) < latestFixNoOutputResume.recordedSeq;

      const fixed = await fixRunner({
        runId,
        stage: params.stage,
        attempt: params.attempt,
        repoRoot,
        baseSha,
        baseBranch: params.baseBranch,
        headSha: params.headSha,
        branch: params.branch,
        projectId: state.projectId,
        capabilities: preflight.capabilities,
        runtimeMode: "full-access",
        builderThreadId,
        clientRequestId,
        existingThreadId: fixResumedFromBuilderNoOutput ? builderThreadId : params.existingPending?.threadId,
        existingThreadRunId: fixResumedFromBuilderNoOutput ? undefined : params.existingPending?.threadRunId,
        existingRecoveryPhase: fixResumedFromBuilderNoOutput ? undefined : params.existingPending?.recoveryPhase,
        existingFirstThreadId: fixResumedFromBuilderNoOutput ? undefined : params.existingPending?.firstThreadId,
        existingFirstError: fixResumedFromBuilderNoOutput ? undefined : params.existingPending?.firstError,
        ...(fixBuilderNoOutputResumptions > 0 ? { resumedCycle: fixBuilderNoOutputResumptions } : {}),
        ...(state.keyStage?.lockedSpec ? { lockedKeySpec: state.keyStage.lockedSpec } : {}),
        ...(opts.waitPollTimeoutMs !== undefined ? { waitPollTimeoutMs: opts.waitPollTimeoutMs } : {}),
        onDispatched: ({ threadId, threadRunId, recoveryPhase, firstThreadId, firstError }) => {
          append("pending_fix_progress", params.stage, `${runId}:fix:${params.stage}:${params.attempt}:progress`, {
            clientRequestId,
            threadId,
            ...(threadRunId ? { threadRunId } : {}),
            ...(recoveryPhase ? { recoveryPhase } : {}),
            ...(firstThreadId ? { firstThreadId } : {}),
            ...(firstError ? { firstError } : {}),
          });
        },
        feedback: params.feedback,
        ...(params.failedRuleIds ? { failedRuleIds: params.failedRuleIds } : {}),
        ...(params.findings ? { findings: params.findings } : {}),
        ...(params.failingChecks ? { failingChecks: params.failingChecks } : {}),
        client,
        lock,
      });

      if (!FULL_SHA_RE.test(fixed.headSha) || fixed.headSha === params.headSha) {
        if (params.allowUnchangedHeadReturn) {
          return { newHeadSha: params.headSha, unchanged: true };
        }
        throw new Error(`Fix runner for ${params.stage} must advance headSha from '${params.headSha}'.`);
      }

      const effectiveBuilderThreadId = fixed.threadId ?? builderThreadId;
      append("pending_fix_completed", params.stage, `${runId}:fix:${params.stage}:${params.attempt}:done`, {
        clientRequestId,
        previousHeadSha: params.headSha,
        newHeadSha: fixed.headSha,
        ...(fixed.claims ? { claims: fixed.claims } : {}),
        ...(fixed.gradeRunner ? { gradeRunner: fixed.gradeRunner } : {}),
      });
      append("build_completed", "build", `${runId}:build:fix-${params.stage}-${params.attempt}`, {
        headSha: fixed.headSha,
        branch: params.branch,
        baseBranch: params.baseBranch,
        ...(effectiveBuilderThreadId ? { threadId: effectiveBuilderThreadId } : {}),
        ...(fixed.claims ? { claims: fixed.claims } : {}),
        ...(fixed.gradeRunner ? { gradeRunner: fixed.gradeRunner } : {}),
      });
      return { newHeadSha: fixed.headSha, claims: fixed.claims };
    };

    let currentStage: JournalStage = "intake";
    // General rule: every stage helper enters via runInStage so normal returns always restore the caller's stage
    // while thrown errors (ThreadStalledError, TokenExpiredError, etc.) keep currentStage pinned to the failing stage.
    const runInStage = async <T>(stage: JournalStage, fn: () => Promise<T>): Promise<T> => {
      const prev = currentStage;
      currentStage = stage;
      const result = await fn();
      currentStage = prev;
      return result;
    };

    const runVerificationCycle = async (
      initialHeadSha: string,
      branch: string,
      baseBranch: string,
      initialClaims: ReadonlyArray<string> | undefined,
    ): Promise<
      | { readonly ok: true; readonly headSha: string; readonly claims?: ReadonlyArray<string> }
      | { readonly ok: false; readonly stoppedState: ReplayedRunState }
    > =>
      runInStage(currentStage, async () => {
        let headSha = initialHeadSha;
        let claims = initialClaims;

      while (true) {
        const state = replayJournal(runPaths.journalPath).state;

        // If a fix for proof/grade/sweep/integrity (or an owner-directed review fix) was interrupted by a stall,
        // crash, or builder_no_output, resume THAT fix first! Round-level review fixes are resumed inside runReviewLoop's onFix.
        if (
          state.pendingFix &&
          state.pendingFix.stage !== "ci_wait" &&
          state.pendingFix.stage !== "merge" &&
          !isReviewRoundPendingFix(state.pendingFix)
        ) {
          const pf = state.pendingFix;
          currentStage = pf.stage;
          const resumed = await executeDurableFix({
            stage: pf.stage,
            attempt: pf.attempt,
            headSha: pf.headSha,
            branch: pf.branch,
            baseBranch,
            feedback: pf.feedback,
            failedRuleIds: pf.failedRuleIds,
            failingChecks: pf.failingChecks,
            existingPending: pf,
          });
          headSha = resumed.newHeadSha;
          if (resumed.claims) claims = resumed.claims;
          continue;
        }

        const repoRoot = state.repoRoot!;
        const baseSha = state.baseSha!;
        const requestSha256 = state.requestSha256!;
        const { client, preflight } = await ensureMcp("proof");
        const lock = preflight.lock!;
        const caps = preflight.capabilities!;

        // --- Stage: proof ---
        currentStage = "proof";
        const passedProofOnHead = state.proofs.find((p) => p.headSha === headSha && p.passed);
        if (passedProofOnHead) {
          if (!state.completedStages.includes("proof")) {
            append("transition_completed", "proof", `${runId}:proof:completed`, {
              headSha,
              summary: passedProofOnHead.summary,
            });
          }
        } else {
          await checkpoint("before_stage:proof");
          const latestProofOnHead = state.proofs.filter((p) => p.headSha === headSha).at(-1);
          const resumedProofLimitAfterFailure =
            latestProofOnHead !== undefined &&
            !latestProofOnHead.passed &&
            latestProofOnHead.commands.length > 0 &&
            state.stopResumptions.some(
              (r) => r.stage === "proof" && r.recordedSeq > latestProofOnHead.recordedSeq && !r.proofCommands,
            );
          const existingProofFailedCount = state.proofs.filter((p) => !p.passed).length;
          if (resumedProofLimitAfterFailure && existingProofFailedCount <= maxProofFixRounds) {
            const fixed = await executeDurableFix({
              stage: "proof",
              attempt: existingProofFailedCount,
              headSha,
              branch,
              baseBranch,
              feedback: `Proof failed on commit ${headSha}: ${latestProofOnHead.failureReason ?? latestProofOnHead.summary}`,
            });
            headSha = fixed.newHeadSha;
            if (fixed.claims) claims = fixed.claims;
            continue;
          }
          const attempt = state.proofs.length + 1;
          const proofOut = await proofRunner({
            runId,
            runDir: runPaths.runDir,
            repoRoot,
            baseSha,
            headSha,
            attempt,
            commands: effectiveProofCommands,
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
            if (proofOut.needsConfig) {
              return {
                ok: false,
                stoppedState: stopRun(
                  "proof",
                  "proof_command_required",
                  `No base-commit proof command was found at '${baseSha.slice(0, 12)}' (no scripts/check.py and no --proof-cmd provided). Resume with \`fullsend resume ${runId} --proof-cmd "<command>"\`.`,
                  { headSha },
                ),
              };
            }
            const failedCount = replayJournal(runPaths.journalPath).state.proofs.filter((p) => !p.passed).length;
            if (failedCount > maxProofFixRounds) {
              return {
                ok: false,
                stoppedState: stopRun(
                  "proof",
                  "proof_fix_limit_reached",
                  `Proof failed on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s) (limit ${maxProofFixRounds}): ${proofOut.failureReason ?? proofOut.summary}. Resume with \`fullsend resume ${runId} --extend-limit <N>\` or \`--answer "<guidance>"\`.`,
                  { headSha },
                ),
              };
            }
            const fixed = await executeDurableFix({
              stage: "proof",
              attempt: failedCount,
              headSha,
              branch,
              baseBranch,
              feedback: `Proof failed on commit ${headSha}: ${proofOut.failureReason ?? proofOut.summary}`,
            });
            headSha = fixed.newHeadSha;
            if (fixed.claims) claims = fixed.claims;
            continue;
          }
          if (!state.completedStages.includes("proof")) {
            append("transition_completed", "proof", `${runId}:proof:completed`, { headSha, summary: proofOut.summary });
          }
          await checkpoint("after_stage:proof");
        }

        // --- Stage: grade ---
        currentStage = "grade";
        const postProofState = replayJournal(runPaths.journalPath).state;
        const passedGradeOnHead = postProofState.grades.find(
          (g) => g.headSha === headSha && (g.status === "passed" || g.status === "skipped_no_contract"),
        );
        if (passedGradeOnHead) {
          if (!postProofState.completedStages.includes("grade")) {
            append("transition_completed", "grade", `${runId}:grade:completed`, { headSha });
          }
        } else {
          await checkpoint("before_stage:grade");
          const latestGradeOnHead = postProofState.grades.filter((g) => g.headSha === headSha).at(-1);
          const resumedGradeLimitAfterFailure =
            latestGradeOnHead !== undefined &&
            latestGradeOnHead.status === "failed" &&
            postProofState.stopResumptions.some(
              (r) => r.stage === "grade" && r.recordedSeq > latestGradeOnHead.recordedSeq && !r.gradeConfig,
            );
          const existingGradeFailedCount = postProofState.grades.filter((g) => g.status === "failed").length;
          if (resumedGradeLimitAfterFailure && existingGradeFailedCount <= maxGradeFixRounds) {
            const ruleList = latestGradeOnHead.failedRuleIds.join(", ");
            const fixed = await executeDurableFix({
              stage: "grade",
              attempt: existingGradeFailedCount,
              headSha,
              branch,
              baseBranch,
              failedRuleIds: latestGradeOnHead.failedRuleIds,
              feedback:
                latestGradeOnHead.reason ??
                `Answer-key grade failed on commit ${headSha}. Failed rule IDs: ${ruleList || "(none)"}.`,
            });
            headSha = fixed.newHeadSha;
            if (fixed.claims) claims = fixed.claims;
            continue;
          }
          const attempt = postProofState.grades.length + 1;
          if (postProofState.keyStage?.decision === "skipped_no_contract") {
            append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
              attempt,
              headSha,
              status: "skipped_no_contract",
              failedRuleIds: [],
              reason:
                postProofState.keyStage.skipReason ??
                "Both independent cross-family key writers returned no_contract.",
            });
          } else {
            const keyStage = postProofState.keyStage;
            if (!keyStage || keyStage.decision !== "contract_required") {
              throw new Error("Grade stage requires a completed key stage decision.");
            }
            const lockedSpec = keyStage.lockedSpec;
            // S2: Mode was resolved once in runKeyStage (including any CLI override and base-probe fallback); honor lockedSpec.gradeMode.
            const effectiveMode = lockedSpec ? lockedSpec.gradeMode : (persistedGradeCfg?.mode ?? "oracle-grade");
            const cliRunner = persistedGradeCfg?.runnerCommand?.trim() || undefined;
            const candidateRunner = postProofState.build?.gradeRunner;

            if (!opts.grader && lockedSpec && !cliRunner) {
              let shimError: string | undefined;
              if (!candidateRunner) {
                shimError =
                  `Builder did not report a structured grade_runner descriptor for locked entry point '${lockedSpec.entryPoint.name}' (${lockedSpec.entryPoint.kind}). Commit a tracked runner shim and submit grade_runner via t3_submit_output.`;
              } else {
                const shimCheck = await verifyRunnerShimOnCommit({
                  repoRoot,
                  commitSha: headSha,
                  workRoot: join(runPaths.runDir, "shim-verify"),
                  runDir: runPaths.runDir,
                  runner: candidateRunner,
                  fixtures: lockedSpec.publicFixtures,
                  label: "candidate runner shim",
                });
                if (!shimCheck.ok) {
                  shimError = `Candidate runner shim verification failed on commit ${headSha.slice(0, 12)}: ${shimCheck.reason}`;
                }
              }
              if (shimError) {
                append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
                  attempt,
                  headSha,
                  status: "failed",
                  backend: "local",
                  failedRuleIds: ["runner_shim_invalid"],
                  canaryLeaked: false,
                  reason: shimError,
                });
                const failedCount = replayJournal(runPaths.journalPath).state.grades.filter(
                  (g) => g.status === "failed",
                ).length;
                if (failedCount > maxGradeFixRounds) {
                  return {
                    ok: false,
                    stoppedState: stopRun(
                      "grade",
                      "grade_fix_limit_reached",
                      `Candidate runner shim verification failed on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s): ${shimError}. Resume with \`fullsend resume ${runId} --extend-limit <N>\` or \`--answer "<guidance>"\`.`,
                      { headSha, failedRuleIds: ["runner_shim_invalid"] },
                    ),
                  };
                }
                const fixed = await executeDurableFix({
                  stage: "grade",
                  attempt: failedCount,
                  headSha,
                  branch,
                  baseBranch,
                  failedRuleIds: ["runner_shim_invalid"],
                  feedback: shimError,
                });
                headSha = fixed.newHeadSha;
                if (fixed.claims) claims = fixed.claims;
                continue;
              }
            }

            const effectiveRunnerCommand =
              cliRunner ??
              (candidateRunner
                ? formatEffectiveRunnerCommand(candidateRunner, { repoRoot, commitSha: headSha, runDir: runPaths.runDir })
                : undefined);
            const effectiveBaseRunnerCommand =
              persistedGradeCfg?.baseRunnerCommand?.trim() ||
              (lockedSpec?.baseRunner
                ? formatEffectiveRunnerCommand(lockedSpec.baseRunner, { repoRoot, commitSha: baseSha, runDir: runPaths.runDir })
                : undefined);
            const effectiveInputsPath = persistedGradeCfg?.inputsPath?.trim() || undefined;
            const effectiveInputGen = effectiveInputsPath
              ? undefined
              : persistedGradeCfg?.inputGen?.trim() || lockedSpec?.inputGenCommand || undefined;
            const effectiveOracleFiles = effectiveMode === "oracle-grade" ? lockedSpec?.oracleFiles : undefined;
            const requiredRules = lockedSpec
              ? normalizeRuleIds(lockedSpec.rules)
              : normalizeRuleIds([...keyStage.keyWriterA.rules, ...keyStage.keyWriterB.rules]);

            const existingResolutionsPath =
              postProofState.oracleResolutionsPath ?? lockedSpec?.resolutionsPath ?? undefined;
            const gradeOracleAmbiguityResumptions = postProofState.stopResumptions.filter(
              (r) => r.stage === "grade" && r.stopReason === "key_oracle_ambiguous",
            );
            const pinnedGradeSeed =
              postProofState.pinnedGradeDraws?.[`${headSha}:${attempt}`] ??
              (priorStoppedBeforeResume?.stage === "grade" &&
              priorStoppedBeforeResume.stopReason === "key_oracle_ambiguous" &&
              priorStoppedBeforeResume.drawSeed
                ? priorStoppedBeforeResume.drawSeed
                : undefined);

            const activeGrader: Grader =
              opts.grader ??
              new KeytoolGrader({
                mode: effectiveMode,
                runnerCommand: effectiveRunnerCommand,
                baseRunnerCommand: effectiveBaseRunnerCommand,
                inputsPath: effectiveInputsPath,
                inputGen: effectiveInputGen,
                ...(existingResolutionsPath ? { resolutionsPath: existingResolutionsPath } : {}),
                receiptOutDir: join(runPaths.runDir, "grade-receipts"),
                env,
              });

            if (activeGrader instanceof KeytoolGrader && !activeGrader.isConfigured()) {
              const modeHint =
                effectiveMode === "old-code-grade"
                  ? `For old-code-grade, provide --grade-base-runner "<cmd>", --grade-runner "<cmd>", and either --grade-inputs <path> or --grade-input-gen "<cmd>" (not both).`
                  : `Provide --grade-runner "<cmd>" and either --grade-inputs <path> or --grade-input-gen "<cmd>" (not both; for old-code-grade also pass --grade-mode old-code-grade --grade-base-runner "<cmd>").`;
              return {
                ok: false,
                stoppedState: stopRun(
                  "grade",
                  "grade_config_required",
                  `Key writers determined a deterministic contract is required, but candidate grader configuration is missing or invalid. Resume with \`fullsend resume ${runId}\` and: ${modeHint}`,
                  { headSha },
                ),
              };
            }

            if (effectiveRunnerCommand) {
              append("grade_plan_recorded", "grade", `${runId}:grade:plan:${attempt}:${headSha.slice(0, 12)}`, {
                headSha,
                mode: effectiveMode,
                runnerCommand: effectiveRunnerCommand,
                ...(effectiveBaseRunnerCommand ? { baseRunnerCommand: effectiveBaseRunnerCommand } : {}),
                ...(effectiveInputsPath ? { inputsPath: effectiveInputsPath } : {}),
                ...(effectiveInputGen ? { inputGen: effectiveInputGen } : {}),
                ...(effectiveOracleFiles && effectiveOracleFiles.length > 0
                  ? { oracleFiles: effectiveOracleFiles }
                  : {}),
                ...(pinnedGradeSeed ? { drawSeed: pinnedGradeSeed } : {}),
                ...(existingResolutionsPath ? { resolutionsPath: existingResolutionsPath } : {}),
                requiredRules,
              });
            }

            const buildGradeRequest = (reqOpts?: {
              readonly oracleACmd?: string | null;
              readonly oracleBCmd?: string | null;
              readonly oracleFiles?: ReadonlyArray<string>;
              readonly seed?: string;
              readonly resolutionsPath?: string;
            }): GradeRequest => {
              const keyOracles: KeyOracleSpec[] = [];
              const cmdA = reqOpts?.oracleACmd !== undefined ? reqOpts.oracleACmd : keyStage.keyWriterA.oracleCommand;
              const cmdB = reqOpts?.oracleBCmd !== undefined ? reqOpts.oracleBCmd : keyStage.keyWriterB.oracleCommand;
              if (cmdA) {
                keyOracles.push({
                  role: "key_writer_a",
                  family: keyStage.keyWriterA.family,
                  oracleCommand: cmdA,
                  rules: requiredRules,
                  reason: keyStage.keyWriterA.reason,
                });
              }
              if (cmdB) {
                keyOracles.push({
                  role: "key_writer_b",
                  family: keyStage.keyWriterB.family,
                  oracleCommand: cmdB,
                  rules: requiredRules,
                  reason: keyStage.keyWriterB.reason,
                });
              }
              const files = reqOpts?.oracleFiles ?? effectiveOracleFiles;
              const resPath = reqOpts?.resolutionsPath ?? existingResolutionsPath;
              const existingSharedBrief = join(runPaths.runDir, "shared-brief.md");
              const sharedFiles = keyStage.lockedSpec
                ? [
                    existsSync(existingSharedBrief)
                      ? existingSharedBrief
                      : writeSharedContractBrief(runPaths.runDir, {
                          ...keyStage.lockedSpec,
                          includeProtocolSnippet: false,
                        }),
                  ]
                : undefined;
              return {
                runId,
                repoRoot,
                baseCommitSha: baseSha,
                headCommitSha: headSha,
                requestSha256,
                oracles: buildOracleSpecsFromKeyStage(keyOracles, lock),
                ...(files && files.length > 0 ? { oracleFiles: files } : {}),
                ...(requiredRules.length > 0 ? { requiredRules } : {}),
                ...(reqOpts?.seed ? { seed: reqOpts.seed } : {}),
                ...(resPath ? { resolutionsPath: resPath } : {}),
                requestPath: runPaths.requestPath,
                ...(sharedFiles ? { sharedFiles } : {}),
                trackedFiles: listExistingChangedFiles(repoRoot, baseSha, headSha),
                attempt,
              };
            };

            let activeGradeReq = buildGradeRequest({
              ...(pinnedGradeSeed ? { seed: pinnedGradeSeed } : {}),
              ...(existingResolutionsPath ? { resolutionsPath: existingResolutionsPath } : {}),
            });
            let finalOracleFilesForPlan = effectiveOracleFiles;
            let gradeRes: GradeResult | undefined;
            try {
              gradeRes = await activeGrader.grade(activeGradeReq);
            } catch (gradeErr) {
              if (!(gradeErr instanceof GradeOracleDisagreementError)) {
                throw gradeErr;
              }
              // Item 5: keytool exit 3 at grade follows the EXACT same path as pre-build cross-check:
              // pin draw seed durably -> 1 independent isolated author repair on separate paths validated against full draw ->
              // replay exact --seed -> per-case third-family arbiter -> replay --seed --resolutions.
              const oraclesDir = join(runPaths.runDir, "oracles");
              let activeReport: OracleDisagreementReport = gradeErr.report;
              if (postProofState.pinnedGradeDraws?.[`${headSha}:${attempt}`] !== activeReport.drawSeed) {
                append(
                  "grade_draw_pinned",
                  "grade",
                  `${runId}:grade:draw-pinned:${headSha.slice(0, 12)}:a${attempt}`,
                  {
                    headSha,
                    attempt,
                    drawSeed: activeReport.drawSeed,
                  },
                );
              }
              const gradeOwnerClarifications = gradeOracleAmbiguityResumptions
                .map((r) => r.answer)
                .filter((a): a is string => typeof a === "string" && a.trim().length > 0);
              const gradeOwnerSection =
                gradeOwnerClarifications.length > 0
                  ? buildOwnerClarificationsSection(gradeOwnerClarifications)
                  : undefined;
              const resumeGen = gradeOracleAmbiguityResumptions.length;
              const resumeBriefSuffix = resumeGen > 0 ? `-r${resumeGen}` : "";
              const resumeCidSuffix = resumeGen > 0 ? `:r${resumeGen}` : "";

              const lockedOracleACmd = keyStage.keyWriterA.oracleCommand;
              const lockedOracleBCmd = keyStage.keyWriterB.oracleCommand;
              const lockedOracleFiles = effectiveOracleFiles;
              let activeOracleACmd = lockedOracleACmd;
              let activeOracleBCmd = lockedOracleBCmd;
              let activeOracleFiles = lockedOracleFiles;
              let activeResolutionsPath = existingResolutionsPath;

              // Step 1: 1 independent isolated author repair when Phase 4b oracle files exist on disk.
              // Writes repaired candidates to separate immutable paths and validates on the FULL pinned draw
              // (public fixtures + full drawn cases + disagreement cases) so a broken repair NEVER corrupts locked oracles.
              if (
                effectiveMode === "oracle-grade" &&
                lockedSpec &&
                lockedOracleFiles &&
                lockedOracleFiles.length >= 2 &&
                lockedOracleACmd &&
                lockedOracleBCmd
              ) {
                const rawDisagreementCasesJson = `[${activeReport.disagreements
                  .map((d) => {
                    const rawInput = d.input_json ?? JSON.stringify(d.input);
                    return `{"layer":${JSON.stringify(d.layer)},"rule":${JSON.stringify(d.rule_a)},"input":${rawInput}}`;
                  })
                  .join(",")}]`;
                const rawValidationSources: string[] = [
                  JSON.stringify(lockedSpec.publicFixtures),
                  rawDisagreementCasesJson,
                ];
                let fullDrawReplayErr: string | undefined;
                if (effectiveInputsPath) {
                  const resolvedInputsPath = resolvePath(repoRoot, effectiveInputsPath);
                  if (!existsSync(resolvedInputsPath)) {
                    fullDrawReplayErr = `Locked grade inputs file is missing for grade-repair validation: ${resolvedInputsPath}`;
                  } else {
                    try {
                      rawValidationSources.push(readFileSync(resolvedInputsPath, "utf8"));
                    } catch (readErr) {
                      fullDrawReplayErr = `Failed to read locked grade inputs file for grade-repair validation (${resolvedInputsPath}): ${readErr instanceof Error ? readErr.message : String(readErr)}`;
                    }
                  }
                } else if (effectiveInputGen) {
                  const fullDraw = await drawSeededInputCasesFromCommand(
                    effectiveInputGen,
                    activeReport.drawSeed,
                    attempt,
                    requiredRules,
                    repoRoot,
                  );
                  if (!fullDraw.ok) {
                    fullDrawReplayErr = `Failed to replay pinned grade draw (seed=${activeReport.drawSeed}, attempt=${attempt}) via ${effectiveInputGen}: ${fullDraw.reason}`;
                  } else {
                    rawValidationSources.push(fullDraw.rawStdout);
                  }
                }
                if (fullDrawReplayErr) {
                  return {
                    ok: false,
                    stoppedState: stopRun("grade", "key_oracle_protocol_failed", fullDrawReplayErr, {
                      headSha,
                      drawSeed: activeReport.drawSeed,
                      disagreementIds: activeReport.disagreements.map((d) => d.id),
                      error: fullDrawReplayErr,
                    }),
                  };
                }
                const mergedValidation = await mergeRawCasesWithPython({ rawSources: rawValidationSources });
                if (!mergedValidation.ok) {
                  const mergeErr = `Failed to assemble full grade-repair validation batch (seed=${activeReport.drawSeed}, attempt=${attempt}): ${mergedValidation.reason}`;
                  return {
                    ok: false,
                    stoppedState: stopRun("grade", "key_oracle_protocol_failed", mergeErr, {
                      headSha,
                      drawSeed: activeReport.drawSeed,
                      disagreementIds: activeReport.disagreements.map((d) => d.id),
                      error: mergeErr,
                    }),
                  };
                }
                const validationCases: PublicFixtureCase[] = [
                  ...lockedSpec.publicFixtures,
                  ...activeReport.disagreements.map((d) => ({ layer: d.layer, rule: d.rule_a, input: d.input })),
                ];
                const pathA = lockedOracleFiles[0]!;
                const pathB = lockedOracleFiles[1]!;
                const repairPathPrefix = `grade-repair-${headSha.slice(0, 12)}-a${attempt}${resumeBriefSuffix}`;
                const repaired = await repairOracleAuthorsForDisagreements({
                  runId,
                  runDir: runPaths.runDir,
                  requestPath: runPaths.requestPath,
                  journalPath: runPaths.journalPath,
                  repoRoot,
                  baseSha,
                  expectedRequestSha256: requestSha256,
                  lock,
                  capabilities: caps,
                  client,
                  oraclesDir,
                  lockedSpec,
                  disagreements: activeReport.disagreements,
                  validationCases,
                  validationPayloadJson: mergedValidation.runnerPayloadJson,
                  validationExpectedCount: mergedValidation.caseCount,
                  outputPathPrefix: repairPathPrefix,
                  existingOracleA: {
                    language: inferOracleLanguageFromPath(pathA),
                    path: pathA,
                    command: lockedOracleACmd,
                  },
                  existingOracleB: {
                    language: inferOracleLanguageFromPath(pathB),
                    path: pathB,
                    command: lockedOracleBCmd,
                  },
                  briefIdPrefix: `grade-oracle-repair-${headSha.slice(0, 12)}-a${attempt}${resumeBriefSuffix}`,
                  cidPrefix: `fullsend:${runId}:grade:oracle-disagreement-repair:${headSha}:${activeReport.drawSeed}:a${attempt}${resumeCidSuffix}`,
                  waitPollTimeoutMs: opts.waitPollTimeoutMs,
                  noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
                  wallTimeoutMs: opts.checkerWallTimeoutMs,
                  now: opts.nowMsFn,
                  sleep: opts.sleepMsFn,
                  runtimeMode: opts.checkerRuntimeMode,
                  ...(gradeOwnerSection ? { ownerClarificationSection: gradeOwnerSection } : {}),
                });
                const candidateOracleACmd = repaired.oracleA.command;
                const candidateOracleBCmd = repaired.oracleB.command;
                const candidateOracleFiles = [repaired.oracleA.path, repaired.oracleB.path];

                const candidateGradeReq = buildGradeRequest({
                  oracleACmd: candidateOracleACmd,
                  oracleBCmd: candidateOracleBCmd,
                  oracleFiles: candidateOracleFiles,
                  seed: activeReport.drawSeed,
                  resolutionsPath: activeResolutionsPath,
                });
                try {
                  gradeRes = await activeGrader.grade(candidateGradeReq);
                  activeGradeReq = candidateGradeReq;
                  activeOracleACmd = candidateOracleACmd;
                  activeOracleBCmd = candidateOracleBCmd;
                  activeOracleFiles = candidateOracleFiles;
                  finalOracleFilesForPlan = activeOracleFiles;
                  append(
                    "oracle_disagreements_resolved",
                    "grade",
                    `${runId}:grade:oracle-repaired:${headSha.slice(0, 12)}:a${attempt}${resumeCidSuffix}`,
                    {
                      phase: "grade",
                      headSha,
                      attempt,
                      drawSeed: activeReport.drawSeed,
                      resolvedByAuthorRepair: true,
                      oracleACommand: activeOracleACmd,
                      oracleBCommand: activeOracleBCmd,
                      oracleFiles: activeOracleFiles,
                    },
                  );
                } catch (afterRepairErr) {
                  if (afterRepairErr instanceof GradeOracleDisagreementError) {
                    // Candidate repaired oracles passed full-draw protocol and narrowed disagreements -> adopt them for arbitration.
                    activeOracleACmd = candidateOracleACmd;
                    activeOracleBCmd = candidateOracleBCmd;
                    activeOracleFiles = candidateOracleFiles;
                    finalOracleFilesForPlan = activeOracleFiles;
                    activeReport = afterRepairErr.report;
                  } else {
                    // Candidate repair failed protocol on the full pinned draw -> keep untouched locked oracles for arbitration!
                    activeOracleACmd = lockedOracleACmd;
                    activeOracleBCmd = lockedOracleBCmd;
                    activeOracleFiles = lockedOracleFiles;
                    finalOracleFilesForPlan = lockedOracleFiles;
                  }
                }
              }

              // Step 2: Per-case third-family arbiter ruling for any remaining disagreements.
              if (!gradeRes) {
                const entryPoint = lockedSpec?.entryPoint ?? {
                  kind: "function" as const,
                  name: "contract",
                  signature: "contract(input) -> output",
                  input_schema: "JSON object input",
                  output_schema: "JSON output",
                };
                const arbRes = await resolveOracleDisagreementsWithArbiter({
                  runId,
                  runDir: runPaths.runDir,
                  requestPath: runPaths.requestPath,
                  journalPath: runPaths.journalPath,
                  repoRoot,
                  baseSha,
                  expectedRequestSha256: requestSha256,
                  lock,
                  capabilities: caps,
                  client,
                  oraclesDir,
                  journalStage: "grade",
                  phase: "grade",
                  entryPoint,
                  rules: requiredRules,
                  modelA: activeReport.modelA,
                  modelB: activeReport.modelB,
                  disagreements: activeReport.disagreements,
                  briefId: `grade-oracle-arbiter-${headSha.slice(0, 12)}-a${attempt}${resumeBriefSuffix}`,
                  clientRequestId: `fullsend:${runId}:grade:oracle-arbiter:${headSha}:${activeReport.drawSeed}:a${attempt}${resumeCidSuffix}`,
                  transitionId: `${runId}:grade:oracle-disagreements-resolved:${headSha.slice(0, 12)}:a${attempt}${resumeCidSuffix}`,
                  headSha,
                  attempt,
                  drawSeed: activeReport.drawSeed,
                  ...(activeOracleACmd ? { oracleACommand: activeOracleACmd } : {}),
                  ...(activeOracleBCmd ? { oracleBCommand: activeOracleBCmd } : {}),
                  ...(activeOracleFiles && activeOracleFiles.length > 0 ? { oracleFiles: activeOracleFiles } : {}),
                  waitPollTimeoutMs: opts.waitPollTimeoutMs,
                  noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
                  wallTimeoutMs: opts.checkerWallTimeoutMs,
                  now: opts.nowMsFn,
                  sleep: opts.sleepMsFn,
                  runtimeMode: opts.checkerRuntimeMode,
                  ...(gradeOwnerSection ? { ownerClarificationSection: gradeOwnerSection } : {}),
                });
                if (arbRes.status === "ambiguous") {
                  const ambIds = arbRes.ambiguousRulings.map((r) => r.id);
                  return {
                    ok: false,
                    stoppedState: stopRun(
                      "grade",
                      "key_oracle_ambiguous",
                      `Independent oracles disagreed on grade draw seed '${activeReport.drawSeed}' and the third-family arbiter ruled ${ambIds.length} case(s) ambiguous (${ambIds.join(", ")}): ${arbRes.reason}. Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
                      {
                        headSha,
                        drawSeed: activeReport.drawSeed,
                        disagreementIds: ambIds,
                        reason: arbRes.reason,
                      },
                    ),
                  };
                }
                activeResolutionsPath = arbRes.resolutionsPath;
                finalOracleFilesForPlan = activeOracleFiles;
                activeGradeReq = buildGradeRequest({
                  oracleACmd: activeOracleACmd,
                  oracleBCmd: activeOracleBCmd,
                  oracleFiles: activeOracleFiles,
                  seed: activeReport.drawSeed,
                  resolutionsPath: activeResolutionsPath,
                });
                try {
                  gradeRes = await activeGrader.grade(activeGradeReq);
                } catch (postArbErr) {
                  if (postArbErr instanceof GradeOracleDisagreementError) {
                    const remainingIds = postArbErr.report.disagreements.map((d) => d.id);
                    return {
                      ok: false,
                      stoppedState: stopRun(
                        "grade",
                        "key_oracle_protocol_failed",
                        `Oracles still reported unresolved disagreement(s) (${remainingIds.join(", ")}) after author repair and third-family arbiter resolutions on draw seed '${postArbErr.report.drawSeed}' (possible non-deterministic oracle). Resume with \`fullsend resume ${runId}\`.`,
                        {
                          headSha,
                          drawSeed: postArbErr.report.drawSeed,
                          disagreementIds: remainingIds,
                          error: postArbErr.message,
                        },
                      ),
                    };
                  }
                  throw postArbErr;
                }
              }
            }
            assertCommitLockedGradeResult(activeGradeReq, gradeRes);

            const recordedDrawSeed = gradeRes.drawSeed ?? activeGradeReq.seed;
            const recordedResolutionsPath = activeGradeReq.resolutionsPath;
            if (
              effectiveRunnerCommand &&
              (recordedDrawSeed || recordedResolutionsPath || finalOracleFilesForPlan !== effectiveOracleFiles)
            ) {
              append("grade_plan_recorded", "grade", `${runId}:grade:plan:final:${attempt}:${headSha.slice(0, 12)}`, {
                headSha,
                mode: effectiveMode,
                runnerCommand: effectiveRunnerCommand,
                ...(effectiveBaseRunnerCommand ? { baseRunnerCommand: effectiveBaseRunnerCommand } : {}),
                ...(effectiveInputsPath ? { inputsPath: effectiveInputsPath } : {}),
                ...(effectiveInputGen ? { inputGen: effectiveInputGen } : {}),
                ...(finalOracleFilesForPlan && finalOracleFilesForPlan.length > 0
                  ? { oracleFiles: finalOracleFilesForPlan }
                  : {}),
                ...(recordedDrawSeed ? { drawSeed: recordedDrawSeed } : {}),
                ...(recordedResolutionsPath ? { resolutionsPath: recordedResolutionsPath } : {}),
                requiredRules,
              });
            }

            append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
              attempt,
              headSha: gradeRes.headCommitSha,
              status: gradeRes.accepted ? "passed" : "failed",
              backend: gradeRes.backend,
              keySha256: gradeRes.keySha256,
              casesSha256: gradeRes.casesSha256,
              ...(recordedDrawSeed ? { drawSeed: recordedDrawSeed } : {}),
              ...(recordedResolutionsPath ? { resolutionsPath: recordedResolutionsPath } : {}),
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
                    `Grading failed on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s) (failed rules: ${gradeRes.failedRuleIds.join(", ") || "canary/unknown"}). Resume with \`fullsend resume ${runId} --extend-limit <N>\` or \`--answer "<guidance>"\`.`,
                    { headSha, failedRuleIds: gradeRes.failedRuleIds },
                  ),
                };
              }
              const ruleList = gradeRes.failedRuleIds.join(", ");
              const fixed = await executeDurableFix({
                stage: "grade",
                attempt: failedCount,
                headSha,
                branch,
                baseBranch,
                failedRuleIds: gradeRes.failedRuleIds,
                feedback: `Answer-key grade failed on commit ${headSha}. Failed rule IDs: ${ruleList || "(none)"}.`,
              });
              headSha = fixed.newHeadSha;
              if (fixed.claims) claims = fixed.claims;
              continue;
            }
          }
          if (!postProofState.completedStages.includes("grade")) {
            append("transition_completed", "grade", `${runId}:grade:completed`, { headSha });
          }
          await checkpoint("after_stage:grade");
        }

        // --- Stage: sweep ---
        currentStage = "sweep";
        const postGradeState = replayJournal(runPaths.journalPath).state;
        const passedSweepOnHead = postGradeState.sweeps.find(
          (s) => s.headSha === headSha && (s.status === "passed" || s.status === "skipped"),
        );
        if (passedSweepOnHead) {
          if (!postGradeState.completedStages.includes("sweep")) {
            append("transition_completed", "sweep", `${runId}:sweep:completed`, {
              headSha,
              status: passedSweepOnHead.status,
            });
          }
        } else {
          await checkpoint("before_stage:sweep");
          const latestSweepOnHead = postGradeState.sweeps.filter((s) => s.headSha === headSha).at(-1);
          const resumedSweepLimitAfterFailure =
            latestSweepOnHead !== undefined &&
            latestSweepOnHead.status === "failed" &&
            postGradeState.stopResumptions.some(
              (r) => r.stage === "sweep" && r.recordedSeq > latestSweepOnHead.recordedSeq && !r.sweepConfig,
            );
          const existingSweepFailedCount = postGradeState.sweeps.filter((s) => s.status === "failed").length;
          if (resumedSweepLimitAfterFailure && existingSweepFailedCount <= maxSweepFixRounds) {
            const fixed = await executeDurableFix({
              stage: "sweep",
              attempt: existingSweepFailedCount,
              headSha,
              branch,
              baseBranch,
              feedback: `Regression sweep failed on commit ${headSha}: ${latestSweepOnHead.reason}${latestSweepOnHead.unexplainedGroups.length > 0 ? ` (unexplained: ${latestSweepOnHead.unexplainedGroups.join(", ")})` : ""}`,
            });
            headSha = fixed.newHeadSha;
            if (fixed.claims) claims = fixed.claims;
            continue;
          }
          const attempt = postGradeState.sweeps.length + 1;
          const sweepDiffBase =
            (postGradeState.mergeBaseUpdateCount ?? 0) > 0
              ? resolveEffectiveDiffBase(repoRoot, baseBranch, headSha, baseSha, env)
              : baseSha;
          const sweepOut = await sweepRunner({
            runId,
            repoRoot,
            baseSha: sweepDiffBase,
            headSha,
            baseBranch,
            sweepConfig: postGradeState.sweepConfig,
            gatePath: opts.gatePath,
            env,
            attempt,
          });
          const unexplained = sweepOut.unexplainedGroups ?? [];
          const sweepPassed =
            sweepOut.status === "skipped" || (sweepOut.status === "passed" && unexplained.length === 0);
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
            if (sweepOut.needsAdapter) {
              return {
                ok: false,
                stoppedState: stopRun(
                  "sweep",
                  "sweep_adapter_required",
                  `A regression sweep is required for this change (${sweepOut.reason}), but no sweep configuration was supplied. Resume with \`fullsend resume ${runId} --sweep-dir <work folder> --sweep-new-cmd "<cmd>"\`.`,
                  { headSha, contractPath: sweepOut.contractPath, unexplainedGroups: unexplained },
                ),
              };
            }
            const failedCount = replayJournal(runPaths.journalPath).state.sweeps.filter(
              (s) => s.status === "failed",
            ).length;
            if (failedCount > maxSweepFixRounds) {
              return {
                ok: false,
                stoppedState: stopRun(
                  "sweep",
                  "sweep_fix_limit_reached",
                  `Regression sweep found unexplained groups on head ${headSha.slice(0, 12)} (${unexplained.join(", ") || sweepOut.reason}) after ${failedCount} attempt(s). Resume with \`fullsend resume ${runId} --extend-limit <N>\` or \`--answer "<guidance>"\`.`,
                  { headSha, unexplainedGroups: unexplained },
                ),
              };
            }
            const fixed = await executeDurableFix({
              stage: "sweep",
              attempt: failedCount,
              headSha,
              branch,
              baseBranch,
              feedback: `Regression sweep failed on commit ${headSha}: ${sweepOut.reason}${unexplained.length > 0 ? ` (unexplained: ${unexplained.join(", ")})` : ""}`,
            });
            headSha = fixed.newHeadSha;
            if (fixed.claims) claims = fixed.claims;
            continue;
          }
          if (!postGradeState.completedStages.includes("sweep")) {
            append("transition_completed", "sweep", `${runId}:sweep:completed`, { headSha, status: sweepOut.status });
          }
          await checkpoint("after_stage:sweep");
        }

        // --- Stage: integrity ---
        currentStage = "integrity";
        const postSweepState = replayJournal(runPaths.journalPath).state;
        const passedIntegrityOnHead = postSweepState.integrityRuns.find(
          (i) => i.headSha === headSha && (i.status === "clean" || i.status === "passed"),
        );
        if (passedIntegrityOnHead) {
          if (!postSweepState.completedStages.includes("integrity")) {
            append("transition_completed", "integrity", `${runId}:integrity:completed`, { headSha });
          }
        } else {
          await checkpoint("before_stage:integrity");
          const latestIntegrityOnHead = postSweepState.integrityRuns.filter((i) => i.headSha === headSha).at(-1);
          const resumedIntegrityLimitAfterFailure =
            latestIntegrityOnHead !== undefined &&
            latestIntegrityOnHead.status === "changes_required" &&
            postSweepState.stopResumptions.some(
              (r) => r.stage === "integrity" && r.recordedSeq > latestIntegrityOnHead.recordedSeq,
            );
          const existingIntegrityFailedCount = postSweepState.integrityRuns.filter(
            (i) => i.status === "changes_required",
          ).length;
          if (resumedIntegrityLimitAfterFailure && existingIntegrityFailedCount <= maxIntegrityFixRounds) {
            const blocking = latestIntegrityOnHead.rulings.filter(
              (r) => r.ruling === "REPLACE" || r.ruling === "REVERT",
            );
            const resumedTriggeredCats = [
              ...new Set(
                blocking
                  .map((b) => b.category)
                  .filter(
                    (c): c is string =>
                      typeof c === "string" && postSweepState.generalRuleCategories.includes(c),
                  ),
              ),
            ];
            const resumedGeneralRule =
              resumedTriggeredCats.length > 0
                ? `\n\n${buildGeneralRuleBuilderInstruction(resumedTriggeredCats)}`
                : "";
            const fixed = await executeDurableFix({
              stage: "integrity",
              attempt: existingIntegrityFailedCount,
              headSha,
              branch,
              baseBranch,
              feedback: `Test-integrity rulings require changes on commit ${headSha}:\n${blocking.map((b) => `- ${b.flagId} ${b.ruling}${b.rule ? ` ${b.rule}` : ""}${b.category ? ` (category=${b.category})` : ""}: ${b.reason}${b.alternative ? ` Alternative: ${b.alternative}` : ""}`).join("\n")}${resumedGeneralRule}`,
            });
            headSha = fixed.newHeadSha;
            if (fixed.claims) claims = fixed.claims;
            continue;
          }
          const attempt = postSweepState.integrityRuns.length + 1;
          const integrityDiffBase =
            (postSweepState.mergeBaseUpdateCount ?? 0) > 0
              ? resolveEffectiveDiffBase(repoRoot, baseBranch, headSha, baseSha, env)
              : baseSha;
          const scan = await integrityScanner({
            runId,
            runDir: runPaths.runDir,
            repoRoot,
            baseSha: integrityDiffBase,
            headSha,
            attempt,
          });
          if (scan.flags.length === 0) {
            append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
              attempt,
              headSha,
              baseSha: integrityDiffBase,
              status: "clean",
              flags: [],
              rulings: [],
              cachedFlagIds: [],
              judgedFlagIds: [],
            });
          } else {
            // Item 13: Reuse genuine KEEP rulings cached by flag content hash from earlier attempts in this run.
            const expectedJudgeModel = lock.roles.integrity_judge.model;
            const keepCache = buildIntegrityKeepCache(postSweepState.integrityRuns, integrityDiffBase, expectedJudgeModel);
            const enrichedFlags = scan.flags.map((f) => ({
              flag: f,
              contentHash: f.cacheable === false ? undefined : computeIntegrityFlagContentHash(integrityDiffBase, f),
            }));
            const cachedByFlagId = new Map<string, CachedIntegrityKeepRuling>();
            let flagsToJudge: Array<{ readonly flag: IntegrityScanFlag; readonly contentHash?: string }> = [];
            const integrityCid = `fullsend:${runId}:integrity:${attempt}:${headSha}`;
            const existingIntegrityChecker = postSweepState.checkers[integrityCid];
            let reusedExistingBrief:
              | {
                  readonly briefId: string;
                  readonly briefPath: string;
                  readonly briefSha256: string;
                  readonly requestSha256: string;
                }
              | undefined;
            let existingDispatchedFlagIds: Set<string> | null = null;
            if (existingIntegrityChecker?.briefId && existingIntegrityChecker.briefSha256) {
              const candidateBriefPath = join(runPaths.runDir, "briefs", `${existingIntegrityChecker.briefId}.md`);
              if (existsSync(candidateBriefPath)) {
                const candidateBytes = readFileSync(candidateBriefPath);
                if (sha256Bytes(candidateBytes) === existingIntegrityChecker.briefSha256) {
                  reusedExistingBrief = {
                    briefId: existingIntegrityChecker.briefId,
                    briefPath: candidateBriefPath,
                    briefSha256: existingIntegrityChecker.briefSha256,
                    requestSha256: existingIntegrityChecker.requestSha256 ?? requestSha256,
                  };
                  // Recover exact dispatched flag IDs strictly from the verified code-assembled scan section
                  // (never matching against the verbatim user request or builder claims!).
                  const extracted = extractDispatchedIntegrityFlagIds(
                    candidateBytes,
                    readFileSync(runPaths.requestPath),
                  );
                  existingDispatchedFlagIds = extracted ? new Set(extracted) : null;
                }
              }
            }

            if (reusedExistingBrief && existingDispatchedFlagIds === null) {
              // Unrecognized existing brief format: fail safe by requiring all scanned flags from the existing checker.
              flagsToJudge = [...enrichedFlags];
            } else {
              for (const entry of enrichedFlags) {
                if (existingDispatchedFlagIds?.has(entry.flag.id)) {
                  // This flag was explicitly dispatched to the existing checker (e.g. legacy completed REVERT):
                  // NEVER skip it via an older cache entry!
                  flagsToJudge.push(entry);
                  continue;
                }
                if (entry.flag.cacheable === false || !entry.contentHash) {
                  flagsToJudge.push(entry);
                  continue;
                }
                const hit = keepCache.get(`${entry.flag.id}:${entry.contentHash}`);
                if (hit) {
                  cachedByFlagId.set(entry.flag.id, hit);
                } else {
                  flagsToJudge.push(entry);
                }
              }
            }

            if (flagsToJudge.length === 0) {
              const mergedCachedRulings = enrichedFlags.map(({ flag, contentHash }) => {
                const cached = cachedByFlagId.get(flag.id)!;
                return {
                  flagId: flag.id,
                  ruling: "KEEP" as const,
                  ...(cached.rule ? { rule: cached.rule } : {}),
                  ...(cached.category ? { category: cached.category } : {}),
                  ...(contentHash ? { contentHash } : {}),
                  reason: cached.reason,
                  alternative: null,
                };
              });
              append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
                attempt,
                headSha,
                baseSha: integrityDiffBase,
                status: "passed",
                flags: scan.flags.map((f) => f.id),
                rulings: mergedCachedRulings,
                cachedFlagIds: scan.flags.map((f) => f.id),
                judgedFlagIds: [],
                judgeModel: expectedJudgeModel,
              });
            } else {
              const expectedFlagIds = flagsToJudge.map((e) => e.flag.id);
              const flagLines = flagsToJudge.map((e) => formatIntegrityScanFlagForBrief(e.flag)).join("\n\n");
              const earlierRulingsSection =
                cachedByFlagId.size > 0
                  ? `\n\nEarlier rulings (reused from cache for ${cachedByFlagId.size} unchanged KEEP flag(s); judge ONLY the ${flagsToJudge.length} flag(s) listed above and do NOT include cached IDs in \`rulings\`):\n${[...cachedByFlagId.values()].map((c) => `* ${c.flagId} KEEP${c.rule ? ` ${c.rule}` : ""}: ${c.reason}`).join("\n")}`
                  : "\n\nEarlier rulings: none";
              const briefId = `integrity-${attempt}-${headSha.slice(0, 12)}`;
              const briefRef =
                reusedExistingBrief ??
                (() => {
                  const assembled = assembleBrief({
                    runDir: runPaths.runDir,
                    requestPath: runPaths.requestPath,
                    expectedRequestSha256: requestSha256,
                    role: "integrity_judge",
                    briefId,
                    baseSha: integrityDiffBase,
                    headSha,
                    findingContext: `Test-integrity scan flags:\n${flagLines}${earlierRulingsSection}`,
                    builderClaims: claims,
                  });
                  return {
                    briefId: assembled.briefId,
                    briefPath: assembled.briefPath,
                    briefSha256: assembled.briefSha256,
                    requestSha256: assembled.requestSha256,
                  };
                })();
              // R-P14 + PY-1 ("code owns the judge's answer shape"): constrain flag_id to an enum of scanned IDs,
              // require rule (R1..R8) and non-empty alternative on REPLACE/REVERT, keep builder claims in separate
              // claim_rulings, and validate inside runChecker BEFORE cleanup so misses route through repair -> retry -> stop.
              const checked = await runChecker({
                runId,
                runDir: runPaths.runDir,
                requestPath: runPaths.requestPath,
                journalPath: runPaths.journalPath,
                repoRoot,
                role: "integrity_judge",
                commitSha: headSha,
                baseSha: integrityDiffBase,
                brief: briefRef,
                lock,
                capabilities: caps,
                client,
                clientRequestId: integrityCid,
                outputSchemaOverride: getIntegrityJudgeOutputSchema({
                  expectedFlagIds,
                  includeClaimRulings: true,
                }),
                validateOutputOverride: (raw, ctx) =>
                  validateIntegrityJudgeOutput(raw, {
                    expectedFlagIds,
                    ...(ctx?.replayingCompleted ? { allowLegacyMissingRuleAndAlternative: true } : {}),
                  }),
                waitPollTimeoutMs: opts.waitPollTimeoutMs,
                noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
                wallTimeoutMs: opts.checkerWallTimeoutMs,
                now: opts.nowMsFn,
                sleep: opts.sleepMsFn,
                runtimeMode: opts.checkerRuntimeMode,
              });

              const priorCategoryState = computeCategoryStateBeforeSeq(runPaths.journalPath);
              const blockingRaw = checked.output.rulings.filter(
                (r) => r.ruling === "REPLACE" || r.ruling === "REVERT",
              );
              const integrityCategoryPolicy = applyCategoryGeneralRulePolicy({
                priorCounts: priorCategoryState.counts,
                alreadyTriggered: priorCategoryState.triggeredCategories,
                items: blockingRaw.map((r) => ({
                  id: r.flag_id,
                  category: r.category,
                  blocking: true,
                  originalSeverity: r.ruling,
                })),
              });
              const downgradedIntegrityIds = new Set(integrityCategoryPolicy.downgraded.map((d) => d.findingId));
              const judgedByFlagId = new Map(checked.output.rulings.map((r) => [r.flag_id, r]));
              const rulings = enrichedFlags.map(({ flag, contentHash }) => {
                const cached = cachedByFlagId.get(flag.id);
                if (cached) {
                  return {
                    flagId: flag.id,
                    ruling: "KEEP" as const,
                    ...(cached.rule ? { rule: cached.rule } : {}),
                    ...(cached.category ? { category: cached.category } : {}),
                    ...(contentHash ? { contentHash } : {}),
                    reason: cached.reason,
                    alternative: null,
                  };
                }
                const r = judgedByFlagId.get(flag.id)!;
                if (downgradedIntegrityIds.has(r.flag_id) && (r.ruling === "REPLACE" || r.ruling === "REVERT")) {
                  return {
                    flagId: r.flag_id,
                    ruling: "KEEP" as const,
                    ...(r.rule ? { rule: r.rule } : {}),
                    category: r.category,
                    originalRuling: r.ruling,
                    downgradedToNit: true,
                    ...(contentHash ? { contentHash } : {}),
                    reason: `[downgraded to nit: category '${r.category}' reached ${CATEGORY_GENERAL_RULE_THRESHOLD}+] ${r.reason}`,
                    ...(r.alternative !== undefined ? { alternative: r.alternative } : {}),
                  };
                }
                return {
                  flagId: r.flag_id,
                  ruling: r.ruling,
                  ...(r.rule ? { rule: r.rule } : {}),
                  category: r.category,
                  ...(contentHash ? { contentHash } : {}),
                  reason: r.reason,
                  ...(r.alternative !== undefined ? { alternative: r.alternative } : {}),
                };
              });
              const blocking = rulings.filter((r) => r.ruling === "REPLACE" || r.ruling === "REVERT");
              const status =
                (checked.output.verdict === "PASS" || downgradedIntegrityIds.size > 0) && blocking.length === 0
                  ? "passed"
                  : "changes_required";
              append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
                attempt,
                headSha,
                baseSha: integrityDiffBase,
                status,
                flags: scan.flags.map((f) => f.id),
                rulings,
                ...(checked.output.claim_rulings && checked.output.claim_rulings.length > 0
                  ? { claimRulings: checked.output.claim_rulings }
                  : {}),
                cachedFlagIds: [...cachedByFlagId.keys()],
                judgedFlagIds: expectedFlagIds,
                judgeModel: checked.model,
              });
              const existingIntegrityTids = new Set(
                parseJournalFile(runPaths.journalPath).entries.map((e) => e.transitionId),
              );
              for (const trig of integrityCategoryPolicy.newlyTriggered) {
                const tid = `${runId}:category-rule:${trig.category}`;
                if (!existingIntegrityTids.has(tid)) {
                  append("category_general_rule_triggered", "integrity", tid, {
                    category: trig.category,
                    count: trig.count,
                    attempt,
                    headSha,
                  });
                  existingIntegrityTids.add(tid);
                }
              }
              for (const dg of integrityCategoryPolicy.downgraded) {
                const tid = `${runId}:integrity:attempt-${attempt}:downgrade:${dg.findingId}`;
                if (!existingIntegrityTids.has(tid)) {
                  append("finding_category_downgraded", "integrity", tid, {
                    category: dg.category,
                    count: dg.count,
                    attempt,
                    headSha,
                    findingId: dg.findingId,
                    originalSeverity: dg.originalSeverity,
                    downgradedSeverity: "nit",
                  });
                  existingIntegrityTids.add(tid);
                }
              }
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
                      `Test-integrity judge ruled REPLACE/REVERT on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s): ${blocking.map((b) => `${b.flagId}=${b.ruling}`).join(", ")}. Resume with \`fullsend resume ${runId} --extend-limit <N>\` or \`--answer "<guidance>"\`.`,
                      { headSha, blockingRulings: blocking },
                    ),
                  };
                }
                const integrityGeneralRule =
                  integrityCategoryPolicy.newlyTriggered.length > 0
                    ? `\n\n${buildGeneralRuleBuilderInstruction(integrityCategoryPolicy.newlyTriggered.map((t) => t.category))}`
                    : "";
                const fixed = await executeDurableFix({
                  stage: "integrity",
                  attempt: failedCount,
                  headSha,
                  branch,
                  baseBranch,
                  feedback: `Test-integrity rulings require changes on commit ${headSha}:\n${blocking.map((b) => `- ${b.flagId} ${b.ruling}${b.rule ? ` ${b.rule}` : ""} (category=${b.category}): ${b.reason}${b.alternative ? ` Alternative: ${b.alternative}` : ""}`).join("\n")}${integrityGeneralRule}`,
                });
                headSha = fixed.newHeadSha;
                if (fixed.claims) claims = fixed.claims;
                continue;
              }
            }
          }
          if (!postSweepState.completedStages.includes("integrity")) {
            append("transition_completed", "integrity", `${runId}:integrity:completed`, { headSha });
          }
          await checkpoint("after_stage:integrity");
        }

        return { ok: true, headSha, claims };
      }
    });

    const runReviewForHead = async (
      targetHeadSha: string,
      branch: string,
      baseBranch: string,
      currentClaims: ReadonlyArray<string> | undefined,
    ): Promise<
      | { readonly ok: true; readonly headSha: string; readonly claims?: ReadonlyArray<string> }
      | { readonly ok: false; readonly stoppedState: ReplayedRunState }
    > =>
      runInStage("review", async () => {
        const state = replayJournal(runPaths.journalPath).state;
        const reviewDiffBase = resolveEffectiveDiffBase(state.repoRoot!, baseBranch, targetHeadSha, state.baseSha!, env);
        const approved = state.reviewLoop?.approved;
        const approvedRound = approved
          ? state.reviewLoop?.rounds.find((r) => r.round === approved.round)
          : undefined;
        const approvedBaseSha = approvedRound?.baseSha ?? state.reviewLoop?.baseSha ?? state.baseSha;
        if (approved && approved.headSha === targetHeadSha && approvedBaseSha === reviewDiffBase) {
          if (!state.completedStages.includes("review")) {
            append("transition_completed", "review", `${runId}:review:completed`, {
              headSha: targetHeadSha,
              roundsUsed: approved.round,
            });
          }
          return { ok: true, headSha: targetHeadSha, claims: currentClaims };
        }

      await checkpoint("before_stage:review");
      const { client, preflight } = await ensureMcp("review");
      const lock = preflight.lock!;
      const caps = preflight.capabilities!;
      const latestProof = state.proofs.filter((p) => p.headSha === targetHeadSha).at(-1) ?? state.proofs.at(-1);
      const latestSweep = state.sweeps.filter((s) => s.headSha === targetHeadSha).at(-1) ?? state.sweeps.at(-1);
      const latestIntegrity =
        state.integrityRuns.filter((i) => i.headSha === targetHeadSha).at(-1) ?? state.integrityRuns.at(-1);
      let updatedClaims = currentClaims;

      const ownerClarifications = buildOwnerClarificationsSection(
        state.stopResumptions
          .map((r) => r.answer)
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0),
      );
      let reviewResult: Awaited<ReturnType<typeof runReviewLoop>>;
      try {
        reviewResult = await runReviewLoop({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: state.repoRoot!,
          baseSha: reviewDiffBase,
          headSha: targetHeadSha,
          ...(reviewDiffBase !== state.baseSha ? { allowBaseShaAdvance: true } : {}),
          expectedRequestSha256: state.requestSha256!,
          lock,
          capabilities: caps,
          client,
          builderThreadId: state.build?.threadId,
          requestBuilderReply: opts.requestBuilderReply,
          enableArbiter: true,
          proofSummary: latestProof?.summary,
          sweepGroups: latestSweep?.groups,
          integrityRulings: latestIntegrity?.rulings.map((r) => `${r.flagId} ${r.ruling}: ${r.reason}`),
          builderClaims: currentClaims,
          ...(ownerClarifications ? { extraInstructions: ownerClarifications } : {}),
          ...(state.extraLimits.review ? { extraMaxRounds: state.extraLimits.review } : {}),
          waitPollTimeoutMs: opts.waitPollTimeoutMs,
          noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
          wallTimeoutMs: opts.checkerWallTimeoutMs,
          now: opts.nowMsFn,
          sleep: opts.sleepMsFn,
          runtimeMode: opts.checkerRuntimeMode,
          onFix: async (fixCtx) => {
            const latestBeforeReviewFix = replayJournal(runPaths.journalPath).state;
            const roundFixCid = `fullsend:${runId}:fix:review:round-${fixCtx.round}:${fixCtx.headSha}`;
            const existingReviewPending =
              latestBeforeReviewFix.pendingFix &&
              isReviewRoundPendingFix(latestBeforeReviewFix.pendingFix) &&
              latestBeforeReviewFix.pendingFix.clientRequestId === roundFixCid
                ? latestBeforeReviewFix.pendingFix
                : undefined;
            const fixed = await executeDurableFix({
              stage: "review",
              attempt: fixCtx.round,
              headSha: fixCtx.headSha,
              branch,
              baseBranch,
              baseShaOverride: fixCtx.baseSha,
              clientRequestIdOverride: roundFixCid,
              feedback: buildReviewFixFeedback(fixCtx),
              findings: fixCtx.reviewOutput.findings,
              existingPending: existingReviewPending,
              allowUnchangedHeadReturn: true,
            });
            if (fixed.unchanged || !FULL_SHA_RE.test(fixed.newHeadSha) || fixed.newHeadSha === fixCtx.headSha) {
              return { proofPassed: false, headSha: fixCtx.headSha, failureReason: "Fix did not advance headSha." };
            }
            const recheck = await runVerificationCycle(
              fixed.newHeadSha,
              branch,
              baseBranch,
              fixed.claims ?? updatedClaims,
            );
            currentStage = "review";
            if (!recheck.ok) {
              // S3: Preserve the underlying verification Stop (proof/grade/sweep/integrity) instead of
              // overwriting it with review/fix_proof_failed so --extend-limit / config flags target the real stage.
              throw new ReviewFixVerificationStoppedError(recheck.stoppedState);
            }
            const refreshed = replayJournal(runPaths.journalPath).state;
            updatedClaims = recheck.claims;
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
      } catch (err) {
        if (err instanceof ReviewFixVerificationStoppedError) {
          return { ok: false, stoppedState: err.stoppedState };
        }
        throw err;
      }

      if (reviewResult.status === "stopped") {
        const ownerQ =
          typeof reviewResult.details?.ownerQuestion === "string" && reviewResult.details.ownerQuestion.trim()
            ? reviewResult.details.ownerQuestion.trim()
            : `Review stopped after ${reviewResult.roundsUsed} round(s) (${reviewResult.reason}) with ${reviewResult.openFindings.length} open finding(s) on head ${reviewResult.headSha.slice(0, 12)}. Resume with \`fullsend resume ${runId} --answer "<decision>"\` or \`--extend-limit <N>\`.`;
        return {
          ok: false,
          stoppedState: stopRun("review", reviewResult.reason, ownerQ, {
            headSha: reviewResult.headSha,
            roundsUsed: reviewResult.roundsUsed,
            ...(reviewResult.details ? { details: reviewResult.details } : {}),
          }),
        };
      }
      if (reviewResult.status !== "approved") {
        throw new Error(`Unexpected review loop status '${reviewResult.status}'.`);
      }
      append("transition_completed", "review", `${runId}:review:completed`, {
        headSha: reviewResult.headSha,
        roundsUsed: reviewResult.roundsUsed,
      });
      await checkpoint("after_stage:review");
      return { ok: true, headSha: reviewResult.headSha, claims: updatedClaims };
    });

    const verifyPrIdentityIfMetadataPresent = (
      pr: PullRequestInfo,
      expected: { readonly repo: string; readonly branch: string; readonly baseBranch: string },
      context: string,
    ): void => {
      const hasAnyIdentityField =
        pr.headRefName !== undefined ||
        pr.baseRefName !== undefined ||
        pr.headRepoOwner !== undefined ||
        pr.headRepoName !== undefined ||
        pr.body !== undefined;
      if (hasAnyIdentityField) {
        assertPullRequestIdentity(pr, { ...expected, runId }, context);
      }
    };

    const runPrStage = async (
      headSha: string,
      branch: string,
      baseBranch: string,
    ): Promise<PullRequestInfo> =>
      runInStage("pr", async () => {
        await checkpoint("before_stage:pr");
      const current = replayJournal(runPaths.journalPath).state;
      // Publication boundary invariant: NEVER push or publish a commit without an APPROVED review on that exact SHA.
      if (current.reviewLoop?.approved?.headSha !== headSha) {
        throw new Error(
          `Refusing to publish commit '${headSha}': latest approved review is on '${current.reviewLoop?.approved?.headSha ?? "none"}'.`,
        );
      }
      const repo = current.repoSlug!;
      const repoRoot = current.repoRoot!;
      const requestBytes = readFileSync(runPaths.requestPath);
      const title = formatPullRequestTitle(runId, requestBytes);
      const body = buildPullRequestBody(current, { headSha, baseBranch });

      // Check remote branch PR ownership & target base BEFORE pushing so we never clobber an unrelated or retargeted PR.
      if (prClient.listOpenPrsForBranch) {
        const [ownerRaw, nameRaw] = repo.split("/");
        const owner = ownerRaw?.toLowerCase();
        const name = nameRaw?.toLowerCase();
        const openOnBranch = await prClient.listOpenPrsForBranch({ repo, branch });
        for (const openPr of openOnBranch) {
          if (
            !openPr.headRefName ||
            !openPr.baseRefName ||
            !openPr.headRepoOwner ||
            !openPr.headRepoName
          ) {
            throw new Error(
              `Refusing to push branch '${branch}': open PR #${openPr.number} (${openPr.url}) returned incomplete identity metadata.`,
            );
          }
          const sameOriginRepo =
            openPr.headRefName === branch &&
            openPr.headRepoOwner.toLowerCase() === owner &&
            openPr.headRepoName.toLowerCase() === name;
          if (sameOriginRepo && !prMatchesIdentity(openPr, { repo, branch, baseBranch, runId })) {
            throw new Error(
              `Refusing to push branch '${branch}': open PR #${openPr.number} (${openPr.url}) on ${repo}:${branch} does not match expected base '${baseBranch}' and run marker '${runIdPrMarker(runId)}'.`,
            );
          }
        }
      }

      await pushBranch({ repoRoot, branch, baseBranch, headSha });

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
          const existingPr = await prClient.getPr({ repo, number: current.pr.number });
          verifyPrIdentityIfMetadataPresent(existingPr, { repo, branch, baseBranch }, "PR update");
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
        const existingPr = await prClient.getPr({ repo, number: current.prProgress.number });
        verifyPrIdentityIfMetadataPresent(existingPr, { repo, branch, baseBranch }, "PR resume update");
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
        const existing = await prClient.findExistingPr({ repo, branch, baseBranch, runId });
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
          await checkpoint("after_created:pr");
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
        await checkpoint("after_dispatch:pr");
        const existing = await prClient.findExistingPr({ repo, branch, baseBranch, runId });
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
        await checkpoint("after_created:pr");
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
      await checkpoint("after_stage:pr");
      return prInfo;
    });

    try {
      // === Stage 1: intake ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("intake")) {
        currentStage = "intake";
        await checkpoint("before_stage:intake");
        const tid = `${runId}:intake:1`;
        append("transition_started", "intake", tid, { clientRequestId: `fullsend:${runId}:intake`, attempt: 1 });
        await checkpoint("after_intent:intake");
        const requestBytes = readFileSync(runPaths.requestPath);
        const actualSha = sha256Bytes(requestBytes);
        if (replay.state.requestSha256 && actualSha !== replay.state.requestSha256) {
          throw new PipelineInvariantError(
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
        await checkpoint("after_stage:intake");
      }

      // === Stage 2: issue ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("issue")) {
        currentStage = "issue";
        await checkpoint("before_stage:issue");
        const tid = `${runId}:issue:1`;
        const progress =
          replay.state.inFlightTransition?.stage === "issue"
            ? replay.state.inFlightTransition.progress
            : replay.state.lastIssueProgress;
        if (replay.state.inFlightTransition?.stage !== "issue") {
          append("transition_started", "issue", tid, { clientRequestId: `fullsend:${runId}:issue`, attempt: 1 });
          await checkpoint("after_intent:issue");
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
          await checkpoint("after_dispatch:issue");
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
            async () => {
              await checkpoint("after_created:issue");
            },
          );
        }
        if (filed.bodySha256 !== requestSha256) {
          throw new Error(`Filed issue body digest ${filed.bodySha256} does not match ${requestSha256}.`);
        }
        append("transition_completed", "issue", tid, { issue: filed });
        await checkpoint("after_stage:issue");
      }

      // === Stage 3: preflight ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("preflight")) {
        currentStage = "preflight";
        await checkpoint("before_stage:preflight");
        const tid = `${runId}:preflight:1`;
        append("transition_started", "preflight", tid, { clientRequestId: `fullsend:${runId}:preflight`, attempt: 1 });
        await checkpoint("after_intent:preflight");
        const snapshotAlreadyExists = existsSync(runPaths.lockSnapshotPath);
        const effectiveLockPath = snapshotAlreadyExists
          ? runPaths.lockSnapshotPath
          : (replay.state.lockPath ?? cliLockPath);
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
        if (!preflight.lockBytes) {
          throw new Error(`Preflight succeeded without lock file bytes for '${preflight.lockPath}'.`);
        }
        // R-P13: Snapshot validated lock.json once into <runDir>/lock.json so neither target-repo edits
        // nor a crash between snapshot write and transition_completed can replace the run's pinned lock.
        if (!snapshotAlreadyExists) {
          writeFileAtomic(runPaths.lockSnapshotPath, preflight.lockBytes, 0o600);
        }
        await checkpoint("after_snapshot:preflight");
        cachedPreflight = { ...preflight, lockPath: runPaths.lockSnapshotPath };
        append("transition_completed", "preflight", tid, {
          bunPath: preflight.bunPath,
          lockPath: runPaths.lockSnapshotPath,
          sourceLockPath: snapshotAlreadyExists ? (replay.state.lockPath ?? preflight.lockPath) : preflight.lockPath,
          lockSha256: preflight.lockSha256,
          origin: preflight.origin,
          tokenSid: preflight.tokenSid,
          tokenExpiresAt: preflight.tokenExpiresAt,
          warnings: preflight.warnings,
          roles: preflight.roles,
        });
        await checkpoint("after_stage:preflight");
      }

      // S5: If any capped checker still has pending interruption or deferred project/checkout cleanup,
      // authenticate and drain it before any stage cache can bypass `runChecker`.
      {
        const preDrainState = replayJournal(runPaths.journalPath).state;
        if (hasPendingCappedCleanup(preDrainState)) {
          await ensureMcp(preDrainState.currentStage);
        }
      }

      // === Stage 4: key ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("key")) {
        currentStage = "key";
        await checkpoint("before_stage:key");
        const { client, preflight } = await ensureMcp("key");
        // S2: Advance attempt for key re-decision resumptions (owner clarifications AND oracle protocol failures);
        // transient stops (stalled_on_approval, wait_timeout, token_expired) reattach to attempt N without duplicating checkers.
        const keyReDecisionResumptions = replay.state.stopResumptions.filter(
          (r) =>
            r.stage === "key" &&
            (!AUTO_RESUMABLE_STOP_REASONS.has(r.stopReason) || r.stopReason === "key_oracle_protocol_failed"),
        );
        const keyOwnerClarifications = keyReDecisionResumptions
          .map((r) => r.answer)
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0);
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
          noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
          wallTimeoutMs: opts.checkerWallTimeoutMs,
          now: opts.nowMsFn,
          sleep: opts.sleepMsFn,
          runtimeMode: opts.checkerRuntimeMode,
          attempt: keyReDecisionResumptions.length + 1,
          ...(opts.oracleCrossCheckSeeds !== undefined ? { oracleCrossCheckSeeds: opts.oracleCrossCheckSeeds } : {}),
          ...(keyOwnerClarifications.length > 0 ? { ownerClarifications: keyOwnerClarifications } : {}),
          ...(persistedGradeCfg?.mode ? { gradeModeOverride: persistedGradeCfg.mode } : {}),
          ...(persistedGradeCfg?.baseRunnerCommand?.trim() ? { hasCliBaseRunnerOverride: true } : {}),
        });
        if (keyResult.status === "key_writer_disagreement") {
          return stopRun(
            "key",
            "key_writer_disagreement",
            `Independent cross-family key writers disagreed on whether this request has a deterministic contract (${keyResult.keyWriterA.model}=${keyResult.keyWriterA.status}, ${keyResult.keyWriterB.model}=${keyResult.keyWriterB.status}). Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
            {
              keyWriterA: keyResult.keyWriterA,
              keyWriterB: keyResult.keyWriterB,
            },
          );
        }
        if (keyResult.status === "key_spec_ambiguous") {
          return stopRun(
            "key",
            "key_spec_ambiguous",
            `Independent cross-family key writers disagreed on the entry point or contract rules, and the third-family arbiter ruled the specification ambiguous: ${keyResult.reason}. Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
            {
              keyWriterA: keyResult.keyWriterA,
              keyWriterB: keyResult.keyWriterB,
              reason: keyResult.reason,
            },
          );
        }
        if (keyResult.status === "key_oracle_protocol_failed") {
          return stopRun(
            "key",
            "key_oracle_protocol_failed",
            `Answer-key oracle/generator protocol validation failed after independent author repair: ${keyResult.reason}. Resume with \`fullsend resume ${runId}\` (or pass \`--answer "<guidance>"\`).`,
            {
              keyWriterA: keyResult.keyWriterA,
              keyWriterB: keyResult.keyWriterB,
              error: keyResult.reason,
              reason: keyResult.reason,
            },
          );
        }
        if (keyResult.status === "key_oracle_ambiguous") {
          return stopRun(
            "key",
            "key_oracle_ambiguous",
            `Independent cross-family oracles disagreed on pre-build cross-check inputs after author repair, and the third-family arbiter ruled one or more cases ambiguous: ${keyResult.reason}. Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
            {
              keyWriterA: keyResult.keyWriterA,
              keyWriterB: keyResult.keyWriterB,
              ...(keyResult.disagreementIds && keyResult.disagreementIds.length > 0
                ? { disagreementIds: keyResult.disagreementIds }
                : {}),
              reason: keyResult.reason,
            },
          );
        }
        append("transition_completed", "key", `${runId}:key:completed`, {
          decision: keyResult.status,
        });
        await checkpoint("after_stage:key");
      }

      // S1: Unconditionally require and validate a persisted keyStage decision before downstream stages consume it,
      // even when `key` is already in `completedStages` (e.g. on crash-resume or tampered journal).
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.keyStage) {
        throw new PipelineInvariantError(
          "Completed key stage is missing a valid journaled key_stage_decided record; refusing to proceed.",
        );
      }
      {
        const { preflight } = await ensureMcp("key");
        try {
          assertReplayedKeyStageValid(replay.state.keyStage, {
            baseSha: replay.state.baseSha!,
            expectedRequestSha256: replay.state.requestSha256!,
            lock: preflight.lock!,
          });
        } catch (invErr) {
          throw new PipelineInvariantError(invErr instanceof Error ? invErr.message : String(invErr));
        }
      }

      // === Stage 5: build ===
      replay = replayJournal(runPaths.journalPath);
      const baseBranch = opts.baseBranch?.trim() || replay.state.baseBranch || "main";
      if (!replay.state.build) {
        currentStage = "build";
        await checkpoint("before_stage:build");
        const tid = `${runId}:build:1`;
        const inFlightBuildProgress =
          replay.state.transitions[tid]?.progress ??
          (replay.state.inFlightTransition?.stage === "build" ? replay.state.inFlightTransition.progress : undefined);
        const buildNoOutputResumptions = replay.state.stopResumptions.filter(
          (r) => r.stage === "build" && r.stopReason === "builder_no_output",
        ).length;
        const progressResumedCycle =
          typeof inFlightBuildProgress?.resumedCycle === "number" ? inFlightBuildProgress.resumedCycle : 0;
        const buildResumedFromNoOutput =
          buildNoOutputResumptions > 0 && progressResumedCycle < buildNoOutputResumptions;
        const rawExistingThreadId =
          typeof inFlightBuildProgress?.threadId === "string"
            ? inFlightBuildProgress.threadId
            : replay.state.runStopped?.stage === "build"
              ? replay.state.runStopped.threadId
              : priorStoppedBeforeResume?.stage === "build"
                ? priorStoppedBeforeResume.threadId
                : undefined;
        const rawExistingThreadRunId =
          typeof inFlightBuildProgress?.threadRunId === "string"
            ? inFlightBuildProgress.threadRunId
            : replay.state.runStopped?.stage === "build"
              ? replay.state.runStopped.threadRunId
              : priorStoppedBeforeResume?.stage === "build"
                ? priorStoppedBeforeResume.threadRunId
                : undefined;
        const rawExistingRecoveryPhase =
          inFlightBuildProgress?.recoveryPhase === "initial" ||
          inFlightBuildProgress?.recoveryPhase === "repair" ||
          inFlightBuildProgress?.recoveryPhase === "retry"
            ? inFlightBuildProgress.recoveryPhase
            : undefined;
        const existingThreadId = buildResumedFromNoOutput ? undefined : rawExistingThreadId;
        const existingThreadRunId = buildResumedFromNoOutput ? undefined : rawExistingThreadRunId;
        const existingRecoveryPhase = buildResumedFromNoOutput ? undefined : rawExistingRecoveryPhase;
        const existingFirstThreadId =
          buildResumedFromNoOutput
            ? undefined
            : typeof inFlightBuildProgress?.firstThreadId === "string"
              ? inFlightBuildProgress.firstThreadId
              : undefined;
        const existingFirstError =
          buildResumedFromNoOutput
            ? undefined
            : typeof inFlightBuildProgress?.firstError === "string"
              ? inFlightBuildProgress.firstError
              : undefined;
        append("transition_started", "build", tid, { clientRequestId: `fullsend:${runId}:build`, attempt: 1 });
        const { client, preflight } = await ensureMcp("build");
        // S4: Pass durable owner clarifications (e.g. after key_spec_ambiguous --answer) to builder after `---`.
        const buildOwnerClarifications = replay.state.stopResumptions
          .map((r) => r.answer)
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0);
        // Persist the shared contract & runner-protocol brief at build dispatch for new runs.
        // Include SHARED_RUNNER_PROTOCOL_SNIPPET ONLY when recorded oracle briefs establish that both
        // oracle authors actually received it (so upgrading between Phase 4b and build never masks unshared code).
        if (replay.state.keyStage?.lockedSpec && !existingThreadId) {
          const sharedBriefPath = join(runPaths.runDir, "shared-brief.md");
          if (!existsSync(sharedBriefPath)) {
            const briefsDir = join(runPaths.runDir, "briefs");
            let bothOraclesSawSnippet = false;
            if (existsSync(briefsDir)) {
              const briefNames = readdirSync(briefsDir);
              const oracleABriefs = briefNames.filter((n) => n.startsWith("key-writer-a-oracle-") && n.endsWith(".md"));
              const oracleBBriefs = briefNames.filter((n) => n.startsWith("key-writer-b-oracle-") && n.endsWith(".md"));
              const hasSnippet = (names: string[]): boolean =>
                names.length > 0 &&
                names.some((n) => readFileSync(join(briefsDir, n), "utf8").includes(SHARED_RUNNER_PROTOCOL_SNIPPET));
              bothOraclesSawSnippet = hasSnippet(oracleABriefs) && hasSnippet(oracleBBriefs);
            }
            writeSharedContractBrief(runPaths.runDir, {
              ...replay.state.keyStage.lockedSpec,
              includeProtocolSnippet: bothOraclesSawSnippet,
            });
          }
        }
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
          existingRecoveryPhase,
          existingFirstThreadId,
          existingFirstError,
          ...(buildNoOutputResumptions > 0 ? { resumedCycle: buildNoOutputResumptions } : {}),
          runtimeMode: "full-access",
          ...(replay.state.keyStage?.lockedSpec ? { lockedKeySpec: replay.state.keyStage.lockedSpec } : {}),
          ...(buildOwnerClarifications.length > 0 ? { ownerClarifications: buildOwnerClarifications } : {}),
          ...(opts.waitPollTimeoutMs !== undefined ? { waitPollTimeoutMs: opts.waitPollTimeoutMs } : {}),
          onThreadStarted: ({ threadId, threadRunId, recoveryPhase, firstThreadId, firstError }) => {
            append("transition_progress", "build", tid, {
              threadId,
              ...(threadRunId ? { threadRunId } : {}),
              ...(recoveryPhase ? { recoveryPhase } : {}),
              ...(firstThreadId ? { firstThreadId } : {}),
              ...(firstError ? { firstError } : {}),
              ...(buildNoOutputResumptions > 0 ? { resumedCycle: buildNoOutputResumptions } : {}),
            });
          },
        });
        if (!FULL_SHA_RE.test(built.headSha)) {
          throw new Error(`Build runner returned invalid headSha '${built.headSha}'.`);
        }
        const validatedBranch = assertValidFeatureBranch(built.branch, built.baseBranch ?? baseBranch);
        append("build_completed", "build", `${runId}:build:record`, {
          headSha: built.headSha,
          branch: validatedBranch,
          baseBranch: built.baseBranch ?? baseBranch,
          ...(built.threadId ? { threadId: built.threadId } : {}),
          ...(built.threadRunId ? { threadRunId: built.threadRunId } : {}),
          ...(built.claims ? { claims: built.claims } : {}),
          ...(built.gradeRunner ? { gradeRunner: built.gradeRunner } : {}),
        });
        append("transition_completed", "build", tid, {
          headSha: built.headSha,
          branch: validatedBranch,
        });
        await checkpoint("after_stage:build");
      } else if (!replay.state.completedStages.includes("build")) {
        append("transition_completed", "build", `${runId}:build:1`, {
          headSha: replay.state.build.headSha,
          branch: replay.state.build.branch,
        });
      }

      replay = replayJournal(runPaths.journalPath);
      let headSha = replay.state.headSha ?? replay.state.build!.headSha;
      const branch = assertValidFeatureBranch(replay.state.branch ?? replay.state.build!.branch, baseBranch);
      let claims = replay.state.build?.claims;

      // If resuming an interrupted CI or merge base-update fix, resolve that pending fix FIRST before re-verifying/reviewing/polling CI!
      if (replay.state.pendingFix?.stage === "ci_wait" || replay.state.pendingFix?.stage === "merge") {
        const pf = replay.state.pendingFix;
        currentStage = pf.stage;
        const fixed = await executeDurableFix({
          stage: pf.stage,
          attempt: pf.attempt,
          headSha: pf.headSha,
          branch: pf.branch,
          baseBranch,
          feedback: pf.feedback,
          failingChecks: pf.failingChecks,
          existingPending: pf,
        });
        headSha = fixed.newHeadSha;
        if (fixed.claims) claims = fixed.claims;
      }

      // If an owner resumed a post-build stop with --answer, apply their authoritative ruling as a durable fix
      // before running verification & review (skipped if already completed after the stop_resumed event).
      replay = replayJournal(runPaths.journalPath);
      const pendingOwnerAnswerFix = !replay.state.pendingFix
        ? replay.state.stopResumptions
            .filter(
              (r) =>
                r.answer &&
                r.stopReason !== "key_oracle_ambiguous" &&
                (r.stage === "proof" ||
                  r.stage === "grade" ||
                  r.stage === "sweep" ||
                  r.stage === "integrity" ||
                  r.stage === "review" ||
                  r.stage === "ci_wait") &&
                (replay.state.build?.completedSeq ?? 0) < r.recordedSeq,
            )
            .at(-1)
        : undefined;
      if (pendingOwnerAnswerFix && pendingOwnerAnswerFix.answer) {
        const fixStage = pendingOwnerAnswerFix.stage as PendingFixRecord["stage"];
        currentStage = fixStage;
        // S4: Carry any pending category general-rule requirement into the owner-answer fix prompt
        // so resuming integrity/review stops with --answer never omits a triggered general-rule instruction.
        const pendingGeneralRuleCats =
          (fixStage === "integrity" || fixStage === "review") && replay.state.generalRuleCategories.length > 0
            ? replay.state.generalRuleCategories
            : [];
        const pendingGeneralRuleSection =
          pendingGeneralRuleCats.length > 0
            ? ["", buildGeneralRuleBuilderInstruction(pendingGeneralRuleCats)]
            : [];
        const fixed = await executeDurableFix({
          stage: fixStage,
          attempt: pendingOwnerAnswerFix.stopSeq,
          headSha,
          branch,
          baseBranch,
          feedback: [
            `Owner authoritative ruling to unblock ${fixStage} stop (${pendingOwnerAnswerFix.stopReason}):`,
            "",
            pendingOwnerAnswerFix.answer,
            "",
            `Apply this ruling on commit ${headSha} and commit the updated changes.`,
            ...pendingGeneralRuleSection,
          ].join("\n"),
        });
        headSha = fixed.newHeadSha;
        if (fixed.claims) claims = fixed.claims;
      }

      // === Stages 6-9: proof -> grade -> sweep -> integrity ===
      currentStage = "proof";
      const verified = await runVerificationCycle(headSha, branch, baseBranch, claims);
      if (!verified.ok) {
        return verified.stoppedState;
      }
      headSha = verified.headSha;
      claims = verified.claims;

      // === Stage 10: review (+ arbiter) ===
      currentStage = "review";
      const reviewed = await runReviewForHead(headSha, branch, baseBranch, claims);
      if (!reviewed.ok) {
        return reviewed.stoppedState;
      }
      headSha = reviewed.headSha;
      claims = reviewed.claims;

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

      // === Stages 12-13: ci_wait & merge (revalidates before merge; pending revalidation returns to bounded CI wait) ===
      // General rule for any GitHub API error or rate limit: bounded retry (5 tries) with exponential backoff
      // capped at 2 minutes, then stop the run cleanly with a clear diagnostic reason.
      const GITHUB_API_MAX_RETRIES = 5;
      const GITHUB_API_BACKOFF_BASE_MS = 2_000;
      const GITHUB_API_BACKOFF_CAP_MS = 120_000;
      const callGitHubWithRetry = async <T>(
        label: string,
        fn: () => Promise<T>,
        meta: { readonly prNumber: number; readonly prUrl: string; readonly headSha: string },
        deadlineMs?: number,
      ): Promise<
        | { readonly ok: true; readonly value: T }
        | { readonly ok: false; readonly stoppedState: ReplayedRunState }
      > => {
        let lastMessage = "unknown GitHub API error";
        for (let attempt = 1; attempt <= GITHUB_API_MAX_RETRIES; attempt += 1) {
          try {
            return { ok: true, value: await fn() };
          } catch (err) {
            if (!(err instanceof GitHubApiError)) throw err;
            lastMessage = err.message;
            if (attempt >= GITHUB_API_MAX_RETRIES) break;
            if (deadlineMs !== undefined && clockNow() >= deadlineMs) break;
            const expBackoffMs = Math.min(
              GITHUB_API_BACKOFF_CAP_MS,
              GITHUB_API_BACKOFF_BASE_MS * (2 ** (attempt - 1)),
            );
            const sleepForMs =
              deadlineMs !== undefined ? Math.min(expBackoffMs, Math.max(0, deadlineMs - clockNow())) : expBackoffMs;
            if (sleepForMs > 0) await sleepMs(sleepForMs);
            if (deadlineMs !== undefined && clockNow() >= deadlineMs) break;
          }
        }
        return {
          ok: false,
          stoppedState: stopRun(
            "ci_wait",
            "github_api_error",
            `GitHub API error during ${label} on PR #${meta.prNumber} (${meta.prUrl}) after ${GITHUB_API_MAX_RETRIES} attempts: ${lastMessage}`,
            { prNumber: meta.prNumber, prUrl: meta.prUrl, headSha: meta.headSha },
          ),
        };
      };

      const recoverFromBaseDrift = async (params: {
        readonly mergeState: "BEHIND" | "DIRTY";
        readonly detail: string;
        readonly prNumber: number;
        readonly prUrl: string;
        readonly currentHeadSha: string;
        readonly failedChecks?: ReadonlyArray<GateCheckItem>;
      }): Promise<
        | {
            readonly ok: true;
            readonly headSha: string;
            readonly claims?: ReadonlyArray<string>;
            readonly prInfo: PullRequestInfo;
          }
        | { readonly ok: false; readonly stoppedState: ReplayedRunState }
      > => {
        const latestForBaseUpdate = replayJournal(runPaths.journalPath).state;
        fetchBase?.(latestForBaseUpdate.repoRoot!, baseBranch, env);
        const priorBaseUpdates = latestForBaseUpdate.mergeBaseUpdateCount ?? 0;
        const maxBaseUpdates = 2 + (latestForBaseUpdate.extraLimits.merge ?? 0);
        const canRunBuilderFix = Boolean(opts.fixRunner || latestForBaseUpdate.build?.threadId);
        if (!canRunBuilderFix || priorBaseUpdates >= maxBaseUpdates) {
          return {
            ok: false,
            stoppedState: stopRun(
              "merge",
              "merge_base_update_required",
              `PR #${params.prNumber} (${params.prUrl}) has mergeStateStatus ${params.mergeState} against '${baseBranch}'${priorBaseUpdates >= maxBaseUpdates ? ` after ${priorBaseUpdates} base-merge attempt(s)` : ""} (${params.detail}). Update the branch from '${baseBranch}' (or resume with \`fullsend resume ${runId} --extend-limit 1\`).`,
              {
                prNumber: params.prNumber,
                prUrl: params.prUrl,
                headSha: params.currentHeadSha,
                mergeState: params.mergeState,
                ...(params.failedChecks ? { failedChecks: params.failedChecks } : {}),
              },
            ),
          };
        }
        const fixed = await executeDurableFix({
          stage: "merge",
          attempt: priorBaseUpdates + 1,
          headSha: params.currentHeadSha,
          branch,
          baseBranch,
          feedback: [
            `PR #${params.prNumber} (${params.prUrl}) cannot merge because GitHub reports mergeStateStatus ${params.mergeState} against base branch '${baseBranch}'.`,
            `Detail: ${params.detail}`,
            `Merge \`origin/${baseBranch}\` into branch \`${branch}\`, resolve any conflicts cleanly without weakening tests or requested behavior, commit the result, and submit the new 40-character \`head_sha\`.`,
          ].join("\n"),
        });
        const recheck = await runVerificationCycle(
          fixed.newHeadSha,
          branch,
          baseBranch,
          fixed.claims ?? claims,
        );
        if (!recheck.ok) {
          return { ok: false, stoppedState: recheck.stoppedState };
        }
        const reReviewed = await runReviewForHead(recheck.headSha, branch, baseBranch, recheck.claims);
        if (!reReviewed.ok) {
          return { ok: false, stoppedState: reReviewed.stoppedState };
        }
        const updatedPr = await runPrStage(reReviewed.headSha, branch, baseBranch);
        return {
          ok: true,
          headSha: reReviewed.headSha,
          claims: reReviewed.claims,
          prInfo: updatedPr,
        };
      };

      const waitForCiReady = async (
        forceRecheck: boolean,
        sharedDeadlineMs?: number,
      ): Promise<
        | { readonly ok: true }
        | { readonly ok: false; readonly stoppedState: ReplayedRunState }
      > =>
        runInStage("ci_wait", async () => {
          let activeDeadlineMs = sharedDeadlineMs;
          replay = replayJournal(runPaths.journalPath);
        const latestCiCheckOnHead = replay.state.ciChecks
          .filter((c) => c.headSha === headSha && c.prNumber === prInfo.number)
          .at(-1);
        const ciGreenOnHead = !forceRecheck && latestCiCheckOnHead?.status === "green";
        if (ciGreenOnHead) {
          if (!replay.state.completedStages.includes("ci_wait")) {
            append("transition_completed", "ci_wait", `${runId}:ci_wait:completed`, {
              prNumber: prInfo.number,
              headSha,
            });
          }
          return { ok: true };
        }

        currentStage = "ci_wait";
        await checkpoint("before_stage:ci_wait");
        const repo = replay.state.repoSlug!;
        let ciFixAttempts = replay.state.ciChecks.filter((c) => c.status === "failed").length;

        while (true) {
          if (activeDeadlineMs !== undefined && clockNow() >= activeDeadlineMs) {
            const attempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
            append("ci_check_recorded", "ci_wait", `${runId}:ci:${attempt}`, {
              attempt,
              prNumber: prInfo.number,
              headSha,
              status: "timed_out",
              checks: [],
              failingChecks: [],
              summary: `CI wait timed out after ${ciTimeoutMs}ms: shared deadline elapsed before polling.`,
            });
            return {
              ok: false,
              stoppedState: stopRun(
                "ci_wait",
                "ci_wait_timeout",
                `CI checks on PR #${prInfo.number} (${prInfo.url}) timed out after ${ciTimeoutMs}ms on head ${headSha.slice(0, 12)}. Leaving PR open for owner inspection.`,
                { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
              ),
            };
          }
          // If the PR was already merged on GitHub for this head (e.g. externally after a gate refusal),
          // skip polling/retrying CI so `merge` can adopt and report the external merge accurately.
          const prBeforeCiRes = await callGitHubWithRetry(
            "PR state lookup",
            () => prClient.getPr({ repo, number: prInfo.number }),
            { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
            activeDeadlineMs,
          );
          if (!prBeforeCiRes.ok) return { ok: false, stoppedState: prBeforeCiRes.stoppedState };
          const prBeforeCi = prBeforeCiRes.value;
          if (prBeforeCi.state === "MERGED") {
            if (prBeforeCi.headSha !== headSha) {
              throw new Error(
                `PR #${prInfo.number} is already MERGED at head '${prBeforeCi.headSha}', not expected '${headSha}'; refusing to adopt unrelated merge.`,
              );
            }
            return { ok: true };
          }

          // Recover an already-recorded CI failure on this head without re-polling or double-counting it.
          const latestStateForCi = replayJournal(runPaths.journalPath).state;
          const latestCiOnHead = latestStateForCi.ciChecks
            .filter((c) => c.headSha === headSha && c.prNumber === prInfo.number)
            .at(-1);
          let failingChecksForFix: ReadonlyArray<string> | undefined;
          let summaryForFix: string | undefined;

          if (latestCiOnHead && latestCiOnHead.status === "failed") {
            failingChecksForFix = latestCiOnHead.failingChecks;
            summaryForFix = latestCiOnHead.summary;
          } else {
            const deadline = activeDeadlineMs ?? clockNow() + ciTimeoutMs;
            let finalSnap: Awaited<ReturnType<PrClient["getCheckRuns"]>> | undefined;
            let baseDriftToRepair: { readonly mergeState: "BEHIND" | "DIRTY"; readonly detail: string } | undefined;
            let checksPolicy: RepoChecksPolicy | undefined;
            let headObservedAtMs: number | undefined;
            let lastSnapSummary = "Waiting for status checks.";
            let lastPolicyNote = "";
            let lastSnapChecks: ReadonlyArray<{ readonly name: string; readonly status: string; readonly conclusion?: string | null; readonly url?: string }> = [];
            let lastSnapFailing: ReadonlyArray<string> = [];
            const stopCiTimeout = (
              summary: string,
              policyNote: string,
              checks: ReadonlyArray<{ readonly name: string; readonly status: string; readonly conclusion?: string | null; readonly url?: string }>,
              failingChecks: ReadonlyArray<string>,
            ): { readonly ok: false; readonly stoppedState: ReplayedRunState } => {
              const attempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
              append("ci_check_recorded", "ci_wait", `${runId}:ci:${attempt}`, {
                attempt,
                prNumber: prInfo.number,
                headSha,
                status: "timed_out",
                checks,
                failingChecks,
                summary: `CI wait timed out after ${ciTimeoutMs}ms: ${summary}${policyNote}`,
              });
              return {
                ok: false,
                stoppedState: stopRun(
                  "ci_wait",
                  "ci_wait_timeout",
                  `CI checks on PR #${prInfo.number} (${prInfo.url}) timed out after ${ciTimeoutMs}ms on head ${headSha.slice(0, 12)}${policyNote}. Leaving PR open for owner inspection.`,
                  { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
                ),
              };
            };
            let polledOnce = false;
            while (true) {
              if ((polledOnce || activeDeadlineMs !== undefined) && clockNow() >= deadline) {
                return stopCiTimeout(lastSnapSummary, lastPolicyNote, lastSnapChecks, lastSnapFailing);
              }
              polledOnce = true;
              if (prClient.getChecksPolicy && (!checksPolicy || !checksPolicy.requiredPolicyResolved)) {
                const policyRes = await callGitHubWithRetry(
                  "required-check policy lookup",
                  () => prClient.getChecksPolicy!({ repo, baseBranch, headSha }),
                  { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
                  deadline,
                );
                if (!policyRes.ok) return { ok: false, stoppedState: policyRes.stoppedState };
                checksPolicy = policyRes.value;
                const policyReqWorkflows = checksPolicy.requiredWorkflowCount ?? 0;
                lastPolicyNote =
                  policyReqWorkflows > 0
                    ? ` (${policyReqWorkflows} required org workflow(s) configured)`
                    : !checksPolicy.requiredPolicyResolved
                      ? ` (required-check policy unresolved: ${checksPolicy.diagnostic ?? "unknown"})`
                      : "";
                if (clockNow() >= deadline) {
                  return stopCiTimeout(lastSnapSummary, lastPolicyNote, lastSnapChecks, lastSnapFailing);
                }
              }
              const snapRes = await callGitHubWithRetry(
                "status checks lookup",
                () =>
                  prClient.getCheckRuns({
                    repo,
                    number: prInfo.number,
                    headSha,
                    ...(checksPolicy ? { requiredChecks: checksPolicy.requiredChecks } : {}),
                  }),
                { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
                deadline,
              );
              if (!snapRes.ok) return { ok: false, stoppedState: snapRes.stoppedState };
              const snap = snapRes.value;
              lastSnapSummary = snap.summary;
              lastSnapChecks = snap.checks;
              lastSnapFailing = snap.failingChecks;
              if (snap.headObserved === true && headObservedAtMs === undefined) {
                headObservedAtMs = clockNow();
              }
              if (activeDeadlineMs !== undefined && clockNow() >= deadline) {
                return stopCiTimeout(snap.summary, lastPolicyNote, snap.checks, snap.failingChecks);
              }
              const requiredWorkflowCount = checksPolicy?.requiredWorkflowCount ?? 0;
              const prReadinessConfirmed =
                snap.mergeStateStatus !== undefined && PR_READY_MERGE_STATES.has(snap.mergeStateStatus);
              const policyBlocksNonEmptyGreen =
                Boolean(prClient.getChecksPolicy) &&
                ((checksPolicy?.requiredPolicyResolved !== true || requiredWorkflowCount > 0) &&
                  !prReadinessConfirmed);
              const policyBlocksEmptyPass =
                Boolean(prClient.getChecksPolicy) &&
                (checksPolicy?.requiredPolicyResolved !== true || requiredWorkflowCount > 0);
              const policyBlocked = snap.checks.length > 0 ? policyBlocksNonEmptyGreen : policyBlocksEmptyPass;
              lastPolicyNote =
                requiredWorkflowCount > 0
                  ? ` (${requiredWorkflowCount} required org workflow(s) configured)`
                  : policyBlocked
                    ? ` (required-check policy unresolved: ${checksPolicy?.diagnostic ?? "unknown"})`
                    : "";
              if (snap.state === "failed") {
                finalSnap = snap;
                break;
              }
              if (snap.state === "green") {
                const blocked = snap.checks.length > 0 ? policyBlocksNonEmptyGreen : policyBlocksEmptyPass;
                if (!blocked) {
                  finalSnap = snap;
                  break;
                }
                if (snap.mergeStateStatus === "BEHIND" || snap.mergeStateStatus === "DIRTY") {
                  baseDriftToRepair = { mergeState: snap.mergeStateStatus, detail: snap.summary };
                  break;
                }
              }
              if (snap.mergeStateStatus === "DIRTY" && snap.checks.length === 0 && snap.state === "pending") {
                baseDriftToRepair = { mergeState: "DIRTY", detail: snap.summary };
                break;
              }
              if (
                snap.state === "pending" &&
                snap.checks.length === 0 &&
                snap.headObserved === true &&
                headObservedAtMs !== undefined &&
                prClient.getChecksPolicy &&
                checksPolicy?.requiredPolicyResolved === true &&
                checksPolicy.requiredChecks.length === 0 &&
                requiredWorkflowCount === 0 &&
                clockNow() - headObservedAtMs >= emptyChecksGraceMs
              ) {
                const actionsDetail =
                  checksPolicy.actionsEnabled === false
                    ? "Actions disabled"
                    : checksPolicy.activeWorkflowCount === 0
                      ? "0 active workflows"
                      : `${checksPolicy.activeWorkflowCount ?? "unknown"} active workflow(s)`;
                finalSnap = {
                  headSha,
                  state: "green",
                  checks: [],
                  failingChecks: [],
                  headObserved: true,
                  summary: `No status checks configured or reported on ${headSha.slice(0, 12)} after ${emptyChecksGraceMs}ms grace window (0 required checks; ${actionsDetail}).`,
                };
                break;
              }
              if (clockNow() >= deadline) {
                return stopCiTimeout(snap.summary, lastPolicyNote, snap.checks, snap.failingChecks);
              }
              const nextSleepMs = Math.min(ciPollIntervalMs, Math.max(0, deadline - clockNow()));
              if (nextSleepMs > 0) {
                await sleepMs(nextSleepMs);
              }
            }

            if (baseDriftToRepair) {
              const repaired = await recoverFromBaseDrift({
                mergeState: baseDriftToRepair.mergeState,
                detail: baseDriftToRepair.detail,
                prNumber: prInfo.number,
                prUrl: prInfo.url,
                currentHeadSha: headSha,
              });
              if (!repaired.ok) {
                return { ok: false, stoppedState: repaired.stoppedState };
              }
              headSha = repaired.headSha;
              claims = repaired.claims;
              prInfo = repaired.prInfo;
              activeDeadlineMs = undefined;
              currentStage = "ci_wait";
              continue;
            }

            if (!finalSnap) {
              throw new Error("CI polling exited without a final status snapshot.");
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
              await checkpoint("after_stage:ci_wait");
              return { ok: true };
            }

            ciFixAttempts += 1;
            failingChecksForFix = finalSnap.failingChecks;
            summaryForFix = finalSnap.summary;
          }

          // Re-check live PR state before acting on a CI failure (in case the PR merged during polling).
          const prAfterCiFailure = await prClient.getPr({ repo, number: prInfo.number });
          if (prAfterCiFailure.state === "MERGED") {
            if (prAfterCiFailure.headSha !== headSha) {
              throw new Error(
                `PR #${prInfo.number} is already MERGED at head '${prAfterCiFailure.headSha}', not expected '${headSha}'; refusing to adopt unrelated merge.`,
              );
            }
            return { ok: true };
          }

          if (ciFixAttempts > maxCiFixRounds) {
            return {
              ok: false,
              stoppedState: stopRun(
                "ci_wait",
                "ci_fix_limit_reached",
                `CI checks failed on PR #${prInfo.number} (${prInfo.url}) on head ${headSha.slice(0, 12)} after ${maxCiFixRounds} fix round(s): ${(failingChecksForFix ?? []).join(", ") || summaryForFix || "unknown failure"}. Leaving PR open (not merged).`,
                {
                  prNumber: prInfo.number,
                  prUrl: prInfo.url,
                  headSha,
                  failingChecks: failingChecksForFix ?? [],
                },
              ),
            };
          }

          const fixed = await executeDurableFix({
            stage: "ci_wait",
            attempt: ciFixAttempts,
            headSha,
            branch,
            baseBranch,
            failingChecks: failingChecksForFix ?? [],
            feedback: `CI failed on PR #${prInfo.number} (head ${headSha}): ${summaryForFix ?? "CI failure"}`,
          });
          const recheck = await runVerificationCycle(fixed.newHeadSha, branch, baseBranch, fixed.claims ?? claims);
          if (!recheck.ok) {
            return { ok: false, stoppedState: recheck.stoppedState };
          }
          // Every CI fix commit MUST also pass independent review before republishing and merging!
          const reReviewed = await runReviewForHead(recheck.headSha, branch, baseBranch, recheck.claims);
          if (!reReviewed.ok) {
            return { ok: false, stoppedState: reReviewed.stoppedState };
          }
          headSha = reReviewed.headSha;
          claims = reReviewed.claims;
          prInfo = await runPrStage(headSha, branch, baseBranch);
          activeDeadlineMs = undefined;
        }
      });

      const initialCi = await waitForCiReady(false);
      if (!initialCi.ok) {
        return initialCi.stoppedState;
      }

      // === Stage 13: merge (record gate receipts first if needed, then gate merge --method merge) ===
      replay = replayJournal(runPaths.journalPath);
      if (!replay.state.completedStages.includes("merge")) {
        currentStage = "merge";
        await checkpoint("before_stage:merge");
        let revalidationDeadlineMs: number | undefined;
        const baseFetchRetryByHead = new Map<string, number>();
        while (true) {
          replay = replayJournal(runPaths.journalPath);
          const repo = replay.state.repoSlug!;
          const repoRoot = replay.state.repoRoot!;
          const prRec = replay.state.pr!;
          const currentHeadSha = replay.state.headSha ?? prRec.headSha;

          if (!replay.state.merge) {
            const stopRevalidationTimeout = (summary: string): ReplayedRunState => {
              const ciAttempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
              append("ci_check_recorded", "ci_wait", `${runId}:ci:pre-merge:${ciAttempt}`, {
                attempt: ciAttempt,
                prNumber: prRec.number,
                headSha: currentHeadSha,
                status: "timed_out",
                checks: [],
                failingChecks: [],
                summary: `Pre-merge check revalidation timed out after ${ciTimeoutMs}ms: ${summary}`,
              });
              return stopRun(
                "ci_wait",
                "ci_wait_timeout",
                `CI checks on PR #${prRec.number} (${prRec.url}) timed out during pre-merge revalidation after ${ciTimeoutMs}ms on head ${currentHeadSha.slice(0, 12)} (${summary}). Leaving PR open for owner inspection.`,
                { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
              );
            };
            if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
              return stopRevalidationTimeout("revalidation budget exhausted before recheck");
            }
            const livePrRes = await callGitHubWithRetry(
              "pre-merge PR lookup",
              () => prClient.getPr({ repo, number: prRec.number }),
              { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
              revalidationDeadlineMs,
            );
            if (!livePrRes.ok) return livePrRes.stoppedState;
            const livePr = livePrRes.value;
            verifyPrIdentityIfMetadataPresent(livePr, { repo, branch, baseBranch }, "PR merge");
            const priorMergeDispatched =
              replay.state.mergeProgress?.phase === "merge_dispatched" &&
              replay.state.mergeProgress.prNumber === prRec.number &&
              replay.state.mergeProgress.headSha === currentHeadSha;
            if (livePr.state === "MERGED") {
              if (livePr.headSha !== currentHeadSha) {
                throw new Error(
                  `PR #${prRec.number} is already MERGED at head '${livePr.headSha}', not expected '${currentHeadSha}'; refusing to adopt unrelated merge.`,
                );
              }
              if (!livePr.mergeCommitSha || !FULL_SHA_RE.test(livePr.mergeCommitSha)) {
                throw new Error(
                  `PR #${prRec.number} is already MERGED, but GitHub returned no valid 40-hex mergeCommitSha.`,
                );
              }
              const externalMerge = !priorMergeDispatched;
              append("merge_recorded", "merge", `${runId}:merge:recorded`, {
                prNumber: prRec.number,
                prUrl: prRec.url,
                headSha: currentHeadSha,
                mergeCommitSha: livePr.mergeCommitSha,
                method: externalMerge ? "external" : (replay.state.mergeProgress?.method ?? mergeMethod),
                alreadyMerged: true,
                ...(externalMerge ? { externalMerge: true } : {}),
              });
            } else {
              // Recheck status checks and required-check policy immediately before merge so late-arriving
              // external checks or newly added required contexts are never bypassed.
              if (prClient.getChecksPolicy) {
                if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
                  return stopRevalidationTimeout("revalidation budget exhausted before recheck");
                }
                const preMergePolicyRes = await callGitHubWithRetry(
                  "pre-merge required-check policy lookup",
                  () =>
                    prClient.getChecksPolicy!({
                      repo,
                      baseBranch,
                      headSha: currentHeadSha,
                    }),
                  { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
                  revalidationDeadlineMs,
                );
                if (!preMergePolicyRes.ok) return preMergePolicyRes.stoppedState;
                const preMergePolicy = preMergePolicyRes.value;
                if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
                  return stopRevalidationTimeout(
                    `revalidation deadline elapsed during pre-merge policy lookup (${preMergePolicy.diagnostic ?? "policy"})`,
                  );
                }
                const preMergeSnapRes = await callGitHubWithRetry(
                  "pre-merge status checks lookup",
                  () =>
                    prClient.getCheckRuns({
                      repo,
                      number: prRec.number,
                      headSha: currentHeadSha,
                      requiredChecks: preMergePolicy.requiredChecks,
                    }),
                  { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
                  revalidationDeadlineMs,
                );
                if (!preMergeSnapRes.ok) return preMergeSnapRes.stoppedState;
                const preMergeSnap = preMergeSnapRes.value;
                if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
                  return stopRevalidationTimeout(
                    `revalidation deadline elapsed during pre-merge check (${preMergeSnap.summary})`,
                  );
                }
                const preMergeRequiredWorkflows = preMergePolicy.requiredWorkflowCount ?? 0;
                const preMergePrReady =
                  preMergeSnap.mergeStateStatus !== undefined &&
                  PR_READY_MERGE_STATES.has(preMergeSnap.mergeStateStatus);
                const readyNonEmptyGreen =
                  preMergeSnap.state === "green" &&
                  preMergeSnap.checks.length > 0 &&
                  ((preMergePolicy.requiredPolicyResolved && preMergeRequiredWorkflows === 0) ||
                    preMergePrReady);
                const readyEmpty =
                  (preMergeSnap.state === "green" ||
                    (preMergeSnap.state === "pending" && preMergeSnap.headObserved === true)) &&
                  preMergeSnap.checks.length === 0 &&
                  preMergePolicy.requiredPolicyResolved &&
                  preMergePolicy.requiredChecks.length === 0 &&
                  preMergeRequiredWorkflows === 0;
                if (!readyNonEmptyGreen && !readyEmpty) {
                  if (preMergeSnap.state === "failed") {
                    const ciAttempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
                    append("ci_check_recorded", "ci_wait", `${runId}:ci:pre-merge:${ciAttempt}`, {
                      attempt: ciAttempt,
                      prNumber: prRec.number,
                      headSha: currentHeadSha,
                      status: "failed",
                      checks: preMergeSnap.checks,
                      failingChecks: preMergeSnap.failingChecks,
                      summary: `Pre-merge check revalidation found failed: ${preMergeSnap.summary}`,
                    });
                    throw new MergeChecksNotReadyError(
                      prRec.number,
                      `FAIL checks: failing: ${preMergeSnap.failingChecks.join(", ") || preMergeSnap.summary}`,
                    );
                  }
                  if (
                    (preMergeSnap.state === "green" &&
                      (preMergeSnap.mergeStateStatus === "BEHIND" || preMergeSnap.mergeStateStatus === "DIRTY")) ||
                    (preMergeSnap.mergeStateStatus === "DIRTY" &&
                      preMergeSnap.checks.length === 0 &&
                      preMergeSnap.state === "pending")
                  ) {
                    const repaired = await recoverFromBaseDrift({
                      mergeState: preMergeSnap.mergeStateStatus,
                      detail: preMergeSnap.summary,
                      prNumber: prRec.number,
                      prUrl: prRec.url,
                      currentHeadSha,
                    });
                    if (!repaired.ok) {
                      return repaired.stoppedState;
                    }
                    headSha = repaired.headSha;
                    claims = repaired.claims;
                    prInfo = repaired.prInfo;
                    revalidationDeadlineMs = undefined;
                    const rewaited = await waitForCiReady(true);
                    if (!rewaited.ok) return rewaited.stoppedState;
                    currentStage = "merge";
                    continue;
                  }
                  // Pending check or unresolved policy during pre-merge revalidation: enforce shared
                  // deadline BEFORE starting another revalidation cycle, then return to bounded CI wait.
                  revalidationDeadlineMs ??= clockNow() + ciTimeoutMs;
                  if (clockNow() >= revalidationDeadlineMs) {
                    return stopRevalidationTimeout(preMergeSnap.summary);
                  }
                  const ciAttempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
                  append("ci_check_recorded", "ci_wait", `${runId}:ci:pre-merge:${ciAttempt}`, {
                    attempt: ciAttempt,
                    prNumber: prRec.number,
                    headSha: currentHeadSha,
                    status: "pending",
                    checks: preMergeSnap.checks,
                    failingChecks: preMergeSnap.failingChecks,
                    summary: `Pre-merge check revalidation returned to CI wait: ${preMergeSnap.summary}`,
                  });
                  if (ciPollIntervalMs > 0) {
                    const backoffMs = Math.min(ciPollIntervalMs, Math.max(0, revalidationDeadlineMs - clockNow()));
                    if (backoffMs > 0) await sleepMs(backoffMs);
                  }
                  if (clockNow() >= revalidationDeadlineMs) {
                    return stopRevalidationTimeout(preMergeSnap.summary);
                  }
                  const rewaited = await waitForCiReady(true, revalidationDeadlineMs);
                  if (!rewaited.ok) return rewaited.stoppedState;
                  if (replayJournal(runPaths.journalPath).state.headSha !== currentHeadSha) {
                    revalidationDeadlineMs = undefined;
                  }
                  currentStage = "merge";
                  continue;
                }
              }

              // Record hash-chained gate receipts on (currentHeadSha, liveMergeBase) so `gate merge` has complete evidence!
              const recordGateReceiptsForHead = async (forceRerecord: boolean): Promise<void> => {
                if (!effectiveGateRecorder) return;
                fetchBase?.(repoRoot, baseBranch, env);
                const latestBeforeRecord = replayJournal(runPaths.journalPath).state;
                const currentReceiptBaseSha = resolveEffectiveDiffBase(
                  repoRoot,
                  baseBranch,
                  currentHeadSha,
                  latestBeforeRecord.baseSha!,
                  env,
                );
                const expectedReceiptKey = receiptScopeKey(currentHeadSha, currentReceiptBaseSha);
                if (!forceRerecord && latestBeforeRecord.gateReceipts?.key === expectedReceiptKey) {
                  return;
                }
                const { preflight } = await ensureMcp("merge");
                const latestState = replayJournal(runPaths.journalPath).state;
                const existingSharedBrief = join(runPaths.runDir, "shared-brief.md");
                const sharedFiles = latestState.keyStage?.lockedSpec
                  ? [
                      existsSync(existingSharedBrief)
                        ? existingSharedBrief
                        : writeSharedContractBrief(runPaths.runDir, {
                            ...latestState.keyStage.lockedSpec,
                            includeProtocolSnippet: false,
                          }),
                    ]
                  : undefined;
                const recordCtx: GateRecordContext = {
                  runId,
                  repoRoot,
                  repoSlug: repo,
                  baseBranch,
                  baseSha: latestState.baseSha!,
                  headSha: currentHeadSha,
                  prNumber: prRec.number,
                  requestPath: runPaths.requestPath,
                  ...(sharedFiles ? { sharedFiles } : {}),
                  lock: preflight.lock!,
                  state: latestState,
                };
                let receipts: ReadonlyArray<string>;
                try {
                  receipts = await effectiveGateRecorder.recordAll(recordCtx);
                } catch (recErr) {
                  if (recErr instanceof MergePrecheckRefusedError) {
                    throw new MergePrecheckRefusedError(
                      prRec.number,
                      recErr.detail,
                      recErr.failedChecks,
                      prRec.url,
                    );
                  }
                  const msg = recErr instanceof Error ? recErr.message : String(recErr);
                  if (msg.includes("fetch the PR base")) {
                    const fetched = fetchBase
                      ? fetchBase(repoRoot, baseBranch, env, { force: true })
                      : { attempted: false, ok: false, detail: "no fetchBase configured" };
                    if (!fetched.ok) {
                      throw new MergePrecheckRefusedError(
                        prRec.number,
                        `PR base '${baseBranch}' could not be fetched for gate receipt recording (${fetched.detail}; original error: ${msg})`,
                        undefined,
                        prRec.url,
                      );
                    }
                    try {
                      receipts = await effectiveGateRecorder.recordAll(recordCtx);
                    } catch (retryErr) {
                      const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
                      if (retryErr instanceof MergePrecheckRefusedError || retryMsg.includes("fetch the PR base")) {
                        throw new MergePrecheckRefusedError(
                          prRec.number,
                          retryErr instanceof MergePrecheckRefusedError
                            ? retryErr.detail
                            : `Gate receipt recording still requires PR base '${baseBranch}' after forced fetch: ${retryMsg}`,
                          undefined,
                          prRec.url,
                        );
                      }
                      throw retryErr;
                    }
                  } else {
                    throw recErr;
                  }
                }
                const certifiedBaseSha = certifiedReviewBaseSha(latestState, latestState.baseSha!);
                const recordedKey = receiptScopeKey(currentHeadSha, certifiedBaseSha);
                append("gate_receipts_recorded", "merge", `${runId}:gate-receipts:${recordedKey}`, {
                  key: recordedKey,
                  headSha: currentHeadSha,
                  baseSha: certifiedBaseSha,
                  receipts,
                });
              };
              await recordGateReceiptsForHead(false);

              const verifyBeforeMerge = (): void => {
                verifyPinnedLockOnDisk(replayJournal(runPaths.journalPath).state);
              };
              const recordDispatch = async () => {
                verifyBeforeMerge();
                append("merge_progress", "merge", `${runId}:merge:dispatch`, {
                  phase: "merge_dispatched",
                  prNumber: prRec.number,
                  headSha: currentHeadSha,
                  method: mergeMethod,
                });
                await checkpoint("after_dispatch:merge");
                verifyBeforeMerge();
              };
              verifyBeforeMerge();
              const usesGateMergeRunner = mergeRunner instanceof GateMergeRunner;
              if (!usesGateMergeRunner) {
                await recordDispatch();
              }
              verifyBeforeMerge();
              fetchBase?.(repoRoot, baseBranch, env);
              let merged: Awaited<ReturnType<MergeRunner["mergePr"]>>;
              try {
                merged = await mergeRunner.mergePr({
                  repo,
                  prNumber: prRec.number,
                  headSha: currentHeadSha,
                  baseBranch,
                  method: mergeMethod,
                  repoRoot,
                  priorMergeDispatched,
                  ...(usesGateMergeRunner ? { onBeforeGateInvoke: recordDispatch } : {}),
                });
              } catch (mergeErr) {
                if (
                  mergeErr instanceof MergeOwnerActionError ||
                  mergeErr instanceof MergeBaseFetchRequiredError ||
                  mergeErr instanceof MergeBaseUpdateRequiredError ||
                  mergeErr instanceof MergeChecksNotReadyError ||
                  mergeErr instanceof MergePrecheckRefusedError
                ) {
                  append("merge_progress", "merge", `${runId}:merge:refused`, {
                    phase: "merge_refused",
                    prNumber: prRec.number,
                    headSha: currentHeadSha,
                    method: mergeMethod,
                  });
                }
                if (mergeErr instanceof MergeBaseFetchRequiredError) {
                  const usedRetries = baseFetchRetryByHead.get(currentHeadSha) ?? 0;
                  if (usedRetries < 1) {
                    baseFetchRetryByHead.set(currentHeadSha, usedRetries + 1);
                    const fetched = fetchBase
                      ? fetchBase(repoRoot, baseBranch, env, { force: true })
                      : { attempted: false, ok: true, detail: "no fetchBase configured" };
                    if (!fetched.ok) {
                      return stopRun(
                        "merge",
                        "merge_precheck_refused",
                        `PR #${prRec.number} (${prRec.url}) needs base branch '${baseBranch}' fetched before \`gate merge\`, but \`git fetch\` failed (${fetched.detail}). Fetch '${baseBranch}' and run \`fullsend resume ${runId}\`.`,
                        {
                          prNumber: prRec.number,
                          prUrl: prRec.url,
                          headSha: currentHeadSha,
                          failedChecks: mergeErr.failedChecks,
                        },
                      );
                    }
                    await recordGateReceiptsForHead(true);
                    continue;
                  }
                  return stopRun(
                    "merge",
                    "merge_precheck_refused",
                    `PR #${prRec.number} (${prRec.url}) still reports a missing PR base commit after fetching '${baseBranch}' (${mergeErr.detail}). Fetch the PR base and run \`fullsend resume ${runId}\`.`,
                    {
                      prNumber: prRec.number,
                      prUrl: prRec.url,
                      headSha: currentHeadSha,
                      failedChecks: mergeErr.failedChecks,
                    },
                  );
                }
                if (mergeErr instanceof MergeBaseUpdateRequiredError) {
                  const repaired = await recoverFromBaseDrift({
                    mergeState: mergeErr.mergeState,
                    detail: mergeErr.detail,
                    prNumber: prRec.number,
                    prUrl: prRec.url,
                    currentHeadSha,
                    failedChecks: mergeErr.failedChecks,
                  });
                  if (!repaired.ok) {
                    return repaired.stoppedState;
                  }
                  headSha = repaired.headSha;
                  claims = repaired.claims;
                  prInfo = repaired.prInfo;
                  revalidationDeadlineMs = undefined;
                  const rewaited = await waitForCiReady(true);
                  if (!rewaited.ok) {
                    return rewaited.stoppedState;
                  }
                  currentStage = "merge";
                  continue;
                }
                if (mergeErr instanceof MergeChecksNotReadyError) {
                  const ciAttempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
                  append("ci_check_recorded", "ci_wait", `${runId}:ci:recheck:${ciAttempt}`, {
                    attempt: ciAttempt,
                    prNumber: prRec.number,
                    headSha: currentHeadSha,
                    status: mergeErr.isDefinitiveFailure ? "failed" : "pending",
                    checks: [],
                    failingChecks: mergeErr.isDefinitiveFailure ? [mergeErr.checksLine.slice(0, 200)] : [],
                    summary: `Gate check detected incomplete/failing CI before merge: ${mergeErr.checksLine}`,
                  });
                  if (!mergeErr.isDefinitiveFailure) {
                    revalidationDeadlineMs ??= clockNow() + ciTimeoutMs;
                    if (clockNow() >= revalidationDeadlineMs) {
                      return stopRevalidationTimeout(mergeErr.checksLine);
                    }
                    const rewaited = await waitForCiReady(true, revalidationDeadlineMs);
                    if (!rewaited.ok) return rewaited.stoppedState;
                    if (replayJournal(runPaths.journalPath).state.headSha !== currentHeadSha) {
                      revalidationDeadlineMs = undefined;
                    }
                    currentStage = "merge";
                    continue;
                  }
                  return stopRun(
                    "merge",
                    "merge_checks_not_ready",
                    `PR #${prRec.number} (${prRec.url}) cannot merge because CI checks failed on head ${currentHeadSha.slice(0, 12)}: ${mergeErr.checksLine}. Resume with \`fullsend resume ${runId}\` to fix CI or inspect the failing checks.`,
                    {
                      prNumber: prRec.number,
                      prUrl: prRec.url,
                      headSha: currentHeadSha,
                      error: mergeErr.message,
                      errorName: mergeErr.name,
                      checksLine: mergeErr.checksLine,
                      ...(mergeErr.failedChecks ? { failedChecks: mergeErr.failedChecks } : {}),
                    },
                  );
                }
                throw mergeErr;
              }
              if (!merged.merged || !FULL_SHA_RE.test(merged.mergeCommitSha)) {
                throw new Error(
                  `Merge runner failed to produce a valid 40-hex mergeCommitSha for PR #${prRec.number}.`,
                );
              }
              await checkpoint("after_side_effect:merge");
              append("merge_recorded", "merge", `${runId}:merge:recorded`, {
                prNumber: prRec.number,
                prUrl: prRec.url,
                headSha: currentHeadSha,
                mergeCommitSha: merged.mergeCommitSha,
                method: merged.method,
                alreadyMerged: merged.alreadyMerged,
                ...(merged.externalMerge ? { externalMerge: true } : {}),
              });
            }
          }
          append("transition_completed", "merge", `${runId}:merge:completed`, {
            prNumber: prRec.number,
            mergeCommitSha: replayJournal(runPaths.journalPath).state.merge!.mergeCommitSha,
          });
          await checkpoint("after_stage:merge");
          break;
        }
      }

      // === Stage 14: report & finalize (hash the finalized completed state!) ===
      currentStage = "report";
      if (hasPendingCappedCleanup(replayJournal(runPaths.journalPath).state)) {
        const { client } = await ensureMcp("report");
        await reconcileAllPendingCappedCheckers(client, runPaths.journalPath, runId);
      }
      await checkpoint("before_finalize");
      append("transition_completed", "report", `${runId}:report:completed`, { status: "completed" });
      append("run_completed", "report", `${runId}:complete`, {
        completedStages: replayJournal(runPaths.journalPath).state.completedStages,
      });
      emitReportMarker("completed");
      return replayJournal(runPaths.journalPath).state;
    } catch (err) {
      if (err instanceof CheckpointCrashError) {
        throw err.causeError;
      }
      if (err instanceof PipelineInvariantError) {
        throw err;
      }
      if (err instanceof ThreadStalledError) {
        return stopRun(currentStage, err.stopReason, err.question, {
          threadId: err.threadId,
          ...(err.runId ? { threadRunId: err.runId } : {}),
          pendingRequestCount: err.pendingRequestCount,
          ...(err.pendingRequests && err.pendingRequests.length > 0 ? { pendingRequests: err.pendingRequests } : {}),
          ...(err.threadStatus ? { threadStatus: err.threadStatus } : {}),
        });
      }
      if (err instanceof CheckerCapCleanupError) {
        return stopRun(currentStage, "checker_cleanup_uncertain", err.question, {
          role: err.role,
          threadId: err.threadId,
          ...(err.projectId ? { projectId: err.projectId } : {}),
          ...(err.interruptError ? { interruptError: err.interruptError } : {}),
          ...(err.cleanupError ? { cleanupError: err.cleanupError } : {}),
        });
      }
      if (err instanceof CheckerRunawayError) {
        return stopRun(currentStage, "checker_runaway", err.question, {
          role: err.role,
          capKind: err.capKind,
          threadId: err.threadId,
          firstThreadId: err.firstThreadId,
          firstAttemptOutcome: err.firstAttemptOutcome,
          ...(err.firstCapKind ? { firstCapKind: err.firstCapKind } : {}),
          capMs: err.capMs,
          elapsedMs: err.elapsedMs,
          ...(err.baseClientRequestId ? { checkerClientRequestId: err.baseClientRequestId } : {}),
          ...(err.exhaustedCycle !== undefined ? { exhaustedCycle: err.exhaustedCycle } : {}),
        });
      }
      if (err instanceof BuilderInvalidOutputError) {
        return stopRun(err.stage, "builder_no_output", err.question, {
          threadId: err.threadId,
          firstThreadId: err.firstThreadId,
          lastError: err.lastError,
          ...(err.firstError ? { firstError: err.firstError } : {}),
        });
      }
      if (err instanceof CheckerNoOutputError) {
        return stopRun(currentStage, "checker_no_output", err.question, {
          role: err.role,
          threadId: err.threadId,
          firstThreadId: err.firstThreadId,
          lastError: err.lastError,
          ...(err.firstError ? { firstError: err.firstError } : {}),
          ...(err.lastAssistantMessage ? { lastAssistantMessage: err.lastAssistantMessage } : {}),
          ...(err.baseClientRequestId ? { checkerClientRequestId: err.baseClientRequestId } : {}),
          ...(err.exhaustedCycle !== undefined ? { exhaustedCycle: err.exhaustedCycle } : {}),
        });
      }
      if (err instanceof MergeOwnerActionError) {
        return stopRun("merge", err.stopReason, err.question, {
          prNumber: err.prNumber,
          ...(err.prUrl ? { prUrl: err.prUrl } : {}),
          ...(err.failedChecks && err.failedChecks.length > 0 ? { failedChecks: err.failedChecks } : {}),
        });
      }
      if (err instanceof MergeChecksNotReadyError) {
        return stopRun(
          "merge",
          "merge_checks_not_ready",
          `PR #${err.prNumber}${err.prUrl ? ` (${err.prUrl})` : ""} cannot merge because CI checks are not ready: ${err.checksLine}. Resume with \`fullsend resume ${runId}\` once CI is ready or to fix the failing checks.`,
          {
            prNumber: err.prNumber,
            ...(err.prUrl ? { prUrl: err.prUrl } : {}),
            error: err.message,
            errorName: err.name,
            checksLine: err.checksLine,
            ...(err.failedChecks && err.failedChecks.length > 0 ? { failedChecks: err.failedChecks } : {}),
          },
        );
      }
      if (err instanceof MergePrecheckRefusedError) {
        return stopRun(
          "merge",
          "merge_precheck_refused",
          `PR #${err.prNumber}${err.prUrl ? ` (${err.prUrl})` : ""} was refused by \`gate merge\` (${err.detail}). Resolve the failing gate check(s), then run \`fullsend resume ${runId}\`.`,
          {
            prNumber: err.prNumber,
            ...(err.prUrl ? { prUrl: err.prUrl } : {}),
            error: err.message,
            errorName: err.name,
            ...(err.failedChecks && err.failedChecks.length > 0 ? { failedChecks: err.failedChecks } : {}),
          },
        );
      }
      if (err instanceof TokenExpiredError) {
        return stopRun(
          currentStage,
          "token_expired",
          `T3 bearer token expired during stage '${currentStage}' (${err.message}). Re-authenticate headless T3 credentials and run \`fullsend resume <run-id>\` to reattach without losing progress.`,
          {
            ...(err.tokenSid ? { tokenSid: err.tokenSid } : {}),
            ...(err.tokenExpiresAt ? { tokenExpiresAt: err.tokenExpiresAt } : {}),
          },
        );
      }
      // General backstop (Item 1): any unclassified stage error becomes a resumable stop with
      // full untruncated logs saved on disk and journaled — NEVER a terminal `run_failed`.
      const errorName = err instanceof Error && err.name ? err.name : typeof err;
      const errorMessage = err instanceof Error ? err.message : String(err);
      const errorStack = err instanceof Error && typeof err.stack === "string" ? err.stack : undefined;
      const causeText =
        err instanceof Error && "cause" in err && err.cause !== undefined
          ? err.cause instanceof Error
            ? `${err.cause.name}: ${err.cause.message}${err.cause.stack ? `\n${err.cause.stack}` : ""}`
            : String(err.cause)
          : undefined;
      let nextSeq = Date.now();
      try {
        nextSeq = replayJournal(runPaths.journalPath).state.lastSeq + 1;
      } catch {
        // Fallback to timestamp if journal cannot be replayed.
      }
      const logsDir = join(runPaths.runDir, "logs");
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      chmodSync(logsDir, 0o700);
      const logPath = join(logsDir, `stage-error-${currentStage}-${nextSeq}.log`);
      const logBody = [
        `timestamp: ${new Date().toISOString()}`,
        `runId: ${runId}`,
        `stage: ${currentStage}`,
        `errorName: ${errorName}`,
        "",
        "--- message ---",
        errorMessage,
        ...(errorStack ? ["", "--- stack ---", errorStack] : []),
        ...(causeText ? ["", "--- cause ---", causeText] : []),
        "",
      ].join("\n");
      writeFileAtomic(logPath, logBody, 0o600);
      const question = `Stage '${currentStage}' stopped on an unclassified error (${errorName}): ${errorMessage}\nFull error log: ${logPath}\nResume with \`fullsend resume ${runId}\`.`;
      return stopRun(currentStage, "unclassified_stage_error", question, {
        error: errorMessage,
        errorName,
        ...(errorStack ? { errorStack } : {}),
        logPath,
        details: {
          error: errorMessage,
          errorName,
          ...(errorStack ? { errorStack } : {}),
          ...(causeText ? { cause: causeText } : {}),
          logPath,
        },
      });
    }
  } finally {
    if (ownedClient) {
      await ownedClient.close();
    }
    lockHandle.release();
  }
}
