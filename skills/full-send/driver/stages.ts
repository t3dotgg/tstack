import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  assertThirdFamilyArbiter,
  computeFindingKey,
  filterSettledDismissals,
  findUpheldRulingOnHead,
  formatDecisionMadeForYou,
  formatSettledDismissalForBrief,
  isVerifiedSettledDismissal,
  resolveDisputesWithArbiter,
  UpheldBlockerRedisputeError,
} from "./arbiter.ts";
import { assembleBrief, verifyBriefIntegrity } from "./brief.ts";
import { runChecker } from "./checker.ts";
import {
  appendNextJournalEntry,
  type ArbiterRulingRecord,
  type KeyStageDecision,
  type KeyStageRecord,
  type KeyWriterDecisionSummary,
  parseJournalFile,
  type PersistedReviewContext,
  type RecordedDecisionRecord,
  repairJournalTail,
  replayJournal,
  type ReplayedRunState,
  type ReviewRoundRecord,
} from "./journal.ts";
import { DEFAULT_REVIEWER_MAX_ROUNDS, inferModelFamily, type LockFile } from "./lock.ts";
import {
  type BuilderFindingResponse,
  type BuilderReplyOutput,
  BuilderReplyValidationError,
  FULL_SHA_RE,
  getBuilderReplyOutputSchema,
  type ReviewerFinding,
  type ReviewerOutput,
  validateBuilderReply,
  validateCheckerOutput,
} from "./schemas.ts";
import { type McpToolCaller, type OrchestratorCapabilities, waitWithStallDetection } from "./t3.ts";

export const DEFAULT_REVIEW_MAX_ROUNDS = DEFAULT_REVIEWER_MAX_ROUNDS;

export interface RunKeyStageParams {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly baseSha: string;
  readonly expectedRequestSha256: string;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  /**
   * Intentionally ignored by Design §3 & §4: answer-key writers receive zero builder claims
   * and a builder can never request or trigger an answer-key skip.
   */
  readonly builderClaims?: string | ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly runtimeMode?: "approval-required" | "auto";
}

export interface KeyOracleSpec {
  readonly role: "key_writer_a" | "key_writer_b";
  readonly family: string;
  readonly oracleCommand: string;
  readonly rules: ReadonlyArray<string>;
  readonly reason: string;
}

export type RunKeyStageResult =
  | {
      readonly status: "skipped_no_contract";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly replayed: boolean;
    }
  | {
      readonly status: "contract_required";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly oracles: ReadonlyArray<KeyOracleSpec>;
      readonly replayed: boolean;
    }
  | {
      readonly status: "key_writer_disagreement";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly replayed: boolean;
    };

export interface ReviewRoundContext {
  readonly diffCommand?: string;
  readonly proofSummary?: string;
  readonly sweepGroups?: ReadonlyArray<string>;
  readonly integrityRulings?: ReadonlyArray<string>;
  readonly builderClaims?: string | ReadonlyArray<string>;
  readonly extraInstructions?: string;
}

export interface BuilderReplyRequestContext {
  readonly runId: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly briefSha256: string;
  readonly outputSchema: Record<string, unknown>;
}

export type BuilderReplyProvider = (ctx: BuilderReplyRequestContext) => Promise<unknown> | unknown;

export interface DisputedBlocker {
  readonly finding: ReviewerFinding;
  readonly response: BuilderFindingResponse;
}

export interface DisputeContext {
  readonly runId: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly briefSha256: string;
  readonly disputedBlockers: ReadonlyArray<DisputedBlocker>;
  readonly responses: ReadonlyArray<BuilderFindingResponse>;
}

export type DisputeHandlerResult =
  | { readonly action: "fix"; readonly fixFindingIds?: ReadonlyArray<string> }
  | { readonly action: "stop"; readonly reason: string; readonly details?: Readonly<Record<string, unknown>> };

export type DisputeHandler = (ctx: DisputeContext) => Promise<DisputeHandlerResult> | DisputeHandlerResult;

export interface FixContext {
  readonly runId: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly responses: ReadonlyArray<BuilderFindingResponse>;
  readonly disputeResolution?: DisputeHandlerResult;
}

export interface FixResult extends ReviewRoundContext {
  readonly proofPassed: boolean;
  readonly headSha?: string;
  readonly failureReason?: string;
}

export type FixHandler = (ctx: FixContext) => Promise<FixResult> | FixResult;

export interface RunReviewLoopParams extends ReviewRoundContext {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly expectedRequestSha256: string;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly builderThreadId?: string;
  readonly requestBuilderReply?: BuilderReplyProvider;
  readonly onFix?: FixHandler;
  readonly onDispute?: DisputeHandler;
  readonly enableArbiter?: boolean;
  readonly getRoundContext?: (info: {
    readonly round: number;
    readonly headSha: string;
  }) => Promise<ReviewRoundContext | undefined> | ReviewRoundContext | undefined;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly runtimeMode?: "approval-required" | "auto";
}

export type RunReviewLoopResult =
  | {
      readonly status: "approved";
      readonly roundsUsed: number;
      readonly headSha: string;
      readonly reviewOutput: ReviewerOutput;
      readonly briefSha256: string;
      readonly settledFindings?: ReadonlyArray<ReviewerFinding>;
      readonly decisionsMade?: ReadonlyArray<RecordedDecisionRecord>;
      readonly replayed: boolean;
    }
  | {
      readonly status: "dispute_required";
      readonly round: number;
      readonly headSha: string;
      readonly reviewOutput: ReviewerOutput;
      readonly briefSha256: string;
      readonly disputedBlockers: ReadonlyArray<DisputedBlocker>;
      readonly responses: ReadonlyArray<BuilderFindingResponse>;
    }
  | {
      readonly status: "stopped";
      readonly reason: string;
      readonly roundsUsed: number;
      readonly headSha: string;
      readonly openFindings: ReadonlyArray<ReviewerFinding>;
      readonly details?: Readonly<Record<string, unknown>>;
      readonly decisionsMade?: ReadonlyArray<RecordedDecisionRecord>;
      readonly replayed: boolean;
    };

