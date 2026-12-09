/**
 * Dynamic model routing runtime: Epoch 0 resolution, pre-dispatch validation &
 * reassignment (`assignment_epoch`), serialized parallel dispatch reservation &
 * epoch fencing (`dispatch_reserved`), route-health failover, and the crash-safe
 * isolated write attempt protocol (`attempt_prepared` -> `attempt_bound` ->
 * `attempt_verified` -> atomic CAS -> `attempt_accepted` / `attempt_quarantined`).
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord, omitUndefined } from "./codec.ts";
import {
  DISTINCT_FAMILY_EDGES,
  evaluateDistinctFamilyEdges,
  GRAPH_SLOTS,
  SLOT_EVAL_IDS,
  SLOT_SPECS,
  type SlotName,
} from "./graph.ts";
import {
  allHistoricalFamilies,
  appendJournalEvent,
  effectiveAssignment,
  effectiveLockForState,
  effectiveThread,
  isDynamicLock,
  type JournalStage,
  nonFinishedSlotsForState,
  type ReplayedRunState,
  replayJournal,
  replayJournalIfPresent,
  sha256Bytes,
  slotHistory,
  type WriteAttemptRecord,
} from "./journal.ts";
import {
  type LockFile,
  type LockFileV2,
  type ResolvedRouteValue,
  type RoleLockConfig,
  type RoleLockConfigV2,
  serializeLockSnapshot,
  validateLockFile,
} from "./lock.ts";
import { type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";
import {
  type McpToolCaller,
  McpToolError,
  type OrchestratorCapabilities,
  REPLACEABLE_VALIDATION_REFUSAL_CODES,
  reportRouteHealth,
  resolveModels,
  type RouteErrorClass,
  type T3ModelRoutingCandidateRef,
  type T3ModelRoutingHealthErrorClass,
  type T3ReportRouteHealthRequest,
  type T3ResolveConstraint,
  type T3ResolveModelsPin,
  type T3ResolveSlotRequest,
  type T3ValidateAssignmentEntry,
  validateAssignment,
} from "./t3.ts";
import { createT3Port } from "./t3_port.ts";

export {
  allHistoricalFamilies,
  effectiveAssignment,
  effectiveLockForState,
  effectiveThread,
  isDynamicLock,
  nonFinishedSlotsForState,
  slotHistory,
};

const REPLACEABLE_CODES = new Set<string>(REPLACEABLE_VALIDATION_REFUSAL_CODES);
const ZERO_OID = "0000000000000000000000000000000000000000";

export const DEFAULT_RATE_LIMIT_MAX_RETRIES = 2;
export const DEFAULT_RATE_LIMIT_BASE_BACKOFF_MS = 250;

export function isReplaceableRefusalCode(code: string): boolean {
  return REPLACEABLE_CODES.has(code);
}

export function buildResolveSlotRequests(opts?: {
  readonly slots?: ReadonlyArray<SlotName>;
  readonly pinned?: Readonly<Partial<Record<SlotName, T3ResolveModelsPin>>>;
}): ReadonlyArray<T3ResolveSlotRequest> {
  const targetSlots = opts?.slots ?? GRAPH_SLOTS;
  return targetSlots.map((slot) => {
    const req = SLOT_SPECS[slot].requiresEvals[0];
    const pin = opts?.pinned?.[slot];
    return omitUndefined({
      slot,
      access: req.access,
      structuredOutput: false,
      weight: req.usageWeight,
      requiresEvals: [...SLOT_EVAL_IDS[slot]],
      pinned: pin,
    });
  });
}

export function buildResolveConstraints(
  slots?: ReadonlyArray<SlotName>,
): ReadonlyArray<T3ResolveConstraint> {
  const slotSet = slots ? new Set<SlotName>(slots) : undefined;
  return DISTINCT_FAMILY_EDGES.filter(
    (e) => !slotSet || (slotSet.has(e.left) && slotSet.has(e.right)),
  ).map((e) => ({
    slots: [e.left, e.right] as const,
    kind: "different_family" as const,
  }));
}

export function flattenHistoricalFamilies(
  history: Readonly<Partial<Record<SlotName, ReadonlyArray<string>>>>,
): ReadonlyArray<string> {
  const families = new Set<string>();
  for (const list of Object.values(history)) {
    if (!list) continue;
    for (const family of list) {
      const trimmed = family.trim();
      if (trimmed.length > 0) families.add(trimmed);
    }
  }
  return [...families].sort();
}

function synthesizeSnapshotId(assignments: Readonly<Partial<Record<SlotName, RoleLockConfigV2>>>): string {
  const canonical = GRAPH_SLOTS.map((slot) => {
    const role = assignments[slot];
    return role
      ? [slot, role.provider, role.model, role.canonicalModel, role.family, resolvedRouteKey(role.resolvedRoute) ?? ""]
      : [slot, ""];
  });
  const digest = sha256Bytes(Buffer.from(JSON.stringify(canonical), "utf8")).slice(0, 16);
  return `mr-${digest}`;
}

export function resolvedRouteKey(route: ResolvedRouteValue | undefined): string | undefined {
  if (route === undefined) return undefined;
  if (typeof route === "string") return route;
  return JSON.stringify(route);
}

export class RouteFailoverStopError extends Error {
  readonly stopReason:
    | "quota_exhausted_resumable"
    | "model_unavailable"
    | "route_unsatisfiable"
    | "served_model_mismatch"
    | "served_model_uncataloged"
    | "auth_error";
  readonly slot?: SlotName;
  readonly earliestResetAt?: string;
  readonly question: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(init: {
    readonly stopReason: RouteFailoverStopError["stopReason"];
    readonly message: string;
    readonly question?: string;
    readonly slot?: SlotName;
    readonly earliestResetAt?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  }) {
    super(init.message);
    this.name = "RouteFailoverStopError";
    this.stopReason = init.stopReason;
    this.slot = init.slot;
    this.earliestResetAt = init.earliestResetAt;
    this.question =
      init.question ??
      (init.stopReason === "quota_exhausted_resumable"
        ? `Dynamic model routing parked due to quota exhaustion${init.earliestResetAt ? ` (earliestResetAt=${init.earliestResetAt})` : ""}: ${init.message} Resume with \`fullsend resume <run-id>\` once quota resets.`
        : `Dynamic model routing stopped (${init.stopReason}): ${init.message} Resume with \`fullsend resume <run-id>\`.`);
    this.details = init.details;
  }

  [TO_STOP_OUTCOME](stage: JournalStage, runId: string): StopOutcome {
    const question = this.question.replace("<run-id>", runId);
    return {
      stage,
      stopReason: this.stopReason,
      question,
      extra: omitUndefined({
        error: this.message,
        earliestResetAt: this.earliestResetAt,
        details: omitUndefined({
          ...(this.details ?? {}),
          slot: this.slot,
          earliestResetAt: this.earliestResetAt,
        }),
      }),
    };
  }
}

export class StaleEpochFenceError extends Error {
  readonly slot: SlotName;
  readonly expectedEpoch: number;
  readonly observedEpoch: number;

  constructor(slot: SlotName, expectedEpoch: number, observedEpoch: number) {
    super(
      `Stale parallel dispatch fenced for slot '${slot}': reserved at epoch ${expectedEpoch}, current epoch is ${observedEpoch}.`,
    );
    this.name = "StaleEpochFenceError";
    this.slot = slot;
    this.expectedEpoch = expectedEpoch;
    this.observedEpoch = observedEpoch;
  }
}

export class ServedModelVerificationError extends Error {
  readonly errorClass: "served_model_mismatch" | "served_model_uncataloged";
  readonly expectedModel: string;
  readonly observedModel: string;

  constructor(
    errorClass: "served_model_mismatch" | "served_model_uncataloged",
    expectedModel: string,
    observedModel: string,
    message?: string,
  ) {
    super(
      message ??
        (errorClass === "served_model_uncataloged"
          ? `Served model '${observedModel}' is not in the orchestrator catalog (expected '${expectedModel}').`
          : `Served model mismatch: expected '${expectedModel}', observed '${observedModel}'.`),
    );
    this.name = "ServedModelVerificationError";
    this.errorClass = errorClass;
    this.expectedModel = expectedModel;
    this.observedModel = observedModel;
  }
}

export interface ClassifiedRouteError {
  readonly errorClass: RouteErrorClass;
  readonly message: string;
  readonly resetAt?: string;
  readonly observedModel?: string;
}

/**
 * Classifies an MCP / provider error into one of the dynamic routing error classes,
 * or returns `undefined` for non-routing errors.
 */
