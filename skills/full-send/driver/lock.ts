import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  arbiterCheckEdgesForStage,
  arbiterSlotForStage,
  type ArbiterCheckStage,
  DEFAULT_CHECKER_CAPS,
  DEFAULT_SOFT_CAP_MAX_MS,
  DEFAULT_SOFT_CAP_RATIO,
  DISTINCT_FAMILY_EDGES,
  type DistinctFamilyViolation,
  evaluateDistinctFamilyEdges,
  GRAPH_SLOTS,
  type SlotName,
  V1_LOAD_EDGES,
} from "./graph.ts";
import {
  type ModelSelection,
  type OrchestratorCapabilities,
  validateModelPolicy,
  validateModelSelection,
} from "./t3.ts";

export { DEFAULT_CHECKER_CAPS, DEFAULT_SOFT_CAP_MAX_MS, DEFAULT_SOFT_CAP_RATIO };

export const REQUIRED_ROLES = [
  "builder",
  "key_writer_a",
  "key_writer_b",
  "integrity_judge",
  "reviewer",
  "arbiter",
] as const;

export type RoleName = (typeof REQUIRED_ROLES)[number];

/**
 * Roles a v1 lock may leave out. Absent means today's behavior.
 * fix_builder: from review round FIX_BUILDER_FROM_ROUND on, review fix turns run on this model in a fresh thread.
 */
export const OPTIONAL_ROLES = ["fix_builder"] as const;
export type OptionalRoleName = (typeof OPTIONAL_ROLES)[number];
export const FIX_BUILDER_FROM_ROUND = 2;

