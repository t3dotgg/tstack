import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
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
  readonly firstCapKind: CheckerCapKind;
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
  readonly firstCapKind: CheckerCapKind;
  readonly capMs: number;
  readonly elapsedMs: number;
  readonly baseClientRequestId?: string;
  readonly exhaustedCycle?: number;
  readonly cleanupPending: boolean;
  readonly bothInterrupted: boolean;
  readonly question: string;

  constructor(init: CheckerRunawayErrorInit) {
    const label = init.capKind === "no_progress" ? "no-progress cap" : "wall-time cap";
    const firstLabel = init.firstCapKind === "no_progress" ? "no-progress cap" : "wall-time cap";
    const cleanupPending = init.cleanupPending === true;
    const bothInterrupted = init.bothInterrupted ?? !cleanupPending;
    const cleanupSummary = cleanupPending
      ? `Cleanup for one or both capped attempts is still pending on T3 Code (resume will reconcile interruption/project deletion before launching a fresh pair of attempts). `
      : bothInterrupted
        ? `Both threads were interrupted by thread ID and cleaned up. `
        : `Both temporary projects and checkouts were cleaned up (interrupt confirmation was unavailable for one or both threads before project deletion). `;
    const question =
      init.question ??
      `Checker '${init.role}' hit runaway cap twice (attempt 1: ${firstLabel} on thread '${init.firstThreadId}'; ` +
        `attempt 2: ${label} on thread '${init.threadId}', ${init.elapsedMs}ms >= ${init.capMs}ms). ` +
        `${cleanupSummary}Inspect the threads in T3 Code, then run \`fullsend resume <run-id>\` to retry with a fresh pair of attempts (lock.json is digest-pinned for this run; start a new run to use different caps).`;
    super(question);
    this.name = "CheckerRunawayError";
    this.role = init.role;
    this.capKind = init.capKind;
    this.threadId = init.threadId;
    this.firstThreadId = init.firstThreadId;
    this.firstCapKind = init.firstCapKind;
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
  readonly validateOutputOverride?: (raw: unknown) => Out;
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

const SUBMIT_OUTPUT_TOOL_RE = /(?:^|[.:/_-])t3_submit_output$/u;
const SUBMIT_OUTPUT_TITLE_RE = /(?:^|[\s.:/_-])t3_submit_output(?:$|[\s(])/u;
const SUBMIT_OUTPUT_ITEM_TYPES = new Set(["dynamic_tool", "mcp_tool_call", "tool_call", "output_submitted"]);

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
    runGit(["clone", "--quiet", "--no-hardlinks", "--no-checkout", repoRoot, checkoutDir]);
    runGit(["-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha]);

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

function isSubmitOutputToolItem(item: ActivityItem): boolean {
  if (typeof item.type !== "string" || !SUBMIT_OUTPUT_ITEM_TYPES.has(item.type)) return false;
  if (item.type === "output_submitted") return true;
  if (typeof item.toolName === "string" && SUBMIT_OUTPUT_TOOL_RE.test(item.toolName.trim())) return true;
  if (typeof item.title === "string" && SUBMIT_OUTPUT_TITLE_RE.test(item.title.trim())) return true;
  if (typeof item.text === "string" && item.text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(item.text) as { toolName?: unknown; name?: unknown };
      if (typeof parsed.toolName === "string" && SUBMIT_OUTPUT_TOOL_RE.test(parsed.toolName.trim())) return true;
      if (typeof parsed.name === "string" && SUBMIT_OUTPUT_TOOL_RE.test(parsed.name.trim())) return true;
    } catch {
      // Truncated JSON prefix may still carry toolName.
      const m = item.text.match(/"(?:toolName|name)"\s*:\s*"([^"]+)"/u);
      if (m?.[1] && SUBMIT_OUTPUT_TOOL_RE.test(m[1].trim())) return true;
    }
  }
  return false;
}

async function readFullActivityItemText(
  client: McpToolCaller,
  threadId: string,
  item: ActivityItem,
  wallGuard?: WallBudgetGuard,
): Promise<string> {
  let fullText = typeof item.text === "string" ? item.text : "";
  let truncated = item.textTruncated === true;
  let nextOffset = typeof item.nextTextOffset === "number" ? item.nextTextOffset : undefined;
  const seenOffsets = new Set<number>();

  while (truncated) {
    if (!item.itemId || nextOffset === undefined || seenOffsets.has(nextOffset)) {
      throw new Error(
        `Truncated t3_submit_output activity item '${item.itemId ?? "unknown"}' on thread '${threadId}' cannot be fully read.`,
      );
    }
    seenOffsets.add(nextOffset);
    wallGuard?.check();
    const call = client.callTool("t3_thread_read", {
      threadId,
      view: "activity",
      itemId: item.itemId,
      textOffset: nextOffset,
      maxCharsPerItem: 20_000,
    });
    const chunk = wallGuard ? await wallGuard.race(call) : await call;
    wallGuard?.check();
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
    if (piece.length === 0) {
      throw new Error(
        `Truncated t3_submit_output activity item '${item.itemId}' on thread '${threadId}' returned empty continuation at offset ${nextOffset}.`,
      );
    }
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

const ACCEPTED_STATUS_RE = /^(?:accepted|ok|submitted|stored)$/iu;
const REJECTION_TEXT_RE =
  /\b(?:rejected|not accepted|did not accept|cannot accept|invalid|validation error|schema error|did not fit|does not match|isError|failed|error)\b/iu;
const ACCEPTANCE_TEXT_RE = /\b(?:accepted|submitted|recorded|stored)\b/iu;

function hasObjectErrorFlag(obj: Record<string, unknown>, targetRunId: string): boolean {
  if (obj.isError === true || obj.accepted === false || obj.ok === false) return true;
  if (typeof obj.error === "string" && obj.error.trim().length > 0) return true;
  if (typeof obj.error === "object" && obj.error !== null) return true;
  if (typeof obj.status === "string" && /\b(?:rejected|error|failed|invalid)\b/iu.test(obj.status)) return true;
  if (
    Object.prototype.hasOwnProperty.call(obj, "runId") &&
    (typeof obj.runId !== "string" || obj.runId.trim() !== targetRunId)
  ) {
    return true;
  }
  if (typeof obj.structuredContent === "object" && obj.structuredContent !== null && !Array.isArray(obj.structuredContent)) {
    if (hasObjectErrorFlag(obj.structuredContent as Record<string, unknown>, targetRunId)) return true;
  }
  return false;
}

function hasExplicitAcceptanceReceipt(obj: Record<string, unknown>, targetRunId: string): boolean {
  if (typeof obj.runId === "string" && obj.runId.trim() === targetRunId) return true;
  if (obj.accepted === true || obj.ok === true || obj.isError === false) return true;
  if (typeof obj.status === "string" && ACCEPTED_STATUS_RE.test(obj.status.trim())) return true;
  if (typeof obj.structuredContent === "object" && obj.structuredContent !== null && !Array.isArray(obj.structuredContent)) {
    if (hasExplicitAcceptanceReceipt(obj.structuredContent as Record<string, unknown>, targetRunId)) return true;
  }
  return false;
}

type BlockDecodeVerdict = "accepted" | "rejected" | "none";

function decodeContentBlockArray(
  blocks: ReadonlyArray<unknown>,
  targetRunId: string,
  depth = 0,
): BlockDecodeVerdict {
  if (depth > 3 || blocks.length === 0) return "none";
  let sawAccepted = false;

  for (const block of blocks) {
    if (typeof block !== "object" || block === null || Array.isArray(block)) {
      return "rejected";
    }
    const b = block as Record<string, unknown>;
    if (hasObjectErrorFlag(b, targetRunId)) return "rejected";
    if (hasExplicitAcceptanceReceipt(b, targetRunId)) sawAccepted = true;

    if (typeof b.text === "string") {
      const trimmed = b.text.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        let inner: unknown;
        try {
          inner = JSON.parse(trimmed);
        } catch {
          return "rejected";
        }
        if (Array.isArray(inner)) {
          const nested = decodeContentBlockArray(inner, targetRunId, depth + 1);
          if (nested === "rejected") return "rejected";
          if (nested === "accepted") sawAccepted = true;
        } else if (typeof inner === "object" && inner !== null) {
          const innerObj = inner as Record<string, unknown>;
          if (hasObjectErrorFlag(innerObj, targetRunId)) return "rejected";
          if (Array.isArray(innerObj.content)) {
            const nested = decodeContentBlockArray(innerObj.content, targetRunId, depth + 1);
            if (nested === "rejected") return "rejected";
            if (nested === "accepted") sawAccepted = true;
          }
          if (hasExplicitAcceptanceReceipt(innerObj, targetRunId)) sawAccepted = true;
        } else {
          return "rejected";
        }
      } else {
        if (REJECTION_TEXT_RE.test(trimmed)) return "rejected";
        if (ACCEPTANCE_TEXT_RE.test(trimmed)) sawAccepted = true;
      }
    }
  }

  return sawAccepted ? "accepted" : "none";
}

function decodeToolResultAcceptance(toolResult: unknown, targetRunId: string, depth = 0): boolean {
  if (depth > 3 || toolResult === null || toolResult === undefined) return false;
  if (Array.isArray(toolResult)) {
    return decodeContentBlockArray(toolResult, targetRunId, depth) === "accepted";
  }
  if (typeof toolResult === "object") {
    const resObj = toolResult as Record<string, unknown>;
    if (hasObjectErrorFlag(resObj, targetRunId)) return false;
    if (Array.isArray(resObj.content)) {
      const contentVerdict = decodeContentBlockArray(resObj.content, targetRunId, depth + 1);
      if (contentVerdict === "rejected") return false;
      if (contentVerdict === "accepted") return true;
    }
    return hasExplicitAcceptanceReceipt(resObj, targetRunId);
  }
  if (typeof toolResult === "string") {
    const trimmed = toolResult.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return decodeToolResultAcceptance(JSON.parse(trimmed), targetRunId, depth + 1);
      } catch {
        return false;
      }
    }
    if (REJECTION_TEXT_RE.test(trimmed)) return false;
    return ACCEPTANCE_TEXT_RE.test(trimmed);
  }
  return false;
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => jsonValuesEqual(item, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA);
    const keysB = Object.keys(objB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(objB, k) && jsonValuesEqual(objA[k], objB[k]));
  }
  return false;
}

