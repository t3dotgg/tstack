import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  formatRequestIssueTitle,
  GhIssueFiler,
  type FiledIssue,
  type IssueFiler,
  resolveBaseShaFromGit,
  resolveRepoSlugFromGit,
} from "./issue.ts";
import {
  acquireRunLock,
  appendJournalEntry,
  assertStateDirOutsideRepo,
  canonicalizePath,
  captureRequestVerbatim,
  generateRunId,
  type GradeConfigRecord,
  isPidAlive,
  type JournalEntry,
  type JournalEventType,
  type JournalStage,
  type PipelineMode,
  readWorkerMeta,
  repairJournalTail,
  replayJournal,
  type ReplayedRunState,
  reserveRunDir,
  resolveGitTopLevel,
  resolveRunPaths,
  resolveStateDir,
  type RunPaths,
  type RunStatus,
  sha256Bytes,
  type SweepConfigRecord,
  writeFileAtomic,
  writeWorkerMeta,
} from "./journal.ts";
import { defaultLockPath, matchesPinnedLockDigest, readLockFileRaw } from "./lock.ts";
import { checkTokenExpiry, type PreflightResult, runPreflight } from "./preflight.ts";
import {
  authenticateHeadless,
  decodeTokenClaims,
  getFileModeOctal,
  launchGuardedThread,
  McpClient,
  type McpToolCaller,
  readServerRuntime,
  type SimpleJsonSchema,
  ThreadStalledError,
  type TokenClaims,
  validateJsonSchema,
  waitWithStallDetection,
} from "./t3.ts";

export type DriverCheckpoint =
  | `before_intent:${JournalStage}`
  | `after_intent:${JournalStage}`
  | `after_side_effect:${JournalStage}`
  | "after_dispatch:issue"
  | "after_created:issue"
  | "after_progress:ready"
  | "before_finalize";

export interface InitializeRunOptions {
  readonly requestBytes: Uint8Array;
  readonly repoRoot?: string;
  readonly repoSlug?: string;
  readonly baseSha?: string;
  readonly baseBranch?: string;
  readonly projectId?: string;
  readonly lockPath?: string;
  readonly mcpUrl?: string;
  readonly stateDir?: string;
  readonly runId?: string;
  readonly mode?: PipelineMode;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly gradeConfig?: GradeConfigRecord;
  readonly sweepConfig?: SweepConfigRecord;
  readonly env?: Record<string, string | undefined>;
}

export interface InitializedRun {
  readonly runId: string;
  readonly runPaths: RunPaths;
  readonly requestSha256: string;
  readonly baseSha: string;
  readonly baseBranch?: string;
  readonly repoRoot: string;
  readonly repoSlug: string;
  readonly projectId?: string;
  readonly lockPath: string;
  readonly mcpUrl?: string;
  readonly mode: PipelineMode;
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
  readonly projectId?: string;
  readonly allowIssueRetry?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly nowMs?: number;
  readonly tokenWarnWindowMs?: number;
  readonly waitTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onCheckpoint?: (point: DriverCheckpoint) => Promise<void> | void;
}

export interface RunStatusReport {
  readonly runId: string;
  readonly runDir: string;
  readonly status: RunStatus;
  readonly pipelineMode: PipelineMode;
  readonly stage: JournalStage;
  readonly completedStages: ReadonlyArray<JournalStage>;
  readonly requestSha256?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly repoSlug?: string;
  readonly projectId?: string;
  readonly mcpUrl?: string;
  readonly issueUrl?: string;
  readonly issueNumber?: number;
  readonly prUrl?: string;
  readonly prNumber?: number;
  readonly mergeSha?: string;
  readonly stopReason?: string;
  readonly stopQuestion?: string;
  readonly tokenExpiresAt?: string;
  readonly warnings: ReadonlyArray<string>;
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
  const repoRoot = resolveGitTopLevel(opts.repoRoot?.trim() || process.cwd());
  const stateDir = resolveStateDir(opts.stateDir, env);
  assertStateDirOutsideRepo(stateDir, repoRoot);

