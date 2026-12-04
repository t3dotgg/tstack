import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type McpAccessLevel = "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface ServerRuntime {
  readonly origin: string;
  readonly mcpUrl: string;
  readonly serverVersion?: string;
  readonly pid?: number;
}

export interface TokenClaims {
  readonly sid: string;
  readonly expMs: number;
  readonly iatMs?: number;
  readonly raw: Record<string, unknown>;
}

export interface CachedTokenRecord {
  readonly origin: string;
  readonly token: string;
  readonly sid: string;
  readonly expiresAtMs: number;
  readonly scope?: string;
}

export interface AuthResult {
  readonly token: string;
  readonly claims: TokenClaims;
  readonly expiresIn?: number;
  readonly scope?: string;
  readonly fromCache: boolean;
}

export interface ModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

export interface CapabilityModelOption {
  readonly id: string;
  readonly values?: ReadonlyArray<string | boolean>;
  readonly default?: string | boolean;
}

export interface CapabilityProvider {
  readonly providerInstanceId: string;
  readonly driverKind?: string;
  readonly models?: ReadonlyArray<{
    readonly id: string;
    readonly label?: string;
    readonly options?: ReadonlyArray<CapabilityModelOption>;
  }>;
  readonly canRunChildTask?: boolean;
  readonly constraints?: ReadonlyArray<string>;
}

export interface OrchestratorCapabilities {
  readonly providers: ReadonlyArray<CapabilityProvider>;
}

export class McpToolError extends Error {
  readonly toolName: string;
  readonly code?: string | number;
  readonly details?: unknown;
  constructor(toolName: string, message: string, opts?: { code?: string | number; details?: unknown }) {
    super(`MCP tool ${toolName} failed: ${message}`);
    this.name = "McpToolError";
    this.toolName = toolName;
    this.code = opts?.code;
    this.details = opts?.details;
  }
}

export function resolveBun(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.BUN?.trim();
  if (explicit) return explicit;
  const fromPath = Bun.which("bun");
  if (fromPath) return fromPath;
  throw new Error("Could not resolve bun from $BUN or PATH.");
}

export function resolveT3Bin(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.T3_BIN?.trim();
  if (explicit) return explicit;
  const fromPath = Bun.which("t3");
  if (fromPath) return fromPath;
  const fallback = join(env.T3CODE_HOME?.trim() || join(homedir(), ".t3"), "bin", "t3");
  if (existsSync(fallback)) return fallback;
  throw new Error(`Could not resolve t3 CLI from $T3_BIN, PATH, or ${fallback}.`);
}

export function readServerRuntime(t3Home?: string): ServerRuntime {
  const home = t3Home?.trim() || process.env.T3CODE_HOME?.trim() || join(homedir(), ".t3");
  const runtimePath = join(home, "userdata", "server-runtime.json");
  const raw = JSON.parse(readFileSync(runtimePath, "utf8")) as Record<string, unknown>;
  const origin = typeof raw.origin === "string" && raw.origin.trim() ? raw.origin.trim().replace(/\/+$/u, "") : "";
  if (!origin) throw new Error(`Missing origin in ${runtimePath}.`);
  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    serverVersion: typeof raw.serverVersion === "string" ? raw.serverVersion : undefined,
    pid: typeof raw.pid === "number" ? raw.pid : undefined,
  };
}

export function decodeTokenClaims(token: string): TokenClaims {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Bearer token must have <base64url-payload>.<signature> format.");
  }
  const jsonText = Buffer.from(parts[0], "base64url").toString("utf8");
  const parsed = JSON.parse(jsonText) as Record<string, unknown>;
  const sid = typeof parsed.sid === "string" && parsed.sid.length > 0 ? parsed.sid : "";
  const exp = typeof parsed.exp === "number" && Number.isFinite(parsed.exp) ? parsed.exp : NaN;
  if (!sid) throw new Error("Token payload missing string 'sid' claim.");
  if (!Number.isFinite(exp)) throw new Error("Token payload missing numeric 'exp' claim.");
  // T3 stores epoch ms; normalize if a server ever emits epoch seconds.
  const expMs = exp < 1e12 ? exp * 1000 : exp;
  const iatRaw = typeof parsed.iat === "number" && Number.isFinite(parsed.iat) ? parsed.iat : undefined;
  const iatMs = iatRaw !== undefined ? (iatRaw < 1e12 ? iatRaw * 1000 : iatRaw) : undefined;
  return { sid, expMs, iatMs, raw: parsed };
}

export function readCachedToken(cachePath: string, expectedOrigin: string, minRemainingMs = 60_000): CachedTokenRecord | null {
  if (!existsSync(cachePath)) return null;
  const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<CachedTokenRecord>;
  if (
    raw.origin !== expectedOrigin ||
    typeof raw.token !== "string" ||
    !raw.token ||
    typeof raw.sid !== "string" ||
    typeof raw.expiresAtMs !== "number"
  ) {
    return null;
  }
  if (raw.expiresAtMs <= Date.now() + minRemainingMs) return null;
  return raw as CachedTokenRecord;
}

export function writeCachedToken(cachePath: string, record: CachedTokenRecord): void {
  mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
  writeFileSync(cachePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  chmodSync(cachePath, 0o600);
}

export function getFileModeOctal(path: string): number {
  return statSync(path).mode & 0o777;
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createPairingCodeViaCli(t3Bin: string, label = "fullsend-driver"): string {
  const proc = Bun.spawnSync([t3Bin, "auth", "pairing", "create", "--ttl", "5m", "--label", label, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`t3 auth pairing create failed (exit ${proc.exitCode}): ${proc.stderr.toString().trim()}`);
  }
  const parsed = JSON.parse(proc.stdout.toString().trim()) as Record<string, unknown>;
  const code =
    typeof parsed.credential === "string"
      ? parsed.credential
      : typeof parsed.token === "string"
        ? parsed.token
        : typeof parsed.code === "string"
          ? parsed.code
          : "";
  if (!code) throw new Error("t3 auth pairing create --json returned no pairing credential field.");
  return code;
}

export function revokeSessionViaCli(t3Bin: string, sid: string): void {
  const proc = Bun.spawnSync([t3Bin, "auth", "session", "revoke", sid], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`t3 auth session revoke failed (exit ${proc.exitCode}): ${proc.stderr.toString().trim()}`);
  }
}

export async function authenticateHeadless(opts: {
  readonly origin: string;
  readonly cachePath: string;
  readonly t3Bin?: string;
  readonly clientName?: string;
  readonly access?: McpAccessLevel;
  readonly forceRefresh?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly createPairingCode?: () => Promise<string> | string;
}): Promise<AuthResult> {
  const origin = opts.origin.replace(/\/+$/u, "");
  if (!opts.forceRefresh) {
    const cached = readCachedToken(opts.cachePath, origin);
    if (cached) {
      return {
        token: cached.token,
        claims: decodeTokenClaims(cached.token),
        scope: cached.scope,
        fromCache: true,
      };
    }
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const redirectUri = "http://127.0.0.1/callback";
  const resource = `${origin}/mcp`;
  const clientName = opts.clientName ?? "tstack-fullsend";
  const access = opts.access ?? "full-access";

  const regRes = await doFetch(`${origin}/oauth/mcp/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
  });
  if (!regRes.ok) throw new Error(`OAuth register failed (${regRes.status}): ${await regRes.text()}`);
  const regJson = (await regRes.json()) as { client_id?: string };
  if (!regJson.client_id) throw new Error("OAuth register response missing client_id.");

  const { verifier, challenge } = createPkcePair();
  const state = randomBytes(16).toString("base64url");
  const pairingCode = opts.createPairingCode
    ? await opts.createPairingCode()
    : createPairingCodeViaCli(opts.t3Bin ?? resolveT3Bin(), clientName);

  const decRes = await doFetch(`${origin}/oauth/mcp/decision`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      authorization: {
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        resource,
      },
      decision: {
        _tag: "pairing-code",
        code: pairingCode,
        access,
      },
    }),
  });
  if (!decRes.ok) throw new Error(`OAuth decision failed (${decRes.status}): ${await decRes.text()}`);
  const decJson = (await decRes.json()) as { redirectTo?: string };
  if (!decJson.redirectTo) throw new Error("OAuth decision response missing redirectTo.");

  const callbackUrl = new URL(decJson.redirectTo);
  const errParam = callbackUrl.searchParams.get("error");
  if (errParam) {
    throw new Error(`OAuth decision returned error=${errParam}: ${callbackUrl.searchParams.get("error_description") ?? ""}`);
  }
  if (callbackUrl.searchParams.get("state") !== state) {
    throw new Error("OAuth decision callback state mismatch.");
  }
  const authCode = callbackUrl.searchParams.get("code");
  if (!authCode) throw new Error("OAuth decision redirect missing authorization code.");

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: authCode,
    redirect_uri: redirectUri,
    client_id: regJson.client_id,
    code_verifier: verifier,
    resource,
  });
  const tokRes = await doFetch(`${origin}/oauth/mcp/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!tokRes.ok) throw new Error(`OAuth token exchange failed (${tokRes.status}): ${await tokRes.text()}`);
  const tokJson = (await tokRes.json()) as {
    access_token?: string;
    token_type?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!tokJson.access_token || tokJson.token_type !== "Bearer" || typeof tokJson.expires_in !== "number") {
    throw new Error("OAuth token response missing access_token, Bearer token_type, or expires_in.");
  }

  const claims = decodeTokenClaims(tokJson.access_token);
  const expectedExpMs = Date.now() + tokJson.expires_in * 1000;
  if (Math.abs(claims.expMs - expectedExpMs) > 120_000) {
    throw new Error(
      `Token exp (${claims.expMs}) disagrees with expires_in (${tokJson.expires_in}s) by more than 120s.`,
    );
  }

  writeCachedToken(opts.cachePath, {
    origin,
    token: tokJson.access_token,
    sid: claims.sid,
    expiresAtMs: claims.expMs,
    scope: tokJson.scope,
  });

  return {
    token: tokJson.access_token,
    claims,
    expiresIn: tokJson.expires_in,
    scope: tokJson.scope,
    fromCache: false,
  };
}

function parseSseJsonRpc(bodyText: string, expectedId: number): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  for (const rawLine of bodyText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice("data:".length).trim();
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      messages.push(parsed);
      if (parsed.id === expectedId) return parsed;
    } catch {
      // Ignore non-JSON SSE keepalives.
    }
  }
  const last = messages.at(-1);
  if (last) return last;
  throw new Error("SSE response contained no JSON-RPC payload.");
}