type SubmissionCheckVerdict = "accepted" | "rejected" | "ambiguous";

function evaluateSubmissionActivityItem(
  item: ActivityItem,
  fullText: string,
  targetRunId: string,
  role: CheckerRole,
  expectedOutput: unknown,
  validateOutput: (raw: unknown) => unknown,
): SubmissionCheckVerdict {
  if (item.status !== "completed" || item.isError === true) return "rejected";
  if (item.type === "output_submitted") {
    if (fullText.trim().startsWith("{")) {
      const parsed = JSON.parse(fullText) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return !hasObjectErrorFlag(parsed as Record<string, unknown>, targetRunId) ? "accepted" : "rejected";
      }
    }
    return "accepted";
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fullText);
  } catch {
    throw new Error(
      `Could not decode t3_submit_output activity item '${item.itemId ?? "unknown"}' JSON text.`,
    );
  }
  if (typeof parsedRaw !== "object" || parsedRaw === null || Array.isArray(parsedRaw)) {
    return "rejected";
  }
  const parsed = parsedRaw as Record<string, unknown>;
  if (hasObjectErrorFlag(parsed, targetRunId)) return "rejected";

  const toolResult =
    parsed.output !== undefined
      ? parsed.output
      : parsed.result !== undefined
        ? parsed.result
        : parsed.response;

  if (toolResult !== undefined) {
    return decodeToolResultAcceptance(toolResult, targetRunId) ? "accepted" : "rejected";
  }

  if (Array.isArray(parsed.content)) {
    const contentVerdict = decodeContentBlockArray(parsed.content, targetRunId);
    if (contentVerdict === "rejected") return "rejected";
    if (contentVerdict === "accepted") return "accepted";
  }

  if (hasExplicitAcceptanceReceipt(parsed, targetRunId)) {
    return "accepted";
  }

  // Some T3 providers (e.g. Antigravity ACP) omit tool `output` on completed `dynamic_tool`
  // activity items and include only `{ toolName, input: { json } }`. Accept ONLY when `input.json`
  // parses, strictly passes the role's output schema validator, AND structurally equals T3's
  // persisted `waited.output`. A schema-valid submission whose payload differs from `waited.output`
  // is treated as ambiguous (rejecting the run).
  if (typeof parsed.input === "object" && parsed.input !== null && !Array.isArray(parsed.input)) {
    const rawJson = (parsed.input as Record<string, unknown>).json;
    if (typeof rawJson === "string" && rawJson.trim().length > 0) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawJson);
        validateOutput(decoded);
      } catch {
        return "rejected";
      }
      return jsonValuesEqual(decoded, expectedOutput) ? "accepted" : "ambiguous";
    }
  }

  return "rejected";
}

