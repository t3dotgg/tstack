import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ModelSelection,
  type OrchestratorCapabilities,
  validateModelPolicy,
  validateModelSelection,
} from "./t3.ts";

export const REQUIRED_ROLES = [
  "builder",
  "key_writer_a",
  "key_writer_b",
  "integrity_judge",
  "reviewer",
  "arbiter",
] as const;

export type RoleName = (typeof REQUIRED_ROLES)[number];

export const MODEL_FAMILIES = ["anthropic", "openai", "google", "xai"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export const DEFAULT_REVIEWER_MAX_ROUNDS = 3;
export const DEFAULT_CHECKER_NO_PROGRESS_TIMEOUT_MS = 900_000; // 15 minutes
export const DEFAULT_CHECKER_WALL_TIMEOUT_MS = 3_600_000; // 60 minutes

export interface CheckerCapsConfig {
  readonly noProgressTimeoutMs: number;
  readonly wallTimeoutMs: number;
}

export interface RoleLockConfig extends ModelSelection {
  readonly family: ModelFamily;
  readonly timeoutMs: number;
  readonly maxRounds: number;
}

export interface LockFile {
  readonly version: 1;
  readonly checkerCaps: CheckerCapsConfig;
  readonly roles: Readonly<Record<RoleName, RoleLockConfig>>;
}

const VALID_FAMILIES = new Set<string>(MODEL_FAMILIES);

const FAMILY_PATTERNS: ReadonlyArray<readonly [ModelFamily, ReadonlyArray<string>]> = [
  ["anthropic", ["claude", "opus", "sonnet", "haiku", "fable"]],
  ["openai", ["gpt", "sol", "codex", "o1", "o3", "o4"]],
  ["google", ["gemini", "neon"]],
  ["xai", ["grok"]],
];

export function defaultLockPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "lock.json");
}

export function inferModelFamily(model: string): ModelFamily | null {
  const lower = model.toLowerCase();
  for (const [family, keywords] of FAMILY_PATTERNS) {
    if (keywords.some((word) => new RegExp(`(^|[^a-z])${word}`).test(lower))) {
      return family;
    }
  }
  return null;
}

function validateRoleConfig(
  roleName: RoleName,
  raw: unknown,
): { readonly ok: true; readonly role: RoleLockConfig } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: [`Role '${roleName}' must be an object.`] };
  }
  const obj = raw as Record<string, unknown>;
  const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  const familyRaw = typeof obj.family === "string" ? obj.family.trim() : "";
  const timeoutMs = obj.timeoutMs;
  const maxRounds = obj.maxRounds;

  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  if (obj.options !== undefined) {
    if (!Array.isArray(obj.options)) {
      errors.push(`Role '${roleName}' options must be an array when present.`);
    } else {
      for (const opt of obj.options) {
        if (
          typeof opt !== "object" ||
          opt === null ||
          typeof (opt as Record<string, unknown>).id !== "string" ||
          !(opt as Record<string, unknown>).id ||
          (typeof (opt as Record<string, unknown>).value !== "string" &&
            typeof (opt as Record<string, unknown>).value !== "boolean")
        ) {
          errors.push(`Role '${roleName}' has malformed option entry.`);
        } else {
          const o = opt as { id: string; value: string | boolean };
          options.push({ id: o.id.trim(), value: o.value });
        }
      }
    }
  }

  const policy = validateModelPolicy({ provider, model, options });
  if (!policy.ok) {
    errors.push(`Role '${roleName}': ${policy.reason}`);
  }

  if (!VALID_FAMILIES.has(familyRaw)) {
    errors.push(
      `Role '${roleName}' has invalid or missing family '${familyRaw}' (expected one of ${MODEL_FAMILIES.join(", ")}).`,
    );
  } else {
    const inferred = inferModelFamily(model);
    if (inferred !== null && inferred !== familyRaw) {
      errors.push(`Role '${roleName}' declares family '${familyRaw}' but model '${model}' belongs to '${inferred}'.`);
    }
  }

  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    errors.push(`Role '${roleName}' must specify a positive integer timeoutMs.`);
  }
  const effectiveMaxRounds =
    roleName === "reviewer" && maxRounds === undefined ? DEFAULT_REVIEWER_MAX_ROUNDS : maxRounds;
  if (typeof effectiveMaxRounds !== "number" || !Number.isInteger(effectiveMaxRounds) || effectiveMaxRounds <= 0) {
    errors.push(`Role '${roleName}' must specify a positive integer maxRounds.`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    role: {
      provider,
      model,
      family: familyRaw as ModelFamily,
      ...(options.length > 0 ? { options } : {}),
      timeoutMs: timeoutMs as number,
      maxRounds: effectiveMaxRounds as number,
    },
  };
}

