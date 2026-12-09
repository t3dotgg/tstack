/**
 * Shared accumulator state, finalization, and defensive value parsers
 * for the split journal reducers.
 */

import {
  isRecord,
  omitUndefined,
  readBool,
  readEnum,
  readInt,
  readNonEmpty,
  readNonEmptyTrimmedStringArray,
  readString,
  readStringArray,
  readTrimmed,
} from "../codec.ts";
import {
  type ArbiterRulingRecord,
  type BuildRecord,
  type CheckerRunRecord,
  type CiCheckRunRecord,
  type CorrectionLoopRecord,
  type DowngradedFindingRecord,
  type EffectiveGradePlanRecord,
  type FiledIssueSummary,
  type GateReceiptsRecord,
  type GradeRunRecord,
  type InFlightTransition,
  type IntegrityRunRecord,
  type JournalEntry,
  type JournalEntryOf,
  type JournalEventType,
  type JournalStage,
  type KeyStageRecord,
  type KeyWriterDecisionSummary,
  type LockedKeySpecRecord,
  type MergeProgressRecord,
  type MergeRecord,
  type PendingFixRecord,
  type PersistedReviewContext,
  PIPELINE_STAGES,
  type PipelineMode,
  type ProofRunRecord,
  type PullRequestProgressRecord,
  type PullRequestRecord,
  type RecordedDecisionRecord,
  type ReplayedRunState,
  type ReportEmittedRecord,
  type ReviewLoopRecord,
  type ReviewRoundRecord,
  type RoutingStateRecord,
  type RunStatus,
  type RunStoppedRecord,
  type SplitParentRecord,
  type SplitStateRecord,
  type StageStopRecord,
  type StopResumedRecord,
  type SweepConfigRecord,
  type SweepRunRecord,
  type TransitionRecord,
} from "../journal_events.ts";
import {
  CATEGORY_GENERAL_RULE_THRESHOLD,
  type EntryPointSpec,
  MISSING_GENERAL_RULE_CATEGORY,
  normalizeCategorySlug,
  type PublicFixtureCase,
  type ReviewerFinding,
  type RunnerDescriptor,
  validateEntryPointSpec,
  validateRunnerDescriptor,
} from "../schemas.ts";
import type { ModelSelection } from "../t3.ts";

export type EventReducer<T extends JournalEventType = JournalEventType> = (
  ctx: ReducerContext,
  entry: JournalEntryOf<T>,
  p: Readonly<Record<string, unknown>>,
) => void;

export type EventReducerTable<K extends JournalEventType> = {
  readonly [T in K]: EventReducer<T>;
};

export interface ReducerContext {
  status: RunStatus;
  readonly pipelineMode: PipelineMode;
  currentStage: JournalStage;
  readonly completedStages: Set<JournalStage>;
  readonly stageAttempts: Map<JournalStage, number>;
  readonly stageProgress: Map<JournalStage, Record<string, unknown>>;
  readonly transitions: Record<string, TransitionRecord>;
  readonly checkers: Record<string, CheckerRunRecord>;
  inFlightTransition?: InFlightTransition;

  repoRoot?: string;
  repoSlug?: string;
  baseSha?: string;
  headSha?: string;
  branch?: string;
  baseBranch?: string;
  proofCommands?: ReadonlyArray<string>;
  sweepConfig?: SweepConfigRecord;
  projectId?: string;
  lockPath?: string;
  driverCommitSha?: string;
  driverTreeSha?: string;
  driverDirty?: boolean;
  mcpUrl?: string;
  requestPath?: string;
  requestSha256?: string;
  requestBytesLength?: number;
  bunPath?: string;
  lockSha256?: string;
  tokenSid?: string;
  tokenExpiresAt?: string;

  readonly warnings: string[];
  readonly seenWarnings: Set<string>;
  readonly recordedTokenWarningKeys: Set<string>;
  addWarning(w: unknown): void;
  recordTokenWarningKey(sid: unknown, exp: unknown): void;