export class BuilderReplyTerminalError extends Error {
  readonly threadId: string;
  readonly status: string;

  constructor(threadId: string, status: string) {
    super(`Builder reply thread '${threadId}' ended with terminal status '${status}'.`);
    this.name = "BuilderReplyTerminalError";
    this.threadId = threadId;
    this.status = status;
  }
}

const TERMINAL_FAILED_RUN_STATUSES = new Set(["failed", "cancelled", "interrupted", "rolled_back", "error"]);

export interface RequestBuilderReplyViaT3Params {
  readonly client: McpToolCaller;
  readonly threadId: string;
  readonly runId: string;
  readonly round: number;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly attempt?: number;
  readonly clientRequestId?: string;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
}

function readJournalStateIfPresent(journalPath: string): ReplayedRunState | undefined {
  if (!existsSync(journalPath)) return undefined;
  repairJournalTail(journalPath);
  const parsed = parseJournalFile(journalPath);
  if (parsed.entries.length === 0) return undefined;
  return replayJournal(journalPath).state;
}

function assertRoleFamilyConsistent(roleName: string, model: string, family: string): void {
  const inferred = inferModelFamily(model);
  if (inferred !== null && inferred !== family) {
    throw new Error(
      `Role '${roleName}' declares family '${family}' but model '${model}' belongs to '${inferred}'.`,
    );
  }
}

function assertCrossFamilyKeyWriters(lock: LockFile): void {
  const writerA = lock.roles.key_writer_a;
  const writerB = lock.roles.key_writer_b;
  if (!writerA || !writerB) {
    throw new Error("Lock file must define both 'key_writer_a' and 'key_writer_b'.");
  }
  assertRoleFamilyConsistent("key_writer_a", writerA.model, writerA.family);
  assertRoleFamilyConsistent("key_writer_b", writerB.model, writerB.family);
  if (writerA.family === writerB.family) {
    throw new Error(
      `Cross-family violation: key_writer_a and key_writer_b share family '${writerA.family}'.`,
    );
  }
}

function assertCrossFamilyReviewerAndBuilder(lock: LockFile): void {
  const reviewer = lock.roles.reviewer;
  const builder = lock.roles.builder;
  if (!reviewer || !builder) {
    throw new Error("Lock file must define both 'reviewer' and 'builder'.");
  }
  assertRoleFamilyConsistent("reviewer", reviewer.model, reviewer.family);
  assertRoleFamilyConsistent("builder", builder.model, builder.family);
  if (reviewer.family === builder.family) {
    throw new Error(`Cross-family violation: reviewer and builder share family '${reviewer.family}'.`);
  }
}

function resolveReviewerMaxRounds(lock: LockFile): number {
  const raw = (lock.roles.reviewer as { maxRounds?: unknown } | undefined)?.maxRounds;
  if (raw === undefined) return DEFAULT_REVIEW_MAX_ROUNDS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`Invalid reviewer maxRounds '${String(raw)}' (expected integer >= 1).`);
  }
  return raw;
}

function decideKeyStage(
  statusA: "contract" | "no_contract",
  statusB: "contract" | "no_contract",
): KeyStageDecision {
  if (statusA === "no_contract" && statusB === "no_contract") {
    return "skipped_no_contract";
  }
  if (statusA === "contract" && statusB === "contract") {
    return "contract_required";
  }
  return "key_writer_disagreement";
}

function buildKeyStageResult(
  decision: KeyStageDecision,
  baseSha: string,
  requestSha256: string,
  keyWriterA: KeyWriterDecisionSummary,
  keyWriterB: KeyWriterDecisionSummary,
  replayed: boolean,
): RunKeyStageResult {
  if (decision === "skipped_no_contract") {
    return { status: "skipped_no_contract", baseSha, requestSha256, keyWriterA, keyWriterB, replayed };
  }
  if (decision === "contract_required") {
    if (!keyWriterA.oracleCommand || !keyWriterB.oracleCommand) {
      throw new Error("Contract-required key stage decision is missing an oracle command.");
    }
    return {
      status: "contract_required",
      baseSha,
      requestSha256,
      keyWriterA,
      keyWriterB,
      oracles: [
        {
          role: "key_writer_a",
          family: keyWriterA.family,
          oracleCommand: keyWriterA.oracleCommand,
          rules: keyWriterA.rules,
          reason: keyWriterA.reason,
        },
        {
          role: "key_writer_b",
          family: keyWriterB.family,
          oracleCommand: keyWriterB.oracleCommand,
          rules: keyWriterB.rules,
          reason: keyWriterB.reason,
        },
      ],
      replayed,
    };
  }
  return { status: "key_writer_disagreement", baseSha, requestSha256, keyWriterA, keyWriterB, replayed };
}

function assertReplayedKeyStageValid(
  record: KeyStageRecord,
  params: RunKeyStageParams,
): void {
  if (record.baseSha !== params.baseSha || record.requestSha256 !== params.expectedRequestSha256) {
    throw new Error(
      `Journaled key_stage_decided disagrees with requested run (baseSha=${record.baseSha}/${params.baseSha}, requestSha256=${record.requestSha256}/${params.expectedRequestSha256}).`,
    );
  }
  const lockA = params.lock.roles.key_writer_a;
  const lockB = params.lock.roles.key_writer_b;
  if (
    record.keyWriterA.family !== lockA.family ||
    record.keyWriterA.provider !== lockA.provider ||
    record.keyWriterA.model !== lockA.model ||
    record.keyWriterB.family !== lockB.family ||
    record.keyWriterB.provider !== lockB.provider ||
    record.keyWriterB.model !== lockB.model
  ) {
    throw new Error("Journaled key_stage_decided writer models/families disagree with lock file.");
  }
  if (record.keyWriterA.family === record.keyWriterB.family) {
    throw new Error(
      `Journaled key_stage_decided violates cross-family rule (both '${record.keyWriterA.family}').`,
    );
  }
  const expectedDecision = decideKeyStage(record.keyWriterA.status, record.keyWriterB.status);
  if (record.decision !== expectedDecision) {
    throw new Error(
      `Journaled key_stage_decided decision '${record.decision}' disagrees with writer statuses (${record.keyWriterA.status}/${record.keyWriterB.status} -> '${expectedDecision}').`,
    );
  }
}

