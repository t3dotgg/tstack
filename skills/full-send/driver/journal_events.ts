/**
 * Typed journal event definitions, payload map, and replayed state record types.
 *
 * Bytes written to disk are unchanged; every event type has a statically typed
 * payload shape enforced at write sites and consumed by the split reducers in
 * `journal_reducers/`. Replayed record interfaces extend their payload shapes
 * so each field is declared once.
 */

import type {
  ArbiterAgreesWith,
  ArbiterPrecedentCitation,
  BuilderFindingResponse,
  EntryPointSpec,
  IntegrityClaimRuling,
  IntegrityRule,
  KeyGradeMode,
  PublicFixtureCase,
  ReviewerFinding,
  RunnerDescriptor,
} from "./schemas.ts";
import type { HarnessDecidedPayload, HarnessRecordedPayload, HarnessVariantsRuledPayload } from "./harness.ts";
import type { SlotName } from "./graph.ts";
import type { ResolvedRouteValue, RoleLockConfigV2 } from "./lock.ts";
import type { ModelSelection, RouteErrorClass } from "./t3.ts";

export const PIPELINE_STAGES = [
  "intake",
  "issue",
  "preflight",
  "split",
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
  "correction",
  "report",
] as const;

export const JOURNAL_STAGES = [...PIPELINE_STAGES, "checker", "arbiter", "fix", "harness"] as const;

export type JournalStage = (typeof JOURNAL_STAGES)[number];
export type PipelineMode = "full";
export type RunStatus = "running" | "completed" | "stopped";
export const JOURNAL_SCHEMA_VERSION = 2;

export const JOURNAL_EVENT_TYPES = [
  "run_created",
  "worker_started",
  "transition_started",
  "transition_progress",
  "transition_completed",
  "transition_failed",
  "token_warning_recorded",
  "token_metadata_updated",
  "run_report_warning",
  "checker_prepared",
  "checker_started",
  "checker_progress",
  "checker_completed",
  "checker_failed",
  "checker_capped",
  "checker_no_output_repair_requested",
  "checker_no_output",
  "checker_transcript_scanned",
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
  "harness_decided",
  "harness_recorded",
  "harness_variants_ruled",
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
  "correction_candidates_detected",
  "correction_loop_recorded",
  "report_emitted",
  "stage_stopped",
  "run_stopped",
  "stop_resumed",
  "run_completed",
  "split_proposed",
  "split_decided",
  "part_started",
  "part_completed",
  "assignment_epoch",
  "dispatch_reserved",
  "attempt_prepared",
  "attempt_bound",
  "attempt_verified",
  "attempt_accepted",
  "attempt_quarantined",
] as const;

export type JournalEventType = (typeof JOURNAL_EVENT_TYPES)[number];

export type CheckerJournalEventType =
  | "checker_prepared"
  | "checker_started"
  | "checker_progress"
  | "checker_completed"
  | "checker_failed"
  | "checker_capped"
  | "checker_no_output_repair_requested"
  | "checker_no_output"
  | "checker_transcript_scanned"
  | "checker_cleaned_up"
  | "checker_cleanup_deferred";

export type FixableStage = "proof" | "grade" | "sweep" | "integrity" | "harness" | "review" | "ci_wait" | "merge";

export type KeyStageDecision =
  | "skipped_no_contract"
  | "contract_required"
  | "key_writer_disagreement"
  | "key_spec_ambiguous"
  | "key_oracle_protocol_failed"
  | "key_oracle_ambiguous";

export type ArbiterRulingOutcome =
  | "upheld"
  | "dismissed"
  | "decided_for_builder"
  | "decided_for_reviewer"
  | "stopped_ambiguous";

// --- Shared sub-record & infrastructure types ---

