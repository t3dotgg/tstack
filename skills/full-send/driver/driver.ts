import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Grader } from "./grader.ts";
import {
  formatRequestIssueTitle,
  GhIssueFiler,
  type IssueFiler,
  resolveBaseShaFromGit,
  resolveRepoSlugFromGit,
} from "./issue.ts";
import {
  acquireRunLock,
  appendJournalEntry,
  assertStateDirOutsideRepo,
  captureRequestVerbatim,
  generateRunId,
  isPidAlive,
  type JournalEntry,
  type JournalEventType,
  type JournalStage,
  readWorkerMeta,
  releaseRunLock,
  repairJournalTail,
  replayJournal,
  type ReplayedRunState,
  resolveRunPaths,
  resolveStateDir,
  type RunPaths,
  sha256Bytes,
  writeWorkerMeta,
} from "./journal.ts";
import { defaultLockPath, loadLockFile } from "./lock.ts";
import { type PreflightResult, runPreflight } from "./preflight.ts";
import {
  authenticateHeadless,
  getFileModeOctal,
  launchGuardedThread,
  McpClient,
  type McpToolCaller,
  type OrchestratorCapabilities,
  readServerRuntime,
  type SimpleJsonSchema,
  type TokenClaims,
} from "./t3.ts";

export type DriverCheckpoint =
  | `before_intent:${JournalStage}`
  | `after_intent:${JournalStage}`
  | `after_side_effect:${JournalStage}`
  | "after_progress:ready"
  | "before_finalize";

export interface InitializeRunOptions {
  readonly requestBytes: Uint8Array;
  readonly repoRoot?: string;
  readonly repoSlug?: string;
  readonly baseSha?: string;
  readonly stateDir?: string;
  readonly runId?: string;
  readonly env?: Record<string, string | undefined>;
}

export interface InitializedRun {
  readonly runId: string;
  readonly runPaths: RunPaths;
  readonly requestSha256: string;
  readonly baseSha: string;
  readonly repoRoot: string;
  readonly repoSlug: string;
}

export interface DriverOptions {
  readonly stateDir?: string;
  readonly lockPath?: string;
  readonly t3Home?: string;
  readonly mcpUrl?: string;
  readonly token?: string;
  readonly tokenClaims?: TokenClaims;
  readonly client?: McpToolCaller;
  readonly issueFiler?: IssueFiler;
  readonly grader?: Grader;
  readonly projectId?: string;
  readonly env?: Record<string, string | undefined>;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onCheckpoint?: (point: DriverCheckpoint) => Promise<void> | void;
}

export interface RunStatusReport {
  readonly runId: string;
  readonly runDir: string;
  readonly status: "running" | "completed" | "failed";
  readonly stage: JournalStage;
  readonly completedStages: ReadonlyArray<JournalStage>;
  readonly requestSha256?: string;
  readonly baseSha?: string;
  readonly repoSlug?: string;
  readonly issueUrl?: string;
  readonly issueNumber?: number;
  readonly bunPath?: string;
  readonly activeTransition?: string;
  readonly activeThreadId?: string;
  readonly workerPid?: number;
  readonly workerAlive: boolean;
  readonly truncatedTail: boolean;
  readonly lastError?: string;
  readonly lastSeq: number;
}

const READY_HANDOFF_SCHEMA: SimpleJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["status"],
  properties: {
    status: { type: "string", enum: ["ready"] },
  },
};

export function initializeRun(opts: InitializeRunOptions): InitializedRun {
  const env = opts.env ?? process.env;
  const repoRoot = resolve(opts.repoRoot?.trim() || process.cwd());
  const stateDir = resolveStateDir(opts.stateDir, env);
  assertStateDirOutsideRepo(stateDir, repoRoot);

  const runId = opts.runId?.trim() || generateRunId();
  const runPaths = resolveRunPaths(stateDir, runId);
  const baseSha = opts.baseSha?.trim() || resolveBaseShaFromGit(repoRoot);
  const repoSlug = opts.repoSlug?.trim() || env.FULLSEND_REPO?.trim() || resolveRepoSlugFromGit(repoRoot);
  const captured = captureRequestVerbatim(runPaths, opts.requestBytes);

  const entry: JournalEntry = {
    seq: 1,
    ts: new Date().toISOString(),
    runId,
    type: "run_created",
    stage: "intake",
    transitionId: `${runId}:init`,
    payload: {
      repoRoot,
      repoSlug,
      baseSha,
      requestPath: captured.requestPath,
      requestSha256: captured.requestSha256,
      requestBytesLength: captured.bytesLength,
    },
  };
  appendJournalEntry(runPaths.journalPath, entry);

  return {
    runId,
    runPaths,
    requestSha256: captured.requestSha256,
    baseSha,
    repoRoot,
    repoSlug,
  };
}