export function classifyRouteError(err: unknown): ClassifiedRouteError | undefined {
  if (err instanceof ServedModelVerificationError) {
    return {
      errorClass: err.errorClass,
      message: err.message,
      observedModel: err.observedModel,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const details = err instanceof McpToolError && isRecord(err.details) ? err.details : undefined;
  const rawCode =
    (typeof details?.errorClass === "string" ? details.errorClass : undefined) ??
    (typeof details?.code === "string" ? details.code : undefined) ??
    (typeof details?.errorCode === "string" ? details.errorCode : undefined) ??
    (err instanceof McpToolError && typeof err.code === "string" ? err.code : undefined) ??
    "";
  const code = rawCode.trim().toLowerCase();
  const resetAt =
    (typeof details?.earliestResetAt === "string" && details.earliestResetAt.trim()) ||
    (typeof details?.resetAt === "string" && details.resetAt.trim()) ||
    undefined;
  const observedModel =
    (typeof details?.observedModel === "string" && details.observedModel.trim()) ||
    (typeof details?.servedModel === "string" && details.servedModel.trim()) ||
    undefined;

  if (code === "served_model_uncataloged" || /served_model_uncataloged/iu.test(message)) {
    return omitUndefined({ errorClass: "served_model_uncataloged" as const, message, observedModel });
  }
  if (code === "served_model_mismatch" || /served_model_mismatch/iu.test(message)) {
    return omitUndefined({ errorClass: "served_model_mismatch" as const, message, observedModel });
  }
  if (
    code === "auth_error" ||
    code === "authentication_error" ||
    code === "invalid_api_key" ||
    /\bauth_error\b|invalid[ _]api[ _]key|authentication failed|unauthorized provider/iu.test(message)
  ) {
    return { errorClass: "auth_error", message };
  }
  if (
    code === "quota_exhausted" ||
    code === "insufficient_quota" ||
    /\bquota_exhausted\b|quota exhausted|insufficient_quota|usage limit reached|out of quota/iu.test(message)
  ) {
    return omitUndefined({ errorClass: "quota_exhausted" as const, message, resetAt });
  }
  if (
    code === "transient_rate_limit" ||
    code === "rate_limited" ||
    code === "rate_limit_exceeded" ||
    /\btransient_rate_limit\b|rate[_ ]limit|too many requests|\b429\b/iu.test(message)
  ) {
    return omitUndefined({ errorClass: "transient_rate_limit" as const, message, resetAt });
  }
  if (
    code === "model_unavailable" ||
    code === "route_unavailable" ||
    code === "service_unavailable" ||
    /\bmodel_unavailable\b|model is unavailable|route unavailable/iu.test(message)
  ) {
    return { errorClass: "model_unavailable", message };
  }
  return undefined;
}

/**
 * Calls `t3_resolve_models` and validates the resulting Lock v2 Epoch 0 snapshot.
 */
export async function resolveInitialEpoch0Lock(client: McpToolCaller): Promise<{
  readonly lock: LockFileV2;
  readonly lockBytes: Buffer;
  readonly snapshotId: string;
}> {
  const reply = await resolveModels(client, {
    slots: buildResolveSlotRequests(),
    constraints: buildResolveConstraints(),
  });
  if (!reply.ok) {
    if (reply.status === "quota_exhausted") {
      throw new RouteFailoverStopError({
        stopReason: "quota_exhausted_resumable",
        message: reply.reason ?? "All candidate model routes are quota-exhausted during initial resolution.",
        earliestResetAt: reply.earliestResetAt,
      });
    }
    throw new RouteFailoverStopError({
      stopReason: "route_unsatisfiable",
      message: reply.reason ?? "t3_resolve_models could not satisfy the slot constraint graph.",
    });
  }
  const snapshotId = reply.snapshotId || synthesizeSnapshotId(reply.assignments);
  const rawLock = {
    version: 2,
    snapshotId,
    checkerCaps: reply.checkerCaps,
    roles: reply.assignments,
  };
  const checked = validateLockFile(rawLock);
  if (!checked.ok || checked.lock.version !== 2) {
    const errs = checked.ok ? ["Expected Lock v2 snapshot."] : checked.errors;
    throw new Error(`t3_resolve_models returned invalid Lock v2 snapshot: ${errs.join("; ")}`);
  }
  const lockBytes = Buffer.from(serializeLockSnapshot(checked.lock), "utf8");
  return {
    lock: checked.lock,
    lockBytes,
    snapshotId: checked.lock.snapshotId,
  };
}

function optionsArrayToRecord(
  options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  if (!options) return out;
  for (const opt of options) {
    if (opt.id.trim().length > 0) out[opt.id.trim()] = opt.value;
  }
  return out;
}

function readExplicitEnvironmentId(role: RoleLockConfig): string | undefined {
  const v2 = "canonicalModel" in role ? role : undefined;
  const routeObj = v2 && isRecord(v2.resolvedRoute) ? v2.resolvedRoute : undefined;
  const innerRoute = routeObj && isRecord(routeObj.route) ? routeObj.route : routeObj;
  const raw = innerRoute?.environmentId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

export function toCandidateRef(role: RoleLockConfig): T3ModelRoutingCandidateRef {
  const v2 = "canonicalModel" in role ? role : undefined;
  const routeObj = v2 && isRecord(v2.resolvedRoute) ? v2.resolvedRoute : undefined;
  const innerRoute = routeObj && isRecord(routeObj.route) ? routeObj.route : routeObj;
  const readStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
  const rawOptions =
    routeObj && isRecord(routeObj.options)
      ? routeObj.options
      : innerRoute && isRecord(innerRoute.options)
        ? innerRoute.options
        : undefined;
  const options: Record<string, string | boolean> = {};
  if (rawOptions) {
    for (const [k, v] of Object.entries(rawOptions)) {
      if (k.trim().length > 0 && (typeof v === "string" || typeof v === "boolean")) {
        options[k.trim()] = v;
      }
    }
  } else {
    Object.assign(options, optionsArrayToRecord(role.options));
  }
  return {
    environmentId: readStr(innerRoute?.environmentId) ?? "local",
    providerInstanceId: readStr(innerRoute?.providerInstanceId) ?? role.provider,
    model: readStr(innerRoute?.model) ?? role.model,
    accountPoolId: readStr(innerRoute?.accountPoolId) ?? "default",
    driverKind: readStr(innerRoute?.driverKind) ?? role.provider,
    canonicalModel: readStr(innerRoute?.canonicalModel) ?? v2?.canonicalModel ?? role.model,
    options,
  };
}

function toRouteHealthErrorClass(errorClass: RouteErrorClass): T3ModelRoutingHealthErrorClass {
  switch (errorClass) {
    case "transient_rate_limit":
      return "rate_limited";
    case "quota_exhausted":
      return "quota_exhausted";
    case "model_unavailable":
      return "provider_error";
    case "auth_error":
      return "auth_failed";
    case "served_model_mismatch":
      return "served_model_mismatch";
    case "served_model_uncataloged":
      return "served_model_uncataloged";
  }
}

function normalizeStrictIsoOrNull(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function buildReportRouteHealthRequest(
  role: RoleLockConfig,
  detail: {
    readonly errorClass: RouteErrorClass;
    readonly reason: string;
    readonly resetAt?: string;
    readonly observedModel?: string;
  },
): T3ReportRouteHealthRequest {
  const candidate = toCandidateRef(role);
  const explicitEnvId = readExplicitEnvironmentId(role);
  const v19ErrorClass = toRouteHealthErrorClass(detail.errorClass);
  const uncatalogedRawModelId =
    v19ErrorClass === "served_model_uncataloged" && detail.observedModel?.trim()
      ? detail.observedModel.trim()
      : undefined;
  return omitUndefined({
    ...(explicitEnvId && explicitEnvId !== "local" ? { environmentId: explicitEnvId } : {}),
    providerInstanceId: candidate.providerInstanceId,
    model: candidate.model,
    accountPoolId: candidate.accountPoolId,
    driverKind: candidate.driverKind,
    report: omitUndefined({
      state: "tripped" as const,
      errorClass: v19ErrorClass,
      until: normalizeStrictIsoOrNull(detail.resetAt),
      uncatalogedRawModelId,
      reason: detail.reason,
    }),
  });
}

function toPinInput(role: RoleLockConfig, pinReason: string): T3ResolveModelsPin {
  return {
    state: pinReason === "finished" ? "finished" : "in_flight",
    candidate: toCandidateRef(role),
    family: role.family,
  };
}

/**
 * Validates `slots` against `t3_validate_assignment` for dynamic (Lock v2) runs.
 * On any replaceable refusal, calls `t3_resolve_models(mode: "resolve_remaining")`,
 * enforces the full distinct-family constraint graph against both current assignments
 * and historical families, and appends an `assignment_epoch` event to the journal.
 * Runs in the journal's reservation queue, so concurrent lanes each resolve against the state the last one committed.
 */
export function validateAndReassignSlots(params: ValidateAndReassignParams): Promise<{
  readonly lock: LockFile;
  readonly epoch: number;
  readonly reassigned: boolean;
}> {
  return serializeByJournal(params.journalPath, () => validateAndReassignSlotsInQueue(params));
}

interface ValidateAndReassignParams {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly journalPath: string;
  readonly client: McpToolCaller;
  readonly baseLock: LockFile;
  readonly slots: ReadonlyArray<SlotName>;
  readonly pinnedOverrides?: Readonly<Partial<Record<SlotName, { readonly role: RoleLockConfig; readonly pinReason: string }>>>;
  readonly excludeRoutes?: ReadonlyArray<string>;
  readonly forceReassignReason?: string;
}

/** Callers must already hold the journal's reservation queue. */
async function validateAndReassignSlotsInQueue(params: ValidateAndReassignParams): Promise<{
  readonly lock: LockFile;
  readonly epoch: number;
  readonly reassigned: boolean;
}> {
  if (!isDynamicLock(params.baseLock) || params.slots.length === 0) {
    const curState = replayJournalIfPresent(params.journalPath);
    return {
      lock: curState ? effectiveLockForState(params.baseLock, curState) : params.baseLock,
      epoch: curState?.routing?.currentEpoch ?? 0,
      reassigned: false,
    };
  }

  const state = replayJournalIfPresent(params.journalPath);
  const currentLock = state ? effectiveLockForState(params.baseLock, state) : params.baseLock;
  const currentEpoch = state?.routing?.currentEpoch ?? 0;
  const snapshotId = state?.routing?.snapshotId || params.baseLock.snapshotId;

  const historicalFamilies = state ? allHistoricalFamilies(state) : {};
  const flatHistoricalFamilies = flattenHistoricalFamilies(historicalFamilies);

  const assignmentsInput: T3ValidateAssignmentEntry[] = [];
  for (const slot of params.slots) {
    const role = state ? effectiveAssignment(state, slot, params.baseLock) : params.baseLock.roles[slot];
    if (role) assignmentsInput.push({ slot, candidate: toCandidateRef(role) });
  }

  let needsResolve = Boolean(params.forceReassignReason);
  let resolveReason = params.forceReassignReason;
  const refusedSlots = new Set<SlotName>(params.forceReassignReason ? params.slots : []);

  if (!needsResolve) {
    const validateConstraints = buildResolveConstraints(params.slots);
    const validated = await validateAssignment(params.client, {
      slots: buildResolveSlotRequests({ slots: params.slots }),
      ...(validateConstraints.length > 0 ? { constraints: validateConstraints } : {}),
      ...(flatHistoricalFamilies.length > 0 ? { historicalFamilies: flatHistoricalFamilies } : {}),
      assignments: assignmentsInput,
    });
    if (validated.ok) {
      return { lock: currentLock, epoch: currentEpoch, reassigned: false };
    }
    const nonReplaceable = validated.refusals.filter((r) => !isReplaceableRefusalCode(r.code));
    if (nonReplaceable.length > 0) {
      const first = nonReplaceable[0]!;
      throw new RouteFailoverStopError({
        stopReason: "route_unsatisfiable",
        slot: first.slot,
        earliestResetAt: first.earliestResetAt ?? validated.earliestResetAt,
        message: `Assignment validation refused slot '${first.slot}' with non-replaceable code '${first.code}'${first.reason ? `: ${first.reason}` : ""}.`,
        details: { refusals: validated.refusals, violations: validated.violations },
      });
    }
    needsResolve = true;
    for (const r of validated.refusals) refusedSlots.add(r.slot);
    if (refusedSlots.size === 0) {
      for (const slot of params.slots) refusedSlots.add(slot);
    }
    resolveReason =
      validated.refusals.length > 0
        ? validated.refusals.map((r) => `${r.slot}:${r.code}`).join(",")
        : validated.violations?.join("; ") || params.slots.map((s) => `${s}:unavailable`).join(",");
  }

  // Build pinned slots (all active non-refused slots + explicit in_flight pins) and historical families.
  const pinned: Partial<Record<SlotName, T3ResolveModelsPin>> = {};
  const pinnedSlots: SlotName[] = [];
  if (params.pinnedOverrides) {
    for (const [k, v] of Object.entries(params.pinnedOverrides)) {
      if (!v) continue;
      const slot = k as SlotName;
      if (refusedSlots.has(slot)) continue;
      pinned[slot] = toPinInput(v.role, v.pinReason);
      pinnedSlots.push(slot);
    }
  }
  // Pin any in-flight reservations from current epoch that are not being replaced.
  if (state?.routing?.reservations) {
    for (const res of Object.values(state.routing.reservations)) {
      if (res.epoch !== currentEpoch) continue;
      if (refusedSlots.has(res.slot) || pinned[res.slot]) continue;
      const assigned = effectiveAssignment(state, res.slot, params.baseLock);
      if (assigned) {
        pinned[res.slot] = toPinInput(assigned, res.pinReason);
        pinnedSlots.push(res.slot);
      }
    }
  }
  // Pin other healthy slots not in refusedSlots so stable slots stay pinned unless snapshot drifted.
  const isSnapshotDrift = resolveReason?.includes("snapshot_drift") ?? false;
  if (!isSnapshotDrift) {
    for (const slot of GRAPH_SLOTS) {
      if (refusedSlots.has(slot) || pinned[slot]) continue;
      const assigned = state ? effectiveAssignment(state, slot, params.baseLock) : params.baseLock.roles[slot];
      if (assigned) {
        pinned[slot] = toPinInput(assigned, "unchanged");
        pinnedSlots.push(slot);
      }
    }
  }

  const resolved = await resolveModels(params.client, {
    slots: buildResolveSlotRequests({ pinned }),
    constraints: buildResolveConstraints(),
    ...(flatHistoricalFamilies.length > 0 ? { historicalFamilies: flatHistoricalFamilies } : {}),
  });

  if (!resolved.ok) {
    if (resolved.status === "quota_exhausted") {
      throw new RouteFailoverStopError({
        stopReason: "quota_exhausted_resumable",
        slot: params.slots[0],
        earliestResetAt: resolved.earliestResetAt,
        message:
          resolved.reason ??
          `Quota exhausted while resolving replacement route(s) for ${[...refusedSlots].join(", ")}.`,
        details: { refusedSlots: [...refusedSlots], reason: resolveReason },
      });
    }
    throw new RouteFailoverStopError({
      stopReason: "route_unsatisfiable",
      slot: params.slots[0],
      earliestResetAt: resolved.earliestResetAt,
      message:
        resolved.reason ??
        `Router could not satisfy replacement constraints for ${[...refusedSlots].join(", ")}.`,
      details: { refusedSlots: [...refusedSlots], reason: resolveReason },
    });
  }

  // Merge returned assignments with existing assignments so all 8 slots stay defined, then verify the constraint graph!
  const mergedRoles = { ...currentLock.roles } as Record<SlotName, RoleLockConfigV2>;
  const reassignedSlots: SlotName[] = [];
  for (const slot of GRAPH_SLOTS) {
    const nextRole = resolved.assignments[slot];
    if (nextRole) {
      const prevRole = mergedRoles[slot];
      if (
        prevRole.provider !== nextRole.provider ||
        prevRole.model !== nextRole.model ||
        prevRole.family !== nextRole.family ||
        resolvedRouteKey(prevRole.resolvedRoute) !== resolvedRouteKey(nextRole.resolvedRoute)
      ) {
        reassignedSlots.push(slot);
      }
      mergedRoles[slot] = nextRole;
    }
  }

  const currentFamilies: Partial<Record<SlotName, string>> = {};
  for (const slot of GRAPH_SLOTS) {
    currentFamilies[slot] = mergedRoles[slot].family;
  }
  const violations = evaluateDistinctFamilyEdges({
    current: currentFamilies,
    history: historicalFamilies,
    edges: DISTINCT_FAMILY_EDGES,
  });
  if (violations.length > 0) {
    const v = violations[0]!;
    throw new RouteFailoverStopError({
      stopReason: "route_unsatisfiable",
      message: `Router reassignment violated distinct-family edge (${v.pair[0]}, ${v.pair[1]}) on family '${v.family}' (including historical provenance).`,
      details: { violations },
    });
  }

  const nextEpoch = currentEpoch + 1;
  const nextSnapshotId = resolved.snapshotId || snapshotId;
  appendJournalEvent(params.journalPath, {
    runId: params.runId,
    type: "assignment_epoch",
    stage: params.stage,
    transitionId: `${params.runId}:routing:epoch:${nextEpoch}`,
    payload: omitUndefined({
      epoch: nextEpoch,
      snapshotId: nextSnapshotId,
      mode: "resolve_remaining" as const,
      reason: resolveReason,
      assignments: mergedRoles,
      pinnedSlots: pinnedSlots.length > 0 ? pinnedSlots : undefined,
      reassignedSlots: reassignedSlots.length > 0 ? reassignedSlots : undefined,
    }),
  });

  const nextLock: LockFileV2 = {
    version: 2,
    snapshotId: nextSnapshotId,
    checkerCaps: params.baseLock.checkerCaps,
    roles: mergedRoles,
  };
  return {
    lock: nextLock,
    epoch: nextEpoch,
    reassigned: true,
  };
}

// Per-journal serialization queue so parallel dispatches never race reservations/epochs.
const reservationQueues = new Map<string, Promise<unknown>>();

async function serializeByJournal<T>(journalPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = reservationQueues.get(journalPath) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (reservationQueues.get(journalPath) === cleanup) reservationQueues.delete(journalPath);
    },
    () => {
      if (reservationQueues.get(journalPath) === cleanup) reservationQueues.delete(journalPath);
    },
  );
  reservationQueues.set(journalPath, cleanup);
  return next;
}

export interface ParallelSlotReservation {
  readonly reservationId: string;
  readonly epoch: number;
  readonly slot: SlotName;
  readonly clientRequestId: string;
  readonly role: RoleLockConfig;
  readonly lock: LockFile;
}

/**
 * Serializes parallel dispatches (e.g. `key_writer_a` + `key_writer_b` in split/key stages):
 * validates each slot sequentially while pinning earlier in-flight reservations with `pinReason: "in_flight"`,
 * enforces distinct-family independence across all reserved slots + history, and appends `dispatch_reserved`
 * fenced to the exact epoch.
 */
export async function reserveParallelDispatches(params: {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly journalPath: string;
  readonly client: McpToolCaller;
  readonly baseLock: LockFile;
  readonly entries: ReadonlyArray<{ readonly slot: SlotName; readonly clientRequestId: string }>;
}): Promise<{
  readonly epoch: number;
  readonly lock: LockFile;
  readonly reservations: Readonly<Record<string, ParallelSlotReservation>>;
}> {
  return serializeByJournal(params.journalPath, async () => {
    if (!isDynamicLock(params.baseLock)) {
      const reservations: Record<string, ParallelSlotReservation> = {};
      for (const entry of params.entries) {
        const role = effectiveAssignment(replayJournalIfPresent(params.journalPath) ?? ({} as ReplayedRunState), entry.slot, params.baseLock) ??
          params.baseLock.roles[entry.slot as keyof typeof params.baseLock.roles];
        if (!role) throw new Error(`Lock file missing role for slot '${entry.slot}'.`);
        reservations[entry.slot] = {
          reservationId: `${entry.clientRequestId}:e0`,
          epoch: 0,
          slot: entry.slot,
          clientRequestId: entry.clientRequestId,
          role,
          lock: params.baseLock,
        };
      }
      return { epoch: 0, lock: params.baseLock, reservations };
    }

    // Validate all slots in the parallel group together first so any reassignment resolves consistently at one epoch.
    let currentLock: LockFile = params.baseLock;
    let currentEpoch = replayJournalIfPresent(params.journalPath)?.routing?.currentEpoch ?? 0;

    const validated = await validateAndReassignSlotsInQueue({
      runId: params.runId,
      stage: params.stage,
      journalPath: params.journalPath,
      client: params.client,
      baseLock: params.baseLock,
      slots: params.entries.map((e) => e.slot),
    });
    currentLock = validated.lock;
    currentEpoch = validated.epoch;

    // Now reserve each slot sequentially, pinning each reserved slot as `in_flight` and checking family independence.
    const pinnedInFlight: Partial<Record<SlotName, { readonly role: RoleLockConfig; readonly pinReason: string }>> = {};
    const reservedFamilies: Partial<Record<SlotName, string>> = {};
    const reservations: Record<string, ParallelSlotReservation> = {};
    const latestState = replayJournalIfPresent(params.journalPath);
    const history = latestState ? allHistoricalFamilies(latestState) : {};

    for (const entry of params.entries) {
      // Re-validate this slot while pinning previously reserved siblings as `in_flight`.
      if (Object.keys(pinnedInFlight).length > 0) {
        const rechecked = await validateAndReassignSlotsInQueue({
          runId: params.runId,
          stage: params.stage,
          journalPath: params.journalPath,
          client: params.client,
          baseLock: params.baseLock,
          slots: [entry.slot],
          pinnedOverrides: pinnedInFlight,
        });
        currentLock = rechecked.lock;
        currentEpoch = rechecked.epoch;
      }

      const freshState = replayJournalIfPresent(params.journalPath);
      const role = freshState
        ? effectiveAssignment(freshState, entry.slot, params.baseLock)
        : (currentLock as LockFileV2).roles[entry.slot];
      if (!role) {
        throw new Error(`Dynamic lock missing assignment for slot '${entry.slot}'.`);
      }

      reservedFamilies[entry.slot] = role.family;
      const violations = evaluateDistinctFamilyEdges({
        current: reservedFamilies,
        history,
        edges: DISTINCT_FAMILY_EDGES,
      });
      if (violations.length > 0) {
        const v = violations[0]!;
        throw new RouteFailoverStopError({
          stopReason: "route_unsatisfiable",
          slot: entry.slot,
          message: `Parallel dispatch reservation violated distinct-family edge (${v.pair[0]}, ${v.pair[1]}) on family '${v.family}'.`,
          details: { violations },
        });
      }

      const reservationId = `${entry.clientRequestId}:e${currentEpoch}`;
      const v2 = "canonicalModel" in role ? role : undefined;
      appendJournalEvent(params.journalPath, {
        runId: params.runId,
        type: "dispatch_reserved",
        stage: params.stage,
        transitionId: `${params.runId}:routing:reserve:${entry.slot}:e${currentEpoch}`,
        payload: omitUndefined({
          reservationId,
          epoch: currentEpoch,
          slot: entry.slot,
          clientRequestId: entry.clientRequestId,
          pinReason: "in_flight" as const,
          family: role.family,
          provider: role.provider,
          model: role.model,
          canonicalModel: v2?.canonicalModel,
          resolvedRoute: v2?.resolvedRoute,
        }),
      });

      pinnedInFlight[entry.slot] = { role, pinReason: "in_flight" };
      reservations[entry.slot] = {
        reservationId,
        epoch: currentEpoch,
        slot: entry.slot,
        clientRequestId: entry.clientRequestId,
        role,
        lock: currentLock,
      };
    }

    return { epoch: currentEpoch, lock: currentLock, reservations };
  });
}

/**
 * Epoch fence called right before forwarding a dynamic launch:
 * ensures the journal epoch has not moved past `expectedEpoch` (so a stale parallel launch
 * can never execute under a superseded assignment and break family independence).
 */
export function assertReservationEpochFresh(
  journalPath: string,
  slot: SlotName,
  expectedEpoch: number,
): void {
  const state = replayJournalIfPresent(journalPath);
  const observedEpoch = state?.routing?.currentEpoch ?? 0;
  if (observedEpoch !== expectedEpoch) {
    throw new StaleEpochFenceError(slot, expectedEpoch, observedEpoch);
  }
}

/**
 * Checks whether an observed `executedModel` / `servedModel` matches the assigned slot config
 * and exists in the orchestrator capabilities catalog.
 */
export function checkServedModelConsistency(params: {
  readonly role: RoleLockConfig;
  readonly observedModel?: string;
  readonly capabilities?: OrchestratorCapabilities;
}): void {
  const observed = params.observedModel?.trim();
  if (!observed) return;
  const v2 = "canonicalModel" in params.role ? params.role : undefined;
  const allowed = new Set<string>([params.role.model]);
  if (v2?.canonicalModel) allowed.add(v2.canonicalModel);
  if (v2?.auxiliaryModels) {
    for (const aux of v2.auxiliaryModels) allowed.add(aux);
  }
  if (allowed.has(observed)) return;

  // Check if the observed model appears anywhere in the orchestrator catalog.
  if (params.capabilities) {
    const inCatalog = params.capabilities.providers.some((p) =>
      (p.models ?? []).some((m) => m.id === observed || `${p.providerInstanceId}/${m.id}` === observed),
    );
    if (!inCatalog) {
      throw new ServedModelVerificationError("served_model_uncataloged", params.role.model, observed);
    }
  }
  throw new ServedModelVerificationError("served_model_mismatch", params.role.model, observed);
}

/**
 * Executes a slot operation with dynamic routing failover:
 * - Pre-dispatch validation (`t3_validate_assignment` + `resolve_remaining` on replaceable refusals)
 * - `transient_rate_limit`: bounded exponential backoff -> escalate to `model_unavailable`
 * - `quota_exhausted`: `t3_report_route_health` + `resolve_remaining` -> park as `quota_exhausted_resumable` with `earliestResetAt`
 * - `served_model_mismatch` / `served_model_uncataloged` / `auth_error`: quarantine + report health + `resolve_remaining` or stop immediately
 */
export async function executeWithSlotFailover<T>(params: {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly journalPath: string;
  readonly client: McpToolCaller;
  readonly baseLock: LockFile;
  readonly slot: SlotName;
  readonly attemptIdForQuarantine?: () => string | undefined;
  readonly clientRequestId?: string;
  readonly maxFailovers?: number;
  readonly maxRateLimitRetries?: number;
  readonly rateLimitBackoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly skipInitialValidation?: boolean;
  readonly run: (ctx: {
    readonly lock: LockFile;
    readonly role: RoleLockConfig;
    readonly epoch: number;
    readonly reassigned: boolean;
    readonly rateLimitRetry?: boolean;
    readonly staleEpochRetry?: boolean;
  }) => Promise<T>;
}): Promise<T> {
  if (!isDynamicLock(params.baseLock)) {
    const state = replayJournalIfPresent(params.journalPath);
    const role = state ? effectiveAssignment(state, params.slot, params.baseLock) : undefined;
    if (!role) throw new Error(`Lock file missing role for slot '${params.slot}'.`);
    return params.run({ lock: params.baseLock, role, epoch: 0, reassigned: false });
  }

  const sleepFn = params.sleep ?? ((ms: number) => Bun.sleep(ms));
  const maxFailovers = params.maxFailovers ?? 3;
  const maxRateLimitRetries = params.maxRateLimitRetries ?? DEFAULT_RATE_LIMIT_MAX_RETRIES;
  const rateLimitBackoffMs = params.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BASE_BACKOFF_MS;
  const excludeRoutes: string[] = [];

  let currentLock: LockFile = params.baseLock;
  let currentEpoch = replayJournalIfPresent(params.journalPath)?.routing?.currentEpoch ?? 0;
  let reassigned = false;

  if (!params.skipInitialValidation) {
    const validated = await validateAndReassignSlots({
      runId: params.runId,
      stage: params.stage,
      journalPath: params.journalPath,
      client: params.client,
      baseLock: params.baseLock,
      slots: [params.slot],
    });
    currentLock = validated.lock;
    currentEpoch = validated.epoch;
    reassigned = validated.reassigned;
  } else {
    const curState = replayJournalIfPresent(params.journalPath);
    if (curState) currentLock = effectiveLockForState(params.baseLock, curState);
  }

  let failovers = 0;
  let rateLimitRetries = 0;
  let isRateLimitRetry = false;
  let isStaleEpochRetry = false;

  while (true) {
    const state = replayJournalIfPresent(params.journalPath);
    const role = (state ? effectiveAssignment(state, params.slot, params.baseLock) : undefined) ??
      (currentLock as LockFileV2).roles[params.slot];
    const v2 = "canonicalModel" in role ? role : undefined;

    try {
      return await params.run({
        lock: currentLock,
        role,
        epoch: currentEpoch,
        reassigned,
        rateLimitRetry: isRateLimitRetry,
        staleEpochRetry: isStaleEpochRetry,
      });
    } catch (err) {
      if (err instanceof RouteFailoverStopError) throw err;

      // Stale parallel epoch fence -> refresh assignment & retry under new epoch!
      if (err instanceof StaleEpochFenceError) {
        if (failovers >= maxFailovers) throw err;
        failovers += 1;
        const refreshed = await validateAndReassignSlots({
          runId: params.runId,
          stage: params.stage,
          journalPath: params.journalPath,
          client: params.client,
          baseLock: params.baseLock,
          slots: [params.slot],
        });
        currentLock = refreshed.lock;
        currentEpoch = refreshed.epoch;
        reassigned = true;
        isRateLimitRetry = false;
        isStaleEpochRetry = true;
        continue;
      }

      const classified = classifyRouteError(err);
      if (!classified) throw err;

      // 1. transient_rate_limit: bounded backoff -> escalate to model_unavailable
      if (classified.errorClass === "transient_rate_limit" && rateLimitRetries < maxRateLimitRetries) {
        rateLimitRetries += 1;
        await reportRouteHealth(
          params.client,
          buildReportRouteHealthRequest(role, {
            errorClass: "transient_rate_limit",
            reason: classified.message,
            resetAt: classified.resetAt,
          }),
        ).catch(() => {});
        await sleepFn(rateLimitBackoffMs * Math.pow(2, rateLimitRetries - 1));
        isRateLimitRetry = true;
        isStaleEpochRetry = false;
        continue;
      }

      const escalatedClass: RouteErrorClass =
        classified.errorClass === "transient_rate_limit" ? "model_unavailable" : classified.errorClass;
      rateLimitRetries = 0;

      // Quarantine attempt for served_model_mismatch, served_model_uncataloged, auth_error.
      if (
        escalatedClass === "served_model_mismatch" ||
        escalatedClass === "served_model_uncataloged" ||
        escalatedClass === "auth_error"
      ) {
        const qAttemptId = params.attemptIdForQuarantine?.() ?? `${params.slot}:e${currentEpoch}:q${failovers + 1}`;
        appendJournalEvent(params.journalPath, {
          runId: params.runId,
          type: "attempt_quarantined",
          stage: params.stage,
          transitionId: `${params.runId}:routing:quarantine:${qAttemptId}`,
          payload: omitUndefined({
            attemptId: qAttemptId,
            slot: params.slot,
            epoch: currentEpoch,
            clientRequestId: params.clientRequestId,
            reason: classified.message,
            errorClass: escalatedClass,
            servedModel: classified.observedModel,
            provider: role.provider,
            model: role.model,
            family: role.family,
          }),
        });
      }

      const routeKey = resolvedRouteKey(v2?.resolvedRoute);
      if (routeKey && !excludeRoutes.includes(routeKey)) excludeRoutes.push(routeKey);

      const healthReply = await reportRouteHealth(
        params.client,
        buildReportRouteHealthRequest(role, {
          errorClass: escalatedClass,
          reason: classified.message,
          resetAt: classified.resetAt,
          observedModel: classified.observedModel,
        }),
      ).catch(() => ({ ok: false, earliestResetAt: classified.resetAt }));

      const earliestResetAt = healthReply.earliestResetAt ?? classified.resetAt;

      if (failovers >= maxFailovers) {
        const stopReason: RouteFailoverStopError["stopReason"] =
          escalatedClass === "quota_exhausted"
            ? "quota_exhausted_resumable"
            : escalatedClass;
        throw new RouteFailoverStopError({
          stopReason,
          slot: params.slot,
          earliestResetAt,
          message: `Slot '${params.slot}' failed after ${failovers} failover(s) (${escalatedClass}): ${classified.message}`,
        });
      }

      failovers += 1;
      try {
        const reassignedRes = await validateAndReassignSlots({
          runId: params.runId,
          stage: params.stage,
          journalPath: params.journalPath,
          client: params.client,
          baseLock: params.baseLock,
          slots: [params.slot],
          excludeRoutes,
          forceReassignReason: `${params.slot}:${escalatedClass}`,
        });
        currentLock = reassignedRes.lock;
        currentEpoch = reassignedRes.epoch;
        reassigned = true;
        isRateLimitRetry = false;
        isStaleEpochRetry = false;
      } catch (reassignErr) {
        if (reassignErr instanceof RouteFailoverStopError) {
          if (escalatedClass === "quota_exhausted" && reassignErr.stopReason !== "quota_exhausted_resumable") {
            throw new RouteFailoverStopError({
              stopReason: "quota_exhausted_resumable",
              slot: params.slot,
              earliestResetAt: reassignErr.earliestResetAt ?? earliestResetAt,
              message: reassignErr.message,
            });
          }
          if (
            (escalatedClass === "served_model_mismatch" ||
              escalatedClass === "served_model_uncataloged" ||
              escalatedClass === "auth_error") &&
            reassignErr.stopReason === "route_unsatisfiable"
          ) {
            throw new RouteFailoverStopError({
              stopReason: escalatedClass,
              slot: params.slot,
              earliestResetAt: reassignErr.earliestResetAt ?? earliestResetAt,
              message: `${classified.message} (no replacement route available: ${reassignErr.message})`,
            });
          }
          throw reassignErr;
        }
        throw reassignErr;
      }
    }
  }
}

// --- Crash-safe isolated write attempt protocol & resume reconciliation ---

function runGit(args: ReadonlyArray<string>, cwd: string): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8").trim(),
    stderr: proc.stderr.toString("utf8").trim(),
  };
}