async function verifySingleAcceptedSubmission(
  client: McpToolCaller,
  role: CheckerRole,
  threadId: string,
  runId: string | undefined,
  expectedOutput: unknown,
  validateOutput: (raw: unknown) => unknown,
  wallGuard?: WallBudgetGuard,
): Promise<void> {
  let afterPosition = -1;
  const seenPositions = new Set<number>();
  let targetRunId = runId;
  let acceptedCount = 0;
  let ambiguousCount = 0;

  while (true) {
    wallGuard?.check();
    const call = client.callTool("t3_thread_read", {
      threadId,
      view: "activity",
      afterPosition,
      limit: 100,
    });
    const res = wallGuard ? await wallGuard.race(call) : await call;
    wallGuard?.check();
    const threadObj = (res as { thread?: { latestRunId?: unknown } }).thread;
    if (!targetRunId && typeof threadObj?.latestRunId === "string" && threadObj.latestRunId.trim()) {
      targetRunId = threadObj.latestRunId.trim();
    }
    const items = Array.isArray((res as { items?: unknown }).items)
      ? ((res as { items: ReadonlyArray<ActivityItem> }).items)
      : [];

    for (const item of items) {
      if (!targetRunId) {
        throw new Error(`Cannot verify single submission for checker '${role}' without target runId.`);
      }
      if (item.runId !== targetRunId) continue;
      if (item.status !== "completed" || item.isError === true) continue;
      if (typeof item.type !== "string" || !SUBMIT_OUTPUT_ITEM_TYPES.has(item.type)) continue;
      let isSubmit = isSubmitOutputToolItem(item);
      let fullText: string | undefined;
      if (!isSubmit && item.textTruncated === true && typeof item.text === "string" && !/"(?:toolName|name)"\s*:/u.test(item.text)) {
        fullText = await readFullActivityItemText(client, threadId, item, wallGuard);
        isSubmit = isSubmitOutputToolItem({ ...item, text: fullText });
      }
      if (!isSubmit) continue;
      if (fullText === undefined) {
        fullText = await readFullActivityItemText(client, threadId, item, wallGuard);
      }
      const verdict = evaluateSubmissionActivityItem(item, fullText, targetRunId, role, expectedOutput, validateOutput);
      if (verdict === "accepted") {
        acceptedCount += 1;
      } else if (verdict === "ambiguous") {
        ambiguousCount += 1;
      }
    }

    const hasMore = (res as { hasMore?: unknown }).hasMore === true;
    const nextPosition = (res as { nextPosition?: unknown }).nextPosition;
    if (
      !hasMore ||
      typeof nextPosition !== "number" ||
      !Number.isInteger(nextPosition) ||
      nextPosition <= afterPosition ||
      seenPositions.has(nextPosition)
    ) {
      break;
    }
    seenPositions.add(nextPosition);
    afterPosition = nextPosition;
  }

  if (ambiguousCount > 0) {
    throw new Error(
      `Ambiguous t3_submit_output activity for checker '${role}' (threadId=${threadId}, runId=${targetRunId ?? "unknown"}): observed ${ambiguousCount} schema-valid outputless submission(s) differing from T3 persisted output.`,
    );
  }
  if (acceptedCount !== 1) {
    throw new Error(
      `Expected exactly 1 accepted t3_submit_output submission for checker '${role}' (threadId=${threadId}, runId=${targetRunId ?? "unknown"}), observed ${acceptedCount}.`,
    );
  }
}

