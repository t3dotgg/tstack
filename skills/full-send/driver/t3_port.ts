/**
 * Typed T3 MCP port: parses every T3 tool reply once at the boundary.
 *
 * Covers all 11 T3 tools used by the driver without changing wire arguments
 * or call order. Verified directly against the recorded fixtures under
 * `fixtures/t3/`.
 */

import { isRecord, omitUndefined, readBool, readInt, readNumber, readRecord, readString, readTrimmed } from "./codec.ts";
import {
  DEFAULT_CHECKER_CAPS,
  DEFAULT_SOFT_CAP_MAX_MS,
  DEFAULT_SOFT_CAP_RATIO,
  GRAPH_SLOTS,
  SLOT_EVAL_IDS,
  SLOT_SPECS,
  type SlotAccess,
  type SlotName,
  type SlotUsageWeight,
} from "./graph.ts";
import type { CheckerCapsConfig, ResolvedRouteValue, RoleLockConfigV2 } from "./lock.ts";
import type {
  CreatedT3Project,
  McpToolCaller,
  McpToolCallHooks,
  ModelSelection,
  OrchestratorCapabilities,
} from "./t3.ts";

// --- Parsed reply types for all 11 T3 tools ---

export interface T3ListedProject {
  readonly id: string;
  readonly title?: string;
  readonly workspaceRoot?: string;
}

export interface T3ProjectListPage {
  readonly projects: ReadonlyArray<T3ListedProject>;
  readonly nextCursor: number | null;
  readonly hasExplicitNextCursor: boolean;
  readonly rawNextCursor: unknown;
}

export interface T3ProjectDeleteReply {
  readonly id?: string;
  readonly deletedAt?: string | null;
}

export interface T3ListedThread {
  readonly threadId?: string;
  readonly id?: string;
  readonly projectId?: string;
  readonly status?: string;
  readonly title?: string;
  readonly link?: string;
  readonly clientRequestId?: string;
}

export interface T3ThreadListPage {
  readonly hasThreadsArray: boolean;
  readonly threads: ReadonlyArray<T3ListedThread>;
  readonly nextCursor?: number | null;
  readonly rawNextCursor?: unknown;
  readonly projectId?: string;
  readonly total?: number;
}

export interface T3ThreadLaunchReply {
  readonly threadId?: string;
  readonly runId?: string;
  readonly status?: string;
  readonly projectId?: string;
  readonly link?: string;
  readonly deduplicated?: boolean;
}

export interface T3ThreadSendReply {
  readonly threadId?: string;
  readonly runId?: string;
  readonly status?: string;
  readonly messageId?: string;
  readonly delivery?: string;
  readonly link?: string;
}

export interface T3ThreadWaitReply {
  readonly threadId?: string;
  readonly runId?: string;
  readonly status?: string;
  readonly timedOut: boolean;
  readonly pendingRequestCount?: number;
  readonly output?: unknown;
}

export interface T3ThreadInterruptReply {
  readonly threadId?: string;
  readonly runId?: string;
  readonly status?: string;
}

export interface T3ThreadRunSummary {
  readonly runId?: string;
  readonly status?: string;
  readonly clientRequestId?: string;
  readonly ordinal?: number;
  readonly model?: string;
  readonly executedModel?: string;
  readonly servedModel?: string;
}

export interface T3ThreadSummary {
  readonly threadId?: string;
  readonly status?: string;
  readonly pendingRequestCount?: number;
  readonly latestRunId?: string;
  readonly activeRunId?: string;
  readonly itemCount?: number;
  readonly providerInstanceId?: string;
  readonly model?: string;
  readonly executedModel?: string;
  readonly servedModel?: string;
  readonly link?: string;
}