export const MODEL_FAMILIES = ["anthropic", "openai", "google", "xai"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export const DEFAULT_REVIEWER_MAX_ROUNDS = 3;

export interface CheckerCapsConfig {
  readonly noProgressTimeoutMs: number;
  readonly wallTimeoutMs: number;
}

export interface RoleLockConfigV1 extends ModelSelection {
  readonly family: ModelFamily;
  readonly timeoutMs: number;
  readonly maxRounds: number;
  /**
   * R-P23: before any checker cap interrupt (wall or no-progress), the driver steers the checker ONCE
   * to submit its best answer now, at min(cap * softCapRatio, softCapMaxMs). Optional in the file;
   * the loader fills DEFAULT_SOFT_CAP_RATIO and DEFAULT_SOFT_CAP_MAX_MS.
   */
  readonly softCapRatio?: number;
  readonly softCapMaxMs?: number;
}

export type ResolvedRouteValue = string | Readonly<Record<string, unknown>>;

export interface RoleLockConfigV2 extends ModelSelection {
  readonly canonicalModel: string;
  readonly family: string;
  readonly resolvedRoute: ResolvedRouteValue;
  readonly auxiliaryModels?: ReadonlyArray<string>;
  readonly timeoutMs: number;
  readonly maxRounds: number;
  readonly softCapRatio?: number;
  readonly softCapMaxMs?: number;
}

export type RoleLockConfig = RoleLockConfigV1 | RoleLockConfigV2;

export interface LockFileV1 {
  readonly version: 1;
  readonly checkerCaps: CheckerCapsConfig;
  readonly roles: Readonly<Record<RoleName, RoleLockConfigV1> & Partial<Record<OptionalRoleName, RoleLockConfigV1>>>;
}

export interface LockFileV2 {
  readonly version: 2;
  readonly snapshotId: string;
  readonly checkerCaps: CheckerCapsConfig;
  readonly roles: Readonly<Record<SlotName, RoleLockConfigV2>>;
}

export type LockFile = LockFileV1 | LockFileV2;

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

/**
 * Unified slot lookup across Lock v1 and Lock v2.
 * On Lock v1, both `key_arbiter` and `review_arbiter` resolve to the legacy `arbiter` role.
 */
export function getSlotConfig(lock: LockFile, slot: SlotName): RoleLockConfig | undefined {
  if (lock.version === 2) {
    return lock.roles[slot];
  }
  if (slot === "key_arbiter" || slot === "review_arbiter") {
    return lock.roles.arbiter;
  }
  return lock.roles[slot];
}

export function requireSlotConfig(lock: LockFile, slot: SlotName): RoleLockConfig {
  const cfg = getSlotConfig(lock, slot);
  if (!cfg) {
    const label = lock.version === 1 && (slot === "key_arbiter" || slot === "review_arbiter") ? "arbiter" : slot;
    throw new Error(`Lock file is missing configuration for slot '${label}'.`);
  }
  return cfg;
}

export function lockSlotFamilies(lock: LockFile): Partial<Record<SlotName, string>> {
  const families: Partial<Record<SlotName, string>> = {};
  for (const slot of GRAPH_SLOTS) {
    const cfg = getSlotConfig(lock, slot);
    if (cfg) {
      families[slot] = cfg.family;
    }
  }
  return families;
}

export function slotLabelForLock(lock: LockFile, slot: SlotName): string {
  if (lock.version === 1 && (slot === "key_arbiter" || slot === "review_arbiter")) {
    return "arbiter";
  }
  return slot;
}

/**
 * Verifies a slot's declared family on Lock v1 via `inferModelFamily`.
 * On Lock v2, `family` is an opaque catalog string and `inferModelFamily` is never called.
 */
export function verifySlotFamily(
  lock: LockFile,
  slot: SlotName,
  errorFactory: (message: string) => Error = (message) => new Error(message),
): string {
  const cfg = getSlotConfig(lock, slot);
  const label = slotLabelForLock(lock, slot);
  if (!cfg) {
    throw errorFactory(`Lock file is missing required role '${label}'.`);
  }
  if (lock.version === 2) {
    return cfg.family;
  }
  const inferred = inferModelFamily(cfg.model);
  if (inferred !== null && inferred !== cfg.family) {
    throw errorFactory(`Role '${label}' declares family '${cfg.family}' but model '${cfg.model}' belongs to '${inferred}'.`);
  }
  return inferred ?? cfg.family;
}

export interface ArbiterIndependenceCheck {
  readonly ok: boolean;
  readonly slot: "key_arbiter" | "review_arbiter";
  readonly arbiter: RoleLockConfig;
  readonly violations: ReadonlyArray<DistinctFamilyViolation>;
}

/**
 * Evaluates the graph edges required before dispatching the arbiter for `stage`.
 */
export function checkLockArbiterIndependence(lock: LockFile, stage: ArbiterCheckStage): ArbiterIndependenceCheck {
  const slot = arbiterSlotForStage(stage);
  const arbiter = requireSlotConfig(lock, slot);
  const edges = arbiterCheckEdgesForStage(stage, lock.version);
  const violations = evaluateDistinctFamilyEdges({
    current: lockSlotFamilies(lock),
    edges,
  });
  return {
    ok: violations.length === 0,
    slot,
    arbiter,
    violations,
  };
}

export function serializeLockSnapshot(lock: LockFile): string {
  return `${JSON.stringify(lock, null, 2)}\n`;
}

function validateRoleConfigV1(
  roleName: RoleName | OptionalRoleName,
  raw: unknown,
): { readonly ok: true; readonly role: RoleLockConfigV1 } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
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
  const softCapRatio = obj.softCapRatio ?? DEFAULT_SOFT_CAP_RATIO;
  const softCapMaxMs = obj.softCapMaxMs ?? DEFAULT_SOFT_CAP_MAX_MS;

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

  if (typeof softCapRatio !== "number" || !Number.isFinite(softCapRatio) || softCapRatio <= 0 || softCapRatio >= 1) {
    errors.push(`Role '${roleName}' softCapRatio must be a number strictly between 0 and 1 when present.`);
  }
  if (typeof softCapMaxMs !== "number" || !Number.isInteger(softCapMaxMs) || softCapMaxMs <= 0) {
    errors.push(`Role '${roleName}' softCapMaxMs must be a positive integer when present.`);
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
      softCapRatio: softCapRatio as number,
      softCapMaxMs: softCapMaxMs as number,
    },
  };
}