  issue?: FiledIssueSummary;
  preflight?: Readonly<Record<string, unknown>>;
  workerPid?: number;
  workerStartedAt?: string;
  createdAt?: string;
  completedAt?: string;
  lastError?: string;
  keyStage?: KeyStageRecord;
  oracleResolutionsPath?: string;
  readonly oracleDisagreementResolutions: Record<string, "A" | "B">;
  build?: BuildRecord;
  readonly proofs: ProofRunRecord[];
  readonly gradePlans: Record<string, EffectiveGradePlanRecord>;
  readonly pinnedGradeDraws: Record<string, string>;
  readonly grades: GradeRunRecord[];
  readonly sweeps: SweepRunRecord[];
  readonly integrityRuns: IntegrityRunRecord[];
  pendingFix?: PendingFixRecord;
  gateReceipts?: GateReceiptsRecord;
  pr?: PullRequestRecord;
  prProgress?: PullRequestProgressRecord;
  readonly ciChecks: CiCheckRunRecord[];
  merge?: MergeRecord;
  mergeProgress?: MergeProgressRecord;
  mergeBaseUpdateCount: number;
  correctionLoop?: CorrectionLoopRecord;
  reportEmitted?: ReportEmittedRecord;
  stopped?: StageStopRecord;
  runStopped?: RunStoppedRecord;
  readonly stopResumptions: StopResumedRecord[];
  readonly extraLimits: Record<string, number>;

  reviewMaxRounds?: number;
  reviewHardCapRounds?: number;
  reviewBaseSha?: string;
  reviewCurrentHeadSha?: string;
  reviewApproved?: ReviewLoopRecord["approved"];
  reviewStopped?: StageStopRecord;
  readonly reviewRounds: Map<number, ReviewRoundRecord>;
  readonly arbiterRulings: ArbiterRulingRecord[];
  readonly decisionsMade: RecordedDecisionRecord[];
  readonly categoryFindingCounts: Record<string, number>;
  readonly generalRuleCategories: Set<string>;
  readonly downgradedFindings: DowngradedFindingRecord[];
  bumpCategoryCount(rawCategory: unknown): void;
  splitParent?: SplitParentRecord;
  originThreadId?: string;
  split?: SplitStateRecord;
  routing?: RoutingStateRecord;
}

export function createReducerContext(first: JournalEntry): ReducerContext {
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const recordedTokenWarningKeys = new Set<string>();
  const categoryFindingCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  const generalRuleCategories = new Set<string>();

  return {
    status: "running",
    pipelineMode: "full",
    currentStage: first.stage,
    completedStages: new Set<JournalStage>(),
    stageAttempts: new Map<JournalStage, number>(),
    stageProgress: new Map<JournalStage, Record<string, unknown>>(),
    transitions: {},
    checkers: {},
    warnings,
    seenWarnings,
    recordedTokenWarningKeys,
    addWarning(w: unknown): void {
      if (typeof w === "string" && w.trim().length > 0 && !seenWarnings.has(w)) {
        seenWarnings.add(w);
        warnings.push(w);
      }
    },
    recordTokenWarningKey(sid: unknown, exp: unknown): void {
      if (typeof sid === "string" && sid && typeof exp === "string" && exp) {
        recordedTokenWarningKeys.add(`${sid}:${exp}`);
      }
    },
    oracleDisagreementResolutions: {},
    proofs: [],
    gradePlans: {},
    pinnedGradeDraws: {},
    grades: [],
    sweeps: [],
    integrityRuns: [],
    ciChecks: [],
    mergeBaseUpdateCount: 0,
    stopResumptions: [],
    extraLimits: {},
    reviewRounds: new Map<number, ReviewRoundRecord>(),
    arbiterRulings: [],
    decisionsMade: [],
    categoryFindingCounts,
    generalRuleCategories,
    downgradedFindings: [],
    bumpCategoryCount(rawCategory: unknown): void {
      if (typeof rawCategory !== "string") return;
      const slug = normalizeCategorySlug(rawCategory);
      if (!slug || slug === MISSING_GENERAL_RULE_CATEGORY) return;
      const next = (categoryFindingCounts[slug] ?? 0) + 1;
      categoryFindingCounts[slug] = next;
      if (next >= CATEGORY_GENERAL_RULE_THRESHOLD) {
        generalRuleCategories.add(slug);
      }
    },
  };
}

