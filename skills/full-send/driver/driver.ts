import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type FiledIssue,
  type IssueFiler,
  resolveBaseShaFromGit,
  resolveRepoSlugFromGit,
} from "./issue.ts";
import {
  appendJournalEntry,
  assertStateDirOutsideRepo,
  canonicalizePath,
  captureRequestVerbatim,
  generateRunId,
  isPidAlive,
  JOURNAL_SCHEMA_VERSION,
  type JournalEntry,
  type JournalStage,
  type PipelineMode,
  readWorkerMeta,
  replayJournal,
  reserveRunDir,
  resolveGitTopLevel,
  resolveRunPaths,
  resolveStateDir,
  type RunPaths,
  type RunStatus,
  type SplitParentRecord,
  type SweepConfigRecord,
} from "./journal.ts";
import { defaultLockPath } from "./lock.ts";
import { checkTokenExpiry } from "./preflight.ts";
import { readOriginThreadIdFromEnv } from "./run_report.ts";
import { createT3Port } from "./t3_port.ts";
import {
  authenticateHeadless,
  decodeTokenClaims,
  McpClient,
  type McpToolCaller,
  readServerRuntime,
  type TokenClaims,
} from "./t3.ts";

export interface InitializeRunOptions {
  readonly requestBytes: Uint8Array;
  readonly repoRoot?: string;
  readonly repoSlug?: string;
  readonly baseSha?: string;
  readonly baseBranch?: string;
  readonly projectId?: string;
  readonly lockPath?: string;
  readonly driverCommitSha?: string;
  readonly driverTreeSha?: string;
  readonly driverDirty?: boolean;
  readonly mcpUrl?: string;
  readonly stateDir?: string;
  readonly runId?: string;
  readonly mode?: PipelineMode;
  readonly proofCommands?: ReadonlyArray<string>;
  readonly sweepConfig?: SweepConfigRecord;
  readonly env?: Record<string, string | undefined>;
  /** The split stage's child run for one part of a parent run. */
  readonly splitParent?: SplitParentRecord;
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
  readonly driverCommitSha?: string;
  readonly driverTreeSha?: string;
  readonly driverDirty?: boolean;
  readonly mcpUrl?: string;
  readonly originThreadId?: string;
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
  readonly correctionStatus?: string;
  readonly correctionCandidatesCount?: number;
  readonly correctionPrUrls?: ReadonlyArray<string>;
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

const FULL_SHA_RE = /^[0-9a-f]{40}$/u;
const E2E_TREE_PATH = "skills/full-send";
const LOCK_PATH_SUFFIX = ["skills", "full-send", "driver", "lock.json"] as const;

export interface DriverRevision {
  readonly driverCommitSha?: string;
  readonly driverTreeSha?: string;
  readonly driverDirty?: boolean;
}

function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function runGitIn(repoDir: string, args: ReadonlyArray<string>): { readonly exitCode: number; readonly stdout: string } {
  const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], {
    env: cleanGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString("utf8") };
}