function isValidResolvedRoute(value: unknown): value is ResolvedRouteValue {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateRoleConfigV2(
  slotName: SlotName,
  raw: unknown,
): { readonly ok: true; readonly role: RoleLockConfigV2 } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: [`Slot '${slotName}' must be an object.`] };
  }
  const obj = raw as Record<string, unknown>;
  const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  const canonicalModel = typeof obj.canonicalModel === "string" ? obj.canonicalModel.trim() : "";
  const family = typeof obj.family === "string" ? obj.family.trim() : "";
  const resolvedRoute = obj.resolvedRoute;
  const timeoutMs = obj.timeoutMs;
  const maxRounds = obj.maxRounds;
  const softCapRatio = obj.softCapRatio !== undefined ? obj.softCapRatio : DEFAULT_SOFT_CAP_RATIO;
  const softCapMaxMs = obj.softCapMaxMs !== undefined ? obj.softCapMaxMs : DEFAULT_SOFT_CAP_MAX_MS;

  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  if (obj.options !== undefined) {
    if (!Array.isArray(obj.options)) {
      errors.push(`Slot '${slotName}' options must be an array when present.`);
    } else {
      for (const opt of obj.options) {
        if (
          typeof opt !== "object" ||
          opt === null ||
          Array.isArray(opt) ||
          typeof (opt as Record<string, unknown>).id !== "string" ||
          ((opt as Record<string, unknown>).id as string).trim().length === 0 ||
          (typeof (opt as Record<string, unknown>).value !== "string" &&
            typeof (opt as Record<string, unknown>).value !== "boolean")
        ) {
          errors.push(`Slot '${slotName}' has malformed option entry.`);
        } else {
          const o = opt as { id: string; value: string | boolean };
          options.push({ id: o.id.trim(), value: o.value });
        }
      }
    }
  }

  const policy = validateModelPolicy({ provider, model, options });
  if (!policy.ok) {
    errors.push(`Slot '${slotName}': ${policy.reason}`);
  }

  if (canonicalModel.length === 0) {
    errors.push(`Slot '${slotName}' must specify a non-empty string canonicalModel.`);
  }
  if (family.length === 0) {
    errors.push(`Slot '${slotName}' must specify a non-empty string family.`);
  }
  if (!isValidResolvedRoute(resolvedRoute)) {
    errors.push(`Slot '${slotName}' must specify a non-empty string or object resolvedRoute.`);
  }

  let auxiliaryModels: ReadonlyArray<string> | undefined;
  if (obj.auxiliaryModels !== undefined) {
    if (
      !Array.isArray(obj.auxiliaryModels) ||
      obj.auxiliaryModels.some((m) => typeof m !== "string" || m.trim().length === 0)
    ) {
      errors.push(`Slot '${slotName}' auxiliaryModels must be an array of non-empty strings when present.`);
    } else {
      auxiliaryModels = obj.auxiliaryModels.map((m) => (m as string).trim());
    }
  }

  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    errors.push(`Slot '${slotName}' must specify a positive integer timeoutMs.`);
  }
  if (typeof maxRounds !== "number" || !Number.isInteger(maxRounds) || maxRounds <= 0) {
    errors.push(`Slot '${slotName}' must specify a positive integer maxRounds.`);
  }
  if (typeof softCapRatio !== "number" || !Number.isFinite(softCapRatio) || softCapRatio <= 0 || softCapRatio >= 1) {
    errors.push(`Slot '${slotName}' softCapRatio must be a number strictly between 0 and 1 when present.`);
  }
  if (typeof softCapMaxMs !== "number" || !Number.isInteger(softCapMaxMs) || softCapMaxMs <= 0) {
    errors.push(`Slot '${slotName}' softCapMaxMs must be a positive integer when present.`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    role: {
      provider,
      model,
      canonicalModel,
      family,
      ...(options.length > 0 ? { options } : {}),
      resolvedRoute: resolvedRoute as ResolvedRouteValue,
      ...(auxiliaryModels !== undefined ? { auxiliaryModels } : {}),
      timeoutMs: timeoutMs as number,
      maxRounds: maxRounds as number,
      softCapRatio: softCapRatio as number,
      softCapMaxMs: softCapMaxMs as number,
    },
  };
}

