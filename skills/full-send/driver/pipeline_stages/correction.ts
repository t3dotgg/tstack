import { runAgentTurn } from "../agent_turn.ts";
import {
  buildCorrectionLoopBrief,
  CORRECTION_LOOP_OUTPUT_SCHEMA,
  type CorrectionLoopOutput,
  type CorrectionLoopPaths,
  detectCorrectionCandidates,
  resolveCorrectionLoopPaths,
  validateCorrectionLoopOutput,
} from "../correction.ts";
import {
  type CorrectionCandidate,
  type ReplayedRunState,
  replayJournal,
} from "../journal.ts";
import type { LockFile } from "../lock.ts";
import { createT3Port } from "../t3_port.ts";
import { launchGuardedThread, type McpToolCaller, type OrchestratorCapabilities } from "../t3.ts";
import { CheckpointCrashError, type PipelineContext, type PipelineStage } from "./context.ts";

export interface CorrectionRunnerContext {
  readonly runId: string;
  readonly runDir: string;
  readonly repoRoot: string;
  readonly repoSlug: string;
  readonly projectId?: string;
  readonly mergedPrNumber?: number;
  readonly mergedPrUrl?: string;
  readonly mergeCommitSha?: string;
  readonly candidates: ReadonlyArray<CorrectionCandidate>;
  readonly paths: CorrectionLoopPaths;
  readonly brief: string;
  readonly client?: McpToolCaller;
  readonly capabilities?: OrchestratorCapabilities;
  readonly lock?: LockFile;
  readonly waitTimeoutMs?: number;
  readonly runtimeMode?: "approval-required" | "auto" | "full-access";
  readonly env: Record<string, string | undefined>;
}

export interface CorrectionRunnerResult {
  readonly output: CorrectionLoopOutput;
  readonly threadId?: string;
  readonly threadRunId?: string;
}

export type CorrectionRunner = (
  ctx: CorrectionRunnerContext,
) => Promise<CorrectionRunnerResult> | CorrectionRunnerResult;

export async function runDefaultT3CorrectionLoop(
  ctx: CorrectionRunnerContext,
): Promise<CorrectionRunnerResult> {
  if (!ctx.client) {
    throw new Error("Cannot run default T3 correction-loop handoff without an authenticated MCP client.");
  }
  if (!ctx.capabilities) {
    throw new Error("Cannot run default T3 correction-loop handoff without T3 orchestrator capabilities.");
  }
  if (!ctx.lock) {
    throw new Error("Cannot run default T3 correction-loop handoff without a loaded lock.json.");
  }
  if (!ctx.projectId) {
    throw new Error("Cannot run default T3 correction-loop handoff without a T3 projectId.");
  }
  const role = ctx.lock.roles.builder;
  const port = createT3Port(ctx.client);
  const expectedKeys = ctx.candidates.map((c) => c.key);
  const runtimeMode = ctx.runtimeMode ?? "full-access";
  const waitTimeoutMs = ctx.waitTimeoutMs ?? role.timeoutMs;
  const baseClientRequestId = `fullsend:${ctx.runId}:correction`;
  const client = ctx.client;
  const capabilities = ctx.capabilities;
  const projectId = ctx.projectId;

  const result = await runAgentTurn<CorrectionLoopOutput>({
    client,
    stage: "correction",
    wait: () => ({ timeoutMs: waitTimeoutMs }),
    idleNoOutputDefect:
      "The correction-loop turn went idle without submitting structured JSON output via `t3_submit_output`.",
    dispatch: async () => {
      const launched = await launchGuardedThread(client, capabilities, {
        projectId,
        title: `fullsend:${ctx.runId}:correction-loop`,
        message: ctx.brief,
        modelSelection: role,
        runtimeMode,
        workspaceStrategy: { type: "root" },
        outputSchema: CORRECTION_LOOP_OUTPUT_SCHEMA,
        clientRequestId: baseClientRequestId,
      });
      if (!launched.threadId) {
        throw new Error("t3_thread_launch returned no threadId for correction-loop handoff.");
      }
      return { threadId: launched.threadId, threadRunId: launched.runId };
    },
    validate: (waited) => {
      const check = validateCorrectionLoopOutput(waited.output, expectedKeys, ctx.mergedPrUrl);
      if (!check.ok) {
        return { ok: false, error: check.errors.join("; ") };
      }
      return { ok: true, value: check.value };
    },
    recovery: {
      repair: async (turn, defect) => {
        const sent = await port.sendThread({
          threadId: turn.threadId,
          message: [
            "Your previous correction-loop submission failed validation:",
            defect,
            "",
            `Cover every candidate_key exactly once (${expectedKeys.join(", ")}) and submit valid JSON via \`t3_submit_output\`.`,
            "Remember: NEVER merge any rule PR, and NEVER modify the PR that just merged.",
          ].join("\n"),
          outputSchema: CORRECTION_LOOP_OUTPUT_SCHEMA,
          clientRequestId: `${baseClientRequestId}:repair`,
        });
        return { threadId: turn.threadId, threadRunId: sent.runId };
      },
      retry: async (_turn, defect) => {
        const launched = await launchGuardedThread(client, capabilities, {
          projectId,
          title: `fullsend:${ctx.runId}:correction-loop:retry`,
          message: `${ctx.brief}\n## Previous Attempt Validation Error\n${defect}\n`,
          modelSelection: role,
          runtimeMode,
          workspaceStrategy: { type: "root" },
          outputSchema: CORRECTION_LOOP_OUTPUT_SCHEMA,
          clientRequestId: `${baseClientRequestId}:retry`,
        });
        if (!launched.threadId) {
          throw new Error("t3_thread_launch returned no threadId for correction-loop retry.");
        }
        return { threadId: launched.threadId, threadRunId: launched.runId };
      },
      exhausted: (info) =>
        new Error(
          `Correction-loop agent failed to submit valid structured output after repair and retry (thread ${info.threadId}): ${info.lastError}`,
        ),
    },
  });

  return {
    output: result.value,
    threadId: result.threadId,
    threadRunId: result.threadRunId,
  };
}