export interface T3ThreadItem {
  readonly itemId?: string;
  readonly id?: string;
  readonly runId?: string;
  readonly clientRequestId?: string;
  readonly position?: number;
  readonly kind?: string;
  readonly type?: string;
  readonly itemType?: string;
  readonly role?: string;
  readonly author?: string;
  readonly status?: string;
  readonly title?: string;
  readonly toolName?: string;
  readonly summary?: string;
  readonly command?: string;
  readonly detail?: string;
  readonly message?: string;
  readonly text?: string;
  readonly textTruncated?: boolean;
  readonly nextTextOffset?: number;
  readonly isError?: boolean;
  readonly requestId?: string;
  readonly questions?: ReadonlyArray<unknown>;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface T3ThreadReadReply {
  readonly thread?: T3ThreadSummary;
  readonly items: ReadonlyArray<T3ThreadItem>;
  readonly item?: T3ThreadItem;
  readonly text?: string;
  readonly textTruncated?: boolean;
  readonly nextTextOffset?: number;
  readonly recentRuns: ReadonlyArray<T3ThreadRunSummary>;
  readonly hasMore: boolean;
  readonly nextPosition?: number;
  readonly earlierPosition?: number;
  readonly pendingRequestCount: number;
  readonly threadStatus?: string;
  readonly latestRunId?: string;
  readonly activeRunId?: string;
  readonly itemCount?: number;
  readonly unsettled?: boolean;
}

export interface T3PendingRequestListReply {
  readonly entries: ReadonlyArray<string | Readonly<Record<string, unknown>>>;
}

export interface T3PendingRequestReadReply {
  readonly request: Readonly<Record<string, unknown>>;
  readonly requestId?: string;
  readonly questions?: ReadonlyArray<unknown>;
}

// --- Dynamic model router MCP types (Lock v2) ---

export const REPLACEABLE_VALIDATION_REFUSAL_CODES = [
  "banned",
  "eval_version_stale",
  "harness_profile_drift",
  "tripped",
  "exhausted",
  "unattested",
  "unavailable",
  "snapshot_drift",
] as const;

export type ReplaceableValidationRefusalCode = (typeof REPLACEABLE_VALIDATION_REFUSAL_CODES)[number];

export type RouteHealthOutcome =
  | "rate_limited"
  | "quota_exhausted"
  | "model_unavailable"
  | "served_model_mismatch"
  | "served_model_uncataloged"
  | "auth_error"
  | "healthy";

export type RouteErrorClass =
  | "transient_rate_limit"
  | "quota_exhausted"
  | "model_unavailable"
  | "served_model_mismatch"
  | "served_model_uncataloged"
  | "auth_error";

export interface T3ModelRoutingRouteId {
  readonly environmentId: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly accountPoolId: string;
}

export interface T3ModelRoutingCandidateRef extends T3ModelRoutingRouteId {
  readonly driverKind: string;
  readonly canonicalModel: string;
  readonly options: Readonly<Record<string, string | boolean>>;
}

export interface T3ResolveModelsPin {
  readonly state: "finished" | "in_flight";
  readonly candidate: T3ModelRoutingCandidateRef;
  readonly family: string;
}

export interface T3ResolveSlotRequest {
  readonly slot: SlotName;
  readonly access: SlotAccess;
  readonly structuredOutput: boolean;
  readonly weight: SlotUsageWeight;
  readonly requiresEvals: ReadonlyArray<string>;
  readonly preferredRoute?: T3ModelRoutingRouteId;
  readonly pinned?: T3ResolveModelsPin;
}

export interface T3ResolveConstraint {
  readonly slots: readonly [SlotName, SlotName];
  readonly kind: "different_family" | "same_family";
}

export interface T3ResolveModelsRequest {
  readonly environmentId?: string;
  readonly slots: ReadonlyArray<T3ResolveSlotRequest>;
  readonly constraints?: ReadonlyArray<T3ResolveConstraint>;
  readonly historicalFamilies?: ReadonlyArray<string>;
}

export interface T3ResolveModelsReply {
  readonly ok: boolean;
  readonly status: "ok" | "quota_exhausted" | "unsatisfiable";
  readonly snapshotId: string;
  readonly assignments: Readonly<Partial<Record<SlotName, RoleLockConfigV2>>>;
  readonly checkerCaps: CheckerCapsConfig;
  readonly earliestResetAt?: string;
  readonly reason?: string;
  readonly errorCode?: string;
}

export type T3ModelRoutingHealthErrorClass =
  | "quota_exhausted"
  | "rate_limited"
  | "auth_failed"
  | "provider_error"
  | "served_model_mismatch"
  | "served_model_uncataloged";

export type T3ModelRoutingHealthReport =
  | {
      readonly state: "measured";
      readonly window5h: { readonly remainingPercent: number; readonly resetsAt: string | null };
      readonly windowWeekly: { readonly remainingPercent: number; readonly resetsAt: string | null };
    }
  | {
      readonly state: "tripped";
      readonly errorClass: T3ModelRoutingHealthErrorClass;
      readonly until: string | null;
      readonly uncatalogedRawModelId?: string;
      readonly reason: string;
    }
  | {
      readonly state: "unknown";
    };

export interface T3ModelRoutingResolvedRouteAdmission {
  readonly grant: { readonly kind: "production" };
  readonly route: {
    readonly environmentId: string;
    readonly providerInstanceId: string;
    readonly model: string;
    readonly accountPoolId: string;
    readonly driverKind: string;
    readonly canonicalModel: string;
    readonly family: string;
    readonly attestation: "attested" | "unattested";
    readonly access: ReadonlyArray<SlotAccess>;
    readonly structuredOutput: boolean;
  };
  readonly options: Readonly<Record<string, string | boolean>>;
  readonly requestedAccess: SlotAccess;
  readonly requiresEvals: ReadonlyArray<string>;
  readonly policyDigest?: string;
}

export interface T3ValidateAssignmentEntry {
  readonly slot: SlotName;
  readonly candidate: T3ModelRoutingCandidateRef;
}

export interface T3ValidateAssignmentRequest {
  readonly environmentId?: string;
  readonly slots: ReadonlyArray<T3ResolveSlotRequest>;
  readonly constraints?: ReadonlyArray<T3ResolveConstraint>;
  readonly historicalFamilies?: ReadonlyArray<string>;
  readonly assignments: ReadonlyArray<T3ValidateAssignmentEntry>;
}

export interface T3AssignmentRefusal {
  readonly slot: SlotName;
  readonly code: string;
  readonly reason?: string;
  readonly earliestResetAt?: string;
}

export interface T3ValidateAssignmentReply {
  readonly ok: boolean;
  readonly snapshotId?: string;
  readonly refusals: ReadonlyArray<T3AssignmentRefusal>;
  readonly violations?: ReadonlyArray<string>;
  readonly earliestResetAt?: string;
}

export interface T3ReportRouteHealthRequest {
  readonly environmentId?: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly accountPoolId: string;
  readonly driverKind: string;
  readonly report: T3ModelRoutingHealthReport;
}

export interface T3ReportRouteHealthReply {
  readonly ok: boolean;
  readonly key?: string;
  readonly canonicalModel?: string;
  readonly tripped?: boolean;
  readonly earliestResetAt?: string;
}

// --- Boundary parsers (exported for contract testing against fixtures/t3/) ---

export function parseCapabilitiesReply(raw: unknown): OrchestratorCapabilities {
  if (!isRecord(raw) || !Array.isArray(raw.providers)) {
    throw new Error("orchestrator_capabilities returned no providers array.");
  }
  return raw as unknown as OrchestratorCapabilities;
}

export function parseProjectCreateReply(
  raw: unknown,
  fallback?: { readonly title?: string; readonly workspaceRoot?: string },
): CreatedT3Project {
  const obj = isRecord(raw) ? raw : {};
  const id = readTrimmed(obj.id);
  if (!id) throw new Error("t3_project_create returned no project id.");
  return omitUndefined({
    id,
    title: readString(obj.title) ?? fallback?.title ?? "",
    workspaceRoot: readString(obj.workspaceRoot) ?? fallback?.workspaceRoot,
  });
}

export function parseProjectDeleteReply(raw: unknown): T3ProjectDeleteReply {
  if (!isRecord(raw)) return {};
  return omitUndefined({
    id: readTrimmed(raw.id),
    deletedAt: raw.deletedAt === null ? null : readString(raw.deletedAt),
  });
}

export function parseProjectListPageReply(
  raw: unknown,
  opts?: { readonly strict?: boolean },
): T3ProjectListPage {
  const strict = opts?.strict === true;
  if (!isRecord(raw)) {
    if (strict) throw new Error("t3_project_list returned a non-object response.");
    return { projects: [], nextCursor: null, hasExplicitNextCursor: false, rawNextCursor: undefined };
  }
  if (!Array.isArray(raw.projects)) {
    if (strict) throw new Error("t3_project_list response missing 'projects' array.");
    return {
      projects: [],
      nextCursor: readInt(raw.nextCursor) ?? null,
      hasExplicitNextCursor: Object.prototype.hasOwnProperty.call(raw, "nextCursor"),
      rawNextCursor: raw.nextCursor,
    };
  }
  const projects: T3ListedProject[] = [];
  for (const proj of raw.projects) {
    if (!isRecord(proj)) {
      if (strict) throw new Error("t3_project_list returned a malformed project entry.");
      continue;
    }
    const id = readTrimmed(proj.id);
    if (!id) {
      if (strict) throw new Error("t3_project_list returned a project entry without a valid id.");
      continue;
    }
    projects.push(
      omitUndefined({
        id,
        title: readString(proj.title),
        workspaceRoot: readString(proj.workspaceRoot),
      }),
    );
  }
  const hasExplicitNextCursor = Object.prototype.hasOwnProperty.call(raw, "nextCursor");
  const nextCursor = readInt(raw.nextCursor) ?? null;
  return {
    projects,
    nextCursor,
    hasExplicitNextCursor,
    rawNextCursor: raw.nextCursor,
  };
}

export function parseThreadListPageReply(raw: unknown): T3ThreadListPage {
  if (!isRecord(raw) || !Array.isArray(raw.threads)) {
    return {
      hasThreadsArray: false,
      threads: [],
      nextCursor: undefined,
      rawNextCursor: isRecord(raw) ? raw.nextCursor : undefined,
    };
  }
  const threads: T3ListedThread[] = raw.threads.map((item) => {
    if (!isRecord(item)) return {};
    return omitUndefined({
      threadId: readTrimmed(item.threadId),
      id: readTrimmed(item.id),
      projectId: readTrimmed(item.projectId),
      status: readTrimmed(item.status),
      title: readString(item.title),
      link: readString(item.link),
      clientRequestId: readTrimmed(item.clientRequestId),
    });
  });
  const nextCursor = raw.nextCursor === null ? null : readInt(raw.nextCursor);
  return omitUndefined({
    hasThreadsArray: true,
    threads,
    nextCursor,
    rawNextCursor: raw.nextCursor,
    projectId: readTrimmed(raw.projectId),
    total: readInt(raw.total, 0),
  });
}

export function parseThreadLaunchReply(raw: unknown): T3ThreadLaunchReply {
  if (!isRecord(raw)) return {};
  return omitUndefined({
    threadId: readTrimmed(raw.threadId),
    runId: readTrimmed(raw.runId),
    status: readTrimmed(raw.status),
    projectId: readTrimmed(raw.projectId),
    link: readString(raw.link),
    deduplicated: readBool(raw.deduplicated),
  });
}

export function parseThreadSendReply(raw: unknown): T3ThreadSendReply {
  if (!isRecord(raw)) return {};
  return omitUndefined({
    threadId: readTrimmed(raw.threadId),
    runId: readTrimmed(raw.runId),
    status: readTrimmed(raw.status),
    messageId: readTrimmed(raw.messageId),
    delivery: readTrimmed(raw.delivery),
    link: readString(raw.link),
  });
}

export function parseThreadWaitReply(raw: unknown): T3ThreadWaitReply {
  const obj = isRecord(raw) ? raw : {};
  const pendingRequestCount = readInt(obj.pendingRequestCount, 1);
  const hasOutput = Object.prototype.hasOwnProperty.call(obj, "output");
  const base = omitUndefined({
    threadId: readTrimmed(obj.threadId),
    runId: readTrimmed(obj.runId),
    status: readTrimmed(obj.status),
    timedOut: obj.timedOut === true,
    pendingRequestCount,
  });
  return hasOutput ? { ...base, output: obj.output } : base;
}

export function parseThreadInterruptReply(raw: unknown): T3ThreadInterruptReply {
  if (!isRecord(raw)) return {};
  return omitUndefined({
    threadId: readTrimmed(raw.threadId),
    runId: readTrimmed(raw.runId),
    status: readTrimmed(raw.status),
  });
}

function parseThreadItem(raw: Record<string, unknown>): T3ThreadItem {
  return omitUndefined({
    itemId: readTrimmed(raw.itemId),
    id: readTrimmed(raw.id),
    runId: readTrimmed(raw.runId),
    clientRequestId: readTrimmed(raw.clientRequestId),
    position: readNumber(raw.position),
    kind: readTrimmed(raw.kind),
    type: readTrimmed(raw.type),
    itemType: readTrimmed(raw.itemType),
    role: readTrimmed(raw.role),
    author: readTrimmed(raw.author),
    status: readTrimmed(raw.status),
    title: readString(raw.title),
    toolName: readString(raw.toolName),
    summary: readTrimmed(raw.summary),
    command: readTrimmed(raw.command),
    detail: readTrimmed(raw.detail),
    message: readTrimmed(raw.message),
    text: readString(raw.text),
    textTruncated: readBool(raw.textTruncated),
    nextTextOffset: readNumber(raw.nextTextOffset),
    isError: readBool(raw.isError),
    requestId:
      readTrimmed(raw.requestId) ??
      readTrimmed(readRecord(raw.data)?.requestId) ??
      readTrimmed(readRecord(raw.input)?.requestId) ??
      readTrimmed(readRecord(raw.payload)?.requestId),
    questions: Array.isArray(raw.questions) ? raw.questions : undefined,
    raw,
  });
}

function parseThreadRunSummary(raw: Record<string, unknown>): T3ThreadRunSummary {
  return omitUndefined({
    runId: readTrimmed(raw.runId) ?? readTrimmed(raw.id),
    status: readTrimmed(raw.status),
    clientRequestId: readTrimmed(raw.clientRequestId),
    ordinal: readNumber(raw.ordinal),
    model: readTrimmed(raw.model),
    executedModel: readTrimmed(raw.executedModel),
    servedModel: readTrimmed(raw.servedModel),
  });
}

const TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "interrupted",
  "idle",
  "done",
  "settled",
  "result_available",
]);