export function getRunStatus(
  runId: string,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): RunStatusReport {
  const resolvedStateDir = resolveStateDir(stateDir, env);
  const runPaths = resolveRunPaths(resolvedStateDir, runId);
  const replay = replayJournal(runPaths.journalPath);
  const meta = readWorkerMeta(runPaths.workerMetaPath);
  const workerPid = meta?.pid ?? replay.state.workerPid;
  const workerAlive = workerPid !== undefined ? isPidAlive(workerPid) : false;

  const progressThread =
    typeof replay.state.inFlightTransition?.progress?.threadId === "string"
      ? replay.state.inFlightTransition.progress.threadId
      : typeof replay.state.ready?.threadId === "string"
        ? replay.state.ready.threadId
        : undefined;

  return {
    runId,
    runDir: runPaths.runDir,
    status: replay.state.status,
    stage: replay.state.currentStage,
    completedStages: replay.state.completedStages,
    requestSha256: replay.state.requestSha256,
    baseSha: replay.state.baseSha,
    repoSlug: replay.state.repoSlug,
    issueUrl: replay.state.issue?.url,
    issueNumber: replay.state.issue?.number,
    bunPath: replay.state.bunPath,
    activeTransition: replay.state.inFlightTransition?.transitionId,
    activeThreadId: progressThread,
    workerPid,
    workerAlive,
    truncatedTail: replay.truncatedTail,
    lastError: replay.state.lastError,
    lastSeq: replay.state.lastSeq,
  };
}

async function openReadyMcpClient(
  opts: DriverOptions,
  stateDir: string,
  env: Record<string, string | undefined>,
): Promise<{ readonly client: McpToolCaller; readonly owned?: McpClient }> {
  if (opts.client) return { client: opts.client };
  const explicitMcpUrl = opts.mcpUrl?.trim() || env.FULLSEND_MCP_URL?.trim();
  const explicitToken = opts.token?.trim() || env.FULLSEND_MCP_TOKEN?.trim();
  const cachePath = join(stateDir, "token-cache.json");

  let mcpUrl: string;
  let origin: string;
  if (explicitMcpUrl) {
    mcpUrl = explicitMcpUrl;
    origin = new URL(mcpUrl).origin;
  } else {
    const runtime = readServerRuntime(opts.t3Home ?? env.T3CODE_HOME);
    origin = runtime.origin;
    mcpUrl = runtime.mcpUrl;
  }

  let token = explicitToken;
  if (!token) {
    const auth = await authenticateHeadless({ origin, cachePath, fetchImpl: opts.fetchImpl });
    token = auth.token;
  }
  const owned = new McpClient({ mcpUrl, token, fetchImpl: opts.fetchImpl });
  await owned.initialize();
  return { client: owned, owned };
}

