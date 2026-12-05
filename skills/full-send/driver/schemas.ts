import { createHash } from "node:crypto";

export const CHECKER_ROLES = [
  "key_writer_a",
  "key_writer_b",
  "reviewer",
  "integrity_judge",
  "arbiter",
] as const;

export type CheckerRole = (typeof CHECKER_ROLES)[number];

export const FULL_SHA_RE = /^[0-9a-f]{40}$/u;

export const ENTRY_POINT_KINDS = ["function", "command", "ui_action"] as const;
export type EntryPointKind = (typeof ENTRY_POINT_KINDS)[number];

export interface EntryPointSpec {
  readonly kind: EntryPointKind;
  readonly name: string;
  readonly signature: string;
  readonly input_schema: string;
  readonly output_schema: string;
}

export const RUNNER_RUNTIMES = ["python3", "bun", "node", "cargo", "swift"] as const;
export type RunnerRuntime = (typeof RUNNER_RUNTIMES)[number];

export interface RunnerDescriptor {
  readonly runtime: RunnerRuntime;
  readonly entry: string;
  readonly argv: ReadonlyArray<string>;
}

export const KEY_GRADE_MODES = ["oracle-grade", "old-code-grade"] as const;
export type KeyGradeMode = (typeof KEY_GRADE_MODES)[number];

export interface PublicFixtureCase {
  readonly layer: string;
  readonly rule: string;
  readonly input: unknown;
}

export interface KeyWriterOutput {
  readonly status: "contract" | "no_contract";
  readonly oracle_command: string | null;
  readonly rules: ReadonlyArray<string>;
  readonly reason: string;
  readonly grade_mode?: KeyGradeMode | null;
  readonly entry_point?: EntryPointSpec | null;
  readonly base_runner?: RunnerDescriptor | null;
  readonly public_fixtures?: ReadonlyArray<PublicFixtureCase>;
}

export const ORACLE_LANGUAGES = ["python3", "bun"] as const;
export type OracleLanguage = (typeof ORACLE_LANGUAGES)[number];

export interface KeyOracleAuthorOutput {
  readonly language: OracleLanguage;
  readonly oracle_source: string;
  readonly input_gen_source: string;
  readonly reason: string;
}

export interface KeyArbitrationOutput {
  readonly ruling: "select_a" | "select_b" | "synthesize" | "no_contract" | "ambiguous";
  readonly grade_mode: KeyGradeMode | null;
  readonly entry_point: EntryPointSpec | null;
  readonly rules: ReadonlyArray<string>;
  readonly public_fixtures: ReadonlyArray<PublicFixtureCase>;
  readonly base_runner: RunnerDescriptor | null;
  readonly reason: string;
}

export interface OracleDisagreementCase {
  readonly id: string;
  readonly layer: string;
  readonly rule_a: string;
  readonly rule_b: string;
  readonly input: unknown;
  readonly expected_a: unknown;
  readonly expected_b: unknown;
  /** Exact canonical JSON literals from Python/keytool (preserving int `1` vs float `1.0`). */
  readonly input_json?: string;
  readonly expected_a_json?: string;
  readonly expected_b_json?: string;
}

export type OracleCaseChoice = "pick_a" | "pick_b" | "ambiguous";

export interface OracleCaseRuling {
  readonly id: string;
  readonly choice: OracleCaseChoice;
  readonly reason: string;
}

export interface KeyOracleArbitrationOutput {
  readonly rulings: ReadonlyArray<OracleCaseRuling>;
  readonly summary: string;
}

export type OracleDisagreementResolutionMap = Readonly<Record<string, "A" | "B">>;

export const CATEGORY_GENERAL_RULE_THRESHOLD = 3;
export const MAX_CATEGORY_SLUG_LENGTH = 64;
export const MISSING_GENERAL_RULE_CATEGORY = "missing-general-rule";

export function normalizeCategorySlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

export function buildGeneralRuleBuilderInstruction(categories: ReadonlyArray<string>): string {
  const unique = [...new Set(categories.map(normalizeCategorySlug).filter(Boolean))].sort();
  return (
    `General-rule requirement for category ${unique.map((c) => `'${c}'`).join(", ")}: ` +
    `${CATEGORY_GENERAL_RULE_THRESHOLD} or more findings occurred in this category. ` +
    `Replace per-case special cases with ONE general rule covering the whole category ` +
    `(same outcome means one code path and one test). ` +
    `The next review will verify that one general rule exists for this category; ` +
    `further per-case findings in this category will be automatically downgraded to non-blocking nits.`
  );
}

export interface ReviewerFinding {
  readonly id: string;
  readonly severity: "blocker" | "should" | "nit";
  readonly category: string;
  readonly file: string;
  readonly line: number | null;
  readonly summary: string;
  readonly claim_challenged: string | null;
}

export interface ReviewerOutput {
  readonly verdict: "APPROVE" | "CHANGES";
  readonly reviewed_base: string;
  readonly reviewed_head: string;
  readonly findings: ReadonlyArray<ReviewerFinding>;
}

export const INTEGRITY_RULES = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"] as const;
export type IntegrityRule = (typeof INTEGRITY_RULES)[number];

export interface IntegrityRuling {
  readonly flag_id: string;
  readonly ruling: "KEEP" | "REPLACE" | "REVERT";
  readonly rule?: IntegrityRule;
  readonly category: string;
  readonly reason: string;
  readonly alternative?: string | null;
}

export const INTEGRITY_CLAIM_STATUSES = ["verified", "unverified", "contradicted"] as const;
export type IntegrityClaimStatus = (typeof INTEGRITY_CLAIM_STATUSES)[number];

export interface IntegrityClaimRuling {
  readonly claim: string;
  readonly status: IntegrityClaimStatus;
  readonly reason: string;
}

export interface IntegrityJudgeOutput {
  readonly verdict: "PASS" | "CHANGES";
  readonly rulings: ReadonlyArray<IntegrityRuling>;
  readonly claim_rulings?: ReadonlyArray<IntegrityClaimRuling>;
}

export const ARBITER_AGREES_WITH = ["builder", "reviewer", "neither"] as const;
export type ArbiterAgreesWith = (typeof ARBITER_AGREES_WITH)[number];

export const ARBITER_PRECEDENT_KINDS = ["codebase", "standard"] as const;
export type ArbiterPrecedentKind = (typeof ARBITER_PRECEDENT_KINDS)[number];

export interface ArbiterPrecedentCitation {
  readonly kind: ArbiterPrecedentKind;
  readonly reference: string;
  readonly behavior: string;
}

export function formatPrecedentCitation(precedent: ArbiterPrecedentCitation): string {
  return `${precedent.kind} (${precedent.reference}): ${precedent.behavior}`;
}

export interface ArbiterOutput {
  readonly ruling: "uphold" | "dismiss" | "ambiguous";
  readonly agrees_with: ArbiterAgreesWith;
  readonly category: string;
  readonly precedent_establishes_reading: boolean;
  readonly precedent_cited: ArbiterPrecedentCitation | null;
  readonly reversible: boolean;
  readonly decision: string;
  readonly reason: string;
}

export const BUILDER_REPLY_ACTIONS = ["fix", "dispute", "decline"] as const;
export type BuilderReplyAction = (typeof BUILDER_REPLY_ACTIONS)[number];

export interface BuilderFindingResponse {
  readonly finding_id: string;
  readonly action: BuilderReplyAction;
  readonly reason: string;
}

export interface BuilderReplyOutput {
  readonly responses: ReadonlyArray<BuilderFindingResponse>;
}