export class McpClient {
  private readonly mcpUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private sessionId: string | undefined;
  private initialized = false;
  private initResult: Record<string, unknown> | undefined;
  private initPromise: Promise<Record<string, unknown>> | undefined;
  private nextId = 1;

  constructor(opts: { readonly mcpUrl: string; readonly token: string; readonly fetchImpl?: typeof fetch }) {
    this.mcpUrl = opts.mcpUrl;
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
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

  private async postRpc(method: string, params?: Record<string, unknown>, isNotification = false): Promise<Record<string, unknown> | null> {
    const id = isNotification ? undefined : this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;

    const res = await this.fetchImpl(this.mcpUrl, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    const newSession = res.headers.get("mcp-session-id");
    if (newSession) this.sessionId = newSession;

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`MCP HTTP ${res.status} on ${method}: ${errText}`);
    }
    if (isNotification || res.status === 202) return null;

    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!text.trim()) return null;
    const rpc = contentType.includes("text/event-stream")
      ? parseSseJsonRpc(text, id!)
      : (JSON.parse(text) as Record<string, unknown>);
    if (rpc.error && typeof rpc.error === "object") {
      const err = rpc.error as { code?: number; message?: string };
      throw new McpToolError(method, err.message ?? "JSON-RPC error", { code: err.code, details: err });
    }
    return rpc;
  }

  async initialize(clientInfo = { name: "tstack-fullsend", version: "0.1.0" }): Promise<Record<string, unknown>> {
    if (this.initialized) return this.initResult ?? {};
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        const rpc = await this.postRpc("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo,
        });
        await this.postRpc("notifications/initialized", undefined, true);
        const result = (rpc?.result as Record<string, unknown>) ?? {};
        this.initResult = result;
        this.initialized = true;
        return result;
      } catch (err) {
        this.initPromise = undefined;
        this.initResult = undefined;
        this.sessionId = undefined;
        this.initialized = false;
        throw err;
      }
    })();
    return this.initPromise;
  }

  readonly supportsBeforeForwardHook = true as const;

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    hooks?: McpToolCallHooks,
  ): Promise<T> {
    if (!this.initialized) await this.initialize();
    hooks?.onBeforeForward?.();
    const rpc = await this.postRpc("tools/call", { name, arguments: args });
    const result = (rpc?.result ?? {}) as {
      isError?: boolean;
      structuredContent?: unknown;
      content?: ReadonlyArray<{ type?: string; text?: string }>;
    };
    const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
    if (result.isError) {
      throw new McpToolError(name, textBlock ?? JSON.stringify(result.structuredContent ?? "tool error"), {
        details: result.structuredContent ?? textBlock,
      });
    }
    if (result.structuredContent !== undefined) return result.structuredContent as T;
    if (textBlock !== undefined) {
      try {
        return JSON.parse(textBlock) as T;
      } catch {
        return { text: textBlock } as unknown as T;
      }
    }
    return {} as T;
  }

  async close(): Promise<void> {
    this.initPromise = undefined;
    this.initResult = undefined;
    this.initialized = false;
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.sessionId = undefined;
    try {
      await this.fetchImpl(this.mcpUrl, {
        method: "DELETE",
        headers: { authorization: `Bearer ${this.token}`, "mcp-session-id": sid },
      });
    } catch {
      // Best-effort session teardown.
    }
  }
}

const BANNED_MODEL_PATTERNS = [/^grok-4\.6(?:$|[-._])/iu];
const UNPINNED_ALIASES = new Set(["latest", "default", "auto", "current", "stable"]);

export function validateModelPolicy(
  selection: ModelSelection,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const providerId = selection.provider.trim();
  const modelId = selection.model.trim();
  if (!providerId || !modelId) {
    return { ok: false, reason: "Provider and model must both be non-empty pinned IDs." };
  }
  if (UNPINNED_ALIASES.has(modelId.toLowerCase())) {
    return { ok: false, reason: `Unpinned model alias '${modelId}' is rejected by lock.` };
  }
  if (BANNED_MODEL_PATTERNS.some((re) => re.test(modelId))) {
    return { ok: false, reason: `Banned model '${modelId}' is rejected by lock (never Grok 4.6).` };
  }
  return { ok: true };
}

export function validateModelSelection(
  selection: ModelSelection,
  capabilities: OrchestratorCapabilities,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const policy = validateModelPolicy(selection);
  if (!policy.ok) return policy;
  const providerId = selection.provider.trim();
  const modelId = selection.model.trim();
  const provider = capabilities.providers.find((p) => p.providerInstanceId === providerId);
  if (!provider) {
    return { ok: false, reason: `Provider '${providerId}' is not present in orchestrator_capabilities.` };
  }
  const disabledConstraint = provider.constraints?.find((c) => /disabled/iu.test(c));
  if (provider.canRunChildTask === false || disabledConstraint) {
    return {
      ok: false,
      reason: `Provider '${providerId}' is disabled or unavailable (${disabledConstraint ?? "canRunChildTask=false"}).`,
    };
  }
  const models = provider.models ?? [];
  const matchedModel = models.find((m) => m.id === modelId);
  if (!matchedModel) {
    return {
      ok: false,
      reason: `Model '${modelId}' is not advertised under enabled provider '${providerId}'.`,
    };
  }
  if (selection.options && matchedModel.options) {
    for (const opt of selection.options) {
      const advertised = matchedModel.options.find((a) => a.id === opt.id);
      if (!advertised) {
        return {
          ok: false,
          reason: `Option '${opt.id}' is not advertised for '${providerId}/${modelId}'.`,
        };
      }
      if (advertised.values && !advertised.values.includes(opt.value)) {
        return {
          ok: false,
          reason: `Option '${opt.id}=${String(opt.value)}' is not allowed for '${providerId}/${modelId}'.`,
        };
      }
    }
  }
  return { ok: true };
}

export interface McpToolCallHooks {
  /** Invoked strictly after all local guards (e.g. token expiry, initialization) pass and immediately before forwarding the RPC. */
  readonly onBeforeForward?: () => void;
}

export interface McpToolCaller {
  readonly supportsBeforeForwardHook?: true;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    hooks?: McpToolCallHooks,
  ): Promise<Record<string, unknown>>;
}

export interface CreatedT3Project {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot?: string;
}

export async function createProject(
  client: McpToolCaller,
  params: { readonly title: string; readonly workspaceRoot: string },
): Promise<CreatedT3Project> {
  const res = await client.callTool("t3_project_create", params);
  const id = typeof res.id === "string" && res.id.trim() ? res.id.trim() : "";
  if (!id) throw new Error("t3_project_create returned no project id.");
  return {
    id,
    title: typeof res.title === "string" ? res.title : params.title,
    workspaceRoot: typeof res.workspaceRoot === "string" ? res.workspaceRoot : params.workspaceRoot,
  };
}

export async function deleteProject(
  client: McpToolCaller,
  projectId: string,
  force = true,
): Promise<void> {
  await client.callTool("t3_project_delete", { projectId, force });
}

export async function launchGuardedThread(
  client: McpToolCaller,
  capabilities: OrchestratorCapabilities,
  params: Record<string, unknown> & { readonly modelSelection: ModelSelection },
  hooks?: McpToolCallHooks,
): Promise<Record<string, unknown>> {
  const verdict = validateModelSelection(params.modelSelection, capabilities);
  if (!verdict.ok) {
    throw new Error(`Model lock rejected launch: ${verdict.reason}`);
  }
  return client.callTool("t3_thread_launch", params, hooks);
}

export type StallReason = "stalled_on_approval" | "wait_timeout";

export interface PendingRequestDetail {
  readonly id?: string;
  readonly kind: "question" | "approval" | "unknown";
  readonly title?: string;
  readonly detail?: string;
}

export interface ThreadStalledErrorInit {
  readonly stopReason: StallReason;
  readonly threadId: string;
  readonly runId?: string;
  readonly pendingRequestCount: number;
  readonly pendingRequests?: ReadonlyArray<PendingRequestDetail>;
  readonly threadStatus?: string;
  readonly stage?: string;
  readonly idleMissingOutput?: boolean;
  readonly question: string;
  readonly message?: string;
}