interface RecordedStamp {
  readonly recordedSeq: number;
  readonly recordedAt: string;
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

export interface SweepConfigRecord {
  readonly dir: string;
  readonly newCmd: string;
}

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

export interface PersistedReviewContext {
  readonly diffCommand?: string;
  readonly proofSummary?: string;
  readonly sweepGroups?: ReadonlyArray<string>;
  readonly integrityRulings?: ReadonlyArray<string>;
  readonly builderClaims?: string | ReadonlyArray<string>;
  readonly extraInstructions?: string;
}

export interface PendingBuilderReplyRecord {
  readonly attempt: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
}

export interface IntegrityRulingEntry {
  readonly flagId: string;
  readonly ruling: "KEEP" | "REPLACE" | "REVERT";
  readonly rule?: IntegrityRule;
  readonly category?: string;
  readonly originalRuling?: "REPLACE" | "REVERT";
  readonly downgradedToNit?: boolean;
  readonly contentHash?: string;
  readonly reason: string;
  readonly alternative?: string | null;
}

export interface CiCheckItemRecord {
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string | null;
  readonly url?: string;
}

export interface PendingStopRequestSummary {
  readonly id?: string;
  readonly kind: "question" | "approval" | "unknown";
  readonly title?: string;
  readonly detail?: string;
}

// --- Typed event payloads & derived replayed record types ---

export interface RunCreatedPayload {
  readonly schemaVersion: number;
  readonly pipelineMode: PipelineMode;
  readonly repoRoot: string;
  readonly repoSlug: string;
  readonly baseSha: string;
  readonly baseBranch?: string;
  readonly branch?: string;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly sweepConfig?: SweepConfigRecord;
  readonly projectId?: string;
  readonly lockPath?: string;
  readonly driverCommitSha?: string;
  readonly driverTreeSha?: string;
  readonly driverDirty?: boolean;
  readonly mcpUrl?: string;
  readonly originThreadId?: string;
  readonly requestPath: string;
  readonly requestSha256: string;
  readonly requestBytesLength: number;
  /** Set on a child run the split stage created for one part of a parent run; a child never splits again. */
  readonly splitParent?: SplitParentRecord;
}

export interface WorkerStartedPayload {
  readonly pid?: number;
}

export interface TransitionStartedPayload {
  readonly attempt?: number;
  readonly clientRequestId?: string;
  readonly [key: string]: unknown;
}

export type TransitionProgressPayload = Readonly<Record<string, unknown>>;

export type TransitionCompletedPayload = Readonly<Record<string, unknown>>;

export interface TransitionFailedPayload {
  readonly error?: string;
  readonly [key: string]: unknown;
}


export interface TokenWarningRecordedPayload {
  readonly tokenSid?: string;
  readonly tokenExpiresAt?: string;
  readonly warning?: string;
  readonly warnings?: ReadonlyArray<string>;
}

export interface TokenMetadataUpdatedPayload extends TokenWarningRecordedPayload {
  readonly clearPreviousTokenWarnings?: boolean;
}

export interface RunReportWarningPayload {
  readonly status?: string;
  readonly reason: string;
  readonly warning: string;
}

export interface CheckerBasePayload {
  readonly role?: string;
  readonly briefId?: string;
  readonly briefSha256?: string;
  readonly requestSha256?: string;
  readonly baseSha?: string;
  readonly commitSha?: string;
  readonly clientRequestId: string;
  readonly projectId?: string;
  readonly checkoutDir?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly modelSelection?: ModelSelection;
  readonly provider?: string;
  readonly model?: string;
  readonly assignmentEpoch?: number;
  readonly family?: string;
  readonly canonicalModel?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
  readonly projectPreserved?: boolean;
}

export interface CheckerPreparedPayload extends CheckerBasePayload {
  readonly launchDispatched?: boolean;
}

export interface CheckerStartedPayload extends CheckerBasePayload {
  readonly waitStartedAtMs?: number;
  readonly lastProgressAtMs?: number;
  readonly lastItemCount?: number;
  readonly launchDispatched?: boolean;
}

/**
 * R-P23: a `checker_progress` entry with `softCapRequested: true` journals the one
 * "submit your best answer now" steer sent at the soft cap, before any cap interrupt.
 */
export interface CheckerProgressPayload extends CheckerStartedPayload {
  readonly softCapRequested?: boolean;
  readonly softCapKind?: "no_progress" | "wall_timeout";
  readonly softCapMs?: number;
  readonly hardCapMs?: number;
  readonly softCapElapsedMs?: number;
  readonly softCapClientRequestId?: string;
  readonly softCapMessage?: string;
  readonly softCapRunId?: string;
  readonly softCapSendError?: string;
  readonly attempt?: number;
}

export interface CheckerCompletedPayload extends CheckerBasePayload {
  readonly output: unknown;
  readonly repairAttempted?: boolean;
}

export interface CheckerFailedPayload extends CheckerBasePayload {
  readonly error: string;
  readonly lastAssistantMessage?: string;
}

export interface CheckerCappedPayload extends CheckerBasePayload {
  readonly capKind?: "no_progress" | "wall_timeout";
  readonly attempt?: number;
  readonly elapsedMs?: number;
  readonly capMs?: number;
  readonly interrupted?: boolean;
  readonly interruptError?: string;
  readonly error?: string;
}

export interface CheckerNoOutputRepairRequestedPayload extends CheckerBasePayload {
  readonly attempt?: number;
  readonly repairClientRequestId?: string;
  readonly initialThreadRunId?: string;
  readonly repairDispatched?: boolean;
  readonly repairRunId?: string;
  readonly repairMessage?: string;
  readonly lastAssistantMessage?: string;
  readonly lastProgressAtMs?: number;
  readonly lastItemCount?: number;
  readonly baselinePending?: boolean;
  readonly error?: string;
  readonly rejectionError?: string;
}

export interface CheckerNoOutputPayload extends CheckerBasePayload {
  readonly attempt?: number;
  readonly repairAttempted?: boolean;
  readonly repairRequested?: boolean;
  readonly repairRunId?: string;
  readonly repairMessage?: string;
  readonly lastAssistantMessage?: string;
  readonly error: string;
}

export interface CheckerForbiddenToolViolation {
  readonly toolName: string;
  readonly itemId: string | null;
}

export interface CheckerTranscriptScannedPayload extends CheckerBasePayload {
  readonly ok: boolean;
  readonly scannedItems: number;
  readonly violations: ReadonlyArray<CheckerForbiddenToolViolation>;
}

export type CheckerCleanedUpPayload = CheckerBasePayload;

export interface CheckerCleanupDeferredPayload extends CheckerBasePayload {
  readonly launchDispatched?: boolean;
  readonly error: string;
}

export interface CheckerRunRecord extends CheckerBasePayload {
  readonly role: string;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly commitSha: string;
  readonly status: "prepared" | "started" | "completed" | "failed" | "capped" | "no_output";
  readonly cleanedUp: boolean;
  readonly startedSeq: number;
  readonly launchDispatchedSeq?: number;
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
  readonly noOutputAttempt?: number;
  readonly repairRequested?: boolean;
  readonly repairDispatched?: boolean;
  readonly repairClientRequestId?: string;
  readonly repairRunId?: string;
  readonly repairMessage?: string;
  readonly repairBaselinePending?: boolean;
  readonly initialThreadRunId?: string;
  readonly lastAssistantMessage?: string;
  readonly softCapRequested?: boolean;
  readonly transcriptScanned?: boolean;
  readonly transcriptScanOk?: boolean;
  readonly forbiddenToolViolations?: ReadonlyArray<CheckerForbiddenToolViolation>;
}

export interface KeyStageBase {
  readonly decision: KeyStageDecision;
  readonly baseSha: string;
  readonly requestSha256: string;
  readonly keyWriterA: KeyWriterDecisionSummary;
  readonly keyWriterB: KeyWriterDecisionSummary;
  readonly lockedSpec?: LockedKeySpecRecord;
  readonly skipReason?: string;
  readonly arbitrated?: boolean;
  readonly ambiguityReason?: string;
}

export interface KeyStageDecidedPayload extends KeyStageBase {
  readonly reason?: string;
  readonly oracleCheckError?: string;
  readonly disagreementIds?: ReadonlyArray<string>;
  readonly arbiterDecision?: string;
}

export interface KeyStageRecord extends KeyStageBase {
  readonly decidedSeq: number;
  readonly decidedAt: string;
}

export interface OracleDisagreementsResolvedPayload {
  readonly phase?: "key" | "grade";
  readonly headSha?: string;
  readonly attempt?: number;
  readonly drawSeed?: string;
  readonly resolutionsPath?: string;
  readonly resolutions?: Readonly<Record<string, "A" | "B">>;
  readonly mergedResolutions?: Readonly<Record<string, "A" | "B">>;
  readonly arbiterModel?: string;
  readonly arbiterFamily?: string;
  readonly rulings?: ReadonlyArray<unknown>;
  readonly summary?: string;
  readonly oracleACommand?: string;
  readonly oracleBCommand?: string;
  readonly oracleFiles?: ReadonlyArray<string>;
  readonly resolvedByAuthorRepair?: boolean;
  readonly count?: number;
}

export interface BuildCompletedPayload {
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly worktreePath?: string;
  readonly claims?: ReadonlyArray<string>;
  readonly gradeRunner?: RunnerDescriptor;
}

export interface BuildRecord extends BuildCompletedPayload {
  readonly completedSeq: number;
  readonly completedAt: string;
}

export interface ProofRecordedPayload {
  readonly attempt: number;
  readonly headSha: string;
  readonly passed: boolean;
  readonly commands: ReadonlyArray<string>;
  readonly summary: string;
  readonly failureReason?: string;
}

export interface ProofRunRecord extends ProofRecordedPayload, RecordedStamp {}

export interface GradePlanRecordedPayload {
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
}

export interface EffectiveGradePlanRecord extends GradePlanRecordedPayload, RecordedStamp {}

export interface GradeDrawPinnedPayload {
  readonly headSha: string;
  readonly attempt: number;
  readonly drawSeed: string;
}

export interface GradeRecordedPayload {
  readonly attempt: number;
  readonly headSha: string;
  readonly status: "passed" | "failed" | "skipped_no_contract";
  readonly backend?: "local" | "ci" | "remote";
  readonly keySha256?: string;
  readonly casesSha256?: string;
  readonly drawSeed?: string;
  readonly resolutionsPath?: string;
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly canaryLeaked?: boolean;
  readonly receiptPath?: string;
  readonly reason?: string;
  /** R-P22: set when keytool's copy check refused to score the commit; names each flagged file and oracle. */
  readonly copyMatches?: ReadonlyArray<{ readonly candidate: string; readonly oracle: string; readonly exactRun: number; readonly normRun: number }>;
}

export interface GradeRunRecord extends Omit<GradeRecordedPayload, "failedRuleIds">, RecordedStamp {
  readonly failedRuleIds: ReadonlyArray<string>;
}

export interface SweepRecordedPayload {
  readonly attempt: number;
  readonly headSha: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly reason: string;
  readonly contractPath?: string;
  readonly groups?: ReadonlyArray<string>;
  readonly unexplainedGroups?: ReadonlyArray<string>;
}

export interface SweepRunRecord extends Omit<SweepRecordedPayload, "groups" | "unexplainedGroups">, RecordedStamp {
  readonly groups: ReadonlyArray<string>;
  readonly unexplainedGroups: ReadonlyArray<string>;
}

export interface IntegrityRecordedPayload {
  readonly attempt: number;
  readonly headSha: string;
  readonly baseSha?: string;
  readonly status: "clean" | "passed" | "changes_required";
  readonly flags: ReadonlyArray<string>;
  readonly rulings: ReadonlyArray<IntegrityRulingEntry>;
  readonly claimRulings?: ReadonlyArray<IntegrityClaimRuling>;
  readonly cachedFlagIds?: ReadonlyArray<string>;
  readonly judgedFlagIds?: ReadonlyArray<string>;
  readonly judgeModel?: string;
}

export interface IntegrityRunRecord extends IntegrityRecordedPayload, RecordedStamp {}

/** Which lock role ran a fix turn: the builder, or fix_builder from review round FIX_BUILDER_FROM_ROUND on. */
export type FixTurnRole = "builder" | "fix_builder";

export interface PendingFixStartedPayload {
  readonly stage: FixableStage;
  readonly attempt: number;
  readonly headSha: string;
  readonly branch: string;
  readonly clientRequestId: string;
  readonly feedback: string;
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly failingChecks?: ReadonlyArray<string>;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly worktreePath?: string;
  /** The role and model that run this fix turn; absent in journals written before fix_builder existed. */
  readonly fixRole?: FixTurnRole;
  readonly provider?: string;
  readonly model?: string;
}

export interface PendingFixProgressPayload {
  readonly clientRequestId: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly worktreePath?: string;
  readonly recoveryPhase?: "initial" | "repair" | "retry";
  readonly firstThreadId?: string;
  readonly firstError?: string;
}

export interface PendingFixCompletedPayload {
  readonly stage?: FixableStage;
  readonly attempt?: number;
  readonly previousHeadSha?: string;
  readonly newHeadSha: string;
  readonly branch?: string;
  readonly clientRequestId?: string;
  readonly claims?: ReadonlyArray<string>;
  readonly gradeRunner?: RunnerDescriptor;
  /** The role, model and thread that ran the fix turn; absent in journals written before fix_builder existed. */
  readonly fixRole?: FixTurnRole;
  readonly provider?: string;
  readonly model?: string;
  readonly threadId?: string;
  readonly worktreePath?: string;
}

export interface PendingFixRecord extends PendingFixStartedPayload {
  readonly recoveryPhase?: "initial" | "repair" | "retry";
  readonly firstThreadId?: string;
  readonly firstError?: string;
  readonly lastProgressSeq?: number;
  readonly startedSeq: number;
}

export interface ReviewRoundStartedPayload {
  readonly round: number;
  readonly maxRounds?: number;
  /** R-P24: hard cap for progress-based extra rounds; absent in journals written before it (old behavior). */
  readonly hardCapRounds?: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly briefId?: string;
  readonly briefSha256?: string;
  readonly reviewContext?: PersistedReviewContext;
}

export interface ReviewRoundCompletedPayload {
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly briefId?: string;
  readonly briefSha256?: string;
  readonly verdict: "APPROVE" | "CHANGES";
  readonly findings: ReadonlyArray<ReviewerFinding>;
  readonly clientRequestId?: string;
}

export interface ReviewLoopApprovedPayload {
  readonly round: number;
  readonly headSha: string;
  readonly briefSha256: string;
  readonly clearedBySettledDismissals?: boolean;
  readonly clearedByCategoryDowngrade?: boolean;
  readonly downgradedFindingIds?: ReadonlyArray<string>;
  readonly settledFindingKeys?: ReadonlyArray<string>;
}

export interface BuilderReplyRequestedPayload {
  readonly round: number;
  readonly headSha?: string;
  readonly attempt: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
}

export interface BuilderReplyRejectedPayload {
  readonly round: number;
  readonly headSha?: string;
  readonly attempt: number;
  readonly clientRequestId?: string;
  readonly terminalStatus?: string;
  readonly errors?: ReadonlyArray<string>;
}

export interface BuilderReplyRecordedPayload {
  readonly round: number;
  readonly headSha?: string;
  readonly responses: ReadonlyArray<BuilderFindingResponse>;
}

export interface ArbiterRulingRecordedPayload {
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
}

export interface ArbiterRulingRecord extends ArbiterRulingRecordedPayload, RecordedStamp {}

export interface CategoryGeneralRuleTriggeredPayload {
  readonly category: string;
  readonly count: number;
  readonly round?: number;
  readonly attempt?: number;
  readonly headSha?: string;
}

export interface FindingCategoryDowngradedPayload extends CategoryGeneralRuleTriggeredPayload {
  readonly findingId: string;
  readonly originalSeverity: string;
  readonly downgradedSeverity: "nit";
}

export interface DowngradedFindingRecord
  extends Omit<FindingCategoryDowngradedPayload, "headSha">,
    RecordedStamp {
  readonly stage: JournalStage;
}

export interface DecisionRecordedPayload {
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
}

export interface RecordedDecisionRecord extends DecisionRecordedPayload, RecordedStamp {}

export interface ReviewFixRecord {
  readonly previousHeadSha: string;
  readonly newHeadSha: string;
  readonly proofPassed: boolean;
  readonly failureReason?: string;
  readonly reviewContext?: PersistedReviewContext;
}

export interface FixCompletedPayload extends ReviewFixRecord {
  readonly round: number;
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

export interface StageStoppedPayload {
  readonly reason: string;
  readonly roundsUsed?: number;
  readonly headSha?: string;
  readonly openFindings?: ReadonlyArray<ReviewerFinding>;
  /** Harness checkers kept for resume (live remote thread) when a key-lane stop won over the harness lane. */
  readonly pendingHarnessCheckers?: ReadonlyArray<string>;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface StageStopRecord extends StageStoppedPayload {
  readonly stage: JournalStage;
  readonly stoppedSeq: number;
  readonly stoppedAt: string;
}

export interface ReviewLoopRecord {
  readonly maxRounds?: number;
  readonly hardCapRounds?: number;
  readonly baseSha?: string;
  readonly currentHeadSha?: string;
  readonly rounds: ReadonlyArray<ReviewRoundRecord>;
  readonly approved?: Omit<ReviewLoopApprovedPayload, "settledFindingKeys">;
  readonly stopped?: StageStopRecord;
}

export interface GateReceiptsRecordedPayload {
  readonly key?: string;
  readonly headSha: string;
  readonly baseSha?: string;
  readonly receipts: ReadonlyArray<string>;
}

export interface GateReceiptsRecord extends Omit<GateReceiptsRecordedPayload, "key">, RecordedStamp {
  readonly key: string;
}

export interface PrProgressPayload {
  readonly phase: "create_dispatched" | "created" | "updated";
  readonly number?: number;
  readonly url?: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
}

export interface PullRequestProgressRecord extends PrProgressPayload {
  readonly recordedSeq: number;
}

export interface PrRecordedPayload {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly decisionsCount?: number;
}

export interface PullRequestRecord extends Omit<PrRecordedPayload, "decisionsCount">, RecordedStamp {
  readonly decisionsCount: number;
}

export interface CiCheckRecordedPayload {
  readonly attempt: number;
  readonly prNumber: number;
  readonly headSha: string;
  readonly status: "green" | "failed" | "timed_out" | "pending";
  readonly checks: ReadonlyArray<CiCheckItemRecord>;
  readonly failingChecks: ReadonlyArray<string>;
  readonly summary: string;
}

export interface CiCheckRunRecord extends CiCheckRecordedPayload, RecordedStamp {}

export interface MergeProgressPayload {
  readonly phase: "merge_dispatched" | "merge_refused";
  readonly prNumber: number;
  readonly headSha: string;
  readonly method: string;
  readonly reason?: string;
}

export interface MergeProgressRecord extends Omit<MergeProgressPayload, "reason"> {
  readonly recordedSeq: number;
}

export interface MergeRecordedPayload {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headSha: string;
  readonly mergeCommitSha: string;
  readonly method: string;
  readonly alreadyMerged?: boolean;
  readonly externalMerge?: boolean;
}

export interface MergeRecord extends Omit<MergeRecordedPayload, "alreadyMerged">, RecordedStamp {
  readonly alreadyMerged: boolean;
}

export interface ReportEmittedPayload {
  readonly status: RunStatus;
  readonly reportSha256: string;
}

export interface ReportEmittedRecord extends ReportEmittedPayload {
  readonly emittedSeq: number;
  readonly emittedAt: string;
}

export interface RunStoppedBase {
  readonly stopReason: string;
  readonly question: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly pendingRequestCount?: number;
  readonly pendingRequests?: ReadonlyArray<PendingStopRequestSummary>;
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
  readonly earliestResetAt?: string;
  /** Harness checkers kept for resume (live remote thread) when a key-lane stop won over the harness lane. */
  readonly pendingHarnessCheckers?: ReadonlyArray<string>;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface RunStoppedPayload extends RunStoppedBase {
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly reason?: string;
  readonly contractPath?: string;
  readonly unexplainedGroups?: ReadonlyArray<string>;
  readonly blockingRulings?: ReadonlyArray<unknown>;
  readonly roundsUsed?: number;
  readonly openFindings?: ReadonlyArray<ReviewerFinding>;
  readonly keyWriterA?: KeyWriterDecisionSummary;
  readonly keyWriterB?: KeyWriterDecisionSummary;
  readonly mergeState?: unknown;
  readonly failingChecks?: ReadonlyArray<string>;
  readonly failedChecks?: ReadonlyArray<unknown>;
  readonly checksLine?: string;
  readonly role?: string;
  readonly capKind?: "no_progress" | "wall_timeout";
  readonly firstCapKind?: "no_progress" | "wall_timeout";
  readonly firstAttemptOutcome?: string;
  readonly capMs?: number;
  readonly elapsedMs?: number;
  readonly firstThreadId?: string;
  readonly firstError?: string;
  readonly lastError?: string;
  readonly interruptError?: string;
  readonly cleanupError?: string;
  readonly tokenSid?: string;
  readonly tokenExpiresAt?: string;
  readonly lastAssistantMessage?: string;
  readonly projectId?: string;
  readonly checkoutDir?: string;
  readonly scannedItems?: number;
  readonly violations?: ReadonlyArray<CheckerForbiddenToolViolation>;
}

export interface RunStoppedRecord extends RunStoppedBase {
  readonly stage: JournalStage;
  readonly stoppedSeq: number;
  readonly stoppedAt: string;
}

export interface StopResumedPayload {
  readonly stopSeq: number;
  readonly stopReason: string;
  readonly checkerClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly answer?: string;
  readonly answerSha256?: string;
  readonly extraRounds?: number;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly sweepConfig?: SweepConfigRecord;
}

export interface StopResumedRecord extends StopResumedPayload, RecordedStamp {
  readonly stage: JournalStage;
  /** Set when an older journal's resume carried `--grade-*` overrides: that resume asked for a regrade, not a fix. */
  readonly legacyGradeConfig?: true;
}

export interface RunCompletedPayload {
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly mergeCommitSha?: string;
  readonly headSha?: string;
  readonly completedStages?: ReadonlyArray<JournalStage>;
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
  readonly sweepConfig?: SweepConfigRecord;
  readonly projectId?: string;
  readonly lockPath?: string;
  readonly driverCommitSha?: string;
  readonly driverTreeSha?: string;
  readonly driverDirty?: boolean;
  readonly mcpUrl?: string;
  readonly originThreadId?: string;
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
  readonly workerPid?: number;
  readonly workerStartedAt?: string;
  readonly lastSeq: number;
  readonly createdAt?: string;
  readonly completedAt?: string;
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
  readonly correctionLoop?: CorrectionLoopRecord;
  readonly reportEmitted?: ReportEmittedRecord;
  readonly stopped?: StageStopRecord;
  readonly runStopped?: RunStoppedRecord;
  readonly stopResumptions: ReadonlyArray<StopResumedRecord>;
  readonly extraLimits: Readonly<Record<string, number>>;
  readonly splitParent?: SplitParentRecord;
  readonly split?: SplitStateRecord;
  readonly routing?: RoutingStateRecord;
}

// --- Dynamic routing & crash-safe write-attempt events ---

export interface AssignmentEpochPayload {
  readonly epoch: number;
  readonly snapshotId: string;
  readonly mode: "initial" | "resolve_remaining";
  readonly reason?: string;
  readonly assignments: Readonly<Partial<Record<SlotName, RoleLockConfigV2>>>;
  readonly pinnedSlots?: ReadonlyArray<SlotName>;
  readonly reassignedSlots?: ReadonlyArray<SlotName>;
  readonly inheritedHistoricalFamilies?: Readonly<Partial<Record<SlotName, ReadonlyArray<string>>>>;
}

export interface AssignmentEpochRecord extends AssignmentEpochPayload, RecordedStamp {}

export interface DispatchReservedPayload {
  readonly reservationId: string;
  readonly epoch: number;
  readonly slot: SlotName;
  readonly clientRequestId: string;
  readonly pinReason: "in_flight" | string;
  readonly family: string;
  readonly provider: string;
  readonly model: string;
  readonly canonicalModel?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
}

export interface DispatchReservationRecord extends DispatchReservedPayload, RecordedStamp {}

export interface AttemptPreparedPayload {
  readonly attemptId: string;
  readonly slot: SlotName;
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly baseHeadSha: string;
  readonly acceptedRef: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly provider: string;
  readonly model: string;
  readonly family: string;
  readonly canonicalModel?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
  readonly rehydrated?: boolean;
}

export interface AttemptBoundPayload {
  readonly attemptId: string;
  readonly slot: SlotName;
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly worktreePath?: string;
}

export interface AttemptVerifiedPayload {
  readonly attemptId: string;
  readonly slot: SlotName;
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
  readonly baseHeadSha: string;
  readonly candidateHeadSha: string;
  readonly acceptedRef: string;
  readonly branch?: string;
  readonly requestEvidence?: Readonly<Record<string, unknown>>;
  readonly bugfixTestProof?: Readonly<Record<string, unknown>>;
  readonly servedModel?: string;
  readonly family: string;
  readonly provider: string;
  readonly model: string;
  readonly canonicalModel?: string;
}

export interface AttemptAcceptedPayload {
  readonly attemptId: string;
  readonly slot: SlotName;
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
  readonly baseHeadSha: string;
  readonly candidateHeadSha: string;
  readonly acceptedRef: string;
  readonly branch?: string;
  readonly family: string;
  readonly provider: string;
  readonly model: string;
  readonly canonicalModel?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
}

export interface AttemptQuarantinedPayload {
  readonly attemptId: string;
  readonly slot: SlotName;
  readonly epoch: number;
  readonly clientRequestId?: string;
  readonly threadId?: string;
  readonly reason: string;
  readonly errorClass: RouteErrorClass | string;
  readonly servedModel?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly family?: string;
  readonly worktreePath?: string;
}

export interface WriteAttemptRecord {
  readonly attemptId: string;
  readonly slot: SlotName;
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly status: "prepared" | "bound" | "verified" | "accepted" | "quarantined";
  readonly baseHeadSha: string;
  readonly candidateHeadSha?: string;
  readonly acceptedRef: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly provider: string;
  readonly model: string;
  readonly family: string;
  readonly canonicalModel?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
  readonly rehydrated?: boolean;
  readonly requestEvidence?: Readonly<Record<string, unknown>>;
  readonly bugfixTestProof?: Readonly<Record<string, unknown>>;
  readonly servedModel?: string;
  readonly quarantineReason?: string;
  readonly quarantineErrorClass?: string;
  readonly preparedSeq: number;
  readonly boundSeq?: number;
  readonly verifiedSeq?: number;
  readonly acceptedSeq?: number;
  readonly quarantinedSeq?: number;
}

export interface SlotHistoryEntry {
  readonly attemptId: string;
  readonly slot: SlotName;
  readonly epoch: number;
  readonly family: string;
  readonly provider: string;
  readonly model: string;
  readonly canonicalModel?: string;
  readonly candidateHeadSha?: string;
  readonly threadId?: string;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface EffectiveThreadRecord {
  readonly slot: SlotName;
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly epoch: number;
  readonly attemptId?: string;
  readonly clientRequestId: string;
  readonly provider: string;
  readonly model: string;
  readonly family: string;
  readonly canonicalModel?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
  readonly updatedSeq: number;
}

export interface RoutingStateRecord {
  readonly currentEpoch: number;
  readonly snapshotId?: string;
  readonly epochs: ReadonlyArray<AssignmentEpochRecord>;
  readonly reservations: Readonly<Record<string, DispatchReservationRecord>>;
  readonly attempts: Readonly<Record<string, WriteAttemptRecord>>;
  readonly acceptedHistory: Readonly<Partial<Record<SlotName, ReadonlyArray<SlotHistoryEntry>>>>;
  readonly effectiveThreads: Readonly<Partial<Record<SlotName, EffectiveThreadRecord>>>;
  readonly inheritedHistoricalFamilies?: Readonly<Partial<Record<SlotName, ReadonlyArray<string>>>>;
}

// --- Split stage ---

export interface SplitParentRecord {
  readonly runId: string;
  readonly partId: string;
  /** Set when the part is a behavior-preserving refactor: the only files it may change. */
  readonly refactorScope?: ReadonlyArray<string>;
  /** Accepted-attempt families inherited from the parent run for Lock v2 family-independence constraints. */
  readonly historicalFamilies?: Readonly<Partial<Record<SlotName, ReadonlyArray<string>>>>;
}

export interface SplitPartSpec {
  readonly id: string;
  readonly title: string;
  readonly request: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly kind?: "refactor";
  readonly scope?: { readonly files: ReadonlyArray<string> };
}

export interface SplitDecisionQuestion {
  readonly id: string;
  readonly question: string;
  readonly options: ReadonlyArray<string>;
}

export interface SplitProposalRecord {
  readonly parts: ReadonlyArray<SplitPartSpec>;
  readonly decisions: ReadonlyArray<SplitDecisionQuestion>;
}

export interface SplitDecisionAnswer {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
  readonly rationale: string;
  readonly parts: ReadonlyArray<string>;
}

export interface SplitProposedPayload {
  readonly proposalA: SplitProposalRecord;
  readonly proposalB: SplitProposalRecord;
  readonly modelA: string;
  readonly modelB: string;
}

export interface SplitDecidedPayload {
  /** false: both writers proposed one part, so the run continues exactly as an unsplit run. */
  readonly split: boolean;
  /** Parts in run order, with every decision's answer already written into the requests it affects. */
  readonly parts: ReadonlyArray<SplitPartSpec>;
  readonly decisions: ReadonlyArray<SplitDecisionAnswer>;
  readonly arbiterModel?: string;
}

export interface PartStartedPayload {
  readonly partId: string;
  readonly index: number;
  readonly childRunId: string;
  readonly baseSha: string;
}

export interface PartCompletedPayload {
  readonly partId: string;
  readonly childRunId: string;
  readonly mergeCommitSha?: string;
  readonly prNumber?: number;
}

export interface SplitPartRunRecord {
  readonly partId: string;
  readonly index: number;
  readonly childRunId: string;
  readonly baseSha: string;
  readonly startedSeq: number;
  readonly completedSeq?: number;
  readonly mergeCommitSha?: string;
  readonly prNumber?: number;
}

export interface SplitStateRecord {
  readonly proposed?: SplitProposedPayload;
  readonly decided?: SplitDecidedPayload;
  readonly partRuns: Readonly<Record<string, SplitPartRunRecord>>;
}

// --- Post-merge correction loop ---

export type CorrectionTriggerKind = "integrity_revert" | "repeated_category";

export interface CorrectionEvidenceItem {
  readonly runId: string;
  readonly prNumber?: number;
  readonly source: "integrity_revert" | "integrity" | "review";
  readonly category: string;
  readonly summary: string;
  readonly headSha?: string;
  readonly findingId?: string;
  readonly flagId?: string;
  readonly rule?: string;
  readonly severity?: "blocker" | "should" | "nit";
  readonly file?: string;
  readonly line?: number | null;
}

export interface CorrectionCandidate {
  readonly key: string;
  readonly trigger: CorrectionTriggerKind;
  readonly category: string;
  readonly count: number;
  readonly runIds: ReadonlyArray<string>;
  readonly prNumbers: ReadonlyArray<number>;
  readonly evidence: ReadonlyArray<CorrectionEvidenceItem>;
}

export type CorrectionCandidateAction = "pr_opened" | "already_covered" | "listed_only" | "skipped";
export type CorrectionCandidateScope = "project" | "universal" | "both" | "none";

export interface CorrectionCandidateResult {
  readonly candidate_key: string;
  readonly action: CorrectionCandidateAction;
  readonly scope: CorrectionCandidateScope;
  readonly rule_id: string | null;
  readonly pr_url: string | null;
  readonly bstack_pr_url: string | null;
  readonly reason: string;
}

export interface CorrectionCandidatesDetectedPayload {
  readonly candidates: ReadonlyArray<CorrectionCandidate>;
  readonly dedupedKeys: ReadonlyArray<string>;
  readonly cappedKeys: ReadonlyArray<string>;
  readonly scannedPriorRuns: number;
}

export type CorrectionLoopStatus = "detected" | "skipped_no_candidates" | "routed" | "failed";

export interface CorrectionLoopRecordedPayload {
  readonly status: Exclude<CorrectionLoopStatus, "detected">;
  readonly candidates: ReadonlyArray<CorrectionCandidate>;
  readonly results: ReadonlyArray<CorrectionCandidateResult>;
  readonly dedupedKeys: ReadonlyArray<string>;
  readonly cappedKeys: ReadonlyArray<string>;
  readonly scannedPriorRuns: number;
  readonly summary?: string;
  readonly error?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly skillPath?: string;
  readonly bstackRepoRoot?: string;
}

export interface CorrectionLoopRecord {
  readonly status: CorrectionLoopStatus;
  readonly candidates: ReadonlyArray<CorrectionCandidate>;
  readonly results: ReadonlyArray<CorrectionCandidateResult>;
  readonly dedupedKeys: ReadonlyArray<string>;
  readonly cappedKeys: ReadonlyArray<string>;
  readonly scannedPriorRuns: number;
  readonly summary?: string;
  readonly error?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly skillPath?: string;
  readonly bstackRepoRoot?: string;
  readonly detectedSeq?: number;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

// --- Event payload map & discriminated union ---

export interface JournalEventPayloadMap {
  readonly run_created: RunCreatedPayload;
  readonly worker_started: WorkerStartedPayload;
  readonly transition_started: TransitionStartedPayload;
  readonly transition_progress: TransitionProgressPayload;
  readonly transition_completed: TransitionCompletedPayload;
  readonly transition_failed: TransitionFailedPayload;
  readonly token_warning_recorded: TokenWarningRecordedPayload;
  readonly token_metadata_updated: TokenMetadataUpdatedPayload;
  readonly run_report_warning: RunReportWarningPayload;
  readonly checker_prepared: CheckerPreparedPayload;
  readonly checker_started: CheckerStartedPayload;
  readonly checker_progress: CheckerProgressPayload;
  readonly checker_completed: CheckerCompletedPayload;
  readonly checker_failed: CheckerFailedPayload;
  readonly checker_capped: CheckerCappedPayload;
  readonly checker_no_output_repair_requested: CheckerNoOutputRepairRequestedPayload;
  readonly checker_no_output: CheckerNoOutputPayload;
  readonly checker_transcript_scanned: CheckerTranscriptScannedPayload;
  readonly checker_cleaned_up: CheckerCleanedUpPayload;
  readonly checker_cleanup_deferred: CheckerCleanupDeferredPayload;
  readonly key_stage_decided: KeyStageDecidedPayload;
  readonly oracle_disagreements_resolved: OracleDisagreementsResolvedPayload;
  readonly build_completed: BuildCompletedPayload;
  readonly proof_recorded: ProofRecordedPayload;
  readonly grade_plan_recorded: GradePlanRecordedPayload;
  readonly grade_draw_pinned: GradeDrawPinnedPayload;
  readonly grade_recorded: GradeRecordedPayload;
  readonly sweep_recorded: SweepRecordedPayload;
  readonly integrity_recorded: IntegrityRecordedPayload;
  readonly harness_decided: HarnessDecidedPayload;
  readonly harness_recorded: HarnessRecordedPayload;
  readonly harness_variants_ruled: HarnessVariantsRuledPayload;
  readonly pending_fix_started: PendingFixStartedPayload;
  readonly pending_fix_progress: PendingFixProgressPayload;
  readonly pending_fix_completed: PendingFixCompletedPayload;
  readonly review_round_started: ReviewRoundStartedPayload;
  readonly review_round_completed: ReviewRoundCompletedPayload;
  readonly review_loop_approved: ReviewLoopApprovedPayload;
  readonly builder_reply_requested: BuilderReplyRequestedPayload;
  readonly builder_reply_rejected: BuilderReplyRejectedPayload;
  readonly builder_reply_recorded: BuilderReplyRecordedPayload;
  readonly arbiter_ruling_recorded: ArbiterRulingRecordedPayload;
  readonly category_general_rule_triggered: CategoryGeneralRuleTriggeredPayload;
  readonly finding_category_downgraded: FindingCategoryDowngradedPayload;
  readonly decision_recorded: DecisionRecordedPayload;
  readonly fix_completed: FixCompletedPayload;
  readonly gate_receipts_recorded: GateReceiptsRecordedPayload;
  readonly pr_progress: PrProgressPayload;
  readonly pr_recorded: PrRecordedPayload;
  readonly ci_check_recorded: CiCheckRecordedPayload;
  readonly merge_progress: MergeProgressPayload;
  readonly merge_recorded: MergeRecordedPayload;
  readonly correction_candidates_detected: CorrectionCandidatesDetectedPayload;
  readonly correction_loop_recorded: CorrectionLoopRecordedPayload;
  readonly report_emitted: ReportEmittedPayload;
  readonly stage_stopped: StageStoppedPayload;
  readonly run_stopped: RunStoppedPayload;
  readonly stop_resumed: StopResumedPayload;
  readonly run_completed: RunCompletedPayload;
  readonly split_proposed: SplitProposedPayload;
  readonly split_decided: SplitDecidedPayload;
  readonly part_started: PartStartedPayload;
  readonly part_completed: PartCompletedPayload;
  readonly assignment_epoch: AssignmentEpochPayload;
  readonly dispatch_reserved: DispatchReservedPayload;
  readonly attempt_prepared: AttemptPreparedPayload;
  readonly attempt_bound: AttemptBoundPayload;
  readonly attempt_verified: AttemptVerifiedPayload;
  readonly attempt_accepted: AttemptAcceptedPayload;
  readonly attempt_quarantined: AttemptQuarantinedPayload;
}

export interface JournalEntryOf<T extends JournalEventType> {
  readonly seq: number;
  readonly ts: string;
  readonly runId: string;
  readonly type: T;
  readonly stage: JournalStage;
  readonly transitionId: string;
  readonly payload: JournalEventPayloadMap[T];
}

export type JournalEntry = {
  [K in JournalEventType]: JournalEntryOf<K>;
}[JournalEventType];

export interface NewJournalEntryInput<T extends JournalEventType> {
  readonly runId: string;
  readonly type: T;
  readonly stage: JournalStage;
  readonly transitionId: string;
  readonly payload: JournalEventPayloadMap[T];
  readonly ts?: string;
}

export interface ParsedJournalFile {
  readonly entries: ReadonlyArray<JournalEntry>;
  readonly truncatedTail: boolean;
  readonly truncatedText?: string;
  readonly validByteOffset: number;
  readonly needsNewlineBeforeAppend: boolean;
}

export interface ReplayResult {
  readonly state: ReplayedRunState;
  readonly truncatedTail: boolean;
  readonly truncatedText?: string;
  readonly validByteOffset: number;
  readonly entries: ReadonlyArray<JournalEntry>;
}

export function clientRequestIdForStage(runId: string, stage: JournalStage): string {
  return `fullsend:${runId}:${stage}`;
}

export function receiptScopeKey(headSha: string, baseSha: string): string {
  return `${headSha}:${baseSha}`;
}