async function cleanupCheckerResources(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  clientRequestId: string,
  ctx: {
    readonly role: CheckerRole;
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
    readonly role: CheckerRole;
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

const ACTIVE_CHECKER_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const CAP_RECOVERY_RPC_TIMEOUT_MS = 5_000;

function raceWithShortTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void,
): Promise<T> {
  const schedule =
    scheduleTimer ??
    ((cb: () => void, ms: number): (() => void) => {
      const t = setTimeout(cb, ms);
      return () => clearTimeout(t);
    });
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cancel = schedule(() => {
      if (settled) return;
      settled = true;
      promise.catch(() => {});
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cancel();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cancel();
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
      if (
        inspected.inspected &&
        !inspected.activeRunId &&
        effective !== undefined &&
        !ACTIVE_CHECKER_STATUSES.has(effective)
      ) {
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
  const validateOutput = (raw: unknown): Out =>
    params.validateOutputOverride ? params.validateOutputOverride(raw) : (validateCheckerOutput(role, raw) as unknown as Out);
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
  // Match ONLY checker_runaway resumptions belonging to THIS specific checker (baseClientRequestId).
  const matchingRunawayResumptions =
    replayedState?.stopResumptions.filter(
      (r) => r.stopReason === "checker_runaway" && r.checkerClientRequestId === baseClientRequestId,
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
    const validated = validateOutput(cachedOutput);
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
    for (let c = 0; c <= matchingRunawayResumptions.length; c += 1) {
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

  // Reuse any already-completed result across prior cycles/attempts (e.g., sibling already finished before runaway stop),
  // reconciling any outstanding capped attempts (e.g., transient delete failure on attempt 1) before returning cached output.
  if (replayedState) {
    for (let c = 0; c <= matchingRunawayResumptions.length; c += 1) {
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
        if (!existing.cleanedUp && (existing.projectId || existing.checkoutDir)) {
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
    let capRecoveryEntered = false;
    let deferDestructiveCleanupReason: string | undefined;
    let preserveProjectOnDefer = existing?.projectPreserved === true;
    let attemptInterrupted = existing?.interrupted === true;
    let primaryError: unknown;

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

      let waited: Record<string, unknown>;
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
          if (launched.deduplicated === true) reattached = true;
          threadId = typeof launched.threadId === "string" && launched.threadId.trim() ? launched.threadId.trim() : "";
          if (!threadId) {
            throw new Error(`t3_thread_launch for checker '${role}' returned no threadId.`);
          }
          threadRunId = typeof launched.runId === "string" && launched.runId.trim() ? launched.runId.trim() : undefined;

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

        waited = await waitWithStallDetection(client, {
          threadId,
          runId: threadRunId,
          untilOutput: true,
          timeoutMs: totalTimeoutMs,
          pollCapMs,
          noProgressTimeoutMs,
          wallTimeoutMs,
          initialWaitStartMs: effectiveWaitStartMs,
          ...(persistedLastProgressMs !== undefined ? { initialLastProgressAtMs: persistedLastProgressMs } : {}),
          ...(persistedLastItemCount !== undefined ? { initialLastItemCount: persistedLastItemCount } : {}),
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
                ...(threadRunId ? { threadRunId } : {}),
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

        if (typeof waited.status === "string" && waited.status !== "completed") {
          throw new Error(`Checker '${role}' thread '${threadId}' ended with non-completed status '${waited.status}'.`);
        }
        if (waited.output === undefined || waited.output === null) {
          throw new Error(`Checker '${role}' thread '${threadId}' completed with no structured output.`);
        }

        effectiveRunId =
          typeof waited.runId === "string" && waited.runId.trim() ? waited.runId.trim() : threadRunId;
        const wallGuard = createWallBudgetGuard({
          threadId,
          runId: effectiveRunId,
          waitStartMs: effectiveWaitStartMs,
          wallTimeoutMs,
          stage: `checker:${role}`,
          now: params.now,
          scheduleTimer: params.scheduleTimer,
        });
        await verifySingleAcceptedSubmission(
          client,
          role,
          threadId,
          effectiveRunId,
          waited.output,
          validateOutput,
          wallGuard,
        );
      } catch (err) {
        if (err instanceof ThreadStalledError || err instanceof WaitAbortedError) {
          retainForResume = true;
        } else if (err instanceof CheckerCapExceededError) {
          // General rule (uncertain cleanup/recovery): enter cap recovery and fail closed on
          // destructive deletion BEFORE any journal write or RPC so any failure keeps checkout,
          // never force-deletes, journals best-effort, and stops with checker_cleanup_uncertain.
          capRecoveryEntered = true;
          retainForResume = false;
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
            capKind: err.capKind,
            elapsedMs: err.elapsedMs,
            capMs: err.capMs,
            ...(preserveProjectOnDefer ? { projectPreserved: true } : {}),
            error: err.message,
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
                reason: err.message,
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
        }
        throw err;
      }

      const validated = validateOutput(waited.output);
      if (role === "reviewer" || !params.validateOutputOverride) {
        assertOutputMatchesBoundShas(role, validated as unknown as CheckerOutputByRole[CheckerRole], effectiveBaseSha, commitSha);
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
      }
      if (
        startedJournaled &&
        !retainForResume &&
        !capRecoveryEntered &&
        !(err instanceof WaitAbortedError) &&
        !(err instanceof CheckerCapExceededError) &&
        !(err instanceof CheckerCapCleanupError)
      ) {
        const errorMsg = err instanceof Error ? err.message : String(err);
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
            error: errorMsg,
          });
        } catch {
          // Do not mask primary error if journal write fails.
        }
      }
      throw err;
    } finally {
      if (!retainForResume && !cleanedUp && (projectId || checkoutDir)) {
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

  // Fix D (R-P5): advance to a resumed cycle ONLY when this specific checker already exhausted
  // both capped attempts in the prior cycle, the owner resumed THIS checker's `checker_runaway` stop,
  // AND every prior capped attempt is confirmed stopped (interrupted=true or cleanedUp=true).
  await reconcileAllCappedForBaseCid();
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
      const authorizedForCycle = matchingRunawayResumptions.some(
        (res) => res.exhaustedCycle === undefined || res.exhaustedCycle === activeCycle,
      );
      if (r1?.status === "capped" && r2?.status === "capped" && authorizedForCycle && activeCycle < matchingRunawayResumptions.length) {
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

  let firstCap: { capKind: CheckerCapKind; threadId: string; capMs: number; elapsedMs: number } | undefined;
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
    firstCap = {
      capKind: existingAttempt1.capKind ?? "no_progress",
      threadId: existingAttempt1.threadId ?? "",
      capMs: existingAttempt1.capLimitMs ?? (params.noProgressTimeoutMs ?? lock.checkerCaps.noProgressTimeoutMs),
      elapsedMs: existingAttempt1.capElapsedMs ?? 0,
    };
  } else {
    try {
      return await runSingleAttempt(attempt1Cid, 1);
    } catch (err) {
      if (!(err instanceof CheckerCapExceededError)) {
        throw err;
      }
      firstCap = {
        capKind: err.capKind,
        threadId: err.threadId,
        capMs: err.capMs,
        elapsedMs: err.elapsedMs,
      };
    }
  }

  // Require confirmed thread interruption OR confirmed project deletion on attempt 1 BEFORE
  // launching attempt 2 so two attempts of the same checker never run concurrently on T3.
  assertCappedAttemptStopped(attempt1Cid, firstCap.threadId);

  const getCycleCleanupStatus = (): { readonly cleanupPending: boolean; readonly bothInterrupted: boolean } => {
    const a1 = lookupExistingChecker(journalPath, attempt1Cid);
    const a2 = lookupExistingChecker(journalPath, attempt2Cid);
    const pending = (r: CheckerRunRecord | undefined): boolean =>
      Boolean(r?.status === "capped" && !r.cleanedUp);
    return {
      cleanupPending: pending(a1) || pending(a2),
      bothInterrupted: a1?.interrupted === true && a2?.interrupted === true,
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
    // (checker_cap_cleanup_pending) before reporting checker_runaway exhaustion.
    assertAttempt2NoIdCleanupResolved();
    const cleanupStatus = getCycleCleanupStatus();
    throw new CheckerRunawayError({
      role,
      capKind: existingAttempt2.capKind ?? "no_progress",
      threadId: existingAttempt2.threadId ?? "",
      firstThreadId: firstCap.threadId,
      firstCapKind: firstCap.capKind,
      capMs: existingAttempt2.capLimitMs ?? firstCap.capMs,
      elapsedMs: existingAttempt2.capElapsedMs ?? 0,
      baseClientRequestId,
      exhaustedCycle: activeCycle,
      cleanupPending: cleanupStatus.cleanupPending,
      bothInterrupted: cleanupStatus.bothInterrupted,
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
        firstThreadId: firstCap.threadId,
        firstCapKind: firstCap.capKind,
        capMs: err.capMs,
        elapsedMs: err.elapsedMs,
        baseClientRequestId,
        exhaustedCycle: activeCycle,
        cleanupPending: cleanupStatus.cleanupPending,
        bothInterrupted: cleanupStatus.bothInterrupted,
      });
    }
    throw err;
  }
}
