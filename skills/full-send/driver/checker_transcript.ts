/**
 * Fix E (R-P4): Forbidden-tool transcript scanner for fullsend checkers.
 *
 * Reads a checker thread's full activity transcript (paginating `afterPosition`
 * and following `textOffset` continuations on truncated tool-call items),
 * confirms whole-thread quiescence when required, checks every activity item
 * against the forbidden tool list (orchestration, PR/merge/CI/issue writes,
 * sends to other threads or users), and persists `checker_transcript_scanned`
 * to the journal BEFORE the checker project is deleted.
 */

import type { CheckerForbiddenToolViolation, JournalStage } from "./journal_events.ts";
import type { CheckerRole } from "./schemas.ts";
import { TO_STOP_OUTCOME, type StopConvertible, type StopOutcome } from "./stop.ts";
import {
  inspectThreadStallState,
  ThreadStalledError,
  WaitAbortedError,
  type McpToolCaller,
  type ThreadReadInspection,
} from "./t3.ts";
import { detectUnsettledWholeThreadWork } from "./t3_port.ts";

export interface CheckerForbiddenToolErrorInit {
  readonly role: CheckerRole;
  readonly threadId: string;
  readonly clientRequestId: string;
  readonly projectId?: string;
  readonly scannedItems: number;
  readonly violations: ReadonlyArray<CheckerForbiddenToolViolation>;
  readonly question?: string;
}

export class CheckerForbiddenToolError extends Error implements StopConvertible {
  readonly stopReason = "checker_forbidden_tool" as const;
  readonly role: CheckerRole;
  readonly threadId: string;
  readonly clientRequestId: string;
  readonly projectId?: string;
  readonly scannedItems: number;
  readonly violations: ReadonlyArray<CheckerForbiddenToolViolation>;
  readonly question: string;

  constructor(init: CheckerForbiddenToolErrorInit) {
    const violationSummary = init.violations
      .map((v) => (v.itemId ? `${v.toolName} (${v.itemId})` : v.toolName))
      .join(", ");
    const question =
      init.question ??
      `Checker '${init.role}' (thread '${init.threadId}') invoked ${init.violations.length} forbidden tool(s) ` +
        `across ${init.scannedItems} scanned activity item(s): ${violationSummary || "unknown"}. ` +
        `Output was rejected, the failing transcript scan receipt was journaled before cleanup, and the run is blocked.`;
    super(question);
    this.name = "CheckerForbiddenToolError";
    this.role = init.role;
    this.threadId = init.threadId;
    this.clientRequestId = init.clientRequestId;
    this.projectId = init.projectId;
    this.scannedItems = init.scannedItems;
    this.violations = init.violations.map((v) => ({ toolName: v.toolName, itemId: v.itemId }));
    this.question = question;
  }

  [TO_STOP_OUTCOME](stage: JournalStage): StopOutcome {
    return {
      stage,
      stopReason: this.stopReason,
      question: this.question,
      extra: {
        role: this.role,
        threadId: this.threadId,
        ...(this.projectId ? { projectId: this.projectId } : {}),
        scannedItems: this.scannedItems,
        violations: this.violations,
        ...(this.clientRequestId ? { checkerClientRequestId: this.clientRequestId } : {}),
      },
    };
  }
}

export const FORBIDDEN_CHECKER_TOOLS: ReadonlySet<string> = new Set([
  // Orchestration / thread & project control
  "delegate_task",
  "task_status",
  "task_cancel",
  "create_threads",
  "t3_thread_launch",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_update",
  "t3_thread_interrupt",
  "t3_thread_wait",
  "t3_thread_transfer",
  "t3_thread_organize",
  "t3_thread_configure",
  "t3_thread_archive",
  "t3_thread_delete",
  "t3_queue",
  "t3_pending_request",
  "t3_workflow_stop",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  "t3_worktree_handoff",
  "t3_environment_link",
  "t3_environment_unlink",
  "t3_environment_preferences_update",
  "t3_theme_set",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
  "schedule",
  "schedule_task",
  "update_scheduled_task",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "subagent",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "run_workflow",
  "swarm",
  // Messages to other threads or users
  "t3_thread_send",
  "t3_thread_send_attachments",
  "send_message",
  "send_to_user",
  "request_secret",
  "request_picks",
  // PR, merge, CI-trigger, and issue write tools
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "watch_pull_request",
  "unwatch_pull_request",
  "write_pull_request_guides",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "ci_rerun",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
]);

