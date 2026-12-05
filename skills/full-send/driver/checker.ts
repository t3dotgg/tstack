import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyBriefIntegrity } from "./brief.ts";
import {
  appendJournalEntry,
  assertStateDirOutsideRepo,
  canonicalizePath,
  type CheckerRunRecord,
  parseJournalFile,
  repairJournalTail,
  replayJournal,
} from "./journal.ts";
import type { LockFile } from "./lock.ts";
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
}

export const CHECKER_NO_OUTPUT_REPAIR_PROMPT =
  "Your turn ended without an accepted t3_submit_output. Submit your result now in the required schema.";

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
  readonly commitSha: string;
  readonly baseSha?: string;
  readonly brief: CheckerBriefRef;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly clientRequestId?: string;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  readonly signal?: AbortSignal;
  readonly runtimeMode?: "approval-required" | "auto";
  readonly baseOnly?: boolean;
  readonly outputSchemaOverride?: Record<string, unknown>;
  readonly validateOutputOverride?: (raw: unknown, ctx?: { readonly replayingCompleted?: boolean }) => Out;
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

export function createIsolatedCheckout(
  repoRoot: string,
  commitSha: string,
  workRoot: string,
): IsolatedCheckout {
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  assertStateDirOutsideRepo(workRoot, repoRoot);

  const verifiedSha = runGit(["-C", repoRoot, "rev-parse", "--verify", `${commitSha}^{commit}`]);
  if (verifiedSha !== commitSha) {
    throw new Error(`Commit '${commitSha}' not found in '${repoRoot}' (resolved '${verifiedSha}').`);
  }

  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const checkoutDir = mkdtempSync(join(workRoot, "checker-"));
  chmodSync(checkoutDir, 0o700);

  try {
    // Use Git's pack-upload protocol (`file://`) instead of raw local-path file copying so transient
    // `.git/objects/tmp_objdir-*` directories created concurrently (e.g. T3 checkpoints) never cause ENOENT.
    const repoFileUrl = pathToFileURL(resolve(repoRoot)).href;
    runGit(["clone", "--quiet", "--no-checkout", "--no-tags", repoFileUrl, checkoutDir]);
    const directCheckout = Bun.spawnSync(["git", "-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (directCheckout.exitCode !== 0) {
      // If commitSha is not on any advertised ref (e.g. detached/unreferenced commit after rebase),
      // fetch it directly over the pack protocol without copying raw `.git/objects/` files.
      runGit([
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
      runGit(["-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha]);
    }

    const remotes = runGit(["-C", checkoutDir, "remote"])
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const remote of remotes) {
      runGit(["-C", checkoutDir, "remote", "remove", remote]);
    }

    const remainingRemotes = runGit(["-C", checkoutDir, "remote"]);
    if (remainingRemotes !== "") {
      throw new Error(`Isolated checkout still has remotes: ${remainingRemotes}`);
    }

    const actualHead = runGit(["-C", checkoutDir, "rev-parse", "HEAD"]);
    if (actualHead !== commitSha) {
      throw new Error(`Isolated checkout HEAD mismatch: expected ${commitSha}, observed ${actualHead}.`);
    }

    const status = runGit(["-C", checkoutDir, "status", "--porcelain"]);
    if (status !== "") {
      throw new Error(`Isolated checkout is not clean: ${status}`);
    }

    return { checkoutDir, commitSha };
  } catch (err) {
    rmSync(checkoutDir, { recursive: true, force: true });
    throw err;
  }
}

type CheckerJournalEvent =
  | "checker_prepared"
  | "checker_started"
  | "checker_progress"
  | "checker_completed"
  | "checker_failed"
  | "checker_capped"
  | "checker_no_output_repair_requested"
  | "checker_no_output"
  | "checker_cleaned_up"
  | "checker_cleanup_deferred";

function appendNextCheckerJournal(
  journalPath: string,
  runId: string,
  type: CheckerJournalEvent,
  transitionId: string,
  payload: Readonly<Record<string, unknown>>,
): void {
  let nextSeq = 1;
  if (existsSync(journalPath)) {
    repairJournalTail(journalPath);
    const parsed = parseJournalFile(journalPath);
    nextSeq = (parsed.entries.at(-1)?.seq ?? 0) + 1;
  }
  appendJournalEntry(journalPath, {
    seq: nextSeq,
    ts: new Date().toISOString(),
    runId,
    type,
    stage: "checker",
    transitionId,
    payload,
  });
}

function readCheckerJournalState(journalPath: string) {
  if (!existsSync(journalPath)) return undefined;
  repairJournalTail(journalPath);
  const parsed = parseJournalFile(journalPath);
  if (parsed.entries.length === 0) return undefined;
  return replayJournal(journalPath).state;
}

function lookupExistingChecker(journalPath: string, clientRequestId: string): CheckerRunRecord | undefined {
  return readCheckerJournalState(journalPath)?.checkers[clientRequestId];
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

function assertCheckerRecordMatches(
  existing: CheckerRunRecord,
  role: CheckerRole,
  briefSha256: string,
  baseSha: string,
  commitSha: string,
  modelSelection: ModelSelection,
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
  if (!existing.modelSelection || !modelSelectionsEqual(existing.modelSelection, modelSelection)) {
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

interface ActivityItem {
  readonly itemId?: string;
  readonly position?: number;
  readonly runId?: string | null;
  readonly type?: string;
  readonly status?: string;
  readonly title?: string | null;
  readonly text?: string | null;
  readonly textTruncated?: boolean;
  readonly nextTextOffset?: number | null;
  readonly toolName?: string;
  readonly isError?: boolean;
}

interface ListedT3Project {
  readonly id: string;
  readonly workspaceRoot?: string;
}

async function listRegisteredProjects(client: McpToolCaller): Promise<ReadonlyArray<ListedT3Project>> {
  const out: ListedT3Project[] = [];
  let cursor: number | undefined;
  let lastCursor = -1;
  while (true) {
    const res = await client.callTool("t3_project_list", cursor !== undefined ? { cursor } : {});
    if (typeof res !== "object" || res === null || Array.isArray(res)) {
      throw new Error("t3_project_list returned a non-object response.");
    }
    const obj = res as Record<string, unknown>;
    if (!Array.isArray(obj.projects)) {
      throw new Error("t3_project_list response missing 'projects' array.");
    }
    for (const proj of obj.projects) {
      if (typeof proj !== "object" || proj === null || Array.isArray(proj)) {
        throw new Error("t3_project_list returned a malformed project entry.");
      }
      const p = proj as Record<string, unknown>;
      if (typeof p.id !== "string" || !p.id.trim()) {
        throw new Error("t3_project_list returned a project entry without a valid id.");
      }
      out.push({
        id: p.id.trim(),
        workspaceRoot: typeof p.workspaceRoot === "string" ? p.workspaceRoot : undefined,
      });
    }
    if (!Object.prototype.hasOwnProperty.call(obj, "nextCursor")) {
      throw new Error("t3_project_list response missing explicit 'nextCursor' field.");
    }
    const nextCursor = obj.nextCursor;
    if (nextCursor === null) {
      break;
    }
    if (typeof nextCursor !== "number" || !Number.isInteger(nextCursor) || nextCursor <= lastCursor) {
      throw new Error(
        `t3_project_list returned invalid or non-advancing nextCursor '${String(nextCursor)}' (previous cursor: ${lastCursor}).`,
      );
    }
    lastCursor = nextCursor;
    cursor = nextCursor;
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
  if (typeof value === "string") {
    if (value.trim().length === 0) return undefined;
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const inner = JSON.parse(trimmed);
        const extracted = extractErrorFromToolValue(inner, depth + 1);
        if (extracted !== undefined) return extracted;
      } catch {
        // Plain text starting with brace/bracket.
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const block of value) {
      if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      if (typeof b.error === "string" && b.error.trim().length > 0) {
        parts.push(b.error);
        continue;
      }
      if (typeof b.text === "string" && b.text.trim().length > 0) {
        const raw = b.text;
        const t = raw.trim();
        if (t.startsWith("{") || t.startsWith("[")) {
          try {
            const inner = JSON.parse(t);
            if (typeof inner === "object" && inner !== null && !Array.isArray(inner)) {
              const obj = inner as Record<string, unknown>;
              if (typeof obj.error === "string" && obj.error.trim().length > 0) {
                parts.push(obj.error);
                continue;
              }
              if (typeof obj.message === "string" && obj.message.trim().length > 0) {
                parts.push(obj.message);
                continue;
              }
              if (obj.isError === true || obj.accepted === false || obj.ok === false) {
                parts.push(raw);
                continue;
              }
              if (Object.keys(obj).every((k) => k === "runId")) continue;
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
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.error === "string" && obj.error.trim().length > 0) return obj.error;
    if (typeof obj.error === "object" && obj.error !== null) {
      const nested = extractErrorFromToolValue(obj.error, depth + 1);
      if (nested !== undefined) return nested;
    }
    if (typeof obj.message === "string" && obj.message.trim().length > 0) return obj.message;
    if (Array.isArray(obj.content)) {
      const nested = extractErrorFromToolValue(obj.content, depth + 1);
      if (nested !== undefined) return nested;
    }
    if (typeof obj.structuredContent === "object" && obj.structuredContent !== null) {
      const nested = extractErrorFromToolValue(obj.structuredContent, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

const STRUCTURED_REJECTION_CODE_RE = /(?:invalid|error|reject|fail|schema|denied|forbidden)/iu;

function hasStructuredRejectionSignal(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return hasStructuredRejectionSignal(JSON.parse(trimmed), depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => hasStructuredRejectionSignal(entry, depth + 1));
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (obj.isError === true || obj.accepted === false || obj.ok === false) return true;
    if (typeof obj.error === "string" && obj.error.trim().length > 0) return true;
    if (typeof obj.error === "object" && obj.error !== null && hasStructuredRejectionSignal(obj.error, depth + 1)) {
      return true;
    }
    if (typeof obj.code === "string" && STRUCTURED_REJECTION_CODE_RE.test(obj.code.trim())) return true;
    if (typeof obj.text === "string" && hasStructuredRejectionSignal(obj.text, depth + 1)) return true;
    if (Array.isArray(obj.content) && hasStructuredRejectionSignal(obj.content, depth + 1)) return true;
    if (
      typeof obj.structuredContent === "object" &&
      obj.structuredContent !== null &&
      hasStructuredRejectionSignal(obj.structuredContent, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

async function readDiagnosticFullItemText(
  client: McpToolCaller,
  threadId: string,
  item: ActivityItem,
  opts?: {
    readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
    readonly signal?: AbortSignal;
    readonly stage?: string;
    readonly wallGuard?: WallBudgetGuard;
    readonly view?: "activity" | "messages";
  },
): Promise<string> {
  const view = opts?.view ?? "activity";
  let fullText = typeof item.text === "string" ? item.text : "";
  let truncated = item.textTruncated === true;
  let nextOffset = typeof item.nextTextOffset === "number" ? item.nextTextOffset : undefined;
  const seenOffsets = new Set<number>();
  for (let chunkIdx = 0; truncated && chunkIdx < 20; chunkIdx += 1) {
    if (!item.itemId || nextOffset === undefined || seenOffsets.has(nextOffset)) break;
    seenOffsets.add(nextOffset);
    opts?.wallGuard?.check();
    const chunk = await raceWithShortTimeout(
      client.callTool("t3_thread_read", {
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
      (chunk as { item?: ActivityItem }).item ??
      (Array.isArray((chunk as { items?: unknown }).items)
        ? ((chunk as { items: ReadonlyArray<ActivityItem> }).items.find((i) => i.itemId === item.itemId) ??
          (chunk as { items: ReadonlyArray<ActivityItem> }).items[0])
        : undefined);
    const piece =
      typeof (chunk as { text?: unknown }).text === "string"
        ? (chunk as { text: string }).text
        : typeof chunkItem?.text === "string"
          ? chunkItem.text
          : "";
    if (piece.length === 0) break;
    fullText += piece;
    truncated = (chunk as { textTruncated?: unknown }).textTruncated === true || chunkItem?.textTruncated === true;
    nextOffset =
      typeof (chunk as { nextTextOffset?: unknown }).nextTextOffset === "number"
        ? (chunk as { nextTextOffset: number }).nextTextOffset
        : typeof chunkItem?.nextTextOffset === "number"
          ? chunkItem.nextTextOffset
          : undefined;
  }
  return fullText;
}

function tryExtractRejectedSubmitError(item: ActivityItem, fullText: string): string | undefined {
  const toolHint = `${item.toolName ?? ""} ${item.title ?? ""} ${fullText}`;
  if (!REJECTED_SUBMIT_TOOL_RE.test(toolHint)) return undefined;
  const trimmed = fullText.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsedRaw = JSON.parse(trimmed) as unknown;
    if (typeof parsedRaw !== "object" || parsedRaw === null || Array.isArray(parsedRaw)) return undefined;
    const parsed = parsedRaw as Record<string, unknown>;
    const toolNameField =
      typeof item.toolName === "string" && item.toolName.trim()
        ? item.toolName
        : typeof parsed.toolName === "string"
          ? parsed.toolName
          : typeof parsed.name === "string"
            ? parsed.name
            : typeof item.title === "string"
              ? item.title
              : "";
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
      (typeof parsed.error === "string" && parsed.error.trim().length > 0 ? parsed.error : undefined) ??
      (typeof parsed.message === "string" && parsed.message.trim().length > 0 ? parsed.message : undefined)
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

    for (let page = 0; page < 10; page += 1) {
      const args: Record<string, unknown> = {
        threadId,
        view: "activity",
        limit: 100,
        maxCharsPerItem: 20_000,
      };
      if (beforePosition !== undefined) {
        args.beforePosition = beforePosition;
      } else if (afterPosition !== undefined) {
        args.afterPosition = afterPosition;
      }
      opts?.wallGuard?.check();
      const res = await raceWithShortTimeout(
        client.callTool("t3_thread_read", args),
        CAP_RECOVERY_RPC_TIMEOUT_MS,
        "t3_thread_read(activity)",
        opts?.scheduleTimer,
        stageCtx,
      );
      opts?.wallGuard?.check();
      const items = Array.isArray((res as { items?: unknown }).items)
        ? ((res as { items: ReadonlyArray<ActivityItem> }).items)
        : [];
      const threadObj = (res as { thread?: { latestRunId?: unknown } }).thread;
      if (!targetRunId && typeof threadObj?.latestRunId === "string" && threadObj.latestRunId.trim()) {
        targetRunId = threadObj.latestRunId.trim();
      }

      // Inspect items from newest to oldest within the page when positions are available.
      const indexed = items.map((item, idx) => ({
        item,
        idx,
        pos: typeof item.position === "number" && Number.isFinite(item.position) ? item.position : undefined,
      }));
      const firstPos = indexed[0]?.pos;
      const lastPos = indexed.at(-1)?.pos;
      const isDescending = firstPos !== undefined && lastPos !== undefined && firstPos > lastPos;
      const ordered = isDescending ? indexed : [...indexed].reverse();

      for (const { item, pos } of ordered) {
        if (targetRunId && item.runId && item.runId !== targetRunId) continue;
        if (pos !== undefined && bestWithPos && pos < bestWithPos.position) continue;
        const explicitOtherTool =
          typeof item.toolName === "string" &&
          item.toolName.trim().length > 0 &&
          !REJECTED_SUBMIT_TOOL_RE.test(item.toolName);
        if (explicitOtherTool) continue;
        const quickHint = `${item.toolName ?? ""} ${item.title ?? ""} ${typeof item.text === "string" ? item.text : ""}`;
        const maybeSubmit =
          REJECTED_SUBMIT_TOOL_RE.test(quickHint) ||
          (item.textTruncated === true &&
            (item.type === "dynamic_tool" || item.type === "mcp_tool_call" || item.type === "tool_call"));
        if (!maybeSubmit) continue;
        const fullText =
          item.textTruncated === true
            ? await readDiagnosticFullItemText(client, threadId, item, opts)
            : typeof item.text === "string"
              ? item.text
              : "";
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

      const earlierPosition = (res as { earlierPosition?: unknown }).earlierPosition;
      const hasEarlier =
        (res as { hasEarlier?: unknown }).hasEarlier === true ||
        (typeof earlierPosition === "number" && Number.isInteger(earlierPosition));
      if (
        hasEarlier &&
        typeof earlierPosition === "number" &&
        Number.isInteger(earlierPosition) &&
        (beforePosition === undefined || earlierPosition < beforePosition)
      ) {
        const key = `b:${earlierPosition}`;
        if (seenCursors.has(key)) break;
        seenCursors.add(key);
        beforePosition = earlierPosition;
        continue;
      }

      const hasMore = (res as { hasMore?: unknown }).hasMore === true;
      const nextPosition = (res as { nextPosition?: unknown }).nextPosition;
      if (
        !isDescending &&
        hasMore &&
        typeof nextPosition === "number" &&
        Number.isInteger(nextPosition) &&
        (afterPosition === undefined || nextPosition > afterPosition)
      ) {
        const key = `a:${nextPosition}`;
        if (seenCursors.has(key)) break;
        seenCursors.add(key);
        afterPosition = nextPosition;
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

function isUserThreadItem(item: Record<string, unknown>): boolean {
  if (isAssistantThreadItem(item)) return false;
  const role = typeof item.role === "string" ? item.role.trim().toLowerCase() : "";
  const author = typeof item.author === "string" ? item.author.trim().toLowerCase() : "";
  const type = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";
  return role === "user" || author === "user" || type === "user_message" || type === "message";
}

function readOptionalTrimmedStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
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
  const res = (await raceWithShortTimeout(
    client.callTool("t3_thread_read", {
      threadId,
      view: "messages",
      limit: 100,
      maxCharsPerItem: 20_000,
    }),
    CAP_RECOVERY_RPC_TIMEOUT_MS,
    "t3_thread_read(messages:repair-reconcile)",
    opts.scheduleTimer,
    stageCtx,
  )) as Record<string, unknown>;
  opts.wallGuard?.check();

  const nestedThread =
    typeof res.thread === "object" && res.thread !== null && !Array.isArray(res.thread)
      ? (res.thread as Record<string, unknown>)
      : undefined;
  const latestRunId = readOptionalTrimmedStr(nestedThread?.latestRunId) ?? readOptionalTrimmedStr(res.latestRunId);
  const activeRunId = readOptionalTrimmedStr(nestedThread?.activeRunId) ?? readOptionalTrimmedStr(res.activeRunId);

  const runLists: ReadonlyArray<unknown> = [
    ...(Array.isArray(res.recentRuns) ? res.recentRuns : []),
    ...(Array.isArray(res.runs) ? res.runs : []),
  ];
  let bestNonInitialRunId: string | undefined;
  let bestNonInitialOrdinal = -1;
  for (const rawRun of runLists) {
    if (typeof rawRun !== "object" || rawRun === null || Array.isArray(rawRun)) continue;
    const rec = rawRun as Record<string, unknown>;
    const recRunId = readOptionalTrimmedStr(rec.runId) ?? readOptionalTrimmedStr(rec.id);
    const recCid = readOptionalTrimmedStr(rec.clientRequestId);
    if (recCid === opts.expectedRepairClientRequestId) {
      return { committed: true, ...(recRunId ? { runId: recRunId } : {}) };
    }
    if (!recRunId) continue;
    if (opts.initialRunId && recRunId === opts.initialRunId) continue;
    const ordinal = typeof rec.ordinal === "number" && Number.isFinite(rec.ordinal) ? rec.ordinal : undefined;
    if (ordinal !== undefined) {
      if (ordinal >= bestNonInitialOrdinal) {
        bestNonInitialOrdinal = ordinal;
        bestNonInitialRunId = recRunId;
      }
    } else if (!bestNonInitialRunId) {
      bestNonInitialRunId = recRunId;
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
  const items = Array.isArray(res.items) ? res.items : [];
  for (const raw of items) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const itemCid = readOptionalTrimmedStr(item.clientRequestId);
    const itemRunId = readOptionalTrimmedStr(item.runId);
    if (itemCid === opts.expectedRepairClientRequestId) {
      return { committed: true, runId: pickDistinctRunId(itemRunId) };
    }
    if (!isUserThreadItem(item)) continue;
    let text = typeof item.text === "string" ? item.text : "";
    if (item.textTruncated === true && typeof item.itemId === "string") {
      try {
        text = await readDiagnosticFullItemText(client, threadId, item as unknown as ActivityItem, {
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
      return { committed: true, runId: pickDistinctRunId(itemRunId) };
    }
  }

  return { committed: false };
}

function isAssistantThreadItem(item: Record<string, unknown>): boolean {
  const role = typeof item.role === "string" ? item.role.trim().toLowerCase() : "";
  const author = typeof item.author === "string" ? item.author.trim().toLowerCase() : "";
  const type = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";
  return (
    role === "assistant" ||
    author === "assistant" ||
    type === "assistant_message" ||
    type === "assistant"
  );
}

function pickLastAssistantMessageFromItems(items: ReadonlyArray<unknown>): string | undefined {
  let bestWithPosition: { readonly position: number; readonly text: string } | undefined;
  const withoutPosition: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (!isAssistantThreadItem(item)) continue;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    if (typeof item.position === "number" && Number.isFinite(item.position)) {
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
  try {
    opts?.wallGuard?.check();
    const msgRes = await raceWithShortTimeout(
      client.callTool("t3_thread_read", {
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
    const msgItems = Array.isArray((msgRes as { items?: unknown }).items)
      ? ((msgRes as { items: ReadonlyArray<unknown> }).items)
      : [];
    const fromMessages = pickLastAssistantMessageFromItems(msgItems);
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
      const args: Record<string, unknown> = {
        threadId,
        view: "activity",
        limit: 100,
        maxCharsPerItem: 4096,
      };
      if (afterPosition !== undefined) {
        args.afterPosition = afterPosition;
      }
      opts?.wallGuard?.check();
      const actRes = await raceWithShortTimeout(
        client.callTool("t3_thread_read", args),
        CAP_RECOVERY_RPC_TIMEOUT_MS,
        "t3_thread_read(activity)",
        opts?.scheduleTimer,
        stageCtx,
      );
      opts?.wallGuard?.check();
      const actItems = Array.isArray((actRes as { items?: unknown }).items)
        ? ((actRes as { items: ReadonlyArray<unknown> }).items)
        : [];
      for (const raw of actItems) {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
        const item = raw as Record<string, unknown>;
        if (!isAssistantThreadItem(item)) continue;
        const text = typeof item.text === "string" ? item.text.trim() : "";
        if (!text) continue;
        if (typeof item.position === "number" && Number.isFinite(item.position)) {
          if (!best || item.position >= best.position) {
            best = { position: item.position, text };
          }
        } else if (firstWithoutPos === undefined) {
          firstWithoutPos = text;
        }
      }
      const hasMore = (actRes as { hasMore?: unknown }).hasMore === true;
      const nextPosition = (actRes as { nextPosition?: unknown }).nextPosition;
      // Only paginate forward when items are returned in ascending position order.
      const firstPos =
        actItems.length > 0 && typeof (actItems[0] as { position?: unknown }).position === "number"
          ? ((actItems[0] as { position: number }).position)
          : undefined;
      const lastPos =
        actItems.length > 0 && typeof (actItems.at(-1) as { position?: unknown }).position === "number"
          ? ((actItems.at(-1) as { position: number }).position)
          : undefined;
      const isAscending = firstPos !== undefined && lastPos !== undefined && lastPos >= firstPos;
      if (
        !hasMore ||
        !isAscending ||
        typeof nextPosition !== "number" ||
        !Number.isInteger(nextPosition) ||
        (afterPosition !== undefined && nextPosition <= afterPosition) ||
        seenPositions.has(nextPosition)
      ) {
        break;
      }
      seenPositions.add(nextPosition);
      afterPosition = nextPosition;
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
      ...(projectPreserved ? { projectPreserved: true } : {}),
      error: errorMsg,
    });
  } catch {
    // Never mask primary error if journal write fails.
  }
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
  if (!rec || rec.cleanedUp) return;
  // General rule: capped checkers ALWAYS go through bounded, verified cap reconciliation
  // so no caller can bypass positive thread verification or bounded recovery RPCs.
  if (rec.status === "capped") {
    await reconcileCappedChecker(client, journalPath, runId, clientRequestId, options?.scheduleTimer);
    return;
  }
  if (!rec.projectId && !rec.checkoutDir) return;
  if (!rec.modelSelection) return;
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
      ...(options?.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.rpcTimeoutMs } : {}),
      ...(options?.scheduleTimer ? { scheduleTimer: options.scheduleTimer } : {}),
    });
  } catch (err) {
    recordDeferredCheckerCleanup(journalPath, runId, clientRequestId, err);
    throw err;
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

function formatExpectedCheckerTitle(role: CheckerRole, briefId: string, attemptNumber: number): string {
  return `fullsend-${role}-${briefId}${attemptNumber > 1 ? `-a${attemptNumber}` : ""}`;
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
  try {
    let cursor: number | undefined;
    let exhaustedPages = false;
    for (let page = 0; page < 500; page += 1) {
      const args: Record<string, unknown> = { projectId, limit: 50, includeSubagents: true };
      if (cursor !== undefined) {
        args.cursor = cursor;
      }
      const res = await raceWithShortTimeout(
        client.callTool("t3_thread_list", args),
        CAP_RECOVERY_RPC_TIMEOUT_MS,
        "t3_thread_list",
        scheduleTimer,
      );
      const rawThreads = (res as { threads?: unknown }).threads;
      if (!Array.isArray(rawThreads)) {
        return {
          hasUnverifiedThreads: false,
          lookupFailed: true,
          lookupError: `t3_thread_list for temporary project '${projectId}' returned a missing or non-array threads payload; refusing forced deletion.`,
        };
      }
      const list = rawThreads as ReadonlyArray<Record<string, unknown>>;
      for (const item of list) {
        const id =
          typeof item?.threadId === "string" && item.threadId.trim()
            ? item.threadId.trim()
            : typeof item?.id === "string" && item.id.trim()
              ? item.id.trim()
              : undefined;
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
      const nextCursor = (res as { nextCursor?: unknown }).nextCursor;
      if (nextCursor === null) {
        exhaustedPages = true;
        break;
      }
      if (
        typeof nextCursor !== "number" ||
        !Number.isInteger(nextCursor) ||
        (cursor !== undefined && nextCursor <= cursor)
      ) {
        return {
          hasUnverifiedThreads: false,
          lookupFailed: true,
          lookupError: `t3_thread_list for temporary project '${projectId}' returned an invalid or non-advancing nextCursor (${String(nextCursor)}); refusing forced deletion.`,
        };
      }
      cursor = nextCursor;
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
  const rawStatus = typeof res.status === "string" ? res.status.trim() : "";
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

function safeAppendCheckerJournal(
  journalPath: string,
  runId: string,
  type:
    | "checker_prepared"
    | "checker_started"
    | "checker_progress"
    | "checker_completed"
    | "checker_failed"
    | "checker_capped"
    | "checker_cleaned_up"
    | "checker_cleanup_deferred",
  clientRequestId: string,
  payload: Record<string, unknown>,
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
  const cur = readCheckerJournalState(journalPath);
  if (!cur) return;
  for (const [cid, rec] of Object.entries(cur.checkers)) {
    if (rec.status === "capped" && !rec.cleanedUp && (!rec.interrupted || Boolean(rec.projectId || rec.checkoutDir))) {
      await reconcileCappedChecker(client, journalPath, runId, cid, scheduleTimer);
    }
  }
}

export async function runChecker<R extends CheckerRole, Out = CheckerOutputByRole[R]>(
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
  const validateOutput = (raw: unknown, ctx?: { readonly replayingCompleted?: boolean }): Out =>
    params.validateOutputOverride
      ? params.validateOutputOverride(raw, ctx)
      : (validateCheckerOutput(role, raw) as unknown as Out);
  const effectiveOutputSchema = params.outputSchemaOverride ?? getCheckerOutputSchema(role);
  const isBaseOnly = isKeyWriterRole(role) || params.baseOnly === true;
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  if (params.baseSha !== undefined && !FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex SHA).`);
  }

  const roleConfig = lock.roles[role];
  if (!roleConfig) {
    throw new Error(`Lock file is missing configuration for checker role '${role}'.`);
  }
  const pinnedModelSelection: ModelSelection = {
    provider: roleConfig.provider,
    model: roleConfig.model,
    ...(roleConfig.options && roleConfig.options.length > 0 ? { options: roleConfig.options } : {}),
  };
  const modelCheck = validateModelSelection(pinnedModelSelection, capabilities);
  if (!modelCheck.ok) {
    throw new Error(`Lock check rejected checker '${role}': ${modelCheck.reason}`);
  }

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");
  const workRoot = params.workRoot ?? join(params.runDir, "checkouts");
  const baseClientRequestId =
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

  const replayedState = readCheckerJournalState(journalPath);
  // Match ONLY checker_runaway / checker_no_output resumptions belonging to THIS specific checker (baseClientRequestId).
  const matchingCycleResumptions =
    replayedState?.stopResumptions.filter(
      (r) =>
        (r.stopReason === "checker_runaway" || r.stopReason === "checker_no_output") &&
        r.checkerClientRequestId === baseClientRequestId,
    ) ?? [];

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
    );
    // S6: Accept legacy pre-Fix-G cached arbiter receipts missing 'category' while requiring
    // 'category' on all new submissions.
    const cachedOutput =
      role === "arbiter" &&
      !params.validateOutputOverride &&
      typeof existing.output === "object" &&
      existing.output !== null &&
      !Array.isArray(existing.output) &&
      !("category" in existing.output)
        ? { ...(existing.output as Record<string, unknown>), category: "uncategorized" }
        : existing.output;
    const validated = validateOutput(cachedOutput, { replayingCompleted: true });
    if (role === "reviewer" || !params.validateOutputOverride) {
      assertOutputMatchesBoundShas(role, validated as unknown as CheckerOutputByRole[CheckerRole], effectiveBaseSha, commitSha);
    }
    await reconcileAllCappedForBaseCid();
    if (!existing.cleanedUp && (existing.projectId || existing.checkoutDir)) {
      await cleanupCheckerResources(client, journalPath, params.runId, cachedCid, {
        role,
        briefId: brief.briefId,
        briefSha256: brief.briefSha256,
        requestSha256: brief.requestSha256,
        baseSha: effectiveBaseSha,
        commitSha,
        projectId: existing.projectId,
        checkoutDir: existing.checkoutDir,
        modelSelection: pinnedModelSelection,
        shouldJournal: true,
      });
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

  const cyclePrefixFor = (c: number): string => (c === 0 ? baseClientRequestId : `${baseClientRequestId}:resumed-${c}`);

  const reconcileAllCappedForBaseCid = async (): Promise<void> => {
    const cur = readCheckerJournalState(journalPath);
    if (!cur) return;
    for (let c = 0; c <= matchingCycleResumptions.length; c += 1) {
      const pfx = cyclePrefixFor(c);
      for (const candidateCid of [pfx, `${pfx}:cap-retry-2`]) {
        const rec = cur.checkers[candidateCid];
        if (rec?.status === "capped" && (!rec.interrupted || !rec.cleanedUp)) {
          await reconcileCappedChecker(client, journalPath, params.runId, candidateCid, params.scheduleTimer, {
            now: params.now,
            sleep: params.sleep,
          });
        }
      }
    }
  };

  // Reuse any already-completed result across prior cycles/attempts (e.g., sibling already finished before runaway/no-output stop),
  // reconciling any outstanding capped attempts (e.g., transient delete failure on attempt 1) before returning cached output.
  if (replayedState) {
    for (let c = 0; c <= matchingCycleResumptions.length; c += 1) {
      const prefix = cyclePrefixFor(c);
      for (const candidateCid of [prefix, `${prefix}:cap-retry-2`]) {
        const rec = replayedState.checkers[candidateCid];
        if (rec?.status === "completed") {
          return returnCachedCompleted(candidateCid, rec);
        }
      }
    }
  }

  const runSingleAttempt = async (
    clientRequestId: string,
    attemptNumber: 1 | 2,
  ): Promise<RunCheckerResult<R, Out>> => {
    const existing = lookupExistingChecker(journalPath, clientRequestId);
    if (existing) {
      assertCheckerRecordMatches(
        existing,
        role,
        brief.briefSha256,
        effectiveBaseSha,
        commitSha,
        pinnedModelSelection,
      );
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
        modelSelection: pinnedModelSelection,
        provider: pinnedModelSelection.provider,
        model: pinnedModelSelection.model,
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
    };

    try {
      if (!checkoutDir) {
        if (params.signal?.aborted) {
          throw new WaitAbortedError(clientRequestId, `checker:${role}`);
        }
        const checkout = createIsolatedCheckout(params.repoRoot, commitSha, workRoot);
        checkoutDir = checkout.checkoutDir;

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
          modelSelection: pinnedModelSelection,
          provider: pinnedModelSelection.provider,
          model: pinnedModelSelection.model,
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
          const created = await createProject(client, {
            title: `fullsend-checker-${params.runId}-${brief.briefId}${attemptNumber > 1 ? `-a${attemptNumber}` : ""}`,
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
          modelSelection: pinnedModelSelection,
          provider: pinnedModelSelection.provider,
          model: pinnedModelSelection.model,
          launchDispatched: false,
        });
        preparedJournaled = true;
        retainForResume = false;
      }

      const totalTimeoutMs = params.timeoutMs ?? roleConfig.timeoutMs;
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

          const expectedLaunchTitle = formatExpectedCheckerTitle(role, brief.briefId, attemptNumber);
          const persistDispatchBeforeForward = (): void => {
            if (!dispatchPersisted) {
              // Recover start time from a legacy pre-Fix-D project-bearing checker_prepared entry
              // (launchDispatched === undefined), or record current clock right after all local
              // guards pass and immediately before forwarding the launch RPC.
              const legacyPreparedMs =
                preLaunchRec?.launchDispatched === undefined && preLaunchRec?.projectId && preLaunchRec.preparedAt
                  ? Date.parse(preLaunchRec.preparedAt)
                  : Number.NaN;
              dispatchStartMs = Number.isFinite(legacyPreparedMs) ? legacyPreparedMs : nowFn();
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
                modelSelection: pinnedModelSelection,
                provider: pinnedModelSelection.provider,
                model: pinnedModelSelection.model,
                waitStartedAtMs: dispatchStartMs,
                lastProgressAtMs: dispatchProgressMs,
                launchDispatched: true,
              });
              dispatchPersisted = true;
            }
            armLaunchWallTimer(dispatchStartMs!);
          };

          if (dispatchPersisted) {
            armLaunchWallTimer(dispatchStartMs!);
          } else if (!client.supportsBeforeForwardHook) {
            persistDispatchBeforeForward();
          }

          let launched: Record<string, unknown>;
          try {
            const launchCall = launchGuardedThread(
              client,
              capabilities,
              {
                projectId,
                title: expectedLaunchTitle,
                modelSelection: pinnedModelSelection,
                runtimeMode: params.runtimeMode ?? "auto",
                workspaceStrategy: { type: "root" },
                clientRequestId,
                outputSchema: effectiveOutputSchema,
                message: verified.briefText,
              },
              client.supportsBeforeForwardHook ? { onBeforeForward: persistDispatchBeforeForward } : undefined,
            );
            launchCall.catch(() => {});
            launched = await Promise.race([launchCall, launchWallPromise]);
          } finally {
            cancelLaunchWallTimer?.();
          }
          if (launched.deduplicated === true || preLaunchRec?.launchDispatched === true) reattached = true;
          threadId = typeof launched.threadId === "string" && launched.threadId.trim() ? launched.threadId.trim() : "";
          if (!threadId) {
            throw new Error(`t3_thread_launch for checker '${role}' returned no threadId.`);
          }
          threadRunId = typeof launched.runId === "string" && launched.runId.trim() ? launched.runId.trim() : undefined;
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
            modelSelection: pinnedModelSelection,
            provider: pinnedModelSelection.provider,
            model: pinnedModelSelection.model,
            waitStartedAtMs: startedWaitMs,
            lastProgressAtMs: startedProgressMs,
          });
          startedJournaled = true;
          retainForResume = false;
        }

        const persistedForTiming = lookupExistingChecker(journalPath, clientRequestId);
        // Derive fallback start time from legacy pre-Fix-D checker_started / checker_prepared
        // timestamps so resuming an older started checker never grants a fresh wall budget.
        const legacyStartIso = persistedForTiming?.startedAt ?? persistedForTiming?.preparedAt;
        const legacyStartMs = legacyStartIso ? Date.parse(legacyStartIso) : Number.NaN;
        const effectiveWaitStartMs =
          persistedForTiming?.waitStartedAtMs ?? (Number.isFinite(legacyStartMs) ? legacyStartMs : nowFn());
        const persistedLastProgressMs = persistedForTiming?.lastProgressAtMs;
        const persistedLastItemCount = persistedForTiming?.lastItemCount;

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

        const waitAndValidateTurn = async (
          targetRunId: string | undefined,
          waitOpts: {
            readonly initialLastProgressAtMs?: number;
            readonly initialLastItemCount?: number;
            readonly baselinePending?: boolean;
          },
        ): Promise<{ readonly validated: Out; readonly effectiveRunId: string | undefined }> => {
          let waited: Record<string, unknown>;
          try {
            waited = await waitWithStallDetection(client, {
              threadId: threadId!,
              runId: targetRunId,
              untilOutput: true,
              failFastOnIdleMissingOutput: true,
              timeoutMs: totalTimeoutMs,
              pollCapMs,
              noProgressTimeoutMs,
              wallTimeoutMs,
              initialWaitStartMs: effectiveWaitStartMs,
              ...(waitOpts.initialLastProgressAtMs !== undefined
                ? { initialLastProgressAtMs: waitOpts.initialLastProgressAtMs }
                : {}),
              ...(waitOpts.initialLastItemCount !== undefined
                ? { initialLastItemCount: waitOpts.initialLastItemCount }
                : {}),
              ...(waitOpts.baselinePending === true ? { baselinePending: true } : {}),
              onProgress: ({ itemCount, observedAtMs }) => {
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
                    modelSelection: pinnedModelSelection,
                    provider: pinnedModelSelection.provider,
                    model: pinnedModelSelection.model,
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

          const resolvedRunId =
            typeof waited.runId === "string" && waited.runId.trim() ? waited.runId.trim() : targetRunId;

          // Fix H: Trust T3's own output receipt (non-null output from t3_thread_wait / outputSchema)
          // as the sole source of truth for whether the checker submitted output. Validate every
          // non-null terminal receipt BEFORE consulting status to explain a missing receipt.
          if (waited.output === undefined || waited.output === null) {
            const waitedStatus = typeof waited.status === "string" ? waited.status.trim() : "";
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
                modelSelection: pinnedModelSelection,
                provider: pinnedModelSelection.provider,
                model: pinnedModelSelection.model,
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

          const sendOnce = async (): Promise<Record<string, unknown>> => {
            wallGuard.check();
            if (params.signal?.aborted) {
              throw new WaitAbortedError(threadId ?? clientRequestId, `checker:${role}`);
            }
            if (!client.supportsBeforeForwardHook) {
              persistRepairDispatched();
            }
            return raceWithAbortAndWall(
              client.callTool(
                "t3_thread_send",
                {
                  threadId,
                  mode: "queue",
                  clientRequestId: repairCid,
                  outputSchema: effectiveOutputSchema,
                  message: msg,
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
                const candidateRunId = typeof res.runId === "string" && res.runId.trim() ? res.runId.trim() : "";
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
                modelSelection: pinnedModelSelection,
                provider: pinnedModelSelection.provider,
                model: pinnedModelSelection.model,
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
            modelSelection: pinnedModelSelection,
            provider: pinnedModelSelection.provider,
            model: pinnedModelSelection.model,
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
                modelSelection: pinnedModelSelection,
                provider: pinnedModelSelection.provider,
                model: pinnedModelSelection.model,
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
              modelSelection: pinnedModelSelection,
              provider: pinnedModelSelection.provider,
              model: pinnedModelSelection.model,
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
        modelSelection: pinnedModelSelection,
        provider: pinnedModelSelection.provider,
        model: pinnedModelSelection.model,
        ...(repairRequested ? { repairAttempted: true } : {}),
        output: validated,
      });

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
        provider: pinnedModelSelection.provider,
        model: pinnedModelSelection.model,
        reattached,
        output: validated,
      };
    } catch (err) {
      primaryError = err;
      if (err instanceof TokenExpiredError || err instanceof WaitAbortedError) {
        retainForResume = true;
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
        !(err instanceof CheckerAttemptNoOutputError)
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
            modelSelection: pinnedModelSelection,
            provider: pinnedModelSelection.provider,
            model: pinnedModelSelection.model,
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
              modelSelection: pinnedModelSelection,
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
            throw cleanupError;
          }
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
              modelSelection: pinnedModelSelection,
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
  await reconcileAllCappedForBaseCid();
  const isRetryableAttemptStatus = (s: CheckerRunRecord["status"] | undefined): boolean =>
    s === "capped" || s === "no_output";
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
  let activeCycle = 0;
  if (replayedState) {
    while (true) {
      const pfx = cyclePrefixFor(activeCycle);
      const r1 = replayedState.checkers[pfx];
      const r2 = replayedState.checkers[`${pfx}:cap-retry-2`];
      const expectedStopReason = r2?.status === "no_output" ? "checker_no_output" : "checker_runaway";
      const authorizedForCycle = matchingCycleResumptions.some(
        (res) =>
          res.stopReason === expectedStopReason &&
          (res.exhaustedCycle === undefined || res.exhaustedCycle === activeCycle),
      );
      if (
        isRetryableAttemptStatus(r1?.status) &&
        isRetryableAttemptStatus(r2?.status) &&
        authorizedForCycle &&
        activeCycle < matchingCycleResumptions.length
      ) {
        assertCappedAttemptStopped(pfx);
        assertCappedAttemptStopped(`${pfx}:cap-retry-2`);
        activeCycle += 1;
      } else {
        break;
      }
    }
  }
  const cyclePrefix = cyclePrefixFor(activeCycle);
  const attempt1Cid = cyclePrefix;
  const attempt2Cid = `${cyclePrefix}:cap-retry-2`;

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
  } else if (existingAttempt1?.status === "no_output") {
    assertCheckerRecordMatches(
      existingAttempt1,
      role,
      brief.briefSha256,
      effectiveBaseSha,
      commitSha,
      pinnedModelSelection,
    );
    firstFailure = {
      kind: "no_output",
      threadId: existingAttempt1.threadId ?? "",
      error: existingAttempt1.error ?? "checker ended without valid output",
      lastAssistantMessage: existingAttempt1.lastAssistantMessage,
    };
  } else {
    try {
      return await runSingleAttempt(attempt1Cid, 1);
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
      baseClientRequestId,
      exhaustedCycle: activeCycle,
      cleanupPending: cleanupStatus.cleanupPending,
      bothInterrupted: cleanupStatus.bothInterrupted,
    });
  }
  if (existingAttempt2?.status === "no_output") {
    assertCheckerRecordMatches(
      existingAttempt2,
      role,
      brief.briefSha256,
      effectiveBaseSha,
      commitSha,
      pinnedModelSelection,
    );
    throw new CheckerNoOutputError({
      role,
      threadId: existingAttempt2.threadId ?? "",
      firstThreadId: firstFailure.threadId,
      lastError: existingAttempt2.error ?? "checker ended without valid output",
      firstError:
        firstFailure.kind === "no_output" ? firstFailure.error : `Attempt 1 hit ${firstFailure.capKind} cap`,
      lastAssistantMessage: existingAttempt2.lastAssistantMessage,
      baseClientRequestId,
      exhaustedCycle: activeCycle,
    });
  }

  try {
    return await runSingleAttempt(attempt2Cid, 2);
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
        baseClientRequestId,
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
        baseClientRequestId,
        exhaustedCycle: activeCycle,
      });
    }
    throw err;
  }
}
