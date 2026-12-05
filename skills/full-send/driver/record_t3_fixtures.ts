import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { authenticateHeadless, readServerRuntime } from "./t3.ts";

export interface RecordedExchange {
  readonly name: string;
  readonly description: string;
  readonly source?: "wire" | "activity_observed";
  readonly request: {
    readonly method: string;
    readonly params: Record<string, unknown>;
  };
  /** Exact sanitized MCP JSON-RPC `result` (or `{ error }` when `responseKind === "jsonrpc_error"`), or observed activity/wait records for `source === "activity_observed"`. */
  readonly response: Record<string, unknown>;
  readonly responseKind?: "result" | "jsonrpc_error" | "activity_observed";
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

export interface SanitizationViolation {
  readonly path: string;
  readonly category: string;
}

const DEFAULT_FIXTURE_DIR = resolve(dirname(import.meta.path), "fixtures", "t3");
const FIXED_ISO = "2026-01-01T00:00:00.000Z";
const FIXED_WORKSPACE = "/tmp/t3-fixture-workspace";

const FORBIDDEN_SECRET_PATTERNS: ReadonlyArray<{ readonly category: string; readonly re: RegExp }> = [
  { category: "bearer_token", re: /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{12,}/u },
  { category: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/u },
  { category: "api_secret_key", re: /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bsk-[A-Za-z0-9_-]{20,}\b/u },
  { category: "oauth_refresh_or_access_token", re: /\b(?:rt|at|tok|refresh|sess)_[A-Za-z0-9._-]{16,}\b/iu },
  { category: "signed_bearer_payload", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,})?\b/u },
  { category: "email_address", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/u },
  { category: "local_user_home_path", re: /\/(?:Users|home)\/[A-Za-z0-9._-]+/u },
  { category: "local_volume_path", re: /\/Volumes\/[A-Za-z0-9._-]+/u },
  { category: "local_opt_path", re: /\/opt\/[A-Za-z0-9._-]+/u },
  { category: "local_private_var_path", re: /\/(?:private\/)?var\/folders\/[^\s"']+/u },
];

const NORMALIZED_SENSITIVE_FIELD_NAMES = new Set([
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "idtoken",
  "bearertoken",
  "authtoken",
  "apikey",
  "clientsecret",
  "authorization",
  "secret",
  "password",
  "passwd",
  "token",
]);

const INLINE_SENSITIVE_JSON_PAIR_RE =
  /((?:\\?"|')(?:access[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|bearer[_-]?token|auth[_-]?token|api[_-]?key|client[_-]?secret|authorization|secret|password|passwd|token)(?:\\?"|')\s*:\s*(?:\\?"|'))(?!\[REDACTED\](?:\\?"|'))([^"'\\]+)((?:\\?"|'))/giu;

function isSensitiveFieldName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return NORMALIZED_SENSITIVE_FIELD_NAMES.has(normalized);
}

function tryParseEmbeddedJson(value: string): unknown | undefined {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function findEmbeddedJsonSlices(
  value: string,
): Array<{ readonly start: number; readonly end: number; readonly parsed: unknown }> {
  const slices: Array<{ readonly start: number; readonly end: number; readonly parsed: unknown }> = [];
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch !== "{" && ch !== "[") {
      i += 1;
      continue;
    }
    const stack: string[] = [ch === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i + 1; j < value.length; j += 1) {
      const c = value[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === "{") {
        stack.push("}");
      } else if (c === "[") {
        stack.push("]");
      } else if (c === "}" || c === "]") {
        if (stack.length === 0 || stack[stack.length - 1] !== c) {
          break;
        }
        stack.pop();
        if (stack.length === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end !== -1) {
      try {
        const parsed = JSON.parse(value.slice(i, end));
        if (typeof parsed === "object" && parsed !== null) {
          slices.push({ start: i, end, parsed });
          i = end;
          continue;
        }
      } catch {
        // Not valid JSON; advance past opening delimiter and keep scanning.
      }
    }
    i += 1;
  }
  return slices;
}

function isSensitiveDiagnosticKey(key: string, extraForbiddenTerms: ReadonlyArray<string>): boolean {
  for (const pat of FORBIDDEN_SECRET_PATTERNS) {
    if (pat.re.test(key)) return true;
  }
  const lower = key.toLowerCase();
  for (const term of extraForbiddenTerms) {
    const trimmed = term.trim().toLowerCase();
    if (trimmed.length >= 3 && lower.includes(trimmed)) return true;
  }
  return false;
}

function scanTextForSecretPatterns(
  text: string,
  path: string,
  extraForbiddenTerms: ReadonlyArray<string>,
  out: SanitizationViolation[],
): void {
  for (const pat of FORBIDDEN_SECRET_PATTERNS) {
    if (pat.re.test(text)) {
      out.push({ path, category: pat.category });
    }
  }
  INLINE_SENSITIVE_JSON_PAIR_RE.lastIndex = 0;
  if (INLINE_SENSITIVE_JSON_PAIR_RE.test(text)) {
    out.push({ path, category: "sensitive_token_field" });
  }
  const lower = text.toLowerCase();
  for (const term of extraForbiddenTerms) {
    const trimmed = term.trim().toLowerCase();
    if (trimmed.length >= 3 && lower.includes(trimmed)) {
      out.push({ path, category: "operator_or_local_identifier" });
    }
  }
}

function scanValueForSanitizationViolations(
  value: unknown,
  path: string,
  extraForbiddenTerms: ReadonlyArray<string>,
  out: SanitizationViolation[],
  insideSensitiveSubtree = false,
): void {
  if (typeof value === "string") {
    if (insideSensitiveSubtree && value.trim().length > 0 && value !== "[REDACTED]") {
      out.push({ path, category: "sensitive_token_field" });
    }
    const embedded = tryParseEmbeddedJson(value);
    if (embedded !== undefined) {
      scanValueForSanitizationViolations(
        embedded,
        `${path}<json>`,
        extraForbiddenTerms,
        out,
        insideSensitiveSubtree,
      );
      return;
    }
    const slices = findEmbeddedJsonSlices(value);
    if (slices.length > 0) {
      let cursor = 0;
      for (let idx = 0; idx < slices.length; idx += 1) {
        const s = slices[idx]!;
        if (s.start > cursor) {
          scanTextForSecretPatterns(value.slice(cursor, s.start), path, extraForbiddenTerms, out);
        }
        scanValueForSanitizationViolations(
          s.parsed,
          `${path}<embedded-json[${idx}]>`,
          extraForbiddenTerms,
          out,
          insideSensitiveSubtree,
        );
        cursor = s.end;
      }
      if (cursor < value.length) {
        scanTextForSecretPatterns(value.slice(cursor), path, extraForbiddenTerms, out);
      }
      return;
    }
    scanTextForSecretPatterns(value, path, extraForbiddenTerms, out);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanValueForSanitizationViolations(
        value[i],
        `${path}[${i}]`,
        extraForbiddenTerms,
        out,
        insideSensitiveSubtree,
      );
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKeySegment = isSensitiveDiagnosticKey(k, extraForbiddenTerms) ? "[REDACTED_KEY]" : k;
      const childPath = `${path}.${safeKeySegment}`;
      // Scan object keys too (catches emails, local paths, tokens, or operator terms in keys without echoing them)
      scanTextForSecretPatterns(k, `${path}<key>`, extraForbiddenTerms, out);
      const sensitiveChild = insideSensitiveSubtree || isSensitiveFieldName(k);
      scanValueForSanitizationViolations(v, childPath, extraForbiddenTerms, out, sensitiveChild);
    }
  }
}