const MCP_SINGLE_UNDERSCORE_PREFIX_RE = /^mcp_[a-z0-9-]+_/i;
const MCP_DOUBLE_UNDERSCORE_WIRE_RE = /^mcp__([a-z0-9_-]+)__(.+)$/i;
const DOT_QUALIFIED_WIRE_TOOL_RE = /^([a-z0-9_-]+)\.([a-z0-9_]+)$/i;
const INGESTION_TOOL_CALL_TYPES = new Set(["dynamic_tool", "mcp_tool_call", "tool_call", "tool_use"]);
const FORBIDDEN_ACTIVITY_ITEM_TYPES = new Set(["subagent", "subagent_invocation", "subagent_call", "agent_delegation"]);

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const TERMINAL_THREAD_STATUSES = new Set(["idle", "completed", "failed", "interrupted", "cancelled", "canceled"]);
const MAX_TRANSCRIPT_SCAN_PAGES = 10_000;
const MAX_TOOL_TEXT_CONTINUATION_CHUNKS = 500;
const QUIESCENCE_POLL_SLEEP_MS = 50;
const MAX_ZERO_CLOCK_QUIESCENCE_POLLS = 20;

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readOptionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}

function normalizeWireToolName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return raw;
  const doubleMatch = MCP_DOUBLE_UNDERSCORE_WIRE_RE.exec(trimmed);
  if (doubleMatch) {
    return `mcp_${doubleMatch[1]!.replace(/_/g, "-")}_${doubleMatch[2]!}`;
  }
  const dotMatch = DOT_QUALIFIED_WIRE_TOOL_RE.exec(trimmed);
  if (dotMatch) {
    return `mcp_${dotMatch[1]!.replace(/_/g, "-")}_${dotMatch[2]!}`;
  }
  return trimmed;
}

function canonicalToolName(raw: string): string {
  return normalizeWireToolName(raw).toLowerCase().replace(MCP_SINGLE_UNDERSCORE_PREFIX_RE, "");
}

function extractRawToolNameFromItem(item: Record<string, unknown>): string | null {
  const inputRec = asPlainRecord(item.input);
  const payloadRec = asPlainRecord(item.payload);
  const dataRec = asPlainRecord(item.data);
  const callRec = asPlainRecord(item.call);
  const payloadCallRec = asPlainRecord(payloadRec?.call);
  const candidates: ReadonlyArray<unknown> = [
    item.toolName,
    item.name,
    item.tool,
    item.method,
    inputRec?.toolName,
    inputRec?.name,
    inputRec?.tool,
    payloadRec?.toolName,
    payloadRec?.name,
    payloadRec?.tool,
    payloadCallRec?.toolName,
    payloadCallRec?.name,
    payloadCallRec?.tool,
    dataRec?.toolName,
    dataRec?.name,
    dataRec?.tool,
    callRec?.toolName,
    callRec?.name,
    callRec?.tool,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function parseJsonStringAt(text: string, startQuoteIdx: number): { readonly value: string; readonly nextIdx: number } | null {
  if (text[startQuoteIdx] !== '"') return null;
  let i = startQuoteIdx + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      try {
        const parsed = JSON.parse(text.slice(startQuoteIdx, i + 1));
        if (typeof parsed === "string") return { value: parsed, nextIdx: i + 1 };
      } catch {
        return null;
      }
      return null;
    }
    i += 1;
  }
  return null;
}

function skipJsonWhitespace(text: string, idx: number): number {
  let i = idx;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i += 1;
    else break;
  }
  return i;
}

