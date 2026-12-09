/**
 * Shared stage interface and explicit context passed to every pipeline stage.
 *
 * Replaces closed-over `runPipeline` locals so each stage lives in its own
 * focused module under `pipeline_stages/` and `runPipeline` stays ~150 lines.
 */

import { existsSync } from "node:fs";
import type { IssueFiler } from "../issue.ts";
import type { LockFile } from "../lock.ts";
import type {
  JournalEventPayloadMap,
  JournalEventType,
  JournalStage,
  PendingFixRecord,
  ReplayedRunState,
  RunPaths,
  RunStoppedPayload,
  RunStoppedRecord,
} from "../journal.ts";
import type {
  BuildRunner,
  GateRecorder,
  IntegrityScanner,
  PipelineCheckpoint,
  PipelineFixRunner,
  PipelineOptions,
  ProofRunner,
  PushBranchRunner,
  SweepRunner,
} from "../pipeline.ts";
import type { DriverOptions } from "../driver.ts";
import type { fetchOriginBaseBranch, MergeMethod, MergeRunner, PrClient, PullRequestInfo } from "../pr.ts";
import type { CorrectionRunner } from "./correction.ts";
import type { PreflightResult } from "../preflight.ts";
import type { ReviewerFinding } from "../schemas.ts";
import type { McpToolCaller } from "../t3.ts";

export class ReviewFixVerificationStoppedError extends Error {
  constructor(readonly stoppedState: ReplayedRunState) {
    super("Verification stopped during review fix.");
    this.name = "ReviewFixVerificationStoppedError";
  }
}

export class CheckpointCrashError extends Error {
  constructor(readonly point: PipelineCheckpoint, readonly causeError: unknown) {
    super(`Test checkpoint '${point}' threw: ${causeError instanceof Error ? causeError.message : String(causeError)}`);
    this.name = "CheckpointCrashError";
  }
}

export function hasPendingCappedCleanup(state: ReplayedRunState): boolean {
  return Object.values(state.checkers).some(
    (c) => c.status === "capped" && !c.cleanedUp && (!c.interrupted || Boolean(c.projectId || c.checkoutDir)),
  );
}

export function isReviewRoundPendingFix(pf: PendingFixRecord): boolean {
  return pf.stage === "review" && pf.clientRequestId.includes(":fix:review:round-");
}

export function certifiedReviewBaseSha(state: ReplayedRunState, fallbackBaseSha: string): string {
  const approved = state.reviewLoop?.approved;
  const approvedRound = approved ? state.reviewLoop?.rounds.find((r) => r.round === approved.round) : undefined;
  return approvedRound?.baseSha ?? state.reviewLoop?.baseSha ?? fallbackBaseSha;
}

/**
 * Returns the builder's isolated git worktree when recorded and still present on disk,
 * falling back to `state.repoRoot` for older/shared-checkout runs.
 */
export function resolveBuilderCheckoutDir(state: Pick<ReplayedRunState, "repoRoot" | "build">): string {
  const wt = state.build?.worktreePath;
  if (wt && existsSync(wt)) return wt;
  return state.repoRoot!;
}

export interface DurableFixParams {
  readonly stage: PendingFixRecord["stage"];
  readonly attempt: number;
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseShaOverride?: string;
  readonly feedback: string;
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly findings?: ReadonlyArray<ReviewerFinding>;
  readonly failingChecks?: ReadonlyArray<string>;
  readonly clientRequestIdOverride?: string;
  readonly allowUnchangedHeadReturn?: boolean;
  readonly existingPending?: PendingFixRecord;
  /** Run this fix turn on the lock's fix_builder role when the lock has one (review round FIX_BUILDER_FROM_ROUND on). */
  readonly useFixBuilder?: boolean;
}

export type CycleOutcome =
  | { readonly ok: true; readonly headSha: string; readonly claims?: ReadonlyArray<string> }
  | { readonly ok: false; readonly stoppedState: ReplayedRunState };

export interface PipelineContext {
  readonly runId: string;
  readonly opts: PipelineOptions;
  readonly env: Record<string, string | undefined>;
  readonly lockedRepo: boolean;
  readonly stateDir: string;
  readonly runPaths: RunPaths;
  readonly issueFiler: IssueFiler;
  readonly prClient: PrClient;
  readonly mergeRunner: MergeRunner;
  readonly pushBranch: PushBranchRunner;
  readonly buildRunner: BuildRunner;
  readonly fixRunner: PipelineFixRunner;
  readonly proofRunner: ProofRunner;
  readonly sweepRunner: SweepRunner;
  readonly integrityScanner: IntegrityScanner;
  readonly effectiveGateRecorder?: GateRecorder;
  readonly correctionRunner?: CorrectionRunner;
  readonly fetchBase: typeof fetchOriginBaseBranch;
  readonly cliLockPath: string;
  readonly driverOpts: DriverOptions;
  readonly warnWindowMs: number;
  readonly ciPollIntervalMs: number;
  readonly ciTimeoutMs: number;
  readonly emptyChecksGraceMs: number;
  readonly clockNow: () => number;
  readonly sleepMs: (ms: number) => Promise<void>;
  readonly mergeMethod: MergeMethod;
  readonly maxProofFixRounds: number;
  readonly maxGradeFixRounds: number;
  readonly maxSweepFixRounds: number;
  readonly maxIntegrityFixRounds: number;
  readonly maxCiFixRounds: number;
  readonly effectiveProofCommands: ReadonlyArray<string>;
  readonly priorStoppedBeforeResume?: RunStoppedRecord;

  // Mutable cross-stage run progress
  baseBranch: string;
  headSha: string;
  branch: string;
  claims?: ReadonlyArray<string>;
  prInfo?: PullRequestInfo;
  setCachedPreflight: (pf: PreflightResult) => void;

  // Shared pipeline operations
  state(): ReplayedRunState;
  append<T extends JournalEventType>(type: T, stage: JournalStage, transitionId: string, payload: JournalEventPayloadMap[T]): void;
  checkpoint(point: PipelineCheckpoint): Promise<void>;
  emitReportMarker(status: ReplayedRunState["status"]): void;
  stopRun(stage: JournalStage, stopReason: string, question: string, extra?: Partial<Omit<RunStoppedPayload, "stopReason" | "question">>): ReplayedRunState;
  stopCycle(stage: JournalStage, stopReason: string, question: string, extra?: Partial<Omit<RunStoppedPayload, "stopReason" | "question">>): { readonly ok: false; readonly stoppedState: ReplayedRunState };
  ensureMcp(stage: JournalStage): Promise<{ client: McpToolCaller; preflight: PreflightResult; baseLock?: LockFile }>;
  verifyPinnedLockOnDisk(currentState: ReplayedRunState): void;
  inStage<T>(stage: JournalStage, fn: () => Promise<T>): Promise<T>;
  executeDurableFix(params: DurableFixParams): Promise<{ readonly newHeadSha: string; readonly claims?: ReadonlyArray<string>; readonly unchanged?: boolean }>;
  runVerificationCycle(initialHeadSha: string, branch: string, baseBranch: string, initialClaims: ReadonlyArray<string> | undefined): Promise<CycleOutcome>;
  runReviewForHead(targetHeadSha: string, branch: string, baseBranch: string, currentClaims: ReadonlyArray<string> | undefined): Promise<CycleOutcome>;
  runPrStage(headSha: string, branch: string, baseBranch: string): Promise<PullRequestInfo>;
}

export interface PipelineStage {
  readonly id: string;
  run(ctx: PipelineContext): Promise<ReplayedRunState | undefined>;
}