/** R-P23: when the one submit-now turn is sent for a cap of `capMs`. */
export function softCapMs(capMs: number, role: Pick<RoleLockConfig, "softCapRatio" | "softCapMaxMs">): number {
  const ratio = role.softCapRatio ?? DEFAULT_SOFT_CAP_RATIO;
  const maxMs = role.softCapMaxMs ?? DEFAULT_SOFT_CAP_MAX_MS;
  return Math.max(1, Math.min(Math.floor(capMs * ratio), maxMs));
}

function validateCheckerCaps(
  raw: unknown,
): { readonly ok: true; readonly checkerCaps: CheckerCapsConfig } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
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

function validateLockFileV1(
  obj: Record<string, unknown>,
): { readonly ok: true; readonly lock: LockFileV1 } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  const capsCheck = validateCheckerCaps(obj.checkerCaps);
  if (!capsCheck.ok) {
    errors.push(...capsCheck.errors);
  }
  if (typeof obj.roles !== "object" || obj.roles === null || Array.isArray(obj.roles)) {
    return { ok: false, errors: [...errors, "Lock file missing 'roles' object."] };
  }

  const rawRoles = obj.roles as Record<string, unknown>;
  const roles = {} as Record<RoleName, RoleLockConfigV1> & Partial<Record<OptionalRoleName, RoleLockConfigV1>>;

  for (const roleName of REQUIRED_ROLES) {
    if (!(roleName in rawRoles)) {
      errors.push(`Lock file missing required role '${roleName}'.`);
      continue;
    }
    const checked = validateRoleConfigV1(roleName, rawRoles[roleName]);
    if (!checked.ok) {
      errors.push(...checked.errors);
    } else {
      roles[roleName] = checked.role;
    }
  }

  for (const roleName of OPTIONAL_ROLES) {
    if (rawRoles[roleName] === undefined) continue;
    const checked = validateRoleConfigV1(roleName, rawRoles[roleName]);
    if (!checked.ok) {
      errors.push(...checked.errors);
    } else {
      roles[roleName] = checked.role;
    }
  }

  const currentFamilies: Partial<Record<SlotName, string>> = {};
  if (roles.builder) currentFamilies.builder = roles.builder.family;
  if (roles.fix_builder) currentFamilies.fix_builder = roles.fix_builder.family;
  if (roles.key_writer_a) currentFamilies.key_writer_a = roles.key_writer_a.family;
  if (roles.key_writer_b) currentFamilies.key_writer_b = roles.key_writer_b.family;
  if (roles.integrity_judge) currentFamilies.integrity_judge = roles.integrity_judge.family;
  if (roles.reviewer) currentFamilies.reviewer = roles.reviewer.family;
  if (roles.arbiter) currentFamilies.review_arbiter = roles.arbiter.family;

  const violations = evaluateDistinctFamilyEdges({
    current: currentFamilies,
    edges: V1_LOAD_EDGES,
    preserveEdgeOrder: true,
  });
  for (const violation of violations) {
    const leftLabel = violation.edge.left === "review_arbiter" ? "arbiter" : violation.edge.left;
    const rightLabel = violation.edge.right === "review_arbiter" ? "arbiter" : violation.edge.right;
    errors.push(`Cross-family violation: ${leftLabel} and ${rightLabel} share family '${violation.family}'.`);
  }

  if (errors.length > 0 || !capsCheck.ok) return { ok: false, errors };
  return { ok: true, lock: { version: 1, checkerCaps: capsCheck.checkerCaps, roles } };
}