export class ThreadStalledError extends Error {
  readonly stopReason: StallReason;
  readonly threadId: string;
  readonly runId?: string;
  readonly pendingRequestCount: number;
  readonly pendingRequests?: ReadonlyArray<PendingRequestDetail>;
  readonly threadStatus?: string;
  readonly stage?: string;
  readonly idleMissingOutput: boolean;
  readonly question: string;

  constructor(init: ThreadStalledErrorInit) {
    super(init.message ?? init.question);
    this.name = "ThreadStalledError";
    this.stopReason = init.stopReason;
    this.threadId = init.threadId;
    this.runId = init.runId;
    this.pendingRequestCount = init.pendingRequestCount;
    this.pendingRequests = init.pendingRequests && init.pendingRequests.length > 0 ? [...init.pendingRequests] : undefined;
    this.threadStatus = init.threadStatus;
    this.stage = init.stage;
    this.idleMissingOutput = init.idleMissingOutput === true;
    this.question = init.question;
  }
}

export class TokenExpiredError extends Error {
  readonly rpcName?: string;
  readonly tokenSid?: string;
  readonly tokenExpiresAt?: string;

  constructor(message: string, opts?: { readonly rpcName?: string; readonly tokenSid?: string; readonly tokenExpiresAt?: string }) {
    super(message);
    this.name = "TokenExpiredError";
    this.rpcName = opts?.rpcName;
    this.tokenSid = opts?.tokenSid;
    this.tokenExpiresAt = opts?.tokenExpiresAt;
  }
}

export class WaitAbortedError extends Error {
  readonly threadId: string;
  readonly stage?: string;

  constructor(threadId: string, stage?: string, message?: string) {
    super(message ?? `Wait aborted for thread '${threadId}'${stage ? ` in stage '${stage}'` : ""}.`);
    this.name = "WaitAbortedError";
    this.threadId = threadId;
    this.stage = stage;
  }
}

export type CheckerCapKind = "no_progress" | "wall_timeout";

export interface CheckerCapExceededErrorInit {
  readonly capKind: CheckerCapKind;
  readonly threadId: string;
  readonly runId?: string;
  readonly elapsedMs: number;
  readonly capMs: number;
  readonly lastItemCount?: number;
  readonly stage?: string;
  readonly message?: string;
}

export class CheckerCapExceededError extends Error {
  readonly capKind: CheckerCapKind;
  readonly threadId: string;
  readonly runId?: string;
  readonly elapsedMs: number;
  readonly capMs: number;
  readonly lastItemCount?: number;
  readonly stage?: string;

  constructor(init: CheckerCapExceededErrorInit) {
    const label = init.capKind === "no_progress" ? "no-progress cap" : "wall-time cap";
    const stageText = init.stage ? ` in stage '${init.stage}'` : "";
    super(
      init.message ??
        `Checker thread '${init.threadId}'${stageText} exceeded ${label} (${init.elapsedMs}ms >= ${init.capMs}ms).`,
    );
    this.name = "CheckerCapExceededError";
    this.capKind = init.capKind;
    this.threadId = init.threadId;
    this.runId = init.runId;
    this.elapsedMs = init.elapsedMs;
    this.capMs = init.capMs;
    this.lastItemCount = init.lastItemCount;
    this.stage = init.stage;
  }
}

export async function interruptThread(
  client: McpToolCaller,
  params: {
    readonly threadId: string;
    readonly reason?: string;
    readonly stop?: boolean;
    readonly clientRequestId?: string;
  },
): Promise<Record<string, unknown>> {
  const tid = params.threadId.trim();
  if (!tid) {
    throw new Error("interruptThread requires a non-empty threadId.");
  }
  return client.callTool("t3_thread_interrupt", {
    threadId: tid,
    stop: params.stop ?? true,
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.clientRequestId ? { clientRequestId: params.clientRequestId } : {}),
  });
}

export interface ThreadReadInspection {
  readonly pendingRequestCount: number;
  readonly threadStatus?: string;
  readonly runStatus?: string;
  readonly latestRunId?: string;
  readonly activeRunId?: string;
  readonly itemCount?: number;
  readonly inspected: boolean;
}

function readOptionalTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export async function inspectThreadStallState(
  client: McpToolCaller,
  threadId: string,
  runId?: string,
): Promise<ThreadReadInspection> {
  const read = await client.callTool("t3_thread_read", {
    threadId,
    view: "messages",
    limit: 1,
  });
  const nestedThread =
    typeof read.thread === "object" && read.thread !== null && !Array.isArray(read.thread)
      ? (read.thread as Record<string, unknown>)
      : undefined;
  const rawCount =
    typeof nestedThread?.pendingRequestCount === "number"
      ? nestedThread.pendingRequestCount
      : typeof read.pendingRequestCount === "number"
        ? read.pendingRequestCount
        : 0;
  const pendingRequestCount = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;
  const threadStatus =
    readOptionalTrimmedString(nestedThread?.status) ?? readOptionalTrimmedString(read.status);
  const latestRunId =
    readOptionalTrimmedString(nestedThread?.latestRunId) ?? readOptionalTrimmedString(read.latestRunId);
  const activeRunId =
    readOptionalTrimmedString(nestedThread?.activeRunId) ?? readOptionalTrimmedString(read.activeRunId);
  const rawItemCount =
    typeof nestedThread?.itemCount === "number"
      ? nestedThread.itemCount
      : typeof read.itemCount === "number"
        ? read.itemCount
        : undefined;
  let itemCount: number | undefined =
    typeof rawItemCount === "number" && Number.isInteger(rawItemCount) && rawItemCount >= 0
      ? rawItemCount
      : undefined;
  if (itemCount === undefined && Array.isArray(read.items) && read.items.length > 0) {
    let maxPos = -1;
    for (const item of read.items) {
      if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        const pos = (item as Record<string, unknown>).position;
        if (typeof pos === "number" && Number.isInteger(pos) && pos > maxPos) {
          maxPos = pos;
        }
      }
    }
    if (maxPos >= 0) itemCount = maxPos + 1;
  }
  let runStatus: string | undefined;
  if (runId) {
    const runLists: ReadonlyArray<unknown> = [
      ...(Array.isArray(read.recentRuns) ? read.recentRuns : []),
      ...(Array.isArray(read.runs) ? read.runs : []),
    ];
    for (const run of runLists) {
      if (typeof run === "object" && run !== null && !Array.isArray(run)) {
        const rec = run as Record<string, unknown>;
        const recRunId = readOptionalTrimmedString(rec.runId) ?? readOptionalTrimmedString(rec.id);
        if (recRunId === runId) {
          runStatus = readOptionalTrimmedString(rec.status);
          if (runStatus) break;
        }
      }
    }
  }
  return {
    pendingRequestCount,
    ...(threadStatus ? { threadStatus } : {}),
    ...(runStatus ? { runStatus } : {}),
    ...(latestRunId ? { latestRunId } : {}),
    ...(activeRunId ? { activeRunId } : {}),
    ...(itemCount !== undefined ? { itemCount } : {}),
    inspected: true,
  };
}

function summarizePendingRequestDetails(details: ReadonlyArray<PendingRequestDetail>): string {
  if (details.length === 0) return "";
  const parts = details.map((d) => {
    const label = [d.kind, d.id ? `#${d.id}` : undefined].filter(Boolean).join(" ");
    const text = [d.title, d.detail].filter(Boolean).join(": ").slice(0, 180);
    return text ? `[${label}] ${text}` : `[${label}]`;
  });
  return ` Pending details: ${parts.join("; ")}.`;
}

const ACTIONABLE_PENDING_ITEM_STATUSES = new Set([
  "pending",
  "waiting",
  "open",
  "active",
  "requested",
  "awaiting_approval",
  "awaiting_input",
]);

function extractPendingQuestionDetail(
  rec: Record<string, unknown>,
  fallbackId?: string,
): PendingRequestDetail | undefined {
  const id =
    readOptionalTrimmedString(rec.requestId) ??
    readOptionalTrimmedString(rec.id) ??
    fallbackId;
  let title =
    readOptionalTrimmedString(rec.title) ??
    readOptionalTrimmedString(rec.summary) ??
    readOptionalTrimmedString(rec.question);
  let detail =
    readOptionalTrimmedString(rec.prompt) ??
    readOptionalTrimmedString(rec.text) ??
    readOptionalTrimmedString(rec.command);
  if (!title && Array.isArray(rec.questions)) {
    const firstQ = rec.questions.find(
      (q): q is Record<string, unknown> => typeof q === "object" && q !== null && !Array.isArray(q),
    );
    if (firstQ) {
      title =
        readOptionalTrimmedString(firstQ.header) ??
        readOptionalTrimmedString(firstQ.title) ??
        readOptionalTrimmedString(firstQ.question);
      if (!detail) {
        detail = readOptionalTrimmedString(firstQ.question) ?? readOptionalTrimmedString(firstQ.prompt);
      }
    }
  }
  const rawKind = (readOptionalTrimmedString(rec.kind) ?? readOptionalTrimmedString(rec.type) ?? "").toLowerCase();
  const kind: PendingRequestDetail["kind"] =
    rawKind.includes("approval") || rawKind.includes("permission")
      ? "approval"
      : rawKind.includes("question") || rawKind === ""
        ? "question"
        : "unknown";
  if (!id && !title && !detail) return undefined;
  return {
    ...(id ? { id } : {}),
    kind,
    ...(title ? { title: title.slice(0, 200) } : {}),
    ...(detail && detail !== title ? { detail: detail.slice(0, 300) } : {}),
  };
}