export function acceptedRefForBranch(branch: string): string {
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
}

export function removeWorktreeBestEffort(repoRoot: string, worktreePath: string | undefined): void {
  if (!worktreePath) return;
  runGit(["worktree", "remove", "--force", worktreePath], repoRoot);
  if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }
  runGit(["worktree", "prune"], repoRoot);
}

/**
 * Prepares an isolated git worktree for a dynamic write attempt (`builder` or `fix_builder`)
 * and appends `attempt_prepared` to the journal.
 */
export function prepareIsolatedWriteAttempt(params: {
  readonly runId: string;
  readonly runDir: string;
  readonly stage: JournalStage;
  readonly journalPath: string;
  readonly repoRoot: string;
  readonly attemptId: string;
  readonly slot: "builder" | "fix_builder";
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly baseHeadSha: string;
  readonly branch: string;
  readonly role: RoleLockConfig;
  readonly rehydrated?: boolean;
}): {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly acceptedRef: string;
} {
  const attemptsRoot = join(params.runDir, "write-attempts");
  mkdirSync(attemptsRoot, { recursive: true, mode: 0o700 });
  const safeId = params.attemptId.replace(/[^A-Za-z0-9._-]/gu, "_");
  const worktreePath = join(attemptsRoot, safeId);
  const acceptedRef = acceptedRefForBranch(params.branch);

  if (!existsSync(worktreePath)) {
    const added = runGit(["worktree", "add", "--detach", "--quiet", worktreePath, params.baseHeadSha], params.repoRoot);
    if (added.exitCode !== 0) {
      throw new Error(
        `Failed to create isolated write attempt worktree at '${worktreePath}' from ${params.baseHeadSha}: ${added.stderr}`,
      );
    }
  }

  const v2 = "canonicalModel" in params.role ? params.role : undefined;
  appendJournalEvent(params.journalPath, {
    runId: params.runId,
    type: "attempt_prepared",
    stage: params.stage,
    transitionId: `${params.runId}:attempt:${params.attemptId}:prepared`,
    payload: omitUndefined({
      attemptId: params.attemptId,
      slot: params.slot,
      epoch: params.epoch,
      clientRequestId: params.clientRequestId,
      baseHeadSha: params.baseHeadSha,
      acceptedRef,
      worktreePath,
      branch: params.branch,
      provider: params.role.provider,
      model: params.role.model,
      family: params.role.family,
      canonicalModel: v2?.canonicalModel,
      resolvedRoute: v2?.resolvedRoute,
      rehydrated: params.rehydrated,
    }),
  });

  return { attemptId: params.attemptId, worktreePath, acceptedRef };
}