function skipJsonValueAt(text: string, startIdx: number): number | null {
  const i = skipJsonWhitespace(text, startIdx);
  if (i >= text.length) return null;
  const ch = text[i]!;
  if (ch === '"') {
    const parsed = parseJsonStringAt(text, i);
    return parsed ? parsed.nextIdx : null;
  }
  if (ch === "{" || ch === "[") {
    let depth = 0;
    let j = i;
    let inString = false;
    while (j < text.length) {
      const c = text[j]!;
      if (inString) {
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === '"') inString = false;
        j += 1;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
      j += 1;
    }
    return null;
  }
  let j = i;
  while (j < text.length) {
    const c = text[j]!;
    if (c === "," || c === "}" || c === "]" || c === " " || c === "\t" || c === "\n" || c === "\r") return j;
    j += 1;
  }
  return null;
}

function scanJsonObjectToolCandidates(
  text: string,
  openBraceIdx: number,
  allowNestedContainers: boolean,
): Record<string, string> {
  const found: Record<string, string> = {};
  let i = skipJsonWhitespace(text, openBraceIdx + 1);
  while (i < text.length) {
    if (text[i] === "}") break;
    const keyToken = parseJsonStringAt(text, i);
    if (!keyToken) break;
    const key = keyToken.value;
    i = skipJsonWhitespace(text, keyToken.nextIdx);
    if (text[i] !== ":") break;
    i = skipJsonWhitespace(text, i + 1);
    if (i >= text.length) break;
    const valStart = i;
    if (
      (key === "toolName" || (allowNestedContainers && (key === "name" || key === "tool"))) &&
      text[valStart] === '"'
    ) {
      const valToken = parseJsonStringAt(text, valStart);
      if (!valToken) break;
      const trimmed = valToken.value.trim();
      if (trimmed.length > 0 && found[key] === undefined) found[key] = trimmed;
      i = valToken.nextIdx;
    } else if (
      allowNestedContainers &&
      (key === "input" || key === "payload" || key === "data" || key === "call") &&
      text[valStart] === "{"
    ) {
      const nested = scanJsonObjectToolCandidates(text, valStart, false);
      if (nested.toolName && found[`${key}.toolName`] === undefined) {
        found[`${key}.toolName`] = nested.toolName;
      }
      const nextAfterObj = skipJsonValueAt(text, valStart);
      if (nextAfterObj === null) break;
      i = nextAfterObj;
    } else {
      const nextAfterVal = skipJsonValueAt(text, valStart);
      if (nextAfterVal === null) break;
      i = nextAfterVal;
    }
    i = skipJsonWhitespace(text, i);
    if (text[i] === ",") {
      i = skipJsonWhitespace(text, i + 1);
      continue;
    }
    break;
  }
  return found;
}

function extractToolNameFromJsonPrefix(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = asPlainRecord(JSON.parse(trimmed));
    if (parsed) return extractRawToolNameFromItem(parsed);
  } catch {
    // Truncated JSON — fall back to structured prefix scan.
  }
  const found = scanJsonObjectToolCandidates(trimmed, 0, true);
  for (const key of ["toolName", "name", "tool", "input.toolName", "payload.toolName", "data.toolName", "call.toolName"]) {
    if (found[key]) return found[key]!;
  }
  return null;
}

export function scanCheckerActivityForForbiddenTools(
  items: ReadonlyArray<Record<string, unknown>>,
): {
  readonly ok: boolean;
  readonly scannedItems: number;
  readonly violations: Array<CheckerForbiddenToolViolation>;
} {
  const violations: Array<CheckerForbiddenToolViolation> = [];
  for (const item of items) {
    const rec = asPlainRecord(item);
    if (!rec) continue;
    let rawName = extractRawToolNameFromItem(rec);
    const itemType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
    if (rawName === null && INGESTION_TOOL_CALL_TYPES.has(itemType) && typeof rec.text === "string") {
      rawName = extractToolNameFromJsonPrefix(rec.text);
    }
    const normalized = rawName !== null ? canonicalToolName(rawName) : null;
    const matchedTool =
      normalized !== null && FORBIDDEN_CHECKER_TOOLS.has(normalized)
        ? normalized
        : FORBIDDEN_ACTIVITY_ITEM_TYPES.has(itemType)
          ? "subagent"
          : null;
    if (matchedTool !== null) {
      const itemId =
        typeof rec.itemId === "string" && rec.itemId.length > 0
          ? rec.itemId
          : typeof rec.id === "string" && rec.id.length > 0
            ? rec.id
            : null;
      violations.push({ toolName: matchedTool, itemId });
    }
  }
  return {
    ok: violations.length === 0,
    scannedItems: items.length,
    violations,
  };
}

