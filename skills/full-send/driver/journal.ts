import { dlopen, FFIType } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type ArbiterAgreesWith,
  type ArbiterPrecedentCitation,
  type BuilderFindingResponse,
  CATEGORY_GENERAL_RULE_THRESHOLD,
  type EntryPointSpec,
  FULL_SHA_RE,
  type IntegrityClaimRuling,
  type IntegrityClaimStatus,
  INTEGRITY_RULES,
  type IntegrityRule,
  type KeyGradeMode,
  MISSING_GENERAL_RULE_CATEGORY,
  normalizeCategorySlug,
  parseArbiterPrecedentCitation,
  type PublicFixtureCase,
  type ReviewerFinding,
  type RunnerDescriptor,
  validateEntryPointSpec,
  validateRunnerDescriptor,
} from "./schemas.ts";
import type { ModelSelection } from "./t3.ts";

export class PipelineInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PipelineInvariantError";
  }
}

export const SKELETON_STAGES = ["intake", "issue", "preflight", "ready"] as const;
export const PIPELINE_STAGES = [
  "intake",
  "issue",
  "preflight",
  "key",
  "build",
  "proof",
  "grade",
  "sweep",
  "integrity",
  "review",
  "pr",
  "ci_wait",
  "merge",
  "report",
] as const;
export const JOURNAL_STAGES = [
  ...SKELETON_STAGES,
  "checker",
  "key",
  "build",
  "proof",
  "grade",
  "sweep",
  "integrity",
  "review",
  "arbiter",
  "fix",
  "pr",
  "ci_wait",
  "merge",
  "report",
] as const;
export type JournalStage = (typeof JOURNAL_STAGES)[number];
export type PipelineMode = "skeleton" | "full";
export type RunStatus = "running" | "completed" | "stopped" | "failed";

export type JournalEventType =
  | "run_created"
  | "worker_started"
  | "transition_started"
  | "transition_progress"
  | "transition_completed"
  | "transition_failed"
  | "token_warning_recorded"
  | "token_metadata_updated"
  | "checker_prepared"
  | "checker_started"
  | "checker_progress"
  | "checker_completed"
  | "checker_failed"
  | "checker_capped"
  | "checker_no_output_repair_requested"
  | "checker_no_output"
  | "checker_cleaned_up"
  | "checker_cleanup_deferred"
  | "key_stage_decided"
  | "oracle_disagreements_resolved"
  | "build_completed"
  | "proof_recorded"
  | "grade_plan_recorded"
  | "grade_draw_pinned"
  | "grade_recorded"
  | "sweep_recorded"
  | "integrity_recorded"
  | "pending_fix_started"
  | "pending_fix_progress"
  | "pending_fix_completed"
  | "review_round_started"
  | "review_round_completed"
  | "review_loop_approved"
  | "builder_reply_requested"
  | "builder_reply_rejected"
  | "builder_reply_recorded"
  | "arbiter_ruling_recorded"
  | "category_general_rule_triggered"
  | "finding_category_downgraded"
  | "decision_recorded"
  | "fix_completed"
  | "gate_receipts_recorded"
  | "pr_progress"
  | "pr_recorded"
  | "ci_check_recorded"
  | "merge_progress"
  | "merge_recorded"
  | "report_emitted"
  | "stage_stopped"
  | "run_stopped"
  | "stop_resumed"
  | "run_completed"
  | "run_failed";