export interface CheckerOutputByRole {
  readonly key_writer_a: KeyWriterOutput;
  readonly key_writer_b: KeyWriterOutput;
  readonly reviewer: ReviewerOutput;
  readonly integrity_judge: IntegrityJudgeOutput;
  readonly arbiter: ArbiterOutput;
}

export class CheckerOutputValidationError extends Error {
  readonly role: CheckerRole;
  readonly errors: ReadonlyArray<string>;

  constructor(role: CheckerRole, errors: ReadonlyArray<string>) {
    super(`Invalid ${role} output: ${errors.join("; ")}`);
    this.name = "CheckerOutputValidationError";
    this.role = role;
    this.errors = [...errors];
  }
}

export class BuilderReplyValidationError extends Error {
  readonly errors: ReadonlyArray<string>;

  constructor(errors: ReadonlyArray<string>) {
    super(`Invalid builder reply: ${errors.join("; ")}`);
    this.name = "BuilderReplyValidationError";
    this.errors = [...errors];
  }
}

const CHECKER_ROLE_SET = new Set<string>(CHECKER_ROLES);

export function isCheckerRole(role: string): role is CheckerRole {
  return CHECKER_ROLE_SET.has(role);
}

// --- Unified Schema + Validator DSL (one definition yields both JSON Schema and validator) ---

interface OutputSchema<T> {
  toJsonSchema(): Record<string, unknown>;
  parse(raw: unknown, path: string, errors: string[]): T | undefined;
}

interface ObjectField<T, Opt extends boolean = false> {
  readonly schema: OutputSchema<T>;
  readonly optionalInValidator: Opt;
}

type FieldEntry<T = unknown> = OutputSchema<T> | ObjectField<T, boolean>;

type InferField<E> =
  E extends OutputSchema<infer T>
    ? T
    : E extends ObjectField<infer T, infer Opt>
      ? Opt extends true
        ? T | undefined
        : T
      : never;

type ObjectResult<F extends Record<string, FieldEntry<unknown>>> = {
  -readonly [K in keyof F as F[K] extends ObjectField<unknown, true> ? never : K]: InferField<F[K]>;
} & {
  -readonly [K in keyof F as F[K] extends ObjectField<unknown, true> ? K : never]?: Exclude<InferField<F[K]>, undefined>;
};

function isObjectField(entry: FieldEntry<unknown>): entry is ObjectField<unknown, boolean> {
  return "optionalInValidator" in entry && "schema" in entry;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireCategorySlug(value: unknown, path: string, errors: string[]): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`${path} must be a non-empty category slug`);
    return undefined;
  }
  const normalized = normalizeCategorySlug(value);
  if (normalized.length === 0 || normalized.length > MAX_CATEGORY_SLUG_LENGTH) {
    errors.push(`${path} must normalize to a 1..${MAX_CATEGORY_SLUG_LENGTH} char lowercase hyphenated slug`);
    return undefined;
  }
  return normalized;
}

const s = {
  string(opts?: {
    readonly nonEmpty?: boolean;
    readonly trim?: boolean;
    readonly noNul?: boolean;
    readonly sha40?: boolean;
    readonly category?: boolean;
    readonly schemaEnum?: ReadonlyArray<string>;
  }): OutputSchema<string> {
    return {
      toJsonSchema: () =>
        opts?.schemaEnum && opts.schemaEnum.length > 0
          ? { type: "string", enum: [...opts.schemaEnum] }
          : { type: "string" },
      parse: (raw, path, errors) => {
        if (opts?.category) return requireCategorySlug(raw, path, errors);
        if (opts?.sha40) {
          if (typeof raw === "string" && FULL_SHA_RE.test(raw)) return raw;
          errors.push(`${path} must be a 40-character lowercase hex SHA`);
          return undefined;
        }
        if (opts?.noNul) {
          if (typeof raw === "string" && !raw.includes("\0")) return raw;
          errors.push(`${path} must be a valid string without NUL bytes`);
          return undefined;
        }
        if (opts?.nonEmpty) {
          if (typeof raw !== "string" || raw.trim().length === 0) {
            errors.push(`${path} must be a non-empty string`);
            return undefined;
          }
          return opts.trim ? raw.trim() : raw;
        }
        if (typeof raw !== "string") {
          errors.push(`${path} must be a string`);
          return undefined;
        }
        return opts?.trim ? raw.trim() : raw;
      },
    };
  },

  enum<const T extends readonly string[]>(values: T): OutputSchema<T[number]> {
    const allowed = new Set<string>(values);
    return {
      toJsonSchema: () => ({ type: "string", enum: [...values] }),
      parse: (raw, path, errors) => {
        if (typeof raw === "string" && allowed.has(raw)) return raw as T[number];
        errors.push(`${path} must be one of ${values.join(", ")}`);
        return undefined;
      },
    };
  },

  int(opts?: { readonly min?: number }): OutputSchema<number> {
    return {
      toJsonSchema: () =>
        opts?.min !== undefined ? { type: "integer", minimum: opts.min } : { type: "integer" },
      parse: (raw, path, errors) => {
        if (typeof raw === "number" && Number.isInteger(raw) && (opts?.min === undefined || raw >= opts.min)) {
          return raw;
        }
        errors.push(opts?.min === 1 ? `${path} must be a positive integer` : `${path} must be an integer`);
        return undefined;
      },
    };
  },

  boolean(): OutputSchema<boolean> {
    return {
      toJsonSchema: () => ({ type: "boolean" }),
      parse: (raw, path, errors) => {
        if (typeof raw === "boolean") return raw;
        errors.push(`${path} must be a boolean`);
        return undefined;
      },
    };
  },

  nullable<T>(inner: OutputSchema<T>, opts?: { readonly typeArray?: boolean }): OutputSchema<T | null> {
    return {
      toJsonSchema: () => {
        const innerSchema = inner.toJsonSchema();
        return opts?.typeArray
          ? { type: [innerSchema.type as string, "null"] }
          : { anyOf: [innerSchema, { type: "null" }] };
      },
      parse: (raw, path, errors) => {
        if (raw === null) return null;
        const before = errors.length;
        const parsed = inner.parse(raw, path, errors);
        if (
          parsed === undefined &&
          errors.length === before + 1 &&
          !errors[before]!.endsWith(" or null") &&
          !errors[before]!.includes("must be a JSON object")
        ) {
          errors[before] = `${errors[before]} or null`;
        }
        return parsed;
      },
    };
  },

  array<T>(
    item: OutputSchema<T>,
    opts?: {
      readonly minItems?: number;
      readonly maxItems?: number;
      readonly boundsAfterItems?: boolean;
      readonly typeError?: string;
    },
  ): OutputSchema<T[]> {
    return {
      toJsonSchema: () => {
        const bounds = {
          ...(opts?.minItems !== undefined ? { minItems: opts.minItems } : {}),
          ...(opts?.maxItems !== undefined ? { maxItems: opts.maxItems } : {}),
        };
        return opts?.boundsAfterItems
          ? { type: "array", items: item.toJsonSchema(), ...bounds }
          : { type: "array", ...bounds, items: item.toJsonSchema() };
      },
      parse: (raw, path, errors) => {
        if (!Array.isArray(raw)) {
          errors.push(`${path} ${opts?.typeError ?? "must be an array"}`);
          return undefined;
        }
        const out: T[] = [];
        for (let i = 0; i < raw.length; i += 1) {
          const parsed = item.parse(raw[i], `${path}[${i}]`, errors);
          if (parsed !== undefined) out.push(parsed);
        }
        return out;
      },
    };
  },

  anyOf(branches: ReadonlyArray<OutputSchema<unknown>>): OutputSchema<unknown> {
    return {
      toJsonSchema: () => ({ anyOf: branches.map((b) => b.toJsonSchema()) }),
      parse: (raw, path, errors) => {
        for (const b of branches) {
          const branchErrors: string[] = [];
          const res = b.parse(raw, path, branchErrors);
          if (branchErrors.length === 0 && res !== undefined) return res;
        }
        errors.push(`${path} did not match any allowed schema variant`);
        return undefined;
      },
    };
  },

  optionalInValidator<T>(schema: OutputSchema<T>): ObjectField<T, true> {
    return { schema, optionalInValidator: true };
  },

  object<F extends Record<string, FieldEntry<unknown>>>(
    fields: F,
    opts?: { readonly rootLabel?: string; readonly stopOnShapeError?: boolean },
  ): OutputSchema<ObjectResult<F>> {
    const entries = Object.entries(fields);
    const allowedKeys = new Set(entries.map(([k]) => k));
    return {
      toJsonSchema: () => {
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const [k, entry] of entries) {
          required.push(k);
          properties[k] = (isObjectField(entry) ? entry.schema : entry).toJsonSchema();
        }
        return {
          type: "object",
          additionalProperties: false,
          required,
          properties,
        };
      },
      parse: (raw, path, errors) => {
        const label = path || opts?.rootLabel || "output";
        if (!isPlainRecord(raw)) {
          errors.push(`${label} must be a JSON object`);
          return undefined;
        }
        const shapeStart = errors.length;
        for (const [k, entry] of entries) {
          const optional = isObjectField(entry) && entry.optionalInValidator;
          if (!optional && !Object.prototype.hasOwnProperty.call(raw, k)) {
            errors.push(`${label} missing required property '${k}'`);
          }
        }
        for (const k of Object.keys(raw)) {
          if (!allowedKeys.has(k)) {
            errors.push(`${label} has unexpected property '${k}'`);
          }
        }
        if (opts?.stopOnShapeError && errors.length > shapeStart) {
          return undefined;
        }
        const out: Record<string, unknown> = {};
        let allValid = true;
        for (const [k, entry] of entries) {
          const optional = isObjectField(entry) && entry.optionalInValidator;
          const fieldSchema = isObjectField(entry) ? entry.schema : entry;
          const hasProp = Object.prototype.hasOwnProperty.call(raw, k);
          if (optional && !hasProp) continue;
          const childPath = path ? `${path}.${k}` : k;
          const parsed = fieldSchema.parse(raw[k], childPath, errors);
          if (parsed === undefined) {
            allValid = false;
          } else {
            out[k] = parsed;
          }
        }
        return allValid ? (out as ObjectResult<F>) : undefined;
      },
    };
  },
} as const;