export function bindWriteAttempt(params: {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly journalPath: string;
  readonly attemptId: string;
  readonly slot: "builder" | "fix_builder";
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly worktreePath?: string;
}): void {
  appendJournalEvent(params.journalPath, {
    runId: params.runId,
    type: "attempt_bound",
    stage: params.stage,
    transitionId: `${params.runId}:attempt:${params.attemptId}:bound`,
    payload: omitUndefined({
      attemptId: params.attemptId,
      slot: params.slot,
      epoch: params.epoch,
      clientRequestId: params.clientRequestId,
      threadId: params.threadId,
      threadRunId: params.threadRunId,
      worktreePath: params.worktreePath,
    }),
  });
}

/**
 * Inspects branch-scoped `bugfix-test` receipts in `<git-common-dir>/tstack-gate/<branch>/receipts.jsonl`
 * for `candidateHeadSha` and returns a validated proof summary when present.
 */
export function readValidatedBugfixTestProof(
  repoRoot: string,
  branch: string,
  candidateHeadSha: string,
): Readonly<Record<string, unknown>> | undefined {
  const common = runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoRoot);
  if (common.exitCode !== 0 || !common.stdout) return undefined;
  const receiptsFile = join(common.stdout, "tstack-gate", branch.replaceAll("/", "__"), "receipts.jsonl");
  if (!existsSync(receiptsFile)) return undefined;
  const rawLines = readFileSync(receiptsFile, "utf8").split(/\r?\n/u).filter((l) => l.trim().length > 0);
  const matchingTests: string[] = [];
  for (const line of rawLines) {
    try {
      const rec = JSON.parse(line) as Record<string, unknown>;
      if (rec.kind === "bugfix-test" && rec.head === candidateHeadSha && rec.ok === true) {
        if (typeof rec.test === "string" && rec.test.trim()) {
          matchingTests.push(rec.test.trim());
        }
      }
    } catch {
      return undefined;
    }
  }
  if (matchingTests.length === 0) return undefined;
  return {
    branch,
    headSha: candidateHeadSha,
    receiptsPath: receiptsFile,
    verifiedTests: matchingTests,
  };
}