function driverRepoFromLockPath(lockPath: string): string | undefined {
  let cursor = canonicalizePath(lockPath);
  for (let i = LOCK_PATH_SUFFIX.length - 1; i >= 0; i -= 1) {
    if (basename(cursor) !== LOCK_PATH_SUFFIX[i]) return undefined;
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
  return cursor;
}

function defaultDriverRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function readDriverRevisionFromRepo(repoDir: string): DriverRevision | undefined {
  if (!existsSync(repoDir)) return undefined;
  const canonicalRepo = canonicalizePath(repoDir);
  const top = runGitIn(canonicalRepo, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim() || canonicalizePath(top.stdout.trim()) !== canonicalRepo) {
    return undefined;
  }
  const head = runGitIn(canonicalRepo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const commitSha = head.stdout.trim();
  if (head.exitCode !== 0 || !FULL_SHA_RE.test(commitSha)) {
    return undefined;
  }
  const tree = runGitIn(canonicalRepo, ["rev-parse", "--verify", "--quiet", `HEAD:${E2E_TREE_PATH}`]);
  const treeSha = tree.stdout.trim();
  if (tree.exitCode !== 0 || !FULL_SHA_RE.test(treeSha)) {
    return undefined;
  }
  const treeType = runGitIn(canonicalRepo, ["cat-file", "-t", treeSha]);
  if (treeType.exitCode !== 0 || treeType.stdout.trim() !== "tree") {
    return undefined;
  }
  const status = runGitIn(canonicalRepo, ["status", "--porcelain", "--untracked-files=all", "--", E2E_TREE_PATH]);
  const driverDirty = status.exitCode !== 0 || status.stdout.trim().length > 0;
  return {
    driverCommitSha: commitSha,
    driverTreeSha: treeSha,
    ...(driverDirty ? { driverDirty: true } : {}),
  };
}

export function resolveDriverRevision(lockPath: string): DriverRevision {
  const fromLock = driverRepoFromLockPath(lockPath);
  if (fromLock) {
    const rev = readDriverRevisionFromRepo(fromLock);
    if (rev) return rev;
  }
  return readDriverRevisionFromRepo(defaultDriverRepoRoot()) ?? {};
}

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
  const originThreadId = opts.splitParent ? undefined : readOriginThreadIdFromEnv(env);
  const mode: PipelineMode = opts.mode ?? "full";
  const hasExplicitRevision =
    opts.driverCommitSha !== undefined ||
    opts.driverTreeSha !== undefined ||
    opts.driverDirty !== undefined;
  const driverRevision: DriverRevision =
    hasExplicitRevision || opts.splitParent
      ? {
          ...(opts.driverCommitSha?.trim() ? { driverCommitSha: opts.driverCommitSha.trim() } : {}),
          ...(opts.driverTreeSha?.trim() ? { driverTreeSha: opts.driverTreeSha.trim() } : {}),
          ...(opts.driverDirty === true ? { driverDirty: true } : {}),
        }
      : resolveDriverRevision(lockPath);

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
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      pipelineMode: mode,
      repoRoot,
      repoSlug,
      baseSha,
      ...(baseBranch ? { baseBranch } : {}),
      ...(opts.proofCommands && opts.proofCommands.length > 0 ? { proofCommands: [...opts.proofCommands] } : {}),
      ...(opts.sweepConfig ? { sweepConfig: opts.sweepConfig } : {}),
      ...(projectId ? { projectId } : {}),
      lockPath,
      ...(driverRevision.driverCommitSha ? { driverCommitSha: driverRevision.driverCommitSha } : {}),
      ...(driverRevision.driverTreeSha ? { driverTreeSha: driverRevision.driverTreeSha } : {}),
      ...(driverRevision.driverDirty ? { driverDirty: true } : {}),
      ...(mcpUrl ? { mcpUrl } : {}),
      ...(originThreadId ? { originThreadId } : {}),
      requestPath: captured.requestPath,
      requestSha256: captured.requestSha256,
      requestBytesLength: captured.bytesLength,
      ...(opts.splitParent ? { splitParent: opts.splitParent } : {}),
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
    ...(driverRevision.driverCommitSha ? { driverCommitSha: driverRevision.driverCommitSha } : {}),
    ...(driverRevision.driverTreeSha ? { driverTreeSha: driverRevision.driverTreeSha } : {}),
    ...(driverRevision.driverDirty ? { driverDirty: true } : {}),
    mcpUrl,
    ...(originThreadId ? { originThreadId } : {}),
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
    ...(replay.state.correctionLoop ? { correctionStatus: replay.state.correctionLoop.status } : {}),
    ...(replay.state.correctionLoop ? { correctionCandidatesCount: replay.state.correctionLoop.candidates.length } : {}),
    ...(replay.state.correctionLoop
      ? (() => {
          const urls = replay.state.correctionLoop.results
            .flatMap((r) => [r.pr_url, r.bstack_pr_url])
            .filter((u): u is string => Boolean(u));
          return urls.length > 0 ? { correctionPrUrls: urls } : {};
        })()
      : {}),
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
  const port = createT3Port(conn.client);
  try {
    let cursor: number | undefined;
    const seenCursors = new Set<number>();
    while (true) {
      const page = await port.listProjects(cursor !== undefined ? { cursor } : undefined);
      for (const proj of page.projects) {
        if (proj.workspaceRoot?.trim() && canonicalizePath(proj.workspaceRoot) === canonicalRepo) {
          return proj.id;
        }
      }
      if (page.nextCursor === null || seenCursors.has(page.nextCursor)) {
        break;
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new Error(
      `No T3 project registered for '${canonicalRepo}'; pass --project-id <id> or register the repo in T3 first.`,
    );
  } finally {
    if (conn.owned) await conn.owned.close();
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
