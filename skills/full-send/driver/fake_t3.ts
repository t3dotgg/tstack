import { decodeTokenClaims, type OrchestratorCapabilities, type TokenClaims } from "./t3.ts";

export interface FakeActivityItem {
  readonly position: number;
  readonly visibility: "local" | "inherited" | "synthetic";
  readonly sourceThreadId: string;
  readonly itemId: string;
  readonly runId: string | null;
  readonly messageId: string | null;
  readonly createdBy: "user" | "agent" | "system" | null;
  readonly creationSource: "web" | "mobile" | "mcp" | "provider" | "server" | null;
  readonly type: string;
  readonly status: string;
  readonly title: string | null;
  readonly text: string;
  readonly updatedAt: string;
}

export interface FakePendingQuestionOption {
  readonly label: string;
  readonly description: string;
  readonly value: string;
}

export interface FakePendingQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<FakePendingQuestionOption>;
  readonly required: boolean;
}

export interface FakePendingRequestRecord {
  readonly requestId: string;
  readonly questions: ReadonlyArray<FakePendingQuestion>;
}

export interface FakeRunRecord {
  readonly runId: string;
  readonly ordinal: number;
  readonly clientRequestId?: string;
  status: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly executedModel: string | null;
  readonly requestedAt: string;
  readonly startedAt: string | null;
  completedAt: string | null;
}

export type FakeFaultMatcher = (args: Record<string, unknown>, thread?: FakeThreadRecord) => boolean;

export type FakeFault = (
  | { readonly kind: "http_error"; readonly status: number; readonly message?: string; remaining?: number }
  | { readonly kind: "rpc_error"; readonly code?: number; readonly message: string; remaining?: number }
  | { readonly kind: "tool_error"; readonly message: string; remaining?: number }
  | { readonly kind: "wait_timeout"; readonly threadStatus?: string; remaining?: number }
  | {
      readonly kind: "stalled_on_approval";
      readonly pendingRequestCount?: number;
      readonly threadStatus?: string;
      remaining?: number;
    }
  | { readonly kind: "invalid_output"; readonly output: unknown; readonly status?: string; remaining?: number }
  | { readonly kind: "drop_after_launch"; readonly status?: number; readonly message?: string; remaining?: number }
  | { readonly kind: "drop_after_send"; readonly status?: number; readonly message?: string; remaining?: number }
  | { readonly kind: "empty_launch_reply"; remaining?: number }
  | { readonly kind: "drop_after_create"; readonly status?: number; readonly message?: string; remaining?: number }
  | { readonly kind: "drop_after_delete"; readonly status?: number; readonly message?: string; remaining?: number }
  | {
      readonly kind: "activity_submissions";
      readonly submissions: ReadonlyArray<{
        readonly status: "completed" | "failed";
        readonly output: unknown;
        readonly toolOutput?: unknown;
        readonly omitToolOutput?: boolean;
        readonly runId?: string;
        readonly inputFirst?: boolean;
      }>;
      readonly extraPaddingItems?: number;
      readonly extraActivityItems?: ReadonlyArray<Record<string, unknown>>;
      readonly assistantMessage?: string;
      readonly clearOutput?: boolean;
      remaining?: number;
    }
  | { readonly kind: "delay"; readonly ms: number; remaining?: number }
  | {
      readonly kind: "on_call";
      readonly handler: (args: Record<string, unknown>, callIndex: number) => Promise<void> | void;
      remaining?: number;
    }
) & {
  readonly match?: FakeFaultMatcher;
};

export interface FakeToolCallRecord {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly ts: string;
}

export interface FakeThreadRecord {
  readonly threadId: string;
  runId: string | null;
  readonly title: string;
  readonly link: string;
  readonly projectId: string;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly runtimeMode: string;
  readonly interactionMode: string;
  readonly modelSelection?: Record<string, unknown>;
  readonly resolvedRoute?: unknown;
  readonly effectiveAccess?: string;
  readonly workspaceStrategy?: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly clientRequestId?: string;
  readonly messages: string[];
  readonly activityItems: FakeActivityItem[];
  readonly runs: FakeRunRecord[];
  readonly pendingRequests: FakePendingRequestRecord[];
  pendingRequestCount: number;
  status: string;
  transientStatus?: string;
  itemCountOverride?: number;
  archived?: boolean;
  settled?: boolean;
  delegatedWorkSettled?: boolean;
  pendingBackgroundTasks?: number;
  activeDelegatedTasks?: number;
  output: unknown;
  readonly createdAt: string;
  updatedAt: string;
}

export interface FakeProjectRecord {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot?: string;
  readonly repositoryIdentity?: Record<string, unknown> | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export type FakeOutputHandler = (args: Record<string, unknown>) => unknown;

export interface FakeT3Options {
  readonly token?: string;
  readonly tokenExpiresInMs?: number;
  readonly capabilities?: OrchestratorCapabilities;
  readonly defaultOutput?: unknown;
  readonly outputHandler?: FakeOutputHandler;
  /**
   * Answers the split stage's proposal and arbiter threads. Unset, every split proposal is one part,
   * so a run continues exactly as an unsplit run and `outputHandler` never sees split threads.
   */
  readonly splitOutputHandler?: FakeOutputHandler;
  readonly requireRegisteredProject?: boolean;
  readonly waitDelayMs?: number;
  readonly initialProjects?: ReadonlyArray<FakeProjectRecord>;
  readonly projectListPageSize?: number;
  readonly activityPageSize?: number;
  readonly activityMaxCharsPerItem?: number;
  readonly onInitializedNotification?: () => Promise<void> | void;
  readonly requireInitializedNotification?: boolean;
  readonly resolveModelsHandler?: (args: Record<string, unknown>) => Record<string, unknown>;
  readonly validateAssignmentHandler?: (args: Record<string, unknown>) => Record<string, unknown>;
  readonly reportRouteHealthHandler?: (args: Record<string, unknown>) => Record<string, unknown>;
  readonly executedModelForThread?: (args: Record<string, unknown>) => string | undefined;
  readonly exposeRunClientRequestId?: boolean;
}

const SPLIT_THREAD_TITLE_RE = /^fullsend-(?:key_writer_[ab]-key-writer-[ab]|arbiter-arbiter)-split-/u;

export const ONE_PART_SPLIT_PROPOSAL = {
  parts: [{ id: "P1", title: "Whole request", request: "Build the whole request as one part.", depends_on: [] }],
  decisions: [],
} as const;

export function isSplitThreadTitle(title: string): boolean {
  return SPLIT_THREAD_TITLE_RE.test(title);
}

const DEFAULT_CAPABILITIES_FEATURES = {
  appOwnedSubagents: true,
  asyncPolling: true,
  cancellation: true,
  batchThreadCreation: true,
  threadManagement: true,
  incrementalThreadRead: true,
  scheduledTasks: true,
  maxBatchThreads: 20,
} as const;

export const DEFAULT_FAKE_CAPABILITIES: OrchestratorCapabilities = {
  providers: [
    {
      providerInstanceId: "antigravity",
      driverKind: "antigravity",
      canRunChildTask: true,
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      canRunChildTask: true,
      models: [
        {
          id: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max"], default: "low" }],
        },
        {
          id: "gpt-6.1-sol",
          options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "low" }],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "claudeAgent",
      driverKind: "claudeAgent",
      canRunChildTask: true,
      models: [
        {
          id: "claude-fable-5-2",
          label: "Claude Fable 5.2",
          options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }],
        },
        {
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }],
        },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "grok",
      driverKind: "grok",
      canRunChildTask: false,
      models: [{ id: "grok-build", label: "Grok Build" }],
      constraints: ["Provider instance is disabled."],
    },
  ],
};

function formatCapabilitiesResponse(caps: OrchestratorCapabilities): Record<string, unknown> {
  const raw = caps as unknown as Record<string, unknown>;
  return {
    parentThreadId: raw.parentThreadId ?? null,
    inheritedProviderInstanceId: raw.inheritedProviderInstanceId ?? null,
    inheritedModel: raw.inheritedModel ?? null,
    inheritedOptions: Array.isArray(raw.inheritedOptions) ? raw.inheritedOptions : [],
    runtimeMode: typeof raw.runtimeMode === "string" ? raw.runtimeMode : "full-access",
    interactionMode: typeof raw.interactionMode === "string" ? raw.interactionMode : "default",
    providers: caps.providers.map((p) => {
      const pRaw = p as unknown as Record<string, unknown>;
      return {
        providerInstanceId: p.providerInstanceId,
        driverKind: p.driverKind ?? p.providerInstanceId,
        displayName: typeof pRaw.displayName === "string" ? pRaw.displayName : p.providerInstanceId,
        models: (p.models ?? []).map((m) => ({
          id: m.id,
          ...(m.label !== undefined ? { label: m.label } : {}),
          ...(m.options !== undefined ? { options: m.options } : {}),
        })),
        ...(typeof pRaw.omittedModels === "number" ? { omittedModels: pRaw.omittedModels } : {}),
        ...(Array.isArray(pRaw.runtimeModes) ? { runtimeModes: pRaw.runtimeModes } : {}),
        canRunChildTask: p.canRunChildTask ?? true,
        canRunCrossProviderChildTask:
          typeof pRaw.canRunCrossProviderChildTask === "boolean"
            ? pRaw.canRunCrossProviderChildTask
            : (p.canRunChildTask ?? true),
        constraints: [...(p.constraints ?? [])],
      };
    }),
    features:
      typeof raw.features === "object" && raw.features !== null && !Array.isArray(raw.features)
        ? raw.features
        : { ...DEFAULT_CAPABILITIES_FEATURES },
  };
}