/**
 * Turn Verification Gate: verifies clean worktree, commit advancement, served model (if available),
 * collects `requestEvidence` + branch-scoped `bugfix-test` proof, and appends `attempt_verified`.
 */
export async function verifyWriteAttempt(params: {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly journalPath: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly attemptId: string;
  readonly slot: "builder" | "fix_builder";
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly baseHeadSha: string;
  readonly candidateHeadSha: string;
  readonly acceptedRef: string;
  readonly branch: string;
  readonly role: RoleLockConfig;
  readonly client?: McpToolCaller;
  readonly capabilities?: OrchestratorCapabilities;
}): Promise<{
  readonly requestEvidence: Readonly<Record<string, unknown>>;
  readonly bugfixTestProof?: Readonly<Record<string, unknown>>;
  readonly servedModel?: string;
}> {
  let servedModel: string | undefined;
  if (params.client && params.threadId) {
    try {
      const read = await createT3Port(params.client).readThread({
        threadId: params.threadId,
        view: "messages",
        limit: 1,
      });
      const matchedRun = params.threadRunId
        ? read.recentRuns.find((r) => r.runId === params.threadRunId)
        : read.recentRuns.at(-1);
      servedModel =
        matchedRun?.servedModel ??
        matchedRun?.executedModel ??
        read.thread?.servedModel ??
        read.thread?.executedModel;
    } catch {
      // Best-effort read; served model check runs whenever T3 reports it.
    }
  }
  if (servedModel) {
    checkServedModelConsistency({
      role: params.role,
      observedModel: servedModel,
      capabilities: params.capabilities,
    });
  }

  const statusRes = runGit(["status", "--porcelain"], params.worktreePath);
  const worktreeClean = statusRes.exitCode === 0 && statusRes.stdout.length === 0;
  const changedRes = runGit(
    ["diff", "--name-only", params.baseHeadSha, params.candidateHeadSha],
    params.worktreePath,
  );
  const changedFiles =
    changedRes.exitCode === 0 && changedRes.stdout
      ? changedRes.stdout.split(/\r?\n/u).filter((s) => s.length > 0)
      : [];
  const countRes = runGit(
    ["rev-list", "--count", `${params.baseHeadSha}..${params.candidateHeadSha}`],
    params.worktreePath,
  );
  const commitCount = countRes.exitCode === 0 ? Number.parseInt(countRes.stdout, 10) || 0 : 0;

  const requestEvidence: Readonly<Record<string, unknown>> = omitUndefined({
    baseHeadSha: params.baseHeadSha,
    candidateHeadSha: params.candidateHeadSha,
    acceptedRef: params.acceptedRef,
    branch: params.branch,
    worktreeClean,
    changedFiles,
    commitCount,
    servedModel,
  });

  const bugfixTestProof = readValidatedBugfixTestProof(
    params.repoRoot,
    params.branch,
    params.candidateHeadSha,
  );

  const v2 = "canonicalModel" in params.role ? params.role : undefined;
  appendJournalEvent(params.journalPath, {
    runId: params.runId,
    type: "attempt_verified",
    stage: params.stage,
    transitionId: `${params.runId}:attempt:${params.attemptId}:verified`,
    payload: omitUndefined({
      attemptId: params.attemptId,
      slot: params.slot,
      epoch: params.epoch,
      clientRequestId: params.clientRequestId,
      threadId: params.threadId,
      baseHeadSha: params.baseHeadSha,
      candidateHeadSha: params.candidateHeadSha,
      acceptedRef: params.acceptedRef,
      branch: params.branch,
      requestEvidence,
      bugfixTestProof,
      servedModel,
      family: params.role.family,
      provider: params.role.provider,
      model: params.role.model,
      canonicalModel: v2?.canonicalModel,
    }),
  });

  return { requestEvidence, bugfixTestProof, servedModel };
}

