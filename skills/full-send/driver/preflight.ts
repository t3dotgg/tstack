import { homedir } from "node:os";
import { join } from "node:path";
import {
  defaultLockPath,
  type LockFile,
  type ModelFamily,
  readLockFileRaw,
  REQUIRED_ROLES,
  type RoleName,
  validateLockCapabilities,
  validateLockFile,
} from "./lock.ts";
import {
  authenticateHeadless,
  decodeTokenClaims,
  McpClient,
  type McpToolCaller,
  type OrchestratorCapabilities,
  readServerRuntime,
  resolveBun,
  type TokenClaims,
} from "./t3.ts";

export const DEFAULT_TOKEN_WARN_WINDOW_MS = 5 * 24 * 60 * 60 * 1000;

export interface TokenExpiryCheck {
  readonly ok: boolean;
  readonly expiresAt: string;
  readonly remainingMs: number;
  readonly warning?: string;
  readonly error?: string;
}

export interface PreflightRoleSummary {
  readonly provider: string;
  readonly model: string;
  readonly family: ModelFamily;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly bunPath?: string;
  readonly lockPath: string;
  readonly lockBytes?: Buffer;
  readonly lockSha256?: string;
  readonly legacyLockSha256Candidates?: ReadonlyArray<string>;
  readonly origin?: string;
  readonly tokenSid?: string;
  readonly tokenExpiresAt?: string;
  readonly tokenRemainingMs?: number;
  readonly warnings: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
  readonly roles?: Readonly<Record<RoleName, PreflightRoleSummary>>;
  readonly lock?: LockFile;
  readonly capabilities?: OrchestratorCapabilities;
}

