/**
 * Reducer table for core run lifecycle, transitions, token warnings,
 * pending fixes, gate receipts, report markers, and stop/resume events.
 */

import {
  isRecord,
  omitUndefined,
  readEnum,
  readInt,
  readNonEmpty,
  readNonEmptyTrimmedStringArray,
  readNumber,
  readRecord,
  readString,
  readStringArray,
  readTrimmed,
} from "../codec.ts";
import {
  clientRequestIdForStage,
  type FiledIssueSummary,
  type PendingStopRequestSummary,
  receiptScopeKey,
  type StageStopRecord,
} from "../journal_events.ts";
import { FULL_SHA_RE, type ReviewerFinding } from "../schemas.ts";
import { isTransientStopReason } from "../stop.ts";
import {
  type EventReducerTable,
  parseStoredRunnerDescriptor,
  parseSweepConfig,
} from "./types.ts";

export type CoreEventType =
  | "run_created"
  | "worker_started"
  | "transition_started"
  | "transition_progress"
  | "transition_completed"
  | "transition_failed"
  | "token_warning_recorded"
  | "token_metadata_updated"
  | "run_report_warning"
  | "pending_fix_started"
  | "pending_fix_progress"
  | "pending_fix_completed"
  | "gate_receipts_recorded"
  | "report_emitted"
  | "stage_stopped"
  | "run_stopped"
  | "stop_resumed"
  | "run_completed";

const FIXABLE_STAGES = ["proof", "grade", "sweep", "integrity", "harness", "review", "ci_wait", "merge"] as const;

function recordTokenWarnings(ctx: Parameters<EventReducerTable<CoreEventType>["token_warning_recorded"]>[0], p: Readonly<Record<string, unknown>>): void {
  let addedAny = false;
  if (typeof p.warning === "string") {
    ctx.addWarning(p.warning);
    addedAny = true;
  }
  if (Array.isArray(p.warnings)) {
    for (const w of p.warnings) {
      ctx.addWarning(w);
      if (typeof w === "string") addedAny = true;
    }
  }
  if (addedAny) ctx.recordTokenWarningKey(ctx.tokenSid, ctx.tokenExpiresAt);
}