function extractInspectionFromActivityResponse(res: Record<string, unknown>): ThreadReadInspection {
  const nestedThread = asPlainRecord(res.thread);
  const rawCount =
    typeof nestedThread?.pendingRequestCount === "number"
      ? nestedThread.pendingRequestCount
      : typeof res.pendingRequestCount === "number"
        ? res.pendingRequestCount
        : 0;
  const pendingRequestCount = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;
  const threadStatus = readOptionalTrimmed(nestedThread?.status) ?? readOptionalTrimmed(res.status);
  const latestRunId = readOptionalTrimmed(nestedThread?.latestRunId) ?? readOptionalTrimmed(res.latestRunId);
  const activeRunId = readOptionalTrimmed(nestedThread?.activeRunId) ?? readOptionalTrimmed(res.activeRunId);
  const rawItemCount =
    typeof nestedThread?.itemCount === "number"
      ? nestedThread.itemCount
      : typeof res.itemCount === "number"
        ? res.itemCount
        : undefined;
  const itemCount =
    typeof rawItemCount === "number" && Number.isInteger(rawItemCount) && rawItemCount >= 0
      ? rawItemCount
      : undefined;
  let runStatus: string | undefined;
  const runLists: ReadonlyArray<unknown> = [
    ...(Array.isArray(res.recentRuns) ? res.recentRuns : []),
    ...(Array.isArray(res.runs) ? res.runs : []),
  ];
  for (const run of runLists) {
    const rec = asPlainRecord(run);
    if (!rec) continue;
    const st = readOptionalTrimmed(rec.status);
    if (st && ACTIVE_RUN_STATUSES.has(st)) {
      runStatus = st;
      break;
    }
  }
  const unsettled = detectUnsettledWholeThreadWork(res, nestedThread);
  return {
    pendingRequestCount,
    ...(threadStatus ? { threadStatus } : {}),
    ...(runStatus ? { runStatus } : {}),
    ...(latestRunId ? { latestRunId } : {}),
    ...(activeRunId ? { activeRunId } : {}),
    ...(itemCount !== undefined ? { itemCount } : {}),
    ...(unsettled ? { unsettled: true } : {}),
    inspected: true,
  };
}

function classifyInspectionIdleState(insp: ThreadReadInspection): "idle" | "active" | "unknown" {
  if (insp.pendingRequestCount > 0) return "active";
  if (insp.unsettled === true) return "active";
  if (insp.activeRunId) return "active";
  if (insp.runStatus && ACTIVE_RUN_STATUSES.has(insp.runStatus)) return "active";
  if (!insp.threadStatus) return "unknown";
  const st = insp.threadStatus.toLowerCase();
  if (ACTIVE_RUN_STATUSES.has(st)) return "active";
  if (TERMINAL_THREAD_STATUSES.has(st)) return "idle";
  return "unknown";
}

export interface TranscriptScanBudget {
  check(): void;
}

export interface ReadTranscriptOptions {
  readonly requireQuiescence: boolean;
  readonly role: CheckerRole;
  readonly runId: string;
  readonly timeoutMs?: number;
  readonly pollCapMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  readonly signal?: AbortSignal;
  readonly stage?: string;
  readonly wallGuard?: TranscriptScanBudget;
  readonly boundRpc?: <T>(promise: Promise<T>, label: string) => Promise<T>;
}

