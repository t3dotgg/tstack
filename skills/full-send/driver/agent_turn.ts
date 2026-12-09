import type { T3ThreadWaitReply } from "./t3_port.ts";
import { type McpToolCaller, ThreadStalledError, waitWithStallDetection, type WaitWithStallDetectionParams } from "./t3.ts";

// One builder agent turn as a state machine whose only stored position is the phase:
// initial > repair (same thread, once) > retry (fresh thread or turn, once) > exhausted.
export type AgentTurnPhase = "initial" | "repair" | "retry";
const NEXT_PHASE = { initial: "repair", repair: "retry", retry: undefined } as const;
const WAIT_LABEL = { initial: "builder turn", repair: "builder repair turn", retry: "builder fresh retry" } as const;

export interface AgentTurnRef {
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly worktreePath?: string;
}

export interface AgentTurnProgress extends AgentTurnRef {
  readonly recoveryPhase?: AgentTurnPhase;
  readonly firstThreadId?: string;
  readonly firstError?: string;
}

type TurnCheck<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };
type Exhausted = AgentTurnRef & { readonly firstThreadId: string; readonly lastError: string; readonly firstError?: string };

export interface AgentTurnSpec<T> {
  readonly client: McpToolCaller;
  readonly stage: string;
  readonly wait: (turn: AgentTurnRef) => Omit<WaitWithStallDetectionParams, "threadId" | "runId" | "untilOutput">;
  // When set, a turn that went idle without output is an invalid result with this defect instead of a throw.
  readonly idleNoOutputDefect?: string;
  readonly dispatch: () => Promise<AgentTurnRef>;
  readonly validate: (waited: T3ThreadWaitReply) => TurnCheck<T>;
  // Without recovery, the first invalid result throws.
  readonly recovery?: {
    readonly repair: (turn: AgentTurnRef, defect: string) => Promise<AgentTurnRef>;
    readonly retry: (turn: AgentTurnRef, defect: string) => Promise<AgentTurnRef>;
    readonly exhausted: (info: Exhausted) => Error;
  };
  readonly resume?: Partial<AgentTurnProgress>;
  readonly onProgress?: (update: AgentTurnProgress) => void;
}

export async function runAgentTurn<T>(spec: AgentTurnSpec<T>): Promise<AgentTurnRef & { readonly value: T }> {
  let phase: AgentTurnPhase = spec.resume?.recoveryPhase ?? "initial";
  let { threadId, threadRunId, worktreePath, firstError } = spec.resume ?? {};
  let firstThreadId = spec.resume?.firstThreadId ?? threadId;
  if (phase === "initial" && (!threadId || !threadRunId)) {
    ({ threadId, threadRunId, worktreePath } = await spec.dispatch());
    firstThreadId = firstThreadId ?? threadId;
    spec.onProgress?.({
      threadId,
      ...(threadRunId ? { threadRunId } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      recoveryPhase: "initial",
      firstThreadId,
    });
  }
  for (;;) {
    if (!threadId) throw new Error(`Cannot wait on ${WAIT_LABEL[phase]} for '${spec.stage}' without threadId.`);
    let res: TurnCheck<T>;
    try {
      const turn = { threadId, threadRunId, ...(worktreePath ? { worktreePath } : {}) };
      res = spec.validate(
        await waitWithStallDetection(spec.client, { threadId, runId: threadRunId, untilOutput: true, ...spec.wait(turn) }),
      );
    } catch (err) {
      const idle = err instanceof ThreadStalledError && err.idleMissingOutput === true;
      if (spec.idleNoOutputDefect === undefined || !idle) throw err;
      res = { ok: false, error: spec.idleNoOutputDefect };
    }
    if (res.ok) return { value: res.value, threadId, threadRunId, ...(worktreePath ? { worktreePath } : {}) };
    if (!spec.recovery) throw new Error(res.error);
    if (phase === "initial") firstError = res.error;
    const next = NEXT_PHASE[phase];
    if (!next) {
      const firstThread = firstThreadId ?? threadId;
      throw spec.recovery.exhausted({
        threadId,
        firstThreadId: firstThread,
        lastError: res.error,
        ...(firstError ? { firstError } : {}),
      });
    }
    const nextTurn = await spec.recovery[next]({ threadId, threadRunId, ...(worktreePath ? { worktreePath } : {}) }, res.error);
    threadId = nextTurn.threadId;
    threadRunId = nextTurn.threadRunId;
    worktreePath = nextTurn.worktreePath ?? worktreePath;
    phase = next;
    const progress = { recoveryPhase: phase, firstThreadId: firstThreadId ?? threadId, firstError };
    spec.onProgress?.({
      threadId,
      ...(threadRunId ? { threadRunId } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...progress,
    });
  }
}