/**
 * Audits a parsed fixture object or serialized JSON string (keys, values, nested sensitive subtrees,
 * embedded/prefixed JSON, AND the full serialized fixture text) for secrets, tokens, emails, local
 * paths, and operator names. Reports ONLY `{ path, category }` — NEVER echoes matched values.
 */
export function findFixtureSanitizationViolations(
  input: unknown,
  extraForbiddenTerms: ReadonlyArray<string> = [],
): ReadonlyArray<SanitizationViolation> {
  const violations: SanitizationViolation[] = [];
  let parsed: unknown = input;
  let serialized: string;
  if (typeof input === "string") {
    serialized = input;
    try {
      parsed = JSON.parse(input);
    } catch {
      scanTextForSecretPatterns(input, "$", extraForbiddenTerms, violations);
      return violations;
    }
  } else {
    serialized = JSON.stringify(input);
  }
  scanValueForSanitizationViolations(parsed, "$", extraForbiddenTerms, violations, false);
  // General whole-text pass on the exact serialized JSON catches any pattern across keys, values, or prefixed JSON.
  const seen = new Set(violations.map((v) => v.category));
  const wholeTextHits: SanitizationViolation[] = [];
  scanTextForSecretPatterns(serialized, "$<serialized>", extraForbiddenTerms, wholeTextHits);
  for (const hit of wholeTextHits) {
    if (!seen.has(hit.category)) {
      violations.push(hit);
      seen.add(hit.category);
    }
  }
  return violations;
}

