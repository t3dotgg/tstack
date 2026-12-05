/**
 * Shared verify-and-fix check loop for proof, grade, sweep, integrity, and CI.
 *
 * Owns: pass-on-this-head shortcut, limit-resumption fix dispatch, failure limit
 * stop vs. durable fix dispatch, transition_completed emission, and stage checkpoints.
 */

import type {
  JournalEventPayloadMap,
  JournalStage,
  PendingFixRecord,
  ReplayedRunState,
  RunStoppedPayload,
  StopResumedRecord,
} from "./journal_events.ts";

export type VerifyCheckStage = "proof" | "grade" | "sweep" | "integrity";
export type CheckLoopStage = VerifyCheckStage | "ci_wait";

export interface CheckFixSpec {
  readonly attempt: number;
  readonly feedback: string;
  readonly failedRuleIds?: ReadonlyArray<string>;
  readonly failingChecks?: ReadonlyArray<string>;
}

export interface CheckFailure {
  readonly failedCount: number;
  readonly stopReason?: string;
  readonly limitQuestion: string;
  readonly limitExtra?: Partial<Omit<RunStoppedPayload, "stopReason" | "question">>;
  readonly fix: CheckFixSpec;
}

export type CheckRunOutcome =
  | { readonly kind: "passed"; readonly completedPayload: Readonly<Record<string, unknown>> }
  | { readonly kind: "failed"; readonly failure: CheckFailure }
  | { readonly ok: false; readonly stoppedState: ReplayedRunState };

export interface VerificationCheck {
  readonly id: VerifyCheckStage;
  readonly maxFixRounds: number;
  readonly passedOnHead: (state: ReplayedRunState, headSha: string) => Readonly<Record<string, unknown>> | undefined;
  readonly resumedLimitFix: (state: ReplayedRunState, headSha: string) => CheckFixSpec | undefined;
  readonly run: (state: ReplayedRunState, headSha: string) => Promise<CheckRunOutcome>;
}

export interface CheckLoopHost {
  readonly replayState: () => ReplayedRunState;
  readonly inStage: <T>(stage: JournalStage, fn: () => Promise<T>) => Promise<T>;
  readonly checkpoint: (point: `before_stage:${VerifyCheckStage}` | `after_stage:${VerifyCheckStage}`) => Promise<void>;
  readonly appendCompleted: (stage: VerifyCheckStage, payload: JournalEventPayloadMap["transition_completed"]) => void;
  readonly stopCycle: (
    stage: CheckLoopStage,
    stopReason: string,
    question: string,
    extra?: Partial<Omit<RunStoppedPayload, "stopReason" | "question">>,
  ) => { readonly ok: false; readonly stoppedState: ReplayedRunState };
  readonly dispatchFix: (
    stage: PendingFixRecord["stage"],
    fix: CheckFixSpec,
  ) => Promise<{ readonly newHeadSha: string; readonly claims?: ReadonlyArray<string> }>;
}

export type CheckStepResult =
  | { readonly ok: true; readonly restart?: boolean; readonly newHeadSha?: string; readonly claims?: ReadonlyArray<string> }
  | { readonly ok: false; readonly stoppedState: ReplayedRunState };

export function hasResumedAfterSeq(
  state: ReplayedRunState,
  stage: VerifyCheckStage,
  recordedSeq: number,
  extraPred?: (r: StopResumedRecord) => boolean,
): boolean {
  return state.stopResumptions.some(
    (r) => r.stage === stage && r.recordedSeq > recordedSeq && (!extraPred || extraPred(r)),
  );
}

export async function applyCheckFailure(
  stage: CheckLoopStage,
  maxFixRounds: number,
  failure: CheckFailure,
  host: Pick<CheckLoopHost, "stopCycle" | "dispatchFix">,
): Promise<
  | { readonly ok: true; readonly newHeadSha: string; readonly claims?: ReadonlyArray<string> }
  | { readonly ok: false; readonly stoppedState: ReplayedRunState }
> {
  if (failure.failedCount > maxFixRounds) {
    const reason = failure.stopReason ?? `${stage === "ci_wait" ? "ci" : stage}_fix_limit_reached`;
    return host.stopCycle(stage, reason, failure.limitQuestion, failure.limitExtra);
  }
  const fixed = await host.dispatchFix(stage, failure.fix);
  return { ok: true, newHeadSha: fixed.newHeadSha, claims: fixed.claims };
}

export async function runVerificationCheck(
  check: VerificationCheck,
  headSha: string,
  host: CheckLoopHost,
): Promise<CheckStepResult> {
  return host.inStage(check.id, async (): Promise<CheckStepResult> => {
    const state = host.replayState();
    const alreadyPassed = check.passedOnHead(state, headSha);
    if (alreadyPassed) {
      if (!state.completedStages.includes(check.id)) host.appendCompleted(check.id, alreadyPassed);
      return { ok: true };
    }
    await host.checkpoint(`before_stage:${check.id}`);
    const resumedFix = check.resumedLimitFix(state, headSha);
    if (resumedFix && resumedFix.attempt <= check.maxFixRounds) {
      const fixed = await host.dispatchFix(check.id, resumedFix);
      return { ok: true, restart: true, newHeadSha: fixed.newHeadSha, claims: fixed.claims };
    }
    const outcome = await check.run(state, headSha);
    if ("ok" in outcome) return outcome;
    if (outcome.kind === "failed") {
      const handled = await applyCheckFailure(check.id, check.maxFixRounds, outcome.failure, host);
      return handled.ok ? { ok: true, restart: true, newHeadSha: handled.newHeadSha, claims: handled.claims } : handled;
    }
    if (!state.completedStages.includes(check.id)) host.appendCompleted(check.id, outcome.completedPayload);
    await host.checkpoint(`after_stage:${check.id}`);
    return { ok: true };
  });
}