function validateCheckerCaps(
  raw: unknown,
): { readonly ok: true; readonly checkerCaps: CheckerCapsConfig } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  // Backward compatibility: legacy version-1 lockfiles without checkerCaps use the Fix D defaults.
  if (raw === undefined) {
    return {
      ok: true,
      checkerCaps: {
        noProgressTimeoutMs: DEFAULT_CHECKER_NO_PROGRESS_TIMEOUT_MS,
        wallTimeoutMs: DEFAULT_CHECKER_WALL_TIMEOUT_MS,
      },
    };
  }
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      errors: ["Lock file 'checkerCaps' must be an object (noProgressTimeoutMs, wallTimeoutMs)."],
    };
  }
  const obj = raw as Record<string, unknown>;
  const noProgress = obj.noProgressTimeoutMs;
  const wall = obj.wallTimeoutMs;
  if (typeof noProgress !== "number" || !Number.isInteger(noProgress) || noProgress <= 0) {
    errors.push("Lock file checkerCaps.noProgressTimeoutMs must be a positive integer.");
  }
  if (typeof wall !== "number" || !Number.isInteger(wall) || wall <= 0) {
    errors.push("Lock file checkerCaps.wallTimeoutMs must be a positive integer.");
  }
  if (errors.length === 0 && (noProgress as number) > (wall as number)) {
    errors.push(
      `Lock file checkerCaps.noProgressTimeoutMs (${String(noProgress)}) cannot exceed checkerCaps.wallTimeoutMs (${String(wall)}).`,
    );
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    checkerCaps: {
      noProgressTimeoutMs: noProgress as number,
      wallTimeoutMs: wall as number,
    },
  };
}

export function validateLockFile(
  raw: unknown,
): { readonly ok: true; readonly lock: LockFile } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ["Lock file root must be a JSON object."] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    errors.push(`Unsupported lock file version '${String(obj.version)}' (expected 1).`);
  }
  const capsCheck = validateCheckerCaps(obj.checkerCaps);
  if (!capsCheck.ok) {
    errors.push(...capsCheck.errors);
  }
  if (typeof obj.roles !== "object" || obj.roles === null || Array.isArray(obj.roles)) {
    return { ok: false, errors: [...errors, "Lock file missing 'roles' object."] };
  }

  const rawRoles = obj.roles as Record<string, unknown>;
  const roles = {} as Record<RoleName, RoleLockConfig>;

  for (const roleName of REQUIRED_ROLES) {
    if (!(roleName in rawRoles)) {
      errors.push(`Lock file missing required role '${roleName}'.`);
      continue;
    }
    const checked = validateRoleConfig(roleName, rawRoles[roleName]);
    if (!checked.ok) {
      errors.push(...checked.errors);
    } else {
      roles[roleName] = checked.role;
    }
  }

  if (roles.key_writer_a && roles.key_writer_b && roles.key_writer_a.family === roles.key_writer_b.family) {
    errors.push(
      `Cross-family violation: key_writer_a and key_writer_b share family '${roles.key_writer_a.family}'.`,
    );
  }
  if (roles.integrity_judge && roles.builder && roles.integrity_judge.family === roles.builder.family) {
    errors.push(
      `Cross-family violation: integrity_judge and builder share family '${roles.builder.family}'.`,
    );
  }
  if (roles.reviewer && roles.builder && roles.reviewer.family === roles.builder.family) {
    errors.push(`Cross-family violation: reviewer and builder share family '${roles.builder.family}'.`);
  }
  if (roles.arbiter && roles.builder && roles.arbiter.family === roles.builder.family) {
    errors.push(`Cross-family violation: arbiter and builder share family '${roles.builder.family}'.`);
  }
  if (roles.arbiter && roles.reviewer && roles.arbiter.family === roles.reviewer.family) {
    errors.push(`Cross-family violation: arbiter and reviewer share family '${roles.reviewer.family}'.`);
  }

  if (errors.length > 0 || !capsCheck.ok) return { ok: false, errors };
  return { ok: true, lock: { version: 1, checkerCaps: capsCheck.checkerCaps, roles } };
}