// --- Domain helpers (canonical JSON, equality, runner exec argv) ---

export function normalizeRuleIds(rules: ReadonlyArray<string>): string[] {
  return [...new Set(rules.map((r) => r.trim()).filter((r) => r.length > 0))].sort();
}

/**
 * Matches Python `json.dumps(obj, sort_keys=True, separators=(',', ':'))` (ASCII-escaped,
 * compact separators, code-point sorted object keys) so disagreement IDs match `keytool.py`.
 */
export function canonicalJsonAscii(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value).replace(
      /[\u007f-\uffff]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonAscii(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${canonicalJsonAscii(k)}:${canonicalJsonAscii(obj[k])}`).join(",")}}`;
}

/**
 * Strict recursive JSON equality matching `keytool.py`'s `_json_equal`.
 */
export function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => jsonValuesEqual(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
    const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
      if (!jsonValuesEqual(objA[k], objB[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Computes the exact `keytool.py` `_disagreement_id` (`D-<10 hex chars>`).
 */
export function computeOracleDisagreementId(params: {
  readonly modelA: string;
  readonly modelB: string;
  readonly layer: string;
  readonly input: unknown;
  readonly ruleA: string;
  readonly expectedA: unknown;
  readonly ruleB: string;
  readonly expectedB: unknown;
}): string {
  const inpCanon = canonicalJsonAscii(params.input);
  const payload = canonicalJsonAscii([
    params.modelA,
    params.modelB,
    params.layer,
    inpCanon,
    params.ruleA,
    canonicalJsonAscii(params.expectedA),
    params.ruleB,
    canonicalJsonAscii(params.expectedB),
  ]);
  return `D-${createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 10)}`;
}

export function rulesEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const na = normalizeRuleIds(a);
  const nb = normalizeRuleIds(b);
  return na.length === nb.length && na.every((v, i) => v === nb[i]);
}

function normalizeSpecField(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

export function entryPointsEqual(a: EntryPointSpec, b: EntryPointSpec): boolean {
  return (
    a.kind === b.kind &&
    normalizeSpecField(a.name) === normalizeSpecField(b.name) &&
    normalizeSpecField(a.signature) === normalizeSpecField(b.signature) &&
    normalizeSpecField(a.input_schema) === normalizeSpecField(b.input_schema) &&
    normalizeSpecField(a.output_schema) === normalizeSpecField(b.output_schema)
  );
}

const ALLOWED_PYTHON_LEADING_FLAGS = new Set(["-u", "-B", "-E", "-s", "-S"]);
const ALLOWED_NODE_LEADING_FLAGS = new Set(["--no-warnings", "--experimental-strip-types"]);

function validateRunnerEntryPath(entry: string, path: string, errors: string[]): void {
  const entrySegments = entry ? entry.split(/[\\/]+/u) : [];
  if (
    entry &&
    (entry.startsWith("/") ||
      entry.startsWith("\\") ||
      entry.includes("\\") ||
      entry.includes("\0") ||
      entrySegments.some((seg) => seg === "" || seg === "." || seg === ".."))
  ) {
    errors.push(`${path}.entry must be a clean normalized repo-relative file path without '.', '..', or backslashes`);
  }
}

export function runnerDescriptorToExecArgv(desc: RunnerDescriptor): string[] {
  // General rule: construct execution argv deterministically from verified `(runtime, entry, argv)`.
  if (desc.runtime === "python3" || desc.runtime === "node") {
    const allowedLeading = desc.runtime === "python3" ? ALLOWED_PYTHON_LEADING_FLAGS : ALLOWED_NODE_LEADING_FLAGS;
    const leading: string[] = [];
    let idx = 0;
    while (idx < desc.argv.length && allowedLeading.has(desc.argv[idx]!)) {
      leading.push(desc.argv[idx]!);
      idx += 1;
    }
    const rest = desc.argv[idx] === desc.entry ? desc.argv.slice(idx + 1) : desc.argv.slice(idx);
    return [desc.runtime, ...leading, desc.entry, ...rest];
  }
  if (desc.runtime === "bun") {
    if (desc.argv.length === 0) return ["bun", "run", desc.entry];
    if (desc.argv[0] === "run" && desc.argv[1] === desc.entry) return ["bun", "run", desc.entry, ...desc.argv.slice(2)];
    const rest = desc.argv[0] === desc.entry ? desc.argv.slice(1) : desc.argv;
    return ["bun", desc.entry, ...rest];
  }
  if (desc.runtime === "cargo") {
    const cleaned: string[] = [];
    let pastDashDash = false;
    for (let i = 1; i < desc.argv.length; i += 1) {
      const tok = desc.argv[i]!;
      if (tok === "--") pastDashDash = true;
      if (!pastDashDash && tok === "--manifest-path") {
        i += 1;
        continue;
      }
      if (!pastDashDash && tok.startsWith("--manifest-path=")) continue;
      cleaned.push(tok);
    }
    return ["cargo", "run", "--manifest-path", desc.entry, ...cleaned];
  }
  if (desc.runtime === "swift" && (desc.entry === "Package.swift" || desc.entry.endsWith("/Package.swift"))) {
    const pkgDir = desc.entry === "Package.swift" ? "." : desc.entry.slice(0, -"/Package.swift".length);
    const cleaned: string[] = [];
    let pastDashDash = false;
    for (let i = 1; i < desc.argv.length; i += 1) {
      const tok = desc.argv[i]!;
      if (tok === "--") pastDashDash = true;
      if (!pastDashDash && tok === "--package-path") {
        i += 1;
        continue;
      }
      if (!pastDashDash && tok.startsWith("--package-path=")) continue;
      cleaned.push(tok);
    }
    return ["swift", "run", "--package-path", pkgDir, ...cleaned];
  }
  if (desc.argv.length === 0) {
    return [desc.runtime, desc.entry];
  }
  return [desc.runtime, desc.entry, ...(desc.argv[0] === desc.entry ? desc.argv.slice(1) : desc.argv)];
}

function posixShellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/u.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function formatRunnerCommandForKeytool(desc: RunnerDescriptor): string {
  return runnerDescriptorToExecArgv(desc).map(posixShellQuote).join(" ");
}

function dedupeNonEmptyIds(ids?: ReadonlyArray<string>): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string" || raw.trim().length === 0 || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

// --- Unified output shape definitions (single source of truth for schema + validator) ---

const ENTRY_POINT_DEF: OutputSchema<EntryPointSpec> = s.object({
  kind: s.enum(ENTRY_POINT_KINDS),
  name: s.string({ nonEmpty: true, trim: true }),
  signature: s.string({ nonEmpty: true, trim: true }),
  input_schema: s.string({ nonEmpty: true, trim: true }),
  output_schema: s.string({ nonEmpty: true, trim: true }),
});

const RUNNER_DESCRIPTOR_RAW_DEF = s.object({
  runtime: s.enum(RUNNER_RUNTIMES),
  entry: s.string({ nonEmpty: true, trim: true }),
  argv: s.array(s.string({ noNul: true }), { typeError: "must be an array of strings" }),
});

const RUNNER_DESCRIPTOR_DEF: OutputSchema<RunnerDescriptor> = {
  toJsonSchema: () => RUNNER_DESCRIPTOR_RAW_DEF.toJsonSchema(),
  parse: (raw, path, errors) => {
    const parsed = RUNNER_DESCRIPTOR_RAW_DEF.parse(raw, path, errors);
    if (!parsed) {
      if (isPlainRecord(raw) && typeof raw.entry === "string" && raw.entry.trim()) {
        validateRunnerEntryPath(raw.entry.trim(), path, errors);
      }
      return undefined;
    }
    const { runtime: rt, entry, argv } = parsed;
    validateRunnerEntryPath(entry, path, errors);
    // General rule: bind executed argv strictly to the verified tracked `entry` using ONLY explicit operand-free leading flags.
    if (rt === "python3" || rt === "node") {
      const allowedLeading = rt === "python3" ? ALLOWED_PYTHON_LEADING_FLAGS : ALLOWED_NODE_LEADING_FLAGS;
      if (argv.length > 0) {
        let idx = 0;
        while (idx < argv.length && argv[idx]!.startsWith("-")) {
          if (!allowedLeading.has(argv[idx]!)) {
            errors.push(`${path}.argv contains unsupported leading flag '${argv[idx]}' before '${entry}' for runtime '${rt}'`);
            break;
          }
          idx += 1;
        }
        if (argv[idx] !== entry) {
          errors.push(`${path}.argv script target must equal ${path}.entry ('${entry}') for runtime '${rt}'`);
        }
      }
    } else if (rt === "bun") {
      const validDirect = argv.length === 0 || argv[0] === entry;
      const validRun = argv.length >= 2 && argv[0] === "run" && argv[1] === entry;
      if (!validDirect && !validRun) {
        errors.push(`${path}.argv must be empty, start with '${entry}', or start with ['run', '${entry}'] for runtime 'bun'`);
      }
    } else if (rt === "cargo") {
      if (entry !== "Cargo.toml" && !entry.endsWith("/Cargo.toml")) {
        errors.push(`${path}.entry must point to a Cargo.toml manifest for runtime 'cargo'`);
      }
      if (argv.length === 0 || argv[0] !== "run") {
        errors.push(`${path}.argv must start with 'run' for runtime 'cargo'`);
      }
      for (let i = 1; i < argv.length; i += 1) {
        const tok = argv[i]!;
        if (tok === "--") break;
        if (tok === "--manifest-path") {
          if (argv[i + 1] !== entry) {
            errors.push(`${path}.argv --manifest-path must equal ${path}.entry ('${entry}')`);
          }
          i += 1;
        } else if (tok.startsWith("--manifest-path=")) {
          if (tok.slice("--manifest-path=".length) !== entry) {
            errors.push(`${path}.argv --manifest-path must equal ${path}.entry ('${entry}')`);
          }
        }
      }
    } else if (rt === "swift") {
      if (entry === "Package.swift" || entry.endsWith("/Package.swift")) {
        if (argv.length === 0 || argv[0] !== "run") {
          errors.push(`${path}.argv must start with 'run' for swift package execution`);
        }
        const pkgDir = entry === "Package.swift" ? "." : entry.slice(0, -"/Package.swift".length);
        for (let i = 1; i < argv.length; i += 1) {
          const tok = argv[i]!;
          if (tok === "--") break;
          if (tok === "--package-path") {
            if (argv[i + 1] !== pkgDir) {
              errors.push(`${path}.argv --package-path must equal '${pkgDir}' for '${entry}'`);
            }
            i += 1;
          } else if (tok.startsWith("--package-path=")) {
            if (tok.slice("--package-path=".length) !== pkgDir) {
              errors.push(`${path}.argv --package-path must equal '${pkgDir}' for '${entry}'`);
            }
          }
        }
      } else if (entry.endsWith(".swift")) {
        if (argv.length > 0 && argv[0] !== entry) {
          errors.push(`${path}.argv[0] must equal ${path}.entry ('${entry}') for swift script execution`);
        }
      } else {
        errors.push(`${path}.entry must be a .swift file or Package.swift for runtime 'swift'`);
      }
    }
    return { runtime: rt, entry, argv };
  },
};

const BUILDER_GRADE_RUNNER_DEF = s.object({
  runtime: s.enum(RUNNER_RUNTIMES),
  entry: s.string({ nonEmpty: true, trim: true }),
  args: s.array(s.string({ noNul: true }), { typeError: "must be an array of strings" }),
});

const PUBLIC_FIXTURE_WIRE_DEF = s.object({
  layer: s.string({ nonEmpty: true, trim: true }),
  rule: s.string({ nonEmpty: true, trim: true }),
  input_json: s.string({ nonEmpty: true }),
});

const PUBLIC_FIXTURE_DEF: OutputSchema<PublicFixtureCase> = {
  toJsonSchema: () => PUBLIC_FIXTURE_WIRE_DEF.toJsonSchema(),
  parse: (raw, path, errors) => {
    if (!isPlainRecord(raw)) {
      errors.push(`${path} must be an object`);
      return undefined;
    }
    const hasInputJson = Object.prototype.hasOwnProperty.call(raw, "input_json");
    const hasRawInput = Object.prototype.hasOwnProperty.call(raw, "input");
    const allowedKeys = new Set(["layer", "rule", hasInputJson ? "input_json" : "input"]);
    for (const k of Object.keys(raw)) {
      if (!allowedKeys.has(k)) errors.push(`${path} has unexpected property '${k}'`);
    }
    const layer = s.string({ nonEmpty: true, trim: true }).parse(raw.layer, `${path}.layer`, errors);
    const rule = s.string({ nonEmpty: true, trim: true }).parse(raw.rule, `${path}.rule`, errors);
    let inputVal: unknown;
    if (hasInputJson) {
      if (typeof raw.input_json !== "string" || raw.input_json.trim().length === 0) {
        errors.push(`${path}.input_json must be a non-empty JSON string`);
      } else {
        try {
          inputVal = JSON.parse(raw.input_json);
          if (!isPlainRecord(inputVal)) {
            errors.push(`${path}.input_json must parse to a JSON object (required by keytool.py)`);
            inputVal = undefined;
          }
        } catch (err) {
          errors.push(
            `${path}.input_json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else if (hasRawInput) {
      if (!isPlainRecord(raw.input)) {
        errors.push(`${path}.input must be a JSON object (required by keytool.py)`);
      } else {
        inputVal = raw.input;
      }
    } else {
      errors.push(`${path} missing required 'input_json' (or 'input')`);
    }
    return layer && rule && (hasInputJson || hasRawInput) ? { layer, rule, input: inputVal } : undefined;
  },
};

const KEY_WRITER_DEF = s.object(
  {
    status: s.enum(["contract", "no_contract"] as const),
    oracle_command: s.nullable(s.string(), { typeArray: true }),
    rules: s.array(s.string({ nonEmpty: true }), { typeError: "must be an array of strings" }),
    reason: s.string({ nonEmpty: true }),
    grade_mode: s.optionalInValidator(s.nullable(s.enum(KEY_GRADE_MODES))),
    entry_point: s.optionalInValidator(s.nullable(ENTRY_POINT_DEF)),
    base_runner: s.optionalInValidator(s.nullable(RUNNER_DESCRIPTOR_DEF)),
    public_fixtures: s.optionalInValidator(s.array(PUBLIC_FIXTURE_DEF)),
  },
  { stopOnShapeError: true },
);

function makeKeyOracleAuthorDef(allowEmptyOracle: boolean): OutputSchema<KeyOracleAuthorOutput> {
  return s.object({
    language: s.enum(ORACLE_LANGUAGES),
    oracle_source: s.string({ nonEmpty: !allowEmptyOracle }),
    input_gen_source: s.string({ nonEmpty: true }),
    reason: s.string({ nonEmpty: true }),
  });
}

const KEY_ORACLE_AUTHOR_DEF = makeKeyOracleAuthorDef(false);

const KEY_ARBITRATION_DEF = s.object({
  ruling: s.enum(["select_a", "select_b", "synthesize", "no_contract", "ambiguous"] as const),
  grade_mode: s.nullable(s.enum(KEY_GRADE_MODES)),
  entry_point: s.nullable(ENTRY_POINT_DEF),
  rules: s.array(s.string({ nonEmpty: true, trim: true }), { typeError: "must be an array of strings" }),
  public_fixtures: s.array(PUBLIC_FIXTURE_DEF),
  base_runner: s.nullable(RUNNER_DESCRIPTOR_DEF),
  reason: s.string({ nonEmpty: true }),
});

function makeKeyOracleArbitrationDef(expectedIds?: ReadonlyArray<string>): OutputSchema<KeyOracleArbitrationOutput> {
  const ids = dedupeNonEmptyIds(expectedIds);
  return s.object({
    rulings: s.array(
      s.object({
        id: s.string({ nonEmpty: true, trim: true, ...(ids.length > 0 ? { schemaEnum: ids } : {}) }),
        choice: s.enum(["pick_a", "pick_b", "ambiguous"] as const),
        reason: s.string({ nonEmpty: true, trim: true }),
      }),
      ids.length > 0 ? { minItems: ids.length, maxItems: ids.length, boundsAfterItems: true } : undefined,
    ),
    summary: s.string({ nonEmpty: true, trim: true }),
  });
}

const KEY_ORACLE_ARBITRATION_DEF = makeKeyOracleArbitrationDef();

const REVIEWER_DEF = s.object({
  verdict: s.enum(["APPROVE", "CHANGES"] as const),
  reviewed_base: s.string({ sha40: true }),
  reviewed_head: s.string({ sha40: true }),
  findings: s.array(
    s.object({
      id: s.string({ nonEmpty: true }),
      severity: s.enum(["blocker", "should", "nit"] as const),
      category: s.string({ category: true }),
      file: s.string({ nonEmpty: true }),
      line: s.nullable(s.int({ min: 1 })),
      summary: s.string({ nonEmpty: true }),
      claim_challenged: s.nullable(s.string({ nonEmpty: true })),
    }),
  ),
});

const INTEGRITY_CLAIM_RULING_DEF = s.object({
  claim: s.string({ nonEmpty: true }),
  status: s.enum(INTEGRITY_CLAIM_STATUSES),
  reason: s.string({ nonEmpty: true }),
});

function makeIntegrityJudgeDef(opts?: {
  readonly expectedFlagIds?: ReadonlyArray<string>;
  readonly includeClaimRulings?: boolean;
  readonly requireClaimRulings?: boolean;
}): OutputSchema<IntegrityJudgeOutput> {
  const uniqueFlagIds = opts?.expectedFlagIds ? [...new Set(opts.expectedFlagIds)] : [];
  const includeClaimRulings = opts?.includeClaimRulings ?? true;
  const rulingsField = s.array(
    s.object({
      flag_id: s.string({ nonEmpty: true, ...(uniqueFlagIds.length > 0 ? { schemaEnum: uniqueFlagIds } : {}) }),
      ruling: s.enum(["KEEP", "REPLACE", "REVERT"] as const),
      rule: s.enum(INTEGRITY_RULES),
      category: s.string({ category: true }),
      reason: s.string({ nonEmpty: true }),
      alternative: s.nullable(s.string()),
    }),
    uniqueFlagIds.length > 0 ? { minItems: uniqueFlagIds.length, maxItems: uniqueFlagIds.length } : undefined,
  );
  if (!includeClaimRulings) {
    return s.object({
      verdict: s.enum(["PASS", "CHANGES"] as const),
      rulings: rulingsField,
    });
  }
  const claimRulingsArray = s.array(INTEGRITY_CLAIM_RULING_DEF);
  return s.object({
    verdict: s.enum(["PASS", "CHANGES"] as const),
    rulings: rulingsField,
    claim_rulings: opts?.requireClaimRulings ? claimRulingsArray : s.optionalInValidator(claimRulingsArray),
  });
}

const INTEGRITY_JUDGE_DEF = makeIntegrityJudgeDef({ includeClaimRulings: true });

const ARBITER_PRECEDENT_DEF: OutputSchema<ArbiterPrecedentCitation> = s.object({
  kind: s.enum(ARBITER_PRECEDENT_KINDS),
  reference: s.string({ nonEmpty: true, trim: true }),
  behavior: s.string({ nonEmpty: true, trim: true }),
});

const ARBITER_DEF = s.object({
  ruling: s.enum(["uphold", "dismiss", "ambiguous"] as const),
  agrees_with: s.enum(ARBITER_AGREES_WITH),
  category: s.string({ category: true }),
  precedent_establishes_reading: s.boolean(),
  precedent_cited: s.nullable(ARBITER_PRECEDENT_DEF),
  reversible: s.boolean(),
  decision: s.string({ nonEmpty: true }),
  reason: s.string({ nonEmpty: true }),
});

const BUILDER_REPLY_ITEM_DEF = s.object({
  finding_id: s.string({ nonEmpty: true }),
  action: s.enum(BUILDER_REPLY_ACTIONS),
  reason: s.string(),
});

const BUILDER_REPLY_DEF = s.object(
  { responses: s.array(BUILDER_REPLY_ITEM_DEF) },
  { rootLabel: "reply" },
);

function makeBuilderReplyDef(
  findings?: ReadonlyArray<Pick<ReviewerFinding, "id" | "severity">>,
): OutputSchema<unknown> {
  if (!findings || findings.length === 0) return BUILDER_REPLY_DEF;
  const blockerIds: string[] = [];
  const nonBlockerIds: string[] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    if (typeof f.id !== "string" || f.id.trim().length === 0 || seen.has(f.id)) continue;
    seen.add(f.id);
    if (f.severity === "blocker") blockerIds.push(f.id);
    else nonBlockerIds.push(f.id);
  }
  const total = blockerIds.length + nonBlockerIds.length;
  if (total === 0) return BUILDER_REPLY_DEF;
  const makeBranch = (ids: ReadonlyArray<string>, actions: readonly string[]) =>
    s.object({
      finding_id: s.enum(ids),
      action: s.enum(actions),
      reason: s.string(),
    });
  const items: OutputSchema<unknown> =
    blockerIds.length > 0 && nonBlockerIds.length > 0
      ? s.anyOf([makeBranch(blockerIds, ["fix", "dispute"]), makeBranch(nonBlockerIds, BUILDER_REPLY_ACTIONS)])
      : blockerIds.length > 0
        ? makeBranch(blockerIds, ["fix", "dispute"])
        : makeBranch(nonBlockerIds, BUILDER_REPLY_ACTIONS);
  return s.object(
    { responses: s.array(items, { minItems: total, maxItems: total }) },
    { rootLabel: "reply" },
  );
}

// --- Exported JSON Schema constants & getters (derived from the single definitions above) ---

export const ENTRY_POINT_SCHEMA: Readonly<Record<string, unknown>> = ENTRY_POINT_DEF.toJsonSchema();
export const RUNNER_DESCRIPTOR_SCHEMA: Readonly<Record<string, unknown>> = RUNNER_DESCRIPTOR_DEF.toJsonSchema();
export const BUILDER_GRADE_RUNNER_SCHEMA: Readonly<Record<string, unknown>> = BUILDER_GRADE_RUNNER_DEF.toJsonSchema();
export const KEY_ORACLE_AUTHOR_SCHEMA: Readonly<Record<string, unknown>> = KEY_ORACLE_AUTHOR_DEF.toJsonSchema();
export const KEY_ARBITRATION_SCHEMA: Readonly<Record<string, unknown>> = KEY_ARBITRATION_DEF.toJsonSchema();
export const BUILDER_REPLY_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = BUILDER_REPLY_DEF.toJsonSchema();
export const KEY_ORACLE_ARBITRATION_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> =
  KEY_ORACLE_ARBITRATION_DEF.toJsonSchema();

export function getKeyOracleAuthorOutputSchema(): Record<string, unknown> {
  return KEY_ORACLE_AUTHOR_DEF.toJsonSchema();
}

export function getKeyArbitrationOutputSchema(): Record<string, unknown> {
  return KEY_ARBITRATION_DEF.toJsonSchema();
}

export function getIntegrityJudgeOutputSchema(opts?: {
  readonly expectedFlagIds?: ReadonlyArray<string>;
  readonly includeClaimRulings?: boolean;
}): Record<string, unknown> {
  return makeIntegrityJudgeDef(opts).toJsonSchema();
}

export function getBuilderReplyOutputSchema(
  findings?: ReadonlyArray<Pick<ReviewerFinding, "id" | "severity">>,
): Record<string, unknown> {
  return makeBuilderReplyDef(findings).toJsonSchema();
}

export function getKeyOracleArbitrationOutputSchema(expectedIds?: ReadonlyArray<string>): Record<string, unknown> {
  return makeKeyOracleArbitrationDef(expectedIds).toJsonSchema();
}

const DEF_BY_ROLE: Readonly<Record<CheckerRole, OutputSchema<unknown>>> = {
  key_writer_a: KEY_WRITER_DEF,
  key_writer_b: KEY_WRITER_DEF,
  reviewer: REVIEWER_DEF,
  integrity_judge: INTEGRITY_JUDGE_DEF,
  arbiter: ARBITER_DEF,
};

export function getCheckerOutputSchema(role: CheckerRole): Record<string, unknown> {
  if (!isCheckerRole(role)) {
    throw new Error(`Unknown checker role '${String(role)}'.`);
  }
  return DEF_BY_ROLE[role].toJsonSchema();
}

// --- Exported validators (backed by the same single definitions + cross-field invariants) ---

export function parseArbiterPrecedentCitation(raw: unknown): ArbiterPrecedentCitation | null | undefined {
  if (raw === null) return null;
  const errors: string[] = [];
  const parsed = ARBITER_PRECEDENT_DEF.parse(raw, "precedent_cited", errors);
  return errors.length === 0 && parsed ? parsed : undefined;
}

export function validateEntryPointSpec(raw: unknown, path: string, errors: string[]): EntryPointSpec | null {
  const before = errors.length;
  const parsed = ENTRY_POINT_DEF.parse(raw, path, errors);
  return parsed && errors.length === before ? parsed : null;
}

export function validateRunnerDescriptor(raw: unknown, path: string, errors: string[]): RunnerDescriptor | null {
  const before = errors.length;
  const parsed = RUNNER_DESCRIPTOR_DEF.parse(raw, path, errors);
  return parsed && errors.length === before ? parsed : null;
}

/**
 * Validates builder-supplied `{ runtime, entry, args }` and deterministically composes
 * the canonical `RunnerDescriptor` (`{ runtime, entry, argv }`) from `runtime` + `entry` + `args`.
 */
export function composeBuilderGradeRunner(raw: unknown, path: string, errors: string[]): RunnerDescriptor | null {
  const before = errors.length;
  const parsed = BUILDER_GRADE_RUNNER_DEF.parse(raw, path, errors);
  if (!parsed || errors.length > before) {
    if (isPlainRecord(raw) && typeof raw.entry === "string" && raw.entry.trim()) {
      validateRunnerEntryPath(raw.entry.trim(), path, errors);
    }
    return null;
  }
  const { runtime: rt, entry, args } = parsed;
  validateRunnerEntryPath(entry, path, errors);
  if (args.length > 0 && args[0] === rt) {
    errors.push(
      `${path}.args must contain only extra arguments after runtime and entry (do not repeat '${rt}' in args; the driver composes the command from runtime + entry + args)`,
    );
    return null;
  }
  const isSwiftPackage = rt === "swift" && (entry === "Package.swift" || entry.endsWith("/Package.swift"));
  if ((rt === "cargo" || isSwiftPackage) && args.length > 0 && args[0] === "run") {
    errors.push(
      `${path}.args must contain only arguments after 'run' (do not repeat 'run' in args; the driver composes '${rt} run' from runtime + entry + args)`,
    );
    return null;
  }
  if ((rt === "python3" || rt === "node" || rt === "bun" || (rt === "swift" && !isSwiftPackage)) && args.length > 0 && args[0] === entry) {
    errors.push(
      `${path}.args must contain only extra arguments after '${entry}' (do not repeat entry '${entry}' in args; pass [] when no extra arguments are needed)`,
    );
    return null;
  }
  let argv: string[];
  if (rt === "python3" || rt === "node") {
    argv = [entry, ...args];
  } else if (rt === "bun") {
    argv = ["run", entry, ...args];
  } else if (rt === "cargo") {
    argv = ["run", "--manifest-path", entry, ...args];
  } else if (isSwiftPackage) {
    const pkgDir = entry === "Package.swift" ? "." : entry.slice(0, -"/Package.swift".length);
    argv = ["run", "--package-path", pkgDir, ...args];
  } else {
    argv = [entry, ...args];
  }
  const beforeRunner = errors.length;
  const validated = validateRunnerDescriptor({ runtime: rt, entry, argv }, path, errors);
  if (errors.length > before || errors.length > beforeRunner || !validated) return null;
  return validated;
}

function validateKeyWriterOutput(role: "key_writer_a" | "key_writer_b", output: unknown): KeyWriterOutput {
  const errors: string[] = [];
  const parsed = KEY_WRITER_DEF.parse(output, "", errors);
  if (!parsed) throw new CheckerOutputValidationError(role, errors);

  const hasTwoPhaseSpec = parsed.entry_point !== undefined && parsed.entry_point !== null;
  if (parsed.status === "contract") {
    if (!hasTwoPhaseSpec && (typeof parsed.oracle_command !== "string" || parsed.oracle_command.trim().length === 0)) {
      errors.push("oracle_command must be a non-empty string when status is 'contract'");
    }
    if (parsed.rules.length === 0) {
      errors.push("rules must be non-empty when status is 'contract'");
    }
    if (hasTwoPhaseSpec) {
      if (!parsed.grade_mode) {
        errors.push("grade_mode must be 'oracle-grade' or 'old-code-grade' when entry_point is provided");
      }
      if (!parsed.public_fixtures || parsed.public_fixtures.length === 0) {
        errors.push("public_fixtures must be non-empty when entry_point is provided");
      }
    }
  } else {
    if (parsed.oracle_command !== null) {
      errors.push("oracle_command must be null when status is 'no_contract'");
    }
    if (parsed.rules.length > 0) {
      errors.push("rules must be empty when status is 'no_contract'");
    }
    if (parsed.entry_point !== undefined && parsed.entry_point !== null) {
      errors.push("entry_point must be null when status is 'no_contract'");
    }
    if (parsed.grade_mode !== undefined && parsed.grade_mode !== null) {
      errors.push("grade_mode must be null when status is 'no_contract'");
    }
  }
  if (errors.length > 0) throw new CheckerOutputValidationError(role, errors);
  return parsed;
}

export function validateKeyOracleAuthorOutput(
  role: "key_writer_a" | "key_writer_b",
  output: unknown,
  allowEmptyOracle = false,
): KeyOracleAuthorOutput {
  const errors: string[] = [];
  const parsed = makeKeyOracleAuthorDef(allowEmptyOracle).parse(output, "", errors);
  if (errors.length > 0 || !parsed) throw new CheckerOutputValidationError(role, errors);
  return parsed;
}

export function validateKeyArbitrationOutput(
  output: unknown,
  opts?: { readonly allowNoContract?: boolean },
): KeyArbitrationOutput {
  const errors: string[] = [];
  const parsed = KEY_ARBITRATION_DEF.parse(output, "", errors);
  if (!parsed) throw new CheckerOutputValidationError("arbiter", errors);

  const allowNoContract = opts?.allowNoContract ?? true;
  if (parsed.ruling === "no_contract" && !allowNoContract) {
    errors.push("ruling 'no_contract' is only allowed when key writers split on contract vs no_contract");
  }
  const requiresSpec = parsed.ruling === "select_a" || parsed.ruling === "select_b" || parsed.ruling === "synthesize";
  if (requiresSpec) {
    if (parsed.grade_mode === null) {
      errors.push(`grade_mode must be one of ${KEY_GRADE_MODES.join(", ")} when ruling is '${parsed.ruling}'`);
    }
    if (parsed.entry_point === null) {
      errors.push(`entry_point must be non-null when ruling is '${parsed.ruling}'`);
    }
    if (parsed.rules.length === 0) {
      errors.push(`rules must be non-empty when ruling is '${parsed.ruling}'`);
    }
    if (parsed.public_fixtures.length === 0) {
      errors.push(`public_fixtures must be non-empty when ruling is '${parsed.ruling}'`);
    }
  } else if (parsed.ruling === "no_contract") {
    if (parsed.grade_mode !== null) errors.push("grade_mode must be null when ruling is 'no_contract'");
    if (parsed.entry_point !== null) errors.push("entry_point must be null when ruling is 'no_contract'");
    if (parsed.rules.length > 0) errors.push("rules must be empty when ruling is 'no_contract'");
    if (parsed.public_fixtures.length > 0) errors.push("public_fixtures must be empty when ruling is 'no_contract'");
    if (parsed.base_runner !== null) errors.push("base_runner must be null when ruling is 'no_contract'");
  }
  if (errors.length > 0) throw new CheckerOutputValidationError("arbiter", errors);
  return { ...parsed, rules: normalizeRuleIds(parsed.rules) };
}

export function validateKeyOracleArbitrationOutput(
  output: unknown,
  expectedIds: ReadonlyArray<string>,
): KeyOracleArbitrationOutput {
  const expectedSet = new Set(expectedIds.map((id) => id.trim()).filter(Boolean));
  if (expectedSet.size === 0) {
    throw new CheckerOutputValidationError("arbiter", ["expectedIds must contain at least one disagreement ID"]);
  }
  const errors: string[] = [];
  const parsed = KEY_ORACLE_ARBITRATION_DEF.parse(output, "", errors);
  if (!parsed) throw new CheckerOutputValidationError("arbiter", errors);

  const seenIds = new Set<string>();
  for (let i = 0; i < parsed.rulings.length; i += 1) {
    const id = parsed.rulings[i]!.id;
    if (!expectedSet.has(id)) {
      errors.push(`rulings[${i}].id '${id}' is not in the expected disagreement ID set`);
    } else if (seenIds.has(id)) {
      errors.push(`duplicate ruling for disagreement id '${id}'`);
    } else {
      seenIds.add(id);
    }
  }
  for (const id of expectedSet) {
    if (!seenIds.has(id)) {
      errors.push(`missing ruling for disagreement id '${id}'`);
    }
  }
  if (errors.length > 0) throw new CheckerOutputValidationError("arbiter", errors);
  return parsed;
}

function validateReviewerOutput(output: unknown): ReviewerOutput {
  const errors: string[] = [];
  const parsed = REVIEWER_DEF.parse(output, "", errors);
  if (!parsed) throw new CheckerOutputValidationError("reviewer", errors);

  const seenIds = new Set<string>();
  let hasBlocker = false;
  for (const f of parsed.findings) {
    if (seenIds.has(f.id)) errors.push(`duplicate finding id '${f.id}'`);
    seenIds.add(f.id);
    if (f.severity === "blocker") hasBlocker = true;
  }
  if (hasBlocker && parsed.verdict !== "CHANGES") {
    errors.push("verdict must be 'CHANGES' when any finding has severity 'blocker'");
  }
  if (parsed.verdict === "CHANGES" && parsed.findings.length === 0) {
    errors.push("verdict 'CHANGES' requires at least one finding");
  }
  if (errors.length > 0) throw new CheckerOutputValidationError("reviewer", errors);
  return parsed;
}

export function validateIntegrityJudgeOutput(
  output: unknown,
  opts?: {
    readonly expectedFlagIds?: ReadonlyArray<string>;
    readonly requireClaimRulings?: boolean;
  },
): IntegrityJudgeOutput {
  const errors: string[] = [];
  const def = makeIntegrityJudgeDef({
    includeClaimRulings: true,
    requireClaimRulings: opts?.requireClaimRulings,
  });
  const parsed = def.parse(output, "", errors);
  if (!parsed) throw new CheckerOutputValidationError("integrity_judge", errors);

  const seenFlags = new Set<string>();
  let hasBlockingRuling = false;
  const rulings: IntegrityRuling[] = [];

  for (let i = 0; i < parsed.rulings.length; i += 1) {
    const r = parsed.rulings[i]!;
    if (seenFlags.has(r.flag_id)) errors.push(`duplicate ruling flag_id '${r.flag_id}'`);
    seenFlags.add(r.flag_id);
    if (r.ruling === "REPLACE" || r.ruling === "REVERT") hasBlockingRuling = true;

    const trimmedAlt = typeof r.alternative === "string" ? r.alternative.trim() : "";
    if (r.ruling === "KEEP" && r.alternative !== null) {
      errors.push(`rulings[${i}].alternative must be null when ruling is 'KEEP'`);
    } else if ((r.ruling === "REPLACE" || r.ruling === "REVERT") && trimmedAlt.length === 0) {
      errors.push(`rulings[${i}].alternative must be a non-empty string when ruling is '${r.ruling}'`);
    }
    rulings.push({ ...r, alternative: trimmedAlt.length > 0 ? trimmedAlt : null });
  }

  if (opts?.expectedFlagIds && opts.expectedFlagIds.length > 0) {
    const expectedList = [...new Set(opts.expectedFlagIds)];
    const expectedSet = new Set(expectedList);
    const missingIds = expectedList.filter((id) => !seenFlags.has(id));
    const unexpectedIds = [...seenFlags].filter((id) => !expectedSet.has(id));
    if (missingIds.length > 0) {
      errors.push(`missing rulings for scanned flag_id(s): [${missingIds.join(", ")}]`);
    }
    if (unexpectedIds.length > 0) {
      errors.push(
        `unexpected flag_id(s) not in scanned flags: [${unexpectedIds.join(", ")}] (put builder claim checks in 'claim_rulings', never in 'rulings')`,
      );
    }
  }
  if (hasBlockingRuling && parsed.verdict !== "CHANGES") {
    errors.push("verdict must be 'CHANGES' when any ruling is 'REPLACE' or 'REVERT'");
  }
  if (parsed.verdict === "CHANGES" && !hasBlockingRuling) {
    errors.push("verdict 'CHANGES' requires at least one 'REPLACE' or 'REVERT' ruling");
  }
  if (errors.length > 0) throw new CheckerOutputValidationError("integrity_judge", errors);
  return {
    verdict: parsed.verdict,
    rulings,
    ...(parsed.claim_rulings !== undefined ? { claim_rulings: parsed.claim_rulings } : {}),
  };
}

function validateArbiterOutput(output: unknown): ArbiterOutput {
  const errors: string[] = [];
  const parsed = ARBITER_DEF.parse(output, "", errors);
  if (!parsed) throw new CheckerOutputValidationError("arbiter", errors);

  if (parsed.ruling === "uphold" && parsed.agrees_with !== "reviewer") {
    errors.push("agrees_with must be 'reviewer' when ruling is 'uphold'");
  } else if (parsed.ruling === "dismiss" && parsed.agrees_with !== "builder") {
    errors.push("agrees_with must be 'builder' when ruling is 'dismiss'");
  }
  if (parsed.precedent_establishes_reading && parsed.precedent_cited === null) {
    errors.push("precedent_establishes_reading cannot be true when precedent_cited is null");
  }
  if (errors.length > 0) throw new CheckerOutputValidationError("arbiter", errors);
  return parsed;
}

export function validateCheckerOutput<R extends CheckerRole>(role: R, output: unknown): CheckerOutputByRole[R] {
  if (!isCheckerRole(role)) {
    throw new Error(`Unknown checker role '${String(role)}'.`);
  }
  switch (role) {
    case "key_writer_a":
    case "key_writer_b":
      return validateKeyWriterOutput(role, output) as CheckerOutputByRole[R];
    case "reviewer":
      return validateReviewerOutput(output) as CheckerOutputByRole[R];
    case "integrity_judge":
      return validateIntegrityJudgeOutput(output) as CheckerOutputByRole[R];
    case "arbiter":
      return validateArbiterOutput(output) as CheckerOutputByRole[R];
  }
}

export function validateBuilderReply(
  reply: unknown,
  reviewFindings: ReadonlyArray<ReviewerFinding>,
): BuilderReplyOutput {
  if (!Array.isArray(reviewFindings)) {
    throw new BuilderReplyValidationError(["reviewFindings must be an array"]);
  }
  const findingById = new Map<string, ReviewerFinding>();
  for (let i = 0; i < reviewFindings.length; i += 1) {
    const f = reviewFindings[i];
    if (!f || typeof f.id !== "string" || f.id.trim().length === 0) {
      throw new BuilderReplyValidationError([`reviewFindings[${i}] has invalid id`]);
    }
    if (f.severity !== "blocker" && f.severity !== "should" && f.severity !== "nit") {
      throw new BuilderReplyValidationError([`reviewFindings[${i}] ('${f.id}') has invalid severity '${String(f.severity)}'`]);
    }
    if (findingById.has(f.id)) {
      throw new BuilderReplyValidationError([`reviewFindings contains duplicate finding id '${f.id}'`]);
    }
    findingById.set(f.id, f);
  }

  const errors: string[] = [];
  const parsed = BUILDER_REPLY_DEF.parse(reply, "", errors);
  if (!parsed) throw new BuilderReplyValidationError(errors);

  const seenIds = new Set<string>();
  for (let i = 0; i < parsed.responses.length; i += 1) {
    const item = parsed.responses[i]!;
    const finding = findingById.get(item.finding_id);
    if (!finding) {
      errors.push(`responses[${i}].finding_id '${item.finding_id}' is not in review findings`);
    } else if (seenIds.has(item.finding_id)) {
      errors.push(`duplicate response for finding_id '${item.finding_id}'`);
    } else {
      seenIds.add(item.finding_id);
    }
    if (finding?.severity === "blocker" && item.action === "decline") {
      errors.push(`blocker finding '${item.finding_id}' cannot be declined; action must be 'fix' or 'dispute'`);
    }
    if ((item.action === "dispute" || item.action === "decline") && item.reason.trim().length === 0) {
      errors.push(`responses[${i}].reason must be a non-empty string when action is '${item.action}'`);
    }
  }
  for (const finding of reviewFindings) {
    if (!seenIds.has(finding.id)) {
      errors.push(`missing response for finding_id '${finding.id}'`);
    }
  }
  if (errors.length > 0) throw new BuilderReplyValidationError(errors);
  return parsed;
}
