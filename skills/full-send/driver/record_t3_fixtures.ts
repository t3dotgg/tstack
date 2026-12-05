import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  authenticateHeadless,
  readServerRuntime,
  type McpToolCaller,
} from "./t3.ts";

export interface RecordedExchange {
  readonly name: string;
  readonly description: string;
  readonly request: {
    readonly method: string;
    readonly params: Record<string, unknown>;
  };
  readonly response: Record<string, unknown>;
}

export interface ToolFixtureFile {
  readonly schemaVersion: 1;
  readonly tool: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly exchanges: ReadonlyArray<RecordedExchange>;
}

export interface FixtureManifest {
  readonly schemaVersion: 1;
  readonly t3ServerVersion: string;
  readonly mcpProtocolVersion: string;
  readonly recordedDate: string;
  readonly tools: ReadonlyArray<string>;
}

const DEFAULT_FIXTURE_DIR = resolve(dirname(import.meta.path), "fixtures", "t3");
const FIXED_ISO = "2026-01-01T00:00:00.000Z";
const FIXED_WORKSPACE = "/tmp/t3-fixture-workspace";

const FORBIDDEN_SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "Bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/u },
  { label: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/u },
  { label: "API secret key", re: /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bsk-[A-Za-z0-9_-]{20,}\b/u },
  { label: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u },
  { label: "Email address", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/u },
  { label: "macOS user home path", re: /\/Users\/[A-Za-z0-9._-]+/u },
  { label: "Linux user home path", re: /\/home\/[A-Za-z0-9._-]+/u },
  { label: "External volume path", re: /\/Volumes\/[A-Za-z0-9._-]+/u },
  { label: "Private var temp path", re: /\/private\/var\/folders\/[^\s"']+/u },
];

export function findFixtureSanitizationViolations(
  jsonText: string,
  extraForbiddenTerms: ReadonlyArray<string> = [],
): ReadonlyArray<string> {
  const violations: string[] = [];
  for (const pat of FORBIDDEN_SECRET_PATTERNS) {
    const m = pat.re.exec(jsonText);
    if (m) {
      violations.push(`${pat.label}: matched '${m[0].slice(0, 60)}'`);
    }
  }
  for (const term of extraForbiddenTerms) {
    const trimmed = term.trim();
    if (trimmed.length >= 3 && jsonText.toLowerCase().includes(trimmed.toLowerCase())) {
      violations.push(`Forbidden local identifier: '${trimmed}'`);
    }
  }
  return violations;
}

export class FixtureSanitizer {
  private readonly idMaps = new Map<string, Map<string, string>>();
  private readonly extraPaths: string[];

  constructor(extraPaths: ReadonlyArray<string> = []) {
    this.extraPaths = [...extraPaths].filter((p) => p.trim().length > 0).sort((a, b) => b.length - a.length);
  }

  private mapToken(kind: string, raw: string, format: (idx: number) => string): string {
    let bucket = this.idMaps.get(kind);
    if (!bucket) {
      bucket = new Map();
      this.idMaps.set(kind, bucket);
    }
    const existing = bucket.get(raw);
    if (existing) return existing;
    const mapped = format(bucket.size + 1);
    bucket.set(raw, mapped);
    return mapped;
  }

  sanitizeString(input: string): string {
    let out = input;

    for (const p of this.extraPaths) {
      if (out.includes(p)) {
        out = out.split(p).join(FIXED_WORKSPACE);
      }
    }

    // T3 thread web links: https://app.t3.codes/threads/<env-uuid>/<encoded-thread-id>
    out = out.replace(
      /https:\/\/app\.t3\.codes\/threads\/([0-9a-f-]{36})\/([^"'\s)]+)/giu,
      (_m, envId: string, encodedTid: string) => {
        const mappedEnv = this.mapToken("env", envId, (n) => `fixture-env-${n}`);
        const decodedTid = decodeURIComponent(encodedTid);
        const mappedTid = this.sanitizeString(decodedTid);
        return `https://app.t3.codes/threads/${mappedEnv}/${encodeURIComponent(mappedTid)}`;
      },
    );

    // Run IDs: run:thread:<encoded-tid>:ordinal:<N>
    out = out.replace(/run:thread:([^:\s"']+):ordinal:(\d+)/gu, (_m, encodedTid: string, ord: string) => {
      const decodedTid = decodeURIComponent(encodedTid);
      const mappedTid = this.sanitizeString(decodedTid);
      return `run:thread:${encodeURIComponent(mappedTid)}:ordinal:${ord}`;
    });

    // Launch thread IDs: mcp:launch:<64-hex>
    out = out.replace(/mcp:launch:[0-9a-f]{16,}/giu, (m) =>
      this.mapToken("thread", m, (n) => `mcp:launch:fixture-thread-${n}`),
    );

    // Project IDs: mcp:<uuid>
    out = out.replace(/mcp:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, (m) =>
      this.mapToken("project", m, (n) => `mcp:fixture-project-${n}`),
    );

    // MCP & provider message IDs
    out = out.replace(/message:mcp:[^"'\s]+/gu, (m) =>
      this.mapToken("message", m, (n) => `message:mcp:fixture-client:msg-${n}`),
    );
    out = out.replace(/message:provider:[^"'\s]+/gu, (m) =>
      this.mapToken("provider_message", m, (n) => `message:provider:fixture-msg-${n}`),
    );

    // Turn item IDs: turn-item:...
    out = out.replace(/turn-item:[^"'\s]+/gu, (m) =>
      this.mapToken("item", m, (n) => `turn-item:fixture-item-${n}`),
    );

    // Runtime request IDs: runtime-request:...
    out = out.replace(/runtime-request:[^"'\s]+/gu, (m) =>
      this.mapToken("request", m, (n) => `runtime-request:fixture-request-${n}`),
    );

    // Normalize per-recording clientRequestId nonces back to deterministic fixture IDs
    out = out.replace(/fixture-rec-[0-9a-f]+-/giu, "fixture-");

    // Any remaining standalone UUIDs
    out = out.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, (m) =>
      this.mapToken("uuid", m, (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`),
    );

    // ISO-8601 timestamps
    out = out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu, FIXED_ISO);

    // User/volume/temp filesystem paths
    out = out.replace(/\/(?:Users|home|Volumes)\/[^\s"'`,)]+/gu, FIXED_WORKSPACE);
    out = out.replace(/\/private\/var\/folders\/[^\s"'`,)]+/gu, FIXED_WORKSPACE);

    // Emails & bearer tokens (defense-in-depth)
    out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, "[REDACTED_EMAIL]");
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gu, "Bearer [REDACTED]");

    return out;
  }

  sanitizeValue(value: unknown): unknown {
    if (typeof value === "string") {
      return this.sanitizeString(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.sanitizeValue(item));
    }
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.sanitizeValue(v);
      }
      return out;
    }
    return value;
  }
}

function sanitizeProjectRecord(proj: Record<string, unknown>, idx: number, sanitizer: FixtureSanitizer): Record<string, unknown> {
  const cloned = sanitizer.sanitizeValue(proj) as Record<string, unknown>;
  cloned.id = typeof cloned.id === "string" && cloned.id.startsWith("mcp:fixture-project-")
    ? cloned.id
    : `mcp:fixture-project-${idx}`;
  cloned.title = `fixture-project-${idx}`;
  cloned.workspaceRoot = `${FIXED_WORKSPACE}-${idx}`;
  if (cloned.repositoryIdentity && typeof cloned.repositoryIdentity === "object" && !Array.isArray(cloned.repositoryIdentity)) {
    const repo = cloned.repositoryIdentity as Record<string, unknown>;
    if (typeof repo.canonicalKey === "string") repo.canonicalKey = `github:example/fixture-repo-${idx}`;
    if (typeof repo.webUrl === "string") repo.webUrl = `https://github.com/example/fixture-repo-${idx}`;
    if (typeof repo.rootPath === "string") repo.rootPath = `${FIXED_WORKSPACE}-${idx}`;
    if (typeof repo.displayName === "string") repo.displayName = `example/fixture-repo-${idx}`;
    if (typeof repo.owner === "string") repo.owner = "example";
    if (typeof repo.name === "string") repo.name = `fixture-repo-${idx}`;
    if (repo.locator && typeof repo.locator === "object" && !Array.isArray(repo.locator)) {
      const loc = repo.locator as Record<string, unknown>;
      if (typeof loc.remoteUrl === "string") loc.remoteUrl = `https://github.com/example/fixture-repo-${idx}.git`;
    }
    if (repo.origin && typeof repo.origin === "object" && !Array.isArray(repo.origin)) {
      const orig = repo.origin as Record<string, unknown>;
      if (typeof orig.canonicalKey === "string") orig.canonicalKey = `github:example/fixture-repo-${idx}`;
      if (typeof orig.remoteUrl === "string") orig.remoteUrl = `https://github.com/example/fixture-repo-${idx}.git`;
      if (typeof orig.displayName === "string") orig.displayName = `example/fixture-repo-${idx}`;
    }
  }
  if (typeof cloned.faviconPath === "string") {
    cloned.faviconPath = `${FIXED_WORKSPACE}-${idx}/favicon.ico`;
  }
  if (Array.isArray(cloned.scripts)) {
    cloned.scripts = [];
  }
  if (Array.isArray(cloned.trackedFolders)) {
    cloned.trackedFolders = [];
  }
  return cloned;
}

function stripHostSystemNotices(readResponse: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(readResponse.items)) return readResponse;
  const filtered = readResponse.items.filter((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return true;
    return (item as Record<string, unknown>).type !== "system_notice";
  });
  return { ...readResponse, items: filtered };
}

class RawRecordingMcpClient implements McpToolCaller {
  private readonly mcpUrl: string;
  private readonly token: string;
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(mcpUrl: string, token: string) {
    this.mcpUrl = mcpUrl;
    this.token = token;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    if (this.sessionId) {
      h["mcp-session-id"] = this.sessionId;
      h["mcp-protocol-version"] = "2025-06-18";
    }
    return h;
  }

  async postRaw(method: string, params?: Record<string, unknown>, isNotification = false): Promise<Record<string, unknown> | null> {
    const id = isNotification ? undefined : this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;
    const res = await fetch(this.mcpUrl, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    const newSid = res.headers.get("mcp-session-id");
    if (newSid) this.sessionId = newSid;
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status} on ${method}: ${await res.text()}`);
    }
    if (isNotification || res.status === 202) return null;
    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!text.trim()) return null;
    let rpc: Record<string, unknown> | undefined;
    if (ct.includes("text/event-stream")) {
      for (const rawLine of text.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const data = line.slice("data:".length).trim();
        if (!data) continue;
        try {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          rpc = parsed;
          if (parsed.id === id) break;
        } catch {
          // ignore keepalive
        }
      }
    } else {
      rpc = JSON.parse(text) as Record<string, unknown>;
    }
    if (!rpc) throw new Error(`Empty JSON-RPC response for ${method}`);
    if (rpc.error && typeof rpc.error === "object") {
      const err = rpc.error as { message?: string };
      throw new Error(`JSON-RPC error on ${method}: ${err.message ?? JSON.stringify(err)}`);
    }
    return rpc;
  }

  async initialize(): Promise<{ request: Record<string, unknown>; response: Record<string, unknown> }> {
    const params = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "tstack-fullsend-fixture-recorder", version: "0.1.0" },
    };
    const rpc = await this.postRaw("initialize", params);
    await this.postRaw("notifications/initialized", undefined, true);
    return { request: params, response: (rpc?.result as Record<string, unknown>) ?? {} };
  }

  async listTools(): Promise<ReadonlyArray<Record<string, unknown>>> {
    const rpc = await this.postRaw("tools/list", {});
    const result = (rpc?.result ?? {}) as { tools?: unknown };
    return Array.isArray(result.tools) ? (result.tools as ReadonlyArray<Record<string, unknown>>) : [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const rpc = await this.postRaw("tools/call", { name, arguments: args });
    const result = (rpc?.result ?? {}) as {
      isError?: boolean;
      structuredContent?: unknown;
      content?: ReadonlyArray<{ type?: string; text?: string }>;
    };
    const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
    if (result.isError) {
      throw new Error(`MCP tool ${name} failed: ${textBlock ?? JSON.stringify(result.structuredContent)}`);
    }
    if (result.structuredContent !== undefined) {
      return result.structuredContent as Record<string, unknown>;
    }
    if (textBlock !== undefined) {
      return JSON.parse(textBlock) as Record<string, unknown>;
    }
    return {};
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.sessionId = undefined;
    try {
      await fetch(this.mcpUrl, {
        method: "DELETE",
        headers: { authorization: `Bearer ${this.token}`, "mcp-session-id": sid },
      });
    } catch {
      // best effort
    }
  }
}

export interface RecordFixturesOptions {
  readonly outDir?: string;
  readonly mcpUrl?: string;
  readonly token?: string;
  readonly stateDir?: string;
  readonly skipPendingQuestion?: boolean;
}

export async function recordLiveT3Fixtures(opts: RecordFixturesOptions = {}): Promise<FixtureManifest> {
  const outDir = resolve(opts.outDir ?? DEFAULT_FIXTURE_DIR);
  const stateDir = opts.stateDir ?? join(homedir(), ".local", "state", "tstack-fullsend");
  const rt = opts.mcpUrl ? { origin: opts.mcpUrl.replace(/\/mcp$/u, ""), mcpUrl: opts.mcpUrl } : readServerRuntime();
  let token = opts.token?.trim();
  if (!token) {
    const auth = await authenticateHeadless({
      origin: rt.origin,
      cachePath: join(stateDir, "token-cache.json"),
    });
    token = auth.token;
  }

  const client = new RawRecordingMcpClient(rt.mcpUrl, token);
  const tmpWorkspace = mkdtempSync(join(tmpdir(), "t3-fixture-rec-"));
  const recNonce = randomBytes(6).toString("hex");
  const cid = (suffix: string): string => `fixture-rec-${recNonce}-${suffix}`;
  const sanitizer = new FixtureSanitizer([tmpWorkspace, homedir()]);
  let createdProjectId: string | undefined;

  const toolSchemas = new Map<string, { inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown> }>();
  const toolExchanges = new Map<string, RecordedExchange[]>();
  const addExchange = (tool: string, exchange: RecordedExchange): void => {
    const list = toolExchanges.get(tool) ?? [];
    list.push(exchange);
    toolExchanges.set(tool, list);
  };

  let serverVersion = "unknown";
  let protocolVersion = "2025-06-18";

  try {
    // 1. initialize
    const init = await client.initialize();
    const serverInfo = init.response.serverInfo as { version?: unknown } | undefined;
    if (typeof serverInfo?.version === "string") serverVersion = serverInfo.version;
    if (typeof init.response.protocolVersion === "string") protocolVersion = init.response.protocolVersion;
    addExchange("initialize", {
      name: "handshake",
      description: "MCP initialize handshake",
      request: { method: "initialize", params: sanitizer.sanitizeValue(init.request) as Record<string, unknown> },
      response: sanitizer.sanitizeValue(init.response) as Record<string, unknown>,
    });

    // Capture live tools/list inputSchema + outputSchema
    const tools = await client.listTools();
    for (const t of tools) {
      if (typeof t.name !== "string") continue;
      toolSchemas.set(t.name, {
        ...(typeof t.inputSchema === "object" && t.inputSchema !== null
          ? { inputSchema: t.inputSchema as Record<string, unknown> }
          : {}),
        ...(typeof t.outputSchema === "object" && t.outputSchema !== null
          ? { outputSchema: t.outputSchema as Record<string, unknown> }
          : {}),
      });
    }

    // 2. orchestrator_capabilities
    const capsReq = {};
    const capsRes = await client.callTool("orchestrator_capabilities", capsReq);
    addExchange("orchestrator_capabilities", {
      name: "default",
      description: "Live orchestrator_capabilities discovery response",
      request: { method: "tools/call", params: { name: "orchestrator_capabilities", arguments: capsReq } },
      response: sanitizer.sanitizeValue(capsRes) as Record<string, unknown>,
    });

    // 3. t3_project_create
    const createProjArgs = { title: "t3-fixture-project", workspaceRoot: tmpWorkspace };
    const createdProj = await client.callTool("t3_project_create", createProjArgs);
    createdProjectId = String(createdProj.id);
    addExchange("t3_project_create", {
      name: "create_temp_project",
      description: "Register a temporary workspace project for isolated checkers",
      request: {
        method: "tools/call",
        params: {
          name: "t3_project_create",
          arguments: sanitizer.sanitizeValue(createProjArgs) as Record<string, unknown>,
        },
      },
      response: sanitizer.sanitizeValue(createdProj) as Record<string, unknown>,
    });

    // 4. t3_project_list
    const listProjArgs = { limit: 2 };
    const listProjRes = await client.callTool("t3_project_list", listProjArgs);
    const sanitizedProjList: Record<string, unknown> = {
      projects: Array.isArray(listProjRes.projects)
        ? (listProjRes.projects as Array<Record<string, unknown>>).map((p, idx) =>
            sanitizeProjectRecord(p, idx + 1, sanitizer),
          )
        : [],
      nextCursor: listProjRes.nextCursor ?? null,
    };
    addExchange("t3_project_list", {
      name: "paginated_page",
      description: "Paginated t3_project_list response",
      request: { method: "tools/call", params: { name: "t3_project_list", arguments: listProjArgs } },
      response: sanitizedProjList,
    });

    // 5. t3_thread_launch (idle + deduplicated replay)
    const idleLaunchArgs = {
      projectId: createdProjectId,
      title: "fixture-idle-thread",
      modelSelection: { provider: "codex", model: "gpt-6.2-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      clientRequestId: cid("launch-idle"),
    };
    const idleLaunchRes = await client.callTool("t3_thread_launch", idleLaunchArgs);
    const idleThreadId = String(idleLaunchRes.threadId);
    addExchange("t3_thread_launch", {
      name: "idle",
      description: "Launch an idle thread without an initial message",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_launch", arguments: sanitizer.sanitizeValue(idleLaunchArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(idleLaunchRes) as Record<string, unknown>,
    });

    const idleDedupRes = await client.callTool("t3_thread_launch", idleLaunchArgs);
    addExchange("t3_thread_launch", {
      name: "deduplicated_replay",
      description: "Replaying t3_thread_launch with the same clientRequestId returns the same shape (no deduplicated field)",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_launch", arguments: sanitizer.sanitizeValue(idleLaunchArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(idleDedupRes) as Record<string, unknown>,
    });

    // 6. t3_thread_wait (idle), t3_thread_interrupt (no_active_run), t3_pending_request (list empty)
    const idleWaitArgs = { threadId: idleThreadId, timeoutMs: 500 };
    const idleWaitRes = await client.callTool("t3_thread_wait", idleWaitArgs);
    addExchange("t3_thread_wait", {
      name: "idle",
      description: "Waiting on an idle thread returns immediately with status=idle and runId=null",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_wait", arguments: sanitizer.sanitizeValue(idleWaitArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(idleWaitRes) as Record<string, unknown>,
    });

    const idleInterruptArgs = { threadId: idleThreadId, stop: true, reason: "fixture idle interrupt" };
    const idleInterruptRes = await client.callTool("t3_thread_interrupt", idleInterruptArgs);
    addExchange("t3_thread_interrupt", {
      name: "no_active_run",
      description: "Interrupting an idle thread returns status=no_active_run and runId=null",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_interrupt",
          arguments: sanitizer.sanitizeValue(idleInterruptArgs) as Record<string, unknown>,
        },
      },
      response: sanitizer.sanitizeValue(idleInterruptRes) as Record<string, unknown>,
    });

    const emptyPendingArgs = { action: "list", threadId: idleThreadId };
    const emptyPendingRes = await client.callTool("t3_pending_request", emptyPendingArgs);
    addExchange("t3_pending_request", {
      name: "list_empty",
      description: "Listing pending requests on a thread with none returns empty requestIds array",
      request: {
        method: "tools/call",
        params: {
          name: "t3_pending_request",
          arguments: sanitizer.sanitizeValue(emptyPendingArgs) as Record<string, unknown>,
        },
      },
      response: sanitizer.sanitizeValue(emptyPendingRes) as Record<string, unknown>,
    });

    // 7. Active launch with outputSchema -> wait timeout -> wait completed with t3_submit_output -> read views -> send
    const okSchema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    };
    const activeLaunchArgs = {
      projectId: createdProjectId,
      title: "fixture-active-submit",
      modelSelection: {
        provider: "codex",
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      outputSchema: okSchema,
      message: 'Call t3_submit_output immediately with JSON {"ok":true} and nothing else.',
      clientRequestId: cid("launch-active"),
    };
    const activeLaunchRes = await client.callTool("t3_thread_launch", activeLaunchArgs);
    const activeThreadId = String(activeLaunchRes.threadId);
    const activeRunId = String(activeLaunchRes.runId);
    addExchange("t3_thread_launch", {
      name: "active",
      description: "Launch an active thread with message, modelSelection options, and outputSchema",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_launch",
          arguments: sanitizer.sanitizeValue(activeLaunchArgs) as Record<string, unknown>,
        },
      },
      response: sanitizer.sanitizeValue(activeLaunchRes) as Record<string, unknown>,
    });

    const shortWaitArgs = { threadId: activeThreadId, runId: activeRunId, untilOutput: true, timeoutMs: 50 };
    const shortWaitRes = await client.callTool("t3_thread_wait", shortWaitArgs);
    if (shortWaitRes.timedOut === true) {
      addExchange("t3_thread_wait", {
        name: "timed_out",
        description: "Short t3_thread_wait while run is active returns timedOut=true without output field",
        request: {
          method: "tools/call",
          params: {
            name: "t3_thread_wait",
            arguments: sanitizer.sanitizeValue(shortWaitArgs) as Record<string, unknown>,
          },
        },
        response: sanitizer.sanitizeValue(shortWaitRes) as Record<string, unknown>,
      });
    }

    let doneWaitRes = shortWaitRes;
    const completeWaitArgs = { threadId: activeThreadId, runId: activeRunId, untilOutput: true, timeoutMs: 15_000 };
    for (let i = 0; i < 12 && doneWaitRes.timedOut === true; i += 1) {
      doneWaitRes = await client.callTool("t3_thread_wait", completeWaitArgs);
    }
    if (doneWaitRes.timedOut === true || doneWaitRes.output === undefined || doneWaitRes.output === null) {
      throw new Error(`Active fixture thread did not submit output in time: ${JSON.stringify(doneWaitRes)}`);
    }
    addExchange("t3_thread_wait", {
      name: "completed_with_output",
      description: "Completed t3_thread_wait with structured output submitted via t3_submit_output",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_wait",
          arguments: sanitizer.sanitizeValue(completeWaitArgs) as Record<string, unknown>,
        },
      },
      response: sanitizer.sanitizeValue(doneWaitRes) as Record<string, unknown>,
    });

    // 8. t3_thread_read (messages, activity default, afterPosition, beforePosition, itemId+textOffset)
    const msgReadArgs = { threadId: activeThreadId, view: "messages", limit: 10 };
    const msgReadRes = await client.callTool("t3_thread_read", msgReadArgs);
    addExchange("t3_thread_read", {
      name: "messages_default",
      description: "t3_thread_read view=messages returns nested thread, recentRuns, items, nextPosition, hasMore, earlierPosition",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(msgReadArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(msgReadRes) as Record<string, unknown>,
    });

    const actAfterArgs = { threadId: activeThreadId, view: "activity", afterPosition: -1, limit: 3 };
    const actAfterRes = await client.callTool("t3_thread_read", actAfterArgs);
    addExchange("t3_thread_read", {
      name: "activity_after_position",
      description: "t3_thread_read view=activity with afterPosition=-1 paginates forward ascending",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(actAfterArgs) as Record<string, unknown> },
      },
      response: stripHostSystemNotices(sanitizer.sanitizeValue(actAfterRes) as Record<string, unknown>),
    });

    const actDefaultArgs = { threadId: activeThreadId, view: "activity", limit: 3, maxCharsPerItem: 20 };
    const actDefaultRes = await client.callTool("t3_thread_read", actDefaultArgs);
    addExchange("t3_thread_read", {
      name: "activity_default",
      description: "t3_thread_read view=activity default returns newest window ascending with earlierPosition and truncation",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(actDefaultArgs) as Record<string, unknown> },
      },
      response: stripHostSystemNotices(sanitizer.sanitizeValue(actDefaultRes) as Record<string, unknown>),
    });

    const earlierPos = typeof actDefaultRes.earlierPosition === "number" ? actDefaultRes.earlierPosition : 2;
    const actBeforeArgs = { threadId: activeThreadId, view: "activity", beforePosition: earlierPos, limit: 2 };
    const actBeforeRes = await client.callTool("t3_thread_read", actBeforeArgs);
    addExchange("t3_thread_read", {
      name: "activity_before_position",
      description: "t3_thread_read view=activity with beforePosition paginates backward",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(actBeforeArgs) as Record<string, unknown> },
      },
      response: stripHostSystemNotices(sanitizer.sanitizeValue(actBeforeRes) as Record<string, unknown>),
    });

    const fullActRes = await client.callTool("t3_thread_read", {
      threadId: activeThreadId,
      view: "activity",
      afterPosition: -1,
      limit: 100,
      maxCharsPerItem: 20_000,
    });
    const fullActItems = Array.isArray(fullActRes.items) ? (fullActRes.items as Array<Record<string, unknown>>) : [];
    const submitItem = fullActItems.find(
      (i) => i.type === "dynamic_tool" && typeof i.text === "string" && i.text.includes("t3_submit_output"),
    );
    if (!submitItem) {
      throw new Error("Could not find dynamic_tool t3_submit_output activity item on active fixture thread.");
    }

    // itemId + textOffset continuation on the submitItem
    const contArgs = {
      threadId: activeThreadId,
      view: "activity",
      itemId: String(submitItem.itemId),
      textOffset: 20,
      maxCharsPerItem: 20,
    };
    const contRes = await client.callTool("t3_thread_read", contArgs);
    addExchange("t3_thread_read", {
      name: "activity_item_continuation",
      description: "t3_thread_read with itemId + textOffset returns standard envelope with single-element items array (no top-level item/text)",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(contArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(contRes) as Record<string, unknown>,
    });

    // 9. t3_submit_output fixture (observed via dynamic_tool activity item + wait output)
    const sanitizedSubmitItem = sanitizer.sanitizeValue(submitItem) as Record<string, unknown>;
    const sanitizedSubmitPayload = JSON.parse(String(sanitizedSubmitItem.text)) as Record<string, unknown>;
    addExchange("t3_submit_output", {
      name: "accepted_activity_item",
      description: "In-thread t3_submit_output recorded as a dynamic_tool activity item and surfaced as t3_thread_wait.output",
      request: {
        method: "tools/call",
        params: {
          name: "t3_submit_output",
          arguments: sanitizedSubmitPayload.input as Record<string, unknown>,
        },
      },
      response: {
        activityItem: sanitizedSubmitItem,
        parsedText: sanitizedSubmitPayload,
        waitOutput: sanitizer.sanitizeValue(doneWaitRes.output) as Record<string, unknown>,
      },
    });

    // 10. t3_thread_send (queue + replay)
    const sendArgs = {
      threadId: activeThreadId,
      mode: "queue",
      message: 'Call t3_submit_output with {"ok":true}.',
      outputSchema: okSchema,
      clientRequestId: cid("send-1"),
    };
    const sendRes = await client.callTool("t3_thread_send", sendArgs);
    addExchange("t3_thread_send", {
      name: "queue",
      description: "Queueing a follow-up turn returns threadId, link, messageId, runId, status, delivery",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_send", arguments: sanitizer.sanitizeValue(sendArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(sendRes) as Record<string, unknown>,
    });

    const sendDedupRes = await client.callTool("t3_thread_send", sendArgs);
    addExchange("t3_thread_send", {
      name: "deduplicated_replay",
      description: "Replaying t3_thread_send with the same clientRequestId returns the same shape (no deduplicated field)",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_send", arguments: sanitizer.sanitizeValue(sendArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(sendDedupRes) as Record<string, unknown>,
    });

    // 11. t3_thread_list (by project)
    const listThreadsArgs = { projectId: createdProjectId, limit: 50, includeSubagents: true };
    const listThreadsRes = await client.callTool("t3_thread_list", listThreadsArgs);
    addExchange("t3_thread_list", {
      name: "by_project",
      description: "t3_thread_list scoped to a projectId",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_list",
          arguments: sanitizer.sanitizeValue(listThreadsArgs) as Record<string, unknown>,
        },
      },
      response: sanitizer.sanitizeValue(listThreadsRes) as Record<string, unknown>,
    });

    // 12. Pending user question via ask_question (captures t3_pending_request list/read + waiting activity + active interrupt)
    if (!opts.skipPendingQuestion) {
      const qLaunchRes = await client.callTool("t3_thread_launch", {
        projectId: createdProjectId,
        title: "fixture-pending-question",
        modelSelection: {
          provider: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "low" }],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        message: 'Call the ask_question tool right now with one question "Proceed?" and two options ["Yes", "No"]. Do not run any other tools.',
        clientRequestId: cid("launch-question"),
      });
      const qThreadId = String(qLaunchRes.threadId);
      let capturedPending = false;
      for (let i = 0; i < 20; i += 1) {
        const pListArgs = { action: "list", threadId: qThreadId };
        const pListRes = await client.callTool("t3_pending_request", pListArgs);
        const ids = Array.isArray(pListRes.requestIds) ? (pListRes.requestIds as string[]) : [];
        if (ids.length > 0) {
          addExchange("t3_pending_request", {
            name: "list_non_empty",
            description: "Listing pending requests while a user question is active",
            request: {
              method: "tools/call",
              params: {
                name: "t3_pending_request",
                arguments: sanitizer.sanitizeValue(pListArgs) as Record<string, unknown>,
              },
            },
            response: sanitizer.sanitizeValue(pListRes) as Record<string, unknown>,
          });
          const pReadArgs = { action: "read", threadId: qThreadId, requestId: ids[0]! };
          const pReadRes = await client.callTool("t3_pending_request", pReadArgs);
          addExchange("t3_pending_request", {
            name: "read",
            description: "Reading a pending user question returns requestId and questions array",
            request: {
              method: "tools/call",
              params: {
                name: "t3_pending_request",
                arguments: sanitizer.sanitizeValue(pReadArgs) as Record<string, unknown>,
              },
            },
            response: sanitizer.sanitizeValue(pReadRes) as Record<string, unknown>,
          });
          const waitingActArgs = { threadId: qThreadId, view: "activity", limit: 10 };
          const waitingActRes = await client.callTool("t3_thread_read", waitingActArgs);
          addExchange("t3_thread_read", {
            name: "activity_waiting_request",
            description: "t3_thread_read view=activity while thread has pendingRequestCount=1 and user_input_request item",
            request: {
              method: "tools/call",
              params: {
                name: "t3_thread_read",
                arguments: sanitizer.sanitizeValue(waitingActArgs) as Record<string, unknown>,
              },
            },
            response: stripHostSystemNotices(sanitizer.sanitizeValue(waitingActRes) as Record<string, unknown>),
          });
          const activeIntArgs = {
            threadId: qThreadId,
            stop: true,
            reason: "fixture active interrupt",
            clientRequestId: cid("interrupt-active"),
          };
          const activeIntRes = await client.callTool("t3_thread_interrupt", activeIntArgs);
          addExchange("t3_thread_interrupt", {
            name: "active_run",
            description: "Interrupting an active thread returns status=interrupt_requested and non-null runId",
            request: {
              method: "tools/call",
              params: {
                name: "t3_thread_interrupt",
                arguments: sanitizer.sanitizeValue(activeIntArgs) as Record<string, unknown>,
              },
            },
            response: sanitizer.sanitizeValue(activeIntRes) as Record<string, unknown>,
          });
          capturedPending = true;
          break;
        }
        await Bun.sleep(1000);
      }
      if (!capturedPending) {
        await client.callTool("t3_thread_interrupt", { threadId: qThreadId, stop: true, reason: "cleanup" });
        throw new Error("Timed out waiting for ask_question thread to produce a pending request.");
      }
    }

    // 13. t3_project_delete
    const delArgs = { projectId: createdProjectId, force: true };
    const delRes = await client.callTool("t3_project_delete", delArgs);
    createdProjectId = undefined;
    addExchange("t3_project_delete", {
      name: "force_delete",
      description: "Deleting a temporary project returns the full project record with non-null deletedAt",
      request: {
        method: "tools/call",
        params: { name: "t3_project_delete", arguments: sanitizer.sanitizeValue(delArgs) as Record<string, unknown> },
      },
      response: sanitizer.sanitizeValue(delRes) as Record<string, unknown>,
    });

    // Write sanitized fixture files after scanning every single file for secrets/PII
    const localUser = homedir().split("/").filter(Boolean).at(-1) ?? "";
    const extraForbidden = localUser.length >= 3 ? [localUser] : [];

    mkdirSync(outDir, { recursive: true });
    const sortedTools = [...toolExchanges.keys()].sort();
    for (const tool of sortedTools) {
      const schema = toolSchemas.get(tool);
      const doc: ToolFixtureFile = {
        schemaVersion: 1,
        tool,
        ...(schema?.inputSchema ? { inputSchema: schema.inputSchema } : {}),
        ...(schema?.outputSchema ? { outputSchema: schema.outputSchema } : {}),
        exchanges: toolExchanges.get(tool) ?? [],
      };
      const serialized = `${JSON.stringify(doc, null, 2)}\n`;
      const violations = findFixtureSanitizationViolations(serialized, extraForbidden);
      if (violations.length > 0) {
        throw new Error(`Sanitization failed for fixture '${tool}.json': ${violations.join("; ")}`);
      }
      writeFileSync(join(outDir, `${tool}.json`), serialized, "utf8");
    }

    const manifest: FixtureManifest = {
      schemaVersion: 1,
      t3ServerVersion: serverVersion,
      mcpProtocolVersion: protocolVersion,
      recordedDate: new Date().toISOString().slice(0, 10),
      tools: sortedTools,
    };
    writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return manifest;
  } finally {
    if (createdProjectId) {
      try {
        await client.callTool("t3_project_delete", { projectId: createdProjectId, force: true });
      } catch {
        // best effort cleanup
      }
    }
    rmSync(tmpWorkspace, { recursive: true, force: true });
    await client.close();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let outDir: string | undefined;
  let mcpUrl: string | undefined;
  let stateDir: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--out-dir" && args[i + 1]) {
      outDir = args[++i];
    } else if (a === "--mcp-url" && args[i + 1]) {
      mcpUrl = args[++i];
    } else if (a === "--state-dir" && args[i + 1]) {
      stateDir = args[++i];
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: record-t3-fixtures [--out-dir <dir>] [--mcp-url <url>] [--state-dir <dir>]\n" +
          "Records sanitized real T3 MCP request/response fixtures for every driver tool.",
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  const manifest = await recordLiveT3Fixtures({ outDir, mcpUrl, stateDir });
  console.log(
    `Recorded ${manifest.tools.length} T3 MCP fixture files (T3 server ${manifest.t3ServerVersion}, protocol ${manifest.mcpProtocolVersion}).`,
  );
}