function formatProjectResponse(proj: FakeProjectRecord, deletedAt: string | null = null): Record<string, unknown> {
  const nowIso = proj.createdAt ?? new Date().toISOString();
  const updatedIso = deletedAt ?? proj.updatedAt ?? nowIso;
  return {
    id: proj.id,
    title: proj.title,
    workspaceRoot: proj.workspaceRoot ?? "",
    repositoryIdentity: proj.repositoryIdentity ?? null,
    faviconPath: null,
    projectIcon: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: nowIso,
    updatedAt: updatedIso,
    deletedAt,
  };
}

function formatThreadLink(threadId: string): string {
  return `https://app.t3.codes/threads/fake-env-1/${encodeURIComponent(threadId)}`;
}

function normalizeModelSelectionResponse(raw: unknown): {
  readonly response: Record<string, unknown>;
  readonly providerInstanceId: string;
  readonly model: string;
} {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const instanceId =
      typeof obj.instanceId === "string" && obj.instanceId.trim()
        ? obj.instanceId.trim()
        : typeof obj.provider === "string" && obj.provider.trim()
          ? obj.provider.trim()
          : "codex";
    const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : "gpt-6.2-sol";
    const response: Record<string, unknown> = { instanceId, model };
    if (Array.isArray(obj.options) && obj.options.length > 0) {
      response.options = structuredClone(obj.options);
    }
    return { response, providerInstanceId: instanceId, model };
  }
  return {
    response: { instanceId: "codex", model: "gpt-6.2-sol" },
    providerInstanceId: "codex",
    model: "gpt-6.2-sol",
  };
}

export function makeFakeBearerToken(sid: string, expMs: number): string {
  const payload = Buffer.from(JSON.stringify({ sid, exp: expMs, iat: Date.now() })).toString("base64url");
  return `${payload}.fake_signature`;
}

const VALID_HEALTH_ERROR_CLASSES = new Set([
  "quota_exhausted",
  "rate_limited",
  "auth_failed",
  "provider_error",
  "served_model_mismatch",
  "served_model_uncataloged",
]);

function isValidModelRoutingCandidateRef(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const cand = raw as Record<string, unknown>;
  if (
    typeof cand.environmentId !== "string" ||
    cand.environmentId.length === 0 ||
    typeof cand.providerInstanceId !== "string" ||
    cand.providerInstanceId.length === 0 ||
    typeof cand.model !== "string" ||
    cand.model.length === 0 ||
    typeof cand.accountPoolId !== "string" ||
    cand.accountPoolId.length === 0 ||
    typeof cand.driverKind !== "string" ||
    cand.driverKind.length === 0 ||
    typeof cand.canonicalModel !== "string" ||
    cand.canonicalModel.length === 0 ||
    typeof cand.options !== "object" ||
    cand.options === null ||
    Array.isArray(cand.options)
  ) {
    return false;
  }
  for (const val of Object.values(cand.options as Record<string, unknown>)) {
    if (typeof val !== "string" && typeof val !== "boolean") return false;
  }
  return true;
}

function validateModelRoutingBaseArgs(toolName: string, args: Record<string, unknown>): string | null {
  if (!Array.isArray(args.slots) || args.slots.length === 0) {
    return `Invalid parameters for tool '${toolName}': 'slots' must be a non-empty array.`;
  }
  const slotNames = new Set<string>();
  for (const rawSlot of args.slots) {
    if (typeof rawSlot !== "object" || rawSlot === null || Array.isArray(rawSlot)) {
      return `Invalid parameters for tool '${toolName}': each slot entry must be an object.`;
    }
    const s = rawSlot as Record<string, unknown>;
    if (
      typeof s.slot !== "string" ||
      s.slot.length === 0 ||
      (s.access !== "read_only" && s.access !== "worktree_write") ||
      typeof s.structuredOutput !== "boolean" ||
      (s.weight !== "heavy" && s.weight !== "normal" && s.weight !== "conditional") ||
      !Array.isArray(s.requiresEvals) ||
      s.requiresEvals.length === 0 ||
      s.requiresEvals.some((e) => typeof e !== "string" || e.length === 0)
    ) {
      return `Invalid parameters for tool '${toolName}': slot '${String(s.slot ?? "")}' must provide slot, access, structuredOutput, weight, and non-empty string[] requiresEvals.`;
    }
    slotNames.add(s.slot);
    if (s.pinned !== undefined) {
      const pin = s.pinned as Record<string, unknown>;
      if (
        typeof pin !== "object" ||
        pin === null ||
        Array.isArray(pin) ||
        (pin.state !== "finished" && pin.state !== "in_flight") ||
        typeof pin.family !== "string" ||
        pin.family.length === 0 ||
        !isValidModelRoutingCandidateRef(pin.candidate)
      ) {
        return `Invalid parameters for tool '${toolName}': slot '${s.slot}' has malformed pinned entry.`;
      }
    }
  }
  if (args.constraints !== undefined) {
    if (
      !Array.isArray(args.constraints) ||
      args.constraints.some((c) => {
        if (typeof c !== "object" || c === null || Array.isArray(c)) return true;
        const rec = c as Record<string, unknown>;
        return (
          !Array.isArray(rec.slots) ||
          rec.slots.length !== 2 ||
          typeof rec.slots[0] !== "string" ||
          typeof rec.slots[1] !== "string" ||
          (rec.kind !== "different_family" && rec.kind !== "same_family")
        );
      })
    ) {
      return `Invalid parameters for tool '${toolName}': 'constraints' must be an array of { slots: [string, string], kind: 'different_family' | 'same_family' }.`;
    }
  }
  if (
    args.historicalFamilies !== undefined &&
    (!Array.isArray(args.historicalFamilies) ||
      args.historicalFamilies.some((f) => typeof f !== "string" || f.length === 0))
  ) {
    return `Invalid parameters for tool '${toolName}': 'historicalFamilies' must be an array of non-empty strings.`;
  }
  return null;
}

function validateModelRoutingHealthReport(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return "'report' must be an object.";
  }
  const report = raw as Record<string, unknown>;
  if (report.state === "unknown") return null;
  if (report.state === "tripped") {
    if (typeof report.errorClass !== "string" || !VALID_HEALTH_ERROR_CLASSES.has(report.errorClass)) {
      return `'report.errorClass' must be a valid ModelRoutingHealthErrorClass, got '${String(report.errorClass ?? "")}'.`;
    }
    if (report.until !== null && (typeof report.until !== "string" || report.until.length === 0)) {
      return "'report.until' must be null or an ISO-8601 datetime string.";
    }
    if (typeof report.reason !== "string") {
      return "'report.reason' must be a string.";
    }
    if (
      report.uncatalogedRawModelId !== undefined &&
      (typeof report.uncatalogedRawModelId !== "string" || report.uncatalogedRawModelId.length === 0)
    ) {
      return "'report.uncatalogedRawModelId' must be a non-empty string when provided.";
    }
    return null;
  }
  if (report.state === "measured") {
    for (const wKey of ["window5h", "windowWeekly"] as const) {
      const w = report[wKey];
      if (typeof w !== "object" || w === null || Array.isArray(w)) {
        return `'report.${wKey}' must be an object.`;
      }
      const rec = w as Record<string, unknown>;
      if (typeof rec.remainingPercent !== "number" || rec.remainingPercent < 0 || rec.remainingPercent > 100) {
        return `'report.${wKey}.remainingPercent' must be a number in [0, 100].`;
      }
      if (rec.resetsAt !== null && typeof rec.resetsAt !== "string") {
        return `'report.${wKey}.resetsAt' must be null or a string.`;
      }
    }
    return null;
  }
  return `'report.state' must be 'measured', 'tripped', or 'unknown'.`;
}