export interface PreflightOptions {
  readonly lockPath?: string;
  readonly stateDir?: string;
  readonly t3Home?: string;
  readonly mcpUrl?: string;
  readonly token?: string;
  readonly tokenClaims?: TokenClaims;
  readonly client?: McpToolCaller;
  readonly env?: Record<string, string | undefined>;
  readonly nowMs?: number;
  readonly tokenWarnWindowMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export function checkTokenExpiry(
  claims: TokenClaims,
  nowMs = Date.now(),
  warnWindowMs = DEFAULT_TOKEN_WARN_WINDOW_MS,
): TokenExpiryCheck {
  const remainingMs = claims.expMs - nowMs;
  const expiresAt = new Date(claims.expMs).toISOString();
  if (remainingMs <= 0) {
    return {
      ok: false,
      expiresAt,
      remainingMs,
      error: `T3 bearer token (sid=${claims.sid}) expired at ${expiresAt}.`,
    };
  }
  if (remainingMs <= warnWindowMs) {
    const remainingHours = Math.max(0, Math.floor(remainingMs / 3_600_000));
    return {
      ok: true,
      expiresAt,
      remainingMs,
      warning: `T3 bearer token (sid=${claims.sid}) expires in ${remainingHours}h (at ${expiresAt}); re-authenticate soon.`,
    };
  }
  return { ok: true, expiresAt, remainingMs };
}

function summarizeRoles(lock: LockFile): Record<RoleName, PreflightRoleSummary> {
  const out = {} as Record<RoleName, PreflightRoleSummary>;
  for (const roleName of REQUIRED_ROLES) {
    const role = lock.roles[roleName];
    out[roleName] = { provider: role.provider, model: role.model, family: role.family };
  }
  return out;
}

export async function runPreflight(opts: PreflightOptions = {}): Promise<PreflightResult> {
  const env = opts.env ?? process.env;
  const nowMs = opts.nowMs ?? Date.now();
  const warnWindowMs = opts.tokenWarnWindowMs ?? DEFAULT_TOKEN_WARN_WINDOW_MS;
  const lockPath = opts.lockPath?.trim() || env.FULLSEND_LOCK_PATH?.trim() || defaultLockPath();
  const warnings: string[] = [];
  const errors: string[] = [];

  let bunPath: string | undefined;
  try {
    bunPath = resolveBun(env);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  let lock: LockFile | undefined;
  let lockBytes: Buffer | undefined;
  let lockSha256: string | undefined;
  let legacyLockSha256Candidates: ReadonlyArray<string> | undefined;
  try {
    const raw = readLockFileRaw(lockPath);
    lockBytes = raw.lockBytes;
    lockSha256 = raw.lockSha256;
    legacyLockSha256Candidates = raw.legacyLockSha256Candidates;
    const staticCheck = validateLockFile(raw.parsed);
    if (!staticCheck.ok) {
      errors.push(...staticCheck.errors);
    } else {
      lock = staticCheck.lock;
    }
  } catch (err) {
    errors.push(`Failed to read lock file (${lockPath}): ${err instanceof Error ? err.message : String(err)}`);
  }

  let origin: string | undefined;
  let tokenSid: string | undefined;
  let tokenExpiresAt: string | undefined;
  let tokenRemainingMs: number | undefined;
  let capabilities: OrchestratorCapabilities | undefined;
  let ownedClient: McpClient | undefined;

  try {
    let client: McpToolCaller | undefined = opts.client;
    let claims: TokenClaims | undefined = opts.tokenClaims;
    const explicitToken = opts.token?.trim() || env.FULLSEND_MCP_TOKEN?.trim();
    const explicitMcpUrl = opts.mcpUrl?.trim() || env.FULLSEND_MCP_URL?.trim();

    if (explicitToken && !claims) {
      claims = decodeTokenClaims(explicitToken);
    }

    if (!client) {
      const stateRoot =
        opts.stateDir?.trim() ||
        env.FULLSEND_STATE_DIR?.trim() ||
        join(env.HOME?.trim() || homedir(), ".local", "state", "tstack-fullsend");
      const cachePath = join(stateRoot, "token-cache.json");
      let mcpUrl: string;
      let token: string;
      if (explicitMcpUrl) {
        mcpUrl = explicitMcpUrl;
        origin = new URL(mcpUrl).origin;
        if (explicitToken) {
          token = explicitToken;
        } else {
          const auth = await authenticateHeadless({
            origin,
            cachePath,
            fetchImpl: opts.fetchImpl,
          });
          token = auth.token;
          claims = auth.claims;
        }
      } else {
        const runtime = readServerRuntime(opts.t3Home ?? env.T3CODE_HOME);
        origin = runtime.origin;
        mcpUrl = runtime.mcpUrl;
        if (explicitToken) {
          token = explicitToken;
        } else {
          const auth = await authenticateHeadless({
            origin: runtime.origin,
            cachePath,
            fetchImpl: opts.fetchImpl,
          });
          token = auth.token;
          claims = auth.claims;
        }
      }

      if (claims) {
        tokenSid = claims.sid;
        const expiry = checkTokenExpiry(claims, nowMs, warnWindowMs);
        tokenExpiresAt = expiry.expiresAt;
        tokenRemainingMs = expiry.remainingMs;
        if (expiry.warning) warnings.push(expiry.warning);
        if (!expiry.ok && expiry.error) {
          errors.push(expiry.error);
        }
      }

      if (!claims || claims.expMs > nowMs) {
        ownedClient = new McpClient({ mcpUrl, token, fetchImpl: opts.fetchImpl });
        await ownedClient.initialize();
        client = ownedClient;
      }
    } else if (claims) {
      tokenSid = claims.sid;
      const expiry = checkTokenExpiry(claims, nowMs, warnWindowMs);
      tokenExpiresAt = expiry.expiresAt;
      tokenRemainingMs = expiry.remainingMs;
      if (expiry.warning) warnings.push(expiry.warning);
      if (!expiry.ok && expiry.error) {
        errors.push(expiry.error);
      }
    }

    if (client && !(claims && claims.expMs <= nowMs)) {
      const capsRaw = await client.callTool("orchestrator_capabilities", {});
      if (!Array.isArray((capsRaw as Partial<OrchestratorCapabilities>).providers)) {
        errors.push("orchestrator_capabilities returned no providers array.");
      } else {
        capabilities = capsRaw as unknown as OrchestratorCapabilities;
        if (lock) {
          const capCheck = validateLockCapabilities(lock, capabilities);
          if (!capCheck.ok) {
            errors.push(...capCheck.errors);
          }
        }
      }
    }
  } catch (err) {
    errors.push(`T3 preflight error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (ownedClient) await ownedClient.close();
  }

  return {
    ok: errors.length === 0,
    bunPath,
    lockPath,
    ...(lockBytes ? { lockBytes } : {}),
    lockSha256,
    ...(legacyLockSha256Candidates ? { legacyLockSha256Candidates } : {}),
    origin,
    tokenSid,
    tokenExpiresAt,
    tokenRemainingMs,
    warnings,
    errors,
    ...(lock ? { roles: summarizeRoles(lock), lock } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}