function validateLockFileV2(
  obj: Record<string, unknown>,
): { readonly ok: true; readonly lock: LockFileV2 } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  const snapshotId = typeof obj.snapshotId === "string" ? obj.snapshotId.trim() : "";
  if (snapshotId.length === 0) {
    errors.push("Lock file v2 must specify a non-empty string 'snapshotId'.");
  }
  const capsCheck = validateCheckerCaps(obj.checkerCaps);
  if (!capsCheck.ok) {
    errors.push(...capsCheck.errors);
  }
  if (typeof obj.roles !== "object" || obj.roles === null || Array.isArray(obj.roles)) {
    return { ok: false, errors: [...errors, "Lock file missing 'roles' object."] };
  }

  const rawRoles = obj.roles as Record<string, unknown>;
  const roles = {} as Record<SlotName, RoleLockConfigV2>;
  const currentFamilies: Partial<Record<SlotName, string>> = {};

  for (const slotName of GRAPH_SLOTS) {
    if (!(slotName in rawRoles)) {
      errors.push(`Lock file missing required slot '${slotName}'.`);
      continue;
    }
    const checked = validateRoleConfigV2(slotName, rawRoles[slotName]);
    if (!checked.ok) {
      errors.push(...checked.errors);
    } else {
      roles[slotName] = checked.role;
      currentFamilies[slotName] = checked.role.family;
    }
  }

  const violations = evaluateDistinctFamilyEdges({
    current: currentFamilies,
    edges: DISTINCT_FAMILY_EDGES,
  });
  for (const violation of violations) {
    errors.push(
      `Cross-family violation: ${violation.pair[0]} and ${violation.pair[1]} share family '${violation.family}'.`,
    );
  }

  if (errors.length > 0 || !capsCheck.ok) return { ok: false, errors };
  return { ok: true, lock: { version: 2, snapshotId, checkerCaps: capsCheck.checkerCaps, roles } };
}

export function validateLockFile(
  raw: unknown,
): { readonly ok: true; readonly lock: LockFile } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ["Lock file root must be a JSON object."] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version === 1) {
    return validateLockFileV1(obj);
  }
  if (obj.version === 2) {
    return validateLockFileV2(obj);
  }
  return {
    ok: false,
    errors: [`Unsupported lock file version '${String(obj.version)}' (expected 1 or 2).`],
  };
}

export function validateLockCapabilities(
  lock: LockFile,
  capabilities: OrchestratorCapabilities,
): { readonly ok: true } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  if (lock.version === 2) {
    for (const slotName of GRAPH_SLOTS) {
      const role = lock.roles[slotName];
      const verdict = validateModelSelection(role, capabilities);
      if (!verdict.ok) {
        errors.push(`Slot '${slotName}' (${role.provider}/${role.model}): ${verdict.reason}`);
      }
    }
    return errors.length === 0 ? { ok: true } : { ok: false, errors };
  }
  for (const roleName of REQUIRED_ROLES) {
    const role = lock.roles[roleName];
    const verdict = validateModelSelection(role, capabilities);
    if (!verdict.ok) {
      errors.push(`Role '${roleName}' (${role.provider}/${role.model}): ${verdict.reason}`);
    }
  }
  for (const roleName of OPTIONAL_ROLES) {
    const role = lock.roles[roleName];
    if (!role) continue;
    const verdict = validateModelSelection(role, capabilities);
    if (!verdict.ok) {
      errors.push(`Role '${roleName}' (${role.provider}/${role.model}): ${verdict.reason}`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function readLockFileRaw(lockPath = defaultLockPath()): {
  readonly lockPath: string;
  readonly lockBytes: Buffer;
  readonly lockSha256: string;
  readonly parsed: unknown;
} {
  const bytes = readFileSync(lockPath);
  const rawText = bytes.toString("utf8");
  const lockSha256 = createHash("sha256").update(bytes).digest("hex");
  const parsed = JSON.parse(rawText) as unknown;
  return { lockPath, lockBytes: bytes, lockSha256, parsed };
}

export function loadLockFile(lockPath = defaultLockPath()): {
  readonly lock: LockFile;
  readonly lockPath: string;
  readonly lockSha256: string;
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
  };
}

export function matchesPinnedLockDigest(
  expectedLockSha256: string | undefined,
  observedLockSha256: string | undefined,
): boolean {
  if (!expectedLockSha256) return true;
  return observedLockSha256 === expectedLockSha256;
}
