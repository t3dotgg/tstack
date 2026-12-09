/**
 * Single stop model and resume-policy table for the fullsend driver.
 *
 * Replaces the three stop-reason string sets in `pipeline.ts`, the separate
 * `TRANSIENT_STOP_REASONS` set in `journal_reducers/core.ts`, the 150-line
 * `instanceof` catch ladder in `pipeline.ts`, and mutable `currentStage`.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { omitUndefined } from "./codec.ts";
import type { JournalStage, ReviewLoopRecord, RunStoppedPayload, RunStoppedRecord } from "./journal_events.ts";

export type StopResumeKind = "auto" | "proof_cfg" | "sweep_cfg" | "limit" | "answer" | "any";
export interface StopPolicy {
  readonly resume: StopResumeKind;
  readonly transient?: boolean;
  readonly grantMinExtraRound?: boolean;
}

const AUTO_TRANSIENT: StopPolicy = { resume: "auto", transient: true };
const LIMIT: StopPolicy = { resume: "limit", grantMinExtraRound: true };
const ANSWER: StopPolicy = { resume: "answer" };

export const STOP_TABLE = {
  stalled_on_approval: AUTO_TRANSIENT,
  wait_timeout: AUTO_TRANSIENT,
  checker_runaway: AUTO_TRANSIENT,
  checker_no_output: AUTO_TRANSIENT,
  builder_no_output: AUTO_TRANSIENT,
  checker_cleanup_uncertain: AUTO_TRANSIENT,
  approval_required: AUTO_TRANSIENT,
  merge_checks_not_ready: AUTO_TRANSIENT,
  merge_precheck_refused: AUTO_TRANSIENT,
  merge_blocked_reviews: AUTO_TRANSIENT,
  merge_unresolved_threads: AUTO_TRANSIENT,
  merge_method_not_allowed: AUTO_TRANSIENT,
  merge_base_update_required: AUTO_TRANSIENT,
  token_expired: AUTO_TRANSIENT,
  ci_wait_timeout: AUTO_TRANSIENT,
  github_api_error: AUTO_TRANSIENT,
  unclassified_stage_error: AUTO_TRANSIENT,
  split_base_not_merged: AUTO_TRANSIENT,
  quota_exhausted_resumable: AUTO_TRANSIENT,
  model_unavailable: AUTO_TRANSIENT,
  route_unsatisfiable: AUTO_TRANSIENT,
  served_model_mismatch: AUTO_TRANSIENT,
  served_model_uncataloged: AUTO_TRANSIENT,
  auth_error: AUTO_TRANSIENT,
  locked_app_config_invalid: AUTO_TRANSIENT,
  candidate_provision_failed: AUTO_TRANSIENT,
  base_provision_failed: AUTO_TRANSIENT,
  key_oracle_protocol_failed: { resume: "auto", transient: false },
  non_finite_number: { resume: "auto", transient: false },
  harness_nondeterministic: { resume: "auto", transient: false },
  harness_regressions_unresolved: LIMIT,
  harness_not_applicable_rejected: ANSWER,
  // Resumes either way: with the harness turned on, or with an --answer that re-asks the harness writer.
  refactor_unverifiable: { resume: "auto", transient: false },
  proof_command_required: { resume: "proof_cfg", grantMinExtraRound: true },
  sweep_adapter_required: { resume: "sweep_cfg", grantMinExtraRound: true },
  proof_fix_limit_reached: LIMIT,
  grade_fix_limit_reached: LIMIT,
  sweep_fix_limit_reached: LIMIT,
  integrity_fix_limit_reached: LIMIT,
  review_round_limit_reached: LIMIT,
  ci_fix_limit_reached: LIMIT,
  key_spec_ambiguous: ANSWER,
  key_writer_disagreement: ANSWER,
  key_oracle_ambiguous: ANSWER,
  ambiguous_requires_owner: ANSWER,
  no_fixes_for_changes_verdict: ANSWER,
  checker_forbidden_tool: ANSWER,
  fix_proof_failed: { resume: "any" },
} as const satisfies Record<string, StopPolicy>;

export type StopReason = keyof typeof STOP_TABLE;

const DEFAULT_POLICY: StopPolicy = { resume: "any" };

export function getStopPolicy(reason: string): StopPolicy {
  return Object.prototype.hasOwnProperty.call(STOP_TABLE, reason) ? STOP_TABLE[reason as StopReason] : DEFAULT_POLICY;
}

export const isTransientStopReason = (reason: string): boolean => getStopPolicy(reason).transient === true;

export interface StopResumeInputFlags {
  readonly answer?: string;
  readonly extraRounds?: number;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly sweepConfig?: unknown;
}

export function evaluateStopResume(
  stop: Pick<RunStoppedRecord, "stopReason" | "stage">,
  input: StopResumeInputFlags | undefined,
  reviewLoop: ReviewLoopRecord | undefined,
  defaultReviewerMaxRounds: number,
): { readonly canResume: boolean; readonly grantedExtraRounds?: number } {
  const policy = getStopPolicy(stop.stopReason);
  const hasAnswer = Boolean(input?.answer);
  const canResume =
    policy.resume === "auto"
      ? true
      : policy.resume === "proof_cfg"
        ? Boolean(input?.proofCommands?.length)
        : policy.resume === "sweep_cfg"
          ? Boolean(input?.sweepConfig)
          : policy.resume === "limit"
            ? Boolean(input?.extraRounds && input.extraRounds >= 1) || hasAnswer
            : policy.resume === "answer"
              ? hasAnswer
              : Boolean(input);
  if (!canResume) return { canResume: false };
  let grantedExtraRounds = input?.extraRounds;
  if (policy.grantMinExtraRound && !grantedExtraRounds) grantedExtraRounds = 1;
  if (stop.stage === "review" && policy.resume !== "auto") {
    const used = reviewLoop?.rounds.length ?? 0;
    const max = reviewLoop?.maxRounds ?? defaultReviewerMaxRounds;
    if (used >= max && !grantedExtraRounds) grantedExtraRounds = 1;
  }
  return { canResume: true, grantedExtraRounds };
}

export interface StopOutcome {
  readonly stage: JournalStage;
  readonly stopReason: string;
  readonly question: string;
  readonly extra?: Partial<Omit<RunStoppedPayload, "stopReason" | "question">>;
}

export const TO_STOP_OUTCOME = Symbol("fullsend.toStopOutcome");

export interface StopConvertible {
  [TO_STOP_OUTCOME](stage: JournalStage, runId: string): StopOutcome;
}

export class StageScopedError extends Error {
  constructor(readonly stage: JournalStage, readonly causeError: unknown) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = "StageScopedError";
  }
}

export type ProvisionSide = "candidate" | "base";

export class ProvisionFailedError extends Error implements StopConvertible {
  readonly stopReason: "candidate_provision_failed" | "base_provision_failed";

  constructor(
    readonly side: ProvisionSide,
    readonly reason: string,
  ) {
    super(`Failed to provision ${side} checkout: ${reason}`);
    this.name = "ProvisionFailedError";
    this.stopReason = side === "candidate" ? "candidate_provision_failed" : "base_provision_failed";
  }

  [TO_STOP_OUTCOME](stage: JournalStage, runId: string): StopOutcome {
    return {
      stage,
      stopReason: this.stopReason,
      question: `Provisioning the ${this.side} checkout failed: ${this.reason}\nResume with \`fullsend resume ${runId}\`.`,
      extra: {
        error: this.message,
        details: {
          side: this.side,
          reason: this.reason,
        },
      },
    };
  }
}

export function errorToStop(
  stage: JournalStage,
  runId: string,
  err: unknown,
  ctx: { readonly runDir: string; readonly nextSeq: () => number; readonly writeAtomic: (p: string, body: string, mode: number) => void },
): StopOutcome {
  if (typeof err === "object" && err !== null && typeof (err as Partial<StopConvertible>)[TO_STOP_OUTCOME] === "function") {
    return (err as StopConvertible)[TO_STOP_OUTCOME](stage, runId);
  }
  const errorName = err instanceof Error && err.name ? err.name : typeof err;
  const errorMessage = err instanceof Error ? err.message : String(err);
  const errorStack = err instanceof Error && typeof err.stack === "string" && err.stack ? err.stack : undefined;
  const rawCause =
    err instanceof Error && "cause" in err && err.cause !== undefined
      ? err.cause instanceof Error
        ? `${err.cause.name}: ${err.cause.message}${err.cause.stack ? `\n${err.cause.stack}` : ""}`
        : String(err.cause)
      : undefined;
  const causeText = rawCause || undefined;
  const logsDir = join(ctx.runDir, "logs");
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  chmodSync(logsDir, 0o700);
  const logPath = join(logsDir, `stage-error-${stage}-${ctx.nextSeq()}.log`);
  const logBody = [
    `timestamp: ${new Date().toISOString()}`,
    `runId: ${runId}`,
    `stage: ${stage}`,
    `errorName: ${errorName}`,
    "",
    "--- message ---",
    errorMessage,
    ...(errorStack ? ["", "--- stack ---", errorStack] : []),
    ...(causeText ? ["", "--- cause ---", causeText] : []),
    "",
  ].join("\n");
  ctx.writeAtomic(logPath, logBody, 0o600);
  return {
    stage,
    stopReason: "unclassified_stage_error",
    question: `Stage '${stage}' stopped on an unclassified error (${errorName}): ${errorMessage}\nFull error log: ${logPath}\nResume with \`fullsend resume ${runId}\`.`,
    extra: omitUndefined({
      error: errorMessage,
      errorName,
      errorStack,
      logPath,
      details: omitUndefined({ error: errorMessage, errorName, errorStack, cause: causeText, logPath }),
    }),
  };
}