const UNSETTLED_WORK_STATES = new Set([
  "working",
  "waiting_for_children",
  "running",
  "pending",
  "active",
  "unsettled",
  "queued",
  "starting",
  "preparing",
  "waiting",
]);

// Top-level `settled` is T3's UI thread-organization flag (default false on unorganized threads),
// so only explicit runtime settlement fields indicate live delegated/background work.
const FALSE_MEANS_UNSETTLED_KEYS = ["delegatedWorkSettled", "backgroundWorkSettled"] as const;
const NESTED_FALSE_MEANS_UNSETTLED_KEYS = ["settled", "isSettled"] as const;
const TRUE_MEANS_UNSETTLED_KEYS = [
  "hasActiveDelegatedWork",
  "hasPendingDelegatedWork",
  "hasDelegatedWork",
  "hasPendingBackgroundWork",
  "hasActiveBackgroundWork",
  "hasBackgroundWork",
  "backgroundWorkPending",
  "delegatedWorkPending",
  "hasPendingWork",
  "hasLiveChildWork",
  "hasActiveChildren",
  "hasRunningChildren",
] as const;
const NESTED_TRUE_MEANS_UNSETTLED_KEYS = ["pending", "active", "unsettled"] as const;
const POSITIVE_COUNT_MEANS_UNSETTLED_KEYS = [
  "pendingBackgroundTasks",
  "pendingBackgroundTaskCount",
  "pendingBackgroundWorkCount",
  "pendingBackgroundWork",
  "activeBackgroundTasks",
  "activeBackgroundTaskCount",
  "activeBackgroundWorkCount",
  "runningBackgroundTasks",
  "runningBackgroundTaskCount",
  "backgroundTaskCount",
  "backgroundWorkCount",
  "pendingDelegatedTasks",
  "pendingDelegatedTaskCount",
  "pendingDelegatedWorkCount",
  "activeDelegatedTasks",
  "activeDelegatedTaskCount",
  "activeDelegatedWorkCount",
  "delegatedTaskCount",
  "delegatedWorkCount",
  "activeChildCount",
  "activeChildTaskCount",
  "runningChildCount",
  "pendingChildCount",
  "liveChildCount",
  "activeSubagentCount",
  "runningSubagentCount",
  "pendingSubagentCount",
  "queuedRunCount",
  "queuedMessageCount",
  "pendingCompletionCount",
  "pendingCount",
  "activeCount",
] as const;
const ALWAYS_UNSETTLED_ARRAY_KEYS = [
  "pendingBackgroundTasks",
  "activeBackgroundTasks",
  "pendingBackgroundWork",
  "pendingDelegatedTasks",
  "activeDelegatedTasks",
  "activeChildren",
  "liveChildren",
  "runningChildren",
  "pendingTasks",
  "activeSubagents",
  "queuedRuns",
] as const;
const STATUS_FILTERED_ARRAY_KEYS = ["backgroundTasks", "backgroundWork", "delegatedTasks", "delegatedWork"] as const;
const NESTED_SETTLEMENT_OBJECT_KEYS = ["delegatedWork", "backgroundWork", "settlement"] as const;