function collectLocalOperatorTerms(): ReadonlyArray<string> {
  const terms = new Set<string>();
  const add = (raw?: string | null): void => {
    const t = raw?.trim();
    if (!t || t.length < 3) return;
    terms.add(t);
    for (const part of t.split(/[\s._@/-]+/u)) {
      if (
        part.length >= 4 &&
        !["gmail", "mail", "example", "local", "users", "admin", "root"].includes(part.toLowerCase())
      ) {
        terms.add(part);
      }
    }
  };
  try {
    add(userInfo().username);
  } catch {
    // ignore
  }
  add(process.env.USER);
  add(process.env.LOGNAME);
  add(homedir().split("/").filter(Boolean).at(-1));
  for (const key of ["user.name", "user.email"]) {
    try {
      const proc = Bun.spawnSync(["git", "config", "--get", key], { stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode === 0) add(proc.stdout.toString("utf8").trim());
    } catch {
      // ignore
    }
  }
  return [...terms];
}

export class FixtureSanitizer {
  private readonly idMaps = new Map<string, Map<string, string>>();
  private readonly extraPaths: string[];
  private readonly operatorTerms: string[];

  constructor(extraPaths: ReadonlyArray<string> = [], operatorTerms: ReadonlyArray<string> = []) {
    this.extraPaths = [...extraPaths].filter((p) => p.trim().length > 0).sort((a, b) => b.length - a.length);
    this.operatorTerms = [...operatorTerms].filter((t) => t.trim().length >= 3).sort((a, b) => b.length - a.length);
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

  sanitizePlainString(input: string): string {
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
        const mappedTid = this.sanitizePlainString(decodedTid);
        return `https://app.t3.codes/threads/${mappedEnv}/${encodeURIComponent(mappedTid)}`;
      },
    );

    // Run IDs: run:thread:<encoded-tid>:ordinal:<N>
    out = out.replace(/run:thread:([^:\s"']+):ordinal:(\d+)/gu, (_m, encodedTid: string, ord: string) => {
      const decodedTid = decodeURIComponent(encodedTid);
      const mappedTid = this.sanitizePlainString(decodedTid);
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

    // Turn item IDs & runtime request IDs
    out = out.replace(/turn-item:[^"'\s]+/gu, (m) =>
      this.mapToken("item", m, (n) => `turn-item:fixture-item-${n}`),
    );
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

    // Local filesystem paths (/Users, /home, /Volumes, /opt, /private/var/folders, /var/folders)
    out = out.replace(/\/(?:Users|home|Volumes|opt)\/[^\s"'`,)]+/gu, FIXED_WORKSPACE);
    out = out.replace(/\/(?:private\/)?var\/folders\/[^\s"'`,)]+/gu, FIXED_WORKSPACE);

    // Secrets, tokens, emails, and inline/prefixed JSON sensitive key-value pairs
    out = out.replace(INLINE_SENSITIVE_JSON_PAIR_RE, "$1[REDACTED]$3");
    out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, "[REDACTED_EMAIL]");
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gu, "Bearer [REDACTED]");
    out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,})?\b/gu, "[REDACTED_TOKEN]");
    out = out.replace(/\b(?:rt|at|tok|refresh|sess)_[A-Za-z0-9._-]{16,}\b/giu, "[REDACTED_TOKEN]");
    out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[REDACTED_TOKEN]");
    out = out.replace(/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bsk-[A-Za-z0-9_-]{20,}\b/gu, "[REDACTED_TOKEN]");

    // Operator terms (case-insensitive)
    for (const term of this.operatorTerms) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      out = out.replace(new RegExp(escaped, "giu"), "[REDACTED_OPERATOR]");
    }

    return out;
  }

  sanitizeString(input: string): string {
    const embedded = tryParseEmbeddedJson(input);
    if (embedded !== undefined) {
      const sanitizedObj = this.sanitizeValue(embedded);
      const pretty = input.includes("\n");
      return pretty ? JSON.stringify(sanitizedObj, null, 2) : JSON.stringify(sanitizedObj);
    }
    const slices = findEmbeddedJsonSlices(input);
    if (slices.length > 0) {
      let out = "";
      let cursor = 0;
      for (const s of slices) {
        if (s.start > cursor) {
          out += this.sanitizePlainString(input.slice(cursor, s.start));
        }
        const rawSlice = input.slice(s.start, s.end);
        const sanitizedSlice = this.sanitizeValue(s.parsed);
        out += rawSlice.includes("\n") ? JSON.stringify(sanitizedSlice, null, 2) : JSON.stringify(sanitizedSlice);
        cursor = s.end;
      }
      if (cursor < input.length) {
        out += this.sanitizePlainString(input.slice(cursor));
      }
      return out;
    }
    return this.sanitizePlainString(input);
  }

  sanitizeValue(value: unknown, insideSensitiveSubtree = false): unknown {
    if (typeof value === "string") {
      if (insideSensitiveSubtree && value.length > 0) {
        return "[REDACTED]";
      }
      return this.sanitizeString(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.sanitizeValue(item, insideSensitiveSubtree));
    }
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const safeKey = this.sanitizePlainString(k);
        const childSensitive = insideSensitiveSubtree || isSensitiveFieldName(k);
        out[safeKey] = this.sanitizeValue(v, childSensitive);
      }
      return out;
    }
    return value;
  }
}

function sanitizeProjectRecord(
  proj: Record<string, unknown>,
  idx: number,
  sanitizer: FixtureSanitizer,
): Record<string, unknown> {
  const cloned = sanitizer.sanitizeValue(proj) as Record<string, unknown>;
  cloned.id =
    typeof cloned.id === "string" && cloned.id.startsWith("mcp:fixture-project-")
      ? cloned.id
      : `mcp:fixture-project-${idx}`;
  cloned.title = `fixture-project-${idx}`;
  cloned.workspaceRoot = `${FIXED_WORKSPACE}-${idx}`;
  if (
    cloned.repositoryIdentity &&
    typeof cloned.repositoryIdentity === "object" &&
    !Array.isArray(cloned.repositoryIdentity)
  ) {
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
  if (Array.isArray(cloned.scripts)) cloned.scripts = [];
  if (Array.isArray(cloned.trackedFolders)) cloned.trackedFolders = [];
  return cloned;
}

function sanitizeThreadReadStructured(readResponse: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(readResponse.items)) return readResponse;
  const sanitized = (readResponse.items as Array<Record<string, unknown>>).map((item) => {
    if (typeof item !== "object" || item === null) return item;
    if (item.type === "system_notice") {
      const origLen = typeof item.text === "string" ? item.text.length : 24;
      const base = "Sanitized system notice. ";
      const text =
        item.textTruncated === true
          ? base.repeat(Math.ceil(origLen / base.length)).slice(0, origLen)
          : "Sanitized system notice.";
      return {
        ...item,
        title: typeof item.title === "string" ? "MCP notice" : null,
        text,
      };
    }
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.length > 0) {
      const origLen = item.text.length;
      const base = "Submitted structured output. ";
      return {
        ...item,
        text:
          item.textTruncated === true
            ? base.repeat(Math.ceil(origLen / base.length)).slice(0, origLen)
            : "Submitted structured output.",
      };
    }
    return item;
  });
  return { ...readResponse, items: sanitized };
}

/**
 * Preserves the exact observed MCP result envelope (including any extra/unknown fields and every
 * content block), sanitizing every field in place rather than rebuilding a synthetic envelope.
 */