export async function readCheckerActivityTranscript(
  client: McpToolCaller,
  threadId: string,
  opts: ReadTranscriptOptions,
): Promise<ReadonlyArray<Record<string, unknown>>> {
  const nowFn = opts.now ?? Date.now;
  const sleepFn =
    opts.sleep ??
    ((ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (opts.scheduleTimer) opts.scheduleTimer(resolve, ms);
        else setTimeout(resolve, ms);
      }));

  const callBounded = <T>(promise: Promise<T>, label: string): Promise<T> => {
    if (opts.signal?.aborted) {
      promise.catch(() => {});
      return Promise.reject(new WaitAbortedError(threadId, opts.stage));
    }
    opts.wallGuard?.check();
    return opts.boundRpc ? opts.boundRpc(promise, label) : promise;
  };

  const readAllPages = async (): Promise<{
    readonly items: Array<Record<string, unknown>>;
    readonly firstPageInspection: ThreadReadInspection;
    readonly lastPageInspection: ThreadReadInspection;
  }> => {
    const items: Array<Record<string, unknown>> = [];
    let afterPosition = -1;
    let firstPageInspection: ThreadReadInspection | undefined;
    let lastPageInspection: ThreadReadInspection | undefined;
    let exhausted = false;

    for (let page = 0; page < MAX_TRANSCRIPT_SCAN_PAGES; page += 1) {
      opts.wallGuard?.check();
      const rawRes = await callBounded(
        client.callTool("t3_thread_read", {
          threadId,
          view: "activity",
          afterPosition,
          limit: 100,
          maxCharsPerItem: 20_000,
        }),
        "t3_thread_read(activity:transcript-scan)",
      );
      opts.wallGuard?.check();
      const res = asPlainRecord(rawRes);
      if (!res || !Array.isArray(res.items)) {
        throw new Error(
          `t3_thread_read(view='activity') for checker '${opts.role}' thread '${threadId}' returned a missing or non-array items payload.`,
        );
      }
      const insp = extractInspectionFromActivityResponse(res);
      if (page === 0) firstPageInspection = insp;
      lastPageInspection = insp;

      for (const rawItem of res.items) {
        const rec = asPlainRecord(rawItem);
        if (!rec) continue;
        const itemType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
        if (
          rec.textTruncated === true &&
          INGESTION_TOOL_CALL_TYPES.has(itemType) &&
          extractRawToolNameFromItem(rec) === null
        ) {
          let fullText = typeof rec.text === "string" ? rec.text : "";
          let recoveredToolName = extractToolNameFromJsonPrefix(fullText);
          let stillTruncated = true;
          let nextOffset = typeof rec.nextTextOffset === "number" ? rec.nextTextOffset : undefined;
          const seenOffsets = new Set<number>();
          const itemId = typeof rec.itemId === "string" && rec.itemId.length > 0 ? rec.itemId : undefined;
          for (
            let chunkIdx = 0;
            recoveredToolName === null && stillTruncated && chunkIdx < MAX_TOOL_TEXT_CONTINUATION_CHUNKS;
            chunkIdx += 1
          ) {
            if (!itemId || nextOffset === undefined || seenOffsets.has(nextOffset)) break;
            seenOffsets.add(nextOffset);
            opts.wallGuard?.check();
            const chunk = await callBounded(
              client.callTool("t3_thread_read", {
                threadId,
                view: "activity",
                itemId,
                textOffset: nextOffset,
                maxCharsPerItem: 20_000,
              }),
              "t3_thread_read(activity:tool-item-continuation)",
            );
            opts.wallGuard?.check();
            const chunkObj = asPlainRecord(chunk);
            const chunkItem =
              asPlainRecord(chunkObj?.item) ??
              (Array.isArray(chunkObj?.items)
                ? asPlainRecord(
                    (chunkObj.items as ReadonlyArray<unknown>).find((i) => asPlainRecord(i)?.itemId === itemId) ??
                      chunkObj.items[0],
                  )
                : undefined);
            const piece =
              typeof chunkObj?.text === "string"
                ? chunkObj.text
                : typeof chunkItem?.text === "string"
                  ? chunkItem.text
                  : "";
            if (piece.length === 0) break;
            fullText += piece;
            stillTruncated = chunkObj?.textTruncated === true || chunkItem?.textTruncated === true;
            nextOffset =
              typeof chunkObj?.nextTextOffset === "number"
                ? chunkObj.nextTextOffset
                : typeof chunkItem?.nextTextOffset === "number"
                  ? chunkItem.nextTextOffset
                  : undefined;
            recoveredToolName = extractToolNameFromJsonPrefix(fullText);
          }
          if (recoveredToolName !== null) {
            items.push({
              ...rec,
              text: fullText,
              textTruncated: stillTruncated,
              toolName: normalizeWireToolName(recoveredToolName),
            });
            continue;
          }
          if (stillTruncated) {
            throw new Error(
              `Unable to recover toolName from truncated ${itemType} activity item '${itemId ?? "unknown"}' on checker '${opts.role}' thread '${threadId}'; failing closed.`,
            );
          }
          items.push({ ...rec, text: fullText, textTruncated: false });
          continue;
        }
        items.push(rec);
      }

      const hasMore = res.hasMore;
      const nextPosition = res.nextPosition;
      if (hasMore === false) {
        exhausted = true;
        break;
      }
      if (hasMore === true) {
        if (typeof nextPosition !== "number" || !Number.isInteger(nextPosition) || nextPosition <= afterPosition) {
          throw new Error(
            `t3_thread_read(view='activity') for checker '${opts.role}' thread '${threadId}' returned hasMore=true with invalid/non-advancing nextPosition '${String(nextPosition)}' (afterPosition=${afterPosition}).`,
          );
        }
        afterPosition = nextPosition;
        continue;
      }
      if (
        typeof nextPosition === "number" &&
        Number.isInteger(nextPosition) &&
        nextPosition > afterPosition &&
        res.items.length > 0
      ) {
        afterPosition = nextPosition;
        continue;
      }
      exhausted = true;
      break;
    }

    if (!exhausted || !firstPageInspection || !lastPageInspection) {
      throw new Error(
        `t3_thread_read(view='activity') for checker '${opts.role}' thread '${threadId}' exceeded ${MAX_TRANSCRIPT_SCAN_PAGES} pages without completing.`,
      );
    }
    return { items, firstPageInspection, lastPageInspection };
  };

  if (!opts.requireQuiescence) {
    return (await readAllPages()).items;
  }

  const deadlineMs = nowFn() + (opts.timeoutMs ?? 30_000);
  const pollCapMs = opts.pollCapMs ?? 5_000;
  let zeroClockPolls = 0;

  while (true) {
    const { items, firstPageInspection, lastPageInspection } = await readAllPages();
    // Fix E: Never discard an already-fetched forbidden-tool violation behind a quiescence wait
    // or pending approval stall; return immediately so checker_transcript_scanned(ok: false) is persisted.
    if (!scanCheckerActivityForForbiddenTools(items).ok) {
      return items;
    }
    const firstState = classifyInspectionIdleState(firstPageInspection);
    const lastState = classifyInspectionIdleState(lastPageInspection);

    if (firstState === "idle" && lastState === "idle") {
      return items;
    }

    let activeInsp: ThreadReadInspection | undefined;
    if (firstState === "active") {
      activeInsp = firstPageInspection;
    } else if (lastState === "active") {
      activeInsp = lastPageInspection;
    } else {
      const fallbackInsp = await callBounded(
        inspectThreadStallState(client, threadId),
        "t3_thread_read(messages:quiescence)",
      );
      const fallbackState = classifyInspectionIdleState(fallbackInsp);
      if (fallbackState === "idle") {
        if (fallbackInsp.itemCount !== undefined && fallbackInsp.itemCount > items.length) {
          continue;
        }
        return items;
      }
      if (fallbackState === "unknown") {
        throw new ThreadStalledError({
          stopReason: "wait_timeout",
          threadId,
          pendingRequestCount: fallbackInsp.pendingRequestCount,
          ...(fallbackInsp.threadStatus ? { threadStatus: fallbackInsp.threadStatus } : {}),
          stage: opts.stage,
          idleMissingOutput: false,
          question:
            `Checker '${opts.role}' thread '${threadId}' did not report a quiescent idle/terminal status before transcript scan ` +
            `(status=${fallbackInsp.threadStatus ?? "unknown"}). Refusing to accept output or delete project; inspect the thread and run \`fullsend resume ${opts.runId}\`.`,
        });
      }
      activeInsp = fallbackInsp;
    }

    if (activeInsp.pendingRequestCount > 0) {
      throw new ThreadStalledError({
        stopReason: "stalled_on_approval",
        threadId,
        pendingRequestCount: activeInsp.pendingRequestCount,
        ...(activeInsp.threadStatus ? { threadStatus: activeInsp.threadStatus } : {}),
        stage: opts.stage,
        question:
          `Checker '${opts.role}' thread '${threadId}' has ${activeInsp.pendingRequestCount} pending request(s) before transcript scan could confirm quiescence. ` +
          `Resolve the pending request in T3 Code and run \`fullsend resume ${opts.runId}\`.`,
      });
    }

    opts.wallGuard?.check();
    const remainingMs = deadlineMs - nowFn();
    if (remainingMs <= 0) {
      throw new ThreadStalledError({
        stopReason: "wait_timeout",
        threadId,
        pendingRequestCount: 0,
        ...(activeInsp.threadStatus ? { threadStatus: activeInsp.threadStatus } : {}),
        stage: opts.stage,
        idleMissingOutput: false,
        question:
          `Checker '${opts.role}' thread '${threadId}' remained active (status=${activeInsp.threadStatus ?? "active"}) while waiting for whole-thread quiescence before transcript scan. ` +
          `Inspect the thread in T3 Code and run \`fullsend resume ${opts.runId}\`.`,
      });
    }

    const beforeWaitMs = nowFn();
    const waitTimeoutMs = Math.max(1, Math.min(pollCapMs, remainingMs));
    await callBounded(
      client.callTool("t3_thread_wait", {
        threadId,
        untilDelegatedWorkSettled: true,
        timeoutMs: waitTimeoutMs,
      }),
      "t3_thread_wait(quiescence)",
    );
    if (nowFn() <= beforeWaitMs) {
      zeroClockPolls += 1;
      if (zeroClockPolls > MAX_ZERO_CLOCK_QUIESCENCE_POLLS) {
        throw new ThreadStalledError({
          stopReason: "wait_timeout",
          threadId,
          pendingRequestCount: 0,
          ...(activeInsp.threadStatus ? { threadStatus: activeInsp.threadStatus } : {}),
          stage: opts.stage,
          idleMissingOutput: false,
          question:
            `Checker '${opts.role}' thread '${threadId}' did not reach quiescence after ${MAX_ZERO_CLOCK_QUIESCENCE_POLLS} wait attempts. ` +
            `Inspect the thread in T3 Code and run \`fullsend resume ${opts.runId}\`.`,
        });
      }
      const sleepMs = Math.min(QUIESCENCE_POLL_SLEEP_MS, Math.max(1, deadlineMs - nowFn()));
      await sleepFn(sleepMs, opts.signal);
    } else {
      zeroClockPolls = 0;
    }
  }
}

export interface ScanAndPersistTranscriptResult {
  readonly ok: boolean;
  readonly scannedItems: number;
  readonly violations: ReadonlyArray<CheckerForbiddenToolViolation>;
}

export async function scanCheckerTranscriptAndPersist(params: ReadTranscriptOptions & {
  readonly client: McpToolCaller;
  readonly threadId: string;
  readonly persistReceipt: (result: ScanAndPersistTranscriptResult) => void;
}): Promise<ScanAndPersistTranscriptResult> {
  const rawItems = await readCheckerActivityTranscript(params.client, params.threadId, params);
  const scan = scanCheckerActivityForForbiddenTools(rawItems);
  params.persistReceipt(scan);
  return scan;
}