export interface JournalEntry {
  readonly seq: number;
  readonly ts: string;
  readonly runId: string;
  readonly type: JournalEventType;
  readonly stage: JournalStage;
  readonly transitionId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RunPaths {
  readonly stateDir: string;
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath: string;
  readonly lockSnapshotPath: string;
  readonly journalPath: string;
  readonly workerMetaPath: string;
  readonly workerLogPath: string;
  readonly lockPath: string;
}

export interface RunLockHandle {
  readonly fd: number;
  readonly lockPath: string;
  release(): void;
}

export interface InFlightTransition {
  readonly transitionId: string;
  readonly stage: JournalStage;
  readonly clientRequestId: string;
  readonly startedSeq: number;
  readonly attempt: number;
  readonly progress?: Readonly<Record<string, unknown>>;
}

export interface TransitionRecord {
  readonly transitionId: string;
  readonly stage: JournalStage;
  readonly clientRequestId: string;
  readonly attempt: number;
  readonly status: "started" | "completed" | "failed";
  readonly startedSeq: number;
  readonly completedSeq?: number;
  readonly progress?: Readonly<Record<string, unknown>>;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

export interface FiledIssueSummary {
  readonly number: number;
  readonly url: string;
  readonly createdAt: string;
  readonly repo: string;
  readonly bodySha256: string;
}

export interface CheckerRunRecord {
  readonly role: string;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly requestSha256?: string;
  readonly baseSha?: string;
  readonly commitSha: string;
  readonly clientRequestId: string;
  readonly projectId?: string;
  readonly checkoutDir?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly modelSelection?: ModelSelection;
  readonly provider?: string;
  readonly model?: string;
  readonly status: "prepared" | "started" | "completed" | "failed" | "capped" | "no_output";
  readonly cleanedUp: boolean;
  readonly startedSeq: number;
  readonly completedSeq?: number;
  readonly output?: unknown;
  readonly error?: string;
  readonly cleanupDeferredError?: string;
  readonly capKind?: "no_progress" | "wall_timeout";
  readonly capAttempt?: number;
  readonly capElapsedMs?: number;
  readonly capLimitMs?: number;
  readonly interrupted?: boolean;
  readonly interruptError?: string;
  readonly waitStartedAtMs?: number;
  readonly lastProgressAtMs?: number;
  readonly lastItemCount?: number;
  readonly preparedAt?: string;
  readonly startedAt?: string;
  readonly launchDispatched?: boolean;
  readonly projectPreserved?: boolean;
  readonly noOutputAttempt?: number;
  readonly repairRequested?: boolean;
  readonly repairDispatched?: boolean;
  readonly repairClientRequestId?: string;
  readonly repairRunId?: string;
  readonly repairMessage?: string;
  readonly repairBaselinePending?: boolean;
  readonly initialThreadRunId?: string;
  readonly lastAssistantMessage?: string;
}

export type KeyStageDecision =
  | "skipped_no_contract"
  | "contract_required"
  | "key_writer_disagreement"
  | "key_spec_ambiguous"
  | "key_oracle_protocol_failed"
  | "key_oracle_ambiguous";

export interface LockedKeySpecRecord {
  readonly gradeMode: KeyGradeMode;
  readonly entryPoint: EntryPointSpec;
  readonly rules: ReadonlyArray<string>;
  readonly publicFixtures: ReadonlyArray<PublicFixtureCase>;
  readonly baseRunner?: RunnerDescriptor;
  readonly inputGenCommand?: string;
  readonly oracleFiles?: ReadonlyArray<string>;
  readonly resolutionsPath?: string;
  readonly oracleResolutions?: Readonly<Record<string, "A" | "B">>;
  readonly arbitrated?: boolean;
  readonly arbitrationReason?: string;
}

export interface KeyWriterDecisionSummary {
  readonly role: "key_writer_a" | "key_writer_b";
  readonly family: string;
  readonly provider: string;
  readonly model: string;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly status: "contract" | "no_contract";
  readonly oracleCommand: string | null;
  readonly rules: ReadonlyArray<string>;
  readonly reason: string;
  readonly gradeMode?: KeyGradeMode;
  readonly entryPoint?: EntryPointSpec;
  readonly baseRunner?: RunnerDescriptor;
  readonly publicFixtures?: ReadonlyArray<PublicFixtureCase>;
}

export interface KeyStageRecord {
  readonly decision: KeyStageDecision;
  readonly baseSha: string;
  readonly requestSha256: string;
  readonly keyWriterA: KeyWriterDecisionSummary;
  readonly keyWriterB: KeyWriterDecisionSummary;
  readonly lockedSpec?: LockedKeySpecRecord;
  readonly skipReason?: string;
  readonly arbitrated?: boolean;
  readonly ambiguityReason?: string;
  readonly decidedSeq: number;
  readonly decidedAt: string;
}

export interface PersistedReviewContext {
  readonly diffCommand?: string;
  readonly proofSummary?: string;
  readonly sweepGroups?: ReadonlyArray<string>;
  readonly integrityRulings?: ReadonlyArray<string>;
  readonly builderClaims?: string | ReadonlyArray<string>;
  readonly extraInstructions?: string;
}

export interface ReviewFixRecord {
  readonly previousHeadSha: string;
  readonly newHeadSha: string;
  readonly proofPassed: boolean;
  readonly failureReason?: string;
  readonly reviewContext?: PersistedReviewContext;
}

export interface PendingBuilderReplyRecord {
  readonly attempt: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
}

export interface ReviewRoundRecord {
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly briefId?: string;
  readonly briefSha256?: string;
  readonly reviewContext?: PersistedReviewContext;
  readonly status: "started" | "completed";
  readonly verdict?: "APPROVE" | "CHANGES";
  readonly findings?: ReadonlyArray<ReviewerFinding>;
  readonly pendingBuilderReply?: PendingBuilderReplyRecord;
  readonly builderReplyAttemptCount?: number;
  readonly builderReply?: ReadonlyArray<BuilderFindingResponse>;
  readonly fix?: ReviewFixRecord;
  readonly startedSeq: number;
  readonly completedSeq?: number;
}

export interface StageStopRecord {
  readonly stage: JournalStage;
  readonly reason: string;
  readonly roundsUsed?: number;
  readonly headSha?: string;
  readonly openFindings?: ReadonlyArray<ReviewerFinding>;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly stoppedSeq: number;
  readonly stoppedAt: string;
}

export type ArbiterRulingOutcome =
  | "upheld"
  | "dismissed"
  | "decided_for_builder"
  | "decided_for_reviewer"
  | "stopped_ambiguous";

export interface ArbiterRulingRecord {
  readonly round: number;
  readonly headSha: string;
  readonly findingId: string;
  readonly findingKey: string;
  readonly finding: ReviewerFinding;
  readonly builderReason: string;
  readonly arbiterProvider: string;
  readonly arbiterModel: string;
  readonly arbiterFamily: string;
  readonly builderFamily: string;
  readonly reviewerFamily: string;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly clientRequestId: string;
  readonly ruling: "uphold" | "dismiss" | "ambiguous";
  readonly agreesWith: ArbiterAgreesWith;
  readonly category?: string;
  readonly precedentEstablishesReading: boolean;
  readonly precedentCited: ArbiterPrecedentCitation | null;
  readonly reversible: boolean;
  readonly decision: string;
  readonly reason: string;
  readonly outcome: ArbiterRulingOutcome;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface RecordedDecisionRecord {
  readonly round: number;
  readonly headSha: string;
  readonly findingId: string;
  readonly findingKey: string;
  readonly decision: string;
  readonly precedentCited: ArbiterPrecedentCitation;
  readonly reversible: true;
  readonly agreesWith: "builder" | "reviewer";
  readonly agreeingFamilies: readonly [string, string];
  readonly arbiterModel: string;
  readonly reason: string;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface ReviewLoopRecord {
  readonly maxRounds?: number;
  readonly baseSha?: string;
  readonly currentHeadSha?: string;
  readonly rounds: ReadonlyArray<ReviewRoundRecord>;
  readonly approved?: {
    readonly round: number;
    readonly headSha: string;
    readonly briefSha256: string;
    readonly clearedBySettledDismissals?: boolean;
    readonly clearedByCategoryDowngrade?: boolean;
    readonly downgradedFindingIds?: ReadonlyArray<string>;
  };
  readonly stopped?: StageStopRecord;
}

export interface BuildRecord {
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly claims?: ReadonlyArray<string>;
  readonly gradeRunner?: RunnerDescriptor;
  readonly completedSeq: number;
  readonly completedAt: string;
}

export interface EffectiveGradePlanRecord {
  readonly headSha: string;
  readonly mode: KeyGradeMode;
  readonly runnerCommand: string;
  readonly baseRunnerCommand?: string;
  readonly inputsPath?: string;
  readonly inputGen?: string;
  readonly oracleFiles?: ReadonlyArray<string>;
  readonly drawSeed?: string;
  readonly resolutionsPath?: string;
  readonly requiredRules: ReadonlyArray<string>;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface ProofRunRecord {
  readonly attempt: number;
  readonly headSha: string;
  readonly passed: boolean;
  readonly commands: ReadonlyArray<string>;
  readonly summary: string;
  readonly failureReason?: string;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface GradeRunRecord {
  readonly attempt: number;
  readonly headSha: string;
  readonly status: "passed" | "failed" | "skipped_no_contract";
  readonly backend?: "local" | "ci" | "remote";
  readonly keySha256?: string;
  readonly casesSha256?: string;
  readonly drawSeed?: string;
  readonly resolutionsPath?: string;
  readonly failedRuleIds: ReadonlyArray<string>;
  readonly canaryLeaked?: boolean;
  readonly receiptPath?: string;
  readonly reason?: string;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface SweepRunRecord {
  readonly attempt: number;
  readonly headSha: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly reason: string;
  readonly contractPath?: string;
  readonly groups: ReadonlyArray<string>;
  readonly unexplainedGroups: ReadonlyArray<string>;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface IntegrityRunRecord {
  readonly attempt: number;
  readonly headSha: string;
  readonly baseSha?: string;
  readonly status: "clean" | "passed" | "changes_required";
  readonly flags: ReadonlyArray<string>;
  readonly rulings: ReadonlyArray<{
    readonly flagId: string;
    readonly ruling: "KEEP" | "REPLACE" | "REVERT";
    readonly rule?: IntegrityRule;
    readonly category?: string;
    readonly originalRuling?: "REPLACE" | "REVERT";
    readonly downgradedToNit?: boolean;
    readonly contentHash?: string;
    readonly reason: string;
    readonly alternative?: string | null;
  }>;
  readonly claimRulings?: ReadonlyArray<IntegrityClaimRuling>;
  readonly cachedFlagIds?: ReadonlyArray<string>;
  readonly judgedFlagIds?: ReadonlyArray<string>;
  readonly judgeModel?: string;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface DowngradedFindingRecord {
  readonly category: string;
  readonly count: number;
  readonly stage: JournalStage;
  readonly round?: number;
  readonly attempt?: number;
  readonly findingId: string;
  readonly originalSeverity: string;
  readonly downgradedSeverity: "nit";
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface PullRequestProgressRecord {
  readonly phase: "create_dispatched" | "created" | "updated";
  readonly number?: number;
  readonly url?: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly recordedSeq: number;
}

export interface PullRequestRecord {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly decisionsCount: number;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface CiCheckItemRecord {
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string | null;
  readonly url?: string;
}

export interface CiCheckRunRecord {
  readonly attempt: number;
  readonly prNumber: number;
  readonly headSha: string;
  readonly status: "green" | "failed" | "timed_out" | "pending";
  readonly checks: ReadonlyArray<CiCheckItemRecord>;
  readonly failingChecks: ReadonlyArray<string>;
  readonly summary: string;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface MergeProgressRecord {
  readonly phase: "merge_dispatched" | "merge_refused";
  readonly prNumber: number;
  readonly headSha: string;
  readonly method: string;
  readonly recordedSeq: number;
}

export interface MergeRecord {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headSha: string;
  readonly mergeCommitSha: string;
  readonly method: string;
  readonly alreadyMerged: boolean;
  readonly externalMerge?: boolean;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface RunStoppedRecord {
  readonly stopReason: string;
  readonly stage: JournalStage;
  readonly question: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly pendingRequestCount?: number;
  readonly pendingRequests?: ReadonlyArray<{
    readonly id?: string;
    readonly kind: "question" | "approval" | "unknown";
    readonly title?: string;
    readonly detail?: string;
  }>;
  readonly threadStatus?: string;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly headSha?: string;
  readonly checkerClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly error?: string;
  readonly errorName?: string;
  readonly errorStack?: string;
  readonly logPath?: string;
  readonly drawSeed?: string;
  readonly disagreementIds?: ReadonlyArray<string>;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly stoppedSeq: number;
  readonly stoppedAt: string;
}

export interface ReportEmittedRecord {
  readonly status: RunStatus;
  readonly reportSha256: string;
  readonly emittedSeq: number;
  readonly emittedAt: string;
}

export interface GradeConfigRecord {
  readonly mode?: "oracle-grade" | "old-code-grade";
  readonly runnerCommand?: string;
  readonly baseRunnerCommand?: string;
  readonly inputsPath?: string;
  readonly inputGen?: string;
}

export interface SweepConfigRecord {
  readonly dir: string;
  readonly newCmd: string;
}

export interface StopResumedRecord {
  readonly stopSeq: number;
  readonly stopReason: string;
  readonly stage: JournalStage;
  readonly checkerClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly answer?: string;
  readonly answerSha256?: string;
  readonly extraRounds?: number;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly gradeConfig?: GradeConfigRecord;
  readonly sweepConfig?: SweepConfigRecord;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface PendingFixRecord {
  readonly stage: "proof" | "grade" | "sweep" | "integrity" | "review" | "ci_wait" | "merge";
  readonly attempt: number;
  readonly headSha: string;
  readonly branch: string;
  readonly clientRequestId: string;
  readonly feedback: string;
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly failingChecks?: ReadonlyArray<string>;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly startedSeq: number;
}

export function receiptScopeKey(headSha: string, baseSha: string): string {
  return `${headSha}:${baseSha}`;
}

export interface GateReceiptsRecord {
  readonly key: string;
  readonly headSha: string;
  readonly baseSha?: string;
  readonly recordedAt: string;
  readonly recordedSeq: number;
  readonly receipts: ReadonlyArray<string>;
}

export interface ReplayedRunState {
  readonly runId: string;
  readonly status: RunStatus;
  readonly pipelineMode: PipelineMode;
  readonly currentStage: JournalStage;
  readonly completedStages: ReadonlyArray<JournalStage>;
  readonly repoRoot?: string;
  readonly repoSlug?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly gradeConfig?: GradeConfigRecord;
  readonly sweepConfig?: SweepConfigRecord;
  readonly projectId?: string;
  readonly lockPath?: string;
  readonly mcpUrl?: string;
  readonly requestPath?: string;
  readonly requestSha256?: string;
  readonly requestBytesLength?: number;
  readonly bunPath?: string;
  readonly lockSha256?: string;
  readonly tokenSid?: string;
  readonly tokenExpiresAt?: string;
  readonly warnings: ReadonlyArray<string>;
  readonly recordedTokenWarningKeys?: ReadonlyArray<string>;
  readonly lastIssueProgress?: Readonly<Record<string, unknown>>;
  readonly issue?: FiledIssueSummary;
  readonly preflight?: Readonly<Record<string, unknown>>;
  readonly ready?: Readonly<Record<string, unknown>>;
  readonly workerPid?: number;
  readonly workerStartedAt?: string;
  readonly lastSeq: number;
  readonly createdAt?: string;
  readonly completedAt?: string;
  readonly failedStage?: JournalStage;
  readonly lastError?: string;
  readonly inFlightTransition?: InFlightTransition;
  readonly transitions: Readonly<Record<string, TransitionRecord>>;
  readonly checkers: Readonly<Record<string, CheckerRunRecord>>;
  readonly keyStage?: KeyStageRecord;
  readonly oracleResolutionsPath?: string;
  readonly oracleDisagreementResolutions?: Readonly<Record<string, "A" | "B">>;
  readonly build?: BuildRecord;
  readonly proofs: ReadonlyArray<ProofRunRecord>;
  readonly gradePlans?: Readonly<Record<string, EffectiveGradePlanRecord>>;
  readonly pinnedGradeDraws?: Readonly<Record<string, string>>;
  readonly grades: ReadonlyArray<GradeRunRecord>;
  readonly sweeps: ReadonlyArray<SweepRunRecord>;
  readonly integrityRuns: ReadonlyArray<IntegrityRunRecord>;
  readonly pendingFix?: PendingFixRecord;
  readonly reviewLoop?: ReviewLoopRecord;
  readonly arbiterRulings: ReadonlyArray<ArbiterRulingRecord>;
  readonly settledDismissals: ReadonlyArray<ArbiterRulingRecord>;
  readonly decisionsMade: ReadonlyArray<RecordedDecisionRecord>;
  readonly categoryFindingCounts: Readonly<Record<string, number>>;
  readonly generalRuleCategories: ReadonlyArray<string>;
  readonly downgradedFindings: ReadonlyArray<DowngradedFindingRecord>;
  readonly gateReceipts?: GateReceiptsRecord;
  readonly pr?: PullRequestRecord;
  readonly prProgress?: PullRequestProgressRecord;
  readonly ciChecks: ReadonlyArray<CiCheckRunRecord>;
  readonly merge?: MergeRecord;
  readonly mergeProgress?: MergeProgressRecord;
  readonly mergeBaseUpdateCount?: number;
  readonly reportEmitted?: ReportEmittedRecord;
  readonly stopped?: StageStopRecord;
  readonly runStopped?: RunStoppedRecord;
  readonly stopResumptions: ReadonlyArray<StopResumedRecord>;
  readonly extraLimits: Readonly<Record<string, number>>;
}

export type NextAction =
  | { readonly kind: "done" }
  | {
      readonly kind: "run_stage";
      readonly stage: JournalStage;
      readonly transitionId: string;
      readonly clientRequestId: string;
      readonly attempt: number;
      readonly recovering: boolean;
      readonly progress?: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "finalize_run"; readonly transitionId: string };

export interface ParsedJournalFile {
  readonly entries: ReadonlyArray<JournalEntry>;
  readonly truncatedTail: boolean;
  readonly truncatedText?: string;
  readonly validByteOffset: number;
  readonly needsNewlineBeforeAppend: boolean;
}

export interface ReplayResult {
  readonly state: ReplayedRunState;
  readonly nextAction: NextAction;
  readonly truncatedTail: boolean;
  readonly truncatedText?: string;
  readonly validByteOffset: number;
  readonly entries: ReadonlyArray<JournalEntry>;
}

const VALID_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const VALID_LOOKUP_RUN_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const VALID_STAGES = new Set<string>(JOURNAL_STAGES);
const VALID_EVENT_TYPES = new Set<string>([
  "run_created",
  "worker_started",
  "transition_started",
  "transition_progress",
  "transition_completed",
  "transition_failed",
  "token_warning_recorded",
  "token_metadata_updated",
  "checker_prepared",
  "checker_started",
  "checker_progress",
  "checker_completed",
  "checker_failed",
  "checker_capped",
  "checker_no_output_repair_requested",
  "checker_no_output",
  "checker_cleaned_up",
  "checker_cleanup_deferred",
  "key_stage_decided",
  "oracle_disagreements_resolved",
  "build_completed",
  "proof_recorded",
  "grade_plan_recorded",
  "grade_draw_pinned",
  "grade_recorded",
  "sweep_recorded",
  "integrity_recorded",
  "pending_fix_started",
  "pending_fix_progress",
  "pending_fix_completed",
  "review_round_started",
  "review_round_completed",
  "review_loop_approved",
  "builder_reply_requested",
  "builder_reply_rejected",
  "builder_reply_recorded",
  "arbiter_ruling_recorded",
  "category_general_rule_triggered",
  "finding_category_downgraded",
  "decision_recorded",
  "fix_completed",
  "gate_receipts_recorded",
  "pr_progress",
  "pr_recorded",
  "ci_check_recorded",
  "merge_progress",
  "merge_recorded",
  "report_emitted",
  "stage_stopped",
  "run_stopped",
  "stop_resumed",
  "run_completed",
  "run_failed",
]);

const FLOCK_LOCK_EX = 2;
const FLOCK_LOCK_NB = 4;
const FLOCK_LOCK_UN = 8;

let flockFn: ((fd: number, operation: number) => number) | undefined;

function getFlock(): (fd: number, operation: number) => number {
  if (!flockFn) {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const lib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    flockFn = lib.symbols.flock;
  }
  return flockFn;
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function generateRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.]/gu, "").replace("T", "-").slice(0, 15);
  return `fs-${stamp}-${randomBytes(4).toString("hex")}`;
}

export function resolveStateDir(
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = stateDir?.trim() || env.FULLSEND_STATE_DIR?.trim();
  if (explicit) return resolve(explicit);
  return join(env.HOME?.trim() || homedir(), ".local", "state", "tstack-fullsend");
}

export function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(cursor.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
}

export function resolveGitTopLevel(dir: string): string {
  const abs = resolve(dir);
  const proc = Bun.spawnSync(["git", "-C", abs, "rev-parse", "--show-toplevel"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode === 0) {
    const top = proc.stdout.toString("utf8").trim();
    if (top) return canonicalizePath(top);
  }
  return canonicalizePath(abs);
}

export function assertStateDirOutsideRepo(stateDir: string, repoRoot: string): void {
  const absState = resolve(stateDir);
  const canonicalState = canonicalizePath(stateDir);
  const canonicalRepo = resolveGitTopLevel(repoRoot);
  const rel = relative(canonicalRepo, canonicalState);
  const isOutside = isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
  if (!isOutside) {
    throw new Error(`State dir '${absState}' must live outside target repo '${canonicalRepo}'.`);
  }
}

export function isValidRunId(runId: string, mode: "create" | "lookup" = "create"): boolean {
  if (mode === "create") return VALID_RUN_ID.test(runId);
  return runId !== "." && runId !== ".." && VALID_LOOKUP_RUN_ID.test(runId);
}

export function resolveRunPaths(
  stateDir: string,
  runId: string,
  opts?: { readonly mode?: "create" | "lookup" },
): RunPaths {
  const mode = opts?.mode ?? "lookup";
  if (!isValidRunId(runId, mode)) {
    throw new Error(`Invalid run ID '${runId}'.`);
  }
  const absState = resolve(stateDir);
  const runDir = join(absState, "runs", runId);
  return {
    stateDir: absState,
    runId,
    runDir,
    requestPath: join(runDir, "request.txt"),
    lockSnapshotPath: join(runDir, "lock.json"),
    journalPath: join(runDir, "journal.jsonl"),
    workerMetaPath: join(runDir, "worker.json"),
    workerLogPath: join(runDir, "worker.log"),
    lockPath: join(runDir, "run.lock"),
  };
}

export function writeFileAtomic(filePath: string, data: Uint8Array | string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
  try {
    writeSync(fd, buf);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
}

export function reserveRunDir(runPaths: RunPaths): void {
  if (!isValidRunId(runPaths.runId, "create")) {
    throw new Error(`Invalid run ID '${runPaths.runId}'.`);
  }
  const runsRoot = dirname(runPaths.runDir);
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(runPaths.runDir, { recursive: false, mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new Error(`Run '${runPaths.runId}' already exists at '${runPaths.runDir}'.`);
    }
    throw err;
  }
  chmodSync(runPaths.runDir, 0o700);
}

export function captureRequestVerbatim(
  runPaths: RunPaths,
  requestBytes: Uint8Array,
): { readonly requestPath: string; readonly requestSha256: string; readonly bytesLength: number } {
  const requestSha256 = sha256Bytes(requestBytes);
  writeFileAtomic(runPaths.requestPath, requestBytes, 0o600);
  return {
    requestPath: runPaths.requestPath,
    requestSha256,
    bytesLength: requestBytes.byteLength,
  };
}

export function appendJournalEntry(journalPath: string, entry: JournalEntry): void {
  mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
  const line = `${JSON.stringify(entry)}\n`;
  const fd = openSync(journalPath, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, line, null, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(journalPath, 0o600);
}

export function appendNextJournalEntry(
  journalPath: string,
  entry: Omit<JournalEntry, "seq" | "ts"> & { readonly ts?: string },
): JournalEntry {
  let nextSeq = 1;
  if (existsSync(journalPath)) {
    repairJournalTail(journalPath);
    const parsed = parseJournalFile(journalPath);
    nextSeq = (parsed.entries.at(-1)?.seq ?? 0) + 1;
  }
  const full: JournalEntry = {
    seq: nextSeq,
    ts: entry.ts ?? new Date().toISOString(),
    runId: entry.runId,
    type: entry.type,
    stage: entry.stage,
    transitionId: entry.transitionId,
    payload: entry.payload,
  };
  appendJournalEntry(journalPath, full);
  return full;
}

function isValidJournalEntry(raw: unknown, expectedSeq: number): raw is JournalEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.seq === expectedSeq &&
    typeof obj.ts === "string" &&
    obj.ts.length > 0 &&
    typeof obj.runId === "string" &&
    obj.runId.length > 0 &&
    typeof obj.type === "string" &&
    VALID_EVENT_TYPES.has(obj.type) &&
    typeof obj.stage === "string" &&
    VALID_STAGES.has(obj.stage) &&
    typeof obj.transitionId === "string" &&
    obj.transitionId.length > 0 &&
    typeof obj.payload === "object" &&
    obj.payload !== null &&
    !Array.isArray(obj.payload)
  );
}

export function parseJournalFile(journalPath: string): ParsedJournalFile {
  const rawBuf = readFileSync(journalPath);
  const entries: JournalEntry[] = [];
  let offset = 0;
  let validByteOffset = 0;
  let truncatedTail = false;
  let truncatedText: string | undefined;
  let needsNewlineBeforeAppend = false;

  while (offset < rawBuf.length) {
    const nlIdx = rawBuf.indexOf(0x0a, offset);
    const hasNewline = nlIdx !== -1;
    const lineEnd = hasNewline ? nlIdx : rawBuf.length;
    const nextOffset = hasNewline ? nlIdx + 1 : rawBuf.length;
    const isFinalLine = nextOffset >= rawBuf.length;
    const lineBuf = rawBuf.subarray(offset, lineEnd);
    const lineText = lineBuf.toString("utf8");

    if (lineText.trim().length === 0) {
      offset = nextOffset;
      if (hasNewline) validByteOffset = nextOffset;
      continue;
    }

    const expectedSeq = entries.length + 1;
    let parsed: unknown;
    let parseOk = false;
    try {
      parsed = JSON.parse(lineText);
      parseOk = isValidJournalEntry(parsed, expectedSeq);
    } catch {
      parseOk = false;
    }

    if (parseOk) {
      entries.push(parsed as JournalEntry);
      validByteOffset = nextOffset;
      if (!hasNewline) needsNewlineBeforeAppend = true;
      offset = nextOffset;
      continue;
    }

    if (isFinalLine) {
      truncatedTail = true;
      truncatedText = lineText;
      break;
    }

    throw new Error(`Corrupt interior journal entry at seq ${expectedSeq} in ${journalPath}.`);
  }

  return {
    entries,
    truncatedTail,
    truncatedText,
    validByteOffset,
    needsNewlineBeforeAppend,
  };
}

export function repairJournalTail(journalPath: string): ParsedJournalFile {
  const parsed = parseJournalFile(journalPath);
  if (parsed.truncatedTail) {
    truncateSync(journalPath, parsed.validByteOffset);
  } else if (parsed.needsNewlineBeforeAppend) {
    const fd = openSync(journalPath, constants.O_APPEND | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, "\n", null, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  return parsed;
}

export function clientRequestIdForStage(runId: string, stage: JournalStage): string {
  return `fullsend:${runId}:${stage}`;
}

function parseStoredModelSelection(raw: unknown): ModelSelection | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.provider !== "string" || typeof obj.model !== "string") return undefined;
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  if (Array.isArray(obj.options)) {
    for (const opt of obj.options) {
      if (
        typeof opt === "object" &&
        opt !== null &&
        typeof (opt as Record<string, unknown>).id === "string" &&
        (typeof (opt as Record<string, unknown>).value === "string" ||
          typeof (opt as Record<string, unknown>).value === "boolean")
      ) {
        const o = opt as { id: string; value: string | boolean };
        options.push({ id: o.id, value: o.value });
      }
    }
  }
  return {
    provider: obj.provider,
    model: obj.model,
    ...(options.length > 0 ? { options } : {}),
  };
}

function mergeCheckerRecord(
  prev: CheckerRunRecord | undefined,
  entry: JournalEntry,
): CheckerRunRecord {
  const p = entry.payload;
  const str = (key: string, fallback?: string): string | undefined =>
    typeof p[key] === "string" ? (p[key] as string) : fallback;
  const clientRequestId = str("clientRequestId", entry.transitionId)!;
  const requestSha256 = str("requestSha256", prev?.requestSha256);
  const baseSha = str("baseSha", prev?.baseSha);
  const projectId = str("projectId", prev?.projectId);
  const checkoutDir = str("checkoutDir", prev?.checkoutDir);
  const threadId = str("threadId", prev?.threadId);
  const threadRunId = str("threadRunId", prev?.threadRunId);
  const modelSelection = parseStoredModelSelection(p.modelSelection) ?? prev?.modelSelection;
  const provider = str("provider", modelSelection?.provider ?? prev?.provider);
  const model = str("model", modelSelection?.model ?? prev?.model);

  if (entry.type === "checker_cleaned_up") {
    return {
      role: str("role", prev?.role ?? "")!,
      briefId: str("briefId", prev?.briefId ?? "")!,
      briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
      ...(requestSha256 ? { requestSha256 } : {}),
      ...(baseSha ? { baseSha } : {}),
      commitSha: str("commitSha", prev?.commitSha ?? "")!,
      clientRequestId,
      ...(projectId ? { projectId } : {}),
      ...(checkoutDir ? { checkoutDir } : {}),
      ...(threadId ? { threadId } : {}),
      ...(threadRunId ? { threadRunId } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      status: prev?.status ?? "completed",
      cleanedUp: true,
      startedSeq: prev?.startedSeq ?? entry.seq,
      ...(prev?.completedSeq !== undefined ? { completedSeq: prev.completedSeq } : {}),
      ...(prev?.output !== undefined ? { output: prev.output } : {}),
      ...(prev?.error !== undefined ? { error: prev.error } : {}),
      ...(prev?.capKind ? { capKind: prev.capKind } : {}),
      ...(prev?.capAttempt !== undefined ? { capAttempt: prev.capAttempt } : {}),
      ...(prev?.capElapsedMs !== undefined ? { capElapsedMs: prev.capElapsedMs } : {}),
      ...(prev?.capLimitMs !== undefined ? { capLimitMs: prev.capLimitMs } : {}),
      ...(prev?.interrupted !== undefined ? { interrupted: prev.interrupted } : {}),
      ...(prev?.interruptError ? { interruptError: prev.interruptError } : {}),
      ...(prev?.waitStartedAtMs !== undefined ? { waitStartedAtMs: prev.waitStartedAtMs } : {}),
      ...(prev?.lastProgressAtMs !== undefined ? { lastProgressAtMs: prev.lastProgressAtMs } : {}),
      ...(prev?.lastItemCount !== undefined ? { lastItemCount: prev.lastItemCount } : {}),
      ...(prev?.noOutputAttempt !== undefined ? { noOutputAttempt: prev.noOutputAttempt } : {}),
      ...(prev?.repairRequested !== undefined ? { repairRequested: prev.repairRequested } : {}),
      ...(prev?.repairDispatched !== undefined ? { repairDispatched: prev.repairDispatched } : {}),
      ...(prev?.repairClientRequestId ? { repairClientRequestId: prev.repairClientRequestId } : {}),
      ...(prev?.initialThreadRunId ? { initialThreadRunId: prev.initialThreadRunId } : {}),
      ...(prev?.repairBaselinePending !== undefined ? { repairBaselinePending: prev.repairBaselinePending } : {}),
      ...(prev?.repairRunId ? { repairRunId: prev.repairRunId } : {}),
      ...(prev?.repairMessage ? { repairMessage: prev.repairMessage } : {}),
      ...(prev?.lastAssistantMessage ? { lastAssistantMessage: prev.lastAssistantMessage } : {}),
    };
  }

  if (entry.type === "checker_cleanup_deferred") {
    return {
      role: str("role", prev?.role ?? "")!,
      briefId: str("briefId", prev?.briefId ?? "")!,
      briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
      ...(requestSha256 ? { requestSha256 } : {}),
      ...(baseSha ? { baseSha } : {}),
      commitSha: str("commitSha", prev?.commitSha ?? "")!,
      clientRequestId,
      ...(projectId ? { projectId } : {}),
      ...(checkoutDir ? { checkoutDir } : {}),
      ...(threadId ? { threadId } : {}),
      ...(threadRunId ? { threadRunId } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      startedSeq: prev?.startedSeq ?? entry.seq,
      ...(prev?.completedSeq !== undefined ? { completedSeq: prev.completedSeq } : {}),
      ...(prev?.output !== undefined ? { output: prev.output } : {}),
      ...(prev?.error !== undefined ? { error: prev.error } : {}),
      ...(prev?.capKind ? { capKind: prev.capKind } : {}),
      ...(prev?.capAttempt !== undefined ? { capAttempt: prev.capAttempt } : {}),
      ...(prev?.capElapsedMs !== undefined ? { capElapsedMs: prev.capElapsedMs } : {}),
      ...(prev?.capLimitMs !== undefined ? { capLimitMs: prev.capLimitMs } : {}),
      ...(prev?.interrupted !== undefined ? { interrupted: prev.interrupted } : {}),
      ...(prev?.interruptError ? { interruptError: prev.interruptError } : {}),
      ...(prev?.waitStartedAtMs !== undefined ? { waitStartedAtMs: prev.waitStartedAtMs } : {}),
      ...(prev?.lastProgressAtMs !== undefined ? { lastProgressAtMs: prev.lastProgressAtMs } : {}),
      ...(prev?.lastItemCount !== undefined ? { lastItemCount: prev.lastItemCount } : {}),
      ...(prev?.preparedAt ? { preparedAt: prev.preparedAt } : {}),
      ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
      ...(prev?.projectPreserved === true || p.projectPreserved === true ? { projectPreserved: true } : {}),
      ...(prev?.noOutputAttempt !== undefined ? { noOutputAttempt: prev.noOutputAttempt } : {}),
      ...(prev?.repairRequested !== undefined ? { repairRequested: prev.repairRequested } : {}),
      ...(prev?.repairDispatched !== undefined ? { repairDispatched: prev.repairDispatched } : {}),
      ...(prev?.repairClientRequestId ? { repairClientRequestId: prev.repairClientRequestId } : {}),
      ...(prev?.initialThreadRunId ? { initialThreadRunId: prev.initialThreadRunId } : {}),
      ...(prev?.repairBaselinePending !== undefined ? { repairBaselinePending: prev.repairBaselinePending } : {}),
      ...(prev?.repairRunId ? { repairRunId: prev.repairRunId } : {}),
      ...(prev?.repairMessage ? { repairMessage: prev.repairMessage } : {}),
      ...(prev?.lastAssistantMessage ? { lastAssistantMessage: prev.lastAssistantMessage } : {}),
      cleanupDeferredError: str("error", "checker cleanup deferred")!,
    };
  }

  if (entry.type === "checker_no_output_repair_requested") {
    const repairRunId = str("repairRunId", prev?.repairRunId);
    const repairMessage = str("repairMessage", prev?.repairMessage);
    const repairClientRequestId = str("repairClientRequestId", prev?.repairClientRequestId);
    const initialThreadRunId = str("initialThreadRunId", prev?.initialThreadRunId ?? prev?.threadRunId);
    const repairDispatched =
      typeof p.repairDispatched === "boolean"
        ? p.repairDispatched
        : repairRunId !== undefined
          ? true
          : prev?.repairDispatched;
    const lastAssistantMessage = str("lastAssistantMessage", prev?.lastAssistantMessage);
    const lastProgressAtMs = typeof p.lastProgressAtMs === "number" ? p.lastProgressAtMs : prev?.lastProgressAtMs;
    const hasMeasuredItemCount =
      typeof p.lastItemCount === "number" && Number.isInteger(p.lastItemCount) && p.lastItemCount >= 0;
    const repairBaselinePending = hasMeasuredItemCount
      ? false
      : typeof p.baselinePending === "boolean"
        ? p.baselinePending
        : prev?.repairBaselinePending;
    const lastItemCount = hasMeasuredItemCount
      ? (p.lastItemCount as number)
      : repairBaselinePending === true
        ? undefined
        : prev?.lastItemCount;
    return {
      role: str("role", prev?.role ?? "")!,
      briefId: str("briefId", prev?.briefId ?? "")!,
      briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
      ...(requestSha256 ? { requestSha256 } : {}),
      ...(baseSha ? { baseSha } : {}),
      commitSha: str("commitSha", prev?.commitSha ?? "")!,
      clientRequestId,
      ...(projectId ? { projectId } : {}),
      ...(checkoutDir ? { checkoutDir } : {}),
      ...(threadId ? { threadId } : {}),
      ...(repairRunId ? { threadRunId: repairRunId } : threadRunId ? { threadRunId } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      startedSeq: prev?.startedSeq ?? entry.seq,
      ...(prev?.completedSeq !== undefined ? { completedSeq: prev.completedSeq } : {}),
      ...(prev?.output !== undefined ? { output: prev.output } : {}),
      ...(str("error", prev?.error) ? { error: str("error", prev?.error) } : {}),
      ...(prev?.cleanupDeferredError ? { cleanupDeferredError: prev.cleanupDeferredError } : {}),
      ...(prev?.waitStartedAtMs !== undefined ? { waitStartedAtMs: prev.waitStartedAtMs } : {}),
      ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
      ...(lastItemCount !== undefined ? { lastItemCount } : {}),
      ...(prev?.preparedAt ? { preparedAt: prev.preparedAt } : {}),
      ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
      ...(prev?.launchDispatched !== undefined ? { launchDispatched: prev.launchDispatched } : {}),
      ...(prev?.projectPreserved === true ? { projectPreserved: true } : {}),
      repairRequested: true,
      ...(repairDispatched !== undefined ? { repairDispatched } : {}),
      ...(repairClientRequestId ? { repairClientRequestId } : {}),
      ...(initialThreadRunId ? { initialThreadRunId } : {}),
      ...(repairBaselinePending !== undefined ? { repairBaselinePending } : {}),
      ...(repairRunId ? { repairRunId } : {}),
      ...(repairMessage ? { repairMessage } : {}),
      ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
    };
  }

  if (entry.type === "checker_progress") {
    const waitStartedAtMs = typeof p.waitStartedAtMs === "number" ? p.waitStartedAtMs : prev?.waitStartedAtMs;
    const lastProgressAtMs = typeof p.lastProgressAtMs === "number" ? p.lastProgressAtMs : prev?.lastProgressAtMs;
    const hasMeasuredItemCount =
      typeof p.lastItemCount === "number" && Number.isInteger(p.lastItemCount) && p.lastItemCount >= 0;
    const lastItemCount = hasMeasuredItemCount ? (p.lastItemCount as number) : prev?.lastItemCount;
    const repairBaselinePending = hasMeasuredItemCount ? false : prev?.repairBaselinePending;
    const launchDispatched =
      typeof p.launchDispatched === "boolean" ? p.launchDispatched : prev?.launchDispatched;
    return {
      role: str("role", prev?.role ?? "")!,
      briefId: str("briefId", prev?.briefId ?? "")!,
      briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
      ...(requestSha256 ? { requestSha256 } : {}),
      ...(baseSha ? { baseSha } : {}),
      commitSha: str("commitSha", prev?.commitSha ?? "")!,
      clientRequestId,
      ...(projectId ? { projectId } : {}),
      ...(checkoutDir ? { checkoutDir } : {}),
      ...(threadId ? { threadId } : {}),
      ...(threadRunId ? { threadRunId } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      status: prev?.status ?? "started",
      cleanedUp: prev?.cleanedUp ?? false,
      startedSeq: prev?.startedSeq ?? entry.seq,
      ...(prev?.completedSeq !== undefined ? { completedSeq: prev.completedSeq } : {}),
      ...(prev?.output !== undefined ? { output: prev.output } : {}),
      ...(prev?.error !== undefined ? { error: prev.error } : {}),
      ...(prev?.cleanupDeferredError ? { cleanupDeferredError: prev.cleanupDeferredError } : {}),
      ...(waitStartedAtMs !== undefined ? { waitStartedAtMs } : {}),
      ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
      ...(lastItemCount !== undefined ? { lastItemCount } : {}),
      ...(prev?.preparedAt ? { preparedAt: prev.preparedAt } : {}),
      ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
      ...(launchDispatched !== undefined ? { launchDispatched } : {}),
      ...(prev?.projectPreserved === true ? { projectPreserved: true } : {}),
      ...(prev?.noOutputAttempt !== undefined ? { noOutputAttempt: prev.noOutputAttempt } : {}),
      ...(prev?.repairRequested !== undefined ? { repairRequested: prev.repairRequested } : {}),
      ...(prev?.repairDispatched !== undefined ? { repairDispatched: prev.repairDispatched } : {}),
      ...(prev?.repairClientRequestId ? { repairClientRequestId: prev.repairClientRequestId } : {}),
      ...(prev?.initialThreadRunId ? { initialThreadRunId: prev.initialThreadRunId } : {}),
      ...(repairBaselinePending !== undefined ? { repairBaselinePending } : {}),
      ...(prev?.repairRunId ? { repairRunId: prev.repairRunId } : {}),
      ...(prev?.repairMessage ? { repairMessage: prev.repairMessage } : {}),
      ...(prev?.lastAssistantMessage ? { lastAssistantMessage: prev.lastAssistantMessage } : {}),
    };
  }

  const status: CheckerRunRecord["status"] =
    entry.type === "checker_prepared"
      ? "prepared"
      : entry.type === "checker_started"
        ? "started"
        : entry.type === "checker_completed"
          ? "completed"
          : entry.type === "checker_capped"
            ? "capped"
            : entry.type === "checker_no_output"
              ? "no_output"
              : "failed";
  const isTerminal = status === "completed" || status === "failed" || status === "capped" || status === "no_output";
  const capKind = p.capKind === "no_progress" || p.capKind === "wall_timeout" ? p.capKind : prev?.capKind;
  const capAttempt = typeof p.attempt === "number" && Number.isInteger(p.attempt) ? p.attempt : prev?.capAttempt;
  const noOutputAttempt =
    entry.type === "checker_no_output" && typeof p.attempt === "number" && Number.isInteger(p.attempt)
      ? p.attempt
      : prev?.noOutputAttempt;
  const repairRequested =
    typeof p.repairAttempted === "boolean"
      ? p.repairAttempted
      : typeof p.repairRequested === "boolean"
        ? p.repairRequested
        : prev?.repairRequested;
  const repairRunId = str("repairRunId", prev?.repairRunId);
  const repairMessage = str("repairMessage", prev?.repairMessage);
  const lastAssistantMessage = str("lastAssistantMessage", prev?.lastAssistantMessage);
  const capElapsedMs = typeof p.elapsedMs === "number" ? p.elapsedMs : prev?.capElapsedMs;
  const capLimitMs = typeof p.capMs === "number" ? p.capMs : prev?.capLimitMs;
  const interrupted = typeof p.interrupted === "boolean" ? p.interrupted : prev?.interrupted;
  const interruptError =
    interrupted === true ? undefined : typeof p.interruptError === "string" ? p.interruptError : prev?.interruptError;
  const waitStartedAtMs = typeof p.waitStartedAtMs === "number" ? p.waitStartedAtMs : prev?.waitStartedAtMs;
  const lastProgressAtMs = typeof p.lastProgressAtMs === "number" ? p.lastProgressAtMs : prev?.lastProgressAtMs;
  const lastItemCount =
    typeof p.lastItemCount === "number" && Number.isInteger(p.lastItemCount) && p.lastItemCount >= 0
      ? p.lastItemCount
      : prev?.lastItemCount;
  const preparedAt =
    entry.type === "checker_prepared" && typeof p.projectId === "string" && p.projectId.length > 0
      ? (prev?.preparedAt ?? entry.ts)
      : prev?.preparedAt;
  const startedAt = entry.type === "checker_started" ? (prev?.startedAt ?? entry.ts) : prev?.startedAt;
  const launchDispatched =
    entry.type === "checker_started"
      ? true
      : typeof p.launchDispatched === "boolean"
        ? p.launchDispatched
        : prev?.launchDispatched;
  return {
    role: str("role", prev?.role ?? "")!,
    briefId: str("briefId", prev?.briefId ?? "")!,
    briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
    ...(requestSha256 ? { requestSha256 } : {}),
    ...(baseSha ? { baseSha } : {}),
    commitSha: str("commitSha", prev?.commitSha ?? "")!,
    clientRequestId,
    ...(projectId ? { projectId } : {}),
    ...(checkoutDir ? { checkoutDir } : {}),
    ...(threadId ? { threadId } : {}),
    ...(threadRunId ? { threadRunId } : {}),
    ...(modelSelection ? { modelSelection } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    status,
    cleanedUp: prev?.cleanedUp ?? false,
    startedSeq: prev?.startedSeq ?? entry.seq,
    ...(isTerminal ? { completedSeq: entry.seq } : {}),
    ...(status === "completed" ? { output: p.output } : {}),
    ...(status === "failed" || status === "capped" || status === "no_output"
      ? { error: str("error", prev?.error ?? "checker failed") }
      : {}),
    ...(prev?.cleanupDeferredError ? { cleanupDeferredError: prev.cleanupDeferredError } : {}),
    ...(capKind ? { capKind } : {}),
    ...(capAttempt !== undefined ? { capAttempt } : {}),
    ...(capElapsedMs !== undefined ? { capElapsedMs } : {}),
    ...(capLimitMs !== undefined ? { capLimitMs } : {}),
    ...(interrupted !== undefined ? { interrupted } : {}),
    ...(interruptError ? { interruptError } : {}),
    ...(waitStartedAtMs !== undefined ? { waitStartedAtMs } : {}),
    ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
    ...(lastItemCount !== undefined ? { lastItemCount } : {}),
    ...(preparedAt ? { preparedAt } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(launchDispatched !== undefined ? { launchDispatched } : {}),
    ...(prev?.projectPreserved === true || p.projectPreserved === true ? { projectPreserved: true } : {}),
    ...(noOutputAttempt !== undefined ? { noOutputAttempt } : {}),
    ...(repairRequested !== undefined ? { repairRequested } : {}),
    ...(prev?.repairDispatched !== undefined ? { repairDispatched: prev.repairDispatched } : {}),
    ...(prev?.repairClientRequestId ? { repairClientRequestId: prev.repairClientRequestId } : {}),
    ...(prev?.initialThreadRunId ? { initialThreadRunId: prev.initialThreadRunId } : {}),
    ...(prev?.repairBaselinePending !== undefined ? { repairBaselinePending: prev.repairBaselinePending } : {}),
    ...(repairRunId ? { repairRunId } : {}),
    ...(repairMessage ? { repairMessage } : {}),
    ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
  };
}

function parseStoredRunnerDescriptor(raw: unknown): RunnerDescriptor | undefined {
  if (raw === undefined || raw === null) return undefined;
  const errors: string[] = [];
  const parsed = validateRunnerDescriptor(raw, "runner", errors);
  return errors.length === 0 ? parsed : undefined;
}

function parseStoredEntryPoint(raw: unknown): EntryPointSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  const errors: string[] = [];
  const parsed = validateEntryPointSpec(raw, "entryPoint", errors);
  return errors.length === 0 ? parsed : undefined;
}

function parseStoredPublicFixtures(raw: unknown): PublicFixtureCase[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PublicFixtureCase[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
    const o = item as Record<string, unknown>;
    if (typeof o.layer !== "string" || !o.layer.trim() || typeof o.rule !== "string" || !o.rule.trim()) {
      return undefined;
    }
    if (!("input" in o)) return undefined;
    out.push({ layer: o.layer.trim(), rule: o.rule.trim(), input: o.input });
  }
  return out;
}

function parseOracleResolutionMap(raw: unknown): Record<string, "A" | "B"> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, "A" | "B"> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const id = k.trim();
    if (!id || (v !== "A" && v !== "B")) return undefined;
    out[id] = v;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function parseLockedKeySpec(raw: unknown): LockedKeySpecRecord | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (o.gradeMode !== "oracle-grade" && o.gradeMode !== "old-code-grade") return undefined;
  const entryPoint = parseStoredEntryPoint(o.entryPoint);
  if (!entryPoint) return undefined;
  if (!Array.isArray(o.rules) || !o.rules.every((r) => typeof r === "string" && r.trim().length > 0)) {
    return undefined;
  }
  const publicFixtures = parseStoredPublicFixtures(o.publicFixtures);
  if (!publicFixtures || publicFixtures.length === 0) return undefined;
  const baseRunner = parseStoredRunnerDescriptor(o.baseRunner);
  const oracleFiles =
    Array.isArray(o.oracleFiles) && o.oracleFiles.every((f) => typeof f === "string" && f.trim().length > 0)
      ? [...(o.oracleFiles as string[])]
      : undefined;
  const oracleResolutions = parseOracleResolutionMap(o.oracleResolutions);
  return {
    gradeMode: o.gradeMode,
    entryPoint,
    rules: [...(o.rules as string[])],
    publicFixtures,
    ...(baseRunner ? { baseRunner } : {}),
    ...(typeof o.inputGenCommand === "string" && o.inputGenCommand.trim()
      ? { inputGenCommand: o.inputGenCommand.trim() }
      : {}),
    ...(oracleFiles && oracleFiles.length > 0 ? { oracleFiles } : {}),
    ...(typeof o.resolutionsPath === "string" && o.resolutionsPath.trim()
      ? { resolutionsPath: o.resolutionsPath.trim() }
      : {}),
    ...(oracleResolutions ? { oracleResolutions } : {}),
    ...(typeof o.arbitrated === "boolean" ? { arbitrated: o.arbitrated } : {}),
    ...(typeof o.arbitrationReason === "string" && o.arbitrationReason.trim()
      ? { arbitrationReason: o.arbitrationReason.trim() }
      : {}),
  };
}

function parseKeyWriterSummary(
  raw: unknown,
  expectedRole: "key_writer_a" | "key_writer_b",
): KeyWriterDecisionSummary | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (
    o.role !== expectedRole ||
    typeof o.family !== "string" ||
    typeof o.provider !== "string" ||
    typeof o.model !== "string" ||
    typeof o.briefId !== "string" ||
    typeof o.briefSha256 !== "string" ||
    (o.status !== "contract" && o.status !== "no_contract") ||
    (o.oracleCommand !== null && typeof o.oracleCommand !== "string") ||
    !Array.isArray(o.rules) ||
    !o.rules.every((r) => typeof r === "string") ||
    typeof o.reason !== "string"
  ) {
    return undefined;
  }
  const gradeMode =
    o.gradeMode === "oracle-grade" || o.gradeMode === "old-code-grade" ? o.gradeMode : undefined;
  const entryPoint = parseStoredEntryPoint(o.entryPoint);
  const baseRunner = parseStoredRunnerDescriptor(o.baseRunner);
  const publicFixtures = parseStoredPublicFixtures(o.publicFixtures);
  return {
    role: expectedRole,
    family: o.family,
    provider: o.provider,
    model: o.model,
    briefId: o.briefId,
    briefSha256: o.briefSha256,
    status: o.status,
    oracleCommand: o.oracleCommand,
    rules: [...(o.rules as string[])],
    reason: o.reason,
    ...(gradeMode ? { gradeMode } : {}),
    ...(entryPoint ? { entryPoint } : {}),
    ...(baseRunner ? { baseRunner } : {}),
    ...(publicFixtures ? { publicFixtures } : {}),
  };
}

function parsePersistedReviewContext(raw: unknown): PersistedReviewContext | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const ctx: Record<string, unknown> = {};
  if (typeof o.diffCommand === "string") ctx.diffCommand = o.diffCommand;
  if (typeof o.proofSummary === "string") ctx.proofSummary = o.proofSummary;
  if (Array.isArray(o.sweepGroups) && o.sweepGroups.every((s) => typeof s === "string")) {
    ctx.sweepGroups = [...(o.sweepGroups as string[])];
  }
  if (Array.isArray(o.integrityRulings) && o.integrityRulings.every((s) => typeof s === "string")) {
    ctx.integrityRulings = [...(o.integrityRulings as string[])];
  }
  if (
    typeof o.builderClaims === "string" ||
    (Array.isArray(o.builderClaims) && o.builderClaims.every((s) => typeof s === "string"))
  ) {
    ctx.builderClaims = Array.isArray(o.builderClaims) ? [...(o.builderClaims as string[])] : o.builderClaims;
  }
  if (typeof o.extraInstructions === "string") ctx.extraInstructions = o.extraInstructions;
  return ctx as PersistedReviewContext;
}

function parseReviewerFinding(raw: unknown): ReviewerFinding | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.id !== "string" ||
    o.id.trim().length === 0 ||
    (o.severity !== "blocker" && o.severity !== "should" && o.severity !== "nit") ||
    typeof o.file !== "string" ||
    o.file.trim().length === 0 ||
    (o.line !== null && (typeof o.line !== "number" || !Number.isInteger(o.line) || o.line < 1)) ||
    typeof o.summary !== "string" ||
    o.summary.trim().length === 0 ||
    (o.claim_challenged !== null && typeof o.claim_challenged !== "string")
  ) {
    return undefined;
  }
  const normalizedCategory =
    typeof o.category === "string" ? normalizeCategorySlug(o.category) : "";
  return {
    id: o.id,
    severity: o.severity,
    category: normalizedCategory || "uncategorized",
    file: o.file,
    line: o.line,
    summary: o.summary,
    claim_challenged: o.claim_challenged,
  };
}

function expectedOutcomeForArbiterRuling(
  ruling: "uphold" | "dismiss" | "ambiguous",
  agreesWith: ArbiterAgreesWith,
  precedentEstablishesReading: boolean,
  precedentCited: ArbiterPrecedentCitation | null,
  reversible: boolean,
): ArbiterRulingOutcome | null {
  if (precedentEstablishesReading && precedentCited === null) return null;
  if (ruling === "uphold") return agreesWith === "reviewer" ? "upheld" : null;
  if (ruling === "dismiss") return agreesWith === "builder" ? "dismissed" : null;
  const hasPrecedent = precedentEstablishesReading && precedentCited !== null;
  if (hasPrecedent && reversible && agreesWith === "builder") return "decided_for_builder";
  if (hasPrecedent && reversible && agreesWith === "reviewer") return "decided_for_reviewer";
  return "stopped_ambiguous";
}

function parseArbiterRulingRecord(entry: JournalEntry): ArbiterRulingRecord | undefined {
  const p = entry.payload;
  const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
  const finding = parseReviewerFinding(p.finding);
  const ruling = p.ruling === "uphold" || p.ruling === "dismiss" || p.ruling === "ambiguous" ? p.ruling : undefined;
  const agreesWith =
    p.agreesWith === "builder" || p.agreesWith === "reviewer" || p.agreesWith === "neither"
      ? p.agreesWith
      : undefined;
  const precedentEstablishesReading =
    typeof p.precedentEstablishesReading === "boolean" ? p.precedentEstablishesReading : undefined;
  const precedentCited = parseArbiterPrecedentCitation(p.precedentCited);
  if (
    round === undefined ||
    !finding ||
    !ruling ||
    !agreesWith ||
    precedentEstablishesReading === undefined ||
    precedentCited === undefined ||
    typeof p.headSha !== "string" ||
    typeof p.findingId !== "string" ||
    p.findingId !== finding.id ||
    typeof p.findingKey !== "string" ||
    p.findingKey.trim().length === 0 ||
    typeof p.builderReason !== "string" ||
    typeof p.arbiterProvider !== "string" ||
    typeof p.arbiterModel !== "string" ||
    typeof p.arbiterFamily !== "string" ||
    typeof p.builderFamily !== "string" ||
    typeof p.reviewerFamily !== "string" ||
    typeof p.briefId !== "string" ||
    typeof p.briefSha256 !== "string" ||
    typeof p.clientRequestId !== "string" ||
    typeof p.reversible !== "boolean" ||
    typeof p.decision !== "string" ||
    p.decision.trim().length === 0 ||
    typeof p.reason !== "string" ||
    p.reason.trim().length === 0 ||
    typeof p.outcome !== "string"
  ) {
    return undefined;
  }
  if (p.arbiterFamily === p.builderFamily || p.arbiterFamily === p.reviewerFamily) {
    return undefined;
  }
  const expectedOutcome = expectedOutcomeForArbiterRuling(
    ruling,
    agreesWith,
    precedentEstablishesReading,
    precedentCited,
    p.reversible,
  );
  if (expectedOutcome === null || p.outcome !== expectedOutcome) {
    return undefined;
  }
  const category =
    typeof p.category === "string" && normalizeCategorySlug(p.category)
      ? normalizeCategorySlug(p.category)
      : undefined;
  return {
    round,
    headSha: p.headSha,
    findingId: p.findingId,
    findingKey: p.findingKey,
    finding,
    builderReason: p.builderReason,
    arbiterProvider: p.arbiterProvider,
    arbiterModel: p.arbiterModel,
    arbiterFamily: p.arbiterFamily,
    builderFamily: p.builderFamily,
    reviewerFamily: p.reviewerFamily,
    briefId: p.briefId,
    briefSha256: p.briefSha256,
    clientRequestId: p.clientRequestId,
    ruling,
    agreesWith,
    ...(category ? { category } : {}),
    precedentEstablishesReading,
    precedentCited,
    reversible: p.reversible,
    decision: p.decision,
    reason: p.reason,
    outcome: expectedOutcome,
    recordedSeq: entry.seq,
    recordedAt: entry.ts,
  };
}

function parseRecordedDecisionRecord(entry: JournalEntry): RecordedDecisionRecord | undefined {
  const p = entry.payload;
  const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
  const precedentCited = parseArbiterPrecedentCitation(p.precedentCited);
  if (
    round === undefined ||
    typeof p.headSha !== "string" ||
    typeof p.findingId !== "string" ||
    typeof p.findingKey !== "string" ||
    typeof p.decision !== "string" ||
    p.decision.trim().length === 0 ||
    precedentCited === null ||
    precedentCited === undefined ||
    p.reversible !== true ||
    (p.agreesWith !== "builder" && p.agreesWith !== "reviewer") ||
    !Array.isArray(p.agreeingFamilies) ||
    p.agreeingFamilies.length !== 2 ||
    typeof p.agreeingFamilies[0] !== "string" ||
    typeof p.agreeingFamilies[1] !== "string" ||
    p.agreeingFamilies[0].trim().length === 0 ||
    p.agreeingFamilies[1].trim().length === 0 ||
    p.agreeingFamilies[0] === p.agreeingFamilies[1] ||
    typeof p.arbiterModel !== "string" ||
    typeof p.reason !== "string"
  ) {
    return undefined;
  }
  return {
    round,
    headSha: p.headSha,
    findingId: p.findingId,
    findingKey: p.findingKey,
    decision: p.decision,
    precedentCited,
    reversible: true,
    agreesWith: p.agreesWith,
    agreeingFamilies: [p.agreeingFamilies[0], p.agreeingFamilies[1]] as const,
    arbiterModel: p.arbiterModel,
    reason: p.reason,
    recordedSeq: entry.seq,
    recordedAt: entry.ts,
  };
}

export function replayJournal(journalPath: string): ReplayResult {
  const parsed = parseJournalFile(journalPath);
  if (parsed.entries.length === 0) {
    throw new Error(`Journal '${journalPath}' contains no committed entries.`);
  }

  const first = parsed.entries[0]!;
  let status: RunStatus = "running";
  let pipelineMode: PipelineMode = "skeleton";
  let currentStage: JournalStage = first.stage;
  const completedStages = new Set<JournalStage>();
  const stageAttempts = new Map<JournalStage, number>();
  const stageProgress = new Map<JournalStage, Record<string, unknown>>();
  const transitions: Record<string, TransitionRecord> = {};
  const checkers: Record<string, CheckerRunRecord> = {};
  let inFlightTransition: InFlightTransition | undefined;

  let repoRoot: string | undefined;
  let repoSlug: string | undefined;
  let baseSha: string | undefined;
  let headSha: string | undefined;
  let branch: string | undefined;
  let baseBranch: string | undefined;
  let proofCommands: ReadonlyArray<string> | undefined;
  let gradeConfig: GradeConfigRecord | undefined;
  let sweepConfig: SweepConfigRecord | undefined;
  let projectId: string | undefined;
  let lockPath: string | undefined;
  let mcpUrl: string | undefined;
  let requestPath: string | undefined;
  let requestSha256: string | undefined;
  let requestBytesLength: number | undefined;
  let bunPath: string | undefined;
  let lockSha256: string | undefined;
  let tokenSid: string | undefined;
  let tokenExpiresAt: string | undefined;
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const recordedTokenWarningKeys = new Set<string>();
  const addWarning = (w: unknown) => {
    if (typeof w === "string" && w.trim().length > 0 && !seenWarnings.has(w)) {
      seenWarnings.add(w);
      warnings.push(w);
    }
  };
  const recordTokenWarningKey = (sid: unknown, exp: unknown) => {
    if (typeof sid === "string" && sid && typeof exp === "string" && exp) {
      recordedTokenWarningKeys.add(`${sid}:${exp}`);
    }
  };
  let issue: FiledIssueSummary | undefined;
  let preflight: Readonly<Record<string, unknown>> | undefined;
  let ready: Readonly<Record<string, unknown>> | undefined;
  let workerPid: number | undefined;
  let workerStartedAt: string | undefined;
  let createdAt: string | undefined;
  let completedAt: string | undefined;
  let failedStage: JournalStage | undefined;
  let lastError: string | undefined;
  let keyStage: KeyStageRecord | undefined;
  let oracleResolutionsPath: string | undefined;
  const oracleDisagreementResolutions: Record<string, "A" | "B"> = {};
  let build: BuildRecord | undefined;
  const proofs: ProofRunRecord[] = [];
  const gradePlans: Record<string, EffectiveGradePlanRecord> = {};
  const pinnedGradeDraws: Record<string, string> = {};
  const grades: GradeRunRecord[] = [];
  const sweeps: SweepRunRecord[] = [];
  const integrityRuns: IntegrityRunRecord[] = [];
  let pendingFix: PendingFixRecord | undefined;
  let gateReceipts: GateReceiptsRecord | undefined;
  let pr: PullRequestRecord | undefined;
  let prProgress: PullRequestProgressRecord | undefined;
  const ciChecks: CiCheckRunRecord[] = [];
  let merge: MergeRecord | undefined;
  let mergeProgress: MergeProgressRecord | undefined;
  let mergeBaseUpdateCount = 0;
  let reportEmitted: ReportEmittedRecord | undefined;
  let stopped: StageStopRecord | undefined;
  let runStopped: RunStoppedRecord | undefined;
  const stopResumptions: StopResumedRecord[] = [];
  const extraLimits: Record<string, number> = {};
  let reviewMaxRounds: number | undefined;
  let reviewBaseSha: string | undefined;
  let reviewCurrentHeadSha: string | undefined;
  let reviewApproved: ReviewLoopRecord["approved"];
  let reviewStopped: StageStopRecord | undefined;
  const reviewRounds = new Map<number, ReviewRoundRecord>();
  const arbiterRulings: ArbiterRulingRecord[] = [];
  const decisionsMade: RecordedDecisionRecord[] = [];
  const categoryFindingCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  const generalRuleCategories = new Set<string>();
  const downgradedFindings: DowngradedFindingRecord[] = [];
  const bumpCategoryCount = (rawCategory: unknown): void => {
    if (typeof rawCategory !== "string") return;
    const slug = normalizeCategorySlug(rawCategory);
    if (!slug || slug === MISSING_GENERAL_RULE_CATEGORY) return;
    const next = (categoryFindingCounts[slug] ?? 0) + 1;
    categoryFindingCounts[slug] = next;
    if (next >= CATEGORY_GENERAL_RULE_THRESHOLD) {
      generalRuleCategories.add(slug);
    }
  };

  for (const entry of parsed.entries) {
    const p = entry.payload;
    switch (entry.type) {
      case "run_created": {
        createdAt = entry.ts;
        if (p.pipelineMode === "full" || p.pipelineMode === "skeleton") pipelineMode = p.pipelineMode;
        if (typeof p.repoRoot === "string") repoRoot = p.repoRoot;
        if (typeof p.repoSlug === "string") repoSlug = p.repoSlug;
        if (typeof p.baseSha === "string") baseSha = p.baseSha;
        if (typeof p.baseBranch === "string" && p.baseBranch) baseBranch = p.baseBranch;
        if (typeof p.branch === "string" && p.branch) branch = p.branch;
        if (Array.isArray(p.proofCommands) && p.proofCommands.every((c) => typeof c === "string")) {
          proofCommands = [...(p.proofCommands as string[])];
        }
        if (typeof p.gradeConfig === "object" && p.gradeConfig !== null && !Array.isArray(p.gradeConfig)) {
          const gc = p.gradeConfig as Record<string, unknown>;
          gradeConfig = {
            ...(gc.mode === "oracle-grade" || gc.mode === "old-code-grade" ? { mode: gc.mode } : {}),
            ...(typeof gc.runnerCommand === "string" ? { runnerCommand: gc.runnerCommand } : {}),
            ...(typeof gc.baseRunnerCommand === "string" ? { baseRunnerCommand: gc.baseRunnerCommand } : {}),
            ...(typeof gc.inputsPath === "string" ? { inputsPath: gc.inputsPath } : {}),
            ...(typeof gc.inputGen === "string" ? { inputGen: gc.inputGen } : {}),
          };
        }
        if (typeof p.sweepConfig === "object" && p.sweepConfig !== null && !Array.isArray(p.sweepConfig)) {
          const sc = p.sweepConfig as Record<string, unknown>;
          if (typeof sc.dir === "string" && sc.dir && typeof sc.newCmd === "string" && sc.newCmd) {
            sweepConfig = { dir: sc.dir, newCmd: sc.newCmd };
          }
        }
        if (typeof p.projectId === "string" && p.projectId) projectId = p.projectId;
        if (typeof p.lockPath === "string" && p.lockPath) lockPath = p.lockPath;
        if (typeof p.mcpUrl === "string" && p.mcpUrl) mcpUrl = p.mcpUrl;
        if (typeof p.requestPath === "string") requestPath = p.requestPath;
        if (typeof p.requestSha256 === "string") requestSha256 = p.requestSha256;
        if (typeof p.requestBytesLength === "number") requestBytesLength = p.requestBytesLength;
        break;
      }
      case "worker_started": {
        if (typeof p.pid === "number") workerPid = p.pid;
        workerStartedAt = entry.ts;
        break;
      }
      case "transition_started": {
        status = "running";
        runStopped = undefined;
        currentStage = entry.stage;
        const attempt = typeof p.attempt === "number" ? p.attempt : (stageAttempts.get(entry.stage) ?? 0) + 1;
        stageAttempts.set(entry.stage, Math.max(stageAttempts.get(entry.stage) ?? 0, attempt));
        const clientRequestId =
          typeof p.clientRequestId === "string"
            ? p.clientRequestId
            : clientRequestIdForStage(entry.runId, entry.stage);
        const carriedProgress = stageProgress.get(entry.stage);
        inFlightTransition = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId,
          startedSeq: entry.seq,
          attempt,
          ...(carriedProgress ? { progress: { ...carriedProgress } } : {}),
        };
        transitions[entry.transitionId] = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId,
          attempt,
          status: "started",
          startedSeq: entry.seq,
          ...(carriedProgress ? { progress: { ...carriedProgress } } : {}),
        };
        break;
      }
      case "transition_progress": {
        const merged = { ...(stageProgress.get(entry.stage) ?? {}), ...p };
        stageProgress.set(entry.stage, merged);
        if (inFlightTransition && inFlightTransition.transitionId === entry.transitionId) {
          inFlightTransition = {
            ...inFlightTransition,
            progress: { ...merged },
          };
        }
        const existing = transitions[entry.transitionId];
        if (existing) {
          transitions[entry.transitionId] = {
            ...existing,
            progress: { ...merged },
          };
        }
        break;
      }
      case "transition_completed": {
        currentStage = entry.stage;
        completedStages.add(entry.stage);
        const existing = transitions[entry.transitionId];
        transitions[entry.transitionId] = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId: existing?.clientRequestId ?? clientRequestIdForStage(entry.runId, entry.stage),
          attempt: existing?.attempt ?? (stageAttempts.get(entry.stage) ?? 1),
          status: "completed",
          startedSeq: existing?.startedSeq ?? entry.seq,
          completedSeq: entry.seq,
          ...(existing?.progress ? { progress: existing.progress } : {}),
          payload: p,
        };
        if (inFlightTransition?.transitionId === entry.transitionId) {
          inFlightTransition = undefined;
        }
        if (entry.stage === "intake") {
          if (typeof p.repoRoot === "string") repoRoot = p.repoRoot;
          if (typeof p.repoSlug === "string") repoSlug = p.repoSlug;
          if (typeof p.baseSha === "string") baseSha = p.baseSha;
          if (typeof p.projectId === "string" && p.projectId) projectId = p.projectId;
          if (typeof p.requestSha256 === "string") requestSha256 = p.requestSha256;
          if (typeof p.requestBytesLength === "number") requestBytesLength = p.requestBytesLength;
        } else if (entry.stage === "issue" && typeof p.issue === "object" && p.issue !== null) {
          issue = p.issue as FiledIssueSummary;
        } else if (entry.stage === "preflight") {
          preflight = p;
          if (typeof p.bunPath === "string") bunPath = p.bunPath;
          if (typeof p.lockPath === "string" && p.lockPath) lockPath = p.lockPath;
          if (typeof p.lockSha256 === "string") lockSha256 = p.lockSha256;
          if (typeof p.tokenSid === "string") tokenSid = p.tokenSid;
          if (typeof p.tokenExpiresAt === "string") tokenExpiresAt = p.tokenExpiresAt;
          if (Array.isArray(p.warnings)) {
            for (const w of p.warnings) {
              addWarning(w);
              if (typeof w === "string" && w.includes("expires in")) {
                recordTokenWarningKey(tokenSid, tokenExpiresAt);
              }
            }
          }
        } else if (entry.stage === "ready") {
          ready = p;
        }
        if (failedStage === entry.stage) {
          failedStage = undefined;
          lastError = undefined;
        }
        break;
      }
      case "token_warning_recorded": {
        if (typeof p.tokenSid === "string") tokenSid = p.tokenSid;
        if (typeof p.tokenExpiresAt === "string") tokenExpiresAt = p.tokenExpiresAt;
        let addedAny = false;
        if (typeof p.warning === "string") {
          addWarning(p.warning);
          addedAny = true;
        }
        if (Array.isArray(p.warnings)) {
          for (const w of p.warnings) {
            addWarning(w);
            if (typeof w === "string") addedAny = true;
          }
        }
        if (addedAny) recordTokenWarningKey(tokenSid, tokenExpiresAt);
        break;
      }
      case "token_metadata_updated": {
        const prevSid = tokenSid;
        if (typeof p.tokenSid === "string") tokenSid = p.tokenSid;
        if (typeof p.tokenExpiresAt === "string") tokenExpiresAt = p.tokenExpiresAt;
        if (p.clearPreviousTokenWarnings === true && prevSid && prevSid !== tokenSid) {
          for (let i = warnings.length - 1; i >= 0; i -= 1) {
            if (warnings[i]!.includes(`sid=${prevSid}`)) {
              seenWarnings.delete(warnings[i]!);
              warnings.splice(i, 1);
            }
          }
          for (const key of [...recordedTokenWarningKeys]) {
            if (key.startsWith(`${prevSid}:`)) recordedTokenWarningKeys.delete(key);
          }
        }
        let addedAny = false;
        if (typeof p.warning === "string") {
          addWarning(p.warning);
          addedAny = true;
        }
        if (Array.isArray(p.warnings)) {
          for (const w of p.warnings) {
            addWarning(w);
            if (typeof w === "string") addedAny = true;
          }
        }
        if (addedAny) recordTokenWarningKey(tokenSid, tokenExpiresAt);
        break;
      }
      case "pending_fix_started": {
        const st = p.stage;
        if (
          (st === "proof" ||
            st === "grade" ||
            st === "sweep" ||
            st === "integrity" ||
            st === "review" ||
            st === "ci_wait" ||
            st === "merge") &&
          typeof p.attempt === "number" &&
          typeof p.headSha === "string" &&
          typeof p.branch === "string" &&
          typeof p.clientRequestId === "string" &&
          typeof p.feedback === "string"
        ) {
          pendingFix = {
            stage: st,
            attempt: p.attempt,
            headSha: p.headSha,
            branch: p.branch,
            clientRequestId: p.clientRequestId,
            feedback: p.feedback,
            ...(Array.isArray(p.failedRuleIds) && p.failedRuleIds.every((r) => typeof r === "string")
              ? { failedRuleIds: [...(p.failedRuleIds as string[])] }
              : {}),
            ...(Array.isArray(p.failingChecks) && p.failingChecks.every((c) => typeof c === "string")
              ? { failingChecks: [...(p.failingChecks as string[])] }
              : {}),
            ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
            ...(typeof p.threadRunId === "string" && p.threadRunId ? { threadRunId: p.threadRunId } : {}),
            startedSeq: entry.seq,
          };
        }
        break;
      }
      case "pending_fix_progress": {
        if (pendingFix && typeof p.clientRequestId === "string" && pendingFix.clientRequestId === p.clientRequestId) {
          pendingFix = {
            ...pendingFix,
            ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
            ...(typeof p.threadRunId === "string" && p.threadRunId ? { threadRunId: p.threadRunId } : {}),
          };
        }
        break;
      }
      case "pending_fix_completed": {
        if (entry.stage === "merge") {
          mergeBaseUpdateCount += 1;
        }
        if (typeof p.newHeadSha === "string" && p.newHeadSha) {
          headSha = p.newHeadSha;
          const fixClaims =
            Array.isArray(p.claims) && p.claims.every((c) => typeof c === "string")
              ? [...(p.claims as string[])]
              : undefined;
          const fixGradeRunner = parseStoredRunnerDescriptor(p.gradeRunner);
          if (build) {
            build = {
              ...build,
              headSha: p.newHeadSha,
              ...(fixClaims ? { claims: fixClaims } : {}),
              ...(fixGradeRunner ? { gradeRunner: fixGradeRunner } : {}),
              completedSeq: entry.seq,
              completedAt: entry.ts,
            };
          }
        }
        pendingFix = undefined;
        break;
      }
      case "gate_receipts_recorded": {
        if (
          typeof p.headSha === "string" &&
          Array.isArray(p.receipts) &&
          p.receipts.every((r) => typeof r === "string")
        ) {
          const recordedBaseSha =
            typeof p.baseSha === "string" && FULL_SHA_RE.test(p.baseSha) ? p.baseSha : baseSha;
          const key =
            typeof p.key === "string" && p.key.length > 0
              ? p.key
              : recordedBaseSha
                ? receiptScopeKey(p.headSha, recordedBaseSha)
                : p.headSha;
          gateReceipts = {
            key,
            headSha: p.headSha,
            ...(recordedBaseSha ? { baseSha: recordedBaseSha } : {}),
            receipts: [...(p.receipts as string[])],
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          };
        }
        break;
      }
      case "transition_failed": {
        currentStage = entry.stage;
        failedStage = entry.stage;
        lastError = typeof p.error === "string" ? p.error : "transition failed";
        const existing = transitions[entry.transitionId];
        transitions[entry.transitionId] = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId: existing?.clientRequestId ?? clientRequestIdForStage(entry.runId, entry.stage),
          attempt: existing?.attempt ?? (stageAttempts.get(entry.stage) ?? 1),
          status: "failed",
          startedSeq: existing?.startedSeq ?? entry.seq,
          completedSeq: entry.seq,
          ...(existing?.progress ? { progress: existing.progress } : {}),
          error: lastError,
        };
        if (inFlightTransition?.transitionId === entry.transitionId) {
          inFlightTransition = undefined;
        }
        break;
      }
      case "checker_prepared":
      case "checker_started":
      case "checker_progress":
      case "checker_completed":
      case "checker_failed":
      case "checker_capped":
      case "checker_no_output_repair_requested":
      case "checker_no_output":
      case "checker_cleaned_up":
      case "checker_cleanup_deferred": {
        const clientRequestId = typeof p.clientRequestId === "string" ? p.clientRequestId : entry.transitionId;
        checkers[clientRequestId] = mergeCheckerRecord(checkers[clientRequestId], entry);
        break;
      }
      case "key_stage_decided": {
        const decision = p.decision;
        const writerA = parseKeyWriterSummary(p.keyWriterA, "key_writer_a");
        const writerB = parseKeyWriterSummary(p.keyWriterB, "key_writer_b");
        const lockedSpec = parseLockedKeySpec(p.lockedSpec);
        if (
          (decision === "skipped_no_contract" ||
            decision === "contract_required" ||
            decision === "key_writer_disagreement" ||
            decision === "key_spec_ambiguous" ||
            decision === "key_oracle_protocol_failed" ||
            decision === "key_oracle_ambiguous") &&
          typeof p.baseSha === "string" &&
          typeof p.requestSha256 === "string" &&
          writerA &&
          writerB
        ) {
          keyStage = {
            decision,
            baseSha: p.baseSha,
            requestSha256: p.requestSha256,
            keyWriterA: writerA,
            keyWriterB: writerB,
            ...(lockedSpec ? { lockedSpec } : {}),
            ...(typeof p.skipReason === "string" && p.skipReason.trim()
              ? { skipReason: p.skipReason.trim() }
              : {}),
            ...(p.arbitrated === true ? { arbitrated: true } : {}),
            ...(typeof p.ambiguityReason === "string" && p.ambiguityReason.trim()
              ? { ambiguityReason: p.ambiguityReason.trim() }
              : {}),
            decidedSeq: entry.seq,
            decidedAt: entry.ts,
          };
          if (lockedSpec?.resolutionsPath) {
            oracleResolutionsPath = lockedSpec.resolutionsPath;
          }
          if (lockedSpec?.oracleResolutions) {
            Object.assign(oracleDisagreementResolutions, lockedSpec.oracleResolutions);
          }
        }
        break;
      }
      case "oracle_disagreements_resolved": {
        const parsedResolutions = parseOracleResolutionMap(p.resolutions);
        if (parsedResolutions) {
          Object.assign(oracleDisagreementResolutions, parsedResolutions);
        }
        if (typeof p.resolutionsPath === "string" && p.resolutionsPath.trim()) {
          oracleResolutionsPath = p.resolutionsPath.trim();
        }
        if (
          p.phase === "grade" &&
          typeof p.headSha === "string" &&
          p.headSha.trim() &&
          typeof p.attempt === "number" &&
          typeof p.drawSeed === "string" &&
          p.drawSeed.trim()
        ) {
          pinnedGradeDraws[`${p.headSha.trim()}:${p.attempt}`] = p.drawSeed.trim();
        }
        if (keyStage) {
          const nextOracleACmd =
            typeof p.oracleACommand === "string" && p.oracleACommand.trim()
              ? p.oracleACommand.trim()
              : keyStage.keyWriterA.oracleCommand;
          const nextOracleBCmd =
            typeof p.oracleBCommand === "string" && p.oracleBCommand.trim()
              ? p.oracleBCommand.trim()
              : keyStage.keyWriterB.oracleCommand;
          const nextOracleFiles =
            Array.isArray(p.oracleFiles) && p.oracleFiles.every((f) => typeof f === "string" && f.trim().length > 0)
              ? [...(p.oracleFiles as string[])]
              : keyStage.lockedSpec?.oracleFiles;
          keyStage = {
            ...keyStage,
            keyWriterA: { ...keyStage.keyWriterA, oracleCommand: nextOracleACmd },
            keyWriterB: { ...keyStage.keyWriterB, oracleCommand: nextOracleBCmd },
            ...(keyStage.lockedSpec
              ? {
                  lockedSpec: {
                    ...keyStage.lockedSpec,
                    ...(nextOracleFiles && nextOracleFiles.length > 0 ? { oracleFiles: nextOracleFiles } : {}),
                    ...(oracleResolutionsPath ? { resolutionsPath: oracleResolutionsPath } : {}),
                    ...(Object.keys(oracleDisagreementResolutions).length > 0
                      ? { oracleResolutions: { ...oracleDisagreementResolutions } }
                      : {}),
                  },
                }
              : {}),
          };
        }
        break;
      }
      case "build_completed": {
        if (typeof p.headSha === "string" && typeof p.branch === "string") {
          headSha = p.headSha;
          branch = p.branch;
          if (typeof p.baseBranch === "string" && p.baseBranch) baseBranch = p.baseBranch;
          const claims =
            Array.isArray(p.claims) && p.claims.every((c) => typeof c === "string")
              ? [...(p.claims as string[])]
              : undefined;
          const gradeRunner = parseStoredRunnerDescriptor(p.gradeRunner) ?? build?.gradeRunner;
          build = {
            headSha: p.headSha,
            branch: p.branch,
            ...(typeof p.baseBranch === "string" && p.baseBranch ? { baseBranch: p.baseBranch } : {}),
            ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
            ...(typeof p.threadRunId === "string" && p.threadRunId ? { threadRunId: p.threadRunId } : {}),
            ...(claims ? { claims } : {}),
            ...(gradeRunner ? { gradeRunner } : {}),
            completedSeq: entry.seq,
            completedAt: entry.ts,
          };
        }
        break;
      }
      case "grade_plan_recorded": {
        if (
          typeof p.headSha === "string" &&
          (p.mode === "oracle-grade" || p.mode === "old-code-grade") &&
          typeof p.runnerCommand === "string" &&
          p.runnerCommand.trim().length > 0
        ) {
          const oracleFiles =
            Array.isArray(p.oracleFiles) && p.oracleFiles.every((f) => typeof f === "string" && f.trim().length > 0)
              ? [...(p.oracleFiles as string[])]
              : undefined;
          const requiredRules =
            Array.isArray(p.requiredRules) && p.requiredRules.every((r) => typeof r === "string")
              ? [...(p.requiredRules as string[])]
              : [];
          gradePlans[p.headSha] = {
            headSha: p.headSha,
            mode: p.mode,
            runnerCommand: p.runnerCommand.trim(),
            ...(typeof p.baseRunnerCommand === "string" && p.baseRunnerCommand.trim()
              ? { baseRunnerCommand: p.baseRunnerCommand.trim() }
              : {}),
            ...(typeof p.inputsPath === "string" && p.inputsPath.trim() ? { inputsPath: p.inputsPath.trim() } : {}),
            ...(typeof p.inputGen === "string" && p.inputGen.trim() ? { inputGen: p.inputGen.trim() } : {}),
            ...(oracleFiles && oracleFiles.length > 0 ? { oracleFiles } : {}),
            ...(typeof p.drawSeed === "string" && p.drawSeed.trim() ? { drawSeed: p.drawSeed.trim() } : {}),
            ...(typeof p.resolutionsPath === "string" && p.resolutionsPath.trim()
              ? { resolutionsPath: p.resolutionsPath.trim() }
              : {}),
            requiredRules,
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          };
        }
        break;
      }
      case "grade_draw_pinned": {
        if (
          typeof p.headSha === "string" &&
          p.headSha.trim() &&
          typeof p.attempt === "number" &&
          Number.isInteger(p.attempt) &&
          p.attempt >= 1 &&
          typeof p.drawSeed === "string" &&
          p.drawSeed.trim()
        ) {
          pinnedGradeDraws[`${p.headSha.trim()}:${p.attempt}`] = p.drawSeed.trim();
        }
        break;
      }
      case "proof_recorded": {
        if (
          typeof p.attempt === "number" &&
          typeof p.headSha === "string" &&
          typeof p.passed === "boolean" &&
          typeof p.summary === "string"
        ) {
          headSha = p.headSha;
          proofs.push({
            attempt: p.attempt,
            headSha: p.headSha,
            passed: p.passed,
            commands:
              Array.isArray(p.commands) && p.commands.every((c) => typeof c === "string")
                ? [...(p.commands as string[])]
                : [],
            summary: p.summary,
            ...(typeof p.failureReason === "string" ? { failureReason: p.failureReason } : {}),
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          });
        }
        break;
      }
      case "grade_recorded": {
        if (
          typeof p.attempt === "number" &&
          typeof p.headSha === "string" &&
          (p.status === "passed" || p.status === "failed" || p.status === "skipped_no_contract")
        ) {
          headSha = p.headSha;
          delete pinnedGradeDraws[`${p.headSha}:${p.attempt}`];
          grades.push({
            attempt: p.attempt,
            headSha: p.headSha,
            status: p.status,
            ...(p.backend === "local" || p.backend === "ci" || p.backend === "remote" ? { backend: p.backend } : {}),
            ...(typeof p.keySha256 === "string" ? { keySha256: p.keySha256 } : {}),
            ...(typeof p.casesSha256 === "string" ? { casesSha256: p.casesSha256 } : {}),
            ...(typeof p.drawSeed === "string" && p.drawSeed.trim() ? { drawSeed: p.drawSeed.trim() } : {}),
            ...(typeof p.resolutionsPath === "string" && p.resolutionsPath.trim()
              ? { resolutionsPath: p.resolutionsPath.trim() }
              : {}),
            failedRuleIds:
              Array.isArray(p.failedRuleIds) && p.failedRuleIds.every((r) => typeof r === "string")
                ? [...(p.failedRuleIds as string[])]
                : [],
            ...(typeof p.canaryLeaked === "boolean" ? { canaryLeaked: p.canaryLeaked } : {}),
            ...(typeof p.receiptPath === "string" ? { receiptPath: p.receiptPath } : {}),
            ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          });
        }
        break;
      }
      case "sweep_recorded": {
        if (
          typeof p.attempt === "number" &&
          typeof p.headSha === "string" &&
          (p.status === "passed" || p.status === "failed" || p.status === "skipped") &&
          typeof p.reason === "string"
        ) {
          headSha = p.headSha;
          sweeps.push({
            attempt: p.attempt,
            headSha: p.headSha,
            status: p.status,
            reason: p.reason,
            ...(typeof p.contractPath === "string" ? { contractPath: p.contractPath } : {}),
            groups:
              Array.isArray(p.groups) && p.groups.every((g) => typeof g === "string")
                ? [...(p.groups as string[])]
                : [],
            unexplainedGroups:
              Array.isArray(p.unexplainedGroups) && p.unexplainedGroups.every((g) => typeof g === "string")
                ? [...(p.unexplainedGroups as string[])]
                : [],
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          });
        }
        break;
      }
      case "integrity_recorded": {
        if (
          typeof p.attempt === "number" &&
          typeof p.headSha === "string" &&
          (p.status === "clean" || p.status === "passed" || p.status === "changes_required")
        ) {
          headSha = p.headSha;
          const validRules = new Set<string>(INTEGRITY_RULES);
          const rulings: Array<{
            readonly flagId: string;
            readonly ruling: "KEEP" | "REPLACE" | "REVERT";
            readonly rule?: IntegrityRule;
            readonly category?: string;
            readonly originalRuling?: "REPLACE" | "REVERT";
            readonly downgradedToNit?: boolean;
            readonly contentHash?: string;
            readonly reason: string;
            readonly alternative?: string | null;
          }> = [];
          if (Array.isArray(p.rulings)) {
            for (const item of p.rulings) {
              if (typeof item !== "object" || item === null) continue;
              const o = item as Record<string, unknown>;
              if (
                typeof o.flagId === "string" &&
                (o.ruling === "KEEP" || o.ruling === "REPLACE" || o.ruling === "REVERT") &&
                typeof o.reason === "string"
              ) {
                const rule =
                  typeof o.rule === "string" && validRules.has(o.rule) ? (o.rule as IntegrityRule) : undefined;
                const cat =
                  typeof o.category === "string" && normalizeCategorySlug(o.category)
                    ? normalizeCategorySlug(o.category)
                    : undefined;
                const origRuling =
                  o.originalRuling === "REPLACE" || o.originalRuling === "REVERT" ? o.originalRuling : undefined;
                const downgraded = o.downgradedToNit === true;
                const contentHash =
                  typeof o.contentHash === "string" && o.contentHash.trim().length > 0
                    ? o.contentHash.trim()
                    : undefined;
                const alternative =
                  typeof o.alternative === "string" && o.alternative.trim().length > 0
                    ? o.alternative.trim()
                    : o.alternative === null
                      ? null
                      : undefined;
                rulings.push({
                  flagId: o.flagId,
                  ruling: o.ruling,
                  ...(rule ? { rule } : {}),
                  ...(cat ? { category: cat } : {}),
                  ...(origRuling ? { originalRuling: origRuling } : {}),
                  ...(downgraded ? { downgradedToNit: true } : {}),
                  ...(contentHash ? { contentHash } : {}),
                  reason: o.reason,
                  ...(alternative !== undefined ? { alternative } : {}),
                });
                if (cat && (o.ruling === "REPLACE" || o.ruling === "REVERT" || origRuling !== undefined)) {
                  bumpCategoryCount(cat);
                }
              }
            }
          }
          const claimRulings: IntegrityClaimRuling[] = [];
          if (Array.isArray(p.claimRulings)) {
            for (const item of p.claimRulings) {
              if (typeof item !== "object" || item === null) continue;
              const o = item as Record<string, unknown>;
              if (
                typeof o.claim === "string" &&
                (o.status === "verified" || o.status === "unverified" || o.status === "contradicted") &&
                typeof o.reason === "string"
              ) {
                claimRulings.push({
                  claim: o.claim,
                  status: o.status as IntegrityClaimStatus,
                  reason: o.reason,
                });
              }
            }
          }
          integrityRuns.push({
            attempt: p.attempt,
            headSha: p.headSha,
            ...(typeof p.baseSha === "string" && p.baseSha.trim().length > 0 ? { baseSha: p.baseSha.trim() } : {}),
            status: p.status,
            flags:
              Array.isArray(p.flags) && p.flags.every((f) => typeof f === "string")
                ? [...(p.flags as string[])]
                : [],
            rulings,
            ...(claimRulings.length > 0 ? { claimRulings } : {}),
            ...(Array.isArray(p.cachedFlagIds) && p.cachedFlagIds.every((f) => typeof f === "string")
              ? { cachedFlagIds: [...(p.cachedFlagIds as string[])] }
              : {}),
            ...(Array.isArray(p.judgedFlagIds) && p.judgedFlagIds.every((f) => typeof f === "string")
              ? { judgedFlagIds: [...(p.judgedFlagIds as string[])] }
              : {}),
            ...(typeof p.judgeModel === "string" ? { judgeModel: p.judgeModel } : {}),
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          });
        }
        break;
      }
      case "pr_progress": {
        if (p.phase === "create_dispatched" || p.phase === "created" || p.phase === "updated") {
          prProgress = {
            phase: p.phase,
            ...(typeof p.number === "number" ? { number: p.number } : {}),
            ...(typeof p.url === "string" ? { url: p.url } : {}),
            ...(typeof p.headSha === "string" ? { headSha: p.headSha } : {}),
            ...(typeof p.branch === "string" ? { branch: p.branch } : {}),
            ...(typeof p.baseBranch === "string" ? { baseBranch: p.baseBranch } : {}),
            recordedSeq: entry.seq,
          };
        }
        break;
      }
      case "pr_recorded": {
        if (
          typeof p.number === "number" &&
          typeof p.url === "string" &&
          typeof p.headSha === "string" &&
          typeof p.branch === "string" &&
          typeof p.baseBranch === "string" &&
          typeof p.title === "string"
        ) {
          headSha = p.headSha;
          branch = p.branch;
          baseBranch = p.baseBranch;
          pr = {
            number: p.number,
            url: p.url,
            headSha: p.headSha,
            branch: p.branch,
            baseBranch: p.baseBranch,
            title: p.title,
            decisionsCount: typeof p.decisionsCount === "number" ? p.decisionsCount : 0,
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          };
        }
        break;
      }
      case "ci_check_recorded": {
        if (
          typeof p.attempt === "number" &&
          typeof p.prNumber === "number" &&
          typeof p.headSha === "string" &&
          (p.status === "green" || p.status === "failed" || p.status === "timed_out" || p.status === "pending") &&
          typeof p.summary === "string"
        ) {
          const checks: CiCheckItemRecord[] = [];
          if (Array.isArray(p.checks)) {
            for (const item of p.checks) {
              if (typeof item !== "object" || item === null) continue;
              const o = item as Record<string, unknown>;
              if (typeof o.name === "string" && typeof o.status === "string") {
                checks.push({
                  name: o.name,
                  status: o.status,
                  ...(typeof o.conclusion === "string" || o.conclusion === null ? { conclusion: o.conclusion as string | null } : {}),
                  ...(typeof o.url === "string" ? { url: o.url } : {}),
                });
              }
            }
          }
          ciChecks.push({
            attempt: p.attempt,
            prNumber: p.prNumber,
            headSha: p.headSha,
            status: p.status,
            checks,
            failingChecks:
              Array.isArray(p.failingChecks) && p.failingChecks.every((c) => typeof c === "string")
                ? [...(p.failingChecks as string[])]
                : [],
            summary: p.summary,
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          });
        }
        break;
      }
      case "merge_progress": {
        if (
          (p.phase === "merge_dispatched" || p.phase === "merge_refused") &&
          typeof p.prNumber === "number" &&
          typeof p.headSha === "string" &&
          typeof p.method === "string"
        ) {
          mergeProgress = {
            phase: p.phase,
            prNumber: p.prNumber,
            headSha: p.headSha,
            method: p.method,
            recordedSeq: entry.seq,
          };
        }
        break;
      }
      case "merge_recorded": {
        if (
          typeof p.prNumber === "number" &&
          typeof p.prUrl === "string" &&
          typeof p.headSha === "string" &&
          typeof p.mergeCommitSha === "string" &&
          typeof p.method === "string"
        ) {
          merge = {
            prNumber: p.prNumber,
            prUrl: p.prUrl,
            headSha: p.headSha,
            mergeCommitSha: p.mergeCommitSha,
            method: p.method,
            alreadyMerged: p.alreadyMerged === true,
            ...(p.externalMerge === true ? { externalMerge: true } : {}),
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          };
        }
        break;
      }
      case "report_emitted": {
        if (
          (p.status === "running" || p.status === "completed" || p.status === "stopped" || p.status === "failed") &&
          typeof p.reportSha256 === "string"
        ) {
          reportEmitted = {
            status: p.status,
            reportSha256: p.reportSha256,
            emittedSeq: entry.seq,
            emittedAt: entry.ts,
          };
        }
        break;
      }
      case "review_round_started": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (round !== undefined) {
          if (typeof p.maxRounds === "number" && Number.isInteger(p.maxRounds) && p.maxRounds >= 1) {
            reviewMaxRounds = p.maxRounds;
          }
          const rBase = typeof p.baseSha === "string" ? p.baseSha : (reviewBaseSha ?? baseSha ?? "");
          const rHead = typeof p.headSha === "string" ? p.headSha : (reviewCurrentHeadSha ?? "");
          if (rBase) reviewBaseSha = rBase;
          if (rHead) reviewCurrentHeadSha = rHead;
          if (reviewApproved && rHead && rHead !== reviewApproved.headSha) {
            reviewApproved = undefined;
            reviewStopped = undefined;
          }
          const prev = reviewRounds.get(round);
          const reviewContext = parsePersistedReviewContext(p.reviewContext) ?? prev?.reviewContext;
          reviewRounds.set(round, {
            round,
            baseSha: rBase,
            headSha: rHead,
            ...(typeof p.briefId === "string" ? { briefId: p.briefId } : prev?.briefId ? { briefId: prev.briefId } : {}),
            ...(typeof p.briefSha256 === "string"
              ? { briefSha256: p.briefSha256 }
              : prev?.briefSha256
                ? { briefSha256: prev.briefSha256 }
                : {}),
            ...(reviewContext ? { reviewContext } : {}),
            status: prev?.status ?? "started",
            ...(prev?.verdict ? { verdict: prev.verdict } : {}),
            ...(prev?.findings ? { findings: prev.findings } : {}),
            ...(prev?.builderReply ? { builderReply: prev.builderReply } : {}),
            ...(prev?.fix ? { fix: prev.fix } : {}),
            startedSeq: prev?.startedSeq ?? entry.seq,
            ...(prev?.completedSeq !== undefined ? { completedSeq: prev.completedSeq } : {}),
          });
        }
        break;
      }
      case "review_round_completed": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (round !== undefined) {
          const prev = reviewRounds.get(round);
          const rBase = typeof p.baseSha === "string" ? p.baseSha : (prev?.baseSha ?? reviewBaseSha ?? baseSha ?? "");
          const rHead = typeof p.headSha === "string" ? p.headSha : (prev?.headSha ?? reviewCurrentHeadSha ?? "");
          const verdict = p.verdict === "APPROVE" || p.verdict === "CHANGES" ? p.verdict : undefined;
          const briefId = typeof p.briefId === "string" ? p.briefId : prev?.briefId;
          const briefSha256 = typeof p.briefSha256 === "string" ? p.briefSha256 : prev?.briefSha256;
          const findings = Array.isArray(p.findings)
            ? (p.findings as ReadonlyArray<unknown>)
                .map((item) => parseReviewerFinding(item))
                .filter((item): item is ReviewerFinding => item !== undefined)
            : prev?.findings;
          const preRoundTriggered = new Set(generalRuleCategories);
          if (Array.isArray(p.findings)) {
            for (const item of p.findings) {
              if (typeof item === "object" && item !== null && !Array.isArray(item)) {
                bumpCategoryCount((item as Record<string, unknown>).category);
              }
            }
          }
          const roundNewlyTriggered = [...generalRuleCategories].some((cat) => !preRoundTriggered.has(cat));
          if (rBase) reviewBaseSha = rBase;
          if (rHead) reviewCurrentHeadSha = rHead;
          reviewRounds.set(round, {
            round,
            baseSha: rBase,
            headSha: rHead,
            ...(briefId ? { briefId } : {}),
            ...(briefSha256 ? { briefSha256 } : {}),
            ...(prev?.reviewContext ? { reviewContext: prev.reviewContext } : {}),
            status: "completed",
            ...(verdict ? { verdict } : {}),
            ...(findings ? { findings } : {}),
            ...(prev?.pendingBuilderReply ? { pendingBuilderReply: prev.pendingBuilderReply } : {}),
            ...(prev?.builderReplyAttemptCount !== undefined
              ? { builderReplyAttemptCount: prev.builderReplyAttemptCount }
              : {}),
            ...(prev?.builderReply ? { builderReply: prev.builderReply } : {}),
            ...(prev?.fix ? { fix: prev.fix } : {}),
            startedSeq: prev?.startedSeq ?? entry.seq,
            completedSeq: entry.seq,
          });
          if (verdict === "APPROVE" && rHead && briefSha256 && !roundNewlyTriggered) {
            reviewApproved = { round, headSha: rHead, briefSha256 };
            headSha = rHead;
          }
        }
        break;
      }
      case "review_loop_approved": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (
          round !== undefined &&
          typeof p.headSha === "string" &&
          p.headSha.length > 0 &&
          typeof p.briefSha256 === "string" &&
          p.briefSha256.length > 0
        ) {
          headSha = p.headSha;
          reviewApproved = {
            round,
            headSha: p.headSha,
            briefSha256: p.briefSha256,
            ...(p.clearedBySettledDismissals === true ? { clearedBySettledDismissals: true } : {}),
            ...(p.clearedByCategoryDowngrade === true ? { clearedByCategoryDowngrade: true } : {}),
            ...(Array.isArray(p.downgradedFindingIds) && p.downgradedFindingIds.every((id) => typeof id === "string")
              ? { downgradedFindingIds: [...(p.downgradedFindingIds as string[])] }
              : {}),
          };
        }
        break;
      }
      case "arbiter_ruling_recorded": {
        const rec = parseArbiterRulingRecord(entry);
        if (rec) {
          arbiterRulings.push(rec);
          const findingCat = normalizeCategorySlug(rec.finding.category);
          if (rec.category && rec.category !== findingCat && findingCat !== MISSING_GENERAL_RULE_CATEGORY) {
            bumpCategoryCount(rec.category);
          }
        }
        break;
      }
      case "category_general_rule_triggered": {
        if (typeof p.category === "string") {
          const slug = normalizeCategorySlug(p.category);
          if (slug && slug !== MISSING_GENERAL_RULE_CATEGORY) generalRuleCategories.add(slug);
        }
        break;
      }
      case "finding_category_downgraded": {
        const slug = typeof p.category === "string" ? normalizeCategorySlug(p.category) : "";
        if (
          slug &&
          typeof p.count === "number" &&
          typeof p.findingId === "string" &&
          p.findingId.length > 0 &&
          typeof p.originalSeverity === "string" &&
          p.downgradedSeverity === "nit"
        ) {
          generalRuleCategories.add(slug);
          downgradedFindings.push({
            category: slug,
            count: p.count,
            stage: entry.stage,
            ...(typeof p.round === "number" ? { round: p.round } : {}),
            ...(typeof p.attempt === "number" ? { attempt: p.attempt } : {}),
            findingId: p.findingId,
            originalSeverity: p.originalSeverity,
            downgradedSeverity: "nit",
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          });
        }
        break;
      }
      case "decision_recorded": {
        const rec = parseRecordedDecisionRecord(entry);
        if (rec) {
          decisionsMade.push(rec);
        }
        break;
      }
      case "builder_reply_requested": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        const attempt =
          typeof p.attempt === "number" && Number.isInteger(p.attempt) && p.attempt >= 1 ? p.attempt : undefined;
        const clientRequestId = typeof p.clientRequestId === "string" && p.clientRequestId ? p.clientRequestId : undefined;
        if (round !== undefined && attempt !== undefined && clientRequestId) {
          const prev = reviewRounds.get(round);
          if (prev) {
            reviewRounds.set(round, {
              ...prev,
              pendingBuilderReply: {
                attempt,
                clientRequestId,
                ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
              },
              builderReplyAttemptCount: Math.max(prev.builderReplyAttemptCount ?? 0, attempt),
            });
          }
        }
        break;
      }
      case "builder_reply_rejected": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        const attempt =
          typeof p.attempt === "number" && Number.isInteger(p.attempt) && p.attempt >= 1 ? p.attempt : undefined;
        if (round !== undefined) {
          const prev = reviewRounds.get(round);
          if (prev) {
            const { pendingBuilderReply: _cleared, ...rest } = prev;
            reviewRounds.set(round, {
              ...rest,
              builderReplyAttemptCount: Math.max(prev.builderReplyAttemptCount ?? 0, attempt ?? 0),
            });
          }
        }
        break;
      }
      case "builder_reply_recorded": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (round !== undefined && Array.isArray(p.responses)) {
          const prev = reviewRounds.get(round);
          if (prev) {
            const { pendingBuilderReply: _cleared, ...rest } = prev;
            reviewRounds.set(round, {
              ...rest,
              builderReply: p.responses as ReadonlyArray<BuilderFindingResponse>,
            });
          }
        }
        break;
      }
      case "fix_completed": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (
          round !== undefined &&
          typeof p.previousHeadSha === "string" &&
          typeof p.newHeadSha === "string" &&
          typeof p.proofPassed === "boolean"
        ) {
          const prev = reviewRounds.get(round);
          const reviewContext = parsePersistedReviewContext(p.reviewContext);
          const fix: ReviewFixRecord = {
            previousHeadSha: p.previousHeadSha,
            newHeadSha: p.newHeadSha,
            proofPassed: p.proofPassed,
            ...(typeof p.failureReason === "string" ? { failureReason: p.failureReason } : {}),
            ...(reviewContext ? { reviewContext } : {}),
          };
          if (prev) {
            reviewRounds.set(round, { ...prev, fix });
          }
          if (fix.proofPassed && fix.newHeadSha) {
            reviewCurrentHeadSha = fix.newHeadSha;
            headSha = fix.newHeadSha;
          }
        }
        break;
      }
      case "stage_stopped": {
        if (typeof p.reason === "string" && p.reason.length > 0) {
          const stopRec: StageStopRecord = {
            stage: entry.stage,
            reason: p.reason,
            ...(typeof p.roundsUsed === "number" ? { roundsUsed: p.roundsUsed } : {}),
            ...(typeof p.headSha === "string" ? { headSha: p.headSha } : {}),
            ...(Array.isArray(p.openFindings) ? { openFindings: p.openFindings as ReadonlyArray<ReviewerFinding> } : {}),
            ...(typeof p.details === "object" && p.details !== null && !Array.isArray(p.details)
              ? { details: p.details as Readonly<Record<string, unknown>> }
              : {}),
            stoppedSeq: entry.seq,
            stoppedAt: entry.ts,
          };
          stopped = stopRec;
          if (entry.stage === "review") {
            reviewStopped = stopRec;
          }
        }
        break;
      }
      case "run_stopped": {
        status = "stopped";
        currentStage = entry.stage;
        inFlightTransition = undefined;
        const stopReason = typeof p.stopReason === "string" && p.stopReason.length > 0 ? p.stopReason : "stopped";
        const question =
          typeof p.question === "string" && p.question.length > 0
            ? p.question
            : `Run stopped in stage '${entry.stage}' (${stopReason}).`;
        runStopped = {
          stopReason,
          stage: entry.stage,
          question,
          ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
          ...(typeof p.threadRunId === "string" && p.threadRunId ? { threadRunId: p.threadRunId } : {}),
          ...(typeof p.pendingRequestCount === "number" ? { pendingRequestCount: p.pendingRequestCount } : {}),
          ...(Array.isArray(p.pendingRequests)
            ? {
                pendingRequests: p.pendingRequests
                  .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item))
                  .map((item) => ({
                    ...(typeof item.id === "string" && item.id ? { id: item.id } : {}),
                    kind:
                      item.kind === "question" || item.kind === "approval" || item.kind === "unknown"
                        ? item.kind
                        : ("unknown" as const),
                    ...(typeof item.title === "string" && item.title ? { title: item.title } : {}),
                    ...(typeof item.detail === "string" && item.detail ? { detail: item.detail } : {}),
                  })),
              }
            : {}),
          ...(typeof p.threadStatus === "string" && p.threadStatus ? { threadStatus: p.threadStatus } : {}),
          ...(typeof p.prNumber === "number" ? { prNumber: p.prNumber } : {}),
          ...(typeof p.prUrl === "string" && p.prUrl ? { prUrl: p.prUrl } : {}),
          ...(typeof p.headSha === "string" && p.headSha ? { headSha: p.headSha } : {}),
          ...(typeof p.checkerClientRequestId === "string" && p.checkerClientRequestId
            ? { checkerClientRequestId: p.checkerClientRequestId }
            : {}),
          ...(typeof p.exhaustedCycle === "number" && Number.isInteger(p.exhaustedCycle) && p.exhaustedCycle >= 0
            ? { exhaustedCycle: p.exhaustedCycle }
            : {}),
          ...(typeof p.error === "string" && p.error.length > 0 ? { error: p.error } : {}),
          ...(typeof p.errorName === "string" && p.errorName.length > 0 ? { errorName: p.errorName } : {}),
          ...(typeof p.errorStack === "string" && p.errorStack.length > 0 ? { errorStack: p.errorStack } : {}),
          ...(typeof p.logPath === "string" && p.logPath.length > 0 ? { logPath: p.logPath } : {}),
          ...(typeof p.drawSeed === "string" && p.drawSeed.length > 0 ? { drawSeed: p.drawSeed } : {}),
          ...(Array.isArray(p.disagreementIds) && p.disagreementIds.every((id) => typeof id === "string")
            ? { disagreementIds: [...(p.disagreementIds as string[])] }
            : {}),
          ...(typeof p.details === "object" && p.details !== null && !Array.isArray(p.details)
            ? { details: p.details as Readonly<Record<string, unknown>> }
            : {}),
          stoppedSeq: entry.seq,
          stoppedAt: entry.ts,
        };
        break;
      }
      case "stop_resumed": {
        const stopSeq =
          typeof p.stopSeq === "number" && Number.isInteger(p.stopSeq) && p.stopSeq >= 1 ? p.stopSeq : undefined;
        const stopReason = typeof p.stopReason === "string" && p.stopReason.trim() ? p.stopReason.trim() : undefined;
        if (stopSeq !== undefined && stopReason && !stopResumptions.some((r) => r.stopSeq === stopSeq)) {
          const checkerClientRequestId =
            typeof p.checkerClientRequestId === "string" && p.checkerClientRequestId.trim()
              ? p.checkerClientRequestId.trim()
              : runStopped?.stoppedSeq === stopSeq
                ? runStopped.checkerClientRequestId
                : undefined;
          const exhaustedCycle =
            typeof p.exhaustedCycle === "number" && Number.isInteger(p.exhaustedCycle) && p.exhaustedCycle >= 0
              ? p.exhaustedCycle
              : runStopped?.stoppedSeq === stopSeq
                ? runStopped.exhaustedCycle
                : undefined;
          const answer = typeof p.answer === "string" && p.answer.trim() ? p.answer.trim() : undefined;
          const answerSha256 =
            typeof p.answerSha256 === "string" && p.answerSha256.trim() ? p.answerSha256.trim() : undefined;
          const extraRounds =
            typeof p.extraRounds === "number" && Number.isInteger(p.extraRounds) && p.extraRounds >= 1
              ? p.extraRounds
              : undefined;
          const updatedProofCommands =
            Array.isArray(p.proofCommands) &&
            p.proofCommands.length > 0 &&
            p.proofCommands.every((c) => typeof c === "string" && c.trim().length > 0)
              ? [...(p.proofCommands as string[])]
              : undefined;
          let updatedGradeConfig: GradeConfigRecord | undefined;
          if (typeof p.gradeConfig === "object" && p.gradeConfig !== null && !Array.isArray(p.gradeConfig)) {
            const gc = p.gradeConfig as Record<string, unknown>;
            updatedGradeConfig = {
              ...(gc.mode === "oracle-grade" || gc.mode === "old-code-grade" ? { mode: gc.mode } : {}),
              ...(typeof gc.runnerCommand === "string" && gc.runnerCommand.trim()
                ? { runnerCommand: gc.runnerCommand.trim() }
                : {}),
              ...(typeof gc.baseRunnerCommand === "string" && gc.baseRunnerCommand.trim()
                ? { baseRunnerCommand: gc.baseRunnerCommand.trim() }
                : {}),
              ...(typeof gc.inputsPath === "string" && gc.inputsPath.trim()
                ? { inputsPath: gc.inputsPath.trim() }
                : {}),
              ...(typeof gc.inputGen === "string" && gc.inputGen.trim() ? { inputGen: gc.inputGen.trim() } : {}),
            };
          }
          let updatedSweepConfig: SweepConfigRecord | undefined;
          if (typeof p.sweepConfig === "object" && p.sweepConfig !== null && !Array.isArray(p.sweepConfig)) {
            const sc = p.sweepConfig as Record<string, unknown>;
            if (typeof sc.dir === "string" && sc.dir.trim() && typeof sc.newCmd === "string" && sc.newCmd.trim()) {
              updatedSweepConfig = { dir: sc.dir.trim(), newCmd: sc.newCmd.trim() };
            }
          }

          stopResumptions.push({
            stopSeq,
            stopReason,
            stage: entry.stage,
            ...(checkerClientRequestId ? { checkerClientRequestId } : {}),
            ...(exhaustedCycle !== undefined ? { exhaustedCycle } : {}),
            ...(answer ? { answer } : {}),
            ...(answerSha256 ? { answerSha256 } : {}),
            ...(extraRounds ? { extraRounds } : {}),
            ...(updatedProofCommands ? { proofCommands: updatedProofCommands } : {}),
            ...(updatedGradeConfig ? { gradeConfig: updatedGradeConfig } : {}),
            ...(updatedSweepConfig ? { sweepConfig: updatedSweepConfig } : {}),
            recordedSeq: entry.seq,
            recordedAt: entry.ts,
          });
          status = "running";
          currentStage = entry.stage;
          runStopped = undefined;
          stopped = undefined;
          const isTransientStop =
            stopReason === "stalled_on_approval" ||
            stopReason === "wait_timeout" ||
            stopReason === "checker_runaway" ||
            stopReason === "checker_no_output" ||
            stopReason === "checker_cleanup_uncertain" ||
            stopReason === "approval_required" ||
            stopReason === "merge_checks_not_ready" ||
            stopReason === "merge_precheck_refused" ||
            stopReason === "merge_blocked_reviews" ||
            stopReason === "merge_unresolved_threads" ||
            stopReason === "merge_method_not_allowed" ||
            stopReason === "merge_base_update_required" ||
            stopReason === "token_expired" ||
            stopReason === "ci_wait_timeout" ||
            stopReason === "github_api_error" ||
            stopReason === "unclassified_stage_error";
          if (entry.stage === "key" && !isTransientStop) {
            keyStage = undefined;
            completedStages.delete("key");
          }
          if (entry.stage === "review") {
            reviewStopped = undefined;
            if (extraRounds && reviewMaxRounds !== undefined) {
              reviewMaxRounds += extraRounds;
            }
          }
          if (updatedProofCommands) proofCommands = updatedProofCommands;
          if (updatedGradeConfig) {
            gradeConfig = {
              ...(gradeConfig ?? {}),
              ...updatedGradeConfig,
              ...(updatedGradeConfig.inputsPath ? { inputGen: undefined } : {}),
              ...(updatedGradeConfig.inputGen ? { inputsPath: undefined } : {}),
            };
          }
          if (updatedSweepConfig) sweepConfig = updatedSweepConfig;
          if (extraRounds) {
            extraLimits[entry.stage] = (extraLimits[entry.stage] ?? 0) + extraRounds;
          }
        }
        break;
      }
      case "run_completed": {
        status = "completed";
        completedAt = entry.ts;
        inFlightTransition = undefined;
        runStopped = undefined;
        break;
      }
      case "run_failed": {
        status = "failed";
        failedStage = entry.stage;
        if (typeof p.error === "string") lastError = p.error;
        inFlightTransition = undefined;
        break;
      }
    }
  }