function pendingQuestionSignatures(
  item: PendingRequestDetail,
  rawQuestions?: ReadonlyArray<unknown>,
): ReadonlyArray<string> {
  const sigs: string[] = [];
  if (rawQuestions && rawQuestions.length > 0) {
    const normalized = rawQuestions.map((q) => {
      if (typeof q === "object" && q !== null && !Array.isArray(q)) {
        const rec = q as Record<string, unknown>;
        return [
          (readOptionalTrimmedString(rec.header) ?? "").toLowerCase(),
          (readOptionalTrimmedString(rec.title) ?? "").toLowerCase(),
          (readOptionalTrimmedString(rec.question) ?? "").toLowerCase(),
          (readOptionalTrimmedString(rec.prompt) ?? "").toLowerCase(),
        ];
      }
      return [String(q).trim().toLowerCase()];
    });
    sigs.push(`questions|${JSON.stringify(normalized)}`);
  }
  if ((!rawQuestions || rawQuestions.length <= 1) && (item.title || item.detail)) {
    sigs.push(`${item.kind}|${(item.title ?? "").trim().toLowerCase()}|${(item.detail ?? "").trim().toLowerCase()}`);
  }
  return sigs;
}

export interface PendingRequestInspection {
  readonly pendingRequests: ReadonlyArray<PendingRequestDetail>;
  readonly observedPendingCount: number;
}

/**
 * Best-effort inspection of pending approvals / questions on a stalled thread so `run_stopped`
 * journals actionable request details without ever blocking or masking `stalled_on_approval`.
 */
export async function inspectPendingRequestDetails(
  client: McpToolCaller,
  threadId: string,
  runId?: string,
): Promise<PendingRequestInspection> {
  const details: PendingRequestDetail[] = [];
  let observedPendingCount = 0;
  const seenIds = new Set<string>();
  const seenPendingRequestSignatures = new Set<string>();
  const pushUnique = (
    item: PendingRequestDetail,
    opts?: {
      readonly extraIds?: ReadonlyArray<string>;
      readonly rawQuestions?: ReadonlyArray<unknown>;
      readonly dedupeByPendingSignature?: boolean;
    },
  ): void => {
    if (details.length >= 5) return;
    if (item.id && seenIds.has(item.id)) return;
    if (opts?.extraIds?.some((eid) => seenIds.has(eid))) return;
    const sigs = pendingQuestionSignatures(item, opts?.rawQuestions);
    if (opts?.dedupeByPendingSignature && sigs.some((sig) => seenPendingRequestSignatures.has(sig))) return;
    if (item.id) seenIds.add(item.id);
    if (opts?.extraIds) {
      for (const eid of opts.extraIds) {
        if (eid) seenIds.add(eid);
      }
    }
    if (!opts?.dedupeByPendingSignature) {
      for (const sig of sigs) seenPendingRequestSignatures.add(sig);
    }
    details.push(item);
  };

  try {
    const listed = await client.callTool("t3_pending_request", { action: "list", threadId });
    const rawList: unknown[] = [];
    if (Array.isArray(listed.requestIds)) rawList.push(...listed.requestIds);
    if (Array.isArray(listed.requests)) rawList.push(...listed.requests);
    if (Array.isArray(listed.pendingRequests)) rawList.push(...listed.pendingRequests);
    if (Array.isArray(listed.items)) rawList.push(...listed.items);

    for (const entry of rawList) {
      if (details.length >= 5) break;
      if (typeof entry === "string" && entry.trim()) {
        const reqId = entry.trim();
        if (seenIds.has(reqId)) continue;
        let readItem: PendingRequestDetail | undefined;
        let readQuestions: ReadonlyArray<unknown> | undefined;
        try {
          const readRes = await client.callTool("t3_pending_request", {
            action: "read",
            threadId,
            requestId: reqId,
          });
          const nested =
            typeof readRes.request === "object" && readRes.request !== null && !Array.isArray(readRes.request)
              ? (readRes.request as Record<string, unknown>)
              : readRes;
          if (Array.isArray(nested.questions)) readQuestions = nested.questions;
          readItem = extractPendingQuestionDetail(nested, reqId);
        } catch (readErr) {
          if (
            readErr instanceof TokenExpiredError ||
            readErr instanceof WaitAbortedError ||
            readErr instanceof CheckerCapExceededError
          ) {
            throw readErr;
          }
        }
        pushUnique(readItem ?? { id: reqId, kind: "question" }, { rawQuestions: readQuestions });
      } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const extracted = extractPendingQuestionDetail(rec);
        if (extracted) {
          pushUnique(extracted, {
            rawQuestions: Array.isArray(rec.questions) ? rec.questions : undefined,
          });
        }
      }
    }
  } catch (err) {
    if (
      err instanceof TokenExpiredError ||
      err instanceof WaitAbortedError ||
      err instanceof CheckerCapExceededError
    ) {
      throw err;
    }
  }

  try {
    const activity = await client.callTool("t3_thread_read", {
      threadId,
      view: "activity",
      limit: 25,
    });
    const nestedThread =
      typeof activity.thread === "object" && activity.thread !== null && !Array.isArray(activity.thread)
        ? (activity.thread as Record<string, unknown>)
        : undefined;
    const rawPendingCount =
      typeof nestedThread?.pendingRequestCount === "number"
        ? nestedThread.pendingRequestCount
        : typeof activity.pendingRequestCount === "number"
          ? activity.pendingRequestCount
          : 0;
    if (Number.isInteger(rawPendingCount) && rawPendingCount > observedPendingCount) {
      observedPendingCount = rawPendingCount;
    }
    const items = Array.isArray(activity.items) ? activity.items : [];
    for (const entry of items) {
      if (details.length >= 5) break;
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const itemRunId = readOptionalTrimmedString(rec.runId);
      if (runId && itemRunId && itemRunId !== runId) continue;
      const rawStatus = (readOptionalTrimmedString(rec.status) ?? "").toLowerCase();
      if (rawStatus && !ACTIONABLE_PENDING_ITEM_STATUSES.has(rawStatus)) continue;
      const rawType = (
        readOptionalTrimmedString(rec.kind) ??
        readOptionalTrimmedString(rec.type) ??
        readOptionalTrimmedString(rec.itemType) ??
        ""
      ).toLowerCase();
      const isRequestType =
        rawType.includes("approval") ||
        rawType.includes("permission") ||
        rawType.includes("request") ||
        rawType.includes("question") ||
        rawType.includes("user_input");
      const isWaitingStatus = rawStatus !== "" && ACTIONABLE_PENDING_ITEM_STATUSES.has(rawStatus);
      if (!isRequestType && !isWaitingStatus) continue;
      const nestedObj = (key: string): Record<string, unknown> | undefined => {
        const v = rec[key];
        return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
      };
      let parsedTextRequestId: string | undefined;
      let parsedQuestions: ReadonlyArray<unknown> | undefined = Array.isArray(rec.questions) ? rec.questions : undefined;
      let parsedQuestionDetail: PendingRequestDetail | undefined;
      const rawText = readOptionalTrimmedString(rec.text);
      if (rawText?.startsWith("[")) {
        try {
          const parsed = JSON.parse(rawText) as unknown;
          if (Array.isArray(parsed)) {
            parsedQuestions = parsed;
            parsedQuestionDetail = extractPendingQuestionDetail({ questions: parsed });
          }
        } catch {
          // Plain non-JSON text; ignore.
        }
      } else if (rawText?.startsWith("{")) {
        try {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedTextRequestId =
              readOptionalTrimmedString(parsed.requestId) ?? readOptionalTrimmedString(parsed.id);
            if (Array.isArray(parsed.questions)) parsedQuestions = parsed.questions;
            parsedQuestionDetail = extractPendingQuestionDetail(parsed);
          }
        } catch {
          // Plain non-JSON text; ignore.
        }
      } else if (parsedQuestions) {
        parsedQuestionDetail = extractPendingQuestionDetail({ questions: parsedQuestions });
      }
      const reqId =
        readOptionalTrimmedString(rec.requestId) ??
        readOptionalTrimmedString(nestedObj("data")?.requestId) ??
        readOptionalTrimmedString(nestedObj("input")?.requestId) ??
        readOptionalTrimmedString(nestedObj("payload")?.requestId) ??
        parsedTextRequestId;
      const itemId = readOptionalTrimmedString(rec.itemId) ?? readOptionalTrimmedString(rec.id);
      const id = reqId ?? itemId;
      const title =
        readOptionalTrimmedString(rec.title) ??
        readOptionalTrimmedString(rec.toolName) ??
        readOptionalTrimmedString(rec.summary) ??
        parsedQuestionDetail?.title;
      const detail =
        readOptionalTrimmedString(rec.command) ??
        parsedQuestionDetail?.detail ??
        (parsedQuestionDetail ? undefined : rawText) ??
        readOptionalTrimmedString(rec.detail) ??
        readOptionalTrimmedString(rec.message);
      const kind: PendingRequestDetail["kind"] =
        rawType.includes("approval") || rawType.includes("permission")
          ? "approval"
          : rawType.includes("question") || rawType.includes("user_input")
            ? "question"
            : "unknown";
      if (id || title || detail) {
        pushUnique(
          {
            ...(id ? { id } : {}),
            kind,
            ...(title ? { title: title.slice(0, 200) } : {}),
            ...(detail && detail !== title ? { detail: detail.slice(0, 300) } : {}),
          },
          {
            extraIds: [reqId, itemId].filter((v): v is string => Boolean(v)),
            rawQuestions: parsedQuestions,
            dedupeByPendingSignature: true,
          },
        );
      }
    }
  } catch (err) {
    if (
      err instanceof TokenExpiredError ||
      err instanceof WaitAbortedError ||
      err instanceof CheckerCapExceededError
    ) {
      throw err;
    }
  }

  return {
    pendingRequests: details,
    observedPendingCount,
  };
}