/**
 * Atomic CAS promotion of a verified write attempt:
 * `git update-ref <acceptedRef> <candidateHeadSha> <expectedOldOid>` + sync `repoRoot` + `attempt_accepted`.
 * Idempotent on crash-resume: if `<acceptedRef>` is already at `<candidateHeadSha>`, syncs `repoRoot` and records `attempt_accepted`.
 */
export function promoteWriteAttemptCas(params: {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly journalPath: string;
  readonly repoRoot: string;
  readonly attemptId: string;
  readonly slot: "builder" | "fix_builder";
  readonly epoch: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
  readonly baseHeadSha: string;
  readonly candidateHeadSha: string;
  readonly acceptedRef: string;
  readonly branch: string;
  readonly worktreePath?: string;
  readonly provider: string;
  readonly model: string;
  readonly family: string;
  readonly canonicalModel?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
  readonly allowCreateRef?: boolean;
}): void {
  // Check current value of acceptedRef in repoRoot.
  const currentRef = runGit(["rev-parse", "--verify", params.acceptedRef], params.repoRoot);
  const currentOid = currentRef.exitCode === 0 ? currentRef.stdout : undefined;

  // Idempotent replay: already promoted to candidateHeadSha before crash.
  if (currentOid !== params.candidateHeadSha) {
    const expectedOldOid = currentOid === undefined && params.allowCreateRef ? ZERO_OID : params.baseHeadSha;
    const cas = runGit(
      ["update-ref", params.acceptedRef, params.candidateHeadSha, expectedOldOid],
      params.repoRoot,
    );
    if (cas.exitCode !== 0) {
      throw new Error(
        `Atomic CAS promotion failed for '${params.acceptedRef}' (${expectedOldOid} -> ${params.candidateHeadSha}): ${cas.stderr}`,
      );
    }
  }

  // Sync repoRoot cleanly to the accepted branch & candidateHeadSha.
  const branchShort = params.branch.replace(/^refs\/heads\//u, "");
  // Remove temporary worktree BEFORE checking out the branch in repoRoot (git refuses dual-branch checkout).
  removeWorktreeBestEffort(params.repoRoot, params.worktreePath);

  const curBranch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], params.repoRoot);
  if (curBranch.exitCode === 0 && curBranch.stdout === branchShort) {
    const reset = runGit(["reset", "--hard", params.candidateHeadSha], params.repoRoot);
    if (reset.exitCode !== 0) {
      throw new Error(`Failed to sync repoRoot '${params.repoRoot}' to ${params.candidateHeadSha}: ${reset.stderr}`);
    }
  } else {
    const checkout = runGit(["checkout", "--force", branchShort], params.repoRoot);
    if (checkout.exitCode !== 0) {
      throw new Error(`Failed to checkout promoted branch '${branchShort}' in '${params.repoRoot}': ${checkout.stderr}`);
    }
  }

  appendJournalEvent(params.journalPath, {
    runId: params.runId,
    type: "attempt_accepted",
    stage: params.stage,
    transitionId: `${params.runId}:attempt:${params.attemptId}:accepted`,
    payload: omitUndefined({
      attemptId: params.attemptId,
      slot: params.slot,
      epoch: params.epoch,
      clientRequestId: params.clientRequestId,
      threadId: params.threadId,
      baseHeadSha: params.baseHeadSha,
      candidateHeadSha: params.candidateHeadSha,
      acceptedRef: params.acceptedRef,
      branch: branchShort,
      family: params.family,
      provider: params.provider,
      model: params.model,
      canonicalModel: params.canonicalModel,
      resolvedRoute: params.resolvedRoute,
    }),
  });
}