export function finalizeReducerContext(
  ctx: ReducerContext,
  entries: ReadonlyArray<JournalEntry>,
): ReplayedRunState {
  const first = entries[0]!;
  const orderedCompleted = PIPELINE_STAGES.filter((s) => ctx.completedStages.has(s));
  const orderedReviewRounds = [...ctx.reviewRounds.values()].sort((a, b) => a.round - b.round);
  const reviewLoop: ReviewLoopRecord | undefined =
    orderedReviewRounds.length > 0 || ctx.reviewStopped !== undefined || ctx.reviewApproved !== undefined
      ? omitUndefined({
          maxRounds: ctx.reviewMaxRounds,
          hardCapRounds: ctx.reviewHardCapRounds,
          baseSha: ctx.reviewBaseSha || undefined,
          currentHeadSha: ctx.reviewCurrentHeadSha || undefined,
          rounds: orderedReviewRounds,
          approved: ctx.reviewApproved,
          stopped: ctx.reviewStopped,
        })
      : undefined;

  const settledDismissals = ctx.arbiterRulings.filter(
    (r) => r.outcome === "dismissed" || r.outcome === "decided_for_builder",
  );

  // Surface deferred checker cleanup warnings strictly from records whose cleanup is still pending.
  for (const rec of Object.values(ctx.checkers)) {
    if (!rec.cleanedUp && rec.cleanupDeferredError) {
      const target = rec.projectId
        ? `project=${rec.projectId}`
        : rec.checkoutDir
          ? `checkout=${rec.checkoutDir}`
          : rec.clientRequestId;
      ctx.addWarning(
        `Deferred checker cleanup for ${rec.clientRequestId} (${target}): ${rec.cleanupDeferredError}; will retry on next authenticated run.`,
      );
    }
  }

  return {
    runId: first.runId,
    status: ctx.status,
    pipelineMode: ctx.pipelineMode,
    currentStage: ctx.currentStage,
    completedStages: orderedCompleted,
    repoRoot: ctx.repoRoot,
    repoSlug: ctx.repoSlug,
    baseSha: ctx.baseSha,
    ...(ctx.headSha ? { headSha: ctx.headSha } : {}),
    ...(ctx.branch ? { branch: ctx.branch } : {}),
    ...(ctx.baseBranch ? { baseBranch: ctx.baseBranch } : {}),
    ...(ctx.proofCommands ? { proofCommands: ctx.proofCommands } : {}),
    ...(ctx.sweepConfig ? { sweepConfig: ctx.sweepConfig } : {}),
    projectId: ctx.projectId,
    lockPath: ctx.lockPath,
    ...(ctx.driverCommitSha ? { driverCommitSha: ctx.driverCommitSha } : {}),
    ...(ctx.driverTreeSha ? { driverTreeSha: ctx.driverTreeSha } : {}),
    ...(ctx.driverDirty ? { driverDirty: ctx.driverDirty } : {}),
    mcpUrl: ctx.mcpUrl,
    requestPath: ctx.requestPath,
    requestSha256: ctx.requestSha256,
    requestBytesLength: ctx.requestBytesLength,
    bunPath: ctx.bunPath,
    lockSha256: ctx.lockSha256,
    ...(ctx.tokenSid ? { tokenSid: ctx.tokenSid } : {}),
    ...(ctx.tokenExpiresAt ? { tokenExpiresAt: ctx.tokenExpiresAt } : {}),
    warnings: ctx.warnings,
    recordedTokenWarningKeys: [...ctx.recordedTokenWarningKeys],
    ...(!ctx.completedStages.has("issue") && ctx.stageProgress.get("issue")
      ? { lastIssueProgress: { ...ctx.stageProgress.get("issue")! } }
      : {}),
    issue: ctx.issue,
    preflight: ctx.preflight,
    workerPid: ctx.workerPid,
    workerStartedAt: ctx.workerStartedAt,
    lastSeq: entries.at(-1)!.seq,
    createdAt: ctx.createdAt,
    completedAt: ctx.completedAt,
    lastError: ctx.lastError,
    inFlightTransition: ctx.inFlightTransition,
    transitions: ctx.transitions,
    checkers: ctx.checkers,
    ...(ctx.keyStage ? { keyStage: ctx.keyStage } : {}),
    ...(ctx.oracleResolutionsPath ? { oracleResolutionsPath: ctx.oracleResolutionsPath } : {}),
    ...(Object.keys(ctx.oracleDisagreementResolutions).length > 0
      ? { oracleDisagreementResolutions: { ...ctx.oracleDisagreementResolutions } }
      : {}),
    ...(ctx.build ? { build: ctx.build } : {}),
    proofs: ctx.proofs,
    ...(Object.keys(ctx.gradePlans).length > 0 ? { gradePlans: ctx.gradePlans } : {}),
    ...(Object.keys(ctx.pinnedGradeDraws).length > 0 ? { pinnedGradeDraws: { ...ctx.pinnedGradeDraws } } : {}),
    grades: ctx.grades,
    sweeps: ctx.sweeps,
    integrityRuns: ctx.integrityRuns,
    ...(ctx.pendingFix ? { pendingFix: ctx.pendingFix } : {}),
    ...(reviewLoop ? { reviewLoop } : {}),
    arbiterRulings: ctx.arbiterRulings,
    settledDismissals,
    decisionsMade: ctx.decisionsMade,
    categoryFindingCounts: ctx.categoryFindingCounts,
    generalRuleCategories: [...ctx.generalRuleCategories].sort(),
    downgradedFindings: ctx.downgradedFindings,
    ...(ctx.gateReceipts ? { gateReceipts: ctx.gateReceipts } : {}),
    ...(ctx.pr ? { pr: ctx.pr } : {}),
    ...(ctx.prProgress ? { prProgress: ctx.prProgress } : {}),
    ciChecks: ctx.ciChecks,
    ...(ctx.merge ? { merge: ctx.merge } : {}),
    ...(ctx.mergeProgress ? { mergeProgress: ctx.mergeProgress } : {}),
    ...(ctx.mergeBaseUpdateCount > 0 ? { mergeBaseUpdateCount: ctx.mergeBaseUpdateCount } : {}),
    ...(ctx.correctionLoop ? { correctionLoop: ctx.correctionLoop } : {}),
    ...(ctx.reportEmitted ? { reportEmitted: ctx.reportEmitted } : {}),
    ...(ctx.stopped ? { stopped: ctx.stopped } : {}),
    ...(ctx.runStopped ? { runStopped: ctx.runStopped } : {}),
    stopResumptions: ctx.stopResumptions,
    extraLimits: ctx.extraLimits,
    ...(ctx.splitParent ? { splitParent: ctx.splitParent } : {}),
    ...(ctx.originThreadId ? { originThreadId: ctx.originThreadId } : {}),
    ...(ctx.split ? { split: ctx.split } : {}),
    ...(ctx.routing ? { routing: ctx.routing } : {}),
  };
}