export interface WaitWithStallDetectionParams {
  readonly threadId: string;
  readonly runId?: string;
  readonly untilOutput?: boolean;
  readonly timeoutMs?: number;
  readonly pollCapMs?: number;
  readonly pollBackoffMs?: number;
  /**
   * Fix C (R-P1): default `true` — per-wait timeout is strictly a polling interval and
   * automatically re-waits while the thread is still working (`pendingRequestCount === 0`
   * and `status !== "waiting"`). Pass `false` only in skeleton mode where `wait_timeout`
   * remains an explicit resumable timeout.
   */
  readonly rewaitOnTimeout?: boolean;
  /**
   * Fix H: when `true` (used by checkers), an idle completed run missing required output
   * (`untilOutput: true`, `status === "completed"`, `activeRunId === null`, `pendingRequestCount === 0`)
   * performs at most one brief confirmation wait (<= 1s) and then surfaces `ThreadStalledError`
   * with `idleMissingOutput: true` immediately instead of sitting idle until `timeoutMs`.
   */
  readonly failFastOnIdleMissingOutput?: boolean;
  /**
   * Fix D (R-P5): optional runaway caps (sourced from lock.json checkerCaps for checkers).
   * - `noProgressTimeoutMs`: abort with CheckerCapExceededError("no_progress") when no new
   *   items appear on the thread for this duration.
   * - `wallTimeoutMs`: abort with CheckerCapExceededError("wall_timeout") when total wait
   *   wall time reaches this duration regardless of activity.
   */
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  readonly initialWaitStartMs?: number;
  readonly initialLastProgressAtMs?: number;
  readonly initialLastItemCount?: number;
  /**
   * Fix H: when true (repair turn whose dispatch-time itemCount read was interrupted or failed),
   * the first successful activity sample establishes `lastObservedItemCount` WITHOUT resetting
   * `lastProgressAt`, so pre-repair thread items can never count as repair progress.
   */
  readonly baselinePending?: boolean;
  readonly onProgress?: (info: { readonly itemCount: number; readonly observedAtMs: number }) => void;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Optional deterministic timer scheduler for tests; returns a cancel function.
   * When omitted on the real clock (`now === undefined`), defaults to `setTimeout`/`clearTimeout`.
   */
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
  readonly stage?: string;
  readonly timeoutMessage?: string;
}

export interface WallBudgetGuard {
  readonly check: () => void;
  readonly race: <T>(promise: Promise<T>) => Promise<T>;
}