export interface FakeT3Server {
  readonly origin: string;
  readonly mcpUrl: string;
  readonly token: string;
  readonly claims: TokenClaims;
  readonly calls: ReadonlyArray<FakeToolCallRecord>;
  readonly launchedThreads: ReadonlyArray<FakeThreadRecord>;
  readonly projects: ReadonlyMap<string, FakeProjectRecord>;
  readonly createdProjects: ReadonlyArray<FakeProjectRecord>;
  readonly deletedProjectIds: ReadonlyArray<string>;
  readonly interruptedThreads: ReadonlyArray<{
    readonly threadId: string;
    readonly stop?: boolean;
    readonly reason?: string;
    readonly clientRequestId?: string;
  }>;
  readonly steeredMessages: ReadonlyArray<{
    readonly threadId: string;
    readonly message: string;
    readonly clientRequestId?: string;
  }>;
  readonly handshakeCounts: {
    readonly initialize: number;
    readonly initializedNotification: number;
    readonly uninitializedToolCalls: number;
  };
  setCapabilities(caps: OrchestratorCapabilities): void;
  setDefaultOutput(output: unknown): void;
  setOutputHandler(handler?: FakeOutputHandler): void;
  registerProject(project: FakeProjectRecord): void;
  setThreadState(
    threadId: string,
    patch: {
      readonly pendingRequestCount?: number;
      readonly pendingRequests?: ReadonlyArray<FakePendingRequestRecord>;
      readonly activityItems?: ReadonlyArray<{
        readonly type: string;
        readonly status: string;
        readonly title?: string | null;
        readonly text: string;
        readonly messageId?: string | null;
        readonly createdBy?: "user" | "agent" | "system" | null;
        readonly creationSource?: "web" | "mobile" | "mcp" | "provider" | "server" | null;
      }>;
      readonly status?: string;
      readonly itemCount?: number;
      readonly archived?: boolean;
      readonly settled?: boolean;
      readonly delegatedWorkSettled?: boolean;
      readonly pendingBackgroundTasks?: number;
      readonly activeDelegatedTasks?: number;
      readonly output?: unknown;
    },
  ): void;
  appendActivityItem(threadId: string, item: Record<string, unknown>): void;
  injectFault(toolName: string, fault: FakeFault): void;
  clearFaults(): void;
  stop(): void;
}