/**
 * Resume reconciliation for dynamic write attempts:
 * 1. Idempotently completes any `attempt_verified` CAS promotion not yet followed by `attempt_accepted`.
 * 2. Recovers missing `threadId` for any `attempt_prepared` without `attempt_bound` via `t3_thread_list` matching `clientRequestId`.
 */
export async function reconcilePendingWriteAttempts(params: {
  readonly runId: string;
  readonly journalPath: string;
  readonly repoRoot: string;
  readonly projectId?: string;
  readonly client?: McpToolCaller;
}): Promise<{
  readonly promotedAttempts: ReadonlyArray<WriteAttemptRecord>;
  readonly recoveredBindings: ReadonlyArray<{ readonly attemptId: string; readonly threadId: string }>;
}> {
  const state = replayJournalIfPresent(params.journalPath);
  if (!state?.routing) return { promotedAttempts: [], recoveredBindings: [] };

  const promotedAttempts: WriteAttemptRecord[] = [];
  const recoveredBindings: Array<{ readonly attemptId: string; readonly threadId: string }> = [];

  for (const attempt of Object.values(state.routing.attempts)) {
    if (attempt.status === "verified" && attempt.candidateHeadSha && attempt.acceptedRef && attempt.branch) {
      promoteWriteAttemptCas({
        runId: params.runId,
        stage: attempt.slot === "builder" && !state.build ? "build" : "fix",
        journalPath: params.journalPath,
        repoRoot: params.repoRoot,
        attemptId: attempt.attemptId,
        slot: attempt.slot as "builder" | "fix_builder",
        epoch: attempt.epoch,
        clientRequestId: attempt.clientRequestId,
        threadId: attempt.threadId,
        baseHeadSha: attempt.baseHeadSha,
        candidateHeadSha: attempt.candidateHeadSha,
        acceptedRef: attempt.acceptedRef,
        branch: attempt.branch,
        worktreePath: attempt.worktreePath,
        provider: attempt.provider,
        model: attempt.model,
        family: attempt.family,
        canonicalModel: attempt.canonicalModel,
        resolvedRoute: attempt.resolvedRoute,
        allowCreateRef: !state.build,
      });
      promotedAttempts.push(attempt);
    } else if (attempt.status === "prepared" && !attempt.threadId && params.client && params.projectId) {
      // Recover missing threadId via t3_thread_list matching clientRequestId or attempt title.
      try {
        const port = createT3Port(params.client);
        let cursor: number | undefined;
        let foundThreadId: string | undefined;
        for (let page = 0; page < 10; page += 1) {
          const listed = await port.listThreads({ projectId: params.projectId, cursor, limit: 50 });
          const matched = listed.threads.find(
            (t) =>
              t.title?.includes(attempt.attemptId) ||
              t.title?.includes(attempt.clientRequestId) ||
              t.clientRequestId === attempt.clientRequestId,
          );
          if (matched?.threadId || matched?.id) {
            foundThreadId = matched.threadId ?? matched.id;
            break;
          }
          // Real T3 `t3_thread_list` omits `clientRequestId`; inspect recentRuns on candidate threads when title didn't match.
          for (const candidate of listed.threads) {
            const cidThreadId = candidate.threadId ?? candidate.id;
            if (!cidThreadId) continue;
            try {
              const read = await port.readThread({ threadId: cidThreadId, view: "messages", limit: 1 });
              if (read.recentRuns.some((r) => r.clientRequestId === attempt.clientRequestId)) {
                foundThreadId = cidThreadId;
                break;
              }
            } catch {
              // Ignore unreadable bystander thread.
            }
          }
          if (foundThreadId) break;
          if (listed.nextCursor === null || listed.nextCursor === undefined) break;
          cursor = listed.nextCursor;
        }
        if (foundThreadId) {
          bindWriteAttempt({
            runId: params.runId,
            stage: attempt.slot === "builder" && !state.build ? "build" : "fix",
            journalPath: params.journalPath,
            attemptId: attempt.attemptId,
            slot: attempt.slot as "builder" | "fix_builder",
            epoch: attempt.epoch,
            clientRequestId: attempt.clientRequestId,
            threadId: foundThreadId,
            worktreePath: attempt.worktreePath,
          });
          recoveredBindings.push({ attemptId: attempt.attemptId, threadId: foundThreadId });
        }
      } catch {
        // Best-effort recovery; if listing fails, normal dispatch path handles it.
      }
    }
  }

  return { promotedAttempts, recoveredBindings };
}