export const CORE_REDUCERS: EventReducerTable<CoreEventType> = {
  run_created(ctx, entry, p) {
    ctx.createdAt = entry.ts;
    const repoRoot = readString(p.repoRoot);
    if (repoRoot !== undefined) ctx.repoRoot = repoRoot;
    const repoSlug = readString(p.repoSlug);
    if (repoSlug !== undefined) ctx.repoSlug = repoSlug;
    const baseSha = readString(p.baseSha);
    if (baseSha !== undefined) ctx.baseSha = baseSha;
    const baseBranch = readNonEmpty(p.baseBranch);
    if (baseBranch) ctx.baseBranch = baseBranch;
    const branch = readNonEmpty(p.branch);
    if (branch) ctx.branch = branch;
    const proofCommands = readStringArray(p.proofCommands);
    if (proofCommands) ctx.proofCommands = proofCommands;
    const sweepConfig = parseSweepConfig(p.sweepConfig, false);
    if (sweepConfig) ctx.sweepConfig = sweepConfig;
    const projectId = readNonEmpty(p.projectId);
    if (projectId) ctx.projectId = projectId;
    const lockPath = readNonEmpty(p.lockPath);
    if (lockPath) ctx.lockPath = lockPath;
    const driverCommitSha = readNonEmpty(p.driverCommitSha);
    if (driverCommitSha) ctx.driverCommitSha = driverCommitSha;
    const driverTreeSha = readNonEmpty(p.driverTreeSha);
    if (driverTreeSha) ctx.driverTreeSha = driverTreeSha;
    if (p.driverDirty === true) ctx.driverDirty = true;
    const mcpUrl = readNonEmpty(p.mcpUrl);
    if (mcpUrl) ctx.mcpUrl = mcpUrl;
    const requestPath = readString(p.requestPath);
    if (requestPath !== undefined) ctx.requestPath = requestPath;
    const requestSha256 = readString(p.requestSha256);
    if (requestSha256 !== undefined) ctx.requestSha256 = requestSha256;
    const requestBytesLength = readNumber(p.requestBytesLength);
    if (requestBytesLength !== undefined) ctx.requestBytesLength = requestBytesLength;
    if (isRecord(p.splitParent)) {
      const parentRunId = readNonEmpty(p.splitParent.runId);
      const partId = readNonEmpty(p.splitParent.partId);
      const scope = Array.isArray(p.splitParent.refactorScope)
        ? p.splitParent.refactorScope.filter((f): f is string => typeof f === "string" && f.length > 0)
        : undefined;
      const rawHist = isRecord(p.splitParent.historicalFamilies) ? p.splitParent.historicalFamilies : undefined;
      let historicalFamilies: Record<string, string[]> | undefined;
      if (rawHist) {
        const parsed: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(rawHist)) {
          const arr = readStringArray(v)?.filter((s) => s.trim().length > 0);
          if (arr && arr.length > 0) parsed[k] = arr;
        }
        if (Object.keys(parsed).length > 0) historicalFamilies = parsed;
      }
      if (parentRunId && partId) {
        ctx.splitParent = {
          runId: parentRunId,
          partId,
          ...(scope && scope.length > 0 ? { refactorScope: scope } : {}),
          ...(historicalFamilies ? { historicalFamilies } : {}),
        };
      }
    }
    // Persisted originThreadId from run_created never changes across resumes and is omitted on child runs (D5).
    const originThreadId = readNonEmpty(p.originThreadId);
    if (originThreadId && !ctx.splitParent) {
      ctx.originThreadId = originThreadId;
    }
  },

  worker_started(ctx, entry, p) {
    const pid = readNumber(p.pid);
    if (pid !== undefined) ctx.workerPid = pid;
    ctx.workerStartedAt = entry.ts;
  },

  transition_started(ctx, entry, p) {
    ctx.status = "running";
    ctx.runStopped = undefined;
    ctx.currentStage = entry.stage;
    const attempt = readNumber(p.attempt) ?? (ctx.stageAttempts.get(entry.stage) ?? 0) + 1;
    ctx.stageAttempts.set(entry.stage, Math.max(ctx.stageAttempts.get(entry.stage) ?? 0, attempt));
    const clientRequestId = readString(p.clientRequestId) ?? clientRequestIdForStage(entry.runId, entry.stage);
    const carriedProgress = ctx.stageProgress.get(entry.stage);
    ctx.inFlightTransition = omitUndefined({
      transitionId: entry.transitionId,
      stage: entry.stage,
      clientRequestId,
      startedSeq: entry.seq,
      attempt,
      progress: carriedProgress ? { ...carriedProgress } : undefined,
    });
    ctx.transitions[entry.transitionId] = omitUndefined({
      transitionId: entry.transitionId,
      stage: entry.stage,
      clientRequestId,
      attempt,
      status: "started" as const,
      startedSeq: entry.seq,
      progress: carriedProgress ? { ...carriedProgress } : undefined,
    });
  },

  transition_progress(ctx, entry, p) {
    const merged = { ...(ctx.stageProgress.get(entry.stage) ?? {}), ...p };
    ctx.stageProgress.set(entry.stage, merged);
    if (ctx.inFlightTransition && ctx.inFlightTransition.transitionId === entry.transitionId) {
      ctx.inFlightTransition = { ...ctx.inFlightTransition, progress: { ...merged } };
    }
    const existing = ctx.transitions[entry.transitionId];
    if (existing) {
      ctx.transitions[entry.transitionId] = { ...existing, progress: { ...merged } };
    }
  },

  transition_completed(ctx, entry, p) {
    ctx.currentStage = entry.stage;
    ctx.completedStages.add(entry.stage);
    const existing = ctx.transitions[entry.transitionId];
    ctx.transitions[entry.transitionId] = omitUndefined({
      transitionId: entry.transitionId,
      stage: entry.stage,
      clientRequestId: existing?.clientRequestId ?? clientRequestIdForStage(entry.runId, entry.stage),
      attempt: existing?.attempt ?? (ctx.stageAttempts.get(entry.stage) ?? 1),
      status: "completed" as const,
      startedSeq: existing?.startedSeq ?? entry.seq,
      completedSeq: entry.seq,
      progress: existing?.progress,
      payload: p,
    });
    if (ctx.inFlightTransition?.transitionId === entry.transitionId) {
      ctx.inFlightTransition = undefined;
    }
    if (entry.stage === "intake") {
      const repoRoot = readString(p.repoRoot);
      if (repoRoot !== undefined) ctx.repoRoot = repoRoot;
      const repoSlug = readString(p.repoSlug);
      if (repoSlug !== undefined) ctx.repoSlug = repoSlug;
      const baseSha = readString(p.baseSha);
      if (baseSha !== undefined) ctx.baseSha = baseSha;
      const projectId = readNonEmpty(p.projectId);
      if (projectId) ctx.projectId = projectId;
      const requestSha256 = readString(p.requestSha256);
      if (requestSha256 !== undefined) ctx.requestSha256 = requestSha256;
      const requestBytesLength = readNumber(p.requestBytesLength);
      if (requestBytesLength !== undefined) ctx.requestBytesLength = requestBytesLength;
    } else if (entry.stage === "issue" && typeof p.issue === "object" && p.issue !== null) {
      ctx.issue = p.issue as FiledIssueSummary;
    } else if (entry.stage === "preflight") {
      ctx.preflight = p;
      const bunPath = readString(p.bunPath);
      if (bunPath !== undefined) ctx.bunPath = bunPath;
      const lockPath = readNonEmpty(p.lockPath);
      if (lockPath) ctx.lockPath = lockPath;
      const lockSha256 = readString(p.lockSha256);
      if (lockSha256 !== undefined) ctx.lockSha256 = lockSha256;
      const tokenSid = readString(p.tokenSid);
      if (tokenSid !== undefined) ctx.tokenSid = tokenSid;
      const tokenExpiresAt = readString(p.tokenExpiresAt);
      if (tokenExpiresAt !== undefined) ctx.tokenExpiresAt = tokenExpiresAt;
      if (Array.isArray(p.warnings)) {
        for (const w of p.warnings) {
          ctx.addWarning(w);
          if (typeof w === "string" && w.includes("expires in")) {
            ctx.recordTokenWarningKey(ctx.tokenSid, ctx.tokenExpiresAt);
          }
        }
      }
    }
  },

  transition_failed(ctx, entry, p) {
    ctx.currentStage = entry.stage;
    ctx.lastError = readString(p.error) ?? "transition failed";
    const existing = ctx.transitions[entry.transitionId];
    ctx.transitions[entry.transitionId] = omitUndefined({
      transitionId: entry.transitionId,
      stage: entry.stage,
      clientRequestId: existing?.clientRequestId ?? clientRequestIdForStage(entry.runId, entry.stage),
      attempt: existing?.attempt ?? (ctx.stageAttempts.get(entry.stage) ?? 1),
      status: "failed" as const,
      startedSeq: existing?.startedSeq ?? entry.seq,
      completedSeq: entry.seq,
      progress: existing?.progress,
      error: ctx.lastError,
    });
    if (ctx.inFlightTransition?.transitionId === entry.transitionId) {
      ctx.inFlightTransition = undefined;
    }
  },

  token_warning_recorded(ctx, _entry, p) {
    const tokenSid = readString(p.tokenSid);
    if (tokenSid !== undefined) ctx.tokenSid = tokenSid;
    const tokenExpiresAt = readString(p.tokenExpiresAt);
    if (tokenExpiresAt !== undefined) ctx.tokenExpiresAt = tokenExpiresAt;
    recordTokenWarnings(ctx, p);
  },

  token_metadata_updated(ctx, _entry, p) {
    const prevSid = ctx.tokenSid;
    const tokenSid = readString(p.tokenSid);
    if (tokenSid !== undefined) ctx.tokenSid = tokenSid;
    const tokenExpiresAt = readString(p.tokenExpiresAt);
    if (tokenExpiresAt !== undefined) ctx.tokenExpiresAt = tokenExpiresAt;
    if (p.clearPreviousTokenWarnings === true && prevSid && prevSid !== ctx.tokenSid) {
      for (let i = ctx.warnings.length - 1; i >= 0; i -= 1) {
        if (ctx.warnings[i]!.includes(`sid=${prevSid}`)) {
          ctx.seenWarnings.delete(ctx.warnings[i]!);
          ctx.warnings.splice(i, 1);
        }
      }
      for (const key of [...ctx.recordedTokenWarningKeys]) {
        if (key.startsWith(`${prevSid}:`)) ctx.recordedTokenWarningKeys.delete(key);
      }
    }
    recordTokenWarnings(ctx, p);
  },

  // Persisted run-report warnings from prior start/resume/worker processes remain visible across replays (D6).
  run_report_warning(ctx, _entry, p) {
    const warning = readNonEmpty(p.warning);
    if (warning) ctx.addWarning(warning);
  },

  pending_fix_started(ctx, entry, p) {
    const stage = readEnum(p.stage, FIXABLE_STAGES);
    const attempt = readNumber(p.attempt);
    const headSha = readString(p.headSha);
    const branch = readString(p.branch);
    const clientRequestId = readString(p.clientRequestId);
    const feedback = readString(p.feedback);
    if (
      !stage ||
      attempt === undefined ||
      headSha === undefined ||
      branch === undefined ||
      clientRequestId === undefined ||
      feedback === undefined
    ) {
      return;
    }
    ctx.pendingFix = omitUndefined({
      stage,
      attempt,
      headSha,
      branch,
      clientRequestId,
      feedback,
      failedRuleIds: readStringArray(p.failedRuleIds),
      failingChecks: readStringArray(p.failingChecks),
      threadId: readNonEmpty(p.threadId),
      threadRunId: readNonEmpty(p.threadRunId),
      worktreePath: readNonEmpty(p.worktreePath),
      fixRole: readEnum(p.fixRole, ["builder", "fix_builder"] as const),
      provider: readNonEmpty(p.provider),
      model: readNonEmpty(p.model),
      startedSeq: entry.seq,
    });
  },

  pending_fix_progress(ctx, entry, p) {
    if (!ctx.pendingFix || readString(p.clientRequestId) !== ctx.pendingFix.clientRequestId) return;
    ctx.pendingFix = {
      ...ctx.pendingFix,
      ...omitUndefined({
        threadId: readNonEmpty(p.threadId),
        threadRunId: readNonEmpty(p.threadRunId),
        worktreePath: readNonEmpty(p.worktreePath),
        recoveryPhase: readEnum(p.recoveryPhase, ["initial", "repair", "retry"] as const),
        firstThreadId: readNonEmpty(p.firstThreadId),
        firstError: readNonEmpty(p.firstError),
      }),
      lastProgressSeq: entry.seq,
    };
  },

  pending_fix_completed(ctx, entry, p) {
    if (entry.stage === "merge") {
      ctx.mergeBaseUpdateCount += 1;
    }
    const newHeadSha = readNonEmpty(p.newHeadSha);
    if (newHeadSha) {
      ctx.headSha = newHeadSha;
      const fixClaims = readStringArray(p.claims);
      const fixGradeRunner = parseStoredRunnerDescriptor(p.gradeRunner);
      const fixWorktreePath = readNonEmpty(p.worktreePath);
      if (ctx.build) {
        ctx.build = {
          ...ctx.build,
          headSha: newHeadSha,
          ...(fixWorktreePath ? { worktreePath: fixWorktreePath } : {}),
          ...(fixClaims ? { claims: fixClaims } : {}),
          ...(fixGradeRunner ? { gradeRunner: fixGradeRunner } : {}),
          completedSeq: entry.seq,
          completedAt: entry.ts,
        };
      }
    }
    ctx.pendingFix = undefined;
  },

  gate_receipts_recorded(ctx, entry, p) {
    const headSha = readString(p.headSha);
    const receipts = readStringArray(p.receipts);
    if (headSha === undefined || !receipts) return;
    const recordedBaseSha =
      typeof p.baseSha === "string" && FULL_SHA_RE.test(p.baseSha) ? p.baseSha : ctx.baseSha;
    const key =
      readNonEmpty(p.key) ?? (recordedBaseSha ? receiptScopeKey(headSha, recordedBaseSha) : headSha);
    ctx.gateReceipts = omitUndefined({
      key,
      headSha,
      baseSha: recordedBaseSha || undefined,
      receipts,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
  },

  report_emitted(ctx, entry, p) {
    const status = readEnum(p.status, ["running", "completed", "stopped"] as const);
    const reportSha256 = readString(p.reportSha256);
    if (!status || reportSha256 === undefined) return;
    ctx.reportEmitted = {
      status,
      reportSha256,
      emittedSeq: entry.seq,
      emittedAt: entry.ts,
    };
  },

  stage_stopped(ctx, entry, p) {
    const reason = readNonEmpty(p.reason);
    if (!reason) return;
    const stopRec: StageStopRecord = omitUndefined({
      stage: entry.stage,
      reason,
      roundsUsed: readNumber(p.roundsUsed),
      headSha: readString(p.headSha),
      openFindings: Array.isArray(p.openFindings) ? (p.openFindings as ReadonlyArray<ReviewerFinding>) : undefined,
      details: readRecord(p.details),
      stoppedSeq: entry.seq,
      stoppedAt: entry.ts,
    });
    ctx.stopped = stopRec;
    if (entry.stage === "review") {
      ctx.reviewStopped = stopRec;
    }
  },

  run_stopped(ctx, entry, p) {
    ctx.status = "stopped";
    ctx.currentStage = entry.stage;
    ctx.inFlightTransition = undefined;
    const stopReason = readNonEmpty(p.stopReason) ?? "stopped";
    const question =
      readNonEmpty(p.question) ?? `Run stopped in stage '${entry.stage}' (${stopReason}).`;
    const pendingRequests: PendingStopRequestSummary[] | undefined = Array.isArray(p.pendingRequests)
      ? p.pendingRequests
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item) =>
            omitUndefined({
              id: readNonEmpty(item.id),
              kind: readEnum(item.kind, ["question", "approval", "unknown"] as const) ?? ("unknown" as const),
              title: readNonEmpty(item.title),
              detail: readNonEmpty(item.detail),
            }),
          )
      : undefined;
    ctx.runStopped = omitUndefined({
      stopReason,
      stage: entry.stage,
      question,
      threadId: readNonEmpty(p.threadId),
      threadRunId: readNonEmpty(p.threadRunId),
      pendingRequestCount: readNumber(p.pendingRequestCount),
      pendingRequests,
      threadStatus: readNonEmpty(p.threadStatus),
      prNumber: readNumber(p.prNumber),
      prUrl: readNonEmpty(p.prUrl),
      headSha: readNonEmpty(p.headSha),
      checkerClientRequestId: readNonEmpty(p.checkerClientRequestId),
      exhaustedCycle: readInt(p.exhaustedCycle, 0),
      error: readNonEmpty(p.error),
      errorName: readNonEmpty(p.errorName),
      errorStack: readNonEmpty(p.errorStack),
      logPath: readNonEmpty(p.logPath),
      drawSeed: readNonEmpty(p.drawSeed),
      disagreementIds: readStringArray(p.disagreementIds),
      pendingHarnessCheckers: readStringArray(p.pendingHarnessCheckers),
      earliestResetAt: readNonEmpty(p.earliestResetAt),
      details: readRecord(p.details),
      stoppedSeq: entry.seq,
      stoppedAt: entry.ts,
    });
  },

  stop_resumed(ctx, entry, p) {
    const stopSeq = readInt(p.stopSeq, 1);
    const stopReason = readTrimmed(p.stopReason);
    if (stopSeq === undefined || !stopReason || ctx.stopResumptions.some((r) => r.stopSeq === stopSeq)) {
      return;
    }
    const checkerClientRequestId =
      readTrimmed(p.checkerClientRequestId) ??
      (ctx.runStopped?.stoppedSeq === stopSeq ? ctx.runStopped.checkerClientRequestId : undefined);
    const exhaustedCycle =
      readInt(p.exhaustedCycle, 0) ??
      (ctx.runStopped?.stoppedSeq === stopSeq ? ctx.runStopped.exhaustedCycle : undefined);
    const extraRounds = readInt(p.extraRounds, 1);
    const rawProofCommands = readNonEmptyTrimmedStringArray(p.proofCommands);
    const updatedProofCommands = rawProofCommands && rawProofCommands.length > 0 ? rawProofCommands : undefined;
    const updatedSweepConfig = parseSweepConfig(p.sweepConfig, true);

    ctx.stopResumptions.push(
      omitUndefined({
        stopSeq,
        stopReason,
        stage: entry.stage,
        checkerClientRequestId,
        exhaustedCycle,
        answer: readTrimmed(p.answer),
        answerSha256: readTrimmed(p.answerSha256),
        extraRounds,
        proofCommands: updatedProofCommands,
        sweepConfig: updatedSweepConfig,
        legacyGradeConfig: isRecord(p.gradeConfig) ? (true as const) : undefined,
        recordedSeq: entry.seq,
        recordedAt: entry.ts,
      }),
    );

    ctx.status = "running";
    ctx.currentStage = entry.stage;
    ctx.runStopped = undefined;
    ctx.stopped = undefined;

    // A harness stop happens after the key is settled; resuming it rewrites only the harness.
    if (entry.stage === "key" && !isTransientStopReason(stopReason) && !stopReason.startsWith("harness_")) {
      ctx.keyStage = undefined;
      ctx.completedStages.delete("key");
    }
    if (entry.stage === "review") {
      ctx.reviewStopped = undefined;
      if (extraRounds && ctx.reviewMaxRounds !== undefined) {
        ctx.reviewMaxRounds += extraRounds;
      }
    }
    if (updatedProofCommands) ctx.proofCommands = updatedProofCommands;
    if (updatedSweepConfig) ctx.sweepConfig = updatedSweepConfig;
    if (extraRounds) {
      ctx.extraLimits[entry.stage] = (ctx.extraLimits[entry.stage] ?? 0) + extraRounds;
    }
  },

  run_completed(ctx, entry) {
    ctx.status = "completed";
    ctx.completedAt = entry.ts;
    ctx.inFlightTransition = undefined;
    ctx.runStopped = undefined;
  },
};