export function validateLockCapabilities(
  lock: LockFile,
  capabilities: OrchestratorCapabilities,
): { readonly ok: true } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  for (const roleName of REQUIRED_ROLES) {
    const role = lock.roles[roleName];
    const verdict = validateModelSelection(role, capabilities);
    if (!verdict.ok) {
      errors.push(`Role '${roleName}' (${role.provider}/${role.model}): ${verdict.reason}`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function computePreFixDLockDigestsFromText(rawText: string, parsed: unknown): ReadonlyArray<string> {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const obj = parsed as Record<string, unknown>;
  if (!("checkerCaps" in obj)) return [];
  // Restrict legacy pre-Fix-D digest migration strictly to the exact Fix D default caps so
  // checkerCaps stays cryptographically pinned across resumes instead of accepting arbitrary edits.
  const caps = obj.checkerCaps;
  if (
    typeof caps !== "object" ||
    caps === null ||
    Array.isArray(caps) ||
    (caps as Record<string, unknown>).noProgressTimeoutMs !== DEFAULT_CHECKER_NO_PROGRESS_TIMEOUT_MS ||
    (caps as Record<string, unknown>).wallTimeoutMs !== DEFAULT_CHECKER_WALL_TIMEOUT_MS
  ) {
    return [];
  }
  const candidates = new Set<string>();
  // 1) Raw-text removal preserving original indentation/line endings/key order.
  const strippedTrailingComma = rawText.replace(/^[ \t]*"checkerCaps"\s*:\s*\{[^{}]*\}\s*,\r?\n/mu, "");
  if (strippedTrailingComma !== rawText) candidates.add(strippedTrailingComma);
  const strippedLeadingComma = rawText.replace(/,\r?\n[ \t]*"checkerCaps"\s*:\s*\{[^{}]*\}(?=\r?\n)/mu, "");
  if (strippedLeadingComma !== rawText) candidates.add(strippedLeadingComma);
  // 2) Standard 2-space JSON serialization (with and without trailing newline) and compact JSON.
  const withoutCaps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k !== "checkerCaps") withoutCaps[k] = v;
  }
  const pretty = JSON.stringify(withoutCaps, null, 2);
  candidates.add(`${pretty}\n`);
  candidates.add(pretty);
  candidates.add(JSON.stringify(withoutCaps));
  const digests: string[] = [];
  for (const candidate of candidates) {
    digests.push(createHash("sha256").update(Buffer.from(candidate, "utf8")).digest("hex"));
  }
  return digests;
}

export function readLockFileRaw(lockPath = defaultLockPath()): {
  readonly lockPath: string;
  readonly lockBytes: Buffer;
  readonly lockSha256: string;
  readonly legacyLockSha256Candidates: ReadonlyArray<string>;
  readonly parsed: unknown;
} {
  const bytes = readFileSync(lockPath);
  const rawText = bytes.toString("utf8");
  const lockSha256 = createHash("sha256").update(bytes).digest("hex");
  const parsed = JSON.parse(rawText) as unknown;
  const legacyLockSha256Candidates = computePreFixDLockDigestsFromText(rawText, parsed);
  return { lockPath, lockBytes: bytes, lockSha256, legacyLockSha256Candidates, parsed };
}

export function loadLockFile(lockPath = defaultLockPath()): {
  readonly lock: LockFile;
  readonly lockPath: string;
  readonly lockSha256: string;
  readonly legacyLockSha256Candidates: ReadonlyArray<string>;
} {
  const raw = readLockFileRaw(lockPath);
  const verdict = validateLockFile(raw.parsed);
  if (!verdict.ok) {
    throw new Error(`Invalid lock file (${lockPath}): ${verdict.errors.join("; ")}`);
  }
  return {
    lock: verdict.lock,
    lockPath: raw.lockPath,
    lockSha256: raw.lockSha256,
    legacyLockSha256Candidates: raw.legacyLockSha256Candidates,
  };
}

/**
 * Upgrade-path digest check for saved runs started before Fix D added `checkerCaps`
 * to version-1 `lock.json`: returns true ONLY when removing the top-level `checkerCaps`
 * field from the parsed lockfile reproduces the exact recorded SHA-256 digest,
 * preserving full cryptographic pinning of `version` and every role's model/options/timeouts.
 */
export function matchesPreFixDLockDigest(lockPath: string, expectedLockSha256: string): boolean {
  try {
    const raw = readLockFileRaw(lockPath);
    return raw.legacyLockSha256Candidates.includes(expectedLockSha256);
  } catch {
    return false;
  }
}

export function matchesPinnedLockDigest(
  expectedLockSha256: string | undefined,
  observedLockSha256: string | undefined,
  legacyCandidates?: ReadonlyArray<string>,
): boolean {
  if (!expectedLockSha256) return true;
  if (observedLockSha256 === expectedLockSha256) return true;
  return Boolean(legacyCandidates?.includes(expectedLockSha256));
}