export const correctionStage: PipelineStage = {
  id: "correction",
  async run(ctx: PipelineContext): Promise<ReplayedRunState | undefined> {
    const {
      runId,
      opts,
      env,
      stateDir,
      runPaths,
      append,
      checkpoint,
      ensureMcp,
      inStage,
    } = ctx;

    const currentState = replayJournal(runPaths.journalPath).state;
    if (currentState.completedStages.includes("correction")) {
      return undefined;
    }

    await inStage("correction", async () => {
      await checkpoint("before_stage:correction");
      const freshState = replayJournal(runPaths.journalPath).state;

      // Preserve any already-recorded terminal correction outcome across a crash between
      // `correction_loop_recorded` and `transition_completed` — never re-detect or overwrite it.
      if (
        freshState.correctionLoop &&
        freshState.correctionLoop.status !== "detected"
      ) {
        append("transition_completed", "correction", `${runId}:correction:completed`, {
          status: freshState.correctionLoop.status,
          candidatesCount: freshState.correctionLoop.candidates.length,
          ...(freshState.correctionLoop.error ? { error: freshState.correctionLoop.error } : {}),
        });
        await checkpoint("after_stage:correction");
        return;
      }

      const detection =
        freshState.correctionLoop && freshState.correctionLoop.status === "detected"
          ? {
              candidates: freshState.correctionLoop.candidates,
              dedupedKeys: freshState.correctionLoop.dedupedKeys,
              cappedKeys: freshState.correctionLoop.cappedKeys,
              scannedPriorRuns: freshState.correctionLoop.scannedPriorRuns,
            }
          : detectCorrectionCandidates({
              state: freshState,
              stateDir,
              threshold: opts.correctionCategoryThreshold,
              maxCandidates: opts.maxCorrectionCandidates,
            });

      if (detection.candidates.length === 0) {
        append("correction_loop_recorded", "correction", `${runId}:correction:recorded`, {
          status: "skipped_no_candidates",
          candidates: [],
          results: [],
          dedupedKeys: detection.dedupedKeys,
          cappedKeys: detection.cappedKeys,
          scannedPriorRuns: detection.scannedPriorRuns,
          summary:
            detection.dedupedKeys.length > 0
              ? `No new correction-loop candidates (${detection.dedupedKeys.length} deduped against prior runs).`
              : "No repeated-mistake correction-loop candidates detected.",
        });
        append("transition_completed", "correction", `${runId}:correction:completed`, {
          status: "skipped_no_candidates",
          candidatesCount: 0,
        });
        await checkpoint("after_stage:correction");
        return;
      }

      if (!freshState.correctionLoop || freshState.correctionLoop.status !== "detected") {
        append("correction_candidates_detected", "correction", `${runId}:correction:detected`, {
          candidates: detection.candidates,
          dedupedKeys: detection.dedupedKeys,
          cappedKeys: detection.cappedKeys,
          scannedPriorRuns: detection.scannedPriorRuns,
        });
      }

      const repoRoot = freshState.repoRoot ?? process.cwd();
      const repoSlug = freshState.repoSlug ?? "unknown";
      const paths = resolveCorrectionLoopPaths(repoRoot, env);
      const brief = buildCorrectionLoopBrief({
        runId,
        repoRoot,
        repoSlug,
        mergedPrNumber: freshState.merge?.prNumber ?? freshState.pr?.number,
        mergedPrUrl: freshState.merge?.prUrl ?? freshState.pr?.url,
        mergeCommitSha: freshState.merge?.mergeCommitSha,
        candidates: detection.candidates,
        paths,
      });

      const runner: CorrectionRunner = ctx.correctionRunner ?? runDefaultT3CorrectionLoop;
      try {
        let client: McpToolCaller | undefined;
        let capabilities: OrchestratorCapabilities | undefined;
        let lock: LockFile | undefined;
        if (!ctx.correctionRunner) {
          const mcp = await ensureMcp("correction");
          client = mcp.client;
          capabilities = mcp.preflight.capabilities;
          lock = mcp.preflight.lock;
        }
        const ran = await runner({
          runId,
          runDir: runPaths.runDir,
          repoRoot,
          repoSlug,
          projectId: freshState.projectId,
          mergedPrNumber: freshState.merge?.prNumber ?? freshState.pr?.number,
          mergedPrUrl: freshState.merge?.prUrl ?? freshState.pr?.url,
          mergeCommitSha: freshState.merge?.mergeCommitSha,
          candidates: detection.candidates,
          paths,
          brief,
          ...(client ? { client } : {}),
          ...(capabilities ? { capabilities } : {}),
          ...(lock ? { lock } : {}),
          waitTimeoutMs: opts.waitPollTimeoutMs ?? opts.waitTimeoutMs,
          runtimeMode: opts.checkerRuntimeMode,
          env,
        });

        const expectedKeys = detection.candidates.map((c) => c.key);
        const validated = validateCorrectionLoopOutput(
          ran.output,
          expectedKeys,
          freshState.merge?.prUrl ?? freshState.pr?.url,
        );
        if (!validated.ok) {
          throw new Error(`Invalid correction-loop output: ${validated.errors.join("; ")}`);
        }

        append("correction_loop_recorded", "correction", `${runId}:correction:recorded`, {
          status: "routed",
          candidates: detection.candidates,
          results: validated.value.results,
          dedupedKeys: detection.dedupedKeys,
          cappedKeys: detection.cappedKeys,
          scannedPriorRuns: detection.scannedPriorRuns,
          summary: validated.value.summary,
          ...(ran.threadId ? { threadId: ran.threadId } : {}),
          ...(ran.threadRunId ? { threadRunId: ran.threadRunId } : {}),
          ...(paths.skillPath ? { skillPath: paths.skillPath } : {}),
          ...(paths.bstackRepoRoot ? { bstackRepoRoot: paths.bstackRepoRoot } : {}),
        });
        append("transition_completed", "correction", `${runId}:correction:completed`, {
          status: "routed",
          candidatesCount: detection.candidates.length,
        });
      } catch (err) {
        if (err instanceof CheckpointCrashError) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        // Main PR is already merged; record any handoff or preflight refusal (including
        // PipelineInvariantError on a changed/missing pinned lock) as `failed` so the run
        // still finalizes cleanly and surfaces the detected candidates + error in `fullsend report`.
        append("correction_loop_recorded", "correction", `${runId}:correction:recorded`, {
          status: "failed",
          candidates: detection.candidates,
          results: [],
          dedupedKeys: detection.dedupedKeys,
          cappedKeys: detection.cappedKeys,
          scannedPriorRuns: detection.scannedPriorRuns,
          error: errMsg,
          ...(paths.skillPath ? { skillPath: paths.skillPath } : {}),
          ...(paths.bstackRepoRoot ? { bstackRepoRoot: paths.bstackRepoRoot } : {}),
        });
        append("transition_completed", "correction", `${runId}:correction:completed`, {
          status: "failed",
          candidatesCount: detection.candidates.length,
          error: errMsg,
        });
      }
      await checkpoint("after_stage:correction");
    });

    return undefined;
  },
};