function hasUnsettledInRecord(rec: Readonly<Record<string, unknown>>, depth = 0): boolean {
  if (depth > 2) return false;
  for (const key of FALSE_MEANS_UNSETTLED_KEYS) {
    if (rec[key] === false) return true;
  }
  for (const key of TRUE_MEANS_UNSETTLED_KEYS) {
    if (rec[key] === true) return true;
  }
  if (depth > 0) {
    for (const key of NESTED_FALSE_MEANS_UNSETTLED_KEYS) {
      if (rec[key] === false) return true;
    }
    for (const key of NESTED_TRUE_MEANS_UNSETTLED_KEYS) {
      if (rec[key] === true) return true;
    }
  }
  if (typeof rec.workState === "string" && UNSETTLED_WORK_STATES.has(rec.workState.trim().toLowerCase())) {
    return true;
  }
  for (const key of POSITIVE_COUNT_MEANS_UNSETTLED_KEYS) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return true;
  }
  for (const key of ALWAYS_UNSETTLED_ARRAY_KEYS) {
    const v = rec[key];
    if (Array.isArray(v) && v.length > 0) return true;
  }
  for (const key of STATUS_FILTERED_ARRAY_KEYS) {
    const v = rec[key];
    if (Array.isArray(v) && v.length > 0) {
      for (const entry of v) {
        if (!isRecord(entry)) return true;
        const status = entry.status;
        if (typeof status !== "string" || !TERMINAL_TASK_STATUSES.has(status.trim().toLowerCase())) {
          return true;
        }
      }
    }
  }
  for (const key of NESTED_SETTLEMENT_OBJECT_KEYS) {
    const nested = rec[key];
    if (isRecord(nested) && hasUnsettledInRecord(nested, depth + 1)) return true;
  }
  return false;
}