  const stageOrder: ReadonlyArray<JournalStage> = pipelineMode === "full" ? PIPELINE_STAGES : SKELETON_STAGES;
  const orderedCompleted = stageOrder.filter((s) => completedStages.has(s));
  const isResumableStop =
    status === "stopped" &&
    (runStopped?.stopReason === "stalled_on_approval" ||
      runStopped?.stopReason === "wait_timeout" ||
      runStopped?.stopReason === "checker_runaway" ||
      runStopped?.stopReason === "checker_no_output" ||
      runStopped?.stopReason === "checker_cleanup_uncertain" ||
      runStopped?.stopReason === "approval_required" ||
      runStopped?.stopReason === "merge_checks_not_ready" ||
      runStopped?.stopReason === "merge_precheck_refused" ||
      runStopped?.stopReason === "merge_blocked_reviews" ||
      runStopped?.stopReason === "merge_unresolved_threads" ||
      runStopped?.stopReason === "merge_method_not_allowed" ||
      runStopped?.stopReason === "merge_base_update_required" ||
      runStopped?.stopReason === "token_expired" ||
      runStopped?.stopReason === "ci_wait_timeout" ||
      runStopped?.stopReason === "github_api_error" ||
      runStopped?.stopReason === "key_oracle_protocol_failed" ||
      runStopped?.stopReason === "unclassified_stage_error");
  let nextAction: NextAction;
  if (status === "completed" || (status === "stopped" && !isResumableStop)) {
    nextAction = { kind: "done" };
  } else if (inFlightTransition) {
    nextAction = {
      kind: "run_stage",
      stage: inFlightTransition.stage,
      transitionId: inFlightTransition.transitionId,
      clientRequestId: inFlightTransition.clientRequestId,
      attempt: inFlightTransition.attempt,
      recovering: true,
      ...(inFlightTransition.progress ? { progress: inFlightTransition.progress } : {}),
    };
  } else {
    const pendingStage = stageOrder.find((s) => !completedStages.has(s));
    if (pendingStage) {
      const priorAttempts = stageAttempts.get(pendingStage) ?? 0;
      const attempt = priorAttempts + 1;
      const priorProgress = stageProgress.get(pendingStage);
      nextAction = {
        kind: "run_stage",
        stage: pendingStage,
        transitionId: `${first.runId}:${pendingStage}:${attempt}`,
        clientRequestId: clientRequestIdForStage(first.runId, pendingStage),
        attempt,
        recovering: priorAttempts > 0,
        ...(priorProgress ? { progress: { ...priorProgress } } : {}),
      };
    } else {
      nextAction = { kind: "finalize_run", transitionId: `${first.runId}:complete` };
    }
  }