/**
 * Seeds a split child run's journal with the parent's `assignment_epoch` events
 * and accepted-attempt `historicalFamilies` (while keeping Epoch 0 `lock.json` byte-for-byte identical).
 */
export function seedChildRoutingFromParent(params: {
  readonly parentState: ReplayedRunState;
  readonly childRunId: string;
  readonly childJournalPath: string;
}): void {
  const childState = replayJournal(params.childJournalPath).state;
  const parentEpochs = params.parentState.routing?.epochs ?? [];
  const inheritedHistoricalFamilies = allHistoricalFamilies(params.parentState);
  const hasInheritedHistory = Object.keys(inheritedHistoricalFamilies).length > 0;

  // Idempotent: if child already has routing epochs seeded, don't duplicate.
  if ((childState.routing?.epochs.length ?? 0) > 0) return;

  if (parentEpochs.length > 0) {
    for (let i = 0; i < parentEpochs.length; i += 1) {
      const ep = parentEpochs[i]!;
      const isLast = i === parentEpochs.length - 1;
      appendJournalEvent(params.childJournalPath, {
        runId: params.childRunId,
        type: "assignment_epoch",
        stage: "preflight",
        transitionId: `${params.childRunId}:routing:seed-epoch:${ep.epoch}`,
        payload: omitUndefined({
          epoch: ep.epoch,
          snapshotId: ep.snapshotId,
          mode: ep.mode,
          reason: ep.reason ?? "inherited_from_split_parent",
          assignments: ep.assignments,
          pinnedSlots: ep.pinnedSlots,
          reassignedSlots: ep.reassignedSlots,
          ...(isLast && hasInheritedHistory ? { inheritedHistoricalFamilies } : {}),
        }),
      });
    }
  } else if (hasInheritedHistory) {
    // Parent ran at Epoch 0 but accumulated accepted-attempt historicalFamilies (e.g. split key_writers/arbiter).
    appendJournalEvent(params.childJournalPath, {
      runId: params.childRunId,
      type: "assignment_epoch",
      stage: "preflight",
      transitionId: `${params.childRunId}:routing:seed-history:0`,
      payload: {
        epoch: 0,
        snapshotId: params.parentState.routing?.snapshotId ?? "epoch-0",
        mode: "initial",
        reason: "inherited_historical_families_from_split_parent",
        assignments: {},
        inheritedHistoricalFamilies,
      },
    });
  }
}

export function ensureJournalDir(journalPath: string): void {
  mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
}