export function createWallBudgetGuard(params: {
  readonly threadId: string;
  readonly runId?: string;
  readonly waitStartMs: number;
  readonly wallTimeoutMs?: number;
  readonly stage?: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
}): WallBudgetGuard {
  const now = params.now ?? Date.now;
  const useLocalTimers = params.scheduleTimer !== undefined || params.now === undefined;
  const scheduleFn =
    params.scheduleTimer ??
    ((cb: () => void, delayMs: number): (() => void) => {
      const t = setTimeout(cb, delayMs);
      return () => clearTimeout(t);
    });
  const wallTimeoutMs = params.wallTimeoutMs;
  const wallDeadline = wallTimeoutMs !== undefined ? params.waitStartMs + wallTimeoutMs : undefined;

  const makeWallError = (currentNow: number): CheckerCapExceededError =>
    new CheckerCapExceededError({
      capKind: "wall_timeout",
      threadId: params.threadId,
      runId: params.runId,
      elapsedMs: currentNow - params.waitStartMs,
      capMs: wallTimeoutMs!,
      stage: params.stage,
    });

  const check = (): void => {
    const currentNow = now();
    if (wallDeadline !== undefined && wallTimeoutMs !== undefined && currentNow >= wallDeadline) {
      throw makeWallError(currentNow);
    }
  };

  const race = <T>(promise: Promise<T>): Promise<T> => {
    const guarded = raceWithAbort(promise, params.signal, params.threadId, params.stage);
    if (!useLocalTimers || wallDeadline === undefined || wallTimeoutMs === undefined) {
      return guarded;
    }
    const remaining = wallDeadline - now();
    if (remaining <= 0) {
      guarded.catch(() => {});
      return Promise.reject(makeWallError(now()));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cancel = scheduleFn(() => {
        if (settled) return;
        settled = true;
        guarded.catch(() => {});
        reject(makeWallError(now()));
      }, remaining);
      guarded.then(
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
  };

  return { check, race };
}

const ACTIVE_THREAD_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export type ThreadIdleClassification = "idle" | "active" | "unknown";

/**
 * General rule ("unknown is not idle"): every decision on thread state (repair, retry, delete)
 * MUST classify a `ThreadReadInspection` through this single helper.
 * - `"unknown"`: inspection failed (`!inspected`) or reported neither `threadStatus` nor `runStatus`
 *   with no active indicators. NEVER act (repair, retry, delete) on `"unknown"`.
 * - `"active"`: `pendingRequestCount > 0`, `activeRunId` is present, or `threadStatus`/`runStatus`
 *   is an active status.
 * - `"idle"`: inspection succeeded, no pending requests or `activeRunId`, and at least one
 *   non-active status (`runStatus` or `threadStatus`) was observed.
 */
export function classifyThreadInspectionIdleState(insp: ThreadReadInspection): ThreadIdleClassification {
  if (!insp.inspected) return "unknown";
  if (insp.pendingRequestCount > 0 || Boolean(insp.activeRunId)) return "active";
  if (
    (insp.threadStatus !== undefined && ACTIVE_THREAD_STATUSES.has(insp.threadStatus)) ||
    (insp.runStatus !== undefined && ACTIVE_THREAD_STATUSES.has(insp.runStatus))
  ) {
    return "active";
  }
  if (insp.runStatus === undefined && insp.threadStatus === undefined) {
    return "unknown";
  }
  return "idle";
}

function buildWaitAbortedError(
  _signal: AbortSignal | undefined,
  threadId: string,
  stage?: string,
): WaitAbortedError {
  return new WaitAbortedError(threadId, stage);
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  threadId: string,
  stage?: string,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(buildWaitAbortedError(signal, threadId, stage));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => {});
      reject(buildWaitAbortedError(signal, threadId, stage));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function sleepWithAbort(
  ms: number,
  signal: AbortSignal | undefined,
  threadId: string,
  stage?: string,
): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.reject(buildWaitAbortedError(signal, threadId, stage));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(buildWaitAbortedError(signal, threadId, stage));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Shared stall-aware wait helper (proof row 5 + Design §2 + Fix C R-P1).
 * Polls `t3_thread_wait` in bounded slices; whenever a wait slice times out,
 * inspects `t3_thread_read` for structured `pendingRequestCount > 0` or
 * `status === "waiting"` and immediately stops with `stalled_on_approval`.
 * When `rewaitOnTimeout` is true (default), active runs and pending restart
 * continuations re-wait automatically until T3 settles them; an idle completed
 * run that still owes required output (`untilOutput: true`) preserves the
 * resumable `wait_timeout` deadline so the owner can intervene.
 */
export async function waitWithStallDetection(
  client: McpToolCaller,
  params: WaitWithStallDetectionParams,
): Promise<Record<string, unknown>> {
  const rewaitOnTimeout = params.rewaitOnTimeout ?? true;
  const totalTimeoutMs = params.timeoutMs ?? 300_000;
  // T3's t3_thread_wait defaults to / caps slices at 15s; matching that prevents false fast-exit timeouts.
  const pollCapMs = params.pollCapMs ?? Math.min(15_000, totalTimeoutMs);
  const untilOutput = params.untilOutput ?? true;
  const now = params.now ?? Date.now;
  const useLocalTimers = params.scheduleTimer !== undefined || params.now === undefined;
  const scheduleFn =
    params.scheduleTimer ??
    ((cb: () => void, delayMs: number): (() => void) => {
      const t = setTimeout(cb, delayMs);
      return () => clearTimeout(t);
    });
  const sleep = (ms: number): Promise<void> =>
    params.sleep
      ? raceWithAbort(params.sleep(ms, params.signal), params.signal, params.threadId, params.stage)
      : sleepWithAbort(ms, params.signal, params.threadId, params.stage);
  const waitStart = params.initialWaitStartMs ?? now();
  const deadline = now() + totalTimeoutMs;
  const wallTimeoutMs = params.wallTimeoutMs;
  const noProgressTimeoutMs = params.noProgressTimeoutMs;
  const wallDeadline = wallTimeoutMs !== undefined ? waitStart + wallTimeoutMs : undefined;
  let lastProgressAt = params.initialLastProgressAtMs ?? waitStart;
  let lastObservedItemCount: number | undefined = params.initialLastItemCount;
  let activeRunId = readOptionalTrimmedString(params.runId);
  let deadlineBounded = !rewaitOnTimeout;

  const nextCapDeadline = (): number | undefined => {
    const noProgressDeadline = noProgressTimeoutMs !== undefined ? lastProgressAt + noProgressTimeoutMs : undefined;
    if (wallDeadline !== undefined && noProgressDeadline !== undefined) {
      return Math.min(wallDeadline, noProgressDeadline);
    }
    return wallDeadline ?? noProgressDeadline;
  };

  const makeWallCapError = (currentNow: number): CheckerCapExceededError =>
    new CheckerCapExceededError({
      capKind: "wall_timeout",
      threadId: params.threadId,
      runId: activeRunId,
      elapsedMs: currentNow - waitStart,
      capMs: wallTimeoutMs!,
      lastItemCount: lastObservedItemCount,
      stage: params.stage,
    });

  const makeNoProgressCapError = (currentNow: number): CheckerCapExceededError =>
    new CheckerCapExceededError({
      capKind: "no_progress",
      threadId: params.threadId,
      runId: activeRunId,
      elapsedMs: currentNow - lastProgressAt,
      capMs: noProgressTimeoutMs!,
      lastItemCount: lastObservedItemCount,
      stage: params.stage,
    });

  const checkWallCap = (): void => {
    const currentNow = now();
    if (wallDeadline !== undefined && wallTimeoutMs !== undefined && currentNow >= wallDeadline) {
      throw makeWallCapError(currentNow);
    }
  };

  const checkRunawayCaps = (): void => {
    checkWallCap();
    const currentNow = now();
    if (noProgressTimeoutMs !== undefined && currentNow >= lastProgressAt + noProgressTimeoutMs) {
      throw makeNoProgressCapError(currentNow);
    }
  };

  /**
   * Unified RPC deadline guard (Fix D S1):
   * - `wallDeadline` is always a hard cap rejecting with `wall_timeout`.
   * - On `t3_thread_wait` (`allowNoProgressSample: true`), reaching `noProgressDeadline`
   *   resolves a synthetic timeout sentinel so the loop samples `inspectThreadStallState`
   *   within the remaining wall budget before declaring `no_progress`.
   */
  const raceWithWallCap = <T>(promise: Promise<T>): Promise<T> => {
    const guarded = raceWithAbort(promise, params.signal, params.threadId, params.stage);
    if (!useLocalTimers || wallDeadline === undefined || wallTimeoutMs === undefined) {
      return guarded;
    }
    const remaining = wallDeadline - now();
    if (remaining <= 0) {
      guarded.catch(() => {});
      return Promise.reject(makeWallCapError(now()));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cancel = scheduleFn(() => {
        if (settled) return;
        settled = true;
        guarded.catch(() => {});
        reject(makeWallCapError(now()));
      }, remaining);
      guarded.then(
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
  };

  const raceWaitWithCaps = (
    promise: Promise<Record<string, unknown>>,
    skipNoProgressTimer: boolean,
  ): Promise<Record<string, unknown>> => {
    const guarded = raceWithAbort(promise, params.signal, params.threadId, params.stage);
    if (!useLocalTimers) return guarded;
    const noProgressDeadline =
      !skipNoProgressTimer && noProgressTimeoutMs !== undefined ? lastProgressAt + noProgressTimeoutMs : undefined;
    const hasWall = wallDeadline !== undefined && wallTimeoutMs !== undefined;
    if (!hasWall && noProgressDeadline === undefined) return guarded;
    const currentNow = now();
    if (hasWall && currentNow >= wallDeadline) {
      guarded.catch(() => {});
      return Promise.reject(makeWallCapError(currentNow));
    }
    // Pick the earliest active deadline: wall (hard reject) vs noProgress (sample sentinel).
    const useNoProgressFirst =
      noProgressDeadline !== undefined && (!hasWall || noProgressDeadline < wallDeadline);
    const targetDeadline = useNoProgressFirst ? noProgressDeadline! : wallDeadline!;
    const remaining = targetDeadline - currentNow;
    if (remaining <= 0) {
      guarded.catch(() => {});
      if (useNoProgressFirst) {
        return Promise.resolve({ timedOut: true, __noProgressSample: true });
      }
      return Promise.reject(makeWallCapError(currentNow));
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      const cancel = scheduleFn(() => {
        if (settled) return;
        settled = true;
        guarded.catch(() => {});
        const firedNow = now();
        if (hasWall && firedNow >= wallDeadline) {
          reject(makeWallCapError(firedNow));
        } else if (useNoProgressFirst) {
          // Sample progress via t3_thread_read within the remaining wall budget before declaring no_progress.
          resolve({ timedOut: true, __noProgressSample: true });
        } else {
          reject(makeWallCapError(firedNow));
        }
      }, remaining);
      guarded.then(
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
  };

  const raceInspectWithBudget = <T>(promise: Promise<T>): Promise<T> => {
    if (wallDeadline !== undefined) {
      return raceWithWallCap(promise);
    }
    const guarded = raceWithAbort(promise, params.signal, params.threadId, params.stage);
    if (!useLocalTimers || noProgressTimeoutMs === undefined) return guarded;
    // Fallback bound when noProgressTimeoutMs is set without wallTimeoutMs.
    const fallbackMs = Math.max(1, Math.min(pollCapMs, noProgressTimeoutMs));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cancel = scheduleFn(() => {
        if (settled) return;
        settled = true;
        guarded.catch(() => {});
        reject(makeNoProgressCapError(now()));
      }, fallbackMs);
      guarded.then(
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
  };

  const isCompletedIdleInspection = (insp: ThreadReadInspection): boolean =>
    classifyThreadInspectionIdleState(insp) === "idle";

  const throwStalledOnApproval = async (
    pendingRequestCount: number,
    threadStatus: string | undefined,
  ): Promise<never> => {
    let pendingRequests: ReadonlyArray<PendingRequestDetail> = [];
    let effectivePendingRequestCount = pendingRequestCount;
    // Bound best-effort detail enrichment with a short deadline so an unresolved detail RPC
    // never hangs a confirmed `stalled_on_approval` stop.
    const rawCap = Math.min(
      2_000,
      params.timeoutMs !== undefined ? Math.max(1, params.timeoutMs) : 2_000,
      wallDeadline !== undefined ? Math.max(1, wallDeadline - now()) : 2_000,
    );
    const detailTimeoutMs = Math.max(1, rawCap);
    try {
      const lookupPromise = raceWithAbort(
        inspectPendingRequestDetails(client, params.threadId, activeRunId),
        params.signal,
        params.threadId,
        params.stage,
      );
      const enriched = await new Promise<PendingRequestInspection>((resolve, reject) => {
        let settled = false;
        const cancel = scheduleFn(() => {
          if (settled) return;
          settled = true;
          lookupPromise.catch(() => {});
          resolve({ pendingRequests: [], observedPendingCount: 0 });
        }, detailTimeoutMs);
        lookupPromise.then(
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
      pendingRequests = enriched.pendingRequests;
      if (enriched.observedPendingCount > effectivePendingRequestCount) {
        effectivePendingRequestCount = enriched.observedPendingCount;
      }
    } catch (inspectErr) {
      if (
        inspectErr instanceof TokenExpiredError ||
        inspectErr instanceof WaitAbortedError
      ) {
        throw inspectErr;
      }
      // Preserve the already-confirmed `stalled_on_approval` stop even if optional enrichment
      // fails or consumes the remaining wall budget.
    }
    const stageLabel = params.stage ? ` in stage '${params.stage}'` : "";
    const countText =
      effectivePendingRequestCount > 0
        ? `${effectivePendingRequestCount} pending request(s)`
        : `thread status '${threadStatus ?? "waiting"}'`;
    const detailsText = summarizePendingRequestDetails(pendingRequests);
    throw new ThreadStalledError({
      stopReason: "stalled_on_approval",
      threadId: params.threadId,
      runId: activeRunId,
      pendingRequestCount: effectivePendingRequestCount,
      ...(pendingRequests.length > 0 ? { pendingRequests } : {}),
      threadStatus,
      stage: params.stage,
      question:
        `Thread '${params.threadId}'${stageLabel} is stalled waiting for user/approval input (${countText}).${detailsText} ` +
        `Approve or answer the pending prompt in T3 Code, then run \`fullsend resume <run-id>\`.`,
    });
  };

  let completedOutputFetchAttempted = false;
  let forceCompletedFetchOnce = false;
  let forceCompletedFetchUntilOutputFalse = false;
  let consecutiveFailedDeadlineReads = 0;
  let idleMissingOutputObserved = false;

  while (true) {
    if (params.signal?.aborted) {
      throw buildWaitAbortedError(params.signal, params.threadId, params.stage);
    }
    checkWallCap();
    let skipNoProgressRaceOnce = false;
    let effectiveUntilOutput = untilOutput;
    if (forceCompletedFetchOnce) {
      skipNoProgressRaceOnce = true;
      if (forceCompletedFetchUntilOutputFalse) {
        effectiveUntilOutput = false;
      }
      forceCompletedFetchOnce = false;
      forceCompletedFetchUntilOutputFalse = false;
    } else if (noProgressTimeoutMs !== undefined && now() >= lastProgressAt + noProgressTimeoutMs) {
      // Sample progress once before enforcing no_progress (e.g. after reattach following a pause).
      let preInspect: ThreadReadInspection = { pendingRequestCount: 0, inspected: false };
      try {
        preInspect = await raceInspectWithBudget(inspectThreadStallState(client, params.threadId, activeRunId));
      } catch (inspectErr) {
        if (
          inspectErr instanceof TokenExpiredError ||
          inspectErr instanceof WaitAbortedError ||
          inspectErr instanceof CheckerCapExceededError
        ) {
          throw inspectErr;
        }
      }
      checkWallCap();
      if (!preInspect.inspected) {
        // General rule: require a successful activity sample before declaring no_progress;
        // retry within the remaining wall budget (or bounded retries when no wall cap is set).
        consecutiveFailedDeadlineReads += 1;
        if (wallDeadline !== undefined || consecutiveFailedDeadlineReads < 3) {
          const desiredRetryMs = params.pollBackoffMs ?? Math.min(500, Math.max(10, pollCapMs));
          const retryMs =
            wallDeadline !== undefined ? Math.min(desiredRetryMs, Math.max(0, wallDeadline - now())) : desiredRetryMs;
          if (retryMs > 0) {
            await sleep(retryMs);
          }
          checkWallCap();
          continue;
        }
        throw makeNoProgressCapError(now());
      }
      consecutiveFailedDeadlineReads = 0;
      const preStatus = preInspect.runStatus ?? preInspect.threadStatus;
      if (preInspect.pendingRequestCount > 0 || preStatus === "waiting") {
        await throwStalledOnApproval(preInspect.pendingRequestCount, preStatus);
      }
      if (preInspect.itemCount !== undefined && params.baselinePending === true && lastObservedItemCount === undefined) {
        // Fix H: establish pending repair baseline on first successful sample without resetting lastProgressAt.
        lastObservedItemCount = preInspect.itemCount;
        params.onProgress?.({ itemCount: lastObservedItemCount, observedAtMs: lastProgressAt });
      }
      if (
        preInspect.itemCount !== undefined &&
        (lastObservedItemCount === undefined
          ? preInspect.itemCount > 1
          : preInspect.itemCount > lastObservedItemCount)
      ) {
        // S4: If aborted before any baseline itemCount was ever observed, establish the baseline here
        // only when actual progress beyond the launch prompt (> 1) is visible, while preserving wallDeadline.
        lastObservedItemCount = preInspect.itemCount;
        lastProgressAt = now();
        completedOutputFetchAttempted = false;
        params.onProgress?.({ itemCount: lastObservedItemCount, observedAtMs: lastProgressAt });
      } else if (preStatus === "completed" && !completedOutputFetchAttempted) {
        completedOutputFetchAttempted = true;
        skipNoProgressRaceOnce = true;
        if (params.failFastOnIdleMissingOutput === true && isCompletedIdleInspection(preInspect)) {
          effectiveUntilOutput = false;
        }
      } else {
        throw makeNoProgressCapError(now());
      }
    }
    let sliceMs = deadlineBounded ? Math.min(pollCapMs, Math.max(1, deadline - now())) : Math.max(1, pollCapMs);
    if (idleMissingOutputObserved && params.failFastOnIdleMissingOutput === true) {
      sliceMs = Math.min(sliceMs, 1_000);
    }
    const capDeadline = skipNoProgressRaceOnce ? wallDeadline : nextCapDeadline();
    if (capDeadline !== undefined) {
      sliceMs = Math.min(sliceMs, Math.max(1, capDeadline - now()));
    }
    const waitStarted = now();
    const waited = await raceWaitWithCaps(
      client.callTool("t3_thread_wait", {
        threadId: params.threadId,
        ...(activeRunId ? { runId: activeRunId } : {}),
        untilOutput: effectiveUntilOutput,
        timeoutMs: sliceMs,
      }),
      skipNoProgressRaceOnce,
    );
    // S1: Never accept an output or issue a follow-up inspection at or after the wall deadline.
    checkWallCap();
    const waitPendingCount =
      typeof waited.pendingRequestCount === "number" &&
      Number.isInteger(waited.pendingRequestCount) &&
      waited.pendingRequestCount > 0
        ? waited.pendingRequestCount
        : 0;
    const waitImmediateStatus = readOptionalTrimmedString(waited.status);
    // Classify positive approval/waiting evidence directly from t3_thread_wait BEFORE any follow-up
    // summary read or post-no-progress fallback so a hanging summary read never blocks a confirmed stall.
    if (waitPendingCount > 0 || waitImmediateStatus === "waiting") {
      const immediateRunId = readOptionalTrimmedString(waited.runId);
      if (immediateRunId) {
        activeRunId = immediateRunId;
      }
      await throwStalledOnApproval(waitPendingCount, waitImmediateStatus);
    }
    if (waited.timedOut !== true) {
      return waited;
    }
    // If this was the single permitted post-deadline output fetch for a completed run and it still
    // timed out without output: re-inspect using the returned runId so a running continuation is
    // NEVER misclassified as completed-idle missing output. Only confirm idleMissingOutput when a
    // fresh inspection confirms the selected run is completed and idle.
    if (skipNoProgressRaceOnce) {
      if (!effectiveUntilOutput && params.failFastOnIdleMissingOutput === true) {
        const fetchedRunId = readOptionalTrimmedString(waited.runId);
        if (fetchedRunId) {
          activeRunId = fetchedRunId;
        }
        const fetchedWaitStatus = readOptionalTrimmedString(waited.status);
        let postInspect: ThreadReadInspection = { pendingRequestCount: 0, inspected: false };
        try {
          postInspect = await raceInspectWithBudget(inspectThreadStallState(client, params.threadId, activeRunId));
        } catch (inspectErr) {
          if (
            inspectErr instanceof TokenExpiredError ||
            inspectErr instanceof WaitAbortedError ||
            inspectErr instanceof CheckerCapExceededError
          ) {
            throw inspectErr;
          }
        }
        checkWallCap();
        const stageLabel = params.stage ? ` in stage '${params.stage}'` : "";
        let postStatus: string | undefined;
        if (postInspect.inspected) {
          if (activeRunId) {
            if (postInspect.runStatus) {
              postStatus = postInspect.runStatus;
            } else if (postInspect.activeRunId || postInspect.latestRunId) {
              postStatus =
                activeRunId === postInspect.activeRunId || activeRunId === postInspect.latestRunId
                  ? postInspect.threadStatus
                  : fetchedWaitStatus;
            } else {
              postStatus = postInspect.threadStatus ?? fetchedWaitStatus;
            }
          } else {
            postStatus = postInspect.threadStatus ?? fetchedWaitStatus;
          }
        } else {
          postStatus = fetchedWaitStatus;
        }
        const effectivePostPending = Math.max(postInspect.pendingRequestCount, waitPendingCount);
        if (effectivePostPending > 0 || postStatus === "waiting") {
          await throwStalledOnApproval(effectivePostPending, postStatus);
        }
        if (
          postInspect.inspected &&
          postStatus === "completed" &&
          (!fetchedWaitStatus || fetchedWaitStatus === "completed") &&
          isCompletedIdleInspection(postInspect)
        ) {
          throw new ThreadStalledError({
            stopReason: "wait_timeout",
            threadId: params.threadId,
            runId: activeRunId,
            pendingRequestCount: 0,
            threadStatus: "completed",
            stage: params.stage,
            idleMissingOutput: true,
            question:
              `Thread '${params.threadId}'${stageLabel} completed without submitting required output. ` +
              `Inspect the thread in T3 Code and run \`fullsend resume <run-id>\` when ready.`,
            message:
              params.timeoutMessage ??
              `t3_thread_wait timed out for completed idle thread '${params.threadId}' (run=${activeRunId ?? "latest"}).`,
          });
        }
      }
      throw makeNoProgressCapError(now());
    }

    if (params.signal?.aborted) {
      throw buildWaitAbortedError(params.signal, params.threadId, params.stage);
    }
    const waitRunId = readOptionalTrimmedString(waited.runId);
    if (waitRunId) {
      activeRunId = waitRunId;
    }
    const waitStatus = readOptionalTrimmedString(waited.status);
    const elapsedMs = now() - waitStarted;
    const inspectStartedAt = now();
    let inspection: ThreadReadInspection = { pendingRequestCount: 0, inspected: false };
    try {
      inspection = await raceInspectWithBudget(inspectThreadStallState(client, params.threadId, activeRunId));
    } catch (inspectErr) {
      if (
        inspectErr instanceof TokenExpiredError ||
        inspectErr instanceof WaitAbortedError ||
        inspectErr instanceof CheckerCapExceededError
      ) {
        throw inspectErr;
      }
      // If t3_thread_read itself fails during stall check, preserve waitStatus and fall through.
    }
    // S1: Wall deadline always takes precedence over stall classification or further work.
    checkWallCap();

    const stageLabel = params.stage ? ` in stage '${params.stage}'` : "";
    let effectiveStatus: string | undefined;
    if (inspection.inspected) {
      if (activeRunId) {
        if (inspection.runStatus) {
          effectiveStatus = inspection.runStatus;
        } else if (inspection.activeRunId || inspection.latestRunId) {
          if (activeRunId === inspection.activeRunId || activeRunId === inspection.latestRunId) {
            effectiveStatus = inspection.threadStatus;
          } else {
            // Selected run fell outside recentRuns: preserve the selected run's status from t3_thread_wait.
            effectiveStatus = waitStatus;
          }
        } else {
          effectiveStatus = inspection.threadStatus ?? waitStatus;
        }
      } else {
        effectiveStatus = inspection.threadStatus ?? waitStatus;
      }
    } else {
      effectiveStatus = waitStatus;
    }

    const effectivePendingCount = Math.max(inspection.pendingRequestCount, waitPendingCount);
    if (effectivePendingCount > 0 || effectiveStatus === "waiting") {
      await throwStalledOnApproval(effectivePendingCount, effectiveStatus);
    }

    if (inspection.itemCount !== undefined) {
      if (lastObservedItemCount === undefined) {
        lastObservedItemCount = inspection.itemCount;
        // Items beyond the initial launch prompt (> 1) mean real progress already occurred
        // before the first poll — EXCEPT when baselinePending is set (repair turn), where the first
        // sample establishes the repair baseline without resetting lastProgressAt!
        if (params.baselinePending !== true && inspection.itemCount > 1) {
          lastProgressAt = now();
        }
        params.onProgress?.({ itemCount: lastObservedItemCount, observedAtMs: lastProgressAt });
      } else if (inspection.itemCount > lastObservedItemCount) {
        lastObservedItemCount = inspection.itemCount;
        lastProgressAt = now();
        completedOutputFetchAttempted = false;
        params.onProgress?.({ itemCount: lastObservedItemCount, observedAtMs: lastProgressAt });
      }
    }

    // General rule (S1): never declare no_progress from an activity sample whose read started
    // BEFORE the no-progress deadline (its snapshot could predate an item emitted before expiry)
    // or from a failed read (`inspected === false`).
    let latestSampledStatus = effectiveStatus;
    let deadlineSampleSucceeded = inspection.inspected;
    let latestDeadlineInspection = inspection;
    if (
      noProgressTimeoutMs !== undefined &&
      now() >= lastProgressAt + noProgressTimeoutMs &&
      inspectStartedAt < lastProgressAt + noProgressTimeoutMs
    ) {
      checkWallCap();
      let freshInspect: ThreadReadInspection = { pendingRequestCount: 0, inspected: false };
      try {
        freshInspect = await raceInspectWithBudget(inspectThreadStallState(client, params.threadId, activeRunId));
      } catch (inspectErr) {
        if (
          inspectErr instanceof TokenExpiredError ||
          inspectErr instanceof WaitAbortedError ||
          inspectErr instanceof CheckerCapExceededError
        ) {
          throw inspectErr;
        }
      }
      checkWallCap();
      deadlineSampleSucceeded = freshInspect.inspected;
      latestDeadlineInspection = freshInspect;
      const freshStatus = freshInspect.runStatus ?? freshInspect.threadStatus;
      if (freshStatus) {
        latestSampledStatus = freshStatus;
      }
      if (freshInspect.pendingRequestCount > 0 || freshStatus === "waiting") {
        await throwStalledOnApproval(freshInspect.pendingRequestCount, freshStatus);
      }
      if (freshInspect.itemCount !== undefined) {
        if (params.baselinePending === true && lastObservedItemCount === undefined) {
          lastObservedItemCount = freshInspect.itemCount;
          params.onProgress?.({ itemCount: lastObservedItemCount, observedAtMs: lastProgressAt });
        } else if (lastObservedItemCount === undefined || freshInspect.itemCount > lastObservedItemCount) {
          lastObservedItemCount = freshInspect.itemCount;
          lastProgressAt = now();
          completedOutputFetchAttempted = false;
          params.onProgress?.({ itemCount: lastObservedItemCount, observedAtMs: lastProgressAt });
        }
      }
    }

    // General rule: if a deadline sample failed transiently (`!deadlineSampleSucceeded`), retry
    // sampling within the remaining wall budget instead of declaring false no_progress!
    checkWallCap();
    if (
      noProgressTimeoutMs !== undefined &&
      now() >= lastProgressAt + noProgressTimeoutMs &&
      !deadlineSampleSucceeded
    ) {
      consecutiveFailedDeadlineReads += 1;
      if (wallDeadline !== undefined || consecutiveFailedDeadlineReads < 3) {
        const desiredRetryMs = params.pollBackoffMs ?? Math.min(500, Math.max(10, pollCapMs));
        const retryMs =
          wallDeadline !== undefined ? Math.min(desiredRetryMs, Math.max(0, wallDeadline - now())) : desiredRetryMs;
        if (retryMs > 0) {
          await sleep(retryMs);
        }
        checkWallCap();
        continue;
      }
      throw makeNoProgressCapError(now());
    }
    consecutiveFailedDeadlineReads = 0;

    // General rule: if a deadline sample reports the run already completed, allow ONE output
    // fetch within the remaining wall budget before enforcing no_progress.
    if (
      noProgressTimeoutMs !== undefined &&
      now() >= lastProgressAt + noProgressTimeoutMs &&
      latestSampledStatus === "completed" &&
      !completedOutputFetchAttempted
    ) {
      completedOutputFetchAttempted = true;
      forceCompletedFetchOnce = true;
      forceCompletedFetchUntilOutputFalse =
        params.failFastOnIdleMissingOutput === true && isCompletedIdleInspection(latestDeadlineInspection);
      continue;
    }

    // S1: Enforce runaway caps across all timeout paths before idle-output or re-wait branching.
    checkRunawayCaps();

    const inspIdleState = classifyThreadInspectionIdleState(inspection);
    const isCompletedMissingOutput = untilOutput && effectiveStatus === "completed" && inspIdleState !== "active";
    // General rule ("unknown is not idle"): only confirm idleMissingOutput (which triggers repair)
    // when inspection succeeded and classified the thread as "idle" — never on "unknown" or "active".
    const isConfirmedIdleMissingOutput = untilOutput && effectiveStatus === "completed" && inspIdleState === "idle";

    if (rewaitOnTimeout && !isCompletedMissingOutput) {
      if (elapsedMs < 2_000) {
        const capDead = nextCapDeadline();
        const remainingCapMs = capDead !== undefined ? Math.max(0, capDead - now()) : undefined;
        const desiredBackoffMs = params.pollBackoffMs ?? Math.min(500, Math.max(10, pollCapMs));
        const backoffMs =
          remainingCapMs !== undefined ? Math.min(remainingCapMs, desiredBackoffMs) : desiredBackoffMs;
        if (backoffMs > 0) {
          await sleep(backoffMs);
        }
      }
      // Enforce wall deadline immediately after backoff; let the next loop iteration sample
      // activity via t3_thread_read before declaring no_progress so items added during backoff count.
      checkWallCap();
      continue;
    }

    deadlineBounded = true;
    const throwWaitTimeout = (): never => {
      const question =
        `Thread '${params.threadId}'${stageLabel} timed out after waiting for output (status=${effectiveStatus ?? "unknown"}, pendingRequestCount=${inspection.pendingRequestCount}). ` +
        `Inspect the thread in T3 Code and run \`fullsend resume <run-id>\` when ready.`;
      throw new ThreadStalledError({
        stopReason: "wait_timeout",
        threadId: params.threadId,
        runId: activeRunId,
        pendingRequestCount: inspection.pendingRequestCount,
        threadStatus: effectiveStatus,
        stage: params.stage,
        idleMissingOutput: isConfirmedIdleMissingOutput,
        question,
        message:
          params.timeoutMessage ??
          `t3_thread_wait timed out for thread '${params.threadId}' (run=${activeRunId ?? "latest"}); run remains resumable.`,
      });
    };

    const isSyntheticImmediateTimeout = elapsedMs < Math.min(500, sliceMs * 0.5);
    if (isConfirmedIdleMissingOutput && params.failFastOnIdleMissingOutput === true) {
      if (idleMissingOutputObserved || now() >= deadline || isSyntheticImmediateTimeout) {
        throwWaitTimeout();
      }
      idleMissingOutputObserved = true;
    } else if (now() >= deadline || isSyntheticImmediateTimeout) {
      throwWaitTimeout();
    }

    // Bounded backoff before next wait slice, capped to remaining deadline and cap budgets.
    if (elapsedMs < 2_000) {
      const capDead = nextCapDeadline();
      const remainingDeadlineMs = Math.max(0, deadline - now());
      const remainingCapMs = capDead !== undefined ? Math.max(0, capDead - now()) : remainingDeadlineMs;
      const remainingMs = Math.min(remainingDeadlineMs, remainingCapMs);
      const desiredBackoffMs = params.pollBackoffMs ?? Math.min(500, Math.max(50, remainingMs));
      const backoffMs = Math.min(remainingMs, desiredBackoffMs);
      if (backoffMs > 0) {
        await sleep(backoffMs);
      }
    }
    checkWallCap();
    if (now() >= deadline) {
      throwWaitTimeout();
    }
  }
}

export interface SimpleJsonSchema {
  readonly type: "object";
  readonly required: ReadonlyArray<string>;
  readonly additionalProperties?: boolean;
  readonly properties: Readonly<
    Record<
      string,
      {
        readonly type: "string" | "integer" | "number" | "boolean";
        readonly enum?: ReadonlyArray<string | number | boolean>;
      }
    >
  >;
}

export function validateJsonSchema(
  value: unknown,
  schema: SimpleJsonSchema,
): { readonly ok: true } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, errors: ["Expected a JSON object."] };
  }
  const obj = value as Record<string, unknown>;
  for (const key of schema.required) {
    if (!(key in obj)) errors.push(`Missing required key '${key}'.`);
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(obj)) {
      if (!(key in schema.properties)) errors.push(`Unexpected property '${key}'.`);
    }
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!(key in obj)) continue;
    const v = obj[key];
    if (prop.type === "integer") {
      if (typeof v !== "number" || !Number.isInteger(v)) errors.push(`Key '${key}' must be integer.`);
    } else if (typeof v !== prop.type) {
      errors.push(`Key '${key}' must be ${prop.type}.`);
    }
    if (prop.enum && !prop.enum.includes(v as never)) {
      errors.push(`Key '${key}' value '${String(v)}' not in enum.`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