  const orderedReviewRounds = [...reviewRounds.values()].sort((a, b) => a.round - b.round);
  const reviewLoop: ReviewLoopRecord | undefined =
    orderedReviewRounds.length > 0 || reviewStopped !== undefined || reviewApproved !== undefined
      ? {
          ...(reviewMaxRounds !== undefined ? { maxRounds: reviewMaxRounds } : {}),
          ...(reviewBaseSha ? { baseSha: reviewBaseSha } : {}),
          ...(reviewCurrentHeadSha ? { currentHeadSha: reviewCurrentHeadSha } : {}),
          rounds: orderedReviewRounds,
          ...(reviewApproved ? { approved: reviewApproved } : {}),
          ...(reviewStopped ? { stopped: reviewStopped } : {}),
        }
      : undefined;

  const settledDismissals = arbiterRulings.filter(
    (r) => r.outcome === "dismissed" || r.outcome === "decided_for_builder",
  );

  // Surface deferred checker cleanup warnings strictly from records whose cleanup is still pending.
  for (const rec of Object.values(checkers)) {
    if (!rec.cleanedUp && rec.cleanupDeferredError) {
      const target = rec.projectId
        ? `project=${rec.projectId}`
        : rec.checkoutDir
          ? `checkout=${rec.checkoutDir}`
          : rec.clientRequestId;
      addWarning(
        `Deferred checker cleanup for ${rec.clientRequestId} (${target}): ${rec.cleanupDeferredError}; will retry on next authenticated run.`,
      );
    }
  }