// --- Shared defensive parsers for journaled sub-records ---

const GRADE_MODES = ["oracle-grade", "old-code-grade"] as const;

export function parseStoredModelSelection(raw: unknown): ModelSelection | undefined {
  if (!isRecord(raw)) return undefined;
  const provider = readString(raw.provider);
  const model = readString(raw.model);
  if (provider === undefined || model === undefined) return undefined;
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  if (Array.isArray(raw.options)) {
    for (const opt of raw.options) {
      if (isRecord(opt) && typeof opt.id === "string" && (typeof opt.value === "string" || typeof opt.value === "boolean")) {
        options.push({ id: opt.id, value: opt.value });
      }
    }
  }
  return {
    provider,
    model,
    ...(options.length > 0 ? { options } : {}),
  };
}

export function parseStoredRunnerDescriptor(raw: unknown): RunnerDescriptor | undefined {
  if (raw === undefined || raw === null) return undefined;
  const errors: string[] = [];
  const parsed = validateRunnerDescriptor(raw, "runner", errors);
  return errors.length === 0 && parsed !== null ? parsed : undefined;
}

export function parseStoredEntryPoint(raw: unknown): EntryPointSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  const errors: string[] = [];
  const parsed = validateEntryPointSpec(raw, "entryPoint", errors);
  return errors.length === 0 && parsed !== null ? parsed : undefined;
}

export function parseStoredPublicFixtures(raw: unknown): PublicFixtureCase[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PublicFixtureCase[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return undefined;
    const layer = readTrimmed(item.layer);
    const rule = readTrimmed(item.rule);
    if (!layer || !rule || !("input" in item)) return undefined;
    out.push({ layer, rule, input: item.input });
  }
  return out;
}

export function parseOracleResolutionMap(raw: unknown): Record<string, "A" | "B"> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, "A" | "B"> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const id = k.trim();
    if (!id || (v !== "A" && v !== "B")) return undefined;
    out[id] = v;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

