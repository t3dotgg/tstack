import { decodeTokenClaims, type OrchestratorCapabilities, type TokenClaims } from "./t3.ts";

export interface FakeActivityItem {
  readonly position: number;
  readonly itemId: string;
  readonly runId: string;
  readonly type: string;
  readonly status: string;
  readonly title: string | null;
  readonly text: string;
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
  runId: string;
  readonly title: string;
  readonly projectId?: string;
  readonly modelSelection?: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly clientRequestId?: string;
  readonly messages: string[];
  readonly activityItems: FakeActivityItem[];
  pendingRequestCount: number;
  status: string;
  transientStatus?: string;
  itemCountOverride?: number;
  archived?: boolean;
  output: unknown;
}

export interface FakeProjectRecord {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot?: string;
}

export type FakeOutputHandler = (args: Record<string, unknown>) => unknown;

export interface FakeT3Options {
  readonly token?: string;
  readonly tokenExpiresInMs?: number;
  readonly capabilities?: OrchestratorCapabilities;
  readonly defaultOutput?: unknown;
  readonly outputHandler?: FakeOutputHandler;
  readonly requireRegisteredProject?: boolean;
  readonly waitDelayMs?: number;
  readonly initialProjects?: ReadonlyArray<FakeProjectRecord>;
  readonly projectListPageSize?: number;
  readonly activityPageSize?: number;
  readonly activityMaxCharsPerItem?: number;
  readonly onInitializedNotification?: () => Promise<void> | void;
  readonly requireInitializedNotification?: boolean;
}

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