export function detectUnsettledWholeThreadWork(
  res: Readonly<Record<string, unknown>>,
  nestedThread?: Readonly<Record<string, unknown>>,
): boolean {
  if (hasUnsettledInRecord(res)) return true;
  if (nestedThread && hasUnsettledInRecord(nestedThread)) return true;
  for (const list of [res.recentRuns, res.runs]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isRecord(entry) && hasUnsettledInRecord(entry)) return true;
    }
  }
  return false;
}

export function parseThreadReadReply(raw: unknown): T3ThreadReadReply {
  const obj = isRecord(raw) ? raw : {};
  const nested = isRecord(obj.thread) ? obj.thread : undefined;
  const thread: T3ThreadSummary | undefined = nested
    ? omitUndefined({
        threadId: readTrimmed(nested.threadId),
        status: readTrimmed(nested.status),
        pendingRequestCount: readInt(nested.pendingRequestCount, 0),
        latestRunId: readTrimmed(nested.latestRunId),
        activeRunId: readTrimmed(nested.activeRunId),
        itemCount: readInt(nested.itemCount, 0),
        providerInstanceId: readTrimmed(nested.providerInstanceId),
        model: readTrimmed(nested.model),
        executedModel: readTrimmed(nested.executedModel),
        servedModel: readTrimmed(nested.servedModel),
        link: readString(nested.link),
      })
    : undefined;

  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items: T3ThreadItem[] = [];
  for (const entry of rawItems) {
    if (isRecord(entry)) items.push(parseThreadItem(entry));
  }
  const item = isRecord(obj.item) ? parseThreadItem(obj.item) : undefined;

  const rawRuns: unknown[] = [
    ...(Array.isArray(obj.recentRuns) ? obj.recentRuns : []),
    ...(Array.isArray(obj.runs) ? obj.runs : []),
  ];
  const recentRuns: T3ThreadRunSummary[] = [];
  for (const r of rawRuns) {
    if (isRecord(r)) recentRuns.push(parseThreadRunSummary(r));
  }

  const rawPending = readNumber(nested?.pendingRequestCount) ?? readNumber(obj.pendingRequestCount);
  const pendingRequestCount = readInt(rawPending, 1) ?? 0;

  let itemCount =
    readInt(nested?.itemCount, 0) ?? readInt(obj.itemCount, 0);
  if (itemCount === undefined && items.length > 0) {
    let maxPos = -1;
    for (const it of items) {
      if (it.position !== undefined && Number.isInteger(it.position) && it.position > maxPos) {
        maxPos = it.position;
      }
    }
    if (maxPos >= 0) itemCount = maxPos + 1;
  }

  return omitUndefined({
    thread,
    items,
    item,
    text: readString(obj.text),
    textTruncated: readBool(obj.textTruncated),
    nextTextOffset: readNumber(obj.nextTextOffset),
    recentRuns,
    hasMore: obj.hasMore === true,
    nextPosition: readInt(obj.nextPosition),
    earlierPosition: readInt(obj.earlierPosition),
    pendingRequestCount,
    threadStatus: thread?.status ?? readTrimmed(obj.status),
    latestRunId: thread?.latestRunId ?? readTrimmed(obj.latestRunId),
    activeRunId: thread?.activeRunId ?? readTrimmed(obj.activeRunId),
    itemCount,
    unsettled: detectUnsettledWholeThreadWork(obj, nested) ? true : undefined,
  });
}

export function parsePendingRequestListReply(raw: unknown): T3PendingRequestListReply {
  if (!isRecord(raw)) return { entries: [] };
  const entries: Array<string | Readonly<Record<string, unknown>>> = [];
  for (const key of ["requestIds", "requests", "pendingRequests", "items"] as const) {
    const arr = raw[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === "string" || isRecord(item)) {
        entries.push(item);
      }
    }
  }
  return { entries };
}

export function parsePendingRequestReadReply(raw: unknown): T3PendingRequestReadReply {
  const obj = isRecord(raw) ? raw : {};
  const request = isRecord(obj.request) ? obj.request : obj;
  return omitUndefined({
    request,
    requestId: readTrimmed(request.requestId) ?? readTrimmed(obj.requestId),
    questions: Array.isArray(request.questions) ? request.questions : undefined,
  });
}

const VALID_SLOT_SET = new Set<string>(GRAPH_SLOTS);