async function runOneKeyWriter(
  role: "key_writer_a" | "key_writer_b",
  params: RunKeyStageParams,
  requestPath: string,
  journalPath: string,
): Promise<KeyWriterDecisionSummary> {
  // Design §3 & §4: builder claims / skip requests are NEVER forwarded to key writers and NEVER skip this stage.
  const briefId = `${role.replaceAll("_", "-")}-${params.baseSha.slice(0, 12)}`;
  const brief = assembleBrief({
    runDir: params.runDir,
    requestPath,
    expectedRequestSha256: params.expectedRequestSha256,
    role,
    briefId,
    baseSha: params.baseSha,
  });
  const checked = await runChecker({
    runId: params.runId,
    runDir: params.runDir,
    requestPath,
    journalPath,
    repoRoot: params.repoRoot,
    workRoot: params.workRoot,
    role,
    commitSha: params.baseSha,
    baseSha: params.baseSha,
    brief: {
      briefId: brief.briefId,
      briefPath: brief.briefPath,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256,
    },
    lock: params.lock,
    capabilities: params.capabilities,
    client: params.client,
    clientRequestId: `fullsend:${params.runId}:key:${role}:${params.baseSha}`,
    timeoutMs: params.timeoutMs,
    waitPollTimeoutMs: params.waitPollTimeoutMs,
    runtimeMode: params.runtimeMode,
  });
  return {
    role,
    family: params.lock.roles[role].family,
    provider: checked.provider,
    model: checked.model,
    briefId: brief.briefId,
    briefSha256: brief.briefSha256,
    status: checked.output.status,
    oracleCommand: checked.output.oracle_command,
    rules: checked.output.rules,
    reason: checked.output.reason,
  };
}

