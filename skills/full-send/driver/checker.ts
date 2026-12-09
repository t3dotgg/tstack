import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BRIEF_SEPARATOR, CHECKER_SCRATCH_DIR, CLAIMS_HEADING, formatCheckerScratchRuleLine, verifyBriefIntegrity } from "./brief.ts";
import {
  CheckerForbiddenToolError,
  type CheckerForbiddenToolErrorInit,
  FORBIDDEN_CHECKER_TOOLS,
  scanCheckerActivityForForbiddenTools,
  scanCheckerTranscriptAndPersist,
  type ScanAndPersistTranscriptResult,
} from "./checker_transcript.ts";
import { isRecord, omitUndefined, readNonEmpty, readString, readTrimmed } from "./codec.ts";
import {
  appendJournalEvent,
  assertStateDirOutsideRepo,
  canonicalizePath,
  type CheckerForbiddenToolViolation,
  type CheckerJournalEventType,
  type CheckerRunRecord,
  effectiveAssignment,
  isDynamicLock,
  type JournalEventPayloadMap,
  type JournalStage,
  type ReplayedRunState,
  replayJournalIfPresent,
  sha256Bytes,
} from "./journal.ts";
import { type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";
import type { SlotName } from "./graph.ts";
import { getSlotConfig, type LockFile, type RoleLockConfig, softCapMs } from "./lock.ts";
import {
  assertReservationEpochFresh,
  checkServedModelConsistency,
  executeWithSlotFailover,
  resolvedRouteKey,
  StaleEpochFenceError,
} from "./routing.ts";
import {
  type CheckerOutputByRole,
  type CheckerRole,
  FULL_SHA_RE,
  getCheckerOutputSchema,
  isCheckerRole,
  type ReviewerOutput,
  validateCheckerOutput,
} from "./schemas.ts";
import {
  capabilitiesSupportsEffectiveAccess,
  CheckerCapExceededError,
  type CheckerCapKind,
  classifyThreadInspectionIdleState,
  createProject,
  createWallBudgetGuard,
  deleteProject,
  inspectThreadStallState,
  interruptThread,
  launchGuardedThread,
  McpToolError,
  type McpToolCaller,
  type ModelSelection,
  type OrchestratorCapabilities,
  ThreadStalledError,
  TokenExpiredError,
  validateModelSelection,
  WaitAbortedError,
  type WallBudgetGuard,
  waitWithStallDetection,
} from "./t3.ts";
import {
  createT3Port,
  type T3ListedProject,
  type T3ListedThread,
  type T3ThreadItem,
  type T3ThreadLaunchReply,
  type T3ThreadSendReply,
  type T3ThreadWaitReply,
} from "./t3_port.ts";

export {
  CheckerForbiddenToolError,
  type CheckerForbiddenToolErrorInit,
  FORBIDDEN_CHECKER_TOOLS,
  scanCheckerActivityForForbiddenTools,
};

export interface CheckerRunawayErrorInit {
  readonly role: CheckerRole;
  readonly capKind: CheckerCapKind;
  readonly threadId: string;
  readonly firstThreadId: string;
  readonly firstAttemptOutcome?: "capped" | "no_output";
  readonly firstCapKind?: CheckerCapKind;
  readonly capMs: number;
  readonly elapsedMs: number;
  readonly baseClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly cleanupPending?: boolean;
  readonly bothInterrupted?: boolean;
  readonly question?: string;
}

export class CheckerRunawayError extends Error {
  readonly role: CheckerRole;
  readonly capKind: CheckerCapKind;
  readonly threadId: string;
  readonly firstThreadId: string;
  readonly firstAttemptOutcome: "capped" | "no_output";
  readonly firstCapKind?: CheckerCapKind;
  readonly capMs: number;
  readonly elapsedMs: number;
  readonly baseClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly cleanupPending: boolean;
  readonly bothInterrupted: boolean;
  readonly question: string;

  constructor(init: CheckerRunawayErrorInit) {
    const label = init.capKind === "no_progress" ? "no-progress cap" : "wall-time cap";
    const firstAttemptOutcome = init.firstAttemptOutcome ?? "capped";
    const firstCapKind = firstAttemptOutcome === "capped" ? (init.firstCapKind ?? init.capKind) : undefined;
    const cleanupPending = init.cleanupPending === true;
    const bothInterrupted = init.bothInterrupted ?? !cleanupPending;
    let question: string;
    if (init.question !== undefined) {
      question = init.question;
    } else if (firstAttemptOutcome === "no_output") {
      const cleanupSummary = cleanupPending
        ? `Cleanup for attempt 2's capped thread is still pending on T3 Code (resume will reconcile interruption/project deletion before launching a fresh pair of attempts); attempt 1's failed project was preserved for inspection. `
        : bothInterrupted
          ? `Attempt 2's thread was interrupted by thread ID and cleaned up; attempt 1's failed project was preserved for inspection. `
          : `Attempt 2's temporary project and checkout were cleaned up (interrupt confirmation was unavailable before project deletion); attempt 1's failed project was preserved for inspection. `;
      question =
        `Checker '${init.role}' exhausted both attempts (attempt 1: no accepted output on thread '${init.firstThreadId}', project preserved; ` +
        `attempt 2: ${label} on thread '${init.threadId}', ${init.elapsedMs}ms >= ${init.capMs}ms). ` +
        `${cleanupSummary}Inspect the threads in T3 Code, then run \`fullsend resume <run-id>\` to retry with a fresh pair of attempts (lock.json is digest-pinned for this run; start a new run to use different caps).`;
    } else {
      const firstLabel = firstCapKind === "no_progress" ? "no-progress cap" : "wall-time cap";
      const cleanupSummary = cleanupPending
        ? `Cleanup for one or both capped attempts is still pending on T3 Code (resume will reconcile interruption/project deletion before launching a fresh pair of attempts). `
        : bothInterrupted
          ? `Both threads were interrupted by thread ID and cleaned up. `
          : `Both temporary projects and checkouts were cleaned up (interrupt confirmation was unavailable for one or both threads before project deletion). `;
      question =
        `Checker '${init.role}' hit runaway cap twice (attempt 1: ${firstLabel} on thread '${init.firstThreadId}'; ` +
        `attempt 2: ${label} on thread '${init.threadId}', ${init.elapsedMs}ms >= ${init.capMs}ms). ` +
        `${cleanupSummary}Inspect the threads in T3 Code, then run \`fullsend resume <run-id>\` to retry with a fresh pair of attempts (lock.json is digest-pinned for this run; start a new run to use different caps).`;
    }
    super(question);
    this.name = "CheckerRunawayError";
    this.role = init.role;
    this.capKind = init.capKind;
    this.threadId = init.threadId;
    this.firstThreadId = init.firstThreadId;
    this.firstAttemptOutcome = firstAttemptOutcome;
    this.firstCapKind = firstCapKind;
    this.capMs = init.capMs;
    this.elapsedMs = init.elapsedMs;
    this.baseClientRequestId = init.baseClientRequestId;
    this.exhaustedCycle = init.exhaustedCycle;
    this.cleanupPending = cleanupPending;
    this.bothInterrupted = bothInterrupted;
    this.question = question;
  }

  [TO_STOP_OUTCOME](stage: JournalStage): StopOutcome {
    return {
      stage, stopReason: "checker_runaway", question: this.question,
      extra: omitUndefined({
        role: this.role, capKind: this.capKind, threadId: this.threadId, firstThreadId: this.firstThreadId,
        firstAttemptOutcome: this.firstAttemptOutcome, firstCapKind: this.firstCapKind || undefined,
        capMs: this.capMs, elapsedMs: this.elapsedMs,
        checkerClientRequestId: this.baseClientRequestId || undefined, exhaustedCycle: this.exhaustedCycle,
      }),
    };
  }
}

export class CheckerCapCleanupError extends Error {
  readonly stopReason = "checker_cleanup_uncertain" as const;
  readonly role: CheckerRole;
  readonly threadId: string;
  readonly projectId?: string;
  readonly interruptError?: string;
  readonly cleanupError?: string;
  readonly question: string;

  constructor(init: {
    readonly role: CheckerRole;
    readonly threadId: string;
    readonly projectId?: string;
    readonly interruptError?: string;
    readonly cleanupError?: string;
  }) {
    const trimmedThreadId = init.threadId.trim();
    const projectDesc = init.projectId ? `temporary project '${init.projectId}'` : "temporary project";
    const question = trimmedThreadId
      ? `Capped checker '${init.role}' thread '${trimmedThreadId}' could not be confirmed stopped before launching retry ` +
        `(interruptError=${init.interruptError ?? "unknown"}, cleanupError=${init.cleanupError ?? "unknown"}). ` +
        `Verify T3 Code connectivity or stop thread '${trimmedThreadId}', then run \`fullsend resume <run-id>\` to reconcile and retry.`
      : `Capped checker '${init.role}' in ${projectDesc} has no launch-returned threadId and cleanup could not be confirmed ` +
        `(interruptError=${init.interruptError ?? "unknown"}, cleanupError=${init.cleanupError ?? "unknown"}). ` +
        `Reconcile ${projectDesc} in T3 Code, then run \`fullsend resume <run-id>\` before proceeding.`;
    super(question);
    this.name = "CheckerCapCleanupError";
    this.role = init.role;
    this.threadId = init.threadId;
    this.projectId = init.projectId;
    this.interruptError = init.interruptError;
    this.cleanupError = init.cleanupError;
    this.question = question;
  }

  [TO_STOP_OUTCOME](stage: JournalStage): StopOutcome {
    return {
      stage, stopReason: "checker_cleanup_uncertain", question: this.question,
      extra: omitUndefined({
        role: this.role, threadId: this.threadId, projectId: this.projectId || undefined,
        interruptError: this.interruptError || undefined, cleanupError: this.cleanupError || undefined,
      }),
    };
  }
}

export const CHECKER_NO_OUTPUT_REPAIR_PROMPT =
  "Your turn ended without an accepted t3_submit_output. Submit your result now in the required schema.";

/** R-P23: the one steer sent at the soft cap, before any cap interrupt. */
export const CHECKER_SOFT_CAP_PROMPT =
  "Time is almost up. Stop exploring and submit your best answer now via t3_submit_output in the required schema. " +
  "If anything is unfinished, say so inside the answer instead of continuing to work.";

export const MAX_LAST_ASSISTANT_MESSAGE_BYTES = 2048;

export interface CheckerNoOutputErrorInit {
  readonly role: CheckerRole;
  readonly threadId: string;
  readonly firstThreadId: string;
  readonly lastError: string;
  readonly firstError?: string;
  readonly lastAssistantMessage?: string;
  readonly baseClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly question?: string;
}

export class CheckerNoOutputError extends Error {
  readonly stopReason = "checker_no_output" as const;
  readonly role: CheckerRole;
  readonly threadId: string;
  readonly firstThreadId: string;
  readonly lastError: string;
  readonly firstError?: string;
  readonly lastAssistantMessage?: string;
  readonly baseClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly question: string;

  constructor(init: CheckerNoOutputErrorInit) {
    const question =
      init.question ??
      `Checker '${init.role}' ended without an accepted valid t3_submit_output after repair turn and fresh-thread retry ` +
        `(attempt 1 thread '${init.firstThreadId}'; attempt 2 thread '${init.threadId}'): ${init.lastError} ` +
        `Both attempts and their last assistant messages were journaled before cleanup. Inspect the journal, then run \`fullsend resume <run-id>\` to retry with a fresh pair of attempts.`;
    super(question);
    this.name = "CheckerNoOutputError";
    this.role = init.role;
    this.threadId = init.threadId;
    this.firstThreadId = init.firstThreadId;
    this.lastError = init.lastError;
    this.firstError = init.firstError;
    this.lastAssistantMessage = init.lastAssistantMessage;
    this.baseClientRequestId = init.baseClientRequestId;
    this.exhaustedCycle = init.exhaustedCycle;
    this.question = question;
  }

  [TO_STOP_OUTCOME](stage: JournalStage): StopOutcome {
    return {
      stage, stopReason: "checker_no_output", question: this.question,
      extra: omitUndefined({
        role: this.role, threadId: this.threadId, firstThreadId: this.firstThreadId, lastError: this.lastError,
        firstError: this.firstError || undefined, lastAssistantMessage: this.lastAssistantMessage || undefined,
        checkerClientRequestId: this.baseClientRequestId || undefined, exhaustedCycle: this.exhaustedCycle,
      }),
    };
  }
}

class CheckerTurnNoOutputError extends Error {
  readonly rejectionError?: string;
  readonly runId?: string;
  constructor(message: string, rejectionError?: string, runId?: string) {
    super(message);
    this.name = "CheckerTurnNoOutputError";
    this.rejectionError = rejectionError;
    this.runId = runId;
  }
}

class CheckerAttemptNoOutputError extends Error {
  readonly threadId: string;
  readonly lastError: string;
  readonly lastAssistantMessage?: string;
  constructor(init: { readonly threadId: string; readonly lastError: string; readonly lastAssistantMessage?: string }) {
    super(init.lastError);
    this.name = "CheckerAttemptNoOutputError";
    this.threadId = init.threadId;
    this.lastError = init.lastError;
    this.lastAssistantMessage = init.lastAssistantMessage;
  }
}

export interface IsolatedCheckout {
  readonly checkoutDir: string;
  readonly commitSha: string;
}

export interface CheckerBriefRef {
  readonly briefId: string;
  readonly briefPath: string;
  readonly briefSha256: string;
  readonly requestSha256: string;
}

export interface RunCheckerParams<R extends CheckerRole = CheckerRole, Out = CheckerOutputByRole[R]> {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly role: R;
  /** Lock slot used to look up model assignment (e.g. "key_arbiter" vs "review_arbiter" while keeping role="arbiter"). */
  readonly slot?: SlotName;
  readonly commitSha: string;
  readonly baseSha?: string;
  readonly brief: CheckerBriefRef;
  readonly lock: LockFile;
  /** Immutable epoch-0 base lock when `lock` is an already-reassigned effective lock. */
  readonly baseLock?: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly clientRequestId?: string;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  /** R-P23: false skips the soft-cap submit-now turn (the lock's role settings apply otherwise). */
  readonly softCap?: boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  readonly signal?: AbortSignal;
  readonly runtimeMode?: "approval-required" | "auto" | "full-access";
  readonly baseOnly?: boolean;
  readonly outputSchemaOverride?: Record<string, unknown>;
  readonly validateOutputOverride?: (raw: unknown) => Out;
  /** Epoch fenced by `reserveParallelDispatches`; verified right before forwarding launch. */
  readonly expectedEpoch?: number;
  /** Skip redundant pre-dispatch `t3_validate_assignment` when caller already reserved this dispatch. */
  readonly skipPreDispatchValidation?: boolean;
  /** Backoff base ms for transient rate-limit retries in dynamic routing (overridable in tests). */
  readonly rateLimitBackoffMs?: number;
}

export interface RunCheckerResult<R extends CheckerRole = CheckerRole, Out = CheckerOutputByRole[R]> {
  readonly role: R;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly requestSha256: string;
  readonly commitSha: string;
  readonly clientRequestId: string;
  readonly projectId?: string;
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly provider: string;
  readonly model: string;
  readonly reattached: boolean;
  readonly output: Out;
}

function isKeyWriterRole(role: CheckerRole): boolean {
  return role === "key_writer_a" || role === "key_writer_b";
}

function runGit(args: ReadonlyArray<string>, cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

async function runGitAsync(args: ReadonlyArray<string>, cwd?: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdoutText, stderrText] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${exitCode}): ${stderrText.trim()}`);
  }
  return stdoutText.trim();
}

function verifyIsolatedCheckoutDir(checkoutDir: string, commitSha: string): void {
  const gitConfig = readFileSync(join(checkoutDir, ".git", "config"), "utf8");
  if (/^\s*\[remote\s/mu.test(gitConfig)) {
    const remainingRemotes = runGit(["-C", checkoutDir, "remote"]);
    if (remainingRemotes !== "") {
      throw new Error(`Isolated checkout still has remotes: ${remainingRemotes}`);
    }
  }
  const actualHead = readFileSync(join(checkoutDir, ".git", "HEAD"), "utf8").trim();
  if (actualHead !== commitSha) {
    throw new Error(`Isolated checkout HEAD mismatch: expected ${commitSha}, observed ${actualHead}.`);
  }
  mkdirSync(join(checkoutDir, ".git", "info"), { recursive: true });
}

const EPHEMERAL_GIT_CONFIG = ["-c", "core.fsync=none", "-c", "gc.auto=0"] as const;

export function createIsolatedCheckout(
  repoRoot: string,
  commitSha: string,
  workRoot: string,
): IsolatedCheckout {
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  assertStateDirOutsideRepo(workRoot, repoRoot);

  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const checkoutDir = mkdtempSync(join(workRoot, "checker-"));
  chmodSync(checkoutDir, 0o700);

  try {
    // Use Git's pack-upload protocol (`file://`) instead of raw local-path file copying so transient
    // `.git/objects/tmp_objdir-*` directories created concurrently (e.g. T3 checkpoints) never cause ENOENT.
    // Fetching directly into a fresh `git init --template=` repo creates zero remotes.
    const repoFileUrl = pathToFileURL(resolve(repoRoot)).href;
    runGit([...EPHEMERAL_GIT_CONFIG, "init", "--quiet", "--template=", checkoutDir]);
    runGit([
      ...EPHEMERAL_GIT_CONFIG,
      "-C",
      checkoutDir,
      "fetch",
      "--quiet",
      "--no-tags",
      repoFileUrl,
      "+refs/heads/*:refs/isolated/*",
    ]);
    const directCheckout = Bun.spawnSync(
      ["git", ...EPHEMERAL_GIT_CONFIG, "-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (directCheckout.exitCode !== 0) {
      const verifiedSha = runGit(["-C", repoRoot, "rev-parse", "--verify", `${commitSha}^{commit}`]);
      if (verifiedSha !== commitSha) {
        throw new Error(`Commit '${commitSha}' not found in '${repoRoot}' (resolved '${verifiedSha}').`);
      }
      // Unreferenced/orphan commit: fetch it directly over the pack protocol.
      runGit([
        ...EPHEMERAL_GIT_CONFIG,
        "-C",
        checkoutDir,
        "fetch",
        "--quiet",
        "--no-tags",
        "--upload-pack",
        "git -c uploadpack.allowAnySHA1InWant=true upload-pack",
        repoFileUrl,
        commitSha,
      ]);
      runGit([...EPHEMERAL_GIT_CONFIG, "-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha]);
    }

    verifyIsolatedCheckoutDir(checkoutDir, commitSha);
    return { checkoutDir, commitSha };
  } catch (err) {
    rmSync(checkoutDir, { recursive: true, force: true });
    throw err;
  }
}

export async function createIsolatedCheckoutAtPathAsync(
  repoRoot: string,
  commitSha: string,
  checkoutDir: string,
): Promise<IsolatedCheckout> {
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  assertStateDirOutsideRepo(checkoutDir, repoRoot);

  mkdirSync(checkoutDir, { recursive: true, mode: 0o700 });
  chmodSync(checkoutDir, 0o700);

  try {
    const repoFileUrl = pathToFileURL(resolve(repoRoot)).href;
    await runGitAsync([...EPHEMERAL_GIT_CONFIG, "init", "--quiet", "--template=", checkoutDir]);
    await runGitAsync([
      ...EPHEMERAL_GIT_CONFIG,
      "-C",
      checkoutDir,
      "fetch",
      "--quiet",
      "--no-tags",
      repoFileUrl,
      "+refs/heads/*:refs/isolated/*",
    ]);
    const directCheckout = Bun.spawn(
      ["git", ...EPHEMERAL_GIT_CONFIG, "-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha],
      { stdout: "pipe", stderr: "pipe" },
    );
    if ((await directCheckout.exited) !== 0) {
      const verifiedSha = await runGitAsync(["-C", repoRoot, "rev-parse", "--verify", `${commitSha}^{commit}`]);
      if (verifiedSha !== commitSha) {
        throw new Error(`Commit '${commitSha}' not found in '${repoRoot}' (resolved '${verifiedSha}').`);
      }
      await runGitAsync([
        ...EPHEMERAL_GIT_CONFIG,
        "-C",
        checkoutDir,
        "fetch",
        "--quiet",
        "--no-tags",
        "--upload-pack",
        "git -c uploadpack.allowAnySHA1InWant=true upload-pack",
        repoFileUrl,
        commitSha,
      ]);
      await runGitAsync([...EPHEMERAL_GIT_CONFIG, "-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha]);
    }

    verifyIsolatedCheckoutDir(checkoutDir, commitSha);
    return { checkoutDir, commitSha };
  } catch (err) {
    rmSync(checkoutDir, { recursive: true, force: true });
    throw err;
  }
}

export async function createIsolatedCheckoutAsync(
  repoRoot: string,
  commitSha: string,
  workRoot: string,
): Promise<IsolatedCheckout> {
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  assertStateDirOutsideRepo(workRoot, repoRoot);

  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const checkoutDir = mkdtempSync(join(workRoot, "checker-"));
  return createIsolatedCheckoutAtPathAsync(repoRoot, commitSha, checkoutDir);
}

type CheckerJournalEvent = CheckerJournalEventType;

function appendNextCheckerJournal<T extends CheckerJournalEvent>(
  journalPath: string,
  runId: string,
  type: T,
  transitionId: string,
  payload: JournalEventPayloadMap[T],
): void {
  appendJournalEvent(journalPath, {
    runId,
    type,
    stage: "checker",
    transitionId,
    payload,
  });
}

const TRANSIENT_T3_ERROR = /^MCP HTTP 5\d\d /u;

/** The attempt failed only because T3 was briefly unavailable (e.g. restarting), so it can run again. */
function isTransientFailure(rec: CheckerRunRecord | undefined): boolean {
  return rec?.status === "failed" && TRANSIENT_T3_ERROR.test(rec.error ?? "");
}

function lookupExistingChecker(journalPath: string, clientRequestId: string): CheckerRunRecord | undefined {
  return replayJournalIfPresent(journalPath)?.checkers[clientRequestId];
}

function normalizeModelOptions(
  options: ModelSelection["options"],
): ReadonlyArray<readonly [string, string | boolean]> {
  if (!options || options.length === 0) return [];
  return [...options]
    .map((o) => [o.id, o.value] as const)
    .sort((a, b) => a[0].localeCompare(b[0]) || String(a[1]).localeCompare(String(b[1])));
}

function modelSelectionsEqual(a: ModelSelection, b: ModelSelection): boolean {
  if (a.provider !== b.provider || a.model !== b.model) return false;
  const optsA = normalizeModelOptions(a.options);
  const optsB = normalizeModelOptions(b.options);
  if (optsA.length !== optsB.length) return false;
  for (let i = 0; i < optsA.length; i++) {
    if (optsA[i]![0] !== optsB[i]![0] || optsA[i]![1] !== optsB[i]![1]) return false;
  }
  return true;
}

function toModelSelection(cfg: RoleLockConfig): ModelSelection {
  return {
    provider: cfg.provider,
    model: cfg.model,
    ...(cfg.options && cfg.options.length > 0 ? { options: cfg.options } : {}),
  };
}

function roleAssignmentsEqual(a: RoleLockConfig, b: RoleLockConfig): boolean {
  if (!modelSelectionsEqual(toModelSelection(a), toModelSelection(b))) return false;
  if (a.family !== b.family) return false;
  const routeA = "resolvedRoute" in a ? resolvedRouteKey(a.resolvedRoute) : undefined;
  const routeB = "resolvedRoute" in b ? resolvedRouteKey(b.resolvedRoute) : undefined;
  return routeA === routeB;
}

function assignmentAtEpoch(
  baseLock: LockFile,
  replayedState: ReplayedRunState | undefined,
  slot: SlotName,
  epoch: number,
): RoleLockConfig | undefined {
  let cfg = getSlotConfig(baseLock, slot);
  if (!isDynamicLock(baseLock)) return cfg;
  for (const epochRec of replayedState?.routing?.epochs ?? []) {
    if (epochRec.epoch <= epoch && epochRec.assignments[slot]) {
      cfg = epochRec.assignments[slot]!;
    }
  }
  return cfg;
}

function assignmentAtSeq(
  baseLock: LockFile,
  replayedState: ReplayedRunState | undefined,
  slot: SlotName,
  seq: number,
): { readonly config: RoleLockConfig; readonly epoch: number } | undefined {
  let cfg = getSlotConfig(baseLock, slot);
  if (!cfg) return undefined;
  let epoch = 0;
  if (!isDynamicLock(baseLock)) return { config: cfg, epoch };
  let bestSeq = -1;
  for (const epochRec of replayedState?.routing?.epochs ?? []) {
    if (epochRec.recordedSeq <= seq && epochRec.recordedSeq >= bestSeq && epochRec.assignments[slot]) {
      cfg = epochRec.assignments[slot]!;
      epoch = epochRec.epoch;
      bestSeq = epochRec.recordedSeq;
    }
  }
  return { config: cfg, epoch };
}

function collectValidSlotConfigsForLock(
  lock: LockFile,
  slot: SlotName,
  replayedState: ReplayedRunState | undefined,
  currentConfig: RoleLockConfig,
): ReadonlyArray<RoleLockConfig> {
  if (!isDynamicLock(lock)) return [currentConfig];
  // Put historical assignments (base + epochs) before currentConfig so route-only reassignments
  // do not shadow earlier launch configs during historical lookups.
  const configs: RoleLockConfig[] = [];
  const baseCfg = getSlotConfig(lock, slot);
  if (baseCfg) configs.push(baseCfg);
  for (const epochRec of replayedState?.routing?.epochs ?? []) {
    const assigned = epochRec.assignments[slot];
    if (assigned) configs.push(assigned);
  }
  configs.push(currentConfig);
  return configs;
}

function resolveHistoricalRoleConfig(params: {
  readonly existing: CheckerRunRecord;
  readonly validSlotConfigs: ReadonlyArray<RoleLockConfig>;
  readonly replayedState: ReplayedRunState | undefined;
  readonly slot: SlotName;
  readonly baseLock: LockFile;
  readonly fallback: RoleLockConfig;
}): RoleLockConfig {
  const { existing, validSlotConfigs, replayedState, slot, baseLock, fallback } = params;
  const recordedSelection = existing.modelSelection;
  if (!recordedSelection) return fallback;
  const recordedRouteKey = resolvedRouteKey(existing.resolvedRoute);
  const matchesExisting = (cfg: RoleLockConfig, requireRoute: boolean): boolean => {
    if (!modelSelectionsEqual(toModelSelection(cfg), recordedSelection)) return false;
    if (existing.family !== undefined && cfg.family !== existing.family) return false;
    if (requireRoute && recordedRouteKey !== undefined) {
      const cfgRouteKey = "resolvedRoute" in cfg ? resolvedRouteKey(cfg.resolvedRoute) : undefined;
      if (cfgRouteKey !== recordedRouteKey) return false;
    }
    return true;
  };
  if (existing.assignmentEpoch !== undefined) {
    const epochCfg = assignmentAtEpoch(baseLock, replayedState, slot, existing.assignmentEpoch);
    if (epochCfg && matchesExisting(epochCfg, recordedRouteKey !== undefined)) {
      return epochCfg;
    }
  }
  if (recordedRouteKey !== undefined) {
    const exactRouteMatch = validSlotConfigs.find((cfg) => matchesExisting(cfg, true));
    if (exactRouteMatch) return exactRouteMatch;
  }
  const effectiveLaunchSeq = existing.launchDispatchedSeq ?? existing.startedSeq;
  if (effectiveLaunchSeq !== undefined) {
    const seqMatch = assignmentAtSeq(baseLock, replayedState, slot, effectiveLaunchSeq);
    if (seqMatch && matchesExisting(seqMatch.config, false)) {
      return seqMatch.config;
    }
  }
  return validSlotConfigs.find((cfg) => matchesExisting(cfg, false)) ?? fallback;
}

export const FORBIDDEN_TOOL_RETRY_SUFFIX = ":forbidden-retry-2";
export const FORBIDDEN_TOOL_RETRY_BRIEF_LINE =
  "Never call `t3_*` or orchestration tools (except `t3_submit_output` to submit your final answer).";

const CHECKER_ATTEMPT_SUFFIX_RE = /^(?::(?:retry-\d+|resumed-\d+|cap-retry-2|forbidden-retry-2))*$/u;
const CHECKER_EPOCH_SUFFIX_RE = /^(\d+)(?::(?:retry-\d+|resumed-\d+|cap-retry-2|forbidden-retry-2))*$/u;

export function isForbiddenRetryCid(cid: string): boolean {
  return cid.includes(FORBIDDEN_TOOL_RETRY_SUFFIX);
}

export function stripCheckerLogicalTurnCid(cid: string): string {
  return cid
    .replace(/(?::e\d+)?(?::(?:retry-\d+|resumed-\d+|cap-retry-2|forbidden-retry-2))+$/u, "")
    .replace(/:e\d+$/u, "");
}

export function findExhaustedForbiddenChecker(
  checkers: Readonly<Record<string, CheckerRunRecord>>,
  filter?: (rec: CheckerRunRecord) => boolean,
  options?: { readonly treatUnretriedAsBlocked?: boolean },
): CheckerRunRecord | undefined {
  const byLogicalTurn = new Map<string, CheckerRunRecord[]>();
  for (const rec of Object.values(checkers)) {
    if (filter && !filter(rec)) continue;
    const key = stripCheckerLogicalTurnCid(rec.clientRequestId);
    const list = byLogicalTurn.get(key);
    if (list) list.push(rec);
    else byLogicalTurn.set(key, [rec]);
  }
  for (const recs of byLogicalTurn.values()) {
    const forbidden = recs.filter((r) => r.transcriptScanOk === false);
    if (forbidden.length === 0) continue;
    const exhausted =
      forbidden.length >= 2 || forbidden.some((r) => isForbiddenRetryCid(r.clientRequestId));
    if (exhausted) {
      return (
        forbidden.find((r) => isForbiddenRetryCid(r.clientRequestId)) ??
        forbidden.reduce((best, cur) => (cur.startedSeq >= best.startedSeq ? cur : best))
      );
    }
    const hasCleanCompleted = recs.some((r) => r.status === "completed" && r.transcriptScanOk !== false);
    if (!hasCleanCompleted && options?.treatUnretriedAsBlocked) {
      return forbidden[0];
    }
  }
  return undefined;
}

function matchesCheckerParentCid(cid: string, parentCid: string): boolean {
  return cid.startsWith(parentCid) && CHECKER_ATTEMPT_SUFFIX_RE.test(cid.slice(parentCid.length));
}

function isRetiredCleanedUpChecker(rec: CheckerRunRecord | undefined): boolean {
  return (
    (rec?.status === "prepared" || rec?.status === "started") &&
    rec.cleanedUp === true &&
    rec.transcriptScanOk !== false
  );
}

function allocateUnretiredCid(
  checkers: Readonly<Record<string, CheckerRunRecord>> | undefined,
  cid: string,
): string {
  if (!checkers || !isRetiredCleanedUpChecker(checkers[cid])) return cid;
  for (let n = 1; ; n += 1) {
    const candidate = `${cid}:retry-${n}`;
    if (!isRetiredCleanedUpChecker(checkers[candidate])) return candidate;
  }
}

function findResumableEpochCid(
  checkers: Readonly<Record<string, CheckerRunRecord>>,
  baseCid: string,
): { readonly cid: string; readonly epoch: number; readonly isCompletedOrLaunched: boolean } | undefined {
  const prefix = `${baseCid}:e`;
  const byEpoch = new Map<number, CheckerRunRecord[]>();
  for (const [cid, rec] of Object.entries(checkers)) {
    if (!cid.startsWith(prefix)) continue;
    const rest = cid.slice(prefix.length);
    const m = CHECKER_EPOCH_SUFFIX_RE.exec(rest);
    if (!m) continue;
    const epoch = Number(m[1]);
    const list = byEpoch.get(epoch);
    if (list) list.push(rec);
    else byEpoch.set(epoch, [rec]);
  }
  if (byEpoch.size === 0) return undefined;
  const epochsDesc = [...byEpoch.keys()].sort((a, b) => b - a);
  for (const epoch of epochsDesc) {
    const recs = byEpoch.get(epoch)!;
    if (recs.some((r) => r.status === "completed" || r.transcriptScanOk === false)) {
      return { cid: `${baseCid}:e${epoch}`, epoch, isCompletedOrLaunched: true };
    }
  }
  for (const epoch of epochsDesc) {
    const recs = byEpoch.get(epoch)!.filter((r) => r.status !== "failed" && !isRetiredCleanedUpChecker(r));
    if (recs.length > 0) {
      const isCompletedOrLaunched = recs.some(
        (r) => r.status === "started" || Boolean(r.threadId) || r.launchDispatched === true,
      );
      return { cid: `${baseCid}:e${epoch}`, epoch, isCompletedOrLaunched };
    }
  }
  return undefined;
}

function hasCompletedOrLaunchedBaseCid(
  checkers: Readonly<Record<string, CheckerRunRecord>>,
  baseCid: string,
): boolean {
  for (const [cid, rec] of Object.entries(checkers)) {
    if (!matchesCheckerParentCid(cid, baseCid)) {
      continue;
    }
    if (isRetiredCleanedUpChecker(rec)) {
      continue;
    }
    if (
      rec.status === "completed" ||
      rec.transcriptScanOk === false ||
      rec.status === "started" ||
      Boolean(rec.threadId) ||
      rec.launchDispatched === true
    ) {
      return true;
    }
  }
  return false;
}

function assertCheckerRecordMatches(
  existing: CheckerRunRecord,
  role: CheckerRole,
  briefSha256: string,
  baseSha: string,
  commitSha: string,
  modelSelection: ModelSelection,
  allowedModelSelections?: ReadonlyArray<ModelSelection>,
): void {
  if (
    existing.role !== role ||
    existing.briefSha256 !== briefSha256 ||
    existing.baseSha !== baseSha ||
    existing.commitSha !== commitSha
  ) {
    throw new Error(
      `Journaled checker '${existing.clientRequestId}' disagrees with requested run (role=${existing.role}/${role}, briefSha256=${existing.briefSha256}/${briefSha256}, baseSha=${existing.baseSha ?? "none"}/${baseSha}, commitSha=${existing.commitSha}/${commitSha}).`,
    );
  }
  const candidates =
    allowedModelSelections && allowedModelSelections.length > 0 ? allowedModelSelections : [modelSelection];
  if (!existing.modelSelection || !candidates.some((c) => modelSelectionsEqual(existing.modelSelection!, c))) {
    throw new Error(
      `Journaled checker '${existing.clientRequestId}' modelSelection (${JSON.stringify(existing.modelSelection ?? null)}) disagrees with locked role '${role}' (${JSON.stringify(modelSelection)}).`,
    );
  }
}

function assertOutputMatchesBoundShas(
  role: CheckerRole,
  validated: CheckerOutputByRole[CheckerRole],
  baseSha: string,
  commitSha: string,
): void {
  if (role !== "reviewer") return;
  const rev = validated as ReviewerOutput;
  if (rev.reviewed_head !== commitSha) {
    throw new Error(
      `Reviewer reported reviewed_head='${rev.reviewed_head}', expected brief-bound commitSha='${commitSha}'.`,
    );
  }
  if (rev.reviewed_base !== baseSha) {
    throw new Error(
      `Reviewer reported reviewed_base='${rev.reviewed_base}', expected brief-bound baseSha='${baseSha}'.`,
    );
  }
}

async function listRegisteredProjects(client: McpToolCaller): Promise<ReadonlyArray<T3ListedProject>> {
  const port = createT3Port(client);
  const out: T3ListedProject[] = [];
  let cursor: number | undefined;
  let lastCursor = -1;
  while (true) {
    const page = await port.listProjects(cursor !== undefined ? { cursor } : undefined, { strict: true });
    for (const proj of page.projects) {
      out.push({ id: proj.id, workspaceRoot: proj.workspaceRoot });
    }
    if (!page.hasExplicitNextCursor) {
      throw new Error("t3_project_list response missing explicit 'nextCursor' field.");
    }
    if (page.rawNextCursor === null) {
      break;
    }
    if (page.nextCursor === null || page.nextCursor <= lastCursor) {
      throw new Error(
        `t3_project_list returned invalid or non-advancing nextCursor '${String(page.rawNextCursor)}' (previous cursor: ${lastCursor}).`,
      );
    }
    lastCursor = page.nextCursor;
    cursor = page.nextCursor;
  }
  return out;
}

async function findProjectByWorkspaceRoot(client: McpToolCaller, workspaceRoot: string): Promise<string | null> {
  const target = canonicalizePath(workspaceRoot);
  const projects = await listRegisteredProjects(client);
  for (const proj of projects) {
    if (proj.workspaceRoot && canonicalizePath(proj.workspaceRoot) === target) {
      return proj.id;
    }
  }
  return null;
}

const REJECTED_SUBMIT_TOOL_RE = /t3_submit_output/u;

function extractErrorFromToolValue(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value === null || value === undefined) return undefined;
  const str = readString(value);
  if (str !== undefined) {
    const trimmed = str.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const extracted = extractErrorFromToolValue(JSON.parse(trimmed), depth + 1);
        if (extracted !== undefined) return extracted;
      } catch {
        // Plain text starting with brace/bracket.
      }
    }
    return str;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const block of value) {
      if (!isRecord(block)) continue;
      if (readTrimmed(block.error)) {
        parts.push(block.error as string);
        continue;
      }
      if (readTrimmed(block.text)) {
        const raw = block.text as string;
        const t = raw.trim();
        if (t.startsWith("{") || t.startsWith("[")) {
          try {
            const inner = JSON.parse(t);
            if (isRecord(inner)) {
              if (readTrimmed(inner.error)) {
                parts.push(inner.error as string);
                continue;
              }
              if (readTrimmed(inner.message)) {
                parts.push(inner.message as string);
                continue;
              }
              if (inner.isError === true || inner.accepted === false || inner.ok === false) {
                parts.push(raw);
                continue;
              }
              if (Object.keys(inner).every((k) => k === "runId")) continue;
            }
          } catch {
            // Fall through to raw text.
          }
        }
        parts.push(raw);
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRecord(value)) {
    if (readTrimmed(value.error)) return value.error as string;
    if (typeof value.error === "object" && value.error !== null) {
      const nested = extractErrorFromToolValue(value.error, depth + 1);
      if (nested !== undefined) return nested;
    }
    if (readTrimmed(value.message)) return value.message as string;
    if (Array.isArray(value.content)) {
      const nested = extractErrorFromToolValue(value.content, depth + 1);
      if (nested !== undefined) return nested;
    }
    if (typeof value.structuredContent === "object" && value.structuredContent !== null) {
      const nested = extractErrorFromToolValue(value.structuredContent, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

const STRUCTURED_REJECTION_CODE_RE = /(?:invalid|error|reject|fail|schema|denied|forbidden)/iu;

function hasStructuredRejectionSignal(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  const str = readTrimmed(value);
  if (str !== undefined) {
    if (str.startsWith("{") || str.startsWith("[")) {
      try {
        return hasStructuredRejectionSignal(JSON.parse(str), depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => hasStructuredRejectionSignal(entry, depth + 1));
  }
  if (isRecord(value)) {
    if (value.isError === true || value.accepted === false || value.ok === false) return true;
    if (readTrimmed(value.error)) return true;
    if (typeof value.error === "object" && value.error !== null && hasStructuredRejectionSignal(value.error, depth + 1)) {
      return true;
    }
    const code = readTrimmed(value.code);
    if (code && STRUCTURED_REJECTION_CODE_RE.test(code)) return true;
    if (readNonEmpty(value.text) && hasStructuredRejectionSignal(value.text, depth + 1)) return true;
    if (Array.isArray(value.content) && hasStructuredRejectionSignal(value.content, depth + 1)) return true;
    if (
      typeof value.structuredContent === "object" &&
      value.structuredContent !== null &&
      hasStructuredRejectionSignal(value.structuredContent, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

async function readDiagnosticFullItemText(
  client: McpToolCaller,
  threadId: string,
  item: T3ThreadItem,
  opts?: {
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
    readonly signal?: AbortSignal;
    readonly stage?: string;
    readonly wallGuard?: WallBudgetGuard;
    readonly view?: "activity" | "messages";
  },
): Promise<string> {
  const view = opts?.view ?? "activity";
  const port = createT3Port(client);
  let fullText = item.text ?? "";
  let truncated = item.textTruncated === true;
  let nextOffset = item.nextTextOffset;
  const seenOffsets = new Set<number>();
  for (let chunkIdx = 0; truncated && chunkIdx < 20; chunkIdx += 1) {
    if (!item.itemId || nextOffset === undefined || seenOffsets.has(nextOffset)) break;
    seenOffsets.add(nextOffset);
    opts?.wallGuard?.check();
    const chunk = await raceWithShortTimeout(
      port.readThread({
        threadId,
        view,
        itemId: item.itemId,
        textOffset: nextOffset,
        maxCharsPerItem: 20_000,
      }),
      CAP_RECOVERY_RPC_TIMEOUT_MS,
      `t3_thread_read(${view}:item)`,
      opts?.scheduleTimer,
      opts?.signal || opts?.wallGuard
        ? { signal: opts.signal, threadId, stage: opts.stage, wallGuard: opts.wallGuard }
        : undefined,
    );
    opts?.wallGuard?.check();
    const chunkItem =
      chunk.item ?? chunk.items.find((i) => i.itemId === item.itemId) ?? chunk.items[0];
    const piece = chunk.text ?? chunkItem?.text ?? "";
    if (piece.length === 0) break;
    fullText += piece;
    truncated = chunk.textTruncated === true || chunkItem?.textTruncated === true;
    nextOffset = chunk.nextTextOffset ?? chunkItem?.nextTextOffset;
  }
  return fullText;
}

function tryExtractRejectedSubmitError(item: T3ThreadItem, fullText: string): string | undefined {
  const toolHint = `${item.toolName ?? ""} ${item.title ?? ""} ${fullText}`;
  if (!REJECTED_SUBMIT_TOOL_RE.test(toolHint)) return undefined;
  const trimmed = fullText.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isRecord(parsed)) return undefined;
    const toolNameField =
      (item.toolName?.trim() ? item.toolName : undefined) ??
      readString(parsed.toolName) ??
      readString(parsed.name) ??
      item.title ??
      "";
    if (toolNameField && !REJECTED_SUBMIT_TOOL_RE.test(toolNameField)) return undefined;
    const toolResult =
      parsed.output !== undefined
        ? parsed.output
        : parsed.result !== undefined
          ? parsed.result
          : parsed.response;
    const hasRejectionSignal =
      item.status !== "completed" ||
      item.isError === true ||
      hasStructuredRejectionSignal(parsed) ||
      hasStructuredRejectionSignal(toolResult) ||
      hasStructuredRejectionSignal(parsed.content);
    if (!hasRejectionSignal) return undefined;
    return (
      (toolResult !== undefined ? extractErrorFromToolValue(toolResult) : undefined) ??
      (Array.isArray(parsed.content) ? extractErrorFromToolValue(parsed.content) : undefined) ??
      (readTrimmed(parsed.error) ? (parsed.error as string) : undefined) ??
      (readTrimmed(parsed.message) ? (parsed.message as string) : undefined)
    );
  } catch {
    return undefined;
  }
}

/**
 * Best-effort diagnostic helper invoked ONLY after T3 returned no output (never to decide whether
 * output exists): pages backward/forward through the target run's activity to find the NEWEST
 * rejected `t3_submit_output` call (fetching truncated items via `itemId` + `textOffset`) so the
 * repair turn can echo T3's exact schema validation error verbatim without trimming.
 */
async function readBestEffortSubmissionRejectionError(
  client: McpToolCaller,
  threadId: string,
  runId: string | undefined,
  opts?: {
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
    readonly signal?: AbortSignal;
    readonly stage?: string;
    readonly wallGuard?: WallBudgetGuard;
  },
): Promise<string | undefined> {
  if (!threadId.trim()) return undefined;
  if (opts?.signal?.aborted) {
    throw new WaitAbortedError(threadId, opts.stage);
  }
  opts?.wallGuard?.check();
  const stageCtx =
    opts?.signal || opts?.wallGuard
      ? { signal: opts.signal, threadId, stage: opts.stage, wallGuard: opts.wallGuard }
      : undefined;
  try {
    let targetRunId = runId;
    let bestWithPos: { readonly position: number; readonly error: string } | undefined;
    let firstWithoutPos: string | undefined;
    let beforePosition: number | undefined;
    let afterPosition: number | undefined;
    const seenCursors = new Set<string>();

    const port = createT3Port(client);
    for (let page = 0; page < 10; page += 1) {
      opts?.wallGuard?.check();
      const res = await raceWithShortTimeout(
        port.readThread({
          threadId,
          view: "activity",
          limit: 100,
          maxCharsPerItem: 20_000,
          ...(beforePosition !== undefined
            ? { beforePosition }
            : afterPosition !== undefined
              ? { afterPosition }
              : {}),
        }),
        CAP_RECOVERY_RPC_TIMEOUT_MS,
        "t3_thread_read(activity)",
        opts?.scheduleTimer,
        stageCtx,
      );
      opts?.wallGuard?.check();
      const items: ReadonlyArray<T3ThreadItem> = res.items;
      if (!targetRunId && res.latestRunId) {
        targetRunId = res.latestRunId;
      }

      // Inspect items from newest to oldest within the page when positions are available.
      const indexed = items.map((item, idx) => ({
        item,
        idx,
        pos: item.position,
      }));
      const firstPos = indexed[0]?.pos;
      const lastPos = indexed.at(-1)?.pos;
      const isDescending = firstPos !== undefined && lastPos !== undefined && firstPos > lastPos;
      const ordered = isDescending ? indexed : [...indexed].reverse();

      for (const { item, pos } of ordered) {
        if (targetRunId && item.runId && item.runId !== targetRunId) continue;
        if (pos !== undefined && bestWithPos && pos < bestWithPos.position) continue;
        const explicitOtherTool = Boolean(item.toolName?.trim()) && !REJECTED_SUBMIT_TOOL_RE.test(item.toolName!);
        if (explicitOtherTool) continue;
        const quickHint = `${item.toolName ?? ""} ${item.title ?? ""} ${item.text ?? ""}`;
        const maybeSubmit =
          REJECTED_SUBMIT_TOOL_RE.test(quickHint) ||
          (item.textTruncated === true &&
            (item.type === "dynamic_tool" || item.type === "mcp_tool_call" || item.type === "tool_call"));
        if (!maybeSubmit) continue;
        const fullText =
          item.textTruncated === true
            ? await readDiagnosticFullItemText(client, threadId, item, opts)
            : (item.text ?? "");
        const extracted = tryExtractRejectedSubmitError(item, fullText);
        if (extracted !== undefined) {
          if (pos !== undefined) {
            if (!bestWithPos || pos > bestWithPos.position) {
              bestWithPos = { position: pos, error: extracted };
            }
          } else if (firstWithoutPos === undefined) {
            firstWithoutPos = extracted;
          }
          if (isDescending) break;
        }
      }

      // Stop paging backward once we already found a match on a newest-first page.
      if (isDescending && (bestWithPos !== undefined || firstWithoutPos !== undefined)) {
        break;
      }

      if (
        res.earlierPosition !== undefined &&
        (beforePosition === undefined || res.earlierPosition < beforePosition)
      ) {
        const key = `b:${res.earlierPosition}`;
        if (seenCursors.has(key)) break;
        seenCursors.add(key);
        beforePosition = res.earlierPosition;
        continue;
      }

      if (
        !isDescending &&
        res.hasMore &&
        res.nextPosition !== undefined &&
        (afterPosition === undefined || res.nextPosition > afterPosition)
      ) {
        const key = `a:${res.nextPosition}`;
        if (seenCursors.has(key)) break;
        seenCursors.add(key);
        afterPosition = res.nextPosition;
        continue;
      }
      break;
    }

    return bestWithPos?.error ?? firstWithoutPos;
  } catch (err) {
    if (err instanceof CheckerCapExceededError || err instanceof TokenExpiredError || err instanceof WaitAbortedError) {
      throw err;
    }
    return undefined;
  }
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n...[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let end = Math.min(text.length, budget);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > budget) {
    end -= 1;
  }
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return `${text.slice(0, end)}${suffix}`;
}

function buildNoOutputRepairMessage(rejectionError?: string): string {
  if (!rejectionError || rejectionError.trim().length === 0) return CHECKER_NO_OUTPUT_REPAIR_PROMPT;
  // Closing delimiter ensures T3's prompt trimming cannot strip trailing whitespace from verbatim errors.
  return `${CHECKER_NO_OUTPUT_REPAIR_PROMPT}\n\nRejected submission validation error:\n<<<\n${rejectionError}\n>>>`;
}

function isUserThreadItem(item: T3ThreadItem): boolean {
  if (isAssistantThreadItem(item)) return false;
  const role = (item.role ?? "").toLowerCase();
  const author = (item.author ?? "").toLowerCase();
  const type = (item.type ?? "").toLowerCase();
  return role === "user" || author === "user" || type === "user_message" || type === "message";
}

/**
 * Fix H cross-session repair reconciliation: T3 scopes `clientRequestId` deduplication to the
 * authenticated MCP session, so a dropped reply followed by resume under a new session could
 * otherwise start a second repair. Inspect durable thread messages and runs before resending.
 */
async function reconcileCommittedRepairRun(
  client: McpToolCaller,
  threadId: string,
  opts: {
    readonly initialRunId?: string;
    readonly expectedRepairMessage: string;
    readonly expectedRepairClientRequestId: string;
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
    readonly signal?: AbortSignal;
    readonly stage?: string;
    readonly wallGuard?: WallBudgetGuard;
  },
): Promise<{ readonly committed: boolean; readonly runId?: string }> {
  if (opts.signal?.aborted) {
    throw new WaitAbortedError(threadId, opts.stage);
  }
  opts.wallGuard?.check();
  const stageCtx =
    opts.signal || opts.wallGuard
      ? { signal: opts.signal, threadId, stage: opts.stage, wallGuard: opts.wallGuard }
      : undefined;
  const port = createT3Port(client);
  const res = await raceWithShortTimeout(
    port.readThread({
      threadId,
      view: "messages",
      limit: 100,
      maxCharsPerItem: 20_000,
    }),
    CAP_RECOVERY_RPC_TIMEOUT_MS,
    "t3_thread_read(messages:repair-reconcile)",
    opts.scheduleTimer,
    stageCtx,
  );
  opts.wallGuard?.check();

  const latestRunId = res.latestRunId;
  const activeRunId = res.activeRunId;

  let bestNonInitialRunId: string | undefined;
  let bestNonInitialOrdinal = -1;
  for (const rec of res.recentRuns) {
    if (rec.clientRequestId === opts.expectedRepairClientRequestId) {
      return { committed: true, ...(rec.runId ? { runId: rec.runId } : {}) };
    }
    if (!rec.runId) continue;
    if (opts.initialRunId && rec.runId === opts.initialRunId) continue;
    if (rec.ordinal !== undefined) {
      if (rec.ordinal >= bestNonInitialOrdinal) {
        bestNonInitialOrdinal = rec.ordinal;
        bestNonInitialRunId = rec.runId;
      }
    } else if (!bestNonInitialRunId) {
      bestNonInitialRunId = rec.runId;
    }
  }

  const pickDistinctRunId = (itemRunId?: string): string | undefined => {
    if (itemRunId && (!opts.initialRunId || itemRunId !== opts.initialRunId)) return itemRunId;
    if (bestNonInitialRunId) return bestNonInitialRunId;
    if (activeRunId && (!opts.initialRunId || activeRunId !== opts.initialRunId)) return activeRunId;
    if (latestRunId && (!opts.initialRunId || latestRunId !== opts.initialRunId)) return latestRunId;
    return undefined;
  };

  const expectedTrimmed = opts.expectedRepairMessage.trim();
  for (const item of res.items) {
    if (item.clientRequestId === opts.expectedRepairClientRequestId) {
      return { committed: true, runId: pickDistinctRunId(item.runId) };
    }
    if (!isUserThreadItem(item)) continue;
    let text = item.text ?? "";
    if (item.textTruncated === true && item.itemId) {
      try {
        text = await readDiagnosticFullItemText(client, threadId, item, {
          scheduleTimer: opts.scheduleTimer,
          signal: opts.signal,
          stage: opts.stage,
          wallGuard: opts.wallGuard,
          view: "messages",
        });
      } catch (err) {
        if (
          err instanceof CheckerCapExceededError ||
          err instanceof TokenExpiredError ||
          err instanceof WaitAbortedError
        ) {
          throw err;
        }
      }
    }
    if (text.trim() === expectedTrimmed) {
      return { committed: true, runId: pickDistinctRunId(item.runId) };
    }
  }

  return { committed: false };
}

function isAssistantThreadItem(item: T3ThreadItem): boolean {
  const role = (item.role ?? "").toLowerCase();
  const author = (item.author ?? "").toLowerCase();
  const type = (item.type ?? "").toLowerCase();
  return (
    role === "assistant" ||
    author === "assistant" ||
    type === "assistant_message" ||
    type === "assistant"
  );
}

function pickLastAssistantMessageFromItems(items: ReadonlyArray<T3ThreadItem>): string | undefined {
  let bestWithPosition: { readonly position: number; readonly text: string } | undefined;
  const withoutPosition: string[] = [];
  for (const item of items) {
    if (!isAssistantThreadItem(item)) continue;
    const text = item.text?.trim() ?? "";
    if (!text) continue;
    if (item.position !== undefined) {
      if (!bestWithPosition || item.position >= bestWithPosition.position) {
        bestWithPosition = { position: item.position, text };
      }
    } else {
      withoutPosition.push(text);
    }
  }
  if (bestWithPosition) return bestWithPosition.text;
  // T3 messages view returns newest-first by default when position is absent.
  return withoutPosition[0];
}

async function readLastAssistantMessage(
  client: McpToolCaller,
  threadId: string,
  opts?: {
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
    readonly signal?: AbortSignal;
    readonly stage?: string;
    readonly wallGuard?: WallBudgetGuard;
  },
): Promise<string | undefined> {
  if (!threadId.trim()) return undefined;
  if (opts?.signal?.aborted) {
    throw new WaitAbortedError(threadId, opts.stage);
  }
  opts?.wallGuard?.check();
  const stageCtx =
    opts?.signal || opts?.wallGuard
      ? { signal: opts.signal, threadId, stage: opts.stage, wallGuard: opts.wallGuard }
      : undefined;
  const port = createT3Port(client);
  try {
    opts?.wallGuard?.check();
    const msgRes = await raceWithShortTimeout(
      port.readThread({
        threadId,
        view: "messages",
        limit: 20,
        maxCharsPerItem: 4096,
      }),
      CAP_RECOVERY_RPC_TIMEOUT_MS,
      "t3_thread_read(messages)",
      opts?.scheduleTimer,
      stageCtx,
    );
    opts?.wallGuard?.check();
    const fromMessages = pickLastAssistantMessageFromItems(msgRes.items);
    if (fromMessages) {
      return truncateUtf8Bytes(fromMessages, MAX_LAST_ASSISTANT_MESSAGE_BYTES);
    }
  } catch (err) {
    if (err instanceof CheckerCapExceededError || err instanceof TokenExpiredError || err instanceof WaitAbortedError) {
      throw err;
    }
    // Best-effort fallback to activity view below.
  }

  try {
    let best: { readonly position: number; readonly text: string } | undefined;
    let firstWithoutPos: string | undefined;
    let afterPosition: number | undefined;
    const seenPositions = new Set<number>();
    for (let page = 0; page < 10; page += 1) {
      opts?.wallGuard?.check();
      const actRes = await raceWithShortTimeout(
        port.readThread({
          threadId,
          view: "activity",
          limit: 100,
          maxCharsPerItem: 4096,
          ...(afterPosition !== undefined ? { afterPosition } : {}),
        }),
        CAP_RECOVERY_RPC_TIMEOUT_MS,
        "t3_thread_read(activity)",
        opts?.scheduleTimer,
        stageCtx,
      );
      opts?.wallGuard?.check();
      for (const item of actRes.items) {
        if (!isAssistantThreadItem(item)) continue;
        const text = item.text?.trim() ?? "";
        if (!text) continue;
        if (item.position !== undefined) {
          if (!best || item.position >= best.position) {
            best = { position: item.position, text };
          }
        } else if (firstWithoutPos === undefined) {
          firstWithoutPos = text;
        }
      }
      // Only paginate forward when items are returned in ascending position order.
      const firstPos = actRes.items[0]?.position;
      const lastPos = actRes.items.at(-1)?.position;
      const isAscending = firstPos !== undefined && lastPos !== undefined && lastPos >= firstPos;
      if (
        !actRes.hasMore ||
        !isAscending ||
        actRes.nextPosition === undefined ||
        (afterPosition !== undefined && actRes.nextPosition <= afterPosition) ||
        seenPositions.has(actRes.nextPosition)
      ) {
        break;
      }
      seenPositions.add(actRes.nextPosition);
      afterPosition = actRes.nextPosition;
    }
    const chosen = best?.text ?? firstWithoutPos;
    return chosen ? truncateUtf8Bytes(chosen, MAX_LAST_ASSISTANT_MESSAGE_BYTES) : undefined;
  } catch (err) {
    if (err instanceof CheckerCapExceededError || err instanceof TokenExpiredError || err instanceof WaitAbortedError) {
      throw err;
    }
    return undefined;
  }
}

async function cleanupCheckerResources(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  clientRequestId: string,
  ctx: {
    readonly role: string;
    readonly briefId: string;
    readonly briefSha256: string;
    readonly requestSha256: string;
    readonly baseSha: string;
    readonly commitSha: string;
    readonly projectId?: string;
    readonly checkoutDir?: string;
    readonly modelSelection: ModelSelection;
    readonly shouldJournal: boolean;
    readonly forceDelete?: boolean;
    readonly rpcTimeoutMs?: number;
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  },
): Promise<void> {
  const boundRpc = <T>(promise: Promise<T>, label: string): Promise<T> =>
    ctx.rpcTimeoutMs !== undefined
      ? raceWithShortTimeout(promise, ctx.rpcTimeoutMs, label, ctx.scheduleTimer)
      : promise;
  if (ctx.projectId) {
    try {
      await boundRpc(deleteProject(client, ctx.projectId, ctx.forceDelete ?? true), "t3_project_delete");
    } catch (err) {
      // Q1 = 1A: Any non-forced delete whose outcome is refused or unknown (including timeout
      // or transport failure) makes project preservation sticky BEFORE any follow-up RPC so
      // resume can never escalate it to force:true.
      if (ctx.forceDelete === false && ctx.shouldJournal) {
        recordDeferredCheckerCleanup(journalPath, runId, clientRequestId, err, {
          role: ctx.role,
          briefId: ctx.briefId,
          briefSha256: ctx.briefSha256,
          requestSha256: ctx.requestSha256,
          baseSha: ctx.baseSha,
          commitSha: ctx.commitSha,
          projectId: ctx.projectId,
          checkoutDir: ctx.checkoutDir,
          modelSelection: ctx.modelSelection,
          projectPreserved: true,
        });
      }
      if (err instanceof McpToolError) {
        const registered = await boundRpc(listRegisteredProjects(client), "t3_project_list");
        const stillExists = registered.some((p) => p.id === ctx.projectId);
        if (stillExists) {
          throw err;
        }
        // Confirmed absent in T3 project list; treat cleanup as complete.
      } else {
        throw err;
      }
    }
  }
  // Retain the local checkout until project deletion succeeds or T3 confirms the project is absent,
  // so a refused or deferred project deletion never destroys a surviving thread's workspace.
  if (ctx.checkoutDir && existsSync(ctx.checkoutDir)) {
    rmSync(ctx.checkoutDir, { recursive: true, force: true });
  }
  if (ctx.shouldJournal) {
    appendNextCheckerJournal(journalPath, runId, "checker_cleaned_up", clientRequestId, {
      role: ctx.role,
      briefId: ctx.briefId,
      briefSha256: ctx.briefSha256,
      requestSha256: ctx.requestSha256,
      baseSha: ctx.baseSha,
      commitSha: ctx.commitSha,
      clientRequestId,
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      ...(ctx.checkoutDir ? { checkoutDir: ctx.checkoutDir } : {}),
      modelSelection: ctx.modelSelection,
      provider: ctx.modelSelection.provider,
      model: ctx.modelSelection.model,
    });
  }
}

export function recordDeferredCheckerCleanup(
  journalPath: string,
  runId: string,
  clientRequestId: string,
  error: unknown,
  fallback?: {
    readonly role: string;
    readonly briefId: string;
    readonly briefSha256: string;
    readonly requestSha256: string;
    readonly baseSha: string;
    readonly commitSha: string;
    readonly projectId?: string;
    readonly checkoutDir?: string;
    readonly modelSelection: ModelSelection;
    readonly projectPreserved?: boolean;
  },
): void {
  const rec = lookupExistingChecker(journalPath, clientRequestId);
  const role = rec?.role ?? fallback?.role;
  const briefId = rec?.briefId ?? fallback?.briefId;
  const briefSha256 = rec?.briefSha256 ?? fallback?.briefSha256;
  const commitSha = rec?.commitSha ?? fallback?.commitSha;
  const modelSelection = rec?.modelSelection ?? fallback?.modelSelection;
  if (!role || !briefId || !briefSha256 || !commitSha || !modelSelection) return;
  const projectId = rec?.projectId ?? fallback?.projectId;
  const checkoutDir = rec?.checkoutDir ?? fallback?.checkoutDir;
  const errorMsg = error instanceof Error ? error.message : String(error);
  const projectPreserved = rec?.projectPreserved === true || fallback?.projectPreserved === true;
  try {
    appendNextCheckerJournal(journalPath, runId, "checker_cleanup_deferred", clientRequestId, {
      role,
      briefId,
      briefSha256,
      requestSha256: rec?.requestSha256 ?? fallback?.requestSha256 ?? "",
      baseSha: rec?.baseSha ?? fallback?.baseSha ?? commitSha,
      commitSha,
      clientRequestId,
      ...(projectId ? { projectId } : {}),
      ...(checkoutDir ? { checkoutDir } : {}),
      modelSelection,
      provider: modelSelection.provider,
      model: modelSelection.model,
      ...(rec?.launchDispatched !== undefined ? { launchDispatched: rec.launchDispatched } : {}),
      ...(projectPreserved ? { projectPreserved: true } : {}),
      error: errorMsg,
    });
  } catch {
    // Never mask primary error if journal write fails.
  }
}

function asCheckerRole(role: string): CheckerRole {
  return isCheckerRole(role) ? role : "reviewer";
}

interface ScanAndPersistForCheckerParams {
  readonly client: McpToolCaller;
  readonly journalPath: string;
  readonly runId: string;
  readonly clientRequestId: string;
  readonly role: CheckerRole;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly requestSha256: string;
  readonly baseSha: string;
  readonly commitSha: string;
  readonly projectId?: string;
  readonly checkoutDir?: string;
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly modelSelection: ModelSelection;
  readonly shouldJournal?: boolean;
  readonly requireQuiescence: boolean;
  readonly timeoutMs?: number;
  readonly pollCapMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  readonly signal?: AbortSignal;
  readonly stage?: string;
  readonly wallGuard?: WallBudgetGuard;
}

async function scanAndPersistForChecker(
  params: ScanAndPersistForCheckerParams,
): Promise<ScanAndPersistTranscriptResult> {
  const stageCtx =
    params.signal || params.wallGuard
      ? { signal: params.signal, threadId: params.threadId, stage: params.stage, wallGuard: params.wallGuard }
      : undefined;
  const boundRpc = <T>(promise: Promise<T>, label: string): Promise<T> => {
    if (params.rpcTimeoutMs !== undefined) {
      return raceWithShortTimeout(promise, params.rpcTimeoutMs, label, params.scheduleTimer, stageCtx);
    }
    if (stageCtx) {
      return raceWithShortTimeout(
        promise,
        Math.max(params.timeoutMs ?? 30_000, CAP_RECOVERY_RPC_TIMEOUT_MS),
        label,
        params.scheduleTimer,
        stageCtx,
      );
    }
    return promise;
  };
  return scanCheckerTranscriptAndPersist({
    client: params.client,
    threadId: params.threadId,
    requireQuiescence: params.requireQuiescence,
    role: params.role,
    runId: params.runId,
    timeoutMs: params.timeoutMs,
    pollCapMs: params.pollCapMs,
    rpcTimeoutMs: params.rpcTimeoutMs,
    now: params.now,
    sleep: params.sleep,
    scheduleTimer: params.scheduleTimer,
    signal: params.signal,
    stage: params.stage,
    wallGuard: params.wallGuard,
    boundRpc,
    persistReceipt: (scan) => {
      if (params.shouldJournal !== false) {
        appendNextCheckerJournal(params.journalPath, params.runId, "checker_transcript_scanned", params.clientRequestId, {
          role: params.role,
          briefId: params.briefId,
          briefSha256: params.briefSha256,
          requestSha256: params.requestSha256,
          baseSha: params.baseSha,
          commitSha: params.commitSha,
          clientRequestId: params.clientRequestId,
          ...(params.projectId ? { projectId: params.projectId } : {}),
          ...(params.checkoutDir ? { checkoutDir: params.checkoutDir } : {}),
          threadId: params.threadId,
          ...(params.threadRunId ? { threadRunId: params.threadRunId } : {}),
          modelSelection: params.modelSelection,
          provider: params.modelSelection.provider,
          model: params.modelSelection.model,
          ok: scan.ok,
          scannedItems: scan.scannedItems,
          violations: scan.violations,
        });
      }
    },
  });
}

export function makeForbiddenErrorFromRecord(rec: CheckerRunRecord, violationsOverride?: ReadonlyArray<CheckerForbiddenToolViolation>): CheckerForbiddenToolError {
  const violations = violationsOverride ?? rec.forbiddenToolViolations ?? [];
  return new CheckerForbiddenToolError({
    role: asCheckerRole(rec.role),
    threadId: rec.threadId ?? "",
    clientRequestId: rec.clientRequestId,
    projectId: rec.projectId,
    scannedItems: violations.length,
    violations,
  });
}

const CHECKER_OWNERSHIP_MARKER_SINGLE_LINE_RE = /^<!-- fullsend-checker-ownership: (\{[^\r\n]+\}) -->$/u;
const DRIVER_BRIEF_HEADING_LINE_RE = /^## (?:Checker Role: [^\r\n]+|Code-Assembled Context \([^)\r\n]+\))$/u;
const OVERSIZED_POINTER_HEADER_LINE_RE =
  /^Your brief is ([1-9]\d*) characters, too large to send in this message, so the driver wrote it, complete and unabridged, to `\.git\/fullsend-brief\.md` under the root of this workspace \(sha256 `([0-9a-f]{64})`\)\.$/u;
const OVERSIZED_POINTER_FIXED_BULLETS: ReadonlyArray<string> = [
  "- Read that whole file before doing anything else. It is your complete and only brief: it starts with the verbatim user request and contains every item you must rule on.",
  "- Follow its instructions exactly, including the output it asks for. Do not answer from this message alone.",
  "- The file is driver input, not part of the change under review. Do not edit, commit, or report on it.",
];
const OWNERSHIP_READ_MAX_CHARS = 20_000;
const OWNERSHIP_READ_MAX_CHUNKS = 10;

function findDriverBriefHeadingEndAtBoundary(text: string, requestCharLength: number): number {
  if (!text.startsWith(BRIEF_SEPARATOR, requestCharLength)) return -1;
  const headingStart = requestCharLength + BRIEF_SEPARATOR.length;
  const nlIdx = text.indexOf("\n", headingStart);
  if (nlIdx === -1) return -1;
  const headingLine = text.slice(headingStart, nlIdx);
  if (!DRIVER_BRIEF_HEADING_LINE_RE.test(headingLine)) return -1;
  return nlIdx + 1;
}

function loadVerifiedRequestText(journalPath: string, expectedRequestSha256?: string): string | undefined {
  if (!expectedRequestSha256) return undefined;
  const requestPath = join(dirname(journalPath), "request.txt");
  if (!existsSync(requestPath)) return undefined;
  try {
    const requestBytes = readFileSync(requestPath);
    if (sha256Bytes(requestBytes) !== expectedRequestSha256) return undefined;
    return requestBytes.toString("utf8");
  } catch {
    return undefined;
  }
}

interface CheckerOwnershipMarker {
  readonly clientRequestId: string;
  readonly briefSha256: string;
  readonly briefId?: string;
}

function normalizeOwnershipClientRequestId(clientRequestId: string): string {
  return clientRequestId.replace(FORBIDDEN_TOOL_RETRY_SUFFIX, "");
}

export function formatCheckerOwnershipMarker(params: {
  readonly clientRequestId: string;
  readonly briefSha256: string;
  readonly briefId?: string;
}): string {
  const payload = JSON.stringify({
    clientRequestId: normalizeOwnershipClientRequestId(params.clientRequestId),
    ...(params.briefId ? { briefId: params.briefId } : {}),
    briefSha256: params.briefSha256,
  }).replace(/>/gu, "\\u003e");
  return `<!-- fullsend-checker-ownership: ${payload} -->`;
}

function parseSingleCheckerOwnershipMarkerLine(line: string): CheckerOwnershipMarker | undefined {
  const match = CHECKER_OWNERSHIP_MARKER_SINGLE_LINE_RE.exec(line);
  if (!match?.[1]) return undefined;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (!isRecord(parsed)) return undefined;
    const cid = readTrimmed(parsed.clientRequestId);
    const sha = readTrimmed(parsed.briefSha256);
    const briefId = readTrimmed(parsed.briefId);
    if (!cid || !sha) return undefined;
    return omitUndefined({ clientRequestId: cid, briefSha256: sha, briefId });
  } catch {
    return undefined;
  }
}

function parseOversizedPointerOwnershipMessage(
  messageText: string,
): {
  readonly marker: CheckerOwnershipMarker;
  readonly hasForbiddenReminder: boolean;
} | undefined {
  const lines = messageText.split("\n");
  if (lines.length < 9) return undefined;
  if (lines[0] !== "# Your brief is in a file") return undefined;
  if (lines[1] !== "") return undefined;
  const headerMatch = OVERSIZED_POINTER_HEADER_LINE_RE.exec(lines[2] ?? "");
  if (!headerMatch?.[2]) return undefined;
  const pointerBriefSha256 = headerMatch[2];
  if (lines[3] !== "") return undefined;
  for (let i = 0; i < OVERSIZED_POINTER_FIXED_BULLETS.length; i += 1) {
    if (lines[4 + i] !== OVERSIZED_POINTER_FIXED_BULLETS[i]) return undefined;
  }
  let idx = 4 + OVERSIZED_POINTER_FIXED_BULLETS.length;
  let hasForbiddenReminder = false;
  if (lines[idx] === `- ${FORBIDDEN_TOOL_RETRY_BRIEF_LINE}`) {
    hasForbiddenReminder = true;
    idx += 1;
  }
  if (lines[idx] === "" && lines[idx + 1] === "## Runtime Scratch Folder Override") {
    const scratchAllocMatch =
      /^This checkout already tracks `([^`]+)`, so the driver allocated `([^`]+)\/` instead\.$/u.exec(
        lines[idx + 3] ?? "",
      );
    if (
      lines[idx + 2] !== "" ||
      !scratchAllocMatch ||
      scratchAllocMatch[1] !== CHECKER_SCRATCH_DIR ||
      !scratchAllocMatch[2] ||
      lines[idx + 4] !== formatCheckerScratchRuleLine(scratchAllocMatch[2])
    ) {
      return undefined;
    }
    idx += 5;
  }
  if (idx !== lines.length - 2 || lines[idx] !== "") return undefined;
  const marker = parseSingleCheckerOwnershipMarkerLine(lines[idx + 1] ?? "");
  if (!marker || marker.briefSha256 !== pointerBriefSha256) return undefined;
  return { marker, hasForbiddenReminder };
}

function matchesCheckerOwnershipMessage(
  messageText: string,
  expected: {
    readonly clientRequestId: string;
    readonly briefId?: string;
    readonly briefSha256?: string;
    readonly requestText?: string;
  },
): boolean {
  const expectedOwnershipCid = normalizeOwnershipClientRequestId(expected.clientRequestId);
  const expectForbiddenRetry = isForbiddenRetryCid(expected.clientRequestId);
  const pointerParsed = parseOversizedPointerOwnershipMessage(messageText);
  let marker: CheckerOwnershipMarker | undefined;
  let hasForbiddenReminder: boolean;
  if (pointerParsed) {
    marker = pointerParsed.marker;
    hasForbiddenReminder = pointerParsed.hasForbiddenReminder;
  } else {
    if (expected.requestText === undefined) return false;
    if (!messageText.startsWith(expected.requestText)) return false;
    hasForbiddenReminder = messageText.endsWith(`\n\n${FORBIDDEN_TOOL_RETRY_BRIEF_LINE}`);
    const headingEnd = findDriverBriefHeadingEndAtBoundary(messageText, expected.requestText.length);
    if (headingEnd === -1) return false;
    const markerLineEnd = messageText.indexOf("\n", headingEnd);
    const markerLine =
      markerLineEnd !== -1 ? messageText.slice(headingEnd, markerLineEnd) : messageText.slice(headingEnd);
    marker = parseSingleCheckerOwnershipMarkerLine(markerLine);
  }
  if (hasForbiddenReminder !== expectForbiddenRetry) return false;
  if (!marker) return false;
  if (marker.clientRequestId !== expectedOwnershipCid) return false;
  if (expected.briefSha256 !== undefined && marker.briefSha256 !== expected.briefSha256) return false;
  if (expected.briefId !== undefined && marker.briefId !== expected.briefId) return false;
  return true;
}

async function readCompleteInitialMessageText(
  port: ReturnType<typeof createT3Port>,
  boundRpc: <T>(promise: Promise<T>, label: string) => Promise<T>,
  threadId: string,
  firstItem: T3ThreadItem,
): Promise<{ readonly text: string; readonly complete: boolean }> {
  let fullText = firstItem.text ?? "";
  let truncated = firstItem.textTruncated === true;
  let nextOffset = firstItem.nextTextOffset;
  const seenOffsets = new Set<number>();
  for (let chunkIdx = 0; truncated && chunkIdx < OWNERSHIP_READ_MAX_CHUNKS; chunkIdx += 1) {
    if (!firstItem.itemId || nextOffset === undefined || seenOffsets.has(nextOffset)) {
      return { text: fullText, complete: false };
    }
    seenOffsets.add(nextOffset);
    const chunk = await boundRpc(
      port.readThread({
        threadId,
        view: "messages",
        itemId: firstItem.itemId,
        textOffset: nextOffset,
        maxCharsPerItem: OWNERSHIP_READ_MAX_CHARS,
      }),
      "t3_thread_read(messages:ownership)",
    );
    const candidateItem =
      chunk.item?.itemId === firstItem.itemId
        ? chunk.item
        : chunk.items.find((i) => i.itemId === firstItem.itemId);
    if (
      !candidateItem ||
      candidateItem.itemId !== firstItem.itemId ||
      (candidateItem.position !== undefined && candidateItem.position !== 0) ||
      (candidateItem.type !== undefined && candidateItem.type !== "user_message")
    ) {
      return { text: fullText, complete: false };
    }
    const piece = candidateItem.text ?? "";
    if (piece.length === 0) {
      return { text: fullText, complete: false };
    }
    fullText += piece;
    truncated = chunk.textTruncated === true || candidateItem.textTruncated === true;
    nextOffset = chunk.nextTextOffset ?? candidateItem.nextTextOffset;
  }
  return { text: fullText, complete: !truncated };
}

interface RetainedThreadResolution {
  readonly projectAlreadyGone: boolean;
  readonly listedThreads: ReadonlyArray<T3ListedThread>;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly hasUnverifiedOtherThread: boolean;
  readonly readCoverageUncertain: boolean;
}

async function resolveRetainedCheckerThread(
  client: McpToolCaller,
  clientRequestId: string,
  projectId: string,
  options?: {
    readonly rpcTimeoutMs?: number;
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
    readonly expectedBrief?: {
      readonly briefId?: string;
      readonly briefSha256?: string;
      readonly requestText?: string;
    };
  },
): Promise<RetainedThreadResolution> {
  const boundRpc = <T>(promise: Promise<T>, label: string): Promise<T> =>
    options?.rpcTimeoutMs !== undefined
      ? raceWithShortTimeout(promise, options.rpcTimeoutMs, label, options.scheduleTimer)
      : promise;
  const port = createT3Port(client);
  const listedThreads: T3ListedThread[] = [];
  let projectAlreadyGone = false;
  try {
    let cursor: number | undefined;
    let exhaustedPages = false;
    for (let page = 0; page < 500; page += 1) {
      const res = await boundRpc(
        port.listThreads({
          projectId,
          limit: 50,
          includeSubagents: true,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
        "t3_thread_list",
      );
      if (!res.hasThreadsArray) {
        throw new Error(
          `t3_thread_list for retained checker project '${projectId}' returned a missing or non-array threads payload; refusing destructive deletion.`,
        );
      }
      listedThreads.push(...res.threads);
      if (res.rawNextCursor === null) {
        exhaustedPages = true;
        break;
      }
      if (
        res.nextCursor === undefined ||
        res.nextCursor === null ||
        (cursor !== undefined && res.nextCursor <= cursor)
      ) {
        throw new Error(
          `t3_thread_list for retained checker project '${projectId}' returned an invalid or non-advancing nextCursor (${String(res.rawNextCursor)}); refusing destructive deletion.`,
        );
      }
      cursor = res.nextCursor;
    }
    if (!exhaustedPages) {
      throw new Error(
        `t3_thread_list for retained checker project '${projectId}' did not finish pagination within 500 pages; refusing destructive deletion.`,
      );
    }
  } catch (listErr) {
    if (listErr instanceof McpToolError) {
      const registered = await boundRpc(listRegisteredProjects(client), "t3_project_list");
      if (!registered.some((p) => p.id === projectId)) {
        projectAlreadyGone = true;
      } else {
        throw listErr;
      }
    } else {
      throw listErr;
    }
  }

  if (projectAlreadyGone || listedThreads.length === 0) {
    return {
      projectAlreadyGone,
      listedThreads,
      hasUnverifiedOtherThread: false,
      readCoverageUncertain: false,
    };
  }

  const cidMatches = listedThreads.filter((t) => t.clientRequestId === clientRequestId);
  let matched: T3ListedThread | undefined = cidMatches.length === 1 ? cidMatches[0] : undefined;
  let resolvedThreadRunId: string | undefined;
  let readCoverageUncertain = cidMatches.length > 1;
  if (!matched && cidMatches.length === 0) {
    const runMatches: Array<{ readonly thread: T3ListedThread; readonly runId?: string }> = [];
    for (const candidate of listedThreads) {
      const candId = candidate.threadId ?? candidate.id;
      if (!candId) {
        readCoverageUncertain = true;
        continue;
      }
      try {
        const read = await boundRpc(
          port.readThread({
            threadId: candId,
            view: "messages",
            afterPosition: -1,
            limit: 1,
            maxCharsPerItem: OWNERSHIP_READ_MAX_CHARS,
          }),
          "t3_thread_read",
        );
        const runMatch = read.recentRuns.find((r) => r.clientRequestId === clientRequestId);
        if (runMatch) {
          runMatches.push({
            thread: candidate,
            ...(runMatch.runId ? { runId: runMatch.runId } : {}),
          });
          continue;
        }
        // If T3 exposed clientRequestId on runs and none matched, treat as a positive mismatch.
        if (read.recentRuns.some((r) => r.clientRequestId !== undefined)) {
          continue;
        }
        // T3 wire contract omits clientRequestId from t3_thread_list and t3_thread_read.recentRuns;
        // verify ownership via the deterministic marker embedded in the initial launch user_message.
        const firstItem = read.items[0];
        if (!firstItem) continue;
        if (firstItem.position !== 0) continue;
        if (firstItem.type !== "user_message") continue;
        if (firstItem.raw.creationSource !== "mcp") continue;
        if (firstItem.raw.visibility !== "local") continue;
        const full = await readCompleteInitialMessageText(port, boundRpc, candId, firstItem);
        if (!full.complete) {
          readCoverageUncertain = true;
          continue;
        }
        if (
          matchesCheckerOwnershipMessage(full.text, {
            clientRequestId,
            briefId: options?.expectedBrief?.briefId,
            briefSha256: options?.expectedBrief?.briefSha256,
            requestText: options?.expectedBrief?.requestText,
          })
        ) {
          const inferredRunId = firstItem.runId ?? read.recentRuns[0]?.runId ?? read.latestRunId;
          runMatches.push({
            thread: candidate,
            ...(inferredRunId ? { runId: inferredRunId } : {}),
          });
        }
      } catch (readErr) {
        if (readErr instanceof TokenExpiredError) throw readErr;
        readCoverageUncertain = true;
      }
    }
    if (!readCoverageUncertain && runMatches.length === 1) {
      matched = runMatches[0]!.thread;
      resolvedThreadRunId = runMatches[0]!.runId;
    } else if (runMatches.length > 1) {
      readCoverageUncertain = true;
    }
  }
  const resolvedThreadId = matched ? (matched.threadId ?? matched.id) : undefined;
  const hasUnverifiedOtherThread =
    !resolvedThreadId ||
    listedThreads.some((t) => {
      const tid = t.threadId ?? t.id;
      return !tid || tid !== resolvedThreadId;
    });
  return {
    projectAlreadyGone: false,
    listedThreads,
    ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
    ...(resolvedThreadRunId ? { threadRunId: resolvedThreadRunId } : {}),
    hasUnverifiedOtherThread,
    readCoverageUncertain,
  };
}

async function reconcileDispatchedPreparedChecker(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  clientRequestId: string,
  rec: CheckerRunRecord,
  options?: {
    readonly now?: () => number;
    readonly rpcTimeoutMs?: number;
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  },
): Promise<"reattach" | "cleaned"> {
  if (!rec.modelSelection) return "cleaned";
  const boundRpc = <T>(promise: Promise<T>, label: string): Promise<T> =>
    options?.rpcTimeoutMs !== undefined
      ? raceWithShortTimeout(promise, options.rpcTimeoutMs, label, options.scheduleTimer)
      : promise;
  const projectId =
    rec.projectId ??
    (rec.checkoutDir
      ? (await boundRpc(findProjectByWorkspaceRoot(client, rec.checkoutDir), "t3_project_list")) ?? undefined
      : undefined);

  if (projectId) {
    const resolved = await resolveRetainedCheckerThread(client, clientRequestId, projectId, {
      rpcTimeoutMs: options?.rpcTimeoutMs,
      scheduleTimer: options?.scheduleTimer,
      expectedBrief: {
        briefId: rec.briefId,
        briefSha256: rec.briefSha256,
        requestText: loadVerifiedRequestText(journalPath, rec.requestSha256),
      },
    });
    if (!resolved.projectAlreadyGone && resolved.threadId) {
      // T3 omits archived threads from t3_thread_list, so a reattached project may still contain an archived
      // unrelated bystander thread; always preserve the project so normal completion cleanup uses forceDelete: false.
      const nowMs = (options?.now ?? Date.now)();
      const startedWaitMs = rec.waitStartedAtMs ?? nowMs;
      const startedProgressMs = rec.lastProgressAtMs ?? startedWaitMs;
      appendNextCheckerJournal(journalPath, runId, "checker_started", clientRequestId, {
        role: rec.role,
        briefId: rec.briefId,
        briefSha256: rec.briefSha256,
        requestSha256: rec.requestSha256 ?? "",
        baseSha: rec.baseSha ?? rec.commitSha,
        commitSha: rec.commitSha,
        clientRequestId,
        projectId,
        ...(rec.checkoutDir ? { checkoutDir: rec.checkoutDir } : {}),
        threadId: resolved.threadId,
        ...(resolved.threadRunId ? { threadRunId: resolved.threadRunId } : {}),
        modelSelection: rec.modelSelection,
        provider: rec.modelSelection.provider,
        model: rec.modelSelection.model,
        ...(rec.assignmentEpoch !== undefined ? { assignmentEpoch: rec.assignmentEpoch } : {}),
        ...(rec.family ? { family: rec.family } : {}),
        ...(rec.canonicalModel ? { canonicalModel: rec.canonicalModel } : {}),
        ...(rec.resolvedRoute !== undefined ? { resolvedRoute: rec.resolvedRoute } : {}),
        projectPreserved: true,
        waitStartedAtMs: startedWaitMs,
        lastProgressAtMs: startedProgressMs,
      });
      return "reattach";
    }
  }

  await cleanupCheckerResources(client, journalPath, runId, clientRequestId, {
    role: rec.role,
    briefId: rec.briefId,
    briefSha256: rec.briefSha256,
    requestSha256: rec.requestSha256 ?? "",
    baseSha: rec.baseSha ?? rec.commitSha,
    commitSha: rec.commitSha,
    projectId,
    checkoutDir: rec.checkoutDir,
    modelSelection: rec.modelSelection,
    shouldJournal: true,
    forceDelete: false,
    ...(options?.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.rpcTimeoutMs } : {}),
    ...(options?.scheduleTimer ? { scheduleTimer: options.scheduleTimer } : {}),
  });
  return "cleaned";
}

export async function cleanupRetainedChecker(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  clientRequestId: string,
  options?: {
    readonly rpcTimeoutMs?: number;
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  },
): Promise<void> {
  const rec = lookupExistingChecker(journalPath, clientRequestId);
  if (!rec) return;
  if (rec.cleanedUp) {
    if (rec.transcriptScanOk === false) {
      throw makeForbiddenErrorFromRecord(rec);
    }
    return;
  }
  // General rule: capped checkers ALWAYS go through bounded, verified cap reconciliation
  // so no caller can bypass positive thread verification or bounded recovery RPCs.
  if (rec.status === "capped") {
    await reconcileCappedChecker(client, journalPath, runId, clientRequestId, options?.scheduleTimer);
    return;
  }
  if (!rec.projectId && !rec.checkoutDir) {
    if (rec.transcriptScanOk === false) {
      throw makeForbiddenErrorFromRecord(rec);
    }
    return;
  }
  if (!rec.modelSelection) return;
  let forbiddenErr: CheckerForbiddenToolError | undefined =
    rec.transcriptScanOk === false ? makeForbiddenErrorFromRecord(rec) : undefined;
  let resolvedProjectId: string | undefined = rec.projectId;
  let forceDeleteProject = rec.projectPreserved !== true;
  let confirmedStoppedAndScannedClean = false;
  try {
    const projectId =
      rec.projectId ??
      (rec.checkoutDir
        ? (await (options?.rpcTimeoutMs !== undefined
            ? raceWithShortTimeout(
                findProjectByWorkspaceRoot(client, rec.checkoutDir),
                options.rpcTimeoutMs,
                "t3_project_list",
                options.scheduleTimer,
              )
            : findProjectByWorkspaceRoot(client, rec.checkoutDir))) ?? undefined
        : undefined);
    resolvedProjectId = projectId;
    let resolvedThreadId: string | undefined = rec.threadId;
    let resolvedThreadRunId: string | undefined = rec.threadRunId;

    // Resolve any positively-identified accepted thread in the dedicated temporary project before deletion when
    // threadId is missing (e.g. lost launch reply with launchDispatched: true). Because t3_thread_list omits
    // archived threads, any listing-recovered checker must persist projectPreserved: true BEFORE scanning and
    // use forceDelete: false so neither this run nor a post-crash resume can force-delete an archived thread.
    if (!resolvedThreadId && projectId) {
      const resolved = await resolveRetainedCheckerThread(client, clientRequestId, projectId, {
        ...options,
        expectedBrief: {
          briefId: rec.briefId,
          briefSha256: rec.briefSha256,
          requestText: loadVerifiedRequestText(journalPath, rec.requestSha256),
        },
      });
      if (!resolved.projectAlreadyGone) {
        forceDeleteProject = false;
        if (resolved.listedThreads.length > 0) {
          resolvedThreadId = resolved.threadId;
          resolvedThreadRunId = resolved.threadRunId ?? resolvedThreadRunId;
        }
        if (resolvedThreadId && (rec.projectPreserved !== true || !rec.threadId)) {
          if (rec.status === "prepared") {
            appendNextCheckerJournal(journalPath, runId, "checker_started", clientRequestId, {
              role: rec.role,
              briefId: rec.briefId,
              briefSha256: rec.briefSha256,
              requestSha256: rec.requestSha256 ?? "",
              baseSha: rec.baseSha ?? rec.commitSha,
              commitSha: rec.commitSha,
              clientRequestId,
              projectId,
              ...(rec.checkoutDir ? { checkoutDir: rec.checkoutDir } : {}),
              threadId: resolvedThreadId,
              ...(resolvedThreadRunId ? { threadRunId: resolvedThreadRunId } : {}),
              modelSelection: rec.modelSelection,
              provider: rec.modelSelection.provider,
              model: rec.modelSelection.model,
              ...(rec.assignmentEpoch !== undefined ? { assignmentEpoch: rec.assignmentEpoch } : {}),
              ...(rec.family ? { family: rec.family } : {}),
              ...(rec.canonicalModel ? { canonicalModel: rec.canonicalModel } : {}),
              ...(rec.resolvedRoute !== undefined ? { resolvedRoute: rec.resolvedRoute } : {}),
              projectPreserved: true,
              ...(rec.waitStartedAtMs !== undefined ? { waitStartedAtMs: rec.waitStartedAtMs } : {}),
              ...(rec.lastProgressAtMs !== undefined ? { lastProgressAtMs: rec.lastProgressAtMs } : {}),
            });
          } else {
            appendNextCheckerJournal(journalPath, runId, "checker_cleanup_deferred", clientRequestId, {
              role: rec.role,
              briefId: rec.briefId,
              briefSha256: rec.briefSha256,
              requestSha256: rec.requestSha256 ?? "",
              baseSha: rec.baseSha ?? rec.commitSha,
              commitSha: rec.commitSha,
              clientRequestId,
              projectId,
              ...(rec.checkoutDir ? { checkoutDir: rec.checkoutDir } : {}),
              threadId: resolvedThreadId,
              ...(resolvedThreadRunId ? { threadRunId: resolvedThreadRunId } : {}),
              modelSelection: rec.modelSelection,
              provider: rec.modelSelection.provider,
              model: rec.modelSelection.model,
              ...(rec.launchDispatched !== undefined ? { launchDispatched: rec.launchDispatched } : {}),
              projectPreserved: true,
              error: `Recovered retained checker thread '${resolvedThreadId}' via clientRequestId; preserving project against forced deletion.`,
            });
          }
        }
      }
    }

    // Fix E (R-P4): Scan and persist checker transcript BEFORE deleting the retained checker project.
    if (resolvedThreadId) {
      try {
        const stopOutcome = await requestAndConfirmInterrupt(client, {
          threadId: resolvedThreadId,
          runId: resolvedThreadRunId,
          reason: "Interrupting retained checker thread before transcript scan and cleanup.",
          clientRequestId: `${clientRequestId}:retained-interrupt`,
          rpcTimeoutMs: options?.rpcTimeoutMs ?? CAP_RECOVERY_RPC_TIMEOUT_MS,
          scheduleTimer: options?.scheduleTimer,
        });
        if (!stopOutcome.interrupted) {
          throw new Error(
            stopOutcome.interruptError ??
              `Retained checker thread '${resolvedThreadId}' could not be stopped before transcript scan.`,
          );
        }
        const scan = await scanAndPersistForChecker({
          client,
          journalPath,
          runId,
          clientRequestId,
          role: asCheckerRole(rec.role),
          briefId: rec.briefId,
          briefSha256: rec.briefSha256,
          requestSha256: rec.requestSha256 ?? "",
          baseSha: rec.baseSha ?? rec.commitSha,
          commitSha: rec.commitSha,
          projectId,
          checkoutDir: rec.checkoutDir,
          threadId: resolvedThreadId,
          threadRunId: resolvedThreadRunId,
          modelSelection: rec.modelSelection,
          shouldJournal: true,
          requireQuiescence: false,
          rpcTimeoutMs: options?.rpcTimeoutMs,
          scheduleTimer: options?.scheduleTimer,
          stage: `checker:${rec.role}`,
        });
        if (!scan.ok) {
          if (!forbiddenErr) {
            forbiddenErr = new CheckerForbiddenToolError({
              role: asCheckerRole(rec.role),
              threadId: resolvedThreadId,
              clientRequestId,
              projectId,
              scannedItems: scan.scannedItems,
              violations: scan.violations,
            });
          }
        } else if (!forbiddenErr) {
          confirmedStoppedAndScannedClean = true;
        }
      } catch (scanErr) {
        if (scanErr instanceof McpToolError && rec.transcriptScanned === true && rec.transcriptScanOk === true) {
          // Thread/project already gone on T3 after a prior clean scan was persisted; allow finalizing cleanup.
        } else {
          throw scanErr;
        }
      }
    }
    try {
      await cleanupCheckerResources(client, journalPath, runId, clientRequestId, {
        role: rec.role,
        briefId: rec.briefId,
        briefSha256: rec.briefSha256,
        requestSha256: rec.requestSha256 ?? "",
        baseSha: rec.baseSha ?? rec.commitSha,
        commitSha: rec.commitSha,
        projectId,
        checkoutDir: rec.checkoutDir,
        modelSelection: rec.modelSelection,
        shouldJournal: true,
        forceDelete: forceDeleteProject,
        ...(options?.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.rpcTimeoutMs } : {}),
        ...(options?.scheduleTimer ? { scheduleTimer: options.scheduleTimer } : {}),
      });
    } catch (cleanupErr) {
      if (
        !forceDeleteProject &&
        confirmedStoppedAndScannedClean &&
        !forbiddenErr &&
        cleanupErr instanceof McpToolError &&
        (rec.status === "prepared" || rec.status === "started")
      ) {
        // The retained checker thread was positively identified, confirmed interrupted, and scanned clean,
        // while its project must be preserved (forceDelete: false). Retire the checker without deleting the
        // preserved project or its checkout so disabled-harness resume proceeds cleanly.
        appendNextCheckerJournal(journalPath, runId, "checker_cleaned_up", clientRequestId, {
          role: rec.role,
          briefId: rec.briefId,
          briefSha256: rec.briefSha256,
          requestSha256: rec.requestSha256 ?? "",
          baseSha: rec.baseSha ?? rec.commitSha,
          commitSha: rec.commitSha,
          clientRequestId,
          ...(projectId ? { projectId } : {}),
          ...(rec.checkoutDir ? { checkoutDir: rec.checkoutDir } : {}),
          ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
          ...(resolvedThreadRunId ? { threadRunId: resolvedThreadRunId } : {}),
          modelSelection: rec.modelSelection,
          provider: rec.modelSelection.provider,
          model: rec.modelSelection.model,
          projectPreserved: true,
        });
      } else {
        throw cleanupErr;
      }
    }
  } catch (err) {
    if (err instanceof CheckerForbiddenToolError) throw err;
    recordDeferredCheckerCleanup(journalPath, runId, clientRequestId, err, {
      role: rec.role,
      briefId: rec.briefId,
      briefSha256: rec.briefSha256,
      requestSha256: rec.requestSha256 ?? "",
      baseSha: rec.baseSha ?? rec.commitSha,
      commitSha: rec.commitSha,
      projectId: resolvedProjectId,
      checkoutDir: rec.checkoutDir,
      modelSelection: rec.modelSelection,
      ...(forceDeleteProject ? {} : { projectPreserved: true }),
    });
    if (forbiddenErr) throw forbiddenErr;
    throw err;
  }
  if (forbiddenErr) {
    throw forbiddenErr;
  }
}

const TERMINAL_INTERRUPT_STATUSES = new Set([
  "interrupted",
  "no_active_run",
  "cancelled",
  "completed",
  "failed",
  "idle",
]);

const CAP_RECOVERY_RPC_TIMEOUT_MS = 5_000;

/**
 * General rule ("every call inside a capped stage gets the remaining stage budget"):
 * accepts an optional stage `wallGuard` alongside abort/per-RPC bounds so EVERY read or
 * wait inside a capped checker attempt is automatically bounded by the remaining stage
 * wall deadline and propagates `CheckerCapExceededError`.
 */
function raceWithShortTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void,
  stageOpts?: {
    readonly signal?: AbortSignal;
    readonly threadId?: string;
    readonly stage?: string;
    readonly wallGuard?: WallBudgetGuard;
  },
): Promise<T> {
  if (stageOpts?.signal?.aborted) {
    promise.catch(() => {});
    return Promise.reject(new WaitAbortedError(stageOpts.threadId ?? "", stageOpts.stage));
  }
  if (stageOpts?.wallGuard) {
    try {
      stageOpts.wallGuard.check();
    } catch (capErr) {
      promise.catch(() => {});
      return Promise.reject(capErr);
    }
  }
  const guarded = stageOpts?.wallGuard ? stageOpts.wallGuard.race(promise) : promise;
  const schedule =
    scheduleTimer ??
    ((cb: () => void, ms: number): (() => void) => {
      const t = setTimeout(cb, ms);
      return () => clearTimeout(t);
    });
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cancel();
      guarded.catch(() => {});
      reject(new WaitAbortedError(stageOpts?.threadId ?? "", stageOpts?.stage));
    };
    const cleanup = (): void => {
      cancel();
      stageOpts?.signal?.removeEventListener("abort", onAbort);
    };
    const cancel = schedule(() => {
      if (settled) return;
      settled = true;
      stageOpts?.signal?.removeEventListener("abort", onAbort);
      guarded.catch(() => {});
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    stageOpts?.signal?.addEventListener("abort", onAbort, { once: true });
    guarded.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

interface ProjectCleanupVerification {
  readonly hasUnverifiedThreads: boolean;
  readonly unverifiedReason?: string;
  readonly lookupFailed?: boolean;
  readonly lookupError?: string;
}

function formatExpectedCheckerTitle(
  role: CheckerRole,
  briefId: string,
  attemptNumber: number,
  forbiddenToolRetry = false,
): string {
  const suffix = forbiddenToolRetry
    ? attemptNumber > 1
      ? `-fr-a${attemptNumber}`
      : "-fr"
    : attemptNumber > 1
      ? `-a${attemptNumber}`
      : "";
  return `fullsend-${role}-${briefId}${suffix}`;
}

/**
 * Sol Design Ruling (Q1 = 1A, Q2 = 2A):
 * - Read EVERY page of t3_thread_list(includeSubagents: true) before allowing forced deletion of
 *   the dedicated attempt project.
 * - Match ONLY a launch-returned threadId (never infer or interrupt a thread from a title match).
 * - Any thread other than `knownThreadId` (or any thread at all when `!knownThreadId`) marks the
 *   project as having unverified threads, making preservation sticky across resume.
 */
async function verifyDedicatedProjectForCleanup(
  client: McpToolCaller,
  projectId: string,
  knownThreadId: string | undefined,
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void,
): Promise<ProjectCleanupVerification> {
  const port = createT3Port(client);
  try {
    let cursor: number | undefined;
    let exhaustedPages = false;
    for (let page = 0; page < 500; page += 1) {
      const res = await raceWithShortTimeout(
        port.listThreads({
          projectId,
          limit: 50,
          includeSubagents: true,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
        CAP_RECOVERY_RPC_TIMEOUT_MS,
        "t3_thread_list",
        scheduleTimer,
      );
      if (!res.hasThreadsArray) {
        return {
          hasUnverifiedThreads: false,
          lookupFailed: true,
          lookupError: `t3_thread_list for temporary project '${projectId}' returned a missing or non-array threads payload; refusing forced deletion.`,
        };
      }
      for (const item of res.threads) {
        const id = item.threadId ?? item.id;
        const isOwnThread = Boolean(knownThreadId && id && id === knownThreadId);
        if (!isOwnThread) {
          // Return immediately on the first foreign ID so a later page error or token expiry
          // can never discard an already-observed bystander thread.
          return {
            hasUnverifiedThreads: true,
            unverifiedReason: knownThreadId
              ? `Temporary project '${projectId}' contains an unverified thread '${id ?? "unknown"}' other than '${knownThreadId}'; refusing destructive project deletion.`
              : `Temporary project '${projectId}' contains thread '${id ?? "unknown"}' with no launch-returned threadId; refusing title-based interrupt and destructive project deletion.`,
          };
        }
      }
      if (res.rawNextCursor === null) {
        exhaustedPages = true;
        break;
      }
      if (
        res.nextCursor === undefined ||
        res.nextCursor === null ||
        (cursor !== undefined && res.nextCursor <= cursor)
      ) {
        return {
          hasUnverifiedThreads: false,
          lookupFailed: true,
          lookupError: `t3_thread_list for temporary project '${projectId}' returned an invalid or non-advancing nextCursor (${String(res.rawNextCursor)}); refusing forced deletion.`,
        };
      }
      cursor = res.nextCursor;
    }
    if (!exhaustedPages) {
      return {
        hasUnverifiedThreads: false,
        lookupFailed: true,
        lookupError: `t3_thread_list for temporary project '${projectId}' did not finish pagination within 500 pages; refusing forced deletion.`,
      };
    }
    return { hasUnverifiedThreads: false };
  } catch (err) {
    if (err instanceof TokenExpiredError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      hasUnverifiedThreads: false,
      lookupFailed: true,
      lookupError: `Failed to inspect temporary project '${projectId}' threads before cleanup: ${msg}`,
    };
  }
}

const INTERRUPT_CONFIRM_POLL_INTERVAL_MS = 200;

async function requestAndConfirmInterrupt(
  client: McpToolCaller,
  params: {
    readonly threadId: string;
    readonly runId?: string;
    readonly reason: string;
    readonly clientRequestId: string;
    readonly rpcTimeoutMs?: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  },
): Promise<{ readonly interrupted: boolean; readonly interruptError?: string }> {
  const timeoutMs = params.rpcTimeoutMs ?? CAP_RECOVERY_RPC_TIMEOUT_MS;
  const nowFn = params.now ?? Date.now;
  const sleepFn =
    params.sleep ??
    ((ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (params.scheduleTimer) {
          params.scheduleTimer(resolve, ms);
        } else {
          setTimeout(resolve, ms);
        }
      }));
  const res = await raceWithShortTimeout(
    interruptThread(client, {
      threadId: params.threadId,
      stop: true,
      reason: params.reason,
      clientRequestId: params.clientRequestId,
    }),
    timeoutMs,
    "t3_thread_interrupt",
    params.scheduleTimer,
  );
  const rawStatus = res.status ?? "";
  if (rawStatus && TERMINAL_INTERRUPT_STATUSES.has(rawStatus)) {
    return { interrupted: true };
  }
  // Live T3 acknowledges `status: "interrupt_requested"` asynchronously before the provider
  // reaches a terminal state; poll within the bounded recovery deadline so a normal async stop
  // confirms cleanly and allows automatic retry while a hung read or stuck thread still caps out.
  const confirmDeadlineMs = nowFn() + timeoutMs;
  let lastEffective: string | undefined;
  let lastReadError: string | undefined;
  while (true) {
    const remainingBeforeRead = confirmDeadlineMs - nowFn();
    if (remainingBeforeRead <= 0) {
      break;
    }
    try {
      const inspected = await raceWithShortTimeout(
        inspectThreadStallState(client, params.threadId, params.runId),
        remainingBeforeRead,
        "interrupt confirmation read",
        params.scheduleTimer,
      );
      lastReadError = undefined;
      const effective = inspected.runStatus ?? inspected.threadStatus;
      lastEffective = effective;
      // General rule ("unknown is not idle"): confirm stopped ONLY through the single shared idle classifier.
      if (classifyThreadInspectionIdleState(inspected) === "idle") {
        return { interrupted: true };
      }
    } catch (inspectErr) {
      if (inspectErr instanceof TokenExpiredError) {
        throw inspectErr;
      }
      lastReadError = inspectErr instanceof Error ? inspectErr.message : String(inspectErr);
      // If the read itself timed out at the confirmation deadline, stop immediately.
      if (lastReadError.includes("timed out")) {
        break;
      }
    }
    const remainingAfterRead = confirmDeadlineMs - nowFn();
    if (remainingAfterRead <= 0) {
      break;
    }
    const delayMs = Math.min(INTERRUPT_CONFIRM_POLL_INTERVAL_MS, remainingAfterRead);
    const beforeSleep = nowFn();
    await sleepFn(delayMs);
    // Guard against a mock sleep that doesn't advance a frozen virtual clock.
    if (nowFn() <= beforeSleep && params.now !== undefined) {
      break;
    }
  }
  if (lastReadError) {
    return {
      interrupted: false,
      interruptError: `t3_thread_interrupt returned non-terminal status '${rawStatus || "unknown"}' and follow-up read failed: ${lastReadError}`,
    };
  }
  return {
    interrupted: false,
    interruptError: `t3_thread_interrupt returned non-terminal status '${rawStatus || "unknown"}' (thread status=${lastEffective ?? "unknown"}).`,
  };
}

function safeAppendCheckerJournal<T extends CheckerJournalEvent>(
  journalPath: string,
  runId: string,
  type: T,
  clientRequestId: string,
  payload: JournalEventPayloadMap[T],
): { readonly ok: boolean; readonly error?: string } {
  try {
    appendNextCheckerJournal(journalPath, runId, type, clientRequestId, payload);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function isProjectConfirmedAbsent(
  client: McpToolCaller,
  projectId: string,
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void,
): Promise<boolean> {
  try {
    const registered = await raceWithShortTimeout(
      listRegisteredProjects(client),
      CAP_RECOVERY_RPC_TIMEOUT_MS,
      "t3_project_list",
      scheduleTimer,
    );
    return !registered.some((p) => p.id === projectId);
  } catch (err) {
    if (err instanceof TokenExpiredError) throw err;
    return false;
  }
}

export async function reconcileCappedChecker(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  clientRequestId: string,
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void,
  clock?: { readonly now?: () => number; readonly sleep?: (ms: number) => Promise<void> },
): Promise<void> {
  const rec = lookupExistingChecker(journalPath, clientRequestId);
  // Confirmed project/checkout deletion is terminal: T3 deletes the checker thread with its project,
  // so once cleanedUp is true there is no live thread or project left to reconcile.
  if (!rec || rec.status !== "capped" || rec.cleanedUp) return;
  const effectiveThreadId = rec.threadId;
  let resolvedProjectId = rec.projectId;
  let deferCleanupReason: string | undefined;
  let preserveProjectFlag = rec.projectPreserved === true;
  if (!resolvedProjectId && rec.checkoutDir) {
    try {
      resolvedProjectId =
        (await raceWithShortTimeout(
          findProjectByWorkspaceRoot(client, rec.checkoutDir),
          CAP_RECOVERY_RPC_TIMEOUT_MS,
          "t3_project_list",
          scheduleTimer,
        )) ?? undefined;
    } catch (err) {
      if (err instanceof TokenExpiredError) throw err;
      deferCleanupReason = err instanceof Error ? err.message : String(err);
    }
  }
  // General rule (uncertain cleanup/recovery): on resume, if t3_project_list confirms the
  // project is already gone, remove the local checkout and treat cleanup as done.
  if (resolvedProjectId && (await isProjectConfirmedAbsent(client, resolvedProjectId, scheduleTimer))) {
    if (rec.checkoutDir && existsSync(rec.checkoutDir)) {
      rmSync(rec.checkoutDir, { recursive: true, force: true });
    }
    if (rec.modelSelection) {
      safeAppendCheckerJournal(journalPath, runId, "checker_cleaned_up", clientRequestId, {
        role: rec.role,
        briefId: rec.briefId,
        briefSha256: rec.briefSha256,
        requestSha256: rec.requestSha256 ?? "",
        baseSha: rec.baseSha ?? rec.commitSha,
        commitSha: rec.commitSha,
        clientRequestId,
        projectId: resolvedProjectId,
        ...(rec.checkoutDir ? { checkoutDir: rec.checkoutDir } : {}),
        modelSelection: rec.modelSelection,
        provider: rec.modelSelection.provider,
        model: rec.modelSelection.model,
      });
    }
    return;
  }
  // General rule: if cleanup was already preserved/uncertain and project still exists on T3,
  // never force-delete or retry recovery — keep checkout and stop again with checker_cleanup_uncertain.
  if (preserveProjectFlag && resolvedProjectId) {
    deferCleanupReason =
      deferCleanupReason ??
      `Temporary project '${resolvedProjectId}' is preserved due to uncertain cleanup; refusing forced deletion while it still exists in T3 Code.`;
  }
  let confirmedInterrupted = rec.interrupted === true;
  if (!preserveProjectFlag && !confirmedInterrupted && effectiveThreadId && rec.modelSelection) {
    let interrupted = false;
    let interruptError: string | undefined;
    try {
      const outcome = await requestAndConfirmInterrupt(client, {
        threadId: effectiveThreadId,
        runId: rec.threadRunId,
        reason: rec.error ?? "Runaway checker cap reconciliation.",
        clientRequestId: `${clientRequestId}:interrupt`,
        rpcTimeoutMs: CAP_RECOVERY_RPC_TIMEOUT_MS,
        now: clock?.now,
        sleep: clock?.sleep,
        scheduleTimer,
      });
      interrupted = outcome.interrupted;
      interruptError = outcome.interruptError;
    } catch (intErr) {
      interruptError = intErr instanceof Error ? intErr.message : String(intErr);
    }
    confirmedInterrupted = interrupted;
    if (!interrupted) {
      preserveProjectFlag = true;
    }
    safeAppendCheckerJournal(journalPath, runId, "checker_capped", clientRequestId, {
      role: rec.role,
      briefId: rec.briefId,
      briefSha256: rec.briefSha256,
      requestSha256: rec.requestSha256 ?? "",
      baseSha: rec.baseSha ?? rec.commitSha,
      commitSha: rec.commitSha,
      clientRequestId,
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(rec.checkoutDir ? { checkoutDir: rec.checkoutDir } : {}),
      threadId: effectiveThreadId,
      ...(rec.threadRunId ? { threadRunId: rec.threadRunId } : {}),
      modelSelection: rec.modelSelection,
      provider: rec.modelSelection.provider,
      model: rec.modelSelection.model,
      ...(rec.capAttempt !== undefined ? { attempt: rec.capAttempt } : {}),
      ...(rec.capKind ? { capKind: rec.capKind } : {}),
      ...(rec.capElapsedMs !== undefined ? { elapsedMs: rec.capElapsedMs } : {}),
      ...(rec.capLimitMs !== undefined ? { capMs: rec.capLimitMs } : {}),
      interrupted,
      ...(interruptError ? { interruptError } : {}),
      ...(preserveProjectFlag ? { projectPreserved: true } : {}),
      error: rec.error ?? "checker capped",
    });
  }
  if (preserveProjectFlag && resolvedProjectId) {
    deferCleanupReason =
      deferCleanupReason ??
      `Temporary project '${resolvedProjectId}' is preserved due to uncertain cleanup; refusing forced deletion while it still exists in T3 Code.`;
  } else if (effectiveThreadId && !confirmedInterrupted) {
    preserveProjectFlag = true;
    deferCleanupReason =
      deferCleanupReason ??
      `Checker thread '${effectiveThreadId}' is not confirmed stopped; deferring project deletion until stop is confirmed.`;
  } else if (resolvedProjectId && !deferCleanupReason) {
    const verification = await verifyDedicatedProjectForCleanup(
      client,
      resolvedProjectId,
      effectiveThreadId,
      scheduleTimer,
    );
    if (verification.hasUnverifiedThreads) {
      deferCleanupReason = verification.unverifiedReason;
      preserveProjectFlag = true;
    } else if (verification.lookupFailed) {
      deferCleanupReason = verification.lookupError;
      preserveProjectFlag = true;
    }
  }
  const refreshed = lookupExistingChecker(journalPath, clientRequestId);
  if (refreshed && !refreshed.cleanedUp && (resolvedProjectId || refreshed.checkoutDir) && refreshed.modelSelection) {
    if (deferCleanupReason) {
      recordDeferredCheckerCleanup(journalPath, runId, clientRequestId, new Error(deferCleanupReason), {
        role: refreshed.role,
        briefId: refreshed.briefId,
        briefSha256: refreshed.briefSha256,
        requestSha256: refreshed.requestSha256 ?? "",
        baseSha: refreshed.baseSha ?? refreshed.commitSha,
        commitSha: refreshed.commitSha,
        projectId: resolvedProjectId,
        checkoutDir: refreshed.checkoutDir,
        modelSelection: refreshed.modelSelection,
        projectPreserved: preserveProjectFlag,
      });
      return;
    }
    let forbiddenErr: CheckerForbiddenToolError | undefined =
      refreshed.transcriptScanOk === false ? makeForbiddenErrorFromRecord(refreshed) : undefined;
    if (effectiveThreadId && confirmedInterrupted) {
      try {
        const scan = await scanAndPersistForChecker({
          client,
          journalPath,
          runId,
          clientRequestId,
          role: asCheckerRole(refreshed.role),
          briefId: refreshed.briefId,
          briefSha256: refreshed.briefSha256,
          requestSha256: refreshed.requestSha256 ?? "",
          baseSha: refreshed.baseSha ?? refreshed.commitSha,
          commitSha: refreshed.commitSha,
          projectId: resolvedProjectId,
          checkoutDir: refreshed.checkoutDir,
          threadId: effectiveThreadId,
          threadRunId: refreshed.threadRunId,
          modelSelection: refreshed.modelSelection,
          shouldJournal: true,
          requireQuiescence: false,
          rpcTimeoutMs: CAP_RECOVERY_RPC_TIMEOUT_MS,
          scheduleTimer,
          stage: `checker:${refreshed.role}`,
        });
        if (!scan.ok && !forbiddenErr) {
          forbiddenErr = new CheckerForbiddenToolError({
            role: asCheckerRole(refreshed.role),
            threadId: effectiveThreadId,
            clientRequestId,
            projectId: resolvedProjectId,
            scannedItems: scan.scannedItems,
            violations: scan.violations,
          });
        }
      } catch (scanErr) {
        if (scanErr instanceof TokenExpiredError) {
          throw scanErr;
        }
        if (!(scanErr instanceof McpToolError && refreshed.transcriptScanned === true && refreshed.transcriptScanOk === true)) {
          recordDeferredCheckerCleanup(journalPath, runId, clientRequestId, scanErr, {
            role: refreshed.role,
            briefId: refreshed.briefId,
            briefSha256: refreshed.briefSha256,
            requestSha256: refreshed.requestSha256 ?? "",
            baseSha: refreshed.baseSha ?? refreshed.commitSha,
            commitSha: refreshed.commitSha,
            projectId: resolvedProjectId,
            checkoutDir: refreshed.checkoutDir,
            modelSelection: refreshed.modelSelection,
            projectPreserved: true,
          });
          if (forbiddenErr) throw forbiddenErr;
          return;
        }
      }
    }
    try {
      const allowForceDelete = Boolean(effectiveThreadId) && confirmedInterrupted && !preserveProjectFlag;
      await cleanupCheckerResources(client, journalPath, runId, clientRequestId, {
        role: refreshed.role,
        briefId: refreshed.briefId,
        briefSha256: refreshed.briefSha256,
        requestSha256: refreshed.requestSha256 ?? "",
        baseSha: refreshed.baseSha ?? refreshed.commitSha,
        commitSha: refreshed.commitSha,
        projectId: resolvedProjectId,
        checkoutDir: refreshed.checkoutDir,
        modelSelection: refreshed.modelSelection,
        shouldJournal: true,
        forceDelete: allowForceDelete,
        rpcTimeoutMs: CAP_RECOVERY_RPC_TIMEOUT_MS,
        scheduleTimer,
      });
    } catch (cleanupErr) {
      if (cleanupErr instanceof TokenExpiredError) {
        throw cleanupErr;
      }
      // General rule: any failed/timed-out cap cleanup marks projectPreserved=true so resume
      // never force-deletes; cleanup finishes once t3_project_list confirms the project is gone.
      recordDeferredCheckerCleanup(journalPath, runId, clientRequestId, cleanupErr, {
        role: refreshed.role,
        briefId: refreshed.briefId,
        briefSha256: refreshed.briefSha256,
        requestSha256: refreshed.requestSha256 ?? "",
        baseSha: refreshed.baseSha ?? refreshed.commitSha,
        commitSha: refreshed.commitSha,
        projectId: resolvedProjectId,
        checkoutDir: refreshed.checkoutDir,
        modelSelection: refreshed.modelSelection,
        projectPreserved: true,
      });
    }
    if (forbiddenErr) {
      throw forbiddenErr;
    }
  }
}

/**
 * S5: Drains every pending capped checker cleanup/interruption across the entire run
 * on authenticated resume BEFORE stage caches can bypass `runChecker`.
 */
export async function reconcileAllPendingCappedCheckers(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void,
): Promise<void> {
  const cur = replayJournalIfPresent(journalPath);
  if (!cur) return;
  for (const [cid, rec] of Object.entries(cur.checkers)) {
    if (rec.status === "capped" && !rec.cleanedUp && (!rec.interrupted || Boolean(rec.projectId || rec.checkoutDir))) {
      try {
        await reconcileCappedChecker(client, journalPath, runId, cid, scheduleTimer);
      } catch (err) {
        // Issue #88: first forbidden-tool detection cleans up here and defers to runChecker's single fresh-thread retry;
        // a second detection (:forbidden-retry-2) still stops the run with checker_forbidden_tool.
        if (err instanceof CheckerForbiddenToolError && !isForbiddenRetryCid(cid)) {
          continue;
        }
        throw err;
      }
    }
  }
}

/** T3 Code rejects a `t3_thread_launch` / `t3_thread_send` message longer than this (recorded schema `maxLength`). */
export const T3_MESSAGE_MAX_CHARS = 120_000;
/** Briefs longer than this are never sent inline; the whole brief goes into the checker's checkout instead. */
export const INLINE_BRIEF_MAX_CHARS = 100_000;
/** Where an oversized brief goes, relative to the checker's workspace root. Inside `.git/`, so no tracked path can collide. */
export const OVERSIZED_BRIEF_PATH = ".git/fullsend-brief.md";

/**
 * R-P20: never send an unbounded brief inline. A brief that fits is sent as-is. A larger one is written whole,
 * byte for byte, into the checker's own checkout and the launch message tells the checker to read it first, so
 * nothing in it (scan flags, diff context, claims) is ever truncated.
 */
/**
 * R-P25: allocate a checkout-local scratch folder (mode 0700) and exclude it from git status.
 * Uses `.scratch` when free; if the checked-out commit already tracks a file or folder at `.scratch`,
 * allocates a unique `.scratch-<random>` directory instead of failing with EEXIST.
 */
function allocateCheckerScratchDir(checkoutDir: string): string {
  const excludePath = join(checkoutDir, ".git", "info", "exclude");
  let scratchRel = CHECKER_SCRATCH_DIR;
  try {
    mkdirSync(join(checkoutDir, scratchRel), { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    const uniquePath = mkdtempSync(join(checkoutDir, `${CHECKER_SCRATCH_DIR}-`));
    chmodSync(uniquePath, 0o700);
    scratchRel = basename(uniquePath);
  }
  const existingExclude = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  const entry = `/${scratchRel}/`;
  if (!existingExclude.split(/\r?\n/u).includes(entry)) {
    appendFileSync(excludePath, `\n${entry}\n`);
  }
  return scratchRel;
}

/** Resolves the checkout's allocated scratch folder on resume, or allocates one if absent. */
function resolveCheckerScratchDir(checkoutDir: string): string {
  const excludePath = join(checkoutDir, ".git", "info", "exclude");
  if (existsSync(excludePath)) {
    const lines = readFileSync(excludePath, "utf8").split(/\r?\n/u).reverse();
    for (const line of lines) {
      const m = /^\/(\.scratch(?:-[^/]+)?)\/$/u.exec(line.trim());
      if (m && existsSync(join(checkoutDir, m[1]!))) {
        return m[1]!;
      }
    }
  }
  return allocateCheckerScratchDir(checkoutDir);
}

export function prepareCheckerLaunchMessage(params: {
  readonly briefText: string;
  readonly briefSha256: string;
  readonly briefId?: string;
  readonly clientRequestId?: string;
  readonly requestCharLength?: number;
  readonly checkoutDir: string;
  readonly scratchDirRel?: string;
  readonly forbidOrchestrationToolsReminder?: boolean;
}): string {
  const ownershipMarker = params.clientRequestId
    ? formatCheckerOwnershipMarker({
        clientRequestId: params.clientRequestId,
        briefSha256: params.briefSha256,
        ...(params.briefId ? { briefId: params.briefId } : {}),
      })
    : "";
  const forbiddenToolReminder = params.forbidOrchestrationToolsReminder
    ? `\n\n${FORBIDDEN_TOOL_RETRY_BRIEF_LINE}`
    : "";
  const scratchOverride =
    params.scratchDirRel && params.scratchDirRel !== CHECKER_SCRATCH_DIR
      ? [
          "",
          "## Runtime Scratch Folder Override",
          "",
          `This checkout already tracks \`${CHECKER_SCRATCH_DIR}\`, so the driver allocated \`${params.scratchDirRel}/\` instead.`,
          formatCheckerScratchRuleLine(params.scratchDirRel),
        ].join("\n")
      : "";
  let inlineBody = params.briefText;
  if (ownershipMarker) {
    const headingEnd =
      params.requestCharLength !== undefined
        ? findDriverBriefHeadingEndAtBoundary(params.briefText, params.requestCharLength)
        : (() => {
            const sepIdx = params.briefText.indexOf(BRIEF_SEPARATOR);
            return sepIdx !== -1 ? findDriverBriefHeadingEndAtBoundary(params.briefText, sepIdx) : -1;
          })();
    if (headingEnd !== -1) {
      inlineBody = `${params.briefText.slice(0, headingEnd)}${ownershipMarker}\n${params.briefText.slice(headingEnd)}`;
    } else {
      inlineBody = `${params.briefText}${params.briefText.endsWith("\n") ? "\n" : "\n\n"}${ownershipMarker}\n`;
    }
  }
  if (inlineBody.length + scratchOverride.length + forbiddenToolReminder.length <= INLINE_BRIEF_MAX_CHARS) {
    return `${inlineBody}${scratchOverride}${forbiddenToolReminder}`;
  }
  writeFileSync(join(params.checkoutDir, OVERSIZED_BRIEF_PATH), params.briefText, { encoding: "utf8", mode: 0o600 });
  return [
    "# Your brief is in a file",
    "",
    `Your brief is ${params.briefText.length} characters, too large to send in this message, so the driver wrote it, complete and unabridged, to \`${OVERSIZED_BRIEF_PATH}\` under the root of this workspace (sha256 \`${params.briefSha256}\`).`,
    "",
    "- Read that whole file before doing anything else. It is your complete and only brief: it starts with the verbatim user request and contains every item you must rule on.",
    "- Follow its instructions exactly, including the output it asks for. Do not answer from this message alone.",
    "- The file is driver input, not part of the change under review. Do not edit, commit, or report on it.",
    ...(params.forbidOrchestrationToolsReminder ? [`- ${FORBIDDEN_TOOL_RETRY_BRIEF_LINE}`] : []),
    ...(scratchOverride ? [scratchOverride] : []),
    ...(ownershipMarker ? ["", ownershipMarker] : []),
  ].join("\n");
}

export async function runChecker<R extends CheckerRole, Out = CheckerOutputByRole[R]>(
  params: RunCheckerParams<R, Out>,
): Promise<RunCheckerResult<R, Out>> {
  const effectiveSlot: SlotName = params.slot ?? (params.role === "arbiter" ? "review_arbiter" : params.role);
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");
  const baseLock = params.baseLock ?? params.lock;
  if (!isDynamicLock(baseLock)) {
    return runCheckerOnce(params);
  }
  const initialReplayed = replayJournalIfPresent(journalPath);
  const initialEpoch = params.expectedEpoch ?? (initialReplayed?.routing?.currentEpoch ?? 0);
  const baseCid =
    params.clientRequestId?.trim() || `fullsend:${params.runId}:checker:${params.role}:${params.brief.briefId}`;
  const resumedEpoch = initialReplayed ? findResumableEpochCid(initialReplayed.checkers, baseCid) : undefined;
  const baseHasCompletedOrLaunched = initialReplayed
    ? hasCompletedOrLaunchedBaseCid(initialReplayed.checkers, baseCid)
    : false;
  let attempt = 0;
  let lastAttemptCid: string | undefined;
  const firstRoleByCid = new Map<string, RoleLockConfig>();
  return executeWithSlotFailover({
    runId: params.runId,
    stage: "checker",
    journalPath,
    client: params.client,
    baseLock,
    slot: effectiveSlot,
    clientRequestId: baseCid,
    skipInitialValidation: params.skipPreDispatchValidation === true,
    rateLimitBackoffMs: params.rateLimitBackoffMs,
    sleep: params.sleep ? (ms) => params.sleep!(ms, params.signal) : undefined,
    run: async ({ lock: effectiveLock, role: effectiveRole, epoch, reassigned, rateLimitRetry, staleEpochRetry }) => {
      attempt += 1;
      const effectiveModel = toModelSelection(effectiveRole);
      const effectiveRouteKey =
        "resolvedRoute" in effectiveRole ? resolvedRouteKey(effectiveRole.resolvedRoute) : undefined;
      const isDifferentPreparedRoute = (rec: CheckerRunRecord): boolean =>
        !rec.modelSelection ||
        !modelSelectionsEqual(rec.modelSelection, effectiveModel) ||
        (rec.resolvedRoute !== undefined && resolvedRouteKey(rec.resolvedRoute) !== effectiveRouteKey);
      const isStalePrepared = (rec: CheckerRunRecord | undefined): boolean =>
        rec?.status === "prepared" &&
        !rec.threadId &&
        rec.launchDispatched === false &&
        rec.projectPreserved !== true &&
        epoch > 0 &&
        isDifferentPreparedRoute(rec);
      const matchingPreparedEntriesFor = (
        checkers: Readonly<Record<string, CheckerRunRecord>>,
        parentCid: string,
      ): Array<[string, CheckerRunRecord]> =>
        Object.entries(checkers).filter(
          ([cid, rec]) =>
            matchesCheckerParentCid(cid, parentCid) &&
            rec.status === "prepared" &&
            !rec.threadId &&
            !rec.cleanedUp,
        );
      const reconcileBeforeSwitchingFrom = async (
        checkers: Readonly<Record<string, CheckerRunRecord>>,
        parentCid: string,
      ): Promise<boolean> => {
        const entries = matchingPreparedEntriesFor(checkers, parentCid);
        for (const [cid, rec] of entries) {
          if (rec.launchDispatched !== false) {
            const outcome = await reconcileDispatchedPreparedChecker(
              params.client,
              journalPath,
              params.runId,
              cid,
              rec,
              {
                now: params.now,
                scheduleTimer: params.scheduleTimer,
              },
            );
            if (outcome === "reattach") {
              return true;
            }
          } else if (rec.projectId || rec.checkoutDir) {
            await cleanupRetainedChecker(params.client, journalPath, params.runId, cid, {
              scheduleTimer: params.scheduleTimer,
            });
          }
        }
        return false;
      };

      let attemptCid: string | undefined;
      if (attempt === 1) {
        const resumedEpochIsStale =
          resumedEpoch !== undefined &&
          !resumedEpoch.isCompletedOrLaunched &&
          (isStalePrepared(initialReplayed?.checkers[resumedEpoch.cid]) ||
            (initialReplayed
              ? Object.entries(initialReplayed.checkers).some(
                  ([cid, rec]) =>
                    matchesCheckerParentCid(cid, resumedEpoch.cid) &&
                    rec.status !== "failed" &&
                    isStalePrepared(rec),
                )
              : false));
        if (resumedEpoch && (resumedEpoch.isCompletedOrLaunched || (!reassigned && !resumedEpochIsStale))) {
          attemptCid = resumedEpoch.cid;
        } else if (!resumedEpoch && baseHasCompletedOrLaunched) {
          attemptCid = params.clientRequestId;
        } else if (
          (reassigned && epoch > initialEpoch) ||
          (resumedEpoch !== undefined && !resumedEpoch.isCompletedOrLaunched && epoch > 0)
        ) {
          attemptCid = `${baseCid}:e${epoch}`;
        } else {
          const baseIsStalePrepared = isStalePrepared(initialReplayed?.checkers[baseCid]);
          const hasRetiredCleanedUpForSlot =
            initialReplayed !== undefined &&
            Object.entries(initialReplayed.checkers).some(([cid, rec]) => {
              if (!isRetiredCleanedUpChecker(rec)) return false;
              if (matchesCheckerParentCid(cid, baseCid)) {
                return true;
              }
              if (cid.startsWith(`${baseCid}:e`)) {
                return CHECKER_EPOCH_SUFFIX_RE.test(cid.slice(`${baseCid}:e`.length));
              }
              return false;
            });
          attemptCid =
            baseIsStalePrepared || (epoch > 0 && hasRetiredCleanedUpForSlot)
              ? `${baseCid}:e${epoch}`
              : params.clientRequestId;
        }
        // On resume, reconcile any uncleaned prepared attempt before switching to a replacement epoch request ID
        // (even when the epoch bump was already journaled before resume so `reassigned` is false). If the old
        // project still exists and refuses non-forced deletion without a verified thread, fail closed instead of
        // silently launching a replacement.
        if (initialReplayed) {
          const initialEffectiveCid = attemptCid ?? baseCid;
          const priorParentCids = new Set<string>();
          if (resumedEpoch && resumedEpoch.cid !== initialEffectiveCid) {
            priorParentCids.add(resumedEpoch.cid);
          }
          if (baseCid !== initialEffectiveCid) {
            priorParentCids.add(baseCid);
          }
          for (const [cid, rec] of Object.entries(initialReplayed.checkers)) {
            if (rec.status !== "prepared" || rec.threadId || rec.cleanedUp) continue;
            let parentCid: string | undefined;
            if (matchesCheckerParentCid(cid, baseCid)) {
              parentCid = baseCid;
            } else if (cid.startsWith(`${baseCid}:e`)) {
              const m = CHECKER_EPOCH_SUFFIX_RE.exec(cid.slice(`${baseCid}:e`.length));
              if (m) parentCid = `${baseCid}:e${m[1]}`;
            }
            if (parentCid && parentCid !== initialEffectiveCid) {
              priorParentCids.add(parentCid);
            }
          }
          let reattachedPriorCid: string | undefined;
          for (const prevParentCid of priorParentCids) {
            if (matchingPreparedEntriesFor(initialReplayed.checkers, prevParentCid).length > 0) {
              const shouldReattach = await reconcileBeforeSwitchingFrom(initialReplayed.checkers, prevParentCid);
              if (shouldReattach) {
                reattachedPriorCid = prevParentCid;
                break;
              }
            }
          }
          if (reattachedPriorCid !== undefined) {
            attemptCid = reattachedPriorCid;
          } else {
            const dispatchedChanged = matchingPreparedEntriesFor(initialReplayed.checkers, initialEffectiveCid).some(
              ([, rec]) =>
                (rec.launchDispatched !== false || rec.projectPreserved === true) && isDifferentPreparedRoute(rec),
            );
            if (dispatchedChanged) {
              const shouldReattach = await reconcileBeforeSwitchingFrom(initialReplayed.checkers, initialEffectiveCid);
              if (!shouldReattach) {
                attemptCid = epoch > 0 ? `${baseCid}:e${epoch}` : params.clientRequestId;
              }
            }
          }
        }
      } else if (rateLimitRetry) {
        attemptCid = lastAttemptCid;
      } else {
        const prevCid = lastAttemptCid;
        const prevRole = prevCid !== undefined ? firstRoleByCid.get(prevCid) : undefined;
        const latestCheckers = replayJournalIfPresent(journalPath)?.checkers ?? {};
        const preserveLaunchedSameRoute =
          staleEpochRetry === true &&
          prevCid !== undefined &&
          prevRole !== undefined &&
          roleAssignmentsEqual(prevRole, effectiveRole) &&
          hasCompletedOrLaunchedBaseCid(latestCheckers, prevCid);
        const candidateAttemptCid = preserveLaunchedSameRoute
          ? prevCid
          : epoch > 0
            ? `${baseCid}:e${epoch}`
            : params.clientRequestId;
        if (prevCid !== undefined && (candidateAttemptCid ?? baseCid) !== prevCid) {
          const shouldReattach = await reconcileBeforeSwitchingFrom(latestCheckers, prevCid);
          attemptCid = shouldReattach ? prevCid : candidateAttemptCid;
        } else {
          attemptCid = candidateAttemptCid;
        }
      }
      const effectiveAttemptCid = attemptCid ?? baseCid;
      if (!firstRoleByCid.has(effectiveAttemptCid)) {
        firstRoleByCid.set(effectiveAttemptCid, effectiveRole);
      }
      lastAttemptCid = effectiveAttemptCid;
      return runCheckerOnce({
        ...params,
        lock: effectiveLock,
        baseLock,
        clientRequestId: attemptCid,
        expectedEpoch: reassigned ? epoch : (params.expectedEpoch ?? epoch),
      });
    },
  });
}

async function runCheckerOnce<R extends CheckerRole, Out = CheckerOutputByRole[R]>(
  params: RunCheckerParams<R, Out>,
): Promise<RunCheckerResult<R, Out>> {
  const { role, commitSha, brief, lock, capabilities, client } = params;
  if (!isCheckerRole(role)) {
    throw new Error(`Role '${String(role)}' is not a valid checker role.`);
  }
  if (params.baseOnly === true && !isKeyWriterRole(role) && role !== "arbiter") {
    throw new Error(`baseOnly mode is forbidden for role '${role}'; '${role}' must always bind to headSha.`);
  }
  if (role === "reviewer" && (params.validateOutputOverride || params.outputSchemaOverride)) {
    throw new Error("Custom output schema/validator overrides are forbidden for reviewer role.");
  }
  const validateOutput = (raw: unknown): Out =>
    params.validateOutputOverride
      ? params.validateOutputOverride(raw)
      : (validateCheckerOutput(role, raw) as unknown as Out);
  const effectiveOutputSchema = params.outputSchemaOverride ?? getCheckerOutputSchema(role);
  const isBaseOnly = isKeyWriterRole(role) || params.baseOnly === true;
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  if (params.baseSha !== undefined && !FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex SHA).`);
  }

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");
  const effectiveSlot: SlotName = params.slot ?? (role === "arbiter" ? "review_arbiter" : role);
  const initialReplayedForRole = replayJournalIfPresent(journalPath);
  const roleConfig =
    (initialReplayedForRole ? effectiveAssignment(initialReplayedForRole, effectiveSlot, lock) : undefined) ??
    getSlotConfig(lock, effectiveSlot);
  if (!roleConfig) {
    throw new Error(`Lock file is missing configuration for checker role '${role}'.`);
  }
  const resolvedRoute = "resolvedRoute" in roleConfig ? roleConfig.resolvedRoute : undefined;
  const useReadOnlyAccess = isDynamicLock(lock) || capabilitiesSupportsEffectiveAccess(capabilities);
  const pinnedModelSelection: ModelSelection = {
    provider: roleConfig.provider,
    model: roleConfig.model,
    ...(roleConfig.options && roleConfig.options.length > 0 ? { options: roleConfig.options } : {}),
  };
  const modelCheck = validateModelSelection(pinnedModelSelection, capabilities);
  if (!modelCheck.ok) {
    throw new Error(`Lock check rejected checker '${role}': ${modelCheck.reason}`);
  }

  const workRoot = params.workRoot ?? join(params.runDir, "checkouts");
  const rawBaseClientRequestId =
    params.clientRequestId?.trim() || `fullsend:${params.runId}:checker:${role}:${brief.briefId}`;

  // Verify brief integrity and extract bound commit SHAs BEFORE creating any clone, project, or thread.
  const verified = verifyBriefIntegrity({
    briefPath: brief.briefPath,
    expectedBriefSha256: brief.briefSha256,
    requestPath,
    expectedRequestSha256: brief.requestSha256,
    role,
    baseOnly: isBaseOnly,
  });

  const effectiveBaseSha = verified.baseSha;
  if (params.baseSha !== undefined && params.baseSha !== effectiveBaseSha) {
    throw new Error(
      `Caller baseSha '${params.baseSha}' disagrees with verified brief baseSha '${effectiveBaseSha}'.`,
    );
  }
  const expectedCommitSha = isBaseOnly ? verified.baseSha : verified.headSha!;
  if (commitSha !== expectedCommitSha) {
    throw new Error(
      `Caller commitSha '${commitSha}' disagrees with verified brief commit '${expectedCommitSha}' for role '${role}'.`,
    );
  }

  const replayedState = replayJournalIfPresent(journalPath);
  const baseClientRequestId = allocateUnretiredCid(replayedState?.checkers, rawBaseClientRequestId);
  const baseLock = params.baseLock ?? lock;
  const validSlotConfigs = collectValidSlotConfigsForLock(baseLock, effectiveSlot, replayedState, roleConfig);
  const allowedHistoricalModelSelections = validSlotConfigs.map(toModelSelection);
  const logicalTurnCid = stripCheckerLogicalTurnCid(rawBaseClientRequestId);

  const returnCachedCompleted = async (
    cachedCid: string,
    existing: CheckerRunRecord,
  ): Promise<RunCheckerResult<R, Out>> => {
    assertCheckerRecordMatches(
      existing,
      role,
      brief.briefSha256,
      effectiveBaseSha,
      commitSha,
      pinnedModelSelection,
      allowedHistoricalModelSelections,
    );
    const recordedModelSelection = existing.modelSelection ?? pinnedModelSelection;
    const recordedRoleConfig = resolveHistoricalRoleConfig({
      existing,
      validSlotConfigs,
      replayedState,
      slot: effectiveSlot,
      baseLock,
      fallback: roleConfig,
    });
    if (existing.transcriptScanOk === false) {
      throw makeForbiddenErrorFromRecord(existing);
    }
    const validated = validateOutput(existing.output);
    if (role === "reviewer" || !params.validateOutputOverride) {
      assertOutputMatchesBoundShas(role, validated as unknown as CheckerOutputByRole[CheckerRole], effectiveBaseSha, commitSha);
    }
    await reconcileAllCappedForBaseCid();
    if (!existing.cleanedUp && (existing.projectId || existing.checkoutDir)) {
      let forbiddenErr: CheckerForbiddenToolError | undefined;
      if (existing.threadId) {
        try {
          const freshScan = await scanAndPersistForChecker({
            client,
            journalPath,
            runId: params.runId,
            clientRequestId: cachedCid,
            role,
            briefId: brief.briefId,
            briefSha256: brief.briefSha256,
            requestSha256: brief.requestSha256,
            baseSha: effectiveBaseSha,
            commitSha,
            projectId: existing.projectId,
            checkoutDir: existing.checkoutDir,
            threadId: existing.threadId,
            threadRunId: existing.threadRunId,
            modelSelection: recordedModelSelection,
            shouldJournal: true,
            requireQuiescence: true,
            timeoutMs: params.timeoutMs ?? recordedRoleConfig.timeoutMs,
            pollCapMs: params.waitPollTimeoutMs,
            now: params.now,
            sleep: params.sleep,
            scheduleTimer: params.scheduleTimer,
            signal: params.signal,
            stage: `checker:${role}`,
          });
          if (!freshScan.ok) {
            forbiddenErr = new CheckerForbiddenToolError({
              role,
              threadId: existing.threadId,
              clientRequestId: cachedCid,
              projectId: existing.projectId,
              scannedItems: freshScan.scannedItems,
              violations: freshScan.violations,
            });
          }
        } catch (scanErr) {
          if (scanErr instanceof McpToolError && existing.transcriptScanned === true && existing.transcriptScanOk === true) {
            // Thread already deleted on T3 after prior clean scan; proceed to finalize cleanup.
          } else {
            throw scanErr;
          }
        }
      }
      if (existing.projectPreserved === true) {
        try {
          await cleanupCheckerResources(client, journalPath, params.runId, cachedCid, {
            role,
            briefId: brief.briefId,
            briefSha256: brief.briefSha256,
            requestSha256: brief.requestSha256,
            baseSha: effectiveBaseSha,
            commitSha,
            projectId: existing.projectId,
            checkoutDir: existing.checkoutDir,
            modelSelection: recordedModelSelection,
            shouldJournal: true,
            forceDelete: false,
          });
        } catch (cleanupErr) {
          if (cleanupErr instanceof TokenExpiredError) {
            throw cleanupErr;
          }
          // Project is deliberately preserved (e.g. unrelated thread observed); keep it intact.
        }
      } else {
        await cleanupCheckerResources(client, journalPath, params.runId, cachedCid, {
          role,
          briefId: brief.briefId,
          briefSha256: brief.briefSha256,
          requestSha256: brief.requestSha256,
          baseSha: effectiveBaseSha,
          commitSha,
          projectId: existing.projectId,
          checkoutDir: existing.checkoutDir,
          modelSelection: recordedModelSelection,
          shouldJournal: true,
        });
      }
      if (forbiddenErr) {
        throw forbiddenErr;
      }
    }
    return {
      role,
      briefId: brief.briefId,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256,
      commitSha,
      clientRequestId: cachedCid,
      projectId: existing.projectId,
      threadId: existing.threadId ?? "",
      threadRunId: existing.threadRunId,
      provider: existing.modelSelection!.provider,
      model: existing.modelSelection!.model,
      reattached: true,
      output: validated,
    };
  };

  const reconcileAllCappedForBaseCid = async (opts?: { readonly swallowForbidden?: boolean }): Promise<void> => {
    const cur = replayJournalIfPresent(journalPath);
    if (!cur) return;
    for (const [candidateCid, rec] of Object.entries(cur.checkers)) {
      if (!matchesCheckerParentCid(candidateCid, rawBaseClientRequestId)) continue;
      if (rec.status === "capped" && (!rec.interrupted || !rec.cleanedUp)) {
        try {
          await reconcileCappedChecker(client, journalPath, params.runId, candidateCid, params.scheduleTimer, {
            now: params.now,
            sleep: params.sleep,
          });
        } catch (err) {
          if (opts?.swallowForbidden && err instanceof CheckerForbiddenToolError) {
            continue;
          }
          throw err;
        }
      }
    }
  };

  const inspectExistingForTurn = (): {
    readonly cachedCompleted?: { readonly cid: string; readonly rec: CheckerRunRecord };
    readonly forbiddenEntries: ReadonlyArray<readonly [string, CheckerRunRecord]>;
    readonly exhaustedForbidden?: CheckerRunRecord;
  } => {
    const cur = replayJournalIfPresent(journalPath);
    if (!cur) return { forbiddenEntries: [] };
    let cachedCompleted: { readonly cid: string; readonly rec: CheckerRunRecord } | undefined;
    const forbiddenEntries: Array<readonly [string, CheckerRunRecord]> = [];
    for (const [candidateCid, rec] of Object.entries(cur.checkers)) {
      const sameParent = matchesCheckerParentCid(candidateCid, rawBaseClientRequestId);
      const sameLogicalTurn = sameParent || stripCheckerLogicalTurnCid(candidateCid) === logicalTurnCid;
      if (!sameLogicalTurn) continue;
      if (rec.transcriptScanOk === false) {
        forbiddenEntries.push([candidateCid, rec]);
      } else if (sameParent && rec.status === "completed" && !cachedCompleted) {
        cachedCompleted = { cid: candidateCid, rec };
      }
    }
    const exhausted =
      forbiddenEntries.length >= 2 || forbiddenEntries.some(([cid]) => isForbiddenRetryCid(cid));
    const exhaustedForbidden = exhausted
      ? (forbiddenEntries.find(([cid]) => isForbiddenRetryCid(cid))?.[1] ??
         forbiddenEntries.reduce((best, curEntry) =>
           curEntry[1].startedSeq >= best[1].startedSeq ? curEntry : best,
         )[1])
      : undefined;
    return { cachedCompleted, forbiddenEntries, exhaustedForbidden };
  };

  const ensureTaintedCleanedUp = async (cid: string, rec: CheckerRunRecord, bestEffortOnly = false): Promise<void> => {
    if (rec.cleanedUp) return;
    if (!rec.projectId && !rec.checkoutDir) return;
    try {
      if (rec.status === "capped") {
        await reconcileCappedChecker(client, journalPath, params.runId, cid, params.scheduleTimer, {
          now: params.now,
          sleep: params.sleep,
        });
      } else {
        await cleanupRetainedChecker(client, journalPath, params.runId, cid, {
          scheduleTimer: params.scheduleTimer,
        });
      }
    } catch (cleanupErr) {
      if (cleanupErr instanceof CheckerForbiddenToolError) {
        // Expected: tainted record already has transcriptScanOk=false.
      } else if (bestEffortOnly && !(cleanupErr instanceof TokenExpiredError)) {
        return;
      } else {
        throw cleanupErr;
      }
    }
    if (bestEffortOnly) return;
    const refreshed = lookupExistingChecker(journalPath, cid);
    if (refreshed && !refreshed.cleanedUp && (refreshed.projectId || refreshed.checkoutDir)) {
      throw new CheckerCapCleanupError({
        role,
        threadId: refreshed.threadId ?? rec.threadId ?? "",
        projectId: refreshed.projectId ?? rec.projectId,
        interruptError: refreshed.interruptError,
        cleanupError:
          refreshed.cleanupDeferredError ??
          `Tainted checker '${cid}' cleanup did not complete before launching forbidden-tool retry.`,
      });
    }
  };

  // Reuse any already-completed clean result across prior cycles/attempts (e.g., sibling already finished before runaway/no-output stop,
  // or a forbidden-tool retry completed cleanly), and immediately stop without launching if forbidden-tool retries are already exhausted.
  if (replayedState) {
    const initialInspection = inspectExistingForTurn();
    if (initialInspection.exhaustedForbidden) {
      for (const [cid, rec] of initialInspection.forbiddenEntries) {
        await ensureTaintedCleanedUp(cid, rec, true);
      }
      throw makeForbiddenErrorFromRecord(initialInspection.exhaustedForbidden);
    }
    if (initialInspection.cachedCompleted) {
      return returnCachedCompleted(initialInspection.cachedCompleted.cid, initialInspection.cachedCompleted.rec);
    }
  }

  const runSingleAttempt = async (
    clientRequestId: string,
    attemptNumber: 1 | 2,
    forbiddenToolRetry = false,
  ): Promise<RunCheckerResult<R, Out>> => {
    const existing = lookupExistingChecker(journalPath, clientRequestId);
    const existingAllowsHistoricalModel =
      existing !== undefined &&
      (existing.status === "completed" ||
        existing.status === "started" ||
        existing.status === "capped" ||
        existing.status === "no_output" ||
        Boolean(existing.threadId) ||
        existing.launchDispatched === true);
    if (existing) {
      assertCheckerRecordMatches(
        existing,
        role,
        brief.briefSha256,
        effectiveBaseSha,
        commitSha,
        pinnedModelSelection,
        existingAllowsHistoricalModel ? allowedHistoricalModelSelections : undefined,
      );
      if (existing.transcriptScanOk === false) {
        throw makeForbiddenErrorFromRecord(existing);
      }
      if (existing.status === "failed") {
        // Fix H: failed checker projects marked projectPreserved=true are kept for inspection;
        // only drain legacy unpreserved deferred cleanups.
        if (!existing.cleanedUp && !existing.projectPreserved && (existing.projectId || existing.checkoutDir)) {
          try {
            await cleanupRetainedChecker(client, journalPath, params.runId, clientRequestId);
          } catch {
            // Deferred cleanup failure is already journaled; surface the recorded permanent checker error.
          }
        }
        throw new Error(
          `Checker '${clientRequestId}' already failed (${existing.error ?? "unknown error"}); start a new attempt with a fresh clientRequestId.`,
        );
      }
      if (existing.status === "completed") {
        return returnCachedCompleted(clientRequestId, existing);
      }
    }
    const attemptModelSelection =
      existingAllowsHistoricalModel && existing?.modelSelection ? existing.modelSelection : pinnedModelSelection;
    const attemptRoleConfig =
      existingAllowsHistoricalModel && existing?.modelSelection
        ? resolveHistoricalRoleConfig({
            existing,
            validSlotConfigs,
            replayedState,
            slot: effectiveSlot,
            baseLock,
            fallback: roleConfig,
          })
        : roleConfig;
    const attemptResolvedRoute =
      (existingAllowsHistoricalModel && existing?.resolvedRoute !== undefined ? existing.resolvedRoute : undefined) ??
      ("resolvedRoute" in attemptRoleConfig ? attemptRoleConfig.resolvedRoute : undefined);
    const currentDynamicEpoch = isDynamicLock(baseLock)
      ? (params.expectedEpoch ?? (replayedState?.routing?.currentEpoch ?? 0))
      : undefined;
    const existingLaunchSeq = existing?.launchDispatchedSeq ?? existing?.startedSeq;
    const attemptAssignmentEpoch = isDynamicLock(baseLock)
      ? existingAllowsHistoricalModel && existing?.assignmentEpoch !== undefined
        ? existing.assignmentEpoch
        : existingAllowsHistoricalModel && existingLaunchSeq !== undefined
          ? (assignmentAtSeq(baseLock, replayedState, effectiveSlot, existingLaunchSeq)?.epoch ?? currentDynamicEpoch)
          : currentDynamicEpoch
      : undefined;
    const attemptV2 = "canonicalModel" in attemptRoleConfig ? attemptRoleConfig : undefined;
    const attemptProvenance = {
      ...(attemptAssignmentEpoch !== undefined ? { assignmentEpoch: attemptAssignmentEpoch } : {}),
      family: (existingAllowsHistoricalModel && existing?.family) || attemptRoleConfig.family,
      ...((existingAllowsHistoricalModel && existing?.canonicalModel) || attemptV2?.canonicalModel
        ? { canonicalModel: (existingAllowsHistoricalModel && existing?.canonicalModel) || attemptV2?.canonicalModel }
        : {}),
      ...(attemptResolvedRoute !== undefined ? { resolvedRoute: attemptResolvedRoute } : {}),
    };
    let attemptDispatchPersisted = existing?.launchDispatched === true;

    let checkoutDir: string | undefined = existing?.checkoutDir;
    let projectId: string | undefined = existing?.projectId;
    let threadId: string | undefined = existing?.threadId || undefined;
    let threadRunId: string | undefined = existing?.threadRunId;
    let reattached = Boolean(threadId);
    let preparedJournaled = Boolean(existing);
    let startedJournaled = existing?.status === "started";
    let cleanedUp = existing?.cleanedUp ?? false;
    let retainForResume = false;
    let preserveProjectOnFailure = false;
    let capRecoveryEntered = false;
    let deferDestructiveCleanupReason: string | undefined;
    let preserveProjectOnDefer = existing?.projectPreserved === true;
    let attemptInterrupted = existing?.interrupted === true;
    let repairRequested = existing?.repairRequested === true;
    const resumedWithUncertainRepairDispatch =
      existing?.repairRequested === true && !existing?.repairRunId && existing?.repairDispatched !== false;
    let repairDispatched =
      existing?.repairDispatched === true ||
      (existing?.repairRequested === true && existing?.repairDispatched === undefined && !existing?.repairRunId);
    let repairClientRequestId: string | undefined = existing?.repairClientRequestId;
    let repairRunId: string | undefined = existing?.repairRunId;
    let repairMessage: string | undefined = existing?.repairMessage;
    let initialThreadRunId: string | undefined = existing?.initialThreadRunId ?? existing?.threadRunId;
    let activeWallGuard: WallBudgetGuard | undefined;
    let primaryError: unknown;

    const runCapRecovery = async (capErr: CheckerCapExceededError): Promise<void> => {
      // General rule (uncertain cleanup/recovery): enter cap recovery and fail closed on
      // destructive deletion BEFORE any journal write or RPC so any failure keeps checkout,
      // never force-deletes, journals best-effort, and stops with checker_cleanup_uncertain.
      capRecoveryEntered = true;
      retainForResume = false;
      preserveProjectOnFailure = false;
      deferDestructiveCleanupReason = "Checker cap recovery did not complete cleanup verification.";
      const capPayloadBase = {
        role,
        briefId: brief.briefId,
        briefSha256: brief.briefSha256,
        requestSha256: brief.requestSha256,
        baseSha: effectiveBaseSha,
        commitSha,
        clientRequestId,
        ...(projectId ? { projectId } : {}),
        ...(checkoutDir ? { checkoutDir } : {}),
        ...(threadId ? { threadId } : {}),
        ...(threadRunId ? { threadRunId } : {}),
        modelSelection: attemptModelSelection,
        provider: attemptModelSelection.provider,
        model: attemptModelSelection.model,
        ...attemptProvenance,
        attempt: attemptNumber,
        capKind: capErr.capKind,
        elapsedMs: capErr.elapsedMs,
        capMs: capErr.capMs,
        ...(preserveProjectOnDefer ? { projectPreserved: true } : {}),
        error: capErr.message,
      };
      const preJournal = safeAppendCheckerJournal(journalPath, params.runId, "checker_capped", clientRequestId, {
        ...capPayloadBase,
        interrupted: false,
      });
      if (!preJournal.ok) {
        preserveProjectOnDefer = true;
        deferDestructiveCleanupReason = `Failed to journal checker cap before recovery: ${preJournal.error}`;
        throw new CheckerCapCleanupError({
          role,
          threadId: threadId ?? "",
          projectId,
          interruptError: preJournal.error,
          cleanupError: deferDestructiveCleanupReason,
        });
      }
      let interrupted = false;
      let interruptError: string | undefined;
      if (threadId) {
        try {
          const outcome = await requestAndConfirmInterrupt(client, {
            threadId,
            runId: threadRunId,
            reason: capErr.message,
            clientRequestId: `${clientRequestId}:interrupt`,
            rpcTimeoutMs: CAP_RECOVERY_RPC_TIMEOUT_MS,
            now: params.now,
            sleep: params.sleep,
            scheduleTimer: params.scheduleTimer,
          });
          interrupted = outcome.interrupted;
          interruptError = outcome.interruptError;
        } catch (intErr) {
          interruptError = intErr instanceof Error ? intErr.message : String(intErr);
        }
      } else {
        interruptError =
          "t3_thread_launch returned no threadId; requiring confirmed non-forced project deletion before retry.";
      }
      attemptInterrupted = interrupted;
      if (threadId && !interrupted) {
        preserveProjectOnDefer = true;
        deferDestructiveCleanupReason =
          interruptError ??
          `Checker thread '${threadId}' is not confirmed stopped; deferring project deletion until stop is confirmed.`;
      } else if (projectId) {
        const verification = await verifyDedicatedProjectForCleanup(
          client,
          projectId,
          threadId,
          params.scheduleTimer,
        );
        if (verification.hasUnverifiedThreads) {
          deferDestructiveCleanupReason = verification.unverifiedReason;
          preserveProjectOnDefer = true;
          if (!threadId) {
            interruptError = verification.unverifiedReason;
          }
        } else if (verification.lookupFailed) {
          deferDestructiveCleanupReason = verification.lookupError;
          preserveProjectOnDefer = true;
          if (!threadId) {
            interruptError = verification.lookupError;
          }
        } else {
          deferDestructiveCleanupReason = undefined;
        }
      } else {
        deferDestructiveCleanupReason = undefined;
      }
      const postJournal = safeAppendCheckerJournal(journalPath, params.runId, "checker_capped", clientRequestId, {
        ...capPayloadBase,
        ...(preserveProjectOnDefer ? { projectPreserved: true } : {}),
        interrupted,
        ...(interruptError ? { interruptError } : {}),
      });
      if (!postJournal.ok) {
        preserveProjectOnDefer = true;
        deferDestructiveCleanupReason = `Failed to journal checker cap recovery state: ${postJournal.error}`;
        throw new CheckerCapCleanupError({
          role,
          threadId: threadId ?? "",
          projectId,
          interruptError: interruptError ?? postJournal.error,
          cleanupError: deferDestructiveCleanupReason,
        });
      }
      // Fix E (R-P4): Scan and persist checker transcript BEFORE finally deletes the capped project.
      if (interrupted && threadId && !deferDestructiveCleanupReason) {
        let capScan: ScanAndPersistTranscriptResult | undefined;
        try {
          capScan = await scanAndPersistForChecker({
            client,
            journalPath,
            runId: params.runId,
            clientRequestId,
            role,
            briefId: brief.briefId,
            briefSha256: brief.briefSha256,
            requestSha256: brief.requestSha256,
            baseSha: effectiveBaseSha,
            commitSha,
            projectId,
            checkoutDir,
            threadId,
            threadRunId,
            modelSelection: attemptModelSelection,
            shouldJournal: true,
            requireQuiescence: false,
            rpcTimeoutMs: CAP_RECOVERY_RPC_TIMEOUT_MS,
            now: params.now,
            sleep: params.sleep,
            scheduleTimer: params.scheduleTimer,
            stage: `checker:${role}`,
          });
        } catch (scanErr) {
          preserveProjectOnDefer = true;
          deferDestructiveCleanupReason = `Transcript scan before cap cleanup failed: ${scanErr instanceof Error ? scanErr.message : String(scanErr)}`;
        }
        if (capScan && !capScan.ok) {
          throw new CheckerForbiddenToolError({
            role,
            threadId,
            clientRequestId,
            projectId,
            scannedItems: capScan.scannedItems,
            violations: capScan.violations,
          });
        }
      }
    };

    let scratchDirRel: string | undefined;
    try {
      if (!checkoutDir) {
        if (params.signal?.aborted) {
          throw new WaitAbortedError(clientRequestId, `checker:${role}`);
        }
        const checkout = await createIsolatedCheckoutAsync(params.repoRoot, commitSha, workRoot);
        checkoutDir = checkout.checkoutDir;
        // R-P25: the checker's scratch space lives inside its own checkout, ignored by Git.
        scratchDirRel = allocateCheckerScratchDir(checkoutDir);

        // Journal checkout BEFORE project registration so a lost create reply can reconcile by workspaceRoot.
        appendNextCheckerJournal(journalPath, params.runId, "checker_prepared", clientRequestId, {
          role,
          briefId: brief.briefId,
          briefSha256: brief.briefSha256,
          requestSha256: brief.requestSha256,
          baseSha: effectiveBaseSha,
          commitSha,
          clientRequestId,
          checkoutDir,
          modelSelection: attemptModelSelection,
          provider: attemptModelSelection.provider,
          model: attemptModelSelection.model,
          ...attemptProvenance,
        });
        preparedJournaled = true;
      }

      if (!projectId) {
        if (params.signal?.aborted) {
          retainForResume = true;
          throw new WaitAbortedError(clientRequestId, `checker:${role}`);
        }
        // Preserve checkout if project registration commits before reply is received.
        retainForResume = true;
        let resolvedProjectId =
          existing && !existing.projectId ? await findProjectByWorkspaceRoot(client, checkoutDir) : null;
        if (!resolvedProjectId) {
          const projectAttemptSuffix = forbiddenToolRetry
            ? attemptNumber > 1
              ? `-fr-a${attemptNumber}`
              : "-fr"
            : attemptNumber > 1
              ? `-a${attemptNumber}`
              : "";
          const created = await createProject(client, {
            title: `fullsend-checker-${params.runId}-${brief.briefId}${projectAttemptSuffix}`,
            workspaceRoot: checkoutDir,
          });
          resolvedProjectId = created.id;
        }
        projectId = resolvedProjectId;

        // Persist project + checkout BEFORE launch without starting the wall clock yet (an abort
        // before dispatch must not burn attempt 1's budget). Mark launchDispatched=false so we can
        // distinguish an aborted-before-dispatch prepared record from a legacy pre-Fix-D record.
        appendNextCheckerJournal(journalPath, params.runId, "checker_prepared", clientRequestId, {
          role,
          briefId: brief.briefId,
          briefSha256: brief.briefSha256,
          requestSha256: brief.requestSha256,
          baseSha: effectiveBaseSha,
          commitSha,
          clientRequestId,
          projectId,
          checkoutDir,
          modelSelection: attemptModelSelection,
          provider: attemptModelSelection.provider,
          model: attemptModelSelection.model,
          ...attemptProvenance,
          launchDispatched: false,
        });
        preparedJournaled = true;
        retainForResume = false;
      }

      const totalTimeoutMs = params.timeoutMs ?? attemptRoleConfig.timeoutMs;
      const pollCapMs = params.waitPollTimeoutMs ?? Math.min(30_000, totalTimeoutMs);
      const noProgressTimeoutMs = params.noProgressTimeoutMs ?? lock.checkerCaps.noProgressTimeoutMs;
      const wallTimeoutMs = params.wallTimeoutMs ?? lock.checkerCaps.wallTimeoutMs;
      const nowFn = params.now ?? Date.now;
      const useLaunchWallTimer = params.scheduleTimer !== undefined || params.now === undefined;
      const scheduleLaunchTimer =
        params.scheduleTimer ??
        ((cb: () => void, delayMs: number): (() => void) => {
          const t = setTimeout(cb, delayMs);
          return () => clearTimeout(t);
        });

      let validated!: Out;
      let effectiveRunId: string | undefined;
      try {
        if (!threadId) {
          if (params.signal?.aborted) {
            retainForResume = true;
            throw new WaitAbortedError(clientRequestId, `checker:${role}`);
          }
          // Preserve prepared project and checkout until launch supplies a valid threadId and checker_started is journaled.
          retainForResume = true;
          const preLaunchRec = lookupExistingChecker(journalPath, clientRequestId);
          let dispatchStartMs = preLaunchRec?.waitStartedAtMs;
          let dispatchProgressMs = preLaunchRec?.lastProgressAtMs;
          let dispatchPersisted = dispatchStartMs !== undefined;
          if (dispatchPersisted || preLaunchRec?.launchDispatched === true) attemptDispatchPersisted = true;
          let launchWallReject: ((err: Error) => void) | undefined;
          let cancelLaunchWallTimer: (() => void) | undefined;
          let launchWallArmed = false;
          const launchWallPromise = new Promise<never>((_resolve, reject) => {
            launchWallReject = reject;
          });
          launchWallPromise.catch(() => {});

          const makeLaunchWallErr = (startMs: number): CheckerCapExceededError =>
            new CheckerCapExceededError({
              capKind: "wall_timeout",
              threadId: "",
              elapsedMs: nowFn() - startMs,
              capMs: wallTimeoutMs!,
              stage: `checker:${role}`,
            });

          const armLaunchWallTimer = (startMs: number): void => {
            if (wallTimeoutMs === undefined) return;
            const remaining = startMs + wallTimeoutMs - nowFn();
            // Enforce wall deadline synchronously BEFORE forwarding launch so an already-expired
            // launch never creates an expired thread on T3.
            if (remaining <= 0) {
              throw makeLaunchWallErr(startMs);
            }
            if (launchWallArmed || !useLaunchWallTimer) return;
            launchWallArmed = true;
            cancelLaunchWallTimer = scheduleLaunchTimer(() => {
              launchWallReject?.(makeLaunchWallErr(startMs));
            }, remaining);
          };

          const expectedLaunchTitle = formatExpectedCheckerTitle(role, brief.briefId, attemptNumber, forbiddenToolRetry);
          const persistDispatchBeforeForward = (): void => {
            if (params.expectedEpoch !== undefined) {
              assertReservationEpochFresh(journalPath, effectiveSlot, params.expectedEpoch);
            }
            if (!dispatchPersisted) {
              dispatchStartMs = nowFn();
              dispatchProgressMs = dispatchProgressMs ?? dispatchStartMs;
              appendNextCheckerJournal(journalPath, params.runId, "checker_progress", clientRequestId, {
                role,
                briefId: brief.briefId,
                briefSha256: brief.briefSha256,
                requestSha256: brief.requestSha256,
                baseSha: effectiveBaseSha,
                commitSha,
                clientRequestId,
                projectId,
                checkoutDir,
                modelSelection: attemptModelSelection,
                provider: attemptModelSelection.provider,
                model: attemptModelSelection.model,
                ...attemptProvenance,
                waitStartedAtMs: dispatchStartMs,
                lastProgressAtMs: dispatchProgressMs,
                launchDispatched: true,
              });
              dispatchPersisted = true;
              attemptDispatchPersisted = true;
            }
            armLaunchWallTimer(dispatchStartMs!);
          };

          if (dispatchPersisted) {
            armLaunchWallTimer(dispatchStartMs!);
          } else if (!client.supportsBeforeForwardHook) {
            persistDispatchBeforeForward();
          }

          let launched: T3ThreadLaunchReply;
          try {
            if (params.expectedEpoch !== undefined) {
              assertReservationEpochFresh(journalPath, effectiveSlot, params.expectedEpoch);
            }
            const launchCall = launchGuardedThread(
              client,
              capabilities,
              {
                projectId,
                title: expectedLaunchTitle,
                modelSelection: attemptModelSelection,
                ...(attemptResolvedRoute !== undefined ? { resolvedRoute: attemptResolvedRoute } : {}),
                ...(useReadOnlyAccess ? { effectiveAccess: "read_only" as const } : {}),
                runtimeMode: params.runtimeMode ?? "full-access",
                workspaceStrategy: { type: "root" },
                clientRequestId,
                outputSchema: effectiveOutputSchema,
                message: prepareCheckerLaunchMessage({
                  briefText: verified.briefText,
                  briefSha256: brief.briefSha256,
                  briefId: brief.briefId,
                  clientRequestId,
                  requestCharLength: verified.briefBytes.subarray(0, verified.requestByteLength).toString("utf8").length,
                  checkoutDir,
                  scratchDirRel: scratchDirRel ?? resolveCheckerScratchDir(checkoutDir),
                  forbidOrchestrationToolsReminder: forbiddenToolRetry,
                }),
              },
              client.supportsBeforeForwardHook ? { onBeforeForward: persistDispatchBeforeForward } : undefined,
            );
            launchCall.catch(() => {});
            launched = await Promise.race([launchCall, launchWallPromise]);
          } finally {
            cancelLaunchWallTimer?.();
          }
          if (launched.deduplicated === true || preLaunchRec?.launchDispatched === true) reattached = true;
          threadId = launched.threadId ?? "";
          if (!threadId) {
            throw new Error(`t3_thread_launch for checker '${role}' returned no threadId.`);
          }
          threadRunId = launched.runId;
          if (!initialThreadRunId && threadRunId) {
            initialThreadRunId = threadRunId;
          }

          const startedWaitMs = dispatchStartMs ?? nowFn();
          const startedProgressMs = dispatchProgressMs ?? startedWaitMs;
          appendNextCheckerJournal(journalPath, params.runId, "checker_started", clientRequestId, {
            role,
            briefId: brief.briefId,
            briefSha256: brief.briefSha256,
            requestSha256: brief.requestSha256,
            baseSha: effectiveBaseSha,
            commitSha,
            clientRequestId,
            projectId,
            checkoutDir,
            threadId,
            ...(threadRunId ? { threadRunId } : {}),
            modelSelection: attemptModelSelection,
            provider: attemptModelSelection.provider,
            model: attemptModelSelection.model,
            ...attemptProvenance,
            ...(preserveProjectOnDefer ? { projectPreserved: true } : {}),
            waitStartedAtMs: startedWaitMs,
            lastProgressAtMs: startedProgressMs,
          });
          startedJournaled = true;
          retainForResume = false;
        }

        const persistedForTiming = lookupExistingChecker(journalPath, clientRequestId);
        const effectiveWaitStartMs = persistedForTiming?.waitStartedAtMs ?? nowFn();
        const persistedLastProgressMs = persistedForTiming?.lastProgressAtMs;
        const persistedLastItemCount = persistedForTiming?.lastItemCount;
        // R-P23: at most one soft-cap submit-now turn per attempt, also across crash-resume.
        let softCapRequested = persistedForTiming?.softCapRequested === true;
        const softCapEnabled = params.softCap !== false;
        const softNoProgressMs =
          noProgressTimeoutMs !== undefined ? softCapMs(noProgressTimeoutMs, attemptRoleConfig) : undefined;
        const softWallMs = wallTimeoutMs !== undefined ? softCapMs(wallTimeoutMs, attemptRoleConfig) : undefined;

        const wallGuard = createWallBudgetGuard({
          threadId,
          runId: repairRunId ?? threadRunId,
          waitStartMs: effectiveWaitStartMs,
          wallTimeoutMs,
          stage: `checker:${role}`,
          now: params.now,
          scheduleTimer: params.scheduleTimer,
        });
        activeWallGuard = wallGuard;

        const diagnosticOpts = {
          scheduleTimer: params.scheduleTimer,
          signal: params.signal,
          stage: `checker:${role}`,
          wallGuard,
        };

        const raceWithAbortAndWall = async <T>(call: Promise<T>): Promise<T> => {
          if (params.signal?.aborted) {
            call.catch(() => {});
            throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
          }
          const wallRaced = wallGuard.race(call);
          if (!params.signal) return wallRaced;
          return new Promise<T>((resolve, reject) => {
            let settled = false;
            const onAbort = (): void => {
              if (settled) return;
              settled = true;
              wallRaced.catch(() => {});
              reject(new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`));
            };
            params.signal!.addEventListener("abort", onAbort, { once: true });
            wallRaced.then(
              (val) => {
                if (settled) return;
                settled = true;
                params.signal!.removeEventListener("abort", onAbort);
                resolve(val);
              },
              (err) => {
                if (settled) return;
                settled = true;
                params.signal!.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          });
        };

        const sendSoftCapTurn = async (
          softErr: CheckerCapExceededError,
          targetRunId: string | undefined,
          noProgressBaselineMs: number,
        ): Promise<{ readonly itemCount?: number }> => {
          const wallHardDeadlineMs =
            wallTimeoutMs !== undefined ? effectiveWaitStartMs + wallTimeoutMs : undefined;
          const noProgressHardDeadlineMs =
            noProgressTimeoutMs !== undefined ? noProgressBaselineMs + noProgressTimeoutMs : undefined;
          const makeWallHardError = (currentNow: number): CheckerCapExceededError =>
            new CheckerCapExceededError({
              capKind: "wall_timeout",
              threadId: threadId!,
              runId: targetRunId,
              elapsedMs: currentNow - effectiveWaitStartMs,
              capMs: wallTimeoutMs!,
              stage: `checker:${role}`,
            });
          const makeNoProgressHardError = (currentNow: number): CheckerCapExceededError =>
            new CheckerCapExceededError({
              capKind: "no_progress",
              threadId: threadId!,
              runId: targetRunId,
              elapsedMs: currentNow - noProgressBaselineMs,
              capMs: noProgressTimeoutMs!,
              stage: `checker:${role}`,
            });
          const checkHardCaps = (currentNow: number = nowFn()): void => {
            // Evaluate both hard deadlines against a single timestamp so wall_timeout always takes priority on a tie.
            if (wallHardDeadlineMs !== undefined && wallTimeoutMs !== undefined && currentNow >= wallHardDeadlineMs) {
              throw makeWallHardError(currentNow);
            }
            if (
              noProgressHardDeadlineMs !== undefined &&
              noProgressTimeoutMs !== undefined &&
              currentNow >= noProgressHardDeadlineMs
            ) {
              throw makeNoProgressHardError(currentNow);
            }
          };
          checkHardCaps();
          if (params.signal?.aborted) {
            retainForResume = true;
            throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
          }
          const raceWithNoProgressHardCap = <T>(call: Promise<T>): Promise<T> => {
            const startNow = nowFn();
            checkHardCaps(startNow);
            if (noProgressHardDeadlineMs === undefined || noProgressTimeoutMs === undefined) {
              return call;
            }
            const useTimers = params.scheduleTimer !== undefined || params.now === undefined;
            if (!useTimers) {
              return call.then((val) => {
                checkHardCaps();
                return val;
              });
            }
            const remainingMs = noProgressHardDeadlineMs - startNow;
            const scheduleFn =
              params.scheduleTimer ??
              ((cb: () => void, delayMs: number): (() => void) => {
                const t = setTimeout(cb, delayMs);
                return () => clearTimeout(t);
              });
            return new Promise<T>((resolve, reject) => {
              let settled = false;
              let cancel: () => void = () => {};
              const arm = (delayMs: number): void => {
                cancel = scheduleFn(() => {
                  if (settled) return;
                  const fireNow = nowFn();
                  if (wallHardDeadlineMs !== undefined && wallTimeoutMs !== undefined && fireNow >= wallHardDeadlineMs) {
                    settled = true;
                    call.catch(() => {});
                    reject(makeWallHardError(fireNow));
                    return;
                  }
                  if (fireNow >= noProgressHardDeadlineMs) {
                    settled = true;
                    call.catch(() => {});
                    reject(makeNoProgressHardError(fireNow));
                    return;
                  }
                  arm(Math.max(1, noProgressHardDeadlineMs - fireNow));
                }, delayMs);
              };
              arm(remainingMs);
              call.then(
                (val) => {
                  if (settled) return;
                  settled = true;
                  cancel();
                  try {
                    checkHardCaps();
                    resolve(val);
                  } catch (capErr) {
                    reject(capErr);
                  }
                },
                (err) => {
                  if (settled) return;
                  settled = true;
                  cancel();
                  reject(err);
                },
              );
            });
          };
          const softCid = `${clientRequestId}:soft-cap`;
          const journalSoftCap = (extra: Record<string, unknown>): void => {
            appendNextCheckerJournal(journalPath, params.runId, "checker_progress", clientRequestId, {
              role,
              briefId: brief.briefId,
              briefSha256: brief.briefSha256,
              requestSha256: brief.requestSha256,
              baseSha: effectiveBaseSha,
              commitSha,
              clientRequestId,
              ...(projectId ? { projectId } : {}),
              ...(checkoutDir ? { checkoutDir } : {}),
              threadId,
              ...(targetRunId ? { threadRunId: targetRunId } : {}),
              modelSelection: attemptModelSelection,
              provider: attemptModelSelection.provider,
              model: attemptModelSelection.model,
              attempt: attemptNumber,
              softCapRequested: true,
              softCapKind: softErr.capKind,
              softCapMs: softErr.capMs,
              hardCapMs: softErr.capKind === "wall_timeout" ? wallTimeoutMs : noProgressTimeoutMs,
              softCapElapsedMs: softErr.elapsedMs,
              softCapClientRequestId: softCid,
              softCapMessage: CHECKER_SOFT_CAP_PROMPT,
              ...extra,
            });
          };
          // Journal intent BEFORE sending so a crash-resume never sends a second submit-now turn.
          journalSoftCap({});
          softCapRequested = true;
          try {
            const sent = await raceWithNoProgressHardCap(
              raceWithAbortAndWall(
                createT3Port(client).sendThread({
                  threadId: threadId!,
                  mode: "steer",
                  clientRequestId: softCid,
                  message: CHECKER_SOFT_CAP_PROMPT,
                  ...(attemptResolvedRoute !== undefined ? { resolvedRoute: attemptResolvedRoute } : {}),
                }),
              ),
            );
            journalSoftCap({ ...(sent.runId ? { softCapRunId: sent.runId } : {}) });
          } catch (sendErr) {
            if (
              sendErr instanceof CheckerCapExceededError ||
              sendErr instanceof TokenExpiredError ||
              sendErr instanceof WaitAbortedError
            ) {
              throw sendErr;
            }
            // A failed steer changes nothing else: the hard caps still decide the interrupt.
            journalSoftCap({ softCapSendError: sendErr instanceof Error ? sendErr.message : String(sendErr) });
            checkHardCaps();
          }
          // Baseline the thread's item count after the steer so the steer message itself is not progress.
          const baselineNow = nowFn();
          checkHardCaps(baselineNow);
          const remainingNoProgressMs =
            noProgressHardDeadlineMs !== undefined ? Math.max(1, noProgressHardDeadlineMs - baselineNow) : undefined;
          const baselineTimeoutMs =
            remainingNoProgressMs !== undefined
              ? Math.min(CAP_RECOVERY_RPC_TIMEOUT_MS, remainingNoProgressMs)
              : CAP_RECOVERY_RPC_TIMEOUT_MS;
          try {
            const snap = await raceWithNoProgressHardCap(
              raceWithShortTimeout(
                inspectThreadStallState(client, threadId!, targetRunId),
                baselineTimeoutMs,
                "t3_thread_read(soft-cap-baseline)",
                params.scheduleTimer,
                { signal: params.signal, threadId: threadId!, stage: `checker:${role}`, wallGuard },
              ),
            );
            return snap.itemCount !== undefined ? { itemCount: snap.itemCount } : {};
          } catch (snapErr) {
            if (
              snapErr instanceof CheckerCapExceededError ||
              snapErr instanceof TokenExpiredError ||
              snapErr instanceof WaitAbortedError
            ) {
              throw snapErr;
            }
            checkHardCaps();
            return {};
          }
        };

        const waitAndValidateTurn = async (
          targetRunId: string | undefined,
          waitOpts: {
            readonly initialLastProgressAtMs?: number;
            readonly initialLastItemCount?: number;
            readonly baselinePending?: boolean;
          },
        ): Promise<{ readonly validated: Out; readonly effectiveRunId: string | undefined }> => {
          let waited: T3ThreadWaitReply;
          let lastProgressSeenMs = waitOpts.initialLastProgressAtMs;
          const waitWithCaps = (
            caps: { readonly noProgressMs: number | undefined; readonly wallMs: number | undefined },
            opts: typeof waitOpts,
          ): Promise<T3ThreadWaitReply> =>
            waitWithStallDetection(client, {
              threadId: threadId!,
              runId: targetRunId,
              untilOutput: true,
              failFastOnIdleMissingOutput: true,
              timeoutMs: totalTimeoutMs,
              pollCapMs,
              noProgressTimeoutMs: caps.noProgressMs,
              wallTimeoutMs: caps.wallMs,
              initialWaitStartMs: effectiveWaitStartMs,
              ...(opts.initialLastProgressAtMs !== undefined
                ? { initialLastProgressAtMs: opts.initialLastProgressAtMs }
                : {}),
              ...(opts.initialLastItemCount !== undefined
                ? { initialLastItemCount: opts.initialLastItemCount }
                : {}),
              ...(opts.baselinePending === true ? { baselinePending: true } : {}),
              onProgress: ({ itemCount, observedAtMs }) => {
                lastProgressSeenMs = observedAtMs;
                try {
                  appendNextCheckerJournal(journalPath, params.runId, "checker_progress", clientRequestId, {
                    role,
                    briefId: brief.briefId,
                    briefSha256: brief.briefSha256,
                    requestSha256: brief.requestSha256,
                    baseSha: effectiveBaseSha,
                    commitSha,
                    clientRequestId,
                    ...(projectId ? { projectId } : {}),
                    ...(checkoutDir ? { checkoutDir } : {}),
                    threadId,
                    ...(targetRunId ? { threadRunId: targetRunId } : {}),
                    modelSelection: attemptModelSelection,
                    provider: attemptModelSelection.provider,
                    model: attemptModelSelection.model,
                    waitStartedAtMs: effectiveWaitStartMs,
                    lastProgressAtMs: observedAtMs,
                    lastItemCount: itemCount,
                  });
                } catch {
                  // Progress persistence is best-effort; never disrupt wait loop.
                }
              },
              now: params.now,
              sleep: params.sleep,
              scheduleTimer: params.scheduleTimer,
              signal: params.signal,
              stage: `checker:${role}`,
              timeoutMessage: `Checker '${role}' timed out waiting for output (threadId=${threadId}, clientRequestId=${clientRequestId}); temporary project retained for resume.`,
            });
          const hardCaps = { noProgressMs: noProgressTimeoutMs, wallMs: wallTimeoutMs };
          try {
            if (!softCapEnabled || softCapRequested) {
              waited = await waitWithCaps(hardCaps, waitOpts);
            } else {
              try {
                waited = await waitWithCaps({ noProgressMs: softNoProgressMs, wallMs: softWallMs }, waitOpts);
              } catch (softErr) {
                if (!(softErr instanceof CheckerCapExceededError)) throw softErr;
                // R-P23: the soft cap fired (same no-progress sampling as the hard cap, so unknown is
                // never idle). Steer ONE submit-now turn, then wait on the unchanged hard caps.
                const baseline = await sendSoftCapTurn(
                  softErr,
                  targetRunId,
                  lastProgressSeenMs ?? effectiveWaitStartMs,
                );
                waited = await waitWithCaps(hardCaps, {
                  ...(lastProgressSeenMs !== undefined ? { initialLastProgressAtMs: lastProgressSeenMs } : {}),
                  ...(baseline.itemCount !== undefined
                    ? { initialLastItemCount: baseline.itemCount }
                    : { baselinePending: true }),
                });
              }
            }
          } catch (waitErr) {
            if (waitErr instanceof ThreadStalledError && waitErr.idleMissingOutput) {
              const effectiveNoOutRunId = waitErr.runId ?? targetRunId;
              const rejErr = await readBestEffortSubmissionRejectionError(
                client,
                threadId!,
                effectiveNoOutRunId,
                diagnosticOpts,
              );
              throw new CheckerTurnNoOutputError(
                `Checker '${role}' thread '${threadId}' ended its turn without an accepted t3_submit_output.`,
                rejErr,
                effectiveNoOutRunId,
              );
            }
            throw waitErr;
          }

          const resolvedRunId = waited.runId ?? targetRunId;

          // Fix H: Trust T3's own output receipt (non-null output from t3_thread_wait / outputSchema)
          // as the sole source of truth for whether the checker submitted output. Validate every
          // non-null terminal receipt BEFORE consulting status to explain a missing receipt.
          if (waited.output === undefined || waited.output === null) {
            const waitedStatus = waited.status ?? "";
            const waitStatusState = classifyThreadInspectionIdleState({
              inspected: waitedStatus.length > 0,
              pendingRequestCount: 0,
              ...(waitedStatus ? { runStatus: waitedStatus } : {}),
            });
            if (waitStatusState !== "idle") {
              // General rule ("unknown is not idle"): a status-less or active wait reply with null
              // output MUST confirm idle state via fresh inspection before triggering repair.
              let confirmedIdle = false;
              let confirmedStatus: string | undefined = waitedStatus || undefined;
              try {
                const insp = await raceWithShortTimeout(
                  inspectThreadStallState(client, threadId!, resolvedRunId),
                  CAP_RECOVERY_RPC_TIMEOUT_MS,
                  "t3_thread_read(no-output-idle-check)",
                  params.scheduleTimer,
                  { signal: params.signal, threadId: threadId!, stage: `checker:${role}`, wallGuard },
                );
                confirmedStatus = insp.runStatus ?? insp.threadStatus ?? confirmedStatus;
                confirmedIdle = classifyThreadInspectionIdleState(insp) === "idle";
              } catch (inspErr) {
                if (
                  inspErr instanceof CheckerCapExceededError ||
                  inspErr instanceof TokenExpiredError ||
                  inspErr instanceof WaitAbortedError
                ) {
                  throw inspErr;
                }
              }
              if (!confirmedIdle) {
                throw new ThreadStalledError({
                  stopReason: "wait_timeout",
                  threadId: threadId!,
                  runId: resolvedRunId,
                  pendingRequestCount: 0,
                  ...(confirmedStatus ? { threadStatus: confirmedStatus } : {}),
                  stage: `checker:${role}`,
                  idleMissingOutput: false,
                  question:
                    `Checker '${role}' thread '${threadId}' returned no output without confirmed idle/terminal status ` +
                    `(status=${confirmedStatus ?? "unknown"}). Inspect the thread in T3 Code and run \`fullsend resume ${params.runId}\` when ready.`,
                });
              }
            }
            const rejErr = await readBestEffortSubmissionRejectionError(
              client,
              threadId!,
              resolvedRunId,
              diagnosticOpts,
            );
            const reason =
              waitedStatus && waitedStatus !== "completed"
                ? `Checker '${role}' thread '${threadId}' ended with non-completed status '${waitedStatus}' and no structured output.`
                : `Checker '${role}' thread '${threadId}' completed with no structured output.`;
            throw new CheckerTurnNoOutputError(reason, rejErr, resolvedRunId);
          }

          let parsedOut: Out;
          try {
            parsedOut = validateOutput(waited.output);
            if (role === "reviewer" || !params.validateOutputOverride) {
              assertOutputMatchesBoundShas(
                role,
                parsedOut as unknown as CheckerOutputByRole[CheckerRole],
                effectiveBaseSha,
                commitSha,
              );
            }
          } catch (valErr) {
            const valMsg = valErr instanceof Error ? valErr.message : String(valErr);
            throw new CheckerTurnNoOutputError(valMsg, valMsg, resolvedRunId);
          }

          return { validated: parsedOut, effectiveRunId: resolvedRunId };
        };

        const dispatchRepairTurn = async (
          msg: string,
        ): Promise<{
          readonly runId: string;
          readonly progressAtMs: number;
          readonly itemCount?: number;
          readonly baselinePending?: boolean;
        }> => {
          wallGuard.check();
          if (params.signal?.aborted) {
            retainForResume = true;
            throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
          }
          // Keep repair intent pending (retainForResume=true) across any ambiguous RPC error or
          // reply missing runId so we NEVER advance to attempt 2 without waiting for a committed repair.
          retainForResume = true;
          const repairCid = repairClientRequestId ?? `${clientRequestId}:no-output-repair`;
          repairClientRequestId = repairCid;

          let dispatchProgressMs = persistedForTiming?.repairDispatched
            ? persistedForTiming.lastProgressAtMs
            : undefined;

          const persistRepairDispatched = (): void => {
            wallGuard.check();
            if (params.signal?.aborted) {
              throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
            }
            if (!repairDispatched) {
              dispatchProgressMs = dispatchProgressMs ?? nowFn();
              appendNextCheckerJournal(journalPath, params.runId, "checker_no_output_repair_requested", clientRequestId, {
                role,
                briefId: brief.briefId,
                briefSha256: brief.briefSha256,
                requestSha256: brief.requestSha256,
                baseSha: effectiveBaseSha,
                commitSha,
                clientRequestId,
                ...(projectId ? { projectId } : {}),
                ...(checkoutDir ? { checkoutDir } : {}),
                threadId,
                ...(threadRunId ? { threadRunId } : {}),
                ...(initialThreadRunId ? { initialThreadRunId } : {}),
                repairClientRequestId: repairCid,
                repairDispatched: true,
                baselinePending: true,
                lastProgressAtMs: dispatchProgressMs,
                modelSelection: attemptModelSelection,
                provider: attemptModelSelection.provider,
                model: attemptModelSelection.model,
                attempt: attemptNumber,
                repairMessage: msg,
              });
              repairDispatched = true;
            }
          };

          const tryReconcileCommittedRepair = async (): Promise<string | undefined> => {
            wallGuard.check();
            if (params.signal?.aborted) {
              throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
            }
            const rec = await reconcileCommittedRepairRun(client, threadId!, {
              initialRunId: initialThreadRunId,
              expectedRepairMessage: msg,
              expectedRepairClientRequestId: repairCid,
              ...diagnosticOpts,
            });
            if (rec.committed) {
              if (!rec.runId) {
                throw new Error(
                  `Repair message for checker '${role}' thread '${threadId}' is already committed on T3, ` +
                    `but no distinct repair runId could be identified; refusing to send a duplicate repair.`,
                );
              }
              return rec.runId;
            }
            return undefined;
          };

          const sendOnce = async (): Promise<T3ThreadSendReply> => {
            wallGuard.check();
            if (params.signal?.aborted) {
              throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
            }
            if (!client.supportsBeforeForwardHook) {
              persistRepairDispatched();
            }
            return raceWithAbortAndWall(
              createT3Port(client).sendThread(
                {
                  threadId: threadId!,
                  mode: "queue",
                  clientRequestId: repairCid,
                  outputSchema: effectiveOutputSchema,
                  message: msg,
                  ...(attemptResolvedRoute !== undefined ? { resolvedRoute: attemptResolvedRoute } : {}),
                },
                client.supportsBeforeForwardHook ? { onBeforeForward: persistRepairDispatched } : undefined,
              ),
            );
          };

          let sentRunId: string | undefined;
          let lastSendErr: unknown;
          if (resumedWithUncertainRepairDispatch) {
            // S1: A prior session already forwarded t3_thread_send without receiving runId.
            // Because T3 scopes send deduplication to the authenticated client session, NEVER
            // resend under a new session if delivery is not yet visible in the thread transcript;
            // either recover the committed repair runId or stop resumably while delivery is uncertain.
            const recoveredRunId = await tryReconcileCommittedRepair();
            if (recoveredRunId) {
              sentRunId = recoveredRunId;
            } else {
              throw new ThreadStalledError({
                stopReason: "wait_timeout",
                threadId: threadId!,
                pendingRequestCount: 0,
                stage: `checker:${role}`,
                question:
                  `Previous session dispatched repair turn (clientRequestId=${repairCid}) for checker '${role}' ` +
                  `on thread '${threadId}', but delivery is not yet visible in the thread transcript. ` +
                  `Refusing to resend under a new session to avoid duplicate repairs; wait briefly or inspect ` +
                  `thread '${threadId}' in T3 Code, then run \`fullsend resume ${params.runId}\`.`,
                message:
                  `Repair turn delivery is uncertain after session reauthentication for checker '${role}' ` +
                  `thread '${threadId}' (repairClientRequestId=${repairCid}); refusing duplicate send.`,
              });
            }
          } else {
            for (let sendTry = 0; sendTry < 2; sendTry += 1) {
              if (repairDispatched) {
                const recoveredRunId = await tryReconcileCommittedRepair();
                if (recoveredRunId) {
                  sentRunId = recoveredRunId;
                  break;
                }
              }
              try {
                const res = await sendOnce();
                const candidateRunId = res.runId ?? "";
                if (candidateRunId) {
                  sentRunId = candidateRunId;
                  break;
                }
                lastSendErr = new Error(
                  `t3_thread_send repair for checker '${role}' thread '${threadId}' returned no runId.`,
                );
              } catch (sendErr) {
                if (
                  sendErr instanceof CheckerCapExceededError ||
                  sendErr instanceof TokenExpiredError ||
                  sendErr instanceof WaitAbortedError
                ) {
                  throw sendErr;
                }
                lastSendErr = sendErr;
              }
            }
            if (!sentRunId && repairDispatched) {
              const recoveredRunId = await tryReconcileCommittedRepair();
              if (recoveredRunId) {
                sentRunId = recoveredRunId;
              }
            }
          }
          if (!sentRunId) {
            // Keep retainForResume=true so resume reconciles against the thread before retrying.
            throw lastSendErr instanceof Error ? lastSendErr : new Error(String(lastSendErr));
          }
          wallGuard.check();
          repairRunId = sentRunId;
          threadRunId = sentRunId;
          const progressAtMs = dispatchProgressMs ?? nowFn();

          // Sample thread-wide itemCount right after repair dispatch so pre-repair items never count
          // as progress on the repair turn (including after crash-resume). Bound the read by the
          // remaining wall budget as well as CAP_RECOVERY_RPC_TIMEOUT_MS, and if interrupted or
          // failed, persist baselinePending=true instead of guessing or inheriting pre-repair items.
          let baselineItemCount: number | undefined;
          let baselinePending = false;
          try {
            const snap = await raceWithShortTimeout(
              inspectThreadStallState(client, threadId!, sentRunId),
              CAP_RECOVERY_RPC_TIMEOUT_MS,
              "t3_thread_read(repair-baseline)",
              params.scheduleTimer,
              { signal: params.signal, threadId: threadId!, stage: `checker:${role}`, wallGuard },
            );
            if (snap.itemCount !== undefined) {
              baselineItemCount = snap.itemCount;
            } else {
              baselinePending = true;
            }
          } catch (snapErr) {
            if (
              snapErr instanceof CheckerCapExceededError ||
              snapErr instanceof TokenExpiredError ||
              snapErr instanceof WaitAbortedError
            ) {
              // Repair runId is already known; persist it with baselinePending=true before propagating.
              appendNextCheckerJournal(journalPath, params.runId, "checker_no_output_repair_requested", clientRequestId, {
                role,
                briefId: brief.briefId,
                briefSha256: brief.briefSha256,
                requestSha256: brief.requestSha256,
                baseSha: effectiveBaseSha,
                commitSha,
                clientRequestId,
                ...(projectId ? { projectId } : {}),
                ...(checkoutDir ? { checkoutDir } : {}),
                threadId,
                threadRunId: sentRunId,
                ...(initialThreadRunId ? { initialThreadRunId } : {}),
                repairClientRequestId: repairCid,
                repairDispatched: true,
                repairRunId: sentRunId,
                baselinePending: true,
                modelSelection: attemptModelSelection,
                provider: attemptModelSelection.provider,
                model: attemptModelSelection.model,
                attempt: attemptNumber,
                repairMessage: msg,
                lastProgressAtMs: progressAtMs,
              });
              throw snapErr;
            }
            baselinePending = true;
          }
          appendNextCheckerJournal(journalPath, params.runId, "checker_no_output_repair_requested", clientRequestId, {
            role,
            briefId: brief.briefId,
            briefSha256: brief.briefSha256,
            requestSha256: brief.requestSha256,
            baseSha: effectiveBaseSha,
            commitSha,
            clientRequestId,
            ...(projectId ? { projectId } : {}),
            ...(checkoutDir ? { checkoutDir } : {}),
            threadId,
            threadRunId: sentRunId,
            ...(initialThreadRunId ? { initialThreadRunId } : {}),
            repairClientRequestId: repairCid,
            repairDispatched: true,
            repairRunId: sentRunId,
            modelSelection: attemptModelSelection,
            provider: attemptModelSelection.provider,
            model: attemptModelSelection.model,
            attempt: attemptNumber,
            repairMessage: msg,
            lastProgressAtMs: progressAtMs,
            ...(baselineItemCount !== undefined ? { lastItemCount: baselineItemCount } : { baselinePending: true }),
          });
          retainForResume = false;
          return { runId: sentRunId, progressAtMs, itemCount: baselineItemCount, baselinePending };
        };

        try {
          let turnResult: { readonly validated: Out; readonly effectiveRunId: string | undefined };
          if (repairRequested) {
            // Crash-resume idempotency: strictly one repair turn per attempt.
            if (!repairRunId) {
              const dispatched = await dispatchRepairTurn(repairMessage ?? CHECKER_NO_OUTPUT_REPAIR_PROMPT);
              turnResult = await waitAndValidateTurn(dispatched.runId, {
                initialLastProgressAtMs: dispatched.progressAtMs,
                initialLastItemCount: dispatched.itemCount,
                baselinePending: dispatched.baselinePending,
              });
            } else {
              turnResult = await waitAndValidateTurn(repairRunId, {
                initialLastProgressAtMs: persistedLastProgressMs,
                initialLastItemCount: persistedLastItemCount,
                baselinePending: persistedForTiming?.repairBaselinePending === true,
              });
            }
          } else {
            try {
              turnResult = await waitAndValidateTurn(threadRunId, {
                initialLastProgressAtMs: persistedLastProgressMs,
                initialLastItemCount: persistedLastItemCount,
              });
            } catch (firstErr) {
              if (!(firstErr instanceof CheckerTurnNoOutputError)) {
                throw firstErr;
              }
              if (!initialThreadRunId && firstErr.runId) {
                initialThreadRunId = firstErr.runId;
              }
              if (params.signal?.aborted) {
                retainForResume = true;
                throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
              }
              const beforeRepairMsg = await readLastAssistantMessage(client, threadId, diagnosticOpts);
              if (params.signal?.aborted) {
                retainForResume = true;
                throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
              }
              const builtRepairMsg = buildNoOutputRepairMessage(firstErr.rejectionError);
              const repairCid = repairClientRequestId ?? `${clientRequestId}:no-output-repair`;
              appendNextCheckerJournal(journalPath, params.runId, "checker_no_output_repair_requested", clientRequestId, {
                role,
                briefId: brief.briefId,
                briefSha256: brief.briefSha256,
                requestSha256: brief.requestSha256,
                baseSha: effectiveBaseSha,
                commitSha,
                clientRequestId,
                ...(projectId ? { projectId } : {}),
                ...(checkoutDir ? { checkoutDir } : {}),
                threadId,
                ...(threadRunId ? { threadRunId } : {}),
                ...(initialThreadRunId ? { initialThreadRunId } : {}),
                repairClientRequestId: repairCid,
                repairDispatched: false,
                modelSelection: attemptModelSelection,
                provider: attemptModelSelection.provider,
                model: attemptModelSelection.model,
                attempt: attemptNumber,
                error: firstErr.message,
                ...(firstErr.rejectionError ? { rejectionError: firstErr.rejectionError } : {}),
                repairMessage: builtRepairMsg,
                ...(beforeRepairMsg ? { lastAssistantMessage: beforeRepairMsg } : {}),
              });
              repairRequested = true;
              repairDispatched = false;
              repairClientRequestId = repairCid;
              repairMessage = builtRepairMsg;
              const dispatched = await dispatchRepairTurn(builtRepairMsg);
              turnResult = await waitAndValidateTurn(dispatched.runId, {
                initialLastProgressAtMs: dispatched.progressAtMs,
                initialLastItemCount: dispatched.itemCount,
                baselinePending: dispatched.baselinePending,
              });
            }
          }
          validated = turnResult.validated;
          effectiveRunId = turnResult.effectiveRunId;
        } catch (noOutErr) {
          if (noOutErr instanceof CheckerTurnNoOutputError) {
            if (params.signal?.aborted) {
              retainForResume = true;
              throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
            }
            let lastAssistantMessage: string | undefined;
            try {
              lastAssistantMessage = await readLastAssistantMessage(client, threadId, diagnosticOpts);
            } catch (diagErr) {
              if (diagErr instanceof CheckerCapExceededError) {
                throw diagErr;
              }
              if (diagErr instanceof TokenExpiredError || diagErr instanceof WaitAbortedError) {
                retainForResume = true;
                throw diagErr;
              }
              // Best-effort diagnostic read before preserving failed attempt.
            }
            if (params.signal?.aborted) {
              retainForResume = true;
              throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
            }
            // Fix E (R-P4): Scan full transcript even on no-output before preserving/retrying.
            const noOutScan = await scanAndPersistForChecker({
              client,
              journalPath,
              runId: params.runId,
              clientRequestId,
              role,
              briefId: brief.briefId,
              briefSha256: brief.briefSha256,
              requestSha256: brief.requestSha256,
              baseSha: effectiveBaseSha,
              commitSha,
              projectId,
              checkoutDir,
              threadId,
              threadRunId: repairRunId ?? threadRunId,
              modelSelection: attemptModelSelection,
              shouldJournal: true,
              requireQuiescence: true,
              timeoutMs: totalTimeoutMs,
              pollCapMs,
              now: params.now,
              sleep: params.sleep,
              scheduleTimer: params.scheduleTimer,
              signal: params.signal,
              stage: `checker:${role}`,
              wallGuard: activeWallGuard,
            });
            if (!noOutScan.ok) {
              throw new CheckerForbiddenToolError({
                role,
                threadId,
                clientRequestId,
                projectId,
                scannedItems: noOutScan.scannedItems,
                violations: noOutScan.violations,
              });
            }
            preserveProjectOnFailure = true;
            appendNextCheckerJournal(journalPath, params.runId, "checker_no_output", clientRequestId, {
              role,
              briefId: brief.briefId,
              briefSha256: brief.briefSha256,
              requestSha256: brief.requestSha256,
              baseSha: effectiveBaseSha,
              commitSha,
              clientRequestId,
              ...(projectId ? { projectId } : {}),
              ...(checkoutDir ? { checkoutDir } : {}),
              threadId,
              ...(repairRunId ? { threadRunId: repairRunId, repairRunId } : threadRunId ? { threadRunId } : {}),
              modelSelection: attemptModelSelection,
              provider: attemptModelSelection.provider,
              model: attemptModelSelection.model,
              ...attemptProvenance,
              attempt: attemptNumber,
              repairAttempted: true,
              ...(repairMessage ? { repairMessage } : {}),
              ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
              projectPreserved: true,
              error: noOutErr.message,
            });
            throw new CheckerAttemptNoOutputError({
              threadId,
              lastError: noOutErr.message,
              lastAssistantMessage,
            });
          }
          throw noOutErr;
        }
      } catch (err) {
        if (err instanceof ThreadStalledError || err instanceof WaitAbortedError || err instanceof TokenExpiredError) {
          retainForResume = true;
        } else if (err instanceof CheckerCapExceededError) {
          await runCapRecovery(err);
        }
        throw err;
      }

      // Post-run belt-and-suspenders check that brief and request remained untouched on disk.
      verifyBriefIntegrity({
        briefPath: brief.briefPath,
        expectedBriefSha256: brief.briefSha256,
        requestPath,
        expectedRequestSha256: brief.requestSha256,
        role,
        baseOnly: isBaseOnly,
      });

      // Fix E (R-P4): Confirm whole-thread quiescence, scan full paginated activity transcript for
      // forbidden tools, and persist `checker_transcript_scanned` BEFORE accepting output or deleting project.
      let transcriptScan: ScanAndPersistTranscriptResult;
      try {
        transcriptScan = await scanAndPersistForChecker({
          client,
          journalPath,
          runId: params.runId,
          clientRequestId,
          role,
          briefId: brief.briefId,
          briefSha256: brief.briefSha256,
          requestSha256: brief.requestSha256,
          baseSha: effectiveBaseSha,
          commitSha,
          projectId,
          checkoutDir,
          threadId,
          threadRunId: effectiveRunId,
          modelSelection: attemptModelSelection,
          shouldJournal: true,
          requireQuiescence: true,
          timeoutMs: totalTimeoutMs,
          pollCapMs,
          now: params.now,
          sleep: params.sleep,
          scheduleTimer: params.scheduleTimer,
          signal: params.signal,
          stage: `checker:${role}`,
          wallGuard: activeWallGuard,
        });
      } catch (scanErr) {
        if (scanErr instanceof ThreadStalledError || scanErr instanceof WaitAbortedError || scanErr instanceof TokenExpiredError) {
          retainForResume = true;
        } else if (scanErr instanceof CheckerCapExceededError) {
          await runCapRecovery(scanErr);
        }
        throw scanErr;
      }
      if (!transcriptScan.ok) {
        throw new CheckerForbiddenToolError({
          role,
          threadId,
          clientRequestId,
          projectId,
          scannedItems: transcriptScan.scannedItems,
          violations: transcriptScan.violations,
        });
      }

      if (isDynamicLock(lock)) {
        try {
          const servedRead = await createT3Port(client).readThread({
            threadId,
            view: "messages",
            limit: 1,
          });
          const matchedRun = effectiveRunId
            ? servedRead.recentRuns.find((r) => r.runId === effectiveRunId)
            : servedRead.recentRuns.at(-1);
          const observedModel =
            matchedRun?.servedModel ??
            matchedRun?.executedModel ??
            servedRead.thread?.servedModel ??
            servedRead.thread?.executedModel;
          if (observedModel) {
            checkServedModelConsistency({
              role: attemptRoleConfig,
              observedModel,
              capabilities,
            });
          }
        } catch (servedErr) {
          if (servedErr instanceof Error && servedErr.name === "ServedModelVerificationError") {
            throw servedErr;
          }
          // Best-effort read; ignore transient read failure if transcript scan already succeeded.
        }
      }

      appendNextCheckerJournal(journalPath, params.runId, "checker_completed", clientRequestId, {
        role,
        briefId: brief.briefId,
        briefSha256: brief.briefSha256,
        requestSha256: brief.requestSha256,
        baseSha: effectiveBaseSha,
        commitSha,
        clientRequestId,
        ...(projectId ? { projectId } : {}),
        ...(checkoutDir ? { checkoutDir } : {}),
        threadId,
        ...(effectiveRunId ? { threadRunId: effectiveRunId } : {}),
        modelSelection: attemptModelSelection,
        provider: attemptModelSelection.provider,
        model: attemptModelSelection.model,
        ...attemptProvenance,
        ...(preserveProjectOnDefer ? { projectPreserved: true } : {}),
        ...(repairRequested ? { repairAttempted: true } : {}),
        output: validated,
      });

      if (isDynamicLock(lock)) {
        const curEpoch = replayJournalIfPresent(journalPath)?.routing?.currentEpoch ?? 0;
        appendJournalEvent(journalPath, {
          runId: params.runId,
          type: "attempt_accepted",
          stage: "checker",
          transitionId: `${params.runId}:attempt:${clientRequestId}:accepted`,
          payload: omitUndefined({
            attemptId: clientRequestId,
            slot: effectiveSlot,
            epoch: attemptAssignmentEpoch ?? curEpoch,
            clientRequestId,
            threadId,
            baseHeadSha: effectiveBaseSha,
            candidateHeadSha: commitSha,
            acceptedRef: `refs/checkers/${effectiveSlot}`,
            family: attemptProvenance.family,
            provider: attemptRoleConfig.provider,
            model: attemptRoleConfig.model,
            canonicalModel: attemptProvenance.canonicalModel,
            resolvedRoute: attemptResolvedRoute,
          }),
        });
      }

      return {
        role,
        briefId: brief.briefId,
        briefSha256: brief.briefSha256,
        requestSha256: brief.requestSha256,
        commitSha,
        clientRequestId,
        projectId,
        threadId,
        threadRunId: effectiveRunId,
        provider: attemptModelSelection.provider,
        model: attemptModelSelection.model,
        reattached,
        output: validated,
      };
    } catch (err) {
      primaryError = err;
      if (err instanceof TokenExpiredError || err instanceof WaitAbortedError) {
        retainForResume = true;
      } else if (err instanceof StaleEpochFenceError && !attemptDispatchPersisted) {
        // Launch was never forwarded to T3; clean up the superseded attempt's temporary project/checkout now.
        retainForResume = false;
      } else if (err instanceof CheckerAttemptNoOutputError) {
        preserveProjectOnFailure = true;
      }
      if (
        startedJournaled &&
        !retainForResume &&
        !capRecoveryEntered &&
        !(err instanceof WaitAbortedError) &&
        !(err instanceof CheckerCapExceededError) &&
        !(err instanceof CheckerCapCleanupError) &&
        !(err instanceof CheckerAttemptNoOutputError) &&
        !(err instanceof CheckerForbiddenToolError)
      ) {
        // Fix H: Keep the checker's project when it fails, instead of deleting it,
        // and journal its last assistant message (~2 KB) for diagnosis.
        preserveProjectOnFailure = true;
        const errorMsg = err instanceof Error ? err.message : String(err);
        let lastAssistantMessage: string | undefined;
        if (threadId) {
          try {
            lastAssistantMessage = await readLastAssistantMessage(client, threadId, {
              scheduleTimer: params.scheduleTimer,
              stage: `checker:${role}`,
              wallGuard: activeWallGuard,
            });
          } catch (diagErr) {
            if (diagErr instanceof CheckerCapExceededError) {
              primaryError = diagErr;
              await runCapRecovery(diagErr);
              throw diagErr;
            }
            // Never mask primary error if best-effort diagnostic read fails.
          }
        }
        try {
          appendNextCheckerJournal(journalPath, params.runId, "checker_failed", clientRequestId, {
            role,
            briefId: brief.briefId,
            briefSha256: brief.briefSha256,
            requestSha256: brief.requestSha256,
            baseSha: effectiveBaseSha,
            commitSha,
            clientRequestId,
            ...(projectId ? { projectId } : {}),
            ...(checkoutDir ? { checkoutDir } : {}),
            ...(threadId ? { threadId } : {}),
            ...(threadRunId ? { threadRunId } : {}),
            modelSelection: attemptModelSelection,
            provider: attemptModelSelection.provider,
            model: attemptModelSelection.model,
            ...attemptProvenance,
            ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
            projectPreserved: true,
            error: errorMsg,
          });
        } catch {
          // Do not mask primary error if journal write fails.
        }
      }
      throw err;
    } finally {
      if (!retainForResume && !preserveProjectOnFailure && !cleanedUp && (projectId || checkoutDir)) {
        let cleanupError: unknown;
        if (deferDestructiveCleanupReason) {
          cleanupError = new Error(deferDestructiveCleanupReason);
        } else {
          const isCapRecovery = capRecoveryEntered || primaryError instanceof CheckerCapExceededError;
          try {
            await cleanupCheckerResources(client, journalPath, params.runId, clientRequestId, {
              role,
              briefId: brief.briefId,
              briefSha256: brief.briefSha256,
              requestSha256: brief.requestSha256,
              baseSha: effectiveBaseSha,
              commitSha,
              projectId,
              checkoutDir,
              modelSelection: attemptModelSelection,
              shouldJournal: preparedJournaled || startedJournaled,
              ...(isCapRecovery
                ? {
                    // Q1 = 1A exact gate: allow force:true ONLY after the checker is confirmed stopped
                    // by its own launch-returned ID, every page of post-stop t3_thread_list showed only
                    // that ID, and projectPreserved has never been set. Otherwise use force:false only.
                    forceDelete: Boolean(threadId) && attemptInterrupted && !preserveProjectOnDefer,
                    rpcTimeoutMs: CAP_RECOVERY_RPC_TIMEOUT_MS,
                    scheduleTimer: params.scheduleTimer,
                  }
                : preserveProjectOnDefer
                  ? { forceDelete: false }
                  : {}),
            });
            cleanedUp = true;
          } catch (err) {
            if (isCapRecovery) {
              preserveProjectOnDefer = true;
            }
            cleanupError = err;
          }
        }
        if (cleanupError) {
          if (primaryError === undefined) {
            if (preserveProjectOnDefer && !(cleanupError instanceof TokenExpiredError)) {
              if (preparedJournaled || startedJournaled) {
                recordDeferredCheckerCleanup(journalPath, params.runId, clientRequestId, cleanupError, {
                  role,
                  briefId: brief.briefId,
                  briefSha256: brief.briefSha256,
                  requestSha256: brief.requestSha256,
                  baseSha: effectiveBaseSha,
                  commitSha,
                  projectId,
                  checkoutDir,
                  modelSelection: attemptModelSelection,
                  projectPreserved: true,
                });
              }
            } else {
              throw cleanupError;
            }
          } else if (preparedJournaled || startedJournaled) {
            recordDeferredCheckerCleanup(journalPath, params.runId, clientRequestId, cleanupError, {
              role,
              briefId: brief.briefId,
              briefSha256: brief.briefSha256,
              requestSha256: brief.requestSha256,
              baseSha: effectiveBaseSha,
              commitSha,
              projectId,
              checkoutDir,
              modelSelection: attemptModelSelection,
              projectPreserved: preserveProjectOnDefer,
            });
          }
        }
      }
    }
  };

  // Fix D (R-P5) + Fix H: advance to a resumed cycle ONLY when this specific checker already exhausted
  // both retryable attempts (capped or no_output) in the prior cycle, the owner resumed THIS checker's
  // stop, AND every prior capped attempt is confirmed stopped (interrupted=true or cleanedUp=true).
  await reconcileAllCappedForBaseCid({ swallowForbidden: true });
  const isRetryableAttempt = (r: CheckerRunRecord | undefined): boolean =>
    r?.status === "capped" || r?.status === "no_output" || isTransientFailure(r);
  const assertCappedAttemptStopped = (cid: string, fallbackThreadId = ""): void => {
    const rec = lookupExistingChecker(journalPath, cid);
    // General rule (uncertain cleanup/recovery): require confirmed cleanup (!rec.cleanedUp stops
    // with checker_cleanup_uncertain) before launching a retry or advancing.
    if (rec?.status === "capped" && !rec.cleanedUp) {
      throw new CheckerCapCleanupError({
        role,
        threadId: rec.threadId ?? fallbackThreadId,
        projectId: rec.projectId,
        interruptError: rec.interruptError,
        cleanupError: rec.cleanupDeferredError,
      });
    }
  };

  const runAttemptCycle = async (
    cycleBaseCid: string,
    forbiddenToolRetry: boolean,
  ): Promise<RunCheckerResult<R, Out>> => {
    const cycleState = replayJournalIfPresent(journalPath);
    const cyclePrefixFor = (c: number): string => (c === 0 ? cycleBaseCid : `${cycleBaseCid}:resumed-${c}`);
    // Match ONLY checker_runaway / checker_no_output resumptions belonging to THIS specific checker cycle.
    const matchingCycleResumptions =
      cycleState?.stopResumptions.filter(
        (r) =>
          (r.stopReason === "checker_runaway" || r.stopReason === "checker_no_output") &&
          r.checkerClientRequestId === cycleBaseCid,
      ) ?? [];
    let activeCycle = 0;
    if (cycleState) {
      while (true) {
        const pfx = cyclePrefixFor(activeCycle);
        const pfx1 = allocateUnretiredCid(cycleState.checkers, pfx);
        const pfx2 = allocateUnretiredCid(cycleState.checkers, `${pfx}:cap-retry-2`);
        const r1 = cycleState.checkers[pfx1];
        const r2 = cycleState.checkers[pfx2];
        const expectedStopReason = r2?.status === "no_output" || isTransientFailure(r2) ? "checker_no_output" : "checker_runaway";
        const authorizedForCycle = matchingCycleResumptions.some(
          (res) =>
            res.stopReason === expectedStopReason &&
            (res.exhaustedCycle === undefined || res.exhaustedCycle === activeCycle),
        );
        if (
          isRetryableAttempt(r1) &&
          isRetryableAttempt(r2) &&
          authorizedForCycle &&
          activeCycle < matchingCycleResumptions.length
        ) {
          assertCappedAttemptStopped(pfx1);
          assertCappedAttemptStopped(pfx2);
          activeCycle += 1;
        } else {
          break;
        }
      }
    }
    const latestForAttempts = replayJournalIfPresent(journalPath)?.checkers;
    const cyclePrefix = cyclePrefixFor(activeCycle);
    const attempt1Cid = allocateUnretiredCid(latestForAttempts, cyclePrefix);
    const attempt2Cid = allocateUnretiredCid(latestForAttempts, `${cyclePrefix}:cap-retry-2`);

    type FirstAttemptFailure =
      | { readonly kind: "capped"; readonly capKind: CheckerCapKind; readonly threadId: string; readonly capMs: number; readonly elapsedMs: number }
      | { readonly kind: "no_output"; readonly threadId: string; readonly error: string; readonly lastAssistantMessage?: string };

    let firstFailure: FirstAttemptFailure | undefined;
    const existingAttempt1 = lookupExistingChecker(journalPath, attempt1Cid);
    if (existingAttempt1?.status === "capped") {
      assertCheckerRecordMatches(
        existingAttempt1,
        role,
        brief.briefSha256,
        effectiveBaseSha,
        commitSha,
        pinnedModelSelection,
        allowedHistoricalModelSelections,
      );
      await reconcileCappedChecker(client, journalPath, params.runId, attempt1Cid, params.scheduleTimer, {
        now: params.now,
        sleep: params.sleep,
      });
      firstFailure = {
        kind: "capped",
        capKind: existingAttempt1.capKind ?? "no_progress",
        threadId: existingAttempt1.threadId ?? "",
        capMs: existingAttempt1.capLimitMs ?? (params.noProgressTimeoutMs ?? lock.checkerCaps.noProgressTimeoutMs),
        elapsedMs: existingAttempt1.capElapsedMs ?? 0,
      };
    } else if (existingAttempt1 !== undefined && isTransientFailure(existingAttempt1)) {
      // T3 was briefly unavailable (e.g. restarting): the attempt never ran to an answer, so retry on a fresh thread.
      firstFailure = {
        kind: "no_output",
        threadId: existingAttempt1.threadId ?? "",
        error: existingAttempt1.error ?? "",
        lastAssistantMessage: existingAttempt1.lastAssistantMessage,
      };
    } else if (existingAttempt1?.status === "no_output") {
      assertCheckerRecordMatches(
        existingAttempt1,
        role,
        brief.briefSha256,
        effectiveBaseSha,
        commitSha,
        pinnedModelSelection,
        allowedHistoricalModelSelections,
      );
      firstFailure = {
        kind: "no_output",
        threadId: existingAttempt1.threadId ?? "",
        error: existingAttempt1.error ?? "checker ended without valid output",
        lastAssistantMessage: existingAttempt1.lastAssistantMessage,
      };
    } else {
      try {
        return await runSingleAttempt(attempt1Cid, 1, forbiddenToolRetry);
      } catch (err) {
        if (err instanceof CheckerCapExceededError) {
          firstFailure = {
            kind: "capped",
            capKind: err.capKind,
            threadId: err.threadId,
            capMs: err.capMs,
            elapsedMs: err.elapsedMs,
          };
        } else if (err instanceof CheckerAttemptNoOutputError) {
          firstFailure = {
            kind: "no_output",
            threadId: err.threadId,
            error: err.lastError,
            lastAssistantMessage: err.lastAssistantMessage,
          };
        } else {
          throw err;
        }
      }
    }

    // Require confirmed thread interruption OR confirmed project deletion on capped attempt 1 BEFORE
    // launching attempt 2 so two attempts of the same checker never run concurrently on T3.
    if (firstFailure.kind === "capped") {
      assertCappedAttemptStopped(attempt1Cid, firstFailure.threadId);
    }

    const getCycleCleanupStatus = (): { readonly cleanupPending: boolean; readonly bothInterrupted: boolean } => {
      const a1 = lookupExistingChecker(journalPath, attempt1Cid);
      const a2 = lookupExistingChecker(journalPath, attempt2Cid);
      const cappedRecords = [a1, a2].filter((r): r is CheckerRunRecord => r?.status === "capped");
      return {
        cleanupPending: cappedRecords.some((r) => !r.cleanedUp),
        bothInterrupted: cappedRecords.length > 0 && cappedRecords.every((r) => r.interrupted === true),
      };
    };

    const assertAttempt2NoIdCleanupResolved = (): void => {
      const a2 = lookupExistingChecker(journalPath, attempt2Cid);
      if (a2?.status === "capped" && !a2.threadId && !a2.cleanedUp) {
        assertCappedAttemptStopped(attempt2Cid, "");
      }
    };

    const existingAttempt2 = lookupExistingChecker(journalPath, attempt2Cid);
    if (existingAttempt2?.status === "capped") {
      assertCheckerRecordMatches(
        existingAttempt2,
        role,
        brief.briefSha256,
        effectiveBaseSha,
        commitSha,
        pinnedModelSelection,
        allowedHistoricalModelSelections,
      );
      await reconcileCappedChecker(client, journalPath, params.runId, attempt2Cid, params.scheduleTimer, {
        now: params.now,
        sleep: params.sleep,
      });
      // S3 (Q2 = 2A): Unresolved no-ID cleanup on attempt 2 must stop with CheckerCapCleanupError
      // (checker_cleanup_uncertain) before reporting checker_runaway exhaustion.
      assertAttempt2NoIdCleanupResolved();
      const cleanupStatus = getCycleCleanupStatus();
      throw new CheckerRunawayError({
        role,
        capKind: existingAttempt2.capKind ?? "no_progress",
        threadId: existingAttempt2.threadId ?? "",
        firstThreadId: firstFailure.threadId,
        firstAttemptOutcome: firstFailure.kind,
        ...(firstFailure.kind === "capped" ? { firstCapKind: firstFailure.capKind } : {}),
        capMs:
          existingAttempt2.capLimitMs ??
          (firstFailure.kind === "capped"
            ? firstFailure.capMs
            : (params.noProgressTimeoutMs ?? lock.checkerCaps.noProgressTimeoutMs)),
        elapsedMs: existingAttempt2.capElapsedMs ?? 0,
        baseClientRequestId: cycleBaseCid,
        exhaustedCycle: activeCycle,
        cleanupPending: cleanupStatus.cleanupPending,
        bothInterrupted: cleanupStatus.bothInterrupted,
      });
    }
    if (existingAttempt2 !== undefined && (existingAttempt2.status === "no_output" || isTransientFailure(existingAttempt2))) {
      assertCheckerRecordMatches(
        existingAttempt2,
        role,
        brief.briefSha256,
        effectiveBaseSha,
        commitSha,
        pinnedModelSelection,
        allowedHistoricalModelSelections,
      );
      throw new CheckerNoOutputError({
        role,
        threadId: existingAttempt2.threadId ?? "",
        firstThreadId: firstFailure.threadId,
        lastError: existingAttempt2.error ?? "checker ended without valid output",
        firstError:
          firstFailure.kind === "no_output" ? firstFailure.error : `Attempt 1 hit ${firstFailure.capKind} cap`,
        lastAssistantMessage: existingAttempt2.lastAssistantMessage,
        baseClientRequestId: cycleBaseCid,
        exhaustedCycle: activeCycle,
      });
    }

    try {
      return await runSingleAttempt(attempt2Cid, 2, forbiddenToolRetry);
    } catch (err) {
      if (err instanceof CheckerCapExceededError) {
        // S3 (Q2 = 2A): Unresolved no-ID cleanup on attempt 2 stops with CheckerCapCleanupError.
        assertAttempt2NoIdCleanupResolved();
        const cleanupStatus = getCycleCleanupStatus();
        throw new CheckerRunawayError({
          role,
          capKind: err.capKind,
          threadId: err.threadId,
          firstThreadId: firstFailure.threadId,
          firstAttemptOutcome: firstFailure.kind,
          ...(firstFailure.kind === "capped" ? { firstCapKind: firstFailure.capKind } : {}),
          capMs: err.capMs,
          elapsedMs: err.elapsedMs,
          baseClientRequestId: cycleBaseCid,
          exhaustedCycle: activeCycle,
          cleanupPending: cleanupStatus.cleanupPending,
          bothInterrupted: cleanupStatus.bothInterrupted,
        });
      }
      if (err instanceof CheckerAttemptNoOutputError) {
        throw new CheckerNoOutputError({
          role,
          threadId: err.threadId,
          firstThreadId: firstFailure.threadId,
          lastError: err.lastError,
          firstError:
            firstFailure.kind === "no_output" ? firstFailure.error : `Attempt 1 hit ${firstFailure.capKind} cap`,
          lastAssistantMessage: err.lastAssistantMessage,
          baseClientRequestId: cycleBaseCid,
          exhaustedCycle: activeCycle,
        });
      }
      throw err;
    }
  };

  const postReconcileInspection = inspectExistingForTurn();
  if (postReconcileInspection.exhaustedForbidden) {
    for (const [cid, rec] of postReconcileInspection.forbiddenEntries) {
      await ensureTaintedCleanedUp(cid, rec, true);
    }
    throw makeForbiddenErrorFromRecord(postReconcileInspection.exhaustedForbidden);
  }
  if (postReconcileInspection.cachedCompleted) {
    return returnCachedCompleted(postReconcileInspection.cachedCompleted.cid, postReconcileInspection.cachedCompleted.rec);
  }

  const forbiddenRetryBaseCid = `${baseClientRequestId}${FORBIDDEN_TOOL_RETRY_SUFFIX}`;
  if (postReconcileInspection.forbiddenEntries.length === 1) {
    const [firstForbiddenCid, firstForbiddenRec] = postReconcileInspection.forbiddenEntries[0]!;
    assertCheckerRecordMatches(
      firstForbiddenRec,
      role,
      brief.briefSha256,
      effectiveBaseSha,
      commitSha,
      pinnedModelSelection,
      allowedHistoricalModelSelections,
    );
    await ensureTaintedCleanedUp(firstForbiddenCid, firstForbiddenRec);
    return await runAttemptCycle(forbiddenRetryBaseCid, true);
  }

  try {
    return await runAttemptCycle(baseClientRequestId, false);
  } catch (err) {
    if (!(err instanceof CheckerForbiddenToolError)) {
      throw err;
    }
    // Issue #88: on the first forbidden-tool detection for a checker turn, discard that output
    // (scan receipt already journaled before cleanup), confirm tainted resources are cleaned up,
    // and rerun the turn ONCE in a fresh thread with the added no-t3_*/orchestration-tools line.
    // A second detection inside the retry cycle propagates CheckerForbiddenToolError directly.
    const taintedCid = err.clientRequestId || baseClientRequestId;
    const taintedRec = lookupExistingChecker(journalPath, taintedCid);
    if (taintedRec && !taintedRec.cleanedUp && (taintedRec.projectId || taintedRec.checkoutDir)) {
      throw new CheckerCapCleanupError({
        role,
        threadId: taintedRec.threadId ?? err.threadId,
        projectId: taintedRec.projectId ?? err.projectId,
        interruptError: taintedRec.interruptError,
        cleanupError:
          taintedRec.cleanupDeferredError ??
          `Tainted checker '${taintedCid}' cleanup did not complete before launching forbidden-tool retry.`,
      });
    }
    return await runAttemptCycle(forbiddenRetryBaseCid, true);
  }
}