  return {
    state: {
      runId: first.runId,
      status,
      pipelineMode,
      currentStage,
      completedStages: orderedCompleted,
      repoRoot,
      repoSlug,
      baseSha,
      ...(headSha ? { headSha } : {}),
      ...(branch ? { branch } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(proofCommands ? { proofCommands } : {}),
      ...(gradeConfig ? { gradeConfig } : {}),
      ...(sweepConfig ? { sweepConfig } : {}),
      projectId,
      lockPath,
      mcpUrl,
      requestPath,
      requestSha256,
      requestBytesLength,
      bunPath,
      lockSha256,
      ...(tokenSid ? { tokenSid } : {}),
      ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      warnings,
      recordedTokenWarningKeys: [...recordedTokenWarningKeys],
      ...(!completedStages.has("issue") && stageProgress.get("issue")
        ? { lastIssueProgress: { ...stageProgress.get("issue")! } }
        : {}),
      issue,
      preflight,
      ready,
      workerPid,
      workerStartedAt,
      lastSeq: parsed.entries.at(-1)!.seq,
      createdAt,
      completedAt,
      failedStage,
      lastError,
      inFlightTransition,
      transitions,
      checkers,
      ...(keyStage ? { keyStage } : {}),
      ...(oracleResolutionsPath ? { oracleResolutionsPath } : {}),
      ...(Object.keys(oracleDisagreementResolutions).length > 0
        ? { oracleDisagreementResolutions: { ...oracleDisagreementResolutions } }
        : {}),
      ...(build ? { build } : {}),
      proofs,
      ...(Object.keys(gradePlans).length > 0 ? { gradePlans } : {}),
      ...(Object.keys(pinnedGradeDraws).length > 0 ? { pinnedGradeDraws: { ...pinnedGradeDraws } } : {}),
      grades,
      sweeps,
      integrityRuns,
      ...(pendingFix ? { pendingFix } : {}),
      ...(reviewLoop ? { reviewLoop } : {}),
      arbiterRulings,
      settledDismissals,
      decisionsMade,
      categoryFindingCounts,
      generalRuleCategories: [...generalRuleCategories].sort(),
      downgradedFindings,
      ...(gateReceipts ? { gateReceipts } : {}),
      ...(pr ? { pr } : {}),
      ...(prProgress ? { prProgress } : {}),
      ciChecks,
      ...(merge ? { merge } : {}),
      ...(mergeProgress ? { mergeProgress } : {}),
      ...(mergeBaseUpdateCount > 0 ? { mergeBaseUpdateCount } : {}),
      ...(reportEmitted ? { reportEmitted } : {}),
      ...(stopped ? { stopped } : {}),
      ...(runStopped ? { runStopped } : {}),
      stopResumptions,
      extraLimits,
    },
    nextAction,
    truncatedTail: parsed.truncatedTail,
    truncatedText: parsed.truncatedText,
    validByteOffset: parsed.validByteOffset,
    entries: parsed.entries,
  };
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function writeWorkerMeta(workerMetaPath: string, meta: { readonly pid: number; readonly startedAt: string }): void {
  writeFileAtomic(workerMetaPath, `${JSON.stringify(meta, null, 2)}\n`, 0o600);
}

export function readWorkerMeta(workerMetaPath: string): { readonly pid: number; readonly startedAt?: string } | null {
  if (!existsSync(workerMetaPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(workerMetaPath, "utf8")) as { pid?: unknown; startedAt?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return { pid: parsed.pid, startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : undefined };
    }
    return null;
  } catch {
    return null;
  }
}

export function acquireRunLock(lockPath: string, pid = process.pid): RunLockHandle {
  const dir = dirname(lockPath);
  if (!existsSync(dir)) {
    throw new Error(`Run directory '${dir}' does not exist.`);
  }
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600);
  chmodSync(lockPath, 0o600);
  const flock = getFlock();
  const rc = flock(fd, FLOCK_LOCK_EX | FLOCK_LOCK_NB);
  if (rc !== 0) {
    closeSync(fd);
    throw new Error(`Run lock '${lockPath}' is held by an active worker.`);
  }
  const payload = Buffer.from(`${JSON.stringify({ pid, acquiredAt: new Date().toISOString() })}\n`, "utf8");
  ftruncateSync(fd, 0);
  writeSync(fd, payload, 0, payload.length, 0);
  fsyncSync(fd);

  let released = false;
  return {
    fd,
    lockPath,
    release() {
      if (released) return;
      released = true;
      try {
        flock(fd, FLOCK_LOCK_UN);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export function isRunLockHeld(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  const fd = openSync(lockPath, constants.O_RDWR, 0o600);
  const flock = getFlock();
  try {
    const rc = flock(fd, FLOCK_LOCK_EX | FLOCK_LOCK_NB);
    if (rc !== 0) return true;
    flock(fd, FLOCK_LOCK_UN);
    return false;
  } finally {
    closeSync(fd);
  }
}

export interface CategoryFindingPolicyItem {
  readonly id: string;
  readonly category: string;
  readonly blocking: boolean;
  readonly originalSeverity: string;
}

export interface CategoryFindingPolicyResult {
  readonly counts: Readonly<Record<string, number>>;
  readonly newlyTriggered: ReadonlyArray<{ readonly category: string; readonly count: number }>;
  readonly downgraded: ReadonlyArray<{
    readonly findingId: string;
    readonly category: string;
    readonly count: number;
    readonly originalSeverity: string;
  }>;
  readonly triggeredCategories: ReadonlyArray<string>;
}

export function applyCategoryGeneralRulePolicy(params: {
  readonly priorCounts: Readonly<Record<string, number>>;
  readonly alreadyTriggered: ReadonlyArray<string>;
  readonly items: ReadonlyArray<CategoryFindingPolicyItem>;
}): CategoryFindingPolicyResult {
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [k, v] of Object.entries(params.priorCounts)) {
    counts[k] = v;
  }
  const triggered = new Set(
    params.alreadyTriggered
      .map(normalizeCategorySlug)
      .filter((s) => s.length > 0 && s !== MISSING_GENERAL_RULE_CATEGORY),
  );
  const newlyTriggered: Array<{ readonly category: string; readonly count: number }> = [];
  const downgraded: Array<{
    readonly findingId: string;
    readonly category: string;
    readonly count: number;
    readonly originalSeverity: string;
  }> = [];

  for (const item of params.items) {
    const slug = normalizeCategorySlug(item.category);
    // Exempt general-rule verification failures ('missing-general-rule') so builders can never skip them.
    if (!slug || slug === MISSING_GENERAL_RULE_CATEGORY) continue;
    const nextCount = (counts[slug] ?? 0) + 1;
    counts[slug] = nextCount;
    if (nextCount === CATEGORY_GENERAL_RULE_THRESHOLD && !triggered.has(slug)) {
      triggered.add(slug);
      newlyTriggered.push({ category: slug, count: nextCount });
    } else if (nextCount > CATEGORY_GENERAL_RULE_THRESHOLD && item.blocking) {
      triggered.add(slug);
      downgraded.push({
        findingId: item.id,
        category: slug,
        count: nextCount,
        originalSeverity: item.originalSeverity,
      });
    }
  }

  return {
    counts,
    newlyTriggered,
    downgraded,
    triggeredCategories: [...triggered].sort(),
  };
}

export function computeCategoryStateBeforeSeq(
  journalPath: string,
  beforeSeq?: number,
): { readonly counts: Readonly<Record<string, number>>; readonly triggeredCategories: ReadonlyArray<string> } {
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  if (!existsSync(journalPath)) {
    return { counts, triggeredCategories: [] };
  }
  const { entries } = replayJournal(journalPath);
  const triggered = new Set<string>();
  const bump = (rawCategory: unknown): void => {
    if (typeof rawCategory !== "string") return;
    const slug = normalizeCategorySlug(rawCategory);
    if (!slug || slug === MISSING_GENERAL_RULE_CATEGORY) return;
    const next = (counts[slug] ?? 0) + 1;
    counts[slug] = next;
    if (next >= CATEGORY_GENERAL_RULE_THRESHOLD) {
      triggered.add(slug);
    }
  };
  for (const entry of entries) {
    if (beforeSeq !== undefined && entry.seq >= beforeSeq) break;
    const p = entry.payload;
    if (entry.type === "review_round_completed" && Array.isArray(p.findings)) {
      for (const item of p.findings) {
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          bump((item as Record<string, unknown>).category);
        }
      }
    } else if (entry.type === "integrity_recorded" && Array.isArray(p.rulings)) {
      for (const item of p.rulings) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        const o = item as Record<string, unknown>;
        if (o.ruling === "REPLACE" || o.ruling === "REVERT" || o.originalRuling === "REPLACE" || o.originalRuling === "REVERT") {
          bump(o.category);
        }
      }
    } else if (entry.type === "arbiter_ruling_recorded") {
      const cat = typeof p.category === "string" ? normalizeCategorySlug(p.category) : "";
      const findingCat =
        typeof p.finding === "object" && p.finding !== null && typeof (p.finding as Record<string, unknown>).category === "string"
          ? normalizeCategorySlug((p.finding as Record<string, unknown>).category as string)
          : "";
      if (cat && cat !== findingCat && findingCat !== MISSING_GENERAL_RULE_CATEGORY) {
        bump(cat);
      }
    } else if (entry.type === "category_general_rule_triggered" || entry.type === "finding_category_downgraded") {
      if (typeof p.category === "string") {
        const slug = normalizeCategorySlug(p.category);
        if (slug && slug !== MISSING_GENERAL_RULE_CATEGORY) triggered.add(slug);
      }
    }
  }
  return { counts, triggeredCategories: [...triggered].sort() };
}