function parseResolvedRouteValue(raw: unknown): ResolvedRouteValue | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (isRecord(raw)) return raw;
  return undefined;
}

function parseRoleAssignmentV2(slot: SlotName, raw: unknown): RoleLockConfigV2 | undefined {
  if (!isRecord(raw)) return undefined;
  const candidate = isRecord(raw.candidate) ? raw.candidate : undefined;
  const provider =
    readTrimmed(raw.provider) ??
    readTrimmed(raw.providerInstanceId) ??
    readTrimmed(candidate?.providerInstanceId) ??
    readTrimmed(candidate?.provider);
  const model = readTrimmed(raw.model) ?? readTrimmed(candidate?.model);
  const canonicalModel =
    readTrimmed(raw.canonicalModel) ??
    readTrimmed(candidate?.canonicalModel) ??
    (provider && model ? `${provider}/${model}` : undefined);
  const family = readTrimmed(raw.family) ?? readTrimmed(candidate?.family);
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  const rawOptions = raw.options ?? candidate?.options;
  if (Array.isArray(rawOptions)) {
    for (const opt of rawOptions) {
      if (isRecord(opt)) {
        const id = readTrimmed(opt.id);
        if (id && (typeof opt.value === "string" || typeof opt.value === "boolean")) {
          options.push({ id, value: opt.value });
        }
      }
    }
  } else if (isRecord(rawOptions)) {
    for (const [id, value] of Object.entries(rawOptions)) {
      if (id.trim().length > 0 && (typeof value === "string" || typeof value === "boolean")) {
        options.push({ id: id.trim(), value });
      }
    }
  }

  let resolvedRoute = parseResolvedRouteValue(raw.resolvedRoute);
  if (resolvedRoute === undefined && candidate !== undefined && provider && model && canonicalModel && family) {
    const slotReq = SLOT_SPECS[slot].requiresEvals[0];
    const attestationRaw = readTrimmed(raw.attestation);
    const attestation: "attested" | "unattested" =
      attestationRaw === "unattested" ? "unattested" : "attested";
    const optionsRecord: Record<string, string | boolean> = {};
    for (const opt of options) {
      optionsRecord[opt.id] = opt.value;
    }
    const admission: T3ModelRoutingResolvedRouteAdmission = {
      grant: { kind: "production" },
      route: {
        environmentId: readTrimmed(candidate.environmentId) ?? "local",
        providerInstanceId: readTrimmed(candidate.providerInstanceId) ?? provider,
        model: readTrimmed(candidate.model) ?? model,
        accountPoolId: readTrimmed(candidate.accountPoolId) ?? "default",
        driverKind: readTrimmed(candidate.driverKind) ?? provider,
        canonicalModel: readTrimmed(candidate.canonicalModel) ?? canonicalModel,
        family,
        attestation,
        access: [slotReq.access],
        structuredOutput: false,
      },
      options: optionsRecord,
      requestedAccess: slotReq.access,
      requiresEvals: [...SLOT_EVAL_IDS[slot]],
    };
    resolvedRoute = admission as unknown as ResolvedRouteValue;
  }
  if (!provider || !model || !canonicalModel || !family || resolvedRoute === undefined) return undefined;
  const auxiliaryModels = Array.isArray(raw.auxiliaryModels)
    ? raw.auxiliaryModels
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim())
    : undefined;

  const defaults = SLOT_SPECS[slot].defaults;
  const timeoutMs = readInt(raw.timeoutMs, 1) ?? defaults.timeoutMs;
  const maxRounds = readInt(raw.maxRounds, 1) ?? defaults.maxRounds;
  const softCapRatioRaw = readNumber(raw.softCapRatio);
  const softCapRatio =
    softCapRatioRaw !== undefined && softCapRatioRaw > 0 && softCapRatioRaw < 1
      ? softCapRatioRaw
      : defaults.softCapRatio ?? DEFAULT_SOFT_CAP_RATIO;
  const softCapMaxMs = readInt(raw.softCapMaxMs, 1) ?? defaults.softCapMaxMs ?? DEFAULT_SOFT_CAP_MAX_MS;

  return {
    provider,
    model,
    canonicalModel,
    family,
    ...(options.length > 0 ? { options } : {}),
    resolvedRoute,
    ...(auxiliaryModels && auxiliaryModels.length > 0 ? { auxiliaryModels } : {}),
    timeoutMs,
    maxRounds,
    softCapRatio,
    softCapMaxMs,
  };
}

