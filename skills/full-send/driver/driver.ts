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
  isPidAlive,
  type JournalEntry,
  type JournalEventType,
  type JournalStage,
  readWorkerMeta,
  repairJournalTail,
  replayJournal,
  type ReplayedRunState,
  reserveRunDir,
  resolveGitTopLevel,
  resolveRunPaths,
  resolveStateDir,
  type RunPaths,
  sha256Bytes,
  writeWorkerMeta,
} from "./journal.ts";
import { defaultLockPath } from "./lock.ts";
import { type PreflightResult, runPreflight } from "./preflight.ts";
import {
  authenticateHeadless,
  decodeTokenClaims,
  getFileModeOctal,
  launchGuardedThread,
  McpClient,
  type McpToolCaller,
  readServerRuntime,
  type SimpleJsonSchema,
  type TokenClaims,
  validateJsonSchema,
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
  readonly projectId?: string;
  readonly lockPath?: string;
  readonly mcpUrl?: string;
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
  readonly projectId?: string;
  readonly lockPath: string;
  readonly mcpUrl?: string;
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
  readonly projectId?: string;
  readonly mcpUrl?: string;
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
  const repoRoot = resolveGitTopLevel(opts.repoRoot?.trim() || process.cwd());
  const stateDir = resolveStateDir(opts.stateDir, env);
  assertStateDirOutsideRepo(stateDir, repoRoot);

  const runId = opts.runId?.trim() || generateRunId();
  const runPaths = resolveRunPaths(stateDir, runId);
  const baseSha = opts.baseSha?.trim() || resolveBaseShaFromGit(repoRoot);
  const repoSlug = opts.repoSlug?.trim() || env.FULLSEND_REPO?.trim() || resolveRepoSlugFromGit(repoRoot);
  const projectId = opts.projectId?.trim() || env.FULLSEND_PROJECT_ID?.trim() || undefined;
  const lockPath = resolve(opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath());
  const mcpUrl = opts.mcpUrl?.trim() || env.FULLSEND_MCP_URL?.trim() || undefined;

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
      repoRoot,
      repoSlug,
      baseSha,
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
    repoRoot,
    repoSlug,
    projectId,
    lockPath,
    mcpUrl,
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
    projectId: replay.state.projectId,
    mcpUrl: replay.state.mcpUrl,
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

async function openMcpClient(
  opts: DriverOptions,
  stateDir: string,
  env: Record<string, string | undefined>,
): Promise<{ readonly client: McpToolCaller; readonly owned?: McpClient; readonly tokenClaims?: TokenClaims }> {
  if (opts.client) {
    const claims =
      opts.tokenClaims ??
      (opts.token?.trim() ? decodeTokenClaims(opts.token.trim()) : undefined);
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
  const owned = new McpClient({ mcpUrl, token, fetchImpl: opts.fetchImpl });
  await owned.initialize();
  return { client: owned, owned, tokenClaims: claims };
}

async function resolveProjectIdForRepo(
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
        const effectiveLockPath = state.lockPath ?? cliLockPath;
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
            fetchImpl: runOpts.fetchImpl,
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
          const conn = await openMcpClient(runOpts, stateDir, env);
          ownedClient = conn.owned;
          const client = conn.client;

          if (!threadId) {
            const effectiveProjectId = runOpts.projectId?.trim() || state.projectId || env.FULLSEND_PROJECT_ID?.trim();
            if (!effectiveProjectId) {
              throw new Error("Missing projectId in journal before ready stage.");
            }
            let activePreflight = cachedPreflight;
            if (!activePreflight) {
              const effectiveLockPath = state.lockPath ?? cliLockPath;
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
                fetchImpl: runOpts.fetchImpl,
              });
              if (!activePreflight.ok) {
                throw new Error(`Resume preflight refused launch: ${activePreflight.errors.join("; ")}`);
              }
              if (state.lockSha256 && activePreflight.lockSha256 !== state.lockSha256) {
                throw new Error(
                  `Lock file digest changed since preflight: expected ${state.lockSha256}, observed ${activePreflight.lockSha256 ?? "none"}.`,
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

          const waited = await client.callTool("t3_thread_wait", {
            threadId,
            ...(threadRunId ? { runId: threadRunId } : {}),
            untilOutput: true,
            timeoutMs: 30_000,
          });
          if (waited.timedOut === true) {
            throw new Error(
              `t3_thread_wait timed out for thread '${threadId}' (run=${threadRunId ?? "latest"}); run remains resumable.`,
            );
          }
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
    lockHandle.release();
  }
}

async function createAndVerifyIssue(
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