export function startFakeT3Server(opts: FakeT3Options = {}): FakeT3Server {
  const token =
    opts.token ?? makeFakeBearerToken("fake-t3-sid", Date.now() + (opts.tokenExpiresInMs ?? 14 * 86_400_000));
  const claims = decodeTokenClaims(token);

  let capabilities: OrchestratorCapabilities = structuredClone(opts.capabilities ?? DEFAULT_FAKE_CAPABILITIES);
  let defaultOutput: unknown = opts.defaultOutput ?? { status: "ready" };
  let outputHandler: FakeOutputHandler | undefined = opts.outputHandler;
  const splitOutputFor = (args: Record<string, unknown>, title: string): unknown =>
    opts.splitOutputHandler ? opts.splitOutputHandler({ title, ...args }) : ONE_PART_SPLIT_PROPOSAL;
  const requireRegisteredProject = opts.requireRegisteredProject ?? false;
  const waitDelayMs = opts.waitDelayMs ?? 0;
  const projectListPageSize = opts.projectListPageSize ?? 50;
  const activityPageSize = opts.activityPageSize ?? 100;
  const activityMaxCharsPerItem = opts.activityMaxCharsPerItem ?? 20_000;

  const activeSessions = new Set<string>();
  const initializedSessions = new Set<string>();
  const handshakeCounts = {
    initialize: 0,
    initializedNotification: 0,
    uninitializedToolCalls: 0,
  };
  const calls: FakeToolCallRecord[] = [];
  const threads = new Map<string, FakeThreadRecord>();
  const threadsByClientRequestId = new Map<string, { rec: FakeThreadRecord; launchResponse: Record<string, unknown> }>();
  const sendsByClientRequestId = new Map<string, Record<string, unknown>>();
  const launchedThreads: FakeThreadRecord[] = [];
  const projects = new Map<string, FakeProjectRecord>();
  const createdProjects: FakeProjectRecord[] = [];
  const deletedProjectIds: string[] = [];
  const deletedProjectIdSet = new Set<string>();
  const interruptedThreads: Array<{
    readonly threadId: string;
    readonly stop?: boolean;
    readonly reason?: string;
    readonly clientRequestId?: string;
  }> = [];
  const steeredMessages: Array<{ readonly threadId: string; readonly message: string; readonly clientRequestId?: string }> = [];
  for (const proj of opts.initialProjects ?? []) {
    const nowIso = new Date().toISOString();
    projects.set(proj.id, { ...proj, createdAt: proj.createdAt ?? nowIso, updatedAt: proj.updatedAt ?? nowIso });
  }
  const faults = new Map<string, FakeFault[]>();

  let sessionSeq = 0;
  let threadSeq = 0;
  let runSeq = 0;
  let msgSeq = 0;
  let projectSeq = 0;

  function popFault(toolName: string, args: Record<string, unknown>): FakeFault | undefined {
    const queue = faults.get(toolName);
    if (!queue || queue.length === 0) return undefined;
    const thread = typeof args.threadId === "string" ? threads.get(args.threadId) : undefined;
    const idx = queue.findIndex((entry) => !entry.match || entry.match(args, thread));
    if (idx < 0) return undefined;
    const entry = queue[idx]!;
    if (entry.remaining !== undefined) {
      entry.remaining -= 1;
      if (entry.remaining <= 0) queue.splice(idx, 1);
    } else {
      queue.splice(idx, 1);
    }
    return entry;
  }

  function makeActivityItem(
    thread: { readonly threadId: string },
    init: {
      readonly position: number;
      readonly itemId: string;
      readonly runId: string | null;
      readonly messageId?: string | null;
      readonly createdBy?: "user" | "agent" | "system" | null;
      readonly creationSource?: "web" | "mobile" | "mcp" | "provider" | "server" | null;
      readonly type: string;
      readonly status: string;
      readonly title: string | null;
      readonly text: string;
      readonly updatedAt?: string;
    },
  ): FakeActivityItem {
    return {
      position: init.position,
      visibility: "local",
      sourceThreadId: thread.threadId,
      itemId: init.itemId,
      runId: init.runId,
      messageId: init.messageId ?? null,
      createdBy: init.createdBy ?? null,
      creationSource: init.creationSource ?? null,
      type: init.type,
      status: init.status,
      title: init.title,
      text: init.text,
      updatedAt: init.updatedAt ?? new Date().toISOString(),
    };
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") {
        return new Response("not found", { status: 404 });
      }
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return Response.json({ error: "invalid_mcp_credential" }, { status: 401 });
      }
      if (req.method === "DELETE") {
        const sid = req.headers.get("mcp-session-id") ?? "";
        if (!activeSessions.delete(sid)) return new Response(null, { status: 404 });
        return new Response(null, { status: 204 });
      }
      if (req.method !== "POST") {
        return new Response("method not allowed", { status: 405 });
      }

      const rpc = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
      if (rpc.method === "initialize") {
        handshakeCounts.initialize += 1;
        const sid = `fake-mcp-sess-${++sessionSeq}`;
        activeSessions.add(sid);
        return Response.json(
          {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {
                logging: {},
                tools: { listChanged: true },
                completions: {},
              },
              serverInfo: { name: "fake-t3-mcp", version: "0.1.13" },
            },
          },
          { headers: { "mcp-session-id": sid } },
        );
      }
      if (rpc.method === "notifications/initialized") {
        handshakeCounts.initializedNotification += 1;
        const initSid = req.headers.get("mcp-session-id") ?? "";
        if (opts.onInitializedNotification) {
          await opts.onInitializedNotification();
        }
        if (initSid) initializedSessions.add(initSid);
        return new Response(null, { status: 202 });
      }

      const sid = req.headers.get("mcp-session-id") ?? "";
      if (!activeSessions.has(sid)) {
        return new Response("unknown mcp session", { status: 404 });
      }
      if (!initializedSessions.has(sid)) {
        handshakeCounts.uninitializedToolCalls += 1;
        if (opts.requireInitializedNotification) {
          return new Response("session not initialized", { status: 400 });
        }
      }
      if (rpc.method !== "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "method not found" } });
      }

      const toolName = String(rpc.params?.name ?? "");
      const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
      const callIndex = calls.push({ toolName, args: structuredClone(args), ts: new Date().toISOString() });

      const fault = popFault(toolName, args);
      if (fault) {
        if (fault.kind === "delay") {
          await Bun.sleep(fault.ms);
        } else if (fault.kind === "on_call") {
          await fault.handler(args, callIndex);
        } else if (fault.kind === "http_error") {
          return new Response(fault.message ?? `injected HTTP ${fault.status}`, { status: fault.status });
        } else if (fault.kind === "rpc_error") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: fault.code ?? -32000, message: fault.message },
          });
        } else if (fault.kind === "tool_error") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { isError: true, content: [{ type: "text", text: fault.message }] },
          });
        }
      }

      const ok = (structuredContent: Record<string, unknown>) =>
        Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(structuredContent) }],
            structuredContent,
            isError: false,
          },
        });

      const toolErr = (message: string) =>
        Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { isError: true, content: [{ type: "text", text: message }] },
        });

      switch (toolName) {
        case "orchestrator_capabilities":
          return ok(formatCapabilitiesResponse(capabilities));

        case "t3_thread_launch": {
          // Mirrors the recorded T3 schema (fixtures/t3/t3_thread_launch.json: message.maxLength 120000).
          if (typeof args.message === "string" && args.message.length > 120000) {
            return toolErr(
              `Invalid parameters for tool 't3_thread_launch': Expected a value with a length of at most 120000 at ["message"]`,
            );
          }
          const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
          if (!projectId) {
            return toolErr("t3_thread_launch requires projectId for external MCP clients.");
          }
          if (deletedProjectIdSet.has(projectId)) {
            return toolErr(`Project '${projectId}' was deleted.`);
          }
          if (requireRegisteredProject && !projects.has(projectId)) {
            return toolErr(`Unknown project '${projectId}'.`);
          }
          const clientRequestId =
            typeof args.clientRequestId === "string" && args.clientRequestId.trim()
              ? args.clientRequestId.trim()
              : undefined;
          if (clientRequestId) {
            const existing = threadsByClientRequestId.get(clientRequestId);
            if (existing) {
              if (existing.rec.projectId !== projectId) {
                return toolErr(
                  `clientRequestId '${clientRequestId}' is already bound to project '${existing.rec.projectId}', cannot replay with project '${projectId}'.`,
                );
              }
              return ok(structuredClone(existing.launchResponse));
            }
          }
          const nowIso = new Date().toISOString();
          const threadId = `fake-thread-${++threadSeq}`;
          const link = formatThreadLink(threadId);
          const title = typeof args.title === "string" ? args.title : threadId;
          const hasInitialMessage = typeof args.message === "string";
          const runId = hasInitialMessage ? `fake-run-${++runSeq}` : null;
          const normModel = normalizeModelSelectionResponse(args.modelSelection);
          const runtimeMode = typeof args.runtimeMode === "string" ? args.runtimeMode : "full-access";
          const interactionMode = typeof args.interactionMode === "string" ? args.interactionMode : "default";

          let computedOutput: unknown = null;
          const activityItems: FakeActivityItem[] = [];
          const runs: FakeRunRecord[] = [];

          if (hasInitialMessage && runId !== null) {
            computedOutput = isSplitThreadTitle(title)
              ? structuredClone(splitOutputFor(args, title))
              : outputHandler
                ? structuredClone(outputHandler(args))
                : structuredClone(defaultOutput);
            const executedModel = opts.executedModelForThread?.(args) ?? normModel.model;
            runs.push({
              runId,
              ordinal: 1,
              ...(opts.exposeRunClientRequestId && clientRequestId ? { clientRequestId } : {}),
              status: "completed",
              providerInstanceId: normModel.providerInstanceId,
              model: normModel.model,
              executedModel,
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
            });
            activityItems.push(
              makeActivityItem(
                { threadId },
                {
                  position: 0,
                  itemId: `${threadId}:msg:0`,
                  runId,
                  messageId: threadId,
                  createdBy: "agent",
                  creationSource: "mcp",
                  type: "user_message",
                  status: "completed",
                  title: null,
                  text: args.message as string,
                  updatedAt: nowIso,
                },
              ),
            );
            if (fault?.kind === "activity_submissions") {
              const padding = fault.extraPaddingItems ?? 0;
              for (let i = 0; i < fault.submissions.length; i++) {
                const sub = fault.submissions[i]!;
                if (i === 1 && padding > 0) {
                  for (let p = 0; p < padding; p++) {
                    const pos = activityItems.length;
                    activityItems.push(
                      makeActivityItem(
                        { threadId },
                        {
                          position: pos,
                          itemId: `${threadId}:pad:${pos}`,
                          runId,
                          messageId: `message:provider:fake-msg-${++msgSeq}`,
                          createdBy: "agent",
                          creationSource: "provider",
                          type: "assistant_message",
                          status: "completed",
                          title: null,
                          text: `padding ${p}`,
                          updatedAt: nowIso,
                        },
                      ),
                    );
                  }
                }
                const pos = activityItems.length;
                const subRunId = sub.runId ?? runId;
                const toolOutput: unknown =
                  sub.toolOutput !== undefined
                    ? typeof sub.toolOutput === "function"
                      ? (sub.toolOutput as (rid: string) => unknown)(subRunId)
                      : sub.toolOutput
                    : sub.status === "completed"
                      ? { runId: subRunId }
                      : { isError: true, error: "submission rejected" };
                const textObj: Record<string, unknown> = sub.inputFirst
                  ? {
                      input: { json: JSON.stringify(sub.output) },
                      toolName: "t3-code.t3_submit_output",
                    }
                  : {
                      toolName: "t3-code.t3_submit_output",
                      input: { json: JSON.stringify(sub.output) },
                    };
                if (!sub.omitToolOutput) {
                  textObj.output = toolOutput;
                }
                activityItems.push(
                  makeActivityItem(
                    { threadId },
                    {
                      position: pos,
                      itemId: `${threadId}:submit:${pos}`,
                      runId: subRunId,
                      type: "dynamic_tool",
                      status: sub.status,
                      title: null,
                      text: JSON.stringify(textObj, null, 2),
                      updatedAt: nowIso,
                    },
                  ),
                );
                const hasTopLevelError =
                  !sub.omitToolOutput &&
                  typeof toolOutput === "object" &&
                  toolOutput !== null &&
                  !Array.isArray(toolOutput) &&
                  (toolOutput as Record<string, unknown>).isError === true;
                const hasArrayError =
                  !sub.omitToolOutput &&
                  Array.isArray(toolOutput) &&
                  toolOutput.some(
                    (b) =>
                      typeof b === "object" &&
                      b !== null &&
                      ((b as Record<string, unknown>).isError === true ||
                        (typeof (b as Record<string, unknown>).text === "string" &&
                          /"isError"\s*:\s*true/u.test((b as Record<string, unknown>).text as string))),
                  );
                if (sub.status === "completed" && !hasTopLevelError && !hasArrayError) {
                  computedOutput = structuredClone(sub.output);
                }
              }
              if (fault.clearOutput) {
                computedOutput = null;
              }
              if (Array.isArray(fault.extraActivityItems)) {
                for (const rawExtra of fault.extraActivityItems) {
                  const pos = activityItems.length;
                  activityItems.push({
                    ...makeActivityItem(
                      { threadId },
                      {
                        position: pos,
                        itemId: typeof rawExtra.itemId === "string" ? rawExtra.itemId : `${threadId}:extra:${pos}`,
                        runId: typeof rawExtra.runId === "string" ? rawExtra.runId : runId,
                        type: typeof rawExtra.type === "string" ? rawExtra.type : "mcp_tool_call",
                        status: typeof rawExtra.status === "string" ? rawExtra.status : "completed",
                        title: typeof rawExtra.title === "string" ? rawExtra.title : null,
                        text: typeof rawExtra.text === "string" ? rawExtra.text : "",
                        updatedAt: nowIso,
                      },
                    ),
                    ...rawExtra,
                    position: pos,
                  } as FakeActivityItem);
                }
              }
              if (typeof fault.assistantMessage === "string" && fault.assistantMessage.length > 0) {
                const pos = activityItems.length;
                activityItems.push(
                  makeActivityItem(
                    { threadId },
                    {
                      position: pos,
                      itemId: `${threadId}:assistant:${pos}`,
                      runId,
                      messageId: `message:provider:fake-msg-${++msgSeq}`,
                      createdBy: "agent",
                      creationSource: "provider",
                      type: "assistant_message",
                      status: "completed",
                      title: null,
                      text: fault.assistantMessage,
                      updatedAt: nowIso,
                    },
                  ),
                );
              }
            } else {
              activityItems.push(
                makeActivityItem(
                  { threadId },
                  {
                    position: 1,
                    itemId: `${threadId}:submit:1`,
                    runId,
                    type: "dynamic_tool",
                    status: "completed",
                    title: null,
                    text: JSON.stringify(
                      {
                        toolName: "t3-code.t3_submit_output",
                        input: { json: JSON.stringify(computedOutput) },
                        output: { runId },
                      },
                      null,
                      2,
                    ),
                    updatedAt: nowIso,
                  },
                ),
              );
              activityItems.push(
                makeActivityItem(
                  { threadId },
                  {
                    position: 2,
                    itemId: `${threadId}:assistant:2`,
                    runId,
                    messageId: `message:provider:fake-msg-${++msgSeq}`,
                    createdBy: "agent",
                    creationSource: "provider",
                    type: "assistant_message",
                    status: "completed",
                    title: null,
                    text: "",
                    updatedAt: nowIso,
                  },
                ),
              );
            }
          }

          const rec: FakeThreadRecord = {
            threadId,
            runId,
            title,
            link,
            projectId,
            providerInstanceId: normModel.providerInstanceId,
            model: normModel.model,
            runtimeMode,
            interactionMode,
            modelSelection:
              typeof args.modelSelection === "object" && args.modelSelection !== null
                ? structuredClone(args.modelSelection as Record<string, unknown>)
                : undefined,
            resolvedRoute: args.resolvedRoute !== undefined ? structuredClone(args.resolvedRoute) : undefined,
            effectiveAccess: typeof args.effectiveAccess === "string" ? args.effectiveAccess : undefined,
            workspaceStrategy:
              typeof args.workspaceStrategy === "object" && args.workspaceStrategy !== null
                ? structuredClone(args.workspaceStrategy as Record<string, unknown>)
                : undefined,
            outputSchema:
              typeof args.outputSchema === "object" && args.outputSchema !== null
                ? structuredClone(args.outputSchema as Record<string, unknown>)
                : undefined,
            clientRequestId,
            messages: hasInitialMessage ? [args.message as string] : [],
            activityItems,
            runs,
            pendingRequests: [],
            pendingRequestCount: 0,
            status: hasInitialMessage ? "completed" : "idle",
            output: computedOutput,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          const launchResponse: Record<string, unknown> = {
            threadId,
            link,
            projectId,
            modelSelection: structuredClone(normModel.response),
            runId,
            status: hasInitialMessage ? "preparing" : null,
          };
          threads.set(threadId, rec);
          launchedThreads.push(rec);
          if (clientRequestId) threadsByClientRequestId.set(clientRequestId, { rec, launchResponse });
          if (fault?.kind === "drop_after_launch") {
            return new Response(fault.message ?? "dropped reply after launch accepted", {
              status: fault.status ?? 502,
            });
          }
          if (fault?.kind === "empty_launch_reply") {
            return ok({});
          }
          return ok(launchResponse);
        }

        case "t3_thread_send": {
          const threadId = String(args.threadId ?? "");
          const thread = threads.get(threadId);
          if (!thread) return toolErr(`Unknown thread '${threadId}'.`);
          const clientRequestId =
            typeof args.clientRequestId === "string" && args.clientRequestId.trim()
              ? args.clientRequestId.trim()
              : undefined;
          if (clientRequestId) {
            const prev = sendsByClientRequestId.get(clientRequestId);
            if (prev) return ok(structuredClone(prev));
          }
          const nowIso = new Date().toISOString();
          const msgText = typeof args.message === "string" ? args.message : "";
          if (typeof args.message === "string") thread.messages.push(args.message);
          if (args.mode === "steer") {
            // A steer joins the running turn: no new run, and the turn's state and output are
            // untouched (the fake models a model that ignores it; tests wrap the client to answer).
            steeredMessages.push({ threadId, message: msgText, clientRequestId });
            const steerReply = { threadId, runId: thread.runId, status: "steered" };
            if (clientRequestId) sendsByClientRequestId.set(clientRequestId, steerReply);
            return ok(structuredClone(steerReply));
          }
          const runId = `fake-run-${++runSeq}`;
          const messageId = `message:mcp:fake-client:thread-send:${clientRequestId ?? ++msgSeq}`;
          thread.runId = runId;
          thread.status = "completed";
          thread.updatedAt = nowIso;
          thread.runs.push({
            runId,
            ordinal: thread.runs.length + 1,
            ...(opts.exposeRunClientRequestId && clientRequestId ? { clientRequestId } : {}),
            status: "completed",
            providerInstanceId: thread.providerInstanceId,
            model: thread.model,
            executedModel: thread.model,
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
          });
          thread.activityItems.push(
            makeActivityItem(thread, {
              position: thread.activityItems.length,
              itemId: `${threadId}:msg:${thread.activityItems.length}`,
              runId,
              messageId,
              createdBy: "agent",
              creationSource: "mcp",
              type: "user_message",
              status: "completed",
              title: null,
              text: msgText,
              updatedAt: nowIso,
            }),
          );
          if (isSplitThreadTitle(thread.title)) {
            thread.output = structuredClone(splitOutputFor(args, thread.title));
          } else if (outputHandler) {
            const isCheckerThread = /^fullsend-(?:key_writer_[ab]|reviewer|integrity_judge|arbiter)-/u.test(thread.title);
            const handlerArgs = isCheckerThread ? { title: thread.title, ...args } : args;
            thread.output = structuredClone(outputHandler(handlerArgs));
          } else if (thread.output === null || thread.output === undefined) {
            thread.output = structuredClone(defaultOutput);
          }
          if (fault?.kind === "activity_submissions") {
            for (const sub of fault.submissions) {
              const pos = thread.activityItems.length;
              const subRunId = sub.runId ?? runId;
              const toolOutput: unknown =
                sub.toolOutput !== undefined
                  ? typeof sub.toolOutput === "function"
                    ? (sub.toolOutput as (rid: string) => unknown)(subRunId)
                    : sub.toolOutput
                  : sub.status === "completed"
                    ? { runId: subRunId }
                    : { isError: true, error: "submission rejected" };
              const textObj: Record<string, unknown> = {
                toolName: "t3-code.t3_submit_output",
                input: { json: JSON.stringify(sub.output) },
              };
              if (!sub.omitToolOutput) textObj.output = toolOutput;
              thread.activityItems.push(
                makeActivityItem(thread, {
                  position: pos,
                  itemId: `${threadId}:submit:${pos}`,
                  runId: subRunId,
                  type: "dynamic_tool",
                  status: sub.status,
                  title: null,
                  text: JSON.stringify(textObj, null, 2),
                  updatedAt: nowIso,
                }),
              );
              if (sub.status === "completed") {
                thread.output = structuredClone(sub.output);
              }
            }
            if (fault.clearOutput) {
              thread.output = null;
            }
            if (typeof fault.assistantMessage === "string" && fault.assistantMessage.length > 0) {
              const pos = thread.activityItems.length;
              thread.activityItems.push(
                makeActivityItem(thread, {
                  position: pos,
                  itemId: `${threadId}:assistant:${pos}`,
                  runId,
                  messageId: `message:provider:fake-msg-${++msgSeq}`,
                  createdBy: "agent",
                  creationSource: "provider",
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  text: fault.assistantMessage,
                  updatedAt: nowIso,
                }),
              );
            }
          } else {
            const pos = thread.activityItems.length;
            thread.activityItems.push(
              makeActivityItem(thread, {
                position: pos,
                itemId: `${threadId}:submit:${pos}`,
                runId,
                type: "dynamic_tool",
                status: "completed",
                title: null,
                text: JSON.stringify(
                  {
                    toolName: "t3-code.t3_submit_output",
                    input: { json: JSON.stringify(thread.output) },
                    output: { runId },
                  },
                  null,
                  2,
                ),
                updatedAt: nowIso,
              }),
            );
          }
          const sendResponse: Record<string, unknown> = {
            threadId,
            link: thread.link,
            messageId,
            runId,
            status: "starting",
            delivery: "started",
          };
          if (clientRequestId) sendsByClientRequestId.set(clientRequestId, sendResponse);
          if (fault?.kind === "drop_after_send") {
            return new Response(fault.message ?? "dropped reply after send accepted", {
              status: fault.status ?? 502,
            });
          }
          return ok(sendResponse);
        }

        case "t3_thread_wait": {
          const threadId = String(args.threadId ?? "");
          const thread = threads.get(threadId);
          if (!thread) return toolErr(`Unknown thread '${threadId}'.`);
          if (typeof args.runId === "string" && args.runId !== thread.runId) {
            return toolErr(`Unknown runId '${args.runId}' for thread '${threadId}' (expected '${thread.runId ?? ""}').`);
          }
          if (fault?.kind === "wait_timeout") {
            const timeoutStatus = fault.threadStatus ?? "running";
            thread.transientStatus = timeoutStatus;
            return ok({
              threadId: thread.threadId,
              runId: thread.runId,
              status: timeoutStatus,
              timedOut: true,
            });
          }
          if (fault?.kind === "stalled_on_approval") {
            thread.transientStatus = undefined;
            thread.pendingRequestCount = fault.pendingRequestCount ?? 1;
            thread.status = fault.threadStatus ?? "waiting";
            return ok({
              threadId: thread.threadId,
              runId: thread.runId,
              status: thread.status,
              timedOut: true,
            });
          }
          if (fault?.kind === "invalid_output") {
            thread.transientStatus = undefined;
            return ok({
              threadId: thread.threadId,
              runId: thread.runId,
              status: fault.status ?? thread.status,
              timedOut: false,
              output: structuredClone(fault.output),
            });
          }
          thread.transientStatus = undefined;
          if (waitDelayMs > 0) await Bun.sleep(waitDelayMs);
          if (thread.runId === null || thread.status === "idle") {
            return ok({
              threadId: thread.threadId,
              runId: null,
              status: "idle",
              timedOut: false,
            });
          }
          return ok({
            threadId: thread.threadId,
            runId: thread.runId,
            status: thread.status,
            timedOut: false,
            ...(thread.output !== undefined && thread.output !== null ? { output: thread.output } : {}),
          });
        }

        case "t3_project_list": {
          const all = [...projects.values()].map((p) => formatProjectResponse(p, null));
          const start =
            typeof args.cursor === "number" && Number.isInteger(args.cursor) && args.cursor >= 0 ? args.cursor : 0;
          const limit =
            typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0
              ? Math.min(args.limit, projectListPageSize)
              : projectListPageSize;
          const page = all.slice(start, start + limit);
          const nextCursor = start + page.length < all.length ? start + page.length : null;
          return ok({ projects: page, nextCursor });
        }

        case "t3_thread_read": {
          const threadId = String(args.threadId ?? "");
          const thread = threads.get(threadId);
          if (!thread) return toolErr(`Unknown thread '${threadId}'.`);
          const view = typeof args.view === "string" ? args.view : "messages";
          const effectiveStatus = thread.transientStatus ?? thread.status;
          const itemCount =
            thread.itemCountOverride ??
            (thread.transientStatus === "running" ? 1 : thread.activityItems.length);
          const isActiveStatus =
            effectiveStatus === "preparing" ||
            effectiveStatus === "queued" ||
            effectiveStatus === "starting" ||
            effectiveStatus === "running" ||
            effectiveStatus === "waiting";
          const isIncrementalRead =
            (typeof args.itemId === "string" && args.itemId.length > 0) ||
            (typeof args.afterPosition === "number" && Number.isInteger(args.afterPosition)) ||
            (typeof args.beforePosition === "number" && Number.isInteger(args.beforePosition));
          const threadMeta: Record<string, unknown> = {
            threadId: thread.threadId,
            projectId: thread.projectId,
            title: thread.title,
            link: thread.link,
            createdBy: "agent",
            creationSource: "mcp",
            status: effectiveStatus,
            latestRunId: thread.runId,
            activeRunId: isActiveStatus ? thread.runId : null,
            providerInstanceId: thread.providerInstanceId,
            model: thread.model,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            linkedPullRequest: null,
            ...(isIncrementalRead ? {} : { pullRequests: [], openPullRequestCount: 0 }),
            pullRequestCount: 0,
            titleRegeneration: null,
            lastTitleRegeneration: null,
            branch: null,
            worktreePath: null,
            parentThreadId: null,
            relationshipToParent: null,
            runCount: thread.runs.length,
            itemCount,
            pendingRequestCount: thread.pendingRequestCount,
            archived: Boolean(thread.archived),
            settled: thread.settled ?? false,
            ...(thread.delegatedWorkSettled !== undefined ? { delegatedWorkSettled: thread.delegatedWorkSettled } : {}),
            settledAt: null,
            snoozed: false,
            snoozedUntil: null,
            pinned: false,
            blockedOnThreadWait: false,
            pendingBackgroundTasks:
              (thread.pendingBackgroundTasks ?? 0) > 0
                ? Array.from({ length: thread.pendingBackgroundTasks ?? 0 }, (_, idx) => ({ id: `bg-${idx}`, status: "running" }))
                : [],
            ...(thread.activeDelegatedTasks !== undefined ? { activeDelegatedTasks: thread.activeDelegatedTasks } : {}),
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
          };
          const recentRuns = thread.runs.map((r, idx) => {
            const isLatest = idx === thread.runs.length - 1;
            const runStatus = isLatest ? effectiveStatus : r.status;
            const runActive =
              runStatus === "preparing" ||
              runStatus === "queued" ||
              runStatus === "starting" ||
              runStatus === "running" ||
              runStatus === "waiting";
            return {
              ...r,
              status: runStatus,
              executedModel: runActive ? null : r.executedModel,
              completedAt: runActive ? null : r.completedAt,
            };
          });
          const maxChars =
            typeof args.maxCharsPerItem === "number" && Number.isInteger(args.maxCharsPerItem) && args.maxCharsPerItem > 0
              ? Math.min(args.maxCharsPerItem, activityMaxCharsPerItem)
              : activityMaxCharsPerItem;
          const formatItem = (item: FakeActivityItem, offset = 0): Record<string, unknown> => {
            const slice = item.text.slice(offset, offset + maxChars);
            const nextTextOffset = offset + slice.length < item.text.length ? offset + slice.length : null;
            const rawExtra = item as unknown as Record<string, unknown>;
            return {
              ...rawExtra,
              position: item.position,
              visibility: item.visibility,
              sourceThreadId: item.sourceThreadId,
              itemId: item.itemId,
              runId: item.runId,
              messageId: item.messageId,
              createdBy: item.createdBy,
              creationSource: item.creationSource,
              type: item.type,
              status: item.status,
              title: item.title,
              text: slice,
              textTruncated: nextTextOffset !== null,
              nextTextOffset,
              updatedAt: item.updatedAt,
            };
          };

          if (typeof args.itemId === "string" && args.itemId) {
            const target = thread.activityItems.find((item) => item.itemId === args.itemId);
            if (!target) return toolErr(`Unknown activity item '${args.itemId}'.`);
            const offset =
              typeof args.textOffset === "number" && Number.isInteger(args.textOffset) && args.textOffset >= 0
                ? args.textOffset
                : 0;
            return ok({
              thread: threadMeta,
              recentRuns,
              items: [formatItem(target, offset)],
              nextPosition: target.position,
              hasMore: false,
              earlierPosition: null,
            });
          }

          const sourceItems =
            view === "activity"
              ? thread.activityItems
              : thread.activityItems.filter(
                  (item) => item.type === "user_message" || item.type === "assistant_message",
                );
          const limit =
            typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0
              ? Math.min(args.limit, activityPageSize)
              : activityPageSize;

          if (typeof args.afterPosition === "number" && Number.isInteger(args.afterPosition)) {
            const afterPosition = args.afterPosition;
            const matching = sourceItems.filter((item) => item.position > afterPosition);
            const page = matching.slice(0, limit).map((item) => formatItem(item, 0));
            const hasMore = matching.length > page.length;
            const nextPosition = page.length > 0 ? (page.at(-1)!.position as number) : null;
            return ok({
              thread: threadMeta,
              recentRuns,
              items: page,
              nextPosition,
              hasMore,
              earlierPosition: null,
            });
          }

          if (typeof args.beforePosition === "number" && Number.isInteger(args.beforePosition)) {
            const beforePosition = args.beforePosition;
            const matching = sourceItems.filter((item) => item.position < beforePosition);
            const startIdx = Math.max(0, matching.length - limit);
            const page = matching.slice(startIdx).map((item) => formatItem(item, 0));
            const earlierPosition = startIdx > 0 && page.length > 0 ? (page[0]!.position as number) : null;
            const hasMore = sourceItems.some((item) => item.position >= beforePosition);
            const nextPosition = page.length > 0 ? (page.at(-1)!.position as number) : null;
            return ok({
              thread: threadMeta,
              recentRuns,
              items: page,
              nextPosition,
              hasMore,
              earlierPosition,
            });
          }

          const startIdx = Math.max(0, sourceItems.length - limit);
          const page = sourceItems.slice(startIdx).map((item) => formatItem(item, 0));
          const earlierPosition = startIdx > 0 && page.length > 0 ? (page[0]!.position as number) : null;
          const nextPosition = page.length > 0 ? (page.at(-1)!.position as number) : null;
          return ok({
            thread: threadMeta,
            recentRuns,
            items: page,
            nextPosition,
            hasMore: false,
            earlierPosition,
          });
        }

        case "t3_thread_list": {
          const projectId = typeof args.projectId === "string" ? args.projectId : undefined;
          // Mirror live T3 ThreadManagementService: archived threads are omitted from t3_thread_list.
          const allMatching = [...threads.values()]
            .filter((t) => (!projectId || t.projectId === projectId) && !t.archived)
            .reverse()
            .map((t) => ({
              threadId: t.threadId,
              projectId: t.projectId,
              title: t.title,
              link: t.link,
              createdBy: "agent",
              creationSource: "mcp",
              status: t.transientStatus ?? t.status,
              latestRunId: t.runId,
              providerInstanceId: t.providerInstanceId,
              model: t.model,
              runtimeMode: t.runtimeMode,
              interactionMode: t.interactionMode,
              linkedPullRequest: null,
              pullRequests: [],
              pullRequestCount: 0,
              openPullRequestCount: 0,
              settled: false,
              settledAt: null,
              snoozed: false,
              snoozedUntil: null,
              pinned: false,
              blockedOnThreadWait: false,
              pendingBackgroundTasks: [],
              parentThreadId: null,
              relationshipToParent: null,
              itemCount: t.itemCountOverride ?? t.activityItems.length,
              createdAt: t.createdAt,
              updatedAt: t.updatedAt,
            }));
          const start =
            typeof args.cursor === "number" && Number.isInteger(args.cursor) && args.cursor >= 0 ? args.cursor : 0;
          const limit =
            typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 50;
          const page = allMatching.slice(start, start + limit);
          const nextCursor = start + page.length < allMatching.length ? start + page.length : null;
          return ok({
            projectId: projectId ?? null,
            currentThreadId: null,
            threads: page,
            nextCursor,
            total: allMatching.length,
          });
        }

        case "t3_thread_interrupt": {
          const threadId = String(args.threadId ?? "");
          const thread = threads.get(threadId);
          if (!thread) return toolErr(`Unknown thread '${threadId}'.`);
          interruptedThreads.push({
            threadId,
            ...(typeof args.stop === "boolean" ? { stop: args.stop } : {}),
            ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
            ...(typeof args.clientRequestId === "string" ? { clientRequestId: args.clientRequestId } : {}),
          });
          if (thread.runId === null || thread.status === "idle") {
            return ok({
              threadId: thread.threadId,
              runId: null,
              status: "no_active_run",
            });
          }
          thread.status = "interrupted";
          thread.transientStatus = undefined;
          thread.pendingRequestCount = 0;
          thread.pendingRequests.length = 0;
          thread.updatedAt = new Date().toISOString();
          return ok({
            threadId: thread.threadId,
            runId: thread.runId,
            status: "interrupt_requested",
          });
        }

        case "t3_pending_request": {
          const action = typeof args.action === "string" ? args.action : "";
          const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
          if (!threadId) {
            return toolErr(
              JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "target_required",
                message: "Pass threadId: this MCP client is not running inside a T3 thread.",
              }),
            );
          }
          const thread = threads.get(threadId);
          if (!thread) return toolErr(`Unknown thread '${threadId}'.`);
          if (action === "list") {
            return ok({
              requestIds: thread.pendingRequests.map((r) => r.requestId),
            });
          }
          if (action === "read") {
            const requestId = typeof args.requestId === "string" ? args.requestId.trim() : "";
            const found = thread.pendingRequests.find((r) => r.requestId === requestId);
            if (!found) {
              return toolErr(`Unknown pending request '${requestId}' for thread '${threadId}'.`);
            }
            return ok({
              requestId: found.requestId,
              questions: structuredClone(found.questions),
            });
          }
          return toolErr(`Unsupported t3_pending_request action '${action}'.`);
        }

        case "t3_project_create": {
          const nowIso = new Date().toISOString();
          const id = `fake-project-${++projectSeq}`;
          const rec: FakeProjectRecord = {
            id,
            title: String(args.title ?? id),
            workspaceRoot: typeof args.workspaceRoot === "string" ? args.workspaceRoot : "",
            repositoryIdentity: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          projects.set(id, rec);
          createdProjects.push(rec);
          if (fault?.kind === "drop_after_create") {
            return new Response(fault.message ?? "dropped reply after project create", {
              status: fault.status ?? 502,
            });
          }
          return ok(formatProjectResponse(rec, null));
        }

        case "t3_resolve_models": {
          const acceptedKeys = new Set(["environmentId", "slots", "constraints", "historicalFamilies"]);
          const unknownKeys = Object.keys(args).filter((k) => !acceptedKeys.has(k));
          if (unknownKeys.length > 0) {
            return toolErr(
              `Invalid parameters for tool 't3_resolve_models': Unknown arguments ${unknownKeys.map((k) => `"${k}"`).join(", ")}. Accepted arguments: environmentId, slots, constraints, historicalFamilies.`,
            );
          }
          const validationError = validateModelRoutingBaseArgs("t3_resolve_models", args);
          if (validationError) return toolErr(validationError);
          if (opts.resolveModelsHandler) {
            return ok(structuredClone(opts.resolveModelsHandler(args)));
          }
          const fakeEntry = (
            slot: string,
            providerInstanceId: string,
            model: string,
            canonicalModel: string,
            family: string,
            options: Record<string, string | boolean> = {},
          ) => ({
            slot,
            candidate: {
              environmentId: "env-fake-local",
              providerInstanceId,
              model,
              accountPoolId: "default",
              driverKind: providerInstanceId,
              canonicalModel,
              options,
            },
            family,
            optionsHash: "0000000000000000000000000000000000000000000000000000000000000000",
            attestation: "attested",
            healthTier: "healthy",
            score: 1,
            pinned: false,
          });
          return ok({
            status: "ok",
            assignments: [
              fakeEntry("builder", "claudeAgent", "claude-opus-5-5", "anthropic/claude-opus-5-5", "anthropic", {
                effort: "high",
              }),
              fakeEntry("fix_builder", "claudeAgent", "claude-opus-5-5", "anthropic/claude-opus-5-5", "anthropic", {
                effort: "high",
              }),
              fakeEntry("key_writer_a", "antigravity", "gemini-4-neon", "google/gemini-4-neon", "google", {
                thought_level: "high",
              }),
              fakeEntry("key_writer_b", "codex", "gpt-6.2-sol", "openai/gpt-6.2-sol", "openai", {
                reasoningEffort: "high",
              }),
              fakeEntry("key_arbiter", "claudeAgent", "claude-opus-5-5", "anthropic/claude-opus-5-5", "anthropic", {
                effort: "high",
              }),
              fakeEntry("integrity_judge", "antigravity", "gemini-4-neon", "google/gemini-4-neon", "google", {
                thought_level: "high",
              }),
              fakeEntry("reviewer", "antigravity", "gemini-4-neon", "google/gemini-4-neon", "google", {
                thought_level: "high",
              }),
              fakeEntry("review_arbiter", "codex", "gpt-6.2-sol", "openai/gpt-6.2-sol", "openai", {
                reasoningEffort: "high",
              }),
            ],
            objective: [3, 0, 0, -1, -50, 0],
            warnings: [],
          });
        }

        case "t3_validate_assignment": {
          const acceptedKeys = new Set(["environmentId", "slots", "constraints", "historicalFamilies", "assignments"]);
          const unknownKeys = Object.keys(args).filter((k) => !acceptedKeys.has(k));
          if (unknownKeys.length > 0) {
            return toolErr(
              `Invalid parameters for tool 't3_validate_assignment': Unknown ${unknownKeys.length === 1 ? "argument" : "arguments"} ${unknownKeys.map((k) => `"${k}"`).join(", ")}. Accepted arguments: environmentId, slots, constraints, historicalFamilies, assignments.`,
            );
          }
          const baseErr = validateModelRoutingBaseArgs("t3_validate_assignment", args);
          if (baseErr) return toolErr(baseErr);
          if (!Array.isArray(args.assignments)) {
            return toolErr("Invalid parameters for tool 't3_validate_assignment': 'assignments' must be an array.");
          }
          for (const entry of args.assignments) {
            if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
              return toolErr("Invalid parameters for tool 't3_validate_assignment': each assignment must be an object.");
            }
            const rec = entry as Record<string, unknown>;
            if (typeof rec.slot !== "string" || rec.slot.length === 0 || !isValidModelRoutingCandidateRef(rec.candidate)) {
              return toolErr(
                `Invalid parameters for tool 't3_validate_assignment': assignment for slot '${String(rec.slot ?? "")}' must provide non-empty slot and valid candidate.`,
              );
            }
          }
          if (opts.validateAssignmentHandler) {
            return ok(structuredClone(opts.validateAssignmentHandler(args)));
          }
          return ok({ valid: true, violations: [] });
        }

        case "t3_report_route_health": {
          const acceptedKeys = new Set([
            "environmentId",
            "providerInstanceId",
            "model",
            "accountPoolId",
            "driverKind",
            "report",
          ]);
          const unknownKeys = Object.keys(args).filter((k) => !acceptedKeys.has(k));
          if (unknownKeys.length > 0) {
            return toolErr(
              `Invalid parameters for tool 't3_report_route_health': Unknown ${unknownKeys.length === 1 ? "argument" : "arguments"} ${unknownKeys.map((k) => `"${k}"`).join(", ")}. Accepted arguments: environmentId, providerInstanceId, model, accountPoolId, driverKind, report.`,
            );
          }
          for (const key of ["providerInstanceId", "model", "accountPoolId", "driverKind"] as const) {
            if (typeof args[key] !== "string" || (args[key] as string).length === 0) {
              return toolErr(`Invalid parameters for tool 't3_report_route_health': '${key}' must be a non-empty string.`);
            }
          }
          const reportErr = validateModelRoutingHealthReport(args.report);
          if (reportErr) {
            return toolErr(`Invalid parameters for tool 't3_report_route_health': ${reportErr}`);
          }
          if (opts.reportRouteHealthHandler) {
            return ok(structuredClone(opts.reportRouteHealthHandler(args)));
          }
          const report = args.report as Record<string, unknown>;
          const isTripped = report.state === "tripped";
          return ok({
            key: `${String(args.providerInstanceId)}:${String(args.model)}:${String(args.accountPoolId)}`,
            canonicalModel: String(args.model),
            health: {
              tier: isTripped ? "tripped" : "unknown",
              usable: !isTripped,
              headroomPercent: null,
              recoversAt: isTripped && typeof report.until === "string" ? report.until : null,
              quotaRecovery: isTripped && report.errorClass === "quota_exhausted",
              ...(isTripped && typeof report.reason === "string" ? { reason: report.reason } : {}),
            },
          });
        }

        case "t3_project_delete": {
          const projectId = String(args.projectId ?? "");
          const existing = projects.get(projectId);
          if (!existing) return toolErr(`Unknown project '${projectId}'.`);
          const projectThreads = [...threads.values()].filter((t) => t.projectId === projectId);
          if (args.force !== true && projectThreads.length > 0) {
            return toolErr(
              `Project '${projectId}' is not empty (${projectThreads.length} thread(s) including archived); pass force=true to delete.`,
            );
          }
          projects.delete(projectId);
          for (const t of projectThreads) {
            threads.delete(t.threadId);
          }
          deletedProjectIds.push(projectId);
          deletedProjectIdSet.add(projectId);
          if (fault?.kind === "drop_after_delete") {
            return new Response(fault.message ?? "dropped reply after project delete", {
              status: fault.status ?? 502,
            });
          }
          return ok(formatProjectResponse(existing, new Date().toISOString()));
        }

        case "t3_submit_output": {
          const callerThreadId = req.headers.get("x-t3-thread-id")?.trim() ?? "";
          if (!callerThreadId) {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32602, message: "Tool 't3_submit_output' not found" },
            });
          }
          const thread = threads.get(callerThreadId);
          if (!thread || !thread.runId) {
            return toolErr(`Unknown or idle thread '${callerThreadId}' for t3_submit_output.`);
          }
          if (typeof args.json !== "string") {
            return toolErr("t3_submit_output requires string 'json' argument.");
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(args.json);
          } catch {
            return toolErr("t3_submit_output 'json' argument is not valid JSON.");
          }
          const nowIso = new Date().toISOString();
          const submitRunId = thread.runId;
          thread.output = structuredClone(parsed);
          thread.updatedAt = nowIso;
          const pos = thread.activityItems.length;
          thread.activityItems.push(
            makeActivityItem(thread, {
              position: pos,
              itemId: `${thread.threadId}:submit:${pos}`,
              runId: submitRunId,
              type: "dynamic_tool",
              status: "completed",
              title: null,
              text: JSON.stringify(
                {
                  toolName: "t3-code.t3_submit_output",
                  input: { json: args.json },
                  output: { runId: submitRunId },
                },
                null,
                2,
              ),
              updatedAt: nowIso,
            }),
          );
          return ok({ runId: submitRunId });
        }

        default:
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: `Unknown tool '${toolName}'` },
          });
      }
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    token,
    claims,
    calls,
    launchedThreads,
    projects,
    createdProjects,
    deletedProjectIds,
    interruptedThreads,
    steeredMessages,
    handshakeCounts,
    setCapabilities(caps) {
      capabilities = structuredClone(caps);
    },
    setDefaultOutput(output) {
      defaultOutput = structuredClone(output);
    },
    setOutputHandler(handler) {
      outputHandler = handler;
    },
    registerProject(project) {
      const nowIso = new Date().toISOString();
      projects.set(project.id, {
        ...project,
        createdAt: project.createdAt ?? nowIso,
        updatedAt: project.updatedAt ?? nowIso,
      });
    },
    setThreadState(threadId, patch) {
      const rec = threads.get(threadId);
      if (!rec) throw new Error(`Unknown fake thread '${threadId}'.`);
      if (patch.activityItems !== undefined) {
        const nowIso = new Date().toISOString();
        rec.activityItems.length = 0;
        for (let idx = 0; idx < patch.activityItems.length; idx += 1) {
          const item = patch.activityItems[idx]!;
          rec.activityItems.push(
            makeActivityItem(rec, {
              position: idx,
              itemId: `${threadId}:seeded:${idx}`,
              runId: rec.runId,
              messageId: item.messageId ?? null,
              createdBy: item.createdBy ?? null,
              creationSource: item.creationSource ?? null,
              type: item.type,
              status: item.status,
              title: item.title ?? null,
              text: item.text,
              updatedAt: nowIso,
            }),
          );
        }
      }
      if (patch.pendingRequests !== undefined) {
        rec.pendingRequests.length = 0;
        rec.pendingRequests.push(...structuredClone(patch.pendingRequests));
        rec.pendingRequestCount = patch.pendingRequestCount ?? patch.pendingRequests.length;
        const hasWaitingUserInput = rec.activityItems.some(
          (item) => item.type === "user_input_request" && item.status === "waiting",
        );
        if (!hasWaitingUserInput) {
          const nowIso = new Date().toISOString();
          for (const req of patch.pendingRequests) {
            rec.activityItems.push(
              makeActivityItem(rec, {
                position: rec.activityItems.length,
                itemId: `${threadId}:user_input:${rec.activityItems.length}`,
                runId: rec.runId,
                type: "user_input_request",
                status: "waiting",
                title: null,
                text: JSON.stringify(req.questions, null, 2),
                updatedAt: nowIso,
              }),
            );
          }
        }
      } else if (patch.pendingRequestCount !== undefined) {
        rec.pendingRequestCount = patch.pendingRequestCount;
      }
      if (patch.status !== undefined) {
        rec.status = patch.status;
        rec.transientStatus = undefined;
      }
      if (patch.itemCount !== undefined) rec.itemCountOverride = patch.itemCount;
      if (patch.archived !== undefined) rec.archived = patch.archived;
      if (patch.settled !== undefined) rec.settled = patch.settled;
      if (patch.delegatedWorkSettled !== undefined) rec.delegatedWorkSettled = patch.delegatedWorkSettled;
      if (patch.pendingBackgroundTasks !== undefined) rec.pendingBackgroundTasks = patch.pendingBackgroundTasks;
      if (patch.activeDelegatedTasks !== undefined) rec.activeDelegatedTasks = patch.activeDelegatedTasks;
      if (patch.output !== undefined) rec.output = structuredClone(patch.output);
    },
    appendActivityItem(threadId, item) {
      const rec = threads.get(threadId);
      if (!rec) throw new Error(`Unknown fake thread '${threadId}'.`);
      const pos = rec.activityItems.length;
      rec.activityItems.push({
        ...makeActivityItem(rec, {
          position: pos,
          itemId: typeof item.itemId === "string" ? item.itemId : `${threadId}:appended:${pos}`,
          runId: typeof item.runId === "string" ? item.runId : rec.runId,
          type: typeof item.type === "string" ? item.type : "mcp_tool_call",
          status: typeof item.status === "string" ? item.status : "completed",
          title: typeof item.title === "string" ? item.title : null,
          text: typeof item.text === "string" ? item.text : "",
          updatedAt: new Date().toISOString(),
        }),
        ...item,
        position: pos,
      } as FakeActivityItem);
    },
    injectFault(toolName, fault) {
      const queue = faults.get(toolName) ?? [];
      queue.push(fault);
      faults.set(toolName, queue);
    },
    clearFaults() {
      faults.clear();
    },
    stop() {
      server.stop(true);
    },
  };
}