export function sanitizeObservedEnvelope(
  rawEnvelope: Record<string, unknown>,
  sanitizer: FixtureSanitizer,
  transformStructured?: (structured: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> {
  const sanitizedEnvelope = sanitizer.sanitizeValue(rawEnvelope) as Record<string, unknown>;
  if (
    transformStructured &&
    typeof sanitizedEnvelope.structuredContent === "object" &&
    sanitizedEnvelope.structuredContent !== null &&
    !Array.isArray(sanitizedEnvelope.structuredContent)
  ) {
    const origStructuredJson = JSON.stringify(sanitizedEnvelope.structuredContent);
    const transformed = transformStructured(sanitizedEnvelope.structuredContent as Record<string, unknown>);
    sanitizedEnvelope.structuredContent = transformed;
    if (Array.isArray(sanitizedEnvelope.content)) {
      sanitizedEnvelope.content = sanitizedEnvelope.content.map((block) => {
        if (
          typeof block === "object" &&
          block !== null &&
          !Array.isArray(block) &&
          (block as Record<string, unknown>).type === "text" &&
          typeof (block as Record<string, unknown>).text === "string"
        ) {
          const parsedBlock = tryParseEmbeddedJson((block as Record<string, unknown>).text as string);
          if (parsedBlock !== undefined && JSON.stringify(parsedBlock) === origStructuredJson) {
            return { ...(block as Record<string, unknown>), text: JSON.stringify(transformed) };
          }
        }
        return block;
      });
    }
  }
  return sanitizedEnvelope;
}

interface RawToolCallResult {
  readonly envelope: Record<string, unknown>;
  readonly structured: Record<string, unknown>;
}

class RawRecordingMcpClient {
  private readonly mcpUrl: string;
  private readonly token: string;
  private readonly sanitizer: FixtureSanitizer;
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(mcpUrl: string, token: string, sanitizer: FixtureSanitizer) {
    this.mcpUrl = mcpUrl;
    this.token = token;
    this.sanitizer = sanitizer;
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

  async postRaw(
    method: string,
    params?: Record<string, unknown>,
    isNotification = false,
    allowJsonRpcError = false,
  ): Promise<Record<string, unknown> | null> {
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
      throw new Error(`MCP HTTP ${res.status} on ${method} (body redacted)`);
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
    if (rpc.error && typeof rpc.error === "object" && !allowJsonRpcError) {
      const err = rpc.error as { code?: number; message?: string };
      const safeMsg = err.message ? this.sanitizer.sanitizePlainString(err.message) : "JSON-RPC error";
      throw new Error(`JSON-RPC error (${String(err.code ?? "unknown")}) on ${method}: ${safeMsg}`);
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

  async callToolRaw(name: string, args: Record<string, unknown> = {}): Promise<RawToolCallResult> {
    const rpc = await this.postRaw("tools/call", { name, arguments: args });
    const envelope = (rpc?.result ?? {}) as Record<string, unknown>;
    const content = Array.isArray(envelope.content)
      ? (envelope.content as ReadonlyArray<{ type?: string; text?: string }>)
      : undefined;
    const textBlock = content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
    if (envelope.isError === true) {
      const safeDetail = this.sanitizer.sanitizePlainString(textBlock ?? "tool error");
      throw new Error(`MCP tool ${name} failed: ${safeDetail}`);
    }
    const structured =
      typeof envelope.structuredContent === "object" &&
      envelope.structuredContent !== null &&
      !Array.isArray(envelope.structuredContent)
        ? (envelope.structuredContent as Record<string, unknown>)
        : textBlock !== undefined
          ? (JSON.parse(textBlock) as Record<string, unknown>)
          : {};
    return { envelope, structured };
  }

  async callToolExpectRpcError(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const rpc = await this.postRaw("tools/call", { name, arguments: args }, false, true);
    if (!rpc || typeof rpc.error !== "object" || rpc.error === null) {
      throw new Error(`Expected JSON-RPC error for ${name} on external MCP client.`);
    }
    return { error: rpc.error as Record<string, unknown> };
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

export const REQUIRED_RECORDED_EXCHANGES: Readonly<Record<string, ReadonlyArray<string>>> = {
  initialize: ["handshake"],
  orchestrator_capabilities: ["default"],
  t3_pending_request: ["list_empty", "list_non_empty", "read"],
  t3_project_create: ["create_temp_project"],
  t3_project_delete: ["force_delete"],
  t3_project_list: ["paginated_page"],
  t3_submit_output: ["external_client_rejected", "observed_in_thread_activity"],
  t3_thread_interrupt: ["no_active_run", "active_run"],
  t3_thread_launch: ["idle", "deduplicated_replay", "active"],
  t3_thread_list: ["by_project"],
  t3_thread_read: [
    "messages_default",
    "activity_after_position",
    "activity_default",
    "activity_before_position",
    "activity_item_continuation",
    "activity_waiting_request",
  ],
  t3_thread_send: ["queue", "deduplicated_replay"],
  t3_thread_wait: ["idle", "timed_out", "completed_with_output"],
};

export interface RecordFixturesOptions {
  readonly outDir?: string;
  readonly mcpUrl?: string;
  readonly token?: string;
  readonly stateDir?: string;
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

  const tmpRoot = mkdtempSync(join(tmpdir(), "t3-fixture-rec-"));
  const tmpWorkspaces = [1, 2, 3].map((n) => {
    const dir = join(tmpRoot, `proj-${n}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  });
  const tmpWorkspace = tmpWorkspaces[0]!;
  const recNonce = randomBytes(6).toString("hex");
  const cid = (suffix: string): string => `fixture-rec-${recNonce}-${suffix}`;
  const operatorTerms = collectLocalOperatorTerms();
  const sanitizer = new FixtureSanitizer([...tmpWorkspaces, tmpRoot, homedir()], operatorTerms);
  const client = new RawRecordingMcpClient(rt.mcpUrl, token, sanitizer);
  const createdProjectIds: string[] = [];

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
      source: "wire",
      responseKind: "result",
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
    const capsRaw = await client.callToolRaw("orchestrator_capabilities", capsReq);
    addExchange("orchestrator_capabilities", {
      name: "default",
      description: "Live orchestrator_capabilities discovery response",
      source: "wire",
      responseKind: "result",
      request: { method: "tools/call", params: { name: "orchestrator_capabilities", arguments: capsReq } },
      response: sanitizeObservedEnvelope(capsRaw.envelope, sanitizer),
    });

    // 3. t3_project_create (create 3 controlled projects so pagination works even on an empty T3 installation)
    const createProjArgs = { title: "t3-fixture-project", workspaceRoot: tmpWorkspace };
    const createdProjRaw = await client.callToolRaw("t3_project_create", createProjArgs);
    const createdProjectId = String(createdProjRaw.structured.id);
    createdProjectIds.push(createdProjectId);
    addExchange("t3_project_create", {
      name: "create_temp_project",
      description: "Register a temporary workspace project for isolated checkers",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: {
          name: "t3_project_create",
          arguments: sanitizer.sanitizeValue(createProjArgs) as Record<string, unknown>,
        },
      },
      response: sanitizeObservedEnvelope(createdProjRaw.envelope, sanitizer),
    });

    for (let i = 1; i < tmpWorkspaces.length; i += 1) {
      const extraProj = await client.callToolRaw("t3_project_create", {
        title: `t3-fixture-page-project-${i + 1}`,
        workspaceRoot: tmpWorkspaces[i]!,
      });
      createdProjectIds.push(String(extraProj.structured.id));
    }

    // 4. t3_project_list (guaranteed >= 3 projects so limit: 2 returns 2 rows and non-null nextCursor: 2)
    const listProjArgs = { limit: 2 };
    const listProjRaw = await client.callToolRaw("t3_project_list", listProjArgs);
    addExchange("t3_project_list", {
      name: "paginated_page",
      description: "Paginated t3_project_list response (with >= 3 controlled projects guaranteeing nextCursor=2)",
      source: "wire",
      responseKind: "result",
      request: { method: "tools/call", params: { name: "t3_project_list", arguments: listProjArgs } },
      response: sanitizeObservedEnvelope(listProjRaw.envelope, sanitizer, (structured) => ({
        ...structured,
        projects: Array.isArray(structured.projects)
          ? (structured.projects as Array<Record<string, unknown>>).map((p, idx) =>
              sanitizeProjectRecord(p, idx + 1, sanitizer),
            )
          : [],
      })),
    });

    // Clean up the 2 extra pagination helper projects immediately; remove each ID only after deletion succeeds so finally retries on failure
    while (createdProjectIds.length > 1) {
      const extraId = createdProjectIds[createdProjectIds.length - 1]!;
      await client.callToolRaw("t3_project_delete", { projectId: extraId, force: true });
      createdProjectIds.pop();
    }

    // 5. t3_thread_launch (idle + deduplicated replay)
    const idleLaunchArgs = {
      projectId: createdProjectId,
      title: "fixture-idle-thread",
      modelSelection: { provider: "codex", model: "gpt-6.2-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      clientRequestId: cid("launch-idle"),
    };
    const idleLaunchRaw = await client.callToolRaw("t3_thread_launch", idleLaunchArgs);
    const idleThreadId = String(idleLaunchRaw.structured.threadId);
    addExchange("t3_thread_launch", {
      name: "idle",
      description: "Launch an idle thread without an initial message",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_launch", arguments: sanitizer.sanitizeValue(idleLaunchArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(idleLaunchRaw.envelope, sanitizer),
    });

    const idleDedupRaw = await client.callToolRaw("t3_thread_launch", idleLaunchArgs);
    addExchange("t3_thread_launch", {
      name: "deduplicated_replay",
      description: "Replaying t3_thread_launch with the same clientRequestId returns the same shape (no deduplicated field)",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_launch", arguments: sanitizer.sanitizeValue(idleLaunchArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(idleDedupRaw.envelope, sanitizer),
    });

    // 6. t3_thread_wait (idle), t3_thread_interrupt (no_active_run), t3_pending_request (list empty)
    const idleWaitArgs = { threadId: idleThreadId, timeoutMs: 500 };
    const idleWaitRaw = await client.callToolRaw("t3_thread_wait", idleWaitArgs);
    addExchange("t3_thread_wait", {
      name: "idle",
      description: "Waiting on an idle thread returns immediately with status=idle and runId=null",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_wait", arguments: sanitizer.sanitizeValue(idleWaitArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(idleWaitRaw.envelope, sanitizer),
    });

    const idleInterruptArgs = { threadId: idleThreadId, stop: true, reason: "fixture idle interrupt" };
    const idleInterruptRaw = await client.callToolRaw("t3_thread_interrupt", idleInterruptArgs);
    addExchange("t3_thread_interrupt", {
      name: "no_active_run",
      description: "Interrupting an idle thread returns status=no_active_run and runId=null",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_interrupt",
          arguments: sanitizer.sanitizeValue(idleInterruptArgs) as Record<string, unknown>,
        },
      },
      response: sanitizeObservedEnvelope(idleInterruptRaw.envelope, sanitizer),
    });

    const emptyPendingArgs = { action: "list", threadId: idleThreadId };
    const emptyPendingRaw = await client.callToolRaw("t3_pending_request", emptyPendingArgs);
    addExchange("t3_pending_request", {
      name: "list_empty",
      description: "Listing pending requests on a thread with none returns empty requestIds array",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: {
          name: "t3_pending_request",
          arguments: sanitizer.sanitizeValue(emptyPendingArgs) as Record<string, unknown>,
        },
      },
      response: sanitizeObservedEnvelope(emptyPendingRaw.envelope, sanitizer),
    });

    // 7. Active launch with outputSchema -> wait timed_out -> wait completed with t3_submit_output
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
    const activeLaunchRaw = await client.callToolRaw("t3_thread_launch", activeLaunchArgs);
    const activeThreadId = String(activeLaunchRaw.structured.threadId);
    const activeRunId = String(activeLaunchRaw.structured.runId);
    addExchange("t3_thread_launch", {
      name: "active",
      description: "Launch an active thread with message, modelSelection options, and outputSchema",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_launch",
          arguments: sanitizer.sanitizeValue(activeLaunchArgs) as Record<string, unknown>,
        },
      },
      response: sanitizeObservedEnvelope(activeLaunchRaw.envelope, sanitizer),
    });

    const shortWaitArgs = { threadId: activeThreadId, runId: activeRunId, untilOutput: true, timeoutMs: 25 };
    const shortWaitRaw = await client.callToolRaw("t3_thread_wait", shortWaitArgs);
    let doneWaitArgs: Record<string, unknown> = shortWaitArgs;
    let doneWaitRaw: RawToolCallResult = shortWaitRaw;
    if (shortWaitRaw.structured.timedOut === true) {
      addExchange("t3_thread_wait", {
        name: "timed_out",
        description: "Short t3_thread_wait while run is active returns timedOut=true without output field",
        source: "wire",
        responseKind: "result",
        request: {
          method: "tools/call",
          params: {
            name: "t3_thread_wait",
            arguments: sanitizer.sanitizeValue(shortWaitArgs) as Record<string, unknown>,
          },
        },
        response: sanitizeObservedEnvelope(shortWaitRaw.envelope, sanitizer),
      });
      doneWaitArgs = { threadId: activeThreadId, runId: activeRunId, untilOutput: true, timeoutMs: 15_000 };
      for (let i = 0; i < 12 && doneWaitRaw.structured.timedOut === true; i += 1) {
        doneWaitRaw = await client.callToolRaw("t3_thread_wait", doneWaitArgs);
      }
    }
    if (
      doneWaitRaw.structured.timedOut === true ||
      doneWaitRaw.structured.output === undefined ||
      doneWaitRaw.structured.output === null
    ) {
      throw new Error("Active fixture thread did not submit structured output before wait limit.");
    }
    addExchange("t3_thread_wait", {
      name: "completed_with_output",
      description: "Completed t3_thread_wait with structured output submitted via t3_submit_output",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_wait",
          arguments: sanitizer.sanitizeValue(doneWaitArgs) as Record<string, unknown>,
        },
      },
      response: sanitizeObservedEnvelope(doneWaitRaw.envelope, sanitizer),
    });

    // 8. t3_thread_read (messages, activity afterPosition, default, beforePosition, itemId+textOffset)
    const msgReadArgs = { threadId: activeThreadId, view: "messages", limit: 10 };
    const msgReadRaw = await client.callToolRaw("t3_thread_read", msgReadArgs);
    addExchange("t3_thread_read", {
      name: "messages_default",
      description: "t3_thread_read view=messages returns nested thread, recentRuns, items, nextPosition, hasMore, earlierPosition",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(msgReadArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(msgReadRaw.envelope, sanitizer, sanitizeThreadReadStructured),
    });

    const actAfterArgs = { threadId: activeThreadId, view: "activity", afterPosition: -1, limit: 2 };
    const actAfterRaw = await client.callToolRaw("t3_thread_read", actAfterArgs);
    addExchange("t3_thread_read", {
      name: "activity_after_position",
      description: "t3_thread_read view=activity with afterPosition=-1 paginates forward ascending",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(actAfterArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(actAfterRaw.envelope, sanitizer, sanitizeThreadReadStructured),
    });

    const actDefaultArgs = { threadId: activeThreadId, view: "activity", limit: 2, maxCharsPerItem: 20 };
    const actDefaultRaw = await client.callToolRaw("t3_thread_read", actDefaultArgs);
    addExchange("t3_thread_read", {
      name: "activity_default",
      description: "t3_thread_read view=activity default returns newest window ascending with earlierPosition and truncation",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(actDefaultArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(actDefaultRaw.envelope, sanitizer, sanitizeThreadReadStructured),
    });

    const earlierPos =
      typeof actDefaultRaw.structured.earlierPosition === "number" ? actDefaultRaw.structured.earlierPosition : 2;
    const actBeforeArgs = {
      threadId: activeThreadId,
      view: "activity",
      beforePosition: earlierPos,
      limit: 10,
      maxCharsPerItem: 20_000,
    };
    const actBeforeRaw = await client.callToolRaw("t3_thread_read", actBeforeArgs);
    addExchange("t3_thread_read", {
      name: "activity_before_position",
      description: "t3_thread_read view=activity with beforePosition paginates backward",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(actBeforeArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(actBeforeRaw.envelope, sanitizer, sanitizeThreadReadStructured),
    });

    const fullActRaw = await client.callToolRaw("t3_thread_read", {
      threadId: activeThreadId,
      view: "activity",
      afterPosition: -1,
      limit: 100,
      maxCharsPerItem: 20_000,
    });
    const fullActItems = Array.isArray(fullActRaw.structured.items)
      ? (fullActRaw.structured.items as Array<Record<string, unknown>>)
      : [];
    const submitItem = fullActItems.find(
      (i) => i.type === "dynamic_tool" && typeof i.text === "string" && i.text.includes("t3_submit_output"),
    );
    if (!submitItem) {
      throw new Error("Could not find dynamic_tool t3_submit_output activity item on active fixture thread.");
    }

    const contArgs = {
      threadId: activeThreadId,
      view: "activity",
      itemId: String(submitItem.itemId),
      textOffset: 20,
      maxCharsPerItem: 20,
    };
    const contRaw = await client.callToolRaw("t3_thread_read", contArgs);
    addExchange("t3_thread_read", {
      name: "activity_item_continuation",
      description: "t3_thread_read with itemId + textOffset returns standard envelope with single-element items array (no top-level item/text)",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_read", arguments: sanitizer.sanitizeValue(contArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(contRaw.envelope, sanitizer, sanitizeThreadReadStructured),
    });

    // 9. t3_submit_output:
    //    (a) real wire response when external MCP client calls t3_submit_output (-32601 tool not found)
    //    (b) clearly labelled activity_observed evidence captured from real in-thread dynamic_tool item + wait output
    const extSubmitArgs = { json: '{"ok":true}' };
    const extSubmitErr = await client.callToolExpectRpcError("t3_submit_output", extSubmitArgs);
    addExchange("t3_submit_output", {
      name: "external_client_rejected",
      description: "External MCP client calling in-thread-only t3_submit_output receives JSON-RPC -32602 error",
      source: "wire",
      responseKind: "jsonrpc_error",
      request: {
        method: "tools/call",
        params: { name: "t3_submit_output", arguments: extSubmitArgs },
      },
      response: sanitizer.sanitizeValue(extSubmitErr) as Record<string, unknown>,
    });

    const sanitizedSubmitItem = sanitizer.sanitizeValue(submitItem) as Record<string, unknown>;
    const sanitizedSubmitPayload = JSON.parse(String(sanitizedSubmitItem.text)) as {
      toolName: string;
      input: Record<string, unknown>;
      output: Record<string, unknown>;
    };
    addExchange("t3_submit_output", {
      name: "observed_in_thread_activity",
      description: "Observed in-thread t3_submit_output dynamic_tool activity item and resulting t3_thread_wait.output (activity-derived, not synthesized wire envelope)",
      source: "activity_observed",
      responseKind: "activity_observed",
      request: {
        method: "tools/call",
        params: {
          name: "t3_submit_output",
          arguments: sanitizedSubmitPayload.input,
        },
      },
      response: {
        toolOutput: sanitizedSubmitPayload.output,
        activityItem: sanitizedSubmitItem,
        parsedText: sanitizedSubmitPayload,
        waitOutput: sanitizer.sanitizeValue(doneWaitRaw.structured.output) as Record<string, unknown>,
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
    const sendRaw = await client.callToolRaw("t3_thread_send", sendArgs);
    addExchange("t3_thread_send", {
      name: "queue",
      description: "Queueing a follow-up turn returns threadId, link, messageId, runId, status, delivery",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_send", arguments: sanitizer.sanitizeValue(sendArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(sendRaw.envelope, sanitizer),
    });

    const sendDedupRaw = await client.callToolRaw("t3_thread_send", sendArgs);
    addExchange("t3_thread_send", {
      name: "deduplicated_replay",
      description: "Replaying t3_thread_send with the same clientRequestId returns the same shape (no deduplicated field)",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_thread_send", arguments: sanitizer.sanitizeValue(sendArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(sendDedupRaw.envelope, sanitizer),
    });

    // 11. t3_thread_list (by project)
    const listThreadsArgs = { projectId: createdProjectId, limit: 50, includeSubagents: true };
    const listThreadsRaw = await client.callToolRaw("t3_thread_list", listThreadsArgs);
    addExchange("t3_thread_list", {
      name: "by_project",
      description: "t3_thread_list scoped to a projectId",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: {
          name: "t3_thread_list",
          arguments: sanitizer.sanitizeValue(listThreadsArgs) as Record<string, unknown>,
        },
      },
      response: sanitizeObservedEnvelope(listThreadsRaw.envelope, sanitizer),
    });

    // 12. Pending user question via ask_question (captures t3_pending_request list/read + waiting activity + active interrupt + fallback timed_out if needed)
    const qLaunchRaw = await client.callToolRaw("t3_thread_launch", {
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
    const qThreadId = String(qLaunchRaw.structured.threadId);
    const qRunId = String(qLaunchRaw.structured.runId);
    if (!(toolExchanges.get("t3_thread_wait") ?? []).some((e) => e.name === "timed_out")) {
      const qShortWaitArgs = { threadId: qThreadId, runId: qRunId, untilOutput: false, timeoutMs: 25 };
      const qShortWaitRaw = await client.callToolRaw("t3_thread_wait", qShortWaitArgs);
      if (qShortWaitRaw.structured.timedOut === true) {
        addExchange("t3_thread_wait", {
          name: "timed_out",
          description: "Short t3_thread_wait while run is active returns timedOut=true without output field",
          source: "wire",
          responseKind: "result",
          request: {
            method: "tools/call",
            params: {
              name: "t3_thread_wait",
              arguments: sanitizer.sanitizeValue(qShortWaitArgs) as Record<string, unknown>,
            },
          },
          response: sanitizeObservedEnvelope(qShortWaitRaw.envelope, sanitizer),
        });
      }
    }
    let capturedPending = false;
    for (let i = 0; i < 20; i += 1) {
      const pListArgs = { action: "list", threadId: qThreadId };
      const pListRaw = await client.callToolRaw("t3_pending_request", pListArgs);
      const ids = Array.isArray(pListRaw.structured.requestIds) ? (pListRaw.structured.requestIds as string[]) : [];
      if (ids.length > 0) {
        addExchange("t3_pending_request", {
          name: "list_non_empty",
          description: "Listing pending requests while a user question is active",
          source: "wire",
          responseKind: "result",
          request: {
            method: "tools/call",
            params: {
              name: "t3_pending_request",
              arguments: sanitizer.sanitizeValue(pListArgs) as Record<string, unknown>,
            },
          },
          response: sanitizeObservedEnvelope(pListRaw.envelope, sanitizer),
        });
        const pReadArgs = { action: "read", threadId: qThreadId, requestId: ids[0]! };
        const pReadRaw = await client.callToolRaw("t3_pending_request", pReadArgs);
        addExchange("t3_pending_request", {
          name: "read",
          description: "Reading a pending user question returns requestId and questions array",
          source: "wire",
          responseKind: "result",
          request: {
            method: "tools/call",
            params: {
              name: "t3_pending_request",
              arguments: sanitizer.sanitizeValue(pReadArgs) as Record<string, unknown>,
            },
          },
          response: sanitizeObservedEnvelope(pReadRaw.envelope, sanitizer),
        });
        const waitingActArgs = { threadId: qThreadId, view: "activity", limit: 10 };
        const waitingActRaw = await client.callToolRaw("t3_thread_read", waitingActArgs);
        addExchange("t3_thread_read", {
          name: "activity_waiting_request",
          description: "t3_thread_read view=activity while thread has pendingRequestCount=1 and user_input_request item",
          source: "wire",
          responseKind: "result",
          request: {
            method: "tools/call",
            params: {
              name: "t3_thread_read",
              arguments: sanitizer.sanitizeValue(waitingActArgs) as Record<string, unknown>,
            },
          },
          response: sanitizeObservedEnvelope(waitingActRaw.envelope, sanitizer, sanitizeThreadReadStructured),
        });
        const activeIntArgs = {
          threadId: qThreadId,
          stop: true,
          reason: "fixture active interrupt",
          clientRequestId: cid("interrupt-active"),
        };
        const activeIntRaw = await client.callToolRaw("t3_thread_interrupt", activeIntArgs);
        addExchange("t3_thread_interrupt", {
          name: "active_run",
          description: "Interrupting an active thread returns status=interrupt_requested and non-null runId",
          source: "wire",
          responseKind: "result",
          request: {
            method: "tools/call",
            params: {
              name: "t3_thread_interrupt",
              arguments: sanitizer.sanitizeValue(activeIntArgs) as Record<string, unknown>,
            },
          },
          response: sanitizeObservedEnvelope(activeIntRaw.envelope, sanitizer),
        });
        capturedPending = true;
        break;
      }
      await Bun.sleep(1000);
    }
    if (!capturedPending) {
      await client.callToolRaw("t3_thread_interrupt", { threadId: qThreadId, stop: true, reason: "cleanup" });
      throw new Error("Timed out waiting for ask_question thread to produce a pending request.");
    }

    // 13. t3_project_delete
    const delArgs = { projectId: createdProjectId, force: true };
    const delRaw = await client.callToolRaw("t3_project_delete", delArgs);
    createdProjectIds.length = 0;
    addExchange("t3_project_delete", {
      name: "force_delete",
      description: "Deleting a temporary project returns the full project record with non-null deletedAt",
      source: "wire",
      responseKind: "result",
      request: {
        method: "tools/call",
        params: { name: "t3_project_delete", arguments: sanitizer.sanitizeValue(delArgs) as Record<string, unknown> },
      },
      response: sanitizeObservedEnvelope(delRaw.envelope, sanitizer),
    });

    // Validate completeness + zero sanitization violations for EVERY fixture BEFORE writing any file to disk
    const stagedFiles = new Map<string, string>();
    const sortedTools = [...Object.keys(REQUIRED_RECORDED_EXCHANGES)].sort();
    for (const tool of sortedTools) {
      const recorded = toolExchanges.get(tool) ?? [];
      const expectedOrder = REQUIRED_RECORDED_EXCHANGES[tool] ?? [];
      const byName = new Map(recorded.map((e) => [e.name, e]));
      const missing = expectedOrder.filter((n) => !byName.has(n));
      if (missing.length > 0) {
        throw new Error(`Incomplete fixture capture for '${tool}': missing required exchange(s): ${missing.join(", ")}`);
      }
      const orderedExchanges = expectedOrder.map((n) => byName.get(n)!);
      const schema = toolSchemas.get(tool);
      const doc: ToolFixtureFile = {
        schemaVersion: 1,
        tool,
        ...(schema?.inputSchema ? { inputSchema: schema.inputSchema } : {}),
        ...(schema?.outputSchema ? { outputSchema: schema.outputSchema } : {}),
        exchanges: orderedExchanges,
      };
      const serializedDoc = `${JSON.stringify(doc, null, 2)}\n`;
      const violations = findFixtureSanitizationViolations(serializedDoc, operatorTerms);
      if (violations.length > 0) {
        const summary = violations.map((v) => `${v.path} (${v.category})`).join("; ");
        throw new Error(`Sanitization failed for fixture '${tool}.json' (values redacted): ${summary}`);
      }
      stagedFiles.set(`${tool}.json`, serializedDoc);
    }

    const manifest: FixtureManifest = {
      schemaVersion: 1,
      t3ServerVersion: serverVersion,
      mcpProtocolVersion: protocolVersion,
      recordedDate: new Date().toISOString().slice(0, 10),
      tools: sortedTools,
    };
    stagedFiles.set("manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);

    mkdirSync(outDir, { recursive: true });
    for (const [filename, content] of stagedFiles) {
      writeFileSync(join(outDir, filename), content, "utf8");
    }
    return manifest;
  } finally {
    while (createdProjectIds.length > 0) {
      const pid = createdProjectIds.pop()!;
      try {
        await client.callToolRaw("t3_project_delete", { projectId: pid, force: true });
      } catch {
        // best effort cleanup
      }
    }
    rmSync(tmpRoot, { recursive: true, force: true });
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