export function parseResolveModelsReply(raw: unknown): T3ResolveModelsReply {
  if (!isRecord(raw)) {
    throw new Error("t3_resolve_models returned a non-object response.");
  }
  const snapshotId = readTrimmed(raw.snapshotId) ?? "";
  const rawStatus = readTrimmed(raw.status);
  const rawErrorCode = readTrimmed(raw.errorCode) ?? readTrimmed(raw.code);
  const explicitOk = readBool(raw.ok);
  const assignments: Partial<Record<SlotName, RoleLockConfigV2>> = {};
  if (Array.isArray(raw.assignments)) {
    for (const item of raw.assignments) {
      if (!isRecord(item)) continue;
      const slotName = readTrimmed(item.slot);
      if (!slotName || !VALID_SLOT_SET.has(slotName)) continue;
      const slot = slotName as SlotName;
      const parsed = parseRoleAssignmentV2(slot, item);
      if (parsed) assignments[slot] = parsed;
    }
  } else {
    const rawAssignments = isRecord(raw.assignments)
      ? raw.assignments
      : isRecord(raw.roles)
        ? raw.roles
        : {};
    for (const [k, v] of Object.entries(rawAssignments)) {
      if (!VALID_SLOT_SET.has(k)) continue;
      const slot = k as SlotName;
      const parsed = parseRoleAssignmentV2(slot, v);
      if (parsed) assignments[slot] = parsed;
    }
  }
  const rawCaps = isRecord(raw.checkerCaps) ? raw.checkerCaps : {};
  const checkerCaps: CheckerCapsConfig = {
    noProgressTimeoutMs: readInt(rawCaps.noProgressTimeoutMs, 1) ?? DEFAULT_CHECKER_CAPS.noProgressTimeoutMs,
    wallTimeoutMs: readInt(rawCaps.wallTimeoutMs, 1) ?? DEFAULT_CHECKER_CAPS.wallTimeoutMs,
  };
  const earliestResetAt = readTrimmed(raw.earliestResetAt);
  const rawErrors = Array.isArray(raw.errors)
    ? raw.errors.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map((e) => e.trim())
    : [];
  const reason =
    readTrimmed(raw.reason) ??
    readTrimmed(raw.error) ??
    (rawErrors.length > 0 ? rawErrors.join("; ") : undefined);
  const isQuotaExhausted =
    rawStatus === "quota_exhausted" ||
    rawErrorCode === "quota_exhausted" ||
    rawErrorCode === "exhausted" ||
    (rawStatus === "infeasible" && earliestResetAt !== undefined);
  const ok =
    explicitOk !== undefined
      ? explicitOk
      : rawStatus === "ok" || (rawStatus === undefined && Object.keys(assignments).length > 0 && !isQuotaExhausted);
  const status: T3ResolveModelsReply["status"] = ok
    ? "ok"
    : isQuotaExhausted
      ? "quota_exhausted"
      : "unsatisfiable";

  return omitUndefined({
    ok,
    status,
    snapshotId,
    assignments,
    checkerCaps,
    earliestResetAt,
    reason,
    errorCode: rawErrorCode,
  });
}

function inferViolationRefusalCode(violation: string): string {
  const lower = violation.toLowerCase();
  if (/\bbanned\b/u.test(lower)) return "banned";
  if (/\bexhausted\b/u.test(lower)) return "exhausted";
  if (/\btripped\b/u.test(lower)) return "tripped";
  if (/\bunattested\b/u.test(lower)) return "unattested";
  if (/\beval_version_stale\b/u.test(lower)) return "eval_version_stale";
  if (/\bharness_profile_drift\b/u.test(lower)) return "harness_profile_drift";
  if (/\bsnapshot_drift\b/u.test(lower)) return "snapshot_drift";
  return "unavailable";
}

function extractViolationSlots(violation: string): ReadonlyArray<SlotName> {
  const found: SlotName[] = [];
  const pushIfValid = (candidate: string | undefined): void => {
    if (candidate && VALID_SLOT_SET.has(candidate) && !found.includes(candidate as SlotName)) {
      found.push(candidate as SlotName);
    }
  };
  const slotMatch = /\bSlot\s+([a-z0-9_]+)\b/iu.exec(violation);
  if (slotMatch) pushIfValid(slotMatch[1]);
  const constraintMatch = /\bbetween\s+([a-z0-9_]+)\s+and\s+([a-z0-9_]+)\b/iu.exec(violation);
  if (constraintMatch) {
    pushIfValid(constraintMatch[1]);
    pushIfValid(constraintMatch[2]);
  }
  return found;
}

export function parseValidateAssignmentReply(raw: unknown): T3ValidateAssignmentReply {
  if (!isRecord(raw)) {
    throw new Error("t3_validate_assignment returned a non-object response.");
  }
  const refusals: T3AssignmentRefusal[] = [];
  if (Array.isArray(raw.refusals)) {
    for (const item of raw.refusals) {
      if (!isRecord(item)) continue;
      const slotRaw = readTrimmed(item.slot);
      const code = readTrimmed(item.code) ?? readTrimmed(item.reasonCode);
      if (!slotRaw || !VALID_SLOT_SET.has(slotRaw) || !code) continue;
      refusals.push(
        omitUndefined({
          slot: slotRaw as SlotName,
          code,
          reason: readTrimmed(item.reason) ?? readTrimmed(item.message),
          earliestResetAt: readTrimmed(item.earliestResetAt) ?? readTrimmed(item.resetAt),
        }),
      );
    }
  }
  const violations: string[] = Array.isArray(raw.violations)
    ? raw.violations.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : [];
  if (refusals.length === 0 && violations.length > 0) {
    for (const violation of violations) {
      const code = inferViolationRefusalCode(violation);
      for (const slot of extractViolationSlots(violation)) {
        refusals.push({ slot, code, reason: violation });
      }
    }
  }
  const explicitOk = readBool(raw.ok) ?? readBool(raw.valid);
  const ok =
    explicitOk !== undefined
      ? explicitOk && refusals.length === 0 && violations.length === 0
      : refusals.length === 0 && violations.length === 0;
  return omitUndefined({
    ok,
    snapshotId: readTrimmed(raw.snapshotId),
    refusals,
    violations: violations.length > 0 ? violations : undefined,
    earliestResetAt: readTrimmed(raw.earliestResetAt),
  });
}