export function parseLockedKeySpec(raw: unknown): LockedKeySpecRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const gradeMode = readEnum(raw.gradeMode, GRADE_MODES);
  const entryPoint = parseStoredEntryPoint(raw.entryPoint);
  const rules = readNonEmptyTrimmedStringArray(raw.rules);
  const publicFixtures = parseStoredPublicFixtures(raw.publicFixtures);
  if (!gradeMode || !entryPoint || !rules || !publicFixtures || publicFixtures.length === 0) {
    return undefined;
  }
  const oracleFiles = readNonEmptyTrimmedStringArray(raw.oracleFiles);
  return omitUndefined({
    gradeMode,
    entryPoint,
    rules,
    publicFixtures,
    baseRunner: parseStoredRunnerDescriptor(raw.baseRunner),
    inputGenCommand: readTrimmed(raw.inputGenCommand),
    oracleFiles: oracleFiles && oracleFiles.length > 0 ? oracleFiles : undefined,
    resolutionsPath: readTrimmed(raw.resolutionsPath),
    oracleResolutions: parseOracleResolutionMap(raw.oracleResolutions),
    arbitrated: readBool(raw.arbitrated),
    arbitrationReason: readTrimmed(raw.arbitrationReason),
  });
}

export function parseKeyWriterSummary(
  raw: unknown,
  expectedRole: "key_writer_a" | "key_writer_b",
): KeyWriterDecisionSummary | undefined {
  if (!isRecord(raw) || raw.role !== expectedRole) return undefined;
  const family = readString(raw.family);
  const provider = readString(raw.provider);
  const model = readString(raw.model);
  const briefId = readString(raw.briefId);
  const briefSha256 = readString(raw.briefSha256);
  const status = readEnum(raw.status, ["contract", "no_contract"] as const);
  const oracleCommand = raw.oracleCommand === null ? null : readString(raw.oracleCommand);
  const rules = readStringArray(raw.rules);
  const reason = readString(raw.reason);
  if (
    family === undefined ||
    provider === undefined ||
    model === undefined ||
    briefId === undefined ||
    briefSha256 === undefined ||
    status === undefined ||
    oracleCommand === undefined ||
    rules === undefined ||
    reason === undefined
  ) {
    return undefined;
  }
  return omitUndefined({
    role: expectedRole,
    family,
    provider,
    model,
    briefId,
    briefSha256,
    status,
    oracleCommand,
    rules,
    reason,
    gradeMode: readEnum(raw.gradeMode, GRADE_MODES),
    entryPoint: parseStoredEntryPoint(raw.entryPoint),
    baseRunner: parseStoredRunnerDescriptor(raw.baseRunner),
    publicFixtures: parseStoredPublicFixtures(raw.publicFixtures),
  });
}

export function parsePersistedReviewContext(raw: unknown): PersistedReviewContext | undefined {
  if (!isRecord(raw)) return undefined;
  const builderClaims =
    readString(raw.builderClaims) ?? readStringArray(raw.builderClaims);
  return omitUndefined({
    diffCommand: readString(raw.diffCommand),
    proofSummary: readString(raw.proofSummary),
    sweepGroups: readStringArray(raw.sweepGroups),
    integrityRulings: readStringArray(raw.integrityRulings),
    builderClaims,
    extraInstructions: readString(raw.extraInstructions),
  });
}

export function parseReviewerFinding(raw: unknown): ReviewerFinding | undefined {
  if (!isRecord(raw)) return undefined;
  const id = readString(raw.id);
  const severity = readEnum(raw.severity, ["blocker", "should", "nit"] as const);
  const file = readString(raw.file);
  const line = raw.line === null ? null : readInt(raw.line, 1);
  const summary = readString(raw.summary);
  const claimChallenged = raw.claim_challenged === null ? null : readString(raw.claim_challenged);
  if (
    !id?.trim() ||
    !severity ||
    !file?.trim() ||
    line === undefined ||
    !summary?.trim() ||
    claimChallenged === undefined
  ) {
    return undefined;
  }
  const normalizedCategory = typeof raw.category === "string" ? normalizeCategorySlug(raw.category) : "";
  return {
    id,
    severity,
    category: normalizedCategory || "uncategorized",
    file,
    line,
    summary,
    claim_challenged: claimChallenged,
    ...(typeof raw.in_scope === "boolean" ? { in_scope: raw.in_scope } : {}),
  };
}

export function parseSweepConfig(raw: unknown, trimStrings: boolean): SweepConfigRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const dir = trimStrings ? readTrimmed(raw.dir) : readNonEmpty(raw.dir);
  const newCmd = trimStrings ? readTrimmed(raw.newCmd) : readNonEmpty(raw.newCmd);
  return dir && newCmd ? { dir, newCmd } : undefined;
}