export function makeFakeBearerToken(sid: string, expMs: number): string {
  const payload = Buffer.from(JSON.stringify({ sid, exp: expMs, iat: Date.now() })).toString("base64url");
  return `${payload}.fake_signature`;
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
      readonly status?: string;
      readonly itemCount?: number;
      readonly archived?: boolean;
      readonly output?: unknown;
    },
  ): void;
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
  const threadsByClientRequestId = new Map<string, FakeThreadRecord>();
  const sendsByClientRequestId = new Map<string, { threadId: string; runId: string }>();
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
  for (const proj of opts.initialProjects ?? []) {
    projects.set(proj.id, proj);
  }
  const faults = new Map<string, FakeFault[]>();

  let sessionSeq = 0;
  let threadSeq = 0;
  let runSeq = 0;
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
            result: { protocolVersion: "2025-06-18", serverInfo: { name: "fake-t3-mcp", version: "1.0.0" } },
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
        Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent } });

      const toolErr = (message: string) =>
        Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { isError: true, content: [{ type: "text", text: message }] },
        });

      switch (toolName) {
        case "orchestrator_capabilities":
          return ok(capabilities as unknown as Record<string, unknown>);

        case "t3_thread_launch": {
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
              if (existing.projectId !== projectId) {
                return toolErr(
                  `clientRequestId '${clientRequestId}' is already bound to project '${existing.projectId ?? ""}', cannot replay with project '${projectId}'.`,
                );
              }
              return ok({
                threadId: existing.threadId,
                runId: existing.runId,
                status: existing.status,
                deduplicated: true,
                link: `[${existing.title}](t3://thread/${existing.threadId})`,
              });
            }
          }
          const threadId = `fake-thread-${++threadSeq}`;
          const runId = `fake-run-${++runSeq}`;
          const title = typeof args.title === "string" ? args.title : threadId;
          let computedOutput = outputHandler ? structuredClone(outputHandler(args)) : structuredClone(defaultOutput);
          const activityItems: FakeActivityItem[] = [
            {
              position: 0,
              itemId: `${threadId}:msg:0`,
              runId,
              type: "user_message",
              status: "completed",
              title: null,
              text: typeof args.message === "string" ? args.message : "",
            },
          ];
          if (fault?.kind === "activity_submissions") {
            const padding = fault.extraPaddingItems ?? 0;
            for (let i = 0; i < fault.submissions.length; i++) {
              const sub = fault.submissions[i]!;
              if (i === 1 && padding > 0) {
                for (let p = 0; p < padding; p++) {
                  const pos = activityItems.length;
                  activityItems.push({
                    position: pos,
                    itemId: `${threadId}:pad:${pos}`,
                    runId,
                    type: "assistant_message",
                    status: "completed",
                    title: null,
                    text: `padding ${p}`,
                  });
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
              activityItems.push({
                position: pos,
                itemId: `${threadId}:submit:${pos}`,
                runId: subRunId,
                type: "dynamic_tool",
                status: sub.status,
                title: null,
                text: JSON.stringify(textObj),
              });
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
            if (typeof fault.assistantMessage === "string" && fault.assistantMessage.length > 0) {
              const pos = activityItems.length;
              activityItems.push({
                position: pos,
                itemId: `${threadId}:assistant:${pos}`,
                runId,
                type: "assistant_message",
                status: "completed",
                title: null,
                text: fault.assistantMessage,
              });
            }
          } else {
            activityItems.push({
              position: 1,
              itemId: `${threadId}:submit:1`,
              runId,
              type: "dynamic_tool",
              status: "completed",
              title: null,
              text: JSON.stringify({
                toolName: "t3-code.t3_submit_output",
                input: { json: JSON.stringify(computedOutput) },
                output: { runId },
              }),
            });
          }

          const rec: FakeThreadRecord = {
            threadId,
            runId,
            title,
            projectId,
            modelSelection:
              typeof args.modelSelection === "object" && args.modelSelection !== null
                ? structuredClone(args.modelSelection as Record<string, unknown>)
                : undefined,
            outputSchema:
              typeof args.outputSchema === "object" && args.outputSchema !== null
                ? structuredClone(args.outputSchema as Record<string, unknown>)
                : undefined,
            clientRequestId,
            messages: typeof args.message === "string" ? [args.message] : [],
            activityItems,
            pendingRequestCount: 0,
            status: "completed",
            output: computedOutput,
          };
          threads.set(threadId, rec);
          launchedThreads.push(rec);
          if (clientRequestId) threadsByClientRequestId.set(clientRequestId, rec);
          if (fault?.kind === "drop_after_launch") {
            return new Response(fault.message ?? "dropped reply after launch accepted", {
              status: fault.status ?? 502,
            });
          }
          if (fault?.kind === "empty_launch_reply") {
            return ok({});
          }
          return ok({
            threadId,
            runId,
            status: "running",
            deduplicated: false,
            link: `[${title}](t3://thread/${threadId})`,
          });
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
            if (prev) return ok({ ...prev, deduplicated: true });
          }
          if (typeof args.message === "string") thread.messages.push(args.message);
          const runId = `fake-run-${++runSeq}`;
          thread.runId = runId;
          if (outputHandler) {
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
              thread.activityItems.push({
                position: pos,
                itemId: `${threadId}:submit:${pos}`,
                runId: subRunId,
                type: "dynamic_tool",
                status: sub.status,
                title: null,
                text: JSON.stringify(textObj),
              });
              if (sub.status === "completed") {
                thread.output = structuredClone(sub.output);
              }
            }
            if (fault.clearOutput) {
              thread.output = null;
            }
            if (typeof fault.assistantMessage === "string" && fault.assistantMessage.length > 0) {
              const pos = thread.activityItems.length;
              thread.activityItems.push({
                position: pos,
                itemId: `${threadId}:assistant:${pos}`,
                runId,
                type: "assistant_message",
                status: "completed",
                title: null,
                text: fault.assistantMessage,
              });
            }
          } else {
            const pos = thread.activityItems.length;
            thread.activityItems.push({
              position: pos,
              itemId: `${threadId}:submit:${pos}`,
              runId,
              type: "dynamic_tool",
              status: "completed",
              title: null,
              text: JSON.stringify({
                toolName: "t3-code.t3_submit_output",
                input: { json: JSON.stringify(thread.output) },
                output: { runId },
              }),
            });
          }
          if (clientRequestId) sendsByClientRequestId.set(clientRequestId, { threadId, runId });
          if (fault?.kind === "drop_after_send") {
            return new Response(fault.message ?? "dropped reply after send accepted", {
              status: fault.status ?? 502,
            });
          }
          return ok({ threadId, runId, deduplicated: false });
        }

        case "t3_thread_wait": {
          const threadId = String(args.threadId ?? "");
          const thread = threads.get(threadId);
          if (!thread) return toolErr(`Unknown thread '${threadId}'.`);
          if (typeof args.runId === "string" && args.runId !== thread.runId) {
            return toolErr(`Unknown runId '${args.runId}' for thread '${threadId}' (expected '${thread.runId}').`);
          }
          if (fault?.kind === "wait_timeout") {
            const timeoutStatus = fault.threadStatus ?? "running";
            thread.transientStatus = timeoutStatus;
            return ok({
              threadId: thread.threadId,
              runId: thread.runId,
              status: timeoutStatus,
              timedOut: true,
              output: null,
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
              output: null,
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
          return ok({
            threadId: thread.threadId,
            runId: thread.runId,
            status: thread.status,
            timedOut: false,
            output: thread.output,
          });
        }

        case "t3_project_list": {
          const all = [...projects.values()];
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
          const threadMeta = {
            threadId: thread.threadId,
            title: thread.title,
            status: effectiveStatus,
            pendingRequestCount: thread.pendingRequestCount,
            itemCount,
            latestRunId: thread.runId,
            activeRunId:
              effectiveStatus === "running" || effectiveStatus === "waiting" || effectiveStatus === "starting"
                ? thread.runId
                : null,
          };
          const recentRuns = [
            {
              runId: thread.runId,
              ordinal: 1,
              status: effectiveStatus,
            },
          ];
          if (view === "activity") {
            const maxChars =
              typeof args.maxCharsPerItem === "number" && Number.isInteger(args.maxCharsPerItem) && args.maxCharsPerItem > 0
                ? Math.min(args.maxCharsPerItem, activityMaxCharsPerItem)
                : activityMaxCharsPerItem;
            if (typeof args.itemId === "string" && args.itemId) {
              const target = thread.activityItems.find((item) => item.itemId === args.itemId);
              if (!target) return toolErr(`Unknown activity item '${args.itemId}'.`);
              const offset =
                typeof args.textOffset === "number" && Number.isInteger(args.textOffset) && args.textOffset >= 0
                  ? args.textOffset
                  : 0;
              const slice = target.text.slice(offset, offset + maxChars);
              const nextTextOffset = offset + slice.length < target.text.length ? offset + slice.length : null;
              return ok({
                ...threadMeta,
                thread: threadMeta,
                item: {
                  ...target,
                  text: slice,
                  textTruncated: nextTextOffset !== null,
                  nextTextOffset,
                },
                text: slice,
                textTruncated: nextTextOffset !== null,
                nextTextOffset,
              });
            }
            const afterPosition =
              typeof args.afterPosition === "number" && Number.isInteger(args.afterPosition) ? args.afterPosition : -1;
            const limit =
              typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0
                ? Math.min(args.limit, activityPageSize)
                : activityPageSize;
            const matching = thread.activityItems.filter((item) => item.position > afterPosition);
            const page = matching.slice(0, limit).map((item) => {
              const slice = item.text.slice(0, maxChars);
              const truncated = slice.length < item.text.length;
              return {
                ...item,
                text: slice,
                textTruncated: truncated,
                nextTextOffset: truncated ? slice.length : null,
              };
            });
            const hasMore = matching.length > page.length;
            const nextPosition = page.length > 0 ? page.at(-1)!.position : afterPosition;
            return ok({
              ...threadMeta,
              thread: threadMeta,
              items: page,
              nextPosition,
              hasMore,
            });
          }
          const assistantMsgs = thread.activityItems
            .filter((item) => item.type === "assistant_message")
            .map((item) => ({
              itemId: item.itemId,
              position: item.position,
              type: "assistant_message",
              role: "assistant",
              text: item.text,
            }));
          return ok({
            ...threadMeta,
            thread: threadMeta,
            recentRuns,
            items: [
              ...thread.messages.map((text, idx) => ({
                itemId: `msg-${idx + 1}`,
                type: "message",
                role: "user",
                text,
              })),
              ...assistantMsgs,
            ],
          });
        }

        case "t3_thread_list": {
          const projectId = typeof args.projectId === "string" ? args.projectId : undefined;
          // Mirror live T3 ThreadManagementService: archived threads are omitted from t3_thread_list.
          const matching = [...threads.values()]
            .filter((t) => (!projectId || t.projectId === projectId) && !t.archived)
            .map((t) => ({
              threadId: t.threadId,
              projectId: t.projectId,
              title: t.title,
              status: t.transientStatus ?? t.status,
              latestRunId: t.runId,
            }));
          return ok({
            projectId: projectId ?? null,
            threads: matching,
            nextCursor: null,
            total: matching.length,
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
          thread.status = "interrupted";
          thread.transientStatus = undefined;
          return ok({
            threadId: thread.threadId,
            runId: thread.runId,
            status: "interrupt_requested",
          });
        }

        case "t3_project_create": {
          const id = `fake-project-${++projectSeq}`;
          const rec: FakeProjectRecord = {
            id,
            title: String(args.title ?? id),
            workspaceRoot: typeof args.workspaceRoot === "string" ? args.workspaceRoot : undefined,
          };
          projects.set(id, rec);
          createdProjects.push(rec);
          if (fault?.kind === "drop_after_create") {
            return new Response(fault.message ?? "dropped reply after project create", {
              status: fault.status ?? 502,
            });
          }
          return ok({ id: rec.id, title: rec.title, workspaceRoot: rec.workspaceRoot });
        }

        case "t3_project_delete": {
          const projectId = String(args.projectId ?? "");
          if (!projects.has(projectId)) return toolErr(`Unknown project '${projectId}'.`);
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
          return ok({ deleted: true, projectId });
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
      projects.set(project.id, project);
    },
    setThreadState(threadId, patch) {
      const rec = threads.get(threadId);
      if (!rec) throw new Error(`Unknown fake thread '${threadId}'.`);
      if (patch.pendingRequestCount !== undefined) rec.pendingRequestCount = patch.pendingRequestCount;
      if (patch.status !== undefined) {
        rec.status = patch.status;
        rec.transientStatus = undefined;
      }
      if (patch.itemCount !== undefined) rec.itemCountOverride = patch.itemCount;
      if (patch.archived !== undefined) rec.archived = patch.archived;
      if (patch.output !== undefined) rec.output = structuredClone(patch.output);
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
