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

interface CheckRecords {
  readonly proof: ReplayedRunState["proofs"][number];
  readonly grade: ReplayedRunState["grades"][number];
  readonly sweep: ReplayedRunState["sweeps"][number];
  readonly integrity: ReplayedRunState["integrityRuns"][number];
}

type CheckRow<S extends VerifyCheckStage> = {
  readonly records: (state: ReplayedRunState) => ReadonlyArray<CheckRecords[S]>;
  /** Pass, failure, and fixable failure; a resume that supplied new config asks for a rerun, any other asks for a fix. */
  readonly passed: (r: CheckRecords[S]) => boolean;
  readonly failed: (r: CheckRecords[S]) => boolean;
  readonly fixable: (r: CheckRecords[S]) => boolean;
  readonly resumeRequestsFix: (r: StopResumedRecord) => boolean;
};

const CHECK_ROWS: { readonly [S in VerifyCheckStage]: CheckRow<S> } = {
  proof: { records: (s) => s.proofs, passed: (r) => r.passed, failed: (r) => !r.passed, fixable: (r) => !r.passed && r.commands.length > 0, resumeRequestsFix: (r) => !r.proofCommands },
  grade: { records: (s) => s.grades, passed: (r) => r.status === "passed" || r.status === "skipped_no_contract", failed: (r) => r.status === "failed", fixable: (r) => r.status === "failed", resumeRequestsFix: (r) => !r.legacyGradeConfig },
  sweep: { records: (s) => s.sweeps, passed: (r) => r.status === "passed" || r.status === "skipped", failed: (r) => r.status === "failed", fixable: (r) => r.status === "failed", resumeRequestsFix: (r) => !r.sweepConfig },
  integrity: { records: (s) => s.integrityRuns, passed: (r) => r.status === "clean" || r.status === "passed", failed: (r) => r.status === "changes_required", fixable: (r) => r.status === "changes_required", resumeRequestsFix: () => true },
};

/** Where a verification check stands on one head, derived from the reduced journal state. */
export interface CheckPosition<S extends VerifyCheckStage> {
  /** The first record that passed the check on this head. */
  readonly passed?: CheckRecords[S];
  /** The latest record on this head, when it failed and a fix-requesting resume of the stage came after it. */
  readonly awaitingFix?: CheckRecords[S];
  /** Failed records for the check across all heads. */
  readonly failedCount: number;
}

export function checkPosition<S extends VerifyCheckStage>(state: ReplayedRunState, stage: S, headSha: string): CheckPosition<S> {
  const row = CHECK_ROWS[stage] as unknown as CheckRow<S>;
  const records = row.records(state);
  const onHead = records.filter((r) => r.headSha === headSha);
  const latest = onHead.at(-1);
  const awaitingFix =
    latest !== undefined &&
    row.fixable(latest) &&
    state.stopResumptions.some((r) => r.stage === stage && r.recordedSeq > latest.recordedSeq && row.resumeRequestsFix(r));
  const passed = onHead.find((r) => row.passed(r));
  return {
    ...(passed ? { passed } : {}),
    ...(awaitingFix ? { awaitingFix: latest } : {}),
    failedCount: records.filter((r) => row.failed(r)).length,
  };
}

/** What a check supplies; the pass shortcut and the resumed limit fix are read from its position. */
export interface VerificationCheckSpec<S extends VerifyCheckStage> {
  readonly id: S;
  readonly maxFixRounds: number;
  readonly passedPayload: (passed: CheckRecords[S], headSha: string) => Readonly<Record<string, unknown>>;
  readonly limitFix: (state: ReplayedRunState, failure: CheckRecords[S], failedCount: number, headSha: string) => CheckFixSpec;
  readonly run: VerificationCheck["run"];
}

export function defineVerificationCheck<S extends VerifyCheckStage>(spec: VerificationCheckSpec<S>): VerificationCheck {
  return {
    id: spec.id,
    maxFixRounds: spec.maxFixRounds,
    run: spec.run,
    passedOnHead: (state, headSha) => {
      const { passed } = checkPosition(state, spec.id, headSha);
      return passed ? spec.passedPayload(passed, headSha) : undefined;
    },
    resumedLimitFix: (state, headSha) => {
      const { awaitingFix, failedCount } = checkPosition(state, spec.id, headSha);
      return awaitingFix ? spec.limitFix(state, awaitingFix, failedCount, headSha) : undefined;
    },
  };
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