  const runId = opts.runId?.trim() || generateRunId();
  const runPaths = resolveRunPaths(stateDir, runId, { mode: "create" });
  const baseSha = opts.baseSha?.trim() || resolveBaseShaFromGit(repoRoot);
  const baseBranch = opts.baseBranch?.trim() || undefined;
  const repoSlug = opts.repoSlug?.trim() || env.FULLSEND_REPO?.trim() || resolveRepoSlugFromGit(repoRoot);
  const projectId = opts.projectId?.trim() || env.FULLSEND_PROJECT_ID?.trim() || undefined;
  const lockPath = resolve(opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath());
  const mcpUrl = opts.mcpUrl?.trim() || env.FULLSEND_MCP_URL?.trim() || undefined;
  const mode: PipelineMode = opts.mode ?? "skeleton";

  // Exclusively reserve the run directory before writing any state (refuses duplicate run IDs).
  reserveRunDir(runPaths);
  const captured = captureRequestVerbatim(runPaths, opts.requestBytes);

  const entry: JournalEntry = {
    seq: 1,
    ts: new Date().toISOString(),
    runId,
    type: "run_created",
    stage: "intake",
    transitionId: `${runId}:init`,
    payload: {
      ...(mode === "full" ? { pipelineMode: "full" } : {}),
      repoRoot,
      repoSlug,
      baseSha,
      ...(baseBranch ? { baseBranch } : {}),
      ...(opts.proofCommands && opts.proofCommands.length > 0 ? { proofCommands: [...opts.proofCommands] } : {}),
      ...(opts.gradeConfig ? { gradeConfig: opts.gradeConfig } : {}),
      ...(opts.sweepConfig ? { sweepConfig: opts.sweepConfig } : {}),
      ...(projectId ? { projectId } : {}),
      lockPath,
      ...(mcpUrl ? { mcpUrl } : {}),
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
    ...(baseBranch ? { baseBranch } : {}),
    repoRoot,
    repoSlug,
    projectId,
    lockPath,
    mcpUrl,
    mode,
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
      : typeof replay.state.runStopped?.threadId === "string"
        ? replay.state.runStopped.threadId
        : typeof replay.state.build?.threadId === "string"
          ? replay.state.build.threadId
          : typeof replay.state.ready?.threadId === "string"
            ? replay.state.ready.threadId
            : undefined;

  return {
    runId,
    runDir: runPaths.runDir,
    status: replay.state.status,
    pipelineMode: replay.state.pipelineMode,
    stage: replay.state.currentStage,
    completedStages: replay.state.completedStages,
    requestSha256: replay.state.requestSha256,
    baseSha: replay.state.baseSha,
    ...(replay.state.headSha ? { headSha: replay.state.headSha } : {}),
    ...(replay.state.branch ? { branch: replay.state.branch } : {}),
    ...(replay.state.baseBranch ? { baseBranch: replay.state.baseBranch } : {}),
    repoSlug: replay.state.repoSlug,
    projectId: replay.state.projectId,
    mcpUrl: replay.state.mcpUrl,
    issueUrl: replay.state.issue?.url,
    issueNumber: replay.state.issue?.number,
    ...(replay.state.pr?.url ? { prUrl: replay.state.pr.url } : {}),
    ...(replay.state.pr?.number !== undefined ? { prNumber: replay.state.pr.number } : {}),
    ...(replay.state.merge?.mergeCommitSha ? { mergeSha: replay.state.merge.mergeCommitSha } : {}),
    ...(replay.state.runStopped?.stopReason ? { stopReason: replay.state.runStopped.stopReason } : {}),
    ...(replay.state.runStopped?.question ? { stopQuestion: replay.state.runStopped.question } : {}),
    ...(replay.state.tokenExpiresAt ? { tokenExpiresAt: replay.state.tokenExpiresAt } : {}),
    warnings: replay.state.warnings,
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

export async function openMcpClient(
  opts: DriverOptions,
  stateDir: string,
  env: Record<string, string | undefined>,
): Promise<{ readonly client: McpToolCaller; readonly owned?: McpClient; readonly tokenClaims?: TokenClaims }> {
  const nowMs = opts.nowMs ?? Date.now();
  if (opts.client) {
    const claims =
      opts.tokenClaims ??
      (opts.token?.trim() ? decodeTokenClaims(opts.token.trim()) : undefined);
    if (claims) {
      const check = checkTokenExpiry(claims, nowMs, opts.tokenWarnWindowMs);
      if (!check.ok && check.error) {
        throw new Error(check.error);
      }
    }
    return { client: opts.client, tokenClaims: claims };
  }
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
  let claims = opts.tokenClaims;
  if (!token) {
    const auth = await authenticateHeadless({ origin, cachePath, fetchImpl: opts.fetchImpl });
    token = auth.token;
    claims = auth.claims;
  } else if (!claims) {
    claims = decodeTokenClaims(token);
  }
  // Validate token expiry strictly BEFORE opening/initializing any MCP session.
  if (claims) {
    const check = checkTokenExpiry(claims, nowMs, opts.tokenWarnWindowMs);
    if (!check.ok && check.error) {
      throw new Error(check.error);
    }
  }
  const owned = new McpClient({ mcpUrl, token, fetchImpl: opts.fetchImpl });
  await owned.initialize();
  return { client: owned, owned, tokenClaims: claims };
}

export async function resolveProjectIdForRepo(
  repoRoot: string,
  opts: DriverOptions,
  stateDir: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  const canonicalRepo = canonicalizePath(repoRoot);
  const conn = await openMcpClient(opts, stateDir, env);
  try {
    let cursor: number | undefined;
    const seenCursors = new Set<number>();
    while (true) {
      const res = await conn.client.callTool(
        "t3_project_list",
        cursor !== undefined ? { cursor } : {},
      );
      const projects = Array.isArray((res as { projects?: unknown }).projects)
        ? ((res as { projects: ReadonlyArray<Record<string, unknown>> }).projects)
        : [];
      for (const proj of projects) {
        if (typeof proj.id === "string" && typeof proj.workspaceRoot === "string" && proj.workspaceRoot.trim()) {
          if (canonicalizePath(proj.workspaceRoot) === canonicalRepo) {
            return proj.id;
          }
        }
      }
      const nextCursor = (res as { nextCursor?: unknown }).nextCursor;
      if (typeof nextCursor !== "number" || !Number.isInteger(nextCursor) || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    throw new Error(
      `No T3 project registered for '${canonicalRepo}'; pass --project-id <id> or register the repo in T3 first.`,
    );
  } finally {
    if (conn.owned) await conn.owned.close();
  }
}

export async function runDriver(runId: string, opts: DriverOptions = {}): Promise<ReplayedRunState> {
  const env = opts.env ?? process.env;
  const stateDir = resolveStateDir(opts.stateDir, env);
  const runPaths = resolveRunPaths(stateDir, runId);
  const issueFiler = opts.issueFiler ?? new GhIssueFiler();
  const cliLockPath = opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath();

  if (!existsSync(runPaths.runDir)) {
    throw new Error(`Run '${runId}' does not exist at '${runPaths.runDir}'.`);
  }

  const lockHandle = acquireRunLock(runPaths.lockPath);
  try {
    repairJournalTail(runPaths.journalPath);
    let replay = replayJournal(runPaths.journalPath);
    if (replay.nextAction.kind === "done") {
      return replay.state;
    }
    const effectiveMcpUrl = opts.mcpUrl?.trim() || replay.state.mcpUrl || env.FULLSEND_MCP_URL?.trim();
    const runOpts: DriverOptions = effectiveMcpUrl ? { ...opts, mcpUrl: effectiveMcpUrl } : opts;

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

    if (replay.state.status === "stopped" && replay.state.runStopped) {
      const stop = replay.state.runStopped;
      append("stop_resumed", stop.stage, `${runId}:stop-resumed:${stop.stoppedSeq}`, {
        stopSeq: stop.stoppedSeq,
        stopReason: stop.stopReason,
      });
      replay = replayJournal(runPaths.journalPath);
    }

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

      const { stage, transitionId, clientRequestId, attempt, progress } = nextAction;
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
          const repoRoot = state.repoRoot ?? resolveGitTopLevel(process.cwd());
          const baseSha = state.baseSha ?? resolveBaseShaFromGit(repoRoot);
          const repoSlug = state.repoSlug ?? resolveRepoSlugFromGit(repoRoot);
          const projectId =
            runOpts.projectId?.trim() ||
            state.projectId ||
            env.FULLSEND_PROJECT_ID?.trim() ||
            (await resolveProjectIdForRepo(repoRoot, runOpts, stateDir, env));
          completedPayload = {
            requestPath: runPaths.requestPath,
            requestSha256: actualSha,
            requestBytesLength: requestBytes.byteLength,
            repoRoot,
            repoSlug,
            baseSha,
            projectId,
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

          const phase = typeof progress?.phase === "string" ? progress.phase : undefined;
          const persistedNumber = typeof progress?.number === "number" ? progress.number : undefined;
          let filed: FiledIssue | null = null;

          if (phase === "created" && persistedNumber !== undefined) {
            if (issueFiler.verifyRequestIssue) {
              filed = await issueFiler.verifyRequestIssue({
                repo: repoSlug,
                number: persistedNumber,
                requestBytes,
                requestSha256,
              });
            } else if (issueFiler.findExistingIssue) {
              filed = await issueFiler.findExistingIssue({
                runId,
                transitionId,
                repo: repoSlug,
                requestBytes,
                requestSha256,
              });
            }
            if (!filed) {
              throw new Error(`Persisted issue #${persistedNumber} in ${repoSlug} could not be verified.`);
            }
          } else if (phase === "create_dispatched") {
            if (issueFiler.findExistingIssue) {
              filed = await issueFiler.findExistingIssue({
                runId,
                transitionId,
                repo: repoSlug,
                requestBytes,
                requestSha256,
              });
            }
            if (!filed) {
              if (!opts.allowIssueRetry) {
                throw new Error(
                  `Pending issue creation for run '${runId}' is ambiguous (not found in ${repoSlug} issue list); re-run resume to reconcile or pass --allow-issue-retry after confirming no issue exists.`,
                );
              }
              filed = await createAndVerifyIssue(
                issueFiler,
                {
                  runId,
                  transitionId,
                  repo: repoSlug,
                  title: formatRequestIssueTitle(runId, requestBytes),
                  requestBytes,
                  requestSha256,
                },
                (created) => {
                  append("transition_progress", stage, transitionId, {
                    phase: "created",
                    number: created.number,
                    url: created.url,
                  });
                },
                () => opts.onCheckpoint?.("after_created:issue"),
              );
            }
          } else {
            append("transition_progress", stage, transitionId, { phase: "create_dispatched" });
            await opts.onCheckpoint?.("after_dispatch:issue");
            filed = await createAndVerifyIssue(
              issueFiler,
              {
                runId,
                transitionId,
                repo: repoSlug,
                title: formatRequestIssueTitle(runId, requestBytes),
                requestBytes,
                requestSha256,
              },
              (created) => {
                append("transition_progress", stage, transitionId, {
                  phase: "created",
                  number: created.number,
                  url: created.url,
                });
              },
              () => opts.onCheckpoint?.("after_created:issue"),
            );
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
        const snapshotAlreadyExists = existsSync(runPaths.lockSnapshotPath);
        const effectiveLockPath = snapshotAlreadyExists
          ? runPaths.lockSnapshotPath
          : (state.lockPath ?? cliLockPath);
        try {
          preflight = await runPreflight({
            lockPath: effectiveLockPath,
            stateDir,
            t3Home: runOpts.t3Home,
            mcpUrl: runOpts.mcpUrl,
            token: runOpts.token,
            tokenClaims: runOpts.tokenClaims,
            client: runOpts.client,
            env,
            nowMs: runOpts.nowMs,
            tokenWarnWindowMs: runOpts.tokenWarnWindowMs,
            fetchImpl: runOpts.fetchImpl,
          });
          if (!preflight.ok) {
            throw new Error(`Preflight refused run: ${preflight.errors.join("; ")}`);
          }
          if (!preflight.lockBytes) {
            throw new Error(`Preflight succeeded without lock file bytes for '${preflight.lockPath}'.`);
          }
          // R-P13: Snapshot validated lock.json once into <runDir>/lock.json so neither target-repo edits
          // nor a crash between snapshot write and transition_completed can replace the run's pinned lock.
          if (!snapshotAlreadyExists) {
            writeFileAtomic(runPaths.lockSnapshotPath, preflight.lockBytes, 0o600);
          }
          cachedPreflight = { ...preflight, lockPath: runPaths.lockSnapshotPath };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          append("transition_failed", stage, transitionId, { error: message });
          append("run_failed", stage, transitionId, { error: message });
          throw err;
        }
        await opts.onCheckpoint?.("after_side_effect:preflight");
        append("transition_completed", stage, transitionId, {
          bunPath: preflight.bunPath,
          lockPath: runPaths.lockSnapshotPath,
          sourceLockPath: snapshotAlreadyExists ? (state.lockPath ?? preflight.lockPath) : preflight.lockPath,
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
          const conn = await openMcpClient(runOpts, stateDir, env);
          ownedClient = conn.owned;
          const client = conn.client;

          if (!threadId) {
            const effectiveProjectId = runOpts.projectId?.trim() || state.projectId || env.FULLSEND_PROJECT_ID?.trim();
            if (!effectiveProjectId) {
              throw new Error("Missing projectId in journal before ready stage.");
            }
            const effectiveLockPath = existsSync(runPaths.lockSnapshotPath)
              ? runPaths.lockSnapshotPath
              : (state.lockPath ?? cliLockPath);
            let activePreflight = cachedPreflight;
            if (!activePreflight) {
              activePreflight = await runPreflight({
                lockPath: effectiveLockPath,
                stateDir,
                t3Home: runOpts.t3Home,
                mcpUrl: runOpts.mcpUrl,
                token: runOpts.token,
                tokenClaims: conn.tokenClaims,
                client,
                env,
                nowMs: runOpts.nowMs,
                tokenWarnWindowMs: runOpts.tokenWarnWindowMs,
                fetchImpl: runOpts.fetchImpl,
              });
              if (!activePreflight.ok) {
                throw new Error(`Resume preflight refused launch: ${activePreflight.errors.join("; ")}`);
              }
              if (
                !matchesPinnedLockDigest(
                  state.lockSha256,
                  activePreflight.lockSha256,
                  activePreflight.legacyLockSha256Candidates,
                )
              ) {
                throw new Error(
                  `Lock file digest changed since preflight: expected ${state.lockSha256}, observed ${activePreflight.lockSha256 ?? "none"}.`,
                );
              }
              const newWarnings = activePreflight.warnings.filter((w) => !state.warnings.includes(w));
              if (newWarnings.length > 0) {
                append("token_warning_recorded", stage, `${transitionId}:token-warning`, {
                  ...(activePreflight.tokenSid ? { tokenSid: activePreflight.tokenSid } : {}),
                  ...(activePreflight.tokenExpiresAt ? { tokenExpiresAt: activePreflight.tokenExpiresAt } : {}),
                  warnings: newWarnings,
                });
              }
            } else {
              let raw: ReturnType<typeof readLockFileRaw>;
              try {
                raw = readLockFileRaw(effectiveLockPath);
              } catch (readErr) {
                throw new Error(
                  `Failed to read lock file (${effectiveLockPath}): ${readErr instanceof Error ? readErr.message : String(readErr)}`,
                );
              }
              if (!matchesPinnedLockDigest(state.lockSha256, raw.lockSha256, raw.legacyLockSha256Candidates)) {
                throw new Error(
                  `Lock file digest changed since preflight: expected ${state.lockSha256}, observed ${raw.lockSha256}.`,
                );
              }
            }
            const loadedLock = activePreflight.lock!;
            const caps = activePreflight.capabilities!;

            const launched = await launchGuardedThread(client, caps, {
              title: `fullsend-ready-${runId}`,
              projectId: effectiveProjectId,
              modelSelection: loadedLock.roles.builder,
              clientRequestId,
              runtimeMode: "approval-required",
              workspaceStrategy: { type: "root" },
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

          const waited = await waitWithStallDetection(client, {
            threadId,
            runId: threadRunId,
            untilOutput: true,
            timeoutMs: runOpts.waitTimeoutMs ?? 30_000,
            rewaitOnTimeout: false,
            stage: "ready",
            timeoutMessage: `t3_thread_wait timed out for thread '${threadId}' (run=${threadRunId ?? "latest"}); run remains resumable.`,
          });
          const schemaCheck = validateJsonSchema(waited.output, READY_HANDOFF_SCHEMA);
          if (!schemaCheck.ok) {
            throw new Error(
              `Ready handoff output failed schema validation: ${schemaCheck.errors.join("; ")}`,
            );
          }
          readyPayload = {
            threadId,
            ...(threadRunId ? { threadRunId } : {}),
            clientRequestId,
            status: typeof waited.status === "string" ? waited.status : "ready",
            output: waited.output,
          };
        } catch (err) {
          if (err instanceof ThreadStalledError && err.stopReason === "stalled_on_approval") {
            append("run_stopped", stage, `${transitionId}:stalled`, {
              stopReason: err.stopReason,
              threadId: err.threadId,
              ...(err.runId ? { threadRunId: err.runId } : {}),
              pendingRequestCount: err.pendingRequestCount,
              ...(err.threadStatus ? { threadStatus: err.threadStatus } : {}),
              question: err.question,
            });
            return replayJournal(runPaths.journalPath).state;
          }
          const finalErr =
            err instanceof ThreadStalledError && err.stopReason === "wait_timeout"
              ? new Error(err.message)
              : err;
          const message = finalErr instanceof Error ? finalErr.message : String(finalErr);
          append("transition_failed", stage, transitionId, { error: message });
          append("run_failed", stage, transitionId, { error: message });
          throw finalErr;
        } finally {
          if (ownedClient) await ownedClient.close();
        }
        await opts.onCheckpoint?.("after_side_effect:ready");
        append("transition_completed", stage, transitionId, readyPayload);
      }
    }
  } finally {
    lockHandle.release();
  }
}

export async function createAndVerifyIssue(
  issueFiler: IssueFiler,
  input: {
    readonly runId: string;
    readonly transitionId: string;
    readonly repo: string;
    readonly title: string;
    readonly requestBytes: Uint8Array;
    readonly requestSha256: string;
  },
  onCreated: (created: { readonly number: number; readonly url: string }) => void,
  afterCreatedCheckpoint: () => Promise<void> | void,
): Promise<FiledIssue> {
  if (issueFiler.createRequestIssue && issueFiler.verifyRequestIssue) {
    const created = await issueFiler.createRequestIssue(input);
    onCreated(created);
    await afterCreatedCheckpoint();
    return issueFiler.verifyRequestIssue({
      repo: input.repo,
      number: created.number,
      requestBytes: input.requestBytes,
      requestSha256: input.requestSha256,
    });
  }
  const filed = await issueFiler.fileRequestIssue(input);
  onCreated({ number: filed.number, url: filed.url });
  await afterCreatedCheckpoint();
  return filed;
}