export async function runDriver(runId: string, opts: DriverOptions = {}): Promise<ReplayedRunState> {
  const env = opts.env ?? process.env;
  const stateDir = resolveStateDir(opts.stateDir, env);
  const runPaths = resolveRunPaths(stateDir, runId);
  const issueFiler = opts.issueFiler ?? new GhIssueFiler();
  const lockPath = opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath();

  acquireRunLock(runPaths.lockPath);
  try {
    repairJournalTail(runPaths.journalPath);
    let replay = replayJournal(runPaths.journalPath);
    if (replay.nextAction.kind === "done") {
      return replay.state;
    }

    let nextSeq = replay.state.lastSeq + 1;
    const append = (
      type: JournalEventType,
      stage: JournalStage,
      transitionId: string,
      payload: Record<string, unknown>,
    ): void => {
      appendJournalEntry(runPaths.journalPath, {
        seq: nextSeq++,
        ts: new Date().toISOString(),
        runId,
        type,
        stage,
        transitionId,
        payload,
      });
    };

    const workerStartedAt = new Date().toISOString();
    writeWorkerMeta(runPaths.workerMetaPath, { pid: process.pid, startedAt: workerStartedAt });
    append("worker_started", replay.state.currentStage, `${runId}:worker:${process.pid}`, {
      pid: process.pid,
    });

    let cachedPreflight: PreflightResult | undefined;

    while (true) {
      replay = replayJournal(runPaths.journalPath);
      const { state, nextAction } = replay;
      if (nextAction.kind === "done") {
        return state;
      }

      if (nextAction.kind === "finalize_run") {
        await opts.onCheckpoint?.("before_finalize");
        append("run_completed", "ready", nextAction.transitionId, {
          completedStages: state.completedStages,
        });
        return replayJournal(runPaths.journalPath).state;
      }

      const { stage, transitionId, clientRequestId, attempt, recovering, progress } = nextAction;
      const alreadyInFlight = state.inFlightTransition?.transitionId === transitionId;
      if (!alreadyInFlight) {
        await opts.onCheckpoint?.(`before_intent:${stage}`);
        append("transition_started", stage, transitionId, {
          clientRequestId,
          attempt,
        });
      }
      await opts.onCheckpoint?.(`after_intent:${stage}`);

      if (stage === "intake") {
        let completedPayload: Record<string, unknown>;
        try {
          const requestBytes = readFileSync(runPaths.requestPath);
          const actualSha = sha256Bytes(requestBytes);
          if (state.requestSha256 && actualSha !== state.requestSha256) {
            throw new Error(
              `Request hash mismatch on disk: expected ${state.requestSha256}, observed ${actualSha}.`,
            );
          }
          const mode = getFileModeOctal(runPaths.requestPath);
          if (mode !== 0o600) {
            throw new Error(`Expected request.txt mode 0600, got 0${mode.toString(8)}.`);
          }
          const repoRoot = state.repoRoot ?? resolve(process.cwd());
          const baseSha = state.baseSha ?? resolveBaseShaFromGit(repoRoot);
          const repoSlug = state.repoSlug ?? resolveRepoSlugFromGit(repoRoot);
          completedPayload = {
            requestPath: runPaths.requestPath,
            requestSha256: actualSha,
            requestBytesLength: requestBytes.byteLength,
            repoRoot,
            repoSlug,
            baseSha,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          append("transition_failed", stage, transitionId, { error: message });
          append("run_failed", stage, transitionId, { error: message });
          throw err;
        }
        await opts.onCheckpoint?.("after_side_effect:intake");
        append("transition_completed", stage, transitionId, completedPayload);
        continue;
      }

      if (stage === "issue") {
        let completedPayload: Record<string, unknown>;
        try {
          const requestBytes = readFileSync(runPaths.requestPath);
          const requestSha256 = state.requestSha256 ?? sha256Bytes(requestBytes);
          if (sha256Bytes(requestBytes) !== requestSha256) {
            throw new Error("request.txt hash drifted before issue filing.");
          }
          const repoSlug = state.repoSlug;
          if (!repoSlug) throw new Error("Missing repoSlug in journal before issue stage.");

          let filed =
            recovering && issueFiler.findExistingIssue
              ? await issueFiler.findExistingIssue({
                  runId,
                  transitionId,
                  repo: repoSlug,
                  requestBytes,
                  requestSha256,
                })
              : null;

          if (!filed) {
            filed = await issueFiler.fileRequestIssue({
              runId,
              transitionId,
              repo: repoSlug,
              title: formatRequestIssueTitle(runId, requestBytes),
              requestBytes,
              requestSha256,
            });
          }

          if (filed.bodySha256 !== requestSha256) {
            throw new Error(
              `Filed issue body digest ${filed.bodySha256} does not match captured request ${requestSha256}.`,
            );
          }
          completedPayload = { issue: filed };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          append("transition_failed", stage, transitionId, { error: message });
          append("run_failed", stage, transitionId, { error: message });
          throw err;
        }
        await opts.onCheckpoint?.("after_side_effect:issue");
        append("transition_completed", stage, transitionId, completedPayload);
        continue;
      }

      if (stage === "preflight") {
        let preflight: PreflightResult;
        try {
          preflight = await runPreflight({
            lockPath,
            stateDir,
            t3Home: opts.t3Home,
            mcpUrl: opts.mcpUrl,
            token: opts.token,
            tokenClaims: opts.tokenClaims,
            client: opts.client,
            env,
            nowMs: opts.nowMs,
            fetchImpl: opts.fetchImpl,
          });
          if (!preflight.ok) {
            throw new Error(`Preflight refused run: ${preflight.errors.join("; ")}`);
          }
          cachedPreflight = preflight;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          append("transition_failed", stage, transitionId, { error: message });
          append("run_failed", stage, transitionId, { error: message });
          throw err;
        }
        await opts.onCheckpoint?.("after_side_effect:preflight");
        append("transition_completed", stage, transitionId, {
          bunPath: preflight.bunPath,
          lockPath: preflight.lockPath,
          lockSha256: preflight.lockSha256,
          origin: preflight.origin,
          tokenSid: preflight.tokenSid,
          tokenExpiresAt: preflight.tokenExpiresAt,
          warnings: preflight.warnings,
          roles: preflight.roles,
        });
        continue;
      }

      if (stage === "ready") {
        let ownedClient: McpClient | undefined;
        let threadId = typeof progress?.threadId === "string" ? progress.threadId : undefined;
        let threadRunId = typeof progress?.threadRunId === "string" ? progress.threadRunId : undefined;
        let readyPayload: Record<string, unknown>;

        try {
          const conn = await openReadyMcpClient(opts, stateDir, env);
          ownedClient = conn.owned;
          const client = conn.client;

          if (!threadId) {
            const loadedLock = cachedPreflight?.lock ?? loadLockFile(lockPath).lock;
            const caps =
              cachedPreflight?.capabilities ??
              ((await client.callTool("orchestrator_capabilities", {})) as unknown as OrchestratorCapabilities);
            const launched = await launchGuardedThread(client, caps, {
              title: `fullsend-ready-${runId}`,
              modelSelection: loadedLock.roles.builder,
              clientRequestId,
              runtimeMode: "approval-required",
              workspaceStrategy: { type: "root" },
              ...(opts.projectId ? { projectId: opts.projectId } : {}),
              outputSchema: READY_HANDOFF_SCHEMA,
              message: `Full-send skeleton handoff checkpoint for run ${runId} (request_sha256=${state.requestSha256 ?? ""}).`,
            });
            threadId = String(launched.threadId ?? "");
            if (!threadId) throw new Error("t3_thread_launch returned no threadId.");
            threadRunId = typeof launched.runId === "string" ? launched.runId : undefined;
            append("transition_progress", stage, transitionId, {
              threadId,
              ...(threadRunId ? { threadRunId } : {}),
              clientRequestId,
            });
          }

          await opts.onCheckpoint?.("after_progress:ready");

          const waited = await client.callTool("t3_thread_wait", {
            threadId,
            ...(threadRunId ? { runId: threadRunId } : {}),
            untilOutput: true,
            timeoutMs: 30_000,
          });
          readyPayload = {
            threadId,
            ...(threadRunId ? { threadRunId } : {}),
            clientRequestId,
            status: typeof waited.status === "string" ? waited.status : "ready",
            output: waited.output ?? null,
          };
        } catch (err) {
          // Re-throw simulated checkpoint crashes without recording transition_failed.
          if (opts.onCheckpoint && err instanceof Error && err.name === "SimulatedCrashError") {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          append("transition_failed", stage, transitionId, { error: message });
          append("run_failed", stage, transitionId, { error: message });
          throw err;
        } finally {
          if (ownedClient) await ownedClient.close();
        }
        await opts.onCheckpoint?.("after_side_effect:ready");
        append("transition_completed", stage, transitionId, readyPayload);
      }
    }
  } finally {
    releaseRunLock(runPaths.lockPath);
  }
}
