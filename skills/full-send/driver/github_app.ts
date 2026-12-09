import { createSign } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GitHubAppConfig } from "./config.ts";
import { type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";

export interface HttpResponseLike {
  readonly status: number;
  readonly text: () => Promise<string>;
}

export type HttpRequestFn = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
  },
) => Promise<HttpResponseLike>;

export class GitHubAppAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubAppAuthError";
  }

  [TO_STOP_OUTCOME](stage: StopOutcome["stage"]): StopOutcome {
    return {
      stage,
      stopReason: "locked_app_config_invalid",
      question: `${this.message} Fix the fullsend-gate GitHub App configuration and run \`fullsend resume <run-id>\`.`,
    };
  }
}

export interface GitHubAppTokenProvider {
  getInstallationToken(): Promise<string>;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
}

function isPathInsideGitRepo(filePath: string): boolean {
  const candidates = new Set<string>([resolve(filePath)]);
  try {
    candidates.add(realpathSync(filePath));
  } catch {
    // Ignore realpath failure; statSync will report missing file separately.
  }

  for (const candidate of candidates) {
    let dir = dirname(candidate);
    while (true) {
      if (existsSync(join(dir, ".git"))) {
        return true;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}

export function validateAndReadAppPrivateKey(privateKeyPath: string): string {
  const trimmed = privateKeyPath.trim();
  if (!trimmed) {
    throw new GitHubAppAuthError(
      "GitHub App privateKeyPath is missing. Configure githubApp.privateKeyPath or FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH.",
    );
  }
  if (!existsSync(trimmed)) {
    throw new GitHubAppAuthError(`GitHub App private key file does not exist: '${trimmed}'.`);
  }

  let st;
  try {
    st = statSync(trimmed);
  } catch (err) {
    throw new GitHubAppAuthError(
      `Unable to stat GitHub App private key '${trimmed}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!st.isFile()) {
    throw new GitHubAppAuthError(`GitHub App private key path is not a regular file: '${trimmed}'.`);
  }

  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    throw new GitHubAppAuthError(
      `GitHub App private key '${trimmed}' must have mode 0600 (found 0${mode.toString(8)}). Run \`chmod 600 ${trimmed}\`.`,
    );
  }

  if (isPathInsideGitRepo(trimmed)) {
    throw new GitHubAppAuthError(
      `GitHub App private key '${trimmed}' must not be located inside any git repository. Move it outside all git repositories.`,
    );
  }

  try {
    const pem = readFileSync(trimmed, "utf8");
    if (!pem.trim()) {
      throw new GitHubAppAuthError(`GitHub App private key '${trimmed}' is empty.`);
    }
    return pem;
  } catch (err) {
    if (err instanceof GitHubAppAuthError) throw err;
    throw new GitHubAppAuthError(
      `Unable to read GitHub App private key '${trimmed}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function signGitHubAppJwt(params: {
  readonly appId: string;
  readonly privateKeyPem: string;
  readonly nowSec?: number;
}): string {
  const nowSec = Math.floor(params.nowSec ?? Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: params.appId,
    }),
  );
  const signingInput = `${header}.${payload}`;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    const signature = base64UrlEncode(signer.sign(params.privateKeyPem));
    return `${signingInput}.${signature}`;
  } catch (err) {
    throw new GitHubAppAuthError(
      `Failed to sign GitHub App JWT with RS256: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const defaultHttpRequest: HttpRequestFn = async (url, init) => {
  const res = await fetch(url, init);
  return {
    status: res.status,
    text: () => res.text(),
  };
};

export interface CachedAppToken {
  readonly token: string;
  readonly expiresAtMs: number;
}

export class DriverGitHubAppTokenProvider implements GitHubAppTokenProvider {
  private readonly appId: string;
  private installationId: string | undefined;
  private readonly repo: string | undefined;
  private readonly privateKeyPath: string;
  private readonly apiBaseUrl: string;
  private readonly httpRequest: HttpRequestFn;
  private readonly nowMs: () => number;
  private readonly refreshMarginMs: number;
  private cached?: CachedAppToken;

  constructor(opts: {
    readonly app: GitHubAppConfig | undefined;
    /** owner/repo; used to resolve the installation when no installationId is configured. */
    readonly repo?: string;
    readonly apiBaseUrl?: string;
    readonly httpRequest?: HttpRequestFn;
    readonly nowMs?: () => number;
    readonly refreshMarginMs?: number;
  }) {
    const missing: string[] = [];
    if (!opts.app?.appId?.trim()) missing.push("githubApp.appId (or FULLSEND_GITHUB_APP_ID)");
    if (!opts.app?.installationId?.trim() && !opts.repo?.trim()) {
      missing.push("githubApp.installationId (or FULLSEND_GITHUB_APP_INSTALLATION_ID) or a repository to resolve it from");
    }
    if (!opts.app?.privateKeyPath?.trim()) {
      missing.push("githubApp.privateKeyPath (or FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH)");
    }
    if (missing.length > 0) {
      throw new GitHubAppAuthError(
        `Locked repository requires fullsend-gate GitHub App credentials; missing: ${missing.join(", ")}.`,
      );
    }

    this.appId = opts.app!.appId!.trim();
    this.installationId = opts.app!.installationId?.trim() || undefined;
    this.repo = opts.repo?.trim() || undefined;
    this.privateKeyPath = opts.app!.privateKeyPath!.trim();
    this.apiBaseUrl = (opts.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
    this.httpRequest = opts.httpRequest ?? defaultHttpRequest;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.refreshMarginMs = opts.refreshMarginMs ?? 60_000;
  }

  private appHeaders(jwt: string): Record<string, string> {
    return {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "tstack-fullsend-driver",
    };
  }

  /** The App is installed per repository, so look up this repo's installation with the App JWT. */
  private async resolveInstallationId(jwt: string): Promise<string> {
    const repo = this.repo!;
    const [owner, name] = repo.split("/");
    const url = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}/installation`;
    let res: HttpResponseLike;
    try {
      res = await this.httpRequest(url, { method: "GET", headers: this.appHeaders(jwt) });
    } catch (err) {
      throw new GitHubAppAuthError(
        `GitHub App installation lookup for '${repo}' failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const bodyText = await res.text();
    if (res.status === 404) {
      throw new GitHubAppAuthError(
        `GitHub App ${this.appId} is not installed on '${repo}' (GET /repos/${repo}/installation returned 404). Install the App on that repository or set githubApp.installationId.`,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new GitHubAppAuthError(`GitHub App installation lookup for '${repo}' failed (HTTP ${res.status}).`);
    }
    let id: unknown;
    try {
      id = (JSON.parse(bodyText) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    if ((typeof id !== "number" || !Number.isSafeInteger(id)) && (typeof id !== "string" || !/^\d+$/u.test(id))) {
      throw new GitHubAppAuthError(`GitHub App installation lookup for '${repo}' returned no installation id.`);
    }
    this.installationId = String(id);
    return this.installationId;
  }

  async getInstallationToken(): Promise<string> {
    const now = this.nowMs();
    if (this.cached && this.cached.expiresAtMs - now > this.refreshMarginMs) {
      return this.cached.token;
    }

    const privateKeyPem = validateAndReadAppPrivateKey(this.privateKeyPath);
    const jwt = signGitHubAppJwt({
      appId: this.appId,
      privateKeyPem,
      nowSec: Math.floor(now / 1000),
    });

    const installationId = this.installationId ?? (await this.resolveInstallationId(jwt));
    const url = `${this.apiBaseUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`;
    let res: HttpResponseLike;
    try {
      res = await this.httpRequest(url, {
        method: "POST",
        headers: this.appHeaders(jwt),
      });
    } catch (err) {
      throw new GitHubAppAuthError(
        `GitHub App installation token exchange failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const bodyText = await res.text();
    if (res.status < 200 || res.status >= 300) {
      let detail = bodyText.trim();
      try {
        const parsed = JSON.parse(bodyText) as { message?: unknown };
        if (typeof parsed.message === "string" && parsed.message.trim()) {
          detail = parsed.message.trim();
        }
      } catch {
        // Use raw body text.
      }
      throw new GitHubAppAuthError(
        `GitHub App installation token exchange failed (HTTP ${res.status}): ${detail || "no response body"}`,
      );
    }

    let parsed: { token?: unknown; expires_at?: unknown };
    try {
      parsed = JSON.parse(bodyText) as { token?: unknown; expires_at?: unknown };
    } catch (err) {
      throw new GitHubAppAuthError(
        `GitHub App installation token response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (typeof parsed.token !== "string" || !parsed.token.trim()) {
      throw new GitHubAppAuthError("GitHub App installation token response did not include a token.");
    }
    const expiresAtMs =
      typeof parsed.expires_at === "string" && Number.isFinite(Date.parse(parsed.expires_at))
        ? Date.parse(parsed.expires_at)
        : now + 50 * 60_000;

    this.cached = {
      token: parsed.token,
      expiresAtMs,
    };
    return this.cached.token;
  }
}