export function parseReportRouteHealthReply(raw: unknown): T3ReportRouteHealthReply {
  if (!isRecord(raw)) return { ok: true };
  const health = isRecord(raw.health) ? raw.health : undefined;
  const healthTier = readTrimmed(health?.tier);
  const tripped =
    readBool(raw.tripped) ??
    (healthTier !== undefined ? healthTier === "tripped" || health?.usable === false : undefined);
  const earliestResetAt = readTrimmed(raw.earliestResetAt) ?? readTrimmed(health?.recoversAt);
  return omitUndefined({
    ok: readBool(raw.ok) ?? true,
    key: readTrimmed(raw.key),
    canonicalModel: readTrimmed(raw.canonicalModel),
    tripped,
    earliestResetAt,
  });
}

// --- Typed T3Port interface and factory ---

export interface T3Port {
  capabilities(args?: { readonly search?: string }): Promise<OrchestratorCapabilities>;
  resolveModels(args: T3ResolveModelsRequest): Promise<T3ResolveModelsReply>;
  validateAssignment(args: T3ValidateAssignmentRequest): Promise<T3ValidateAssignmentReply>;
  reportRouteHealth(args: T3ReportRouteHealthRequest): Promise<T3ReportRouteHealthReply>;
  createProject(args: { readonly title: string; readonly workspaceRoot: string }): Promise<CreatedT3Project>;
  deleteProject(args: { readonly projectId: string; readonly force?: boolean }): Promise<T3ProjectDeleteReply>;
  listProjects(args?: { readonly cursor?: number; readonly limit?: number }, opts?: { readonly strict?: boolean }): Promise<T3ProjectListPage>;
  listThreads(args: {
    readonly projectId?: string;
    readonly cursor?: number;
    readonly limit?: number;
    readonly includeSubagents?: boolean;
  }): Promise<T3ThreadListPage>;
  launchThread(
    args: Record<string, unknown> & {
      readonly modelSelection?: ModelSelection;
      readonly resolvedRoute?: ResolvedRouteValue;
      readonly effectiveAccess?: "read_only" | "worktree_write";
    },
    hooks?: McpToolCallHooks,
  ): Promise<T3ThreadLaunchReply>;
  sendThread(
    args: {
      readonly threadId: string;
      readonly message: string;
      readonly mode?: "auto" | "queue" | "steer" | "restart";
      readonly clientRequestId?: string;
      readonly outputSchema?: Readonly<Record<string, unknown>>;
      readonly resolvedRoute?: ResolvedRouteValue;
    },
    hooks?: McpToolCallHooks,
  ): Promise<T3ThreadSendReply>;
  waitThread(
    args: {
      readonly threadId: string;
      readonly runId?: string;
      readonly untilOutput?: boolean;
      readonly timeoutMs?: number;
    },
    hooks?: McpToolCallHooks,
  ): Promise<T3ThreadWaitReply>;
  readThread(args: {
    readonly threadId: string;
    readonly view?: "messages" | "activity";
    readonly limit?: number;
    readonly maxCharsPerItem?: number;
    readonly itemId?: string;
    readonly textOffset?: number;
    readonly beforePosition?: number;
    readonly afterPosition?: number;
  }): Promise<T3ThreadReadReply>;
  interruptThread(args: {
    readonly threadId: string;
    readonly stop?: boolean;
    readonly reason?: string;
    readonly clientRequestId?: string;
  }): Promise<T3ThreadInterruptReply>;
  listPendingRequests(threadId: string): Promise<T3PendingRequestListReply>;
  readPendingRequest(threadId: string, requestId: string): Promise<T3PendingRequestReadReply>;
}

export function createT3Port(client: McpToolCaller): T3Port {
  return {
    async capabilities(args) {
      return parseCapabilitiesReply(await client.callTool("orchestrator_capabilities", args ?? {}));
    },
    async resolveModels(args) {
      return parseResolveModelsReply(await client.callTool("t3_resolve_models", omitUndefined({ ...args })));
    },
    async validateAssignment(args) {
      return parseValidateAssignmentReply(await client.callTool("t3_validate_assignment", omitUndefined({ ...args })));
    },
    async reportRouteHealth(args) {
      return parseReportRouteHealthReply(await client.callTool("t3_report_route_health", omitUndefined({ ...args })));
    },
    async createProject(args) {
      return parseProjectCreateReply(await client.callTool("t3_project_create", args), args);
    },
    async deleteProject(args) {
      return parseProjectDeleteReply(await client.callTool("t3_project_delete", args));
    },
    async listProjects(args, opts) {
      return parseProjectListPageReply(
        await client.callTool("t3_project_list", args ? omitUndefined({ ...args }) : {}),
        opts,
      );
    },
    async listThreads(args) {
      return parseThreadListPageReply(await client.callTool("t3_thread_list", omitUndefined({ ...args })));
    },
    async launchThread(args, hooks) {
      return parseThreadLaunchReply(await client.callTool("t3_thread_launch", args, hooks));
    },
    async sendThread(args, hooks) {
      return parseThreadSendReply(await client.callTool("t3_thread_send", omitUndefined({ ...args }), hooks));
    },
    async waitThread(args, hooks) {
      return parseThreadWaitReply(await client.callTool("t3_thread_wait", omitUndefined({ ...args }), hooks));
    },
    async readThread(args) {
      return parseThreadReadReply(await client.callTool("t3_thread_read", omitUndefined({ ...args })));
    },
    async interruptThread(args) {
      return parseThreadInterruptReply(await client.callTool("t3_thread_interrupt", omitUndefined({ ...args })));
    },
    async listPendingRequests(threadId) {
      return parsePendingRequestListReply(await client.callTool("t3_pending_request", { action: "list", threadId }));
    },
    async readPendingRequest(threadId, requestId) {
      return parsePendingRequestReadReply(
        await client.callTool("t3_pending_request", { action: "read", threadId, requestId }),
      );
    },
  };
}