export async function runKeyStage(params: RunKeyStageParams): Promise<RunKeyStageResult> {
  if (!FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex commit SHA).`);
  }
  assertCrossFamilyKeyWriters(params.lock);

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");

  const replayed = readJournalStateIfPresent(journalPath);
  if (replayed?.keyStage) {
    assertReplayedKeyStageValid(replayed.keyStage, params);
    return buildKeyStageResult(
      replayed.keyStage.decision,
      replayed.keyStage.baseSha,
      replayed.keyStage.requestSha256,
      replayed.keyStage.keyWriterA,
      replayed.keyStage.keyWriterB,
      true,
    );
  }

  const keyWriterA = await runOneKeyWriter("key_writer_a", params, requestPath, journalPath);
  const keyWriterB = await runOneKeyWriter("key_writer_b", params, requestPath, journalPath);
  const decision = decideKeyStage(keyWriterA.status, keyWriterB.status);

  appendNextJournalEntry(journalPath, {
    runId: params.runId,
    type: "key_stage_decided",
    stage: "key",
    transitionId: `${params.runId}:key:decided`,
    payload: {
      decision,
      baseSha: params.baseSha,
      requestSha256: params.expectedRequestSha256,
      keyWriterA,
      keyWriterB,
    },
  });

  return buildKeyStageResult(decision, params.baseSha, params.expectedRequestSha256, keyWriterA, keyWriterB, false);
}

function formatBuilderReplyPrompt(round: number, headSha: string, reviewOutput: ReviewerOutput): string {
  const lines = [
    `## Review Round ${round} Findings (head \`${headSha}\`)`,
    "",
    "Respond to every finding below using `t3_submit_output` matching the required JSON schema:",
    "- For `blocker` findings: `action` MUST be `\"fix\"` or `\"dispute\"` (with a non-empty `reason`). Declining a blocker is forbidden.",
    "- For `should` and `nit` findings: `action` may be `\"fix\"`, `\"dispute\"`, or `\"decline\"` (dispute/decline require a non-empty `reason`).",
    "- Include every finding ID exactly once.",
    "",
  ];
  for (const f of reviewOutput.findings) {
    const loc = f.line !== null ? `${f.file}:${f.line}` : f.file;
    lines.push(`- [${f.id}] (${f.severity}) ${loc}: ${f.summary}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function requestBuilderReplyViaT3(params: RequestBuilderReplyViaT3Params): Promise<unknown> {
  const outputSchema = getBuilderReplyOutputSchema();
  const attempt = params.attempt ?? 1;
  const clientRequestId =
    params.clientRequestId?.trim() ||
    `fullsend:${params.runId}:builder-reply:round-${params.round}:${params.headSha}:attempt-${attempt}`;
  const sent = await params.client.callTool("t3_thread_send", {
    threadId: params.threadId,
    mode: "queue",
    clientRequestId,
    outputSchema,
    message: formatBuilderReplyPrompt(params.round, params.headSha, params.reviewOutput),
  });
  const sentRunId = typeof sent.runId === "string" && sent.runId.trim() ? sent.runId.trim() : undefined;

  const totalTimeoutMs = params.timeoutMs ?? 600_000;
  const pollCapMs = params.waitPollTimeoutMs ?? Math.min(30_000, totalTimeoutMs);
  const waited = await waitWithStallDetection(params.client, {
    threadId: params.threadId,
    runId: sentRunId,
    untilOutput: true,
    timeoutMs: totalTimeoutMs,
    pollCapMs,
    stage: `review:round-${params.round}:builder-reply`,
    timeoutMessage: `Builder reply timed out on round ${params.round} (threadId=${params.threadId}, runId=${sentRunId ?? "latest"}).`,
  });

  if (typeof waited.status === "string" && waited.status !== "completed") {
    if (TERMINAL_FAILED_RUN_STATUSES.has(waited.status)) {
      throw new BuilderReplyTerminalError(params.threadId, waited.status);
    }
    throw new Error(
      `Builder reply thread '${params.threadId}' ended with non-completed status '${waited.status}'.`,
    );
  }
  return waited.output;
}

function reconstructValidatedReviewerOutput(roundRec: ReviewRoundRecord, expectedBaseSha: string): ReviewerOutput {
  const validated = validateCheckerOutput("reviewer", {
    verdict: roundRec.verdict,
    reviewed_base: roundRec.baseSha,
    reviewed_head: roundRec.headSha,
    findings: roundRec.findings,
  });
  if (validated.reviewed_base !== expectedBaseSha) {
    throw new Error(
      `Journaled review round ${roundRec.round} baseSha '${validated.reviewed_base}' disagrees with expected '${expectedBaseSha}'.`,
    );
  }
  return validated;
}

function recordStageStop(
  journalPath: string,
  runId: string,
  reason: string,
  roundsUsed: number,
  headSha: string,
  openFindings: ReadonlyArray<ReviewerFinding>,
  details?: Readonly<Record<string, unknown>>,
  decisionsMade?: ReadonlyArray<RecordedDecisionRecord>,
): RunReviewLoopResult {
  appendNextJournalEntry(journalPath, {
    runId,
    type: "stage_stopped",
    stage: "review",
    transitionId: `${runId}:review:stopped:${roundsUsed}`,
    payload: {
      reason,
      roundsUsed,
      headSha,
      openFindings,
      ...(details ? { details } : {}),
    },
  });
  return {
    status: "stopped",
    reason,
    roundsUsed,
    headSha,
    openFindings,
    ...(details ? { details } : {}),
    ...(decisionsMade && decisionsMade.length > 0 ? { decisionsMade } : {}),
    replayed: false,
  };
}

function verifiedSettledDismissalsForBrief(
  state: ReplayedRunState | undefined,
  lock: LockFile,
): ReadonlyArray<ArbiterRulingRecord> {
  if (!state) return [];
  return state.settledDismissals.filter((r) => isVerifiedSettledDismissal(r, lock, state.checkers));
}

function priorSettledDismissalsForRound(
  state: ReplayedRunState | undefined,
  round: number,
  roundStartedSeq: number | undefined,
  lock: LockFile,
): ReadonlyArray<ArbiterRulingRecord> {
  if (!state) return [];
  return state.settledDismissals.filter(
    (r) =>
      isVerifiedSettledDismissal(r, lock, state.checkers) &&
      (r.round < round || (roundStartedSeq !== undefined && r.recordedSeq < roundStartedSeq)),
  );
}

function toPersistedReviewContext(ctx: ReviewRoundContext): PersistedReviewContext {
  const out: Record<string, unknown> = {};
  if (ctx.diffCommand !== undefined) out.diffCommand = ctx.diffCommand;
  if (ctx.proofSummary !== undefined) out.proofSummary = ctx.proofSummary;
  if (ctx.sweepGroups !== undefined) out.sweepGroups = [...ctx.sweepGroups];
  if (ctx.integrityRulings !== undefined) out.integrityRulings = [...ctx.integrityRulings];
  if (ctx.builderClaims !== undefined) {
    out.builderClaims = Array.isArray(ctx.builderClaims) ? [...ctx.builderClaims] : ctx.builderClaims;
  }
  if (ctx.extraInstructions !== undefined) out.extraInstructions = ctx.extraInstructions;
  return out as PersistedReviewContext;
}

export async function runReviewLoop(params: RunReviewLoopParams): Promise<RunReviewLoopResult> {
  if (!FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex commit SHA).`);
  }
  if (!FULL_SHA_RE.test(params.headSha)) {
    throw new Error(`Invalid headSha '${params.headSha}' (expected 40-hex commit SHA).`);
  }
  if (params.enableArbiter && params.onDispute) {
    throw new Error("Cannot specify both enableArbiter=true and a custom onDispute handler.");
  }
  assertCrossFamilyReviewerAndBuilder(params.lock);
  if (params.enableArbiter) {
    assertThirdFamilyArbiter(params.lock);
  }
  const maxRounds = resolveReviewerMaxRounds(params.lock);

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");

  const replayed = readJournalStateIfPresent(journalPath);
  const existingLoop = replayed?.reviewLoop;

  let startRound = 1;
  let currentHeadSha = params.headSha;
  let resumingRound: ReviewRoundRecord | undefined;
  let latestFixContext: ReviewRoundContext | undefined;

  if (existingLoop) {
    if (existingLoop.maxRounds !== undefined && existingLoop.maxRounds !== maxRounds) {
      throw new Error(
        `Journaled review loop maxRounds (${existingLoop.maxRounds}) disagrees with lock maxRounds (${maxRounds}).`,
      );
    }
    if (existingLoop.baseSha && existingLoop.baseSha !== params.baseSha) {
      throw new Error(
        `Journaled review loop baseSha '${existingLoop.baseSha}' disagrees with requested '${params.baseSha}'.`,
      );
    }
    if (existingLoop.stopped) {
      const stop = existingLoop.stopped;
      const completedCount = existingLoop.rounds.filter((r) => r.status === "completed").length;
      const decisionsMade = replayed?.decisionsMade ?? [];
      return {
        status: "stopped",
        reason: stop.reason,
        roundsUsed: stop.roundsUsed ?? completedCount,
        headSha: stop.headSha ?? existingLoop.currentHeadSha ?? params.headSha,
        openFindings: stop.openFindings ?? [],
        ...(stop.details ? { details: stop.details } : {}),
        ...(decisionsMade.length > 0 ? { decisionsMade } : {}),
        replayed: true,
      };
    }
    const isApprovedForRequestedHead =
      Boolean(existingLoop.approved) &&
      (existingLoop.approved!.headSha === params.headSha ||
        existingLoop.rounds.some(
          (r) =>
            r.headSha === params.headSha &&
            r.status === "completed" &&
            r.round < existingLoop.approved!.round,
        ));

    if (existingLoop.approved && isApprovedForRequestedHead) {
      const approvedRound = existingLoop.rounds.find((r) => r.round === existingLoop.approved!.round);
      if (!approvedRound || approvedRound.status !== "completed" || !approvedRound.briefSha256) {
        throw new Error("Journaled approved review state is missing its completed round record.");
      }
      const reviewOutput = reconstructValidatedReviewerOutput(approvedRound, params.baseSha);
      const decisionsMade = replayed?.decisionsMade ?? [];
      if (existingLoop.approved.clearedBySettledDismissals) {
        if (
          approvedRound.headSha !== existingLoop.approved.headSha ||
          approvedRound.briefSha256 !== existingLoop.approved.briefSha256
        ) {
          throw new Error("Journaled settled-dismissal approval disagrees with its completed review round.");
        }
        const priorSettled = priorSettledDismissalsForRound(
          replayed,
          approvedRound.round,
          approvedRound.startedSeq,
          params.lock,
        );
        const { activeFindings, settledFindings } = filterSettledDismissals(
          reviewOutput.findings,
          priorSettled,
          params.lock,
          replayed?.checkers,
          { repoRoot: params.repoRoot, headSha: approvedRound.headSha },
        );
        if (activeFindings.length > 0) {
          throw new Error(
            "Journaled settled-dismissal approval has unsettled findings or unverified arbiter rulings.",
          );
        }
        return {
          status: "approved",
          roundsUsed: approvedRound.round,
          headSha: approvedRound.headSha,
          reviewOutput,
          briefSha256: approvedRound.briefSha256,
          settledFindings: settledFindings.map((s) => s.finding),
          ...(decisionsMade.length > 0 ? { decisionsMade } : {}),
          replayed: true,
        };
      }
      if (reviewOutput.verdict !== "APPROVE") {
        throw new Error("Journaled approved review round does not have verdict 'APPROVE'.");
      }
      return {
        status: "approved",
        roundsUsed: approvedRound.round,
        headSha: approvedRound.headSha,
        reviewOutput,
        briefSha256: approvedRound.briefSha256,
        ...(decisionsMade.length > 0 ? { decisionsMade } : {}),
        replayed: true,
      };
    }

    if (!isApprovedForRequestedHead && existingLoop.approved) {
      // A newer commit (e.g., a post-CI fix) supersedes an earlier head's approval:
      // start a fresh review round on params.headSha within the cumulative maxRounds budget.
      const lastRoundNum = existingLoop.rounds.at(-1)?.round ?? existingLoop.approved.round;
      if (lastRoundNum >= maxRounds) {
        return recordStageStop(
          journalPath,
          params.runId,
          "review_round_limit_reached",
          lastRoundNum,
          params.headSha,
          [],
          { reason: "New commit requires review after reaching maxRounds." },
          replayed?.decisionsMade,
        );
      }
      startRound = lastRoundNum + 1;
      currentHeadSha = params.headSha;
    } else {

    const maxedOutRound = existingLoop.rounds.find((r) => {
      if (r.round < maxRounds || r.status !== "completed" || r.verdict !== "CHANGES") return false;
      const prior = priorSettledDismissalsForRound(replayed, r.round, r.startedSeq, params.lock);
      const { activeFindings } = filterSettledDismissals(
        r.findings ?? [],
        prior,
        params.lock,
        replayed?.checkers,
        { repoRoot: params.repoRoot, headSha: r.headSha },
      );
      return activeFindings.length > 0;
    });
    if (maxedOutRound) {
      const prior = priorSettledDismissalsForRound(replayed, maxedOutRound.round, maxedOutRound.startedSeq, params.lock);
      const { activeFindings } = filterSettledDismissals(
        maxedOutRound.findings ?? [],
        prior,
        params.lock,
        replayed?.checkers,
        { repoRoot: params.repoRoot, headSha: maxedOutRound.headSha },
      );
      return recordStageStop(
        journalPath,
        params.runId,
        "review_round_limit_reached",
        maxedOutRound.round,
        maxedOutRound.headSha,
        activeFindings,
        undefined,
        replayed?.decisionsMade,
      );
    }

    const lastRound = existingLoop.rounds.at(-1);
    if (lastRound) {
      if (lastRound.fix && !lastRound.fix.proofPassed) {
        const failureReason = lastRound.fix.failureReason ?? "fix proof failed";
        return recordStageStop(
          journalPath,
          params.runId,
          "fix_proof_failed",
          lastRound.round,
          lastRound.fix.newHeadSha,
          lastRound.findings ?? [],
          { failureReason },
          replayed?.decisionsMade,
        );
      }
      if (lastRound.fix?.proofPassed) {
        if (lastRound.round >= maxRounds) {
          return recordStageStop(
            journalPath,
            params.runId,
            "review_round_limit_reached",
            lastRound.round,
            lastRound.fix.newHeadSha,
            lastRound.findings ?? [],
            undefined,
            replayed?.decisionsMade,
          );
        }
        startRound = lastRound.round + 1;
        currentHeadSha = lastRound.fix.newHeadSha;
        latestFixContext = lastRound.fix.reviewContext;
      } else {
        startRound = lastRound.round;
        currentHeadSha = lastRound.headSha;
        resumingRound = lastRound;
        const prevRound = existingLoop.rounds.find((r) => r.round === lastRound.round - 1);
        latestFixContext = prevRound?.fix?.reviewContext;
      }
    }
    }
  }

  for (let round = startRound; round <= maxRounds; round += 1) {
    const activeResume = resumingRound && resumingRound.round === round ? resumingRound : undefined;
    resumingRound = undefined;
    let roundStartedSeq: number | undefined = activeResume?.startedSeq;
    let roundContext: ReviewRoundContext = activeResume?.reviewContext ?? latestFixContext ?? {
      diffCommand: params.diffCommand,
      proofSummary: params.proofSummary,
      sweepGroups: params.sweepGroups,
      integrityRulings: params.integrityRulings,
      builderClaims: params.builderClaims,
      extraInstructions: params.extraInstructions,
    };

    let reviewOutput: ReviewerOutput;
    let briefSha256: string;

    if (activeResume?.status === "completed") {
      if (!activeResume.briefSha256) {
        throw new Error(`Journaled completed review round ${round} is missing briefSha256.`);
      }
      reviewOutput = reconstructValidatedReviewerOutput(activeResume, params.baseSha);
      briefSha256 = activeResume.briefSha256;
    } else {
      let briefRef: {
        readonly briefId: string;
        readonly briefPath: string;
        readonly briefSha256: string;
        readonly requestSha256: string;
      };

      if (activeResume?.briefId && activeResume.briefSha256) {
        const recordedBriefPath = join(params.runDir, "briefs", `${activeResume.briefId}.md`);
        const verified = verifyBriefIntegrity({
          briefPath: recordedBriefPath,
          expectedBriefSha256: activeResume.briefSha256,
          requestPath,
          expectedRequestSha256: params.expectedRequestSha256,
          role: "reviewer",
        });
        if (verified.baseSha !== params.baseSha || verified.headSha !== currentHeadSha) {
          throw new Error(
            `Recorded brief '${activeResume.briefId}' SHAs (${verified.baseSha}/${verified.headSha ?? "none"}) disagree with resumed round ${round} (${params.baseSha}/${currentHeadSha}).`,
          );
        }
        briefRef = {
          briefId: activeResume.briefId,
          briefPath: recordedBriefPath,
          briefSha256: activeResume.briefSha256,
          requestSha256: verified.requestSha256,
        };
      } else {
        const dynamicCtx = await params.getRoundContext?.({ round, headSha: currentHeadSha });
        const effectiveCtx: ReviewRoundContext = dynamicCtx ?? roundContext;
        roundContext = effectiveCtx;

        const preRoundState = readJournalStateIfPresent(journalPath);
        const verifiedSettledForBrief = verifiedSettledDismissalsForBrief(preRoundState, params.lock);
        const verifiedDecisionsForBrief = preRoundState?.decisionsMade ?? [];

        const briefId = `review-round-${round}-${currentHeadSha.slice(0, 12)}`;
        const brief = assembleBrief({
          runDir: params.runDir,
          requestPath,
          expectedRequestSha256: params.expectedRequestSha256,
          role: "reviewer",
          briefId,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          diffCommand: effectiveCtx.diffCommand,
          proofSummary: effectiveCtx.proofSummary,
          sweepGroups: effectiveCtx.sweepGroups,
          integrityRulings: effectiveCtx.integrityRulings,
          ...(verifiedSettledForBrief.length > 0
            ? { settledDismissals: verifiedSettledForBrief.map(formatSettledDismissalForBrief) }
            : {}),
          ...(verifiedDecisionsForBrief.length > 0
            ? { decisionsMade: verifiedDecisionsForBrief.map(formatDecisionMadeForYou) }
            : {}),
          builderClaims: effectiveCtx.builderClaims,
          extraInstructions: effectiveCtx.extraInstructions,
        });

        if (!activeResume) {
          const startedEntry = appendNextJournalEntry(journalPath, {
            runId: params.runId,
            type: "review_round_started",
            stage: "review",
            transitionId: `${params.runId}:review:round-${round}:started`,
            payload: {
              round,
              maxRounds,
              baseSha: params.baseSha,
              headSha: currentHeadSha,
              briefId: brief.briefId,
              briefSha256: brief.briefSha256,
              reviewContext: toPersistedReviewContext(effectiveCtx),
            },
          });
          roundStartedSeq = startedEntry.seq;
        }

        briefRef = {
          briefId: brief.briefId,
          briefPath: brief.briefPath,
          briefSha256: brief.briefSha256,
          requestSha256: brief.requestSha256,
        };
      }

      const checked = await runChecker({
        runId: params.runId,
        runDir: params.runDir,
        requestPath,
        journalPath,
        repoRoot: params.repoRoot,
        workRoot: params.workRoot,
        role: "reviewer",
        commitSha: currentHeadSha,
        baseSha: params.baseSha,
        brief: briefRef,
        lock: params.lock,
        capabilities: params.capabilities,
        client: params.client,
        clientRequestId: `fullsend:${params.runId}:review:round-${round}:${currentHeadSha}`,
        timeoutMs: params.timeoutMs,
        waitPollTimeoutMs: params.waitPollTimeoutMs,
        runtimeMode: params.runtimeMode,
      });

      reviewOutput = checked.output;
      briefSha256 = briefRef.briefSha256;

      appendNextJournalEntry(journalPath, {
        runId: params.runId,
        type: "review_round_completed",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:completed`,
        payload: {
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          briefId: briefRef.briefId,
          briefSha256,
          verdict: reviewOutput.verdict,
          findings: reviewOutput.findings,
        },
      });
    }

    const postReviewState = readJournalStateIfPresent(journalPath);
    const verifiedDecisions = postReviewState?.decisionsMade ?? [];

    if (reviewOutput.verdict === "APPROVE") {
      return {
        status: "approved",
        roundsUsed: round,
        headSha: currentHeadSha,
        reviewOutput,
        briefSha256,
        ...(verifiedDecisions.length > 0 ? { decisionsMade: verifiedDecisions } : {}),
        replayed: false,
      };
    }

    // Carry forward verified journaled settled dismissals BEFORE round-limit checks or invoking builder/arbiter.
    const currentAnchorCtx = { repoRoot: params.repoRoot, headSha: currentHeadSha };
    const priorSettled = priorSettledDismissalsForRound(postReviewState, round, roundStartedSeq, params.lock);
    const { activeFindings, settledFindings } = filterSettledDismissals(
      reviewOutput.findings,
      priorSettled,
      params.lock,
      postReviewState?.checkers,
      currentAnchorCtx,
    );
    if (activeFindings.length === 0) {
      appendNextJournalEntry(journalPath, {
        runId: params.runId,
        type: "review_loop_approved",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:approved`,
        payload: {
          round,
          headSha: currentHeadSha,
          briefSha256,
          clearedBySettledDismissals: true,
          settledFindingKeys: settledFindings.map((s) => s.ruling.findingKey),
        },
      });
      return {
        status: "approved",
        roundsUsed: round,
        headSha: currentHeadSha,
        reviewOutput,
        briefSha256,
        settledFindings: settledFindings.map((s) => s.finding),
        ...(verifiedDecisions.length > 0 ? { decisionsMade: verifiedDecisions } : {}),
        replayed: false,
      };
    }

    // Hard round limit enforced by code: never launch round maxRounds + 1.
    if (round >= maxRounds) {
      return recordStageStop(
        journalPath,
        params.runId,
        "review_round_limit_reached",
        round,
        currentHeadSha,
        activeFindings,
        undefined,
        verifiedDecisions,
      );
    }

    const activeReviewOutput: ReviewerOutput =
      settledFindings.length > 0 ? { ...reviewOutput, findings: activeFindings } : reviewOutput;

    let responses: ReadonlyArray<BuilderFindingResponse>;
    if (activeResume?.builderReply) {
      responses = validateBuilderReply({ responses: activeResume.builderReply }, activeFindings).responses;
    } else {
      let pendingAttempt: { readonly attempt: number; readonly clientRequestId: string } | undefined;
      let rawReply: unknown;
      if (params.requestBuilderReply) {
        rawReply = await params.requestBuilderReply({
          runId: params.runId,
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          reviewOutput: activeReviewOutput,
          briefSha256,
          outputSchema: getBuilderReplyOutputSchema(),
        });
      } else if (params.builderThreadId) {
        const existingPending = activeResume?.pendingBuilderReply;
        if (existingPending) {
          if (existingPending.threadId && existingPending.threadId !== params.builderThreadId) {
            throw new Error(
              `Pending builder reply for round ${round} is bound to thread '${existingPending.threadId}', not '${params.builderThreadId}'.`,
            );
          }
          pendingAttempt = {
            attempt: existingPending.attempt,
            clientRequestId: existingPending.clientRequestId,
          };
        } else {
          const attempt = (activeResume?.builderReplyAttemptCount ?? 0) + 1;
          const clientRequestId = `fullsend:${params.runId}:builder-reply:round-${round}:${currentHeadSha}:attempt-${attempt}`;
          appendNextJournalEntry(journalPath, {
            runId: params.runId,
            type: "builder_reply_requested",
            stage: "review",
            transitionId: `${params.runId}:review:round-${round}:builder-reply-req:${attempt}`,
            payload: {
              round,
              headSha: currentHeadSha,
              attempt,
              clientRequestId,
              threadId: params.builderThreadId,
            },
          });
          pendingAttempt = { attempt, clientRequestId };
        }
        try {
          rawReply = await requestBuilderReplyViaT3({
            client: params.client,
            threadId: params.builderThreadId,
            runId: params.runId,
            round,
            headSha: currentHeadSha,
            reviewOutput: activeReviewOutput,
            attempt: pendingAttempt.attempt,
            clientRequestId: pendingAttempt.clientRequestId,
            timeoutMs: params.timeoutMs ?? params.lock.roles.builder.timeoutMs,
            waitPollTimeoutMs: params.waitPollTimeoutMs,
          });
        } catch (err) {
          if (err instanceof BuilderReplyTerminalError) {
            appendNextJournalEntry(journalPath, {
              runId: params.runId,
              type: "builder_reply_rejected",
              stage: "review",
              transitionId: `${params.runId}:review:round-${round}:builder-reply-rej:${pendingAttempt.attempt}`,
              payload: {
                round,
                headSha: currentHeadSha,
                attempt: pendingAttempt.attempt,
                clientRequestId: pendingAttempt.clientRequestId,
                errors: [err.message],
                terminalStatus: err.status,
              },
            });
          }
          throw err;
        }
      } else {
        throw new Error(
          `Cannot request builder reply for review round ${round}: provide requestBuilderReply or builderThreadId.`,
        );
      }

      let validatedReply: BuilderReplyOutput;
      try {
        validatedReply = validateBuilderReply(rawReply, activeFindings);
      } catch (err) {
        if (err instanceof BuilderReplyValidationError && pendingAttempt) {
          appendNextJournalEntry(journalPath, {
            runId: params.runId,
            type: "builder_reply_rejected",
            stage: "review",
            transitionId: `${params.runId}:review:round-${round}:builder-reply-rej:${pendingAttempt.attempt}`,
            payload: {
              round,
              headSha: currentHeadSha,
              attempt: pendingAttempt.attempt,
              clientRequestId: pendingAttempt.clientRequestId,
              errors: err.errors,
            },
          });
        }
        throw err;
      }

      // Reject any attempt to re-dispute a blocker already upheld by the arbiter on this head.
      const activeFindingById = new Map(activeFindings.map((f) => [f.id, f] as const));
      for (const resp of validatedReply.responses) {
        if (resp.action !== "dispute") continue;
        const finding = activeFindingById.get(resp.finding_id);
        if (!finding || finding.severity !== "blocker") continue;
        const priorUpheld = findUpheldRulingOnHead(
          finding,
          currentHeadSha,
          postReviewState?.arbiterRulings ?? [],
        );
        if (priorUpheld) {
          const err = new UpheldBlockerRedisputeError(
            finding.id,
            computeFindingKey(finding),
            currentHeadSha,
          );
          if (pendingAttempt) {
            appendNextJournalEntry(journalPath, {
              runId: params.runId,
              type: "builder_reply_rejected",
              stage: "review",
              transitionId: `${params.runId}:review:round-${round}:builder-reply-rej:${pendingAttempt.attempt}`,
              payload: {
                round,
                headSha: currentHeadSha,
                attempt: pendingAttempt.attempt,
                clientRequestId: pendingAttempt.clientRequestId,
                errors: [err.message],
              },
            });
          }
          throw err;
        }
      }

      responses = validatedReply.responses;

      appendNextJournalEntry(journalPath, {
        runId: params.runId,
        type: "builder_reply_recorded",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:builder-reply`,
        payload: {
          round,
          headSha: currentHeadSha,
          responses,
        },
      });
    }

    const findingById = new Map(activeFindings.map((f) => [f.id, f] as const));
    const disputedBlockers: DisputedBlocker[] = [];
    let hasAnyFix = false;

    for (const resp of responses) {
      const finding = findingById.get(resp.finding_id)!;
      if (resp.action === "fix") hasAnyFix = true;
      if (finding.severity === "blocker" && resp.action === "dispute") {
        disputedBlockers.push({ finding, response: resp });
      }
    }

    let disputeResolution: DisputeHandlerResult | undefined;
    if (disputedBlockers.length > 0) {
      if (params.onDispute) {
        disputeResolution = await params.onDispute({
          runId: params.runId,
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          reviewOutput: activeReviewOutput,
          briefSha256,
          disputedBlockers,
          responses,
        });
        if (disputeResolution.action === "stop") {
          return recordStageStop(
            journalPath,
            params.runId,
            disputeResolution.reason,
            round,
            currentHeadSha,
            activeFindings,
            disputeResolution.details,
            verifiedDecisions,
          );
        }
        if (disputeResolution.action !== "fix") {
          throw new Error(
            `Unsupported dispute resolution action '${String((disputeResolution as { action?: unknown }).action)}' in PR 4a; expected 'fix' or 'stop'.`,
          );
        }
      } else if (params.enableArbiter) {
        const arbiterRes = await resolveDisputesWithArbiter({
          runId: params.runId,
          runDir: params.runDir,
          requestPath,
          journalPath,
          repoRoot: params.repoRoot,
          workRoot: params.workRoot,
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          expectedRequestSha256: params.expectedRequestSha256,
          disputedBlockers,
          diffCommand: roundContext.diffCommand,
          proofSummary: roundContext.proofSummary,
          sweepGroups: roundContext.sweepGroups,
          integrityRulings: roundContext.integrityRulings,
          lock: params.lock,
          capabilities: params.capabilities,
          client: params.client,
          timeoutMs: params.timeoutMs,
          waitPollTimeoutMs: params.waitPollTimeoutMs,
          runtimeMode: params.runtimeMode,
        });
        const postArbiterDecisions = readJournalStateIfPresent(journalPath)?.decisionsMade ?? verifiedDecisions;
        if (arbiterRes.action === "stop") {
          return recordStageStop(
            journalPath,
            params.runId,
            arbiterRes.reason,
            round,
            currentHeadSha,
            activeFindings,
            arbiterRes.details,
            postArbiterDecisions,
          );
        }
        if (arbiterRes.action === "dismissed_all") {
          if (!hasAnyFix) {
            // Design §2: Dispute -> Review with verified settled dismissals carried forward in the next round's brief.
            continue;
          }
        } else {
          disputeResolution = { action: "fix", fixFindingIds: arbiterRes.fixFindingIds };
        }
      } else {
        return {
          status: "dispute_required",
          round,
          headSha: currentHeadSha,
          reviewOutput: activeReviewOutput,
          briefSha256,
          disputedBlockers,
          responses,
        };
      }
    } else if (!hasAnyFix) {
      return recordStageStop(
        journalPath,
        params.runId,
        "no_fixes_for_changes_verdict",
        round,
        currentHeadSha,
        activeFindings,
        undefined,
        verifiedDecisions,
      );
    }

    if (!params.onFix) {
      throw new Error(`Review round ${round} requires fixes, but no onFix handler was provided.`);
    }
    const fixResult = await params.onFix({
      runId: params.runId,
      round,
      baseSha: params.baseSha,
      headSha: currentHeadSha,
      reviewOutput,
      responses,
      ...(disputeResolution ? { disputeResolution } : {}),
    });
    if (!fixResult || fixResult.proofPassed !== true) {
      const failedHeadSha =
        typeof fixResult?.headSha === "string" && FULL_SHA_RE.test(fixResult.headSha)
          ? fixResult.headSha
          : currentHeadSha;
      const failureReason =
        typeof fixResult?.failureReason === "string" && fixResult.failureReason.trim().length > 0
          ? fixResult.failureReason.trim()
          : "fix proof failed";
      appendNextJournalEntry(journalPath, {
        runId: params.runId,
        type: "fix_completed",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:fix`,
        payload: {
          round,
          previousHeadSha: currentHeadSha,
          newHeadSha: failedHeadSha,
          proofPassed: false,
          failureReason,
        },
      });
      const postFixDecisions = readJournalStateIfPresent(journalPath)?.decisionsMade ?? verifiedDecisions;
      return recordStageStop(
        journalPath,
        params.runId,
        "fix_proof_failed",
        round,
        failedHeadSha,
        reviewOutput.findings,
        { failureReason },
        postFixDecisions,
      );
    }

    if (typeof fixResult.headSha !== "string" || !FULL_SHA_RE.test(fixResult.headSha)) {
      throw new Error(
        `Fix handler for round ${round} returned proofPassed=true with invalid headSha '${String(fixResult.headSha)}'.`,
      );
    }
    if (fixResult.headSha === currentHeadSha) {
      throw new Error(
        `Fix handler for round ${round} returned proofPassed=true without advancing headSha from '${currentHeadSha}'.`,
      );
    }

    const nextFixContext: ReviewRoundContext = {
      diffCommand: fixResult.diffCommand,
      proofSummary: fixResult.proofSummary ?? params.proofSummary,
      sweepGroups: fixResult.sweepGroups ?? params.sweepGroups,
      integrityRulings: fixResult.integrityRulings ?? params.integrityRulings,
      builderClaims: fixResult.builderClaims ?? params.builderClaims,
      extraInstructions: fixResult.extraInstructions ?? params.extraInstructions,
    };
    const persistedReviewContext = toPersistedReviewContext(nextFixContext);

    appendNextJournalEntry(journalPath, {
      runId: params.runId,
      type: "fix_completed",
      stage: "review",
      transitionId: `${params.runId}:review:round-${round}:fix`,
      payload: {
        round,
        previousHeadSha: currentHeadSha,
        newHeadSha: fixResult.headSha,
        proofPassed: true,
        reviewContext: persistedReviewContext,
      },
    });

    currentHeadSha = fixResult.headSha;
    latestFixContext = persistedReviewContext;
  }

  // Defensive fallback — unreachable because round >= maxRounds stops inside the loop.
  return recordStageStop(
    journalPath,
    params.runId,
    "review_round_limit_reached",
    maxRounds,
    currentHeadSha,
    [],
    undefined,
    readJournalStateIfPresent(journalPath)?.decisionsMade,
  );
}
