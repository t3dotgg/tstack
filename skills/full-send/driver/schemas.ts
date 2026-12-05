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

export function parseArbiterPrecedentCitation(raw: unknown): ArbiterPrecedentCitation | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 3 || !("kind" in obj) || !("reference" in obj) || !("behavior" in obj)) {
    return undefined;
  }
  const kind = obj.kind;
  if (kind !== "codebase" && kind !== "standard") return undefined;
  if (typeof obj.reference !== "string" || obj.reference.trim().length === 0) return undefined;
  if (typeof obj.behavior !== "string" || obj.behavior.trim().length === 0) return undefined;
  return {
    kind,
    reference: obj.reference.trim(),
    behavior: obj.behavior.trim(),
  };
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

export const ENTRY_POINT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "name", "signature", "input_schema", "output_schema"],
  properties: {
    kind: { type: "string", enum: [...ENTRY_POINT_KINDS] },
    name: { type: "string" },
    signature: { type: "string" },
    input_schema: { type: "string" },
    output_schema: { type: "string" },
  },
};

export const RUNNER_DESCRIPTOR_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["runtime", "entry", "argv"],
  properties: {
    runtime: { type: "string", enum: [...RUNNER_RUNTIMES] },
    entry: { type: "string" },
    argv: { type: "array", items: { type: "string" } },
  },
};

export const BUILDER_GRADE_RUNNER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["runtime", "entry", "args"],
  properties: {
    runtime: { type: "string", enum: [...RUNNER_RUNTIMES] },
    entry: { type: "string" },
    args: { type: "array", items: { type: "string" } },
  },
};

const PUBLIC_FIXTURE_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["layer", "rule", "input_json"],
  properties: {
    layer: { type: "string" },
    rule: { type: "string" },
    input_json: { type: "string" },
  },
};

const KEY_WRITER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "oracle_command",
    "rules",
    "reason",
    "grade_mode",
    "entry_point",
    "base_runner",
    "public_fixtures",
  ],
  properties: {
    status: { type: "string", enum: ["contract", "no_contract"] },
    oracle_command: { type: ["string", "null"] },
    rules: { type: "array", items: { type: "string" } },
    reason: { type: "string" },
    grade_mode: { anyOf: [{ type: "string", enum: [...KEY_GRADE_MODES] }, { type: "null" }] },
    entry_point: { anyOf: [ENTRY_POINT_SCHEMA, { type: "null" }] },
    base_runner: { anyOf: [RUNNER_DESCRIPTOR_SCHEMA, { type: "null" }] },
    public_fixtures: { type: "array", items: PUBLIC_FIXTURE_SCHEMA },
  },
};

export const KEY_ORACLE_AUTHOR_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["language", "oracle_source", "input_gen_source", "reason"],
  properties: {
    language: { type: "string", enum: [...ORACLE_LANGUAGES] },
    oracle_source: { type: "string" },
    input_gen_source: { type: "string" },
    reason: { type: "string" },
  },
};

export const KEY_ARBITRATION_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["ruling", "grade_mode", "entry_point", "rules", "public_fixtures", "base_runner", "reason"],
  properties: {
    ruling: { type: "string", enum: ["select_a", "select_b", "synthesize", "no_contract", "ambiguous"] },
    grade_mode: { anyOf: [{ type: "string", enum: [...KEY_GRADE_MODES] }, { type: "null" }] },
    entry_point: { anyOf: [ENTRY_POINT_SCHEMA, { type: "null" }] },
    rules: { type: "array", items: { type: "string" } },
    public_fixtures: { type: "array", items: PUBLIC_FIXTURE_SCHEMA },
    base_runner: { anyOf: [RUNNER_DESCRIPTOR_SCHEMA, { type: "null" }] },
    reason: { type: "string" },
  },
};

export function getKeyOracleAuthorOutputSchema(): Record<string, unknown> {
  return structuredClone(KEY_ORACLE_AUTHOR_SCHEMA) as Record<string, unknown>;
}

export function getKeyArbitrationOutputSchema(): Record<string, unknown> {
  return structuredClone(KEY_ARBITRATION_SCHEMA) as Record<string, unknown>;
}

const REVIEWER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "reviewed_base", "reviewed_head", "findings"],
  properties: {
    verdict: { type: "string", enum: ["APPROVE", "CHANGES"] },
    reviewed_base: { type: "string" },
    reviewed_head: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "severity", "category", "file", "line", "summary", "claim_challenged"],
        properties: {
          id: { type: "string" },
          severity: { type: "string", enum: ["blocker", "should", "nit"] },
          category: { type: "string" },
          file: { type: "string" },
          line: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
          summary: { type: "string" },
          claim_challenged: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
    },
  },
};

const INTEGRITY_CLAIM_RULING_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["claim", "status", "reason"],
  properties: {
    claim: { type: "string" },
    status: { type: "string", enum: [...INTEGRITY_CLAIM_STATUSES] },
    reason: { type: "string" },
  },
};

export function getIntegrityJudgeOutputSchema(opts?: {
  readonly expectedFlagIds?: ReadonlyArray<string>;
  readonly includeClaimRulings?: boolean;
}): Record<string, unknown> {
  const uniqueFlagIds = opts?.expectedFlagIds ? [...new Set(opts.expectedFlagIds)] : [];
  const flagIdSchema =
    uniqueFlagIds.length > 0
      ? { type: "string", enum: uniqueFlagIds }
      : { type: "string" };
  const includeClaimRulings = opts?.includeClaimRulings ?? true;
  return {
    type: "object",
    additionalProperties: false,
    required: includeClaimRulings ? ["verdict", "rulings", "claim_rulings"] : ["verdict", "rulings"],
    properties: {
      verdict: { type: "string", enum: ["PASS", "CHANGES"] },
      rulings: {
        type: "array",
        ...(uniqueFlagIds.length > 0 ? { minItems: uniqueFlagIds.length, maxItems: uniqueFlagIds.length } : {}),
        items: {
          type: "object",
          additionalProperties: false,
          required: ["flag_id", "ruling", "rule", "category", "reason", "alternative"],
          properties: {
            flag_id: flagIdSchema,
            ruling: { type: "string", enum: ["KEEP", "REPLACE", "REVERT"] },
            rule: { type: "string", enum: [...INTEGRITY_RULES] },
            category: { type: "string" },
            reason: { type: "string" },
            alternative: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      },
      ...(includeClaimRulings
        ? {
            claim_rulings: {
              type: "array",
              items: structuredClone(INTEGRITY_CLAIM_RULING_SCHEMA),
            },
          }
        : {}),
    },
  };
}

const INTEGRITY_JUDGE_SCHEMA: Readonly<Record<string, unknown>> = getIntegrityJudgeOutputSchema({
  includeClaimRulings: true,
});

const ARBITER_PRECEDENT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "reference", "behavior"],
  properties: {
    kind: { type: "string", enum: ["codebase", "standard"] },
    reference: { type: "string" },
    behavior: { type: "string" },
  },
};

const ARBITER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: [
    "ruling",
    "agrees_with",
    "category",
    "precedent_establishes_reading",
    "precedent_cited",
    "reversible",
    "decision",
    "reason",
  ],
  properties: {
    ruling: { type: "string", enum: ["uphold", "dismiss", "ambiguous"] },
    agrees_with: { type: "string", enum: ["builder", "reviewer", "neither"] },
    category: { type: "string" },
    precedent_establishes_reading: { type: "boolean" },
    precedent_cited: {
      anyOf: [ARBITER_PRECEDENT_SCHEMA, { type: "null" }],
    },
    reversible: { type: "boolean" },
    decision: { type: "string" },
    reason: { type: "string" },
  },
};

export const BUILDER_REPLY_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["responses"],
  properties: {
    responses: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["finding_id", "action", "reason"],
        properties: {
          finding_id: { type: "string" },
          action: { type: "string", enum: ["fix", "dispute", "decline"] },
          reason: { type: "string" },
        },
      },
    },
  },
};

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

export function getBuilderReplyOutputSchema(
  findings?: ReadonlyArray<Pick<ReviewerFinding, "id" | "severity">>,
): Record<string, unknown> {
  if (!findings || findings.length === 0) {
    return structuredClone(BUILDER_REPLY_OUTPUT_SCHEMA) as Record<string, unknown>;
  }
  const blockerIds: string[] = [];
  const nonBlockerIds: string[] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    if (typeof f.id !== "string" || f.id.trim().length === 0 || seen.has(f.id)) continue;
    seen.add(f.id);
    if (f.severity === "blocker") {
      blockerIds.push(f.id);
    } else {
      nonBlockerIds.push(f.id);
    }
  }
  const total = blockerIds.length + nonBlockerIds.length;
  if (total === 0) {
    return structuredClone(BUILDER_REPLY_OUTPUT_SCHEMA) as Record<string, unknown>;
  }
  const makeBranch = (ids: ReadonlyArray<string>, actions: ReadonlyArray<string>): Record<string, unknown> => ({
    type: "object",
    additionalProperties: false,
    required: ["finding_id", "action", "reason"],
    properties: {
      finding_id: { type: "string", enum: [...ids] },
      action: { type: "string", enum: [...actions] },
      reason: { type: "string" },
    },
  });
  const items: Record<string, unknown> =
    blockerIds.length > 0 && nonBlockerIds.length > 0
      ? {
          anyOf: [
            makeBranch(blockerIds, ["fix", "dispute"]),
            makeBranch(nonBlockerIds, ["fix", "dispute", "decline"]),
          ],
        }
      : blockerIds.length > 0
        ? makeBranch(blockerIds, ["fix", "dispute"])
        : makeBranch(nonBlockerIds, ["fix", "dispute", "decline"]);
  return {
    type: "object",
    additionalProperties: false,
    required: ["responses"],
    properties: {
      responses: {
        type: "array",
        minItems: total,
        maxItems: total,
        items,
      },
    },
  };
}

export const KEY_ORACLE_ARBITRATION_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["rulings", "summary"],
  properties: {
    rulings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "choice", "reason"],
        properties: {
          id: { type: "string" },
          choice: { type: "string", enum: ["pick_a", "pick_b", "ambiguous"] },
          reason: { type: "string" },
        },
      },
    },
    summary: { type: "string" },
  },
};

export function getKeyOracleArbitrationOutputSchema(expectedIds?: ReadonlyArray<string>): Record<string, unknown> {
  const ids = dedupeNonEmptyIds(expectedIds);
  const schema = structuredClone(KEY_ORACLE_ARBITRATION_OUTPUT_SCHEMA) as Record<string, unknown>;
  if (ids.length === 0) return schema;
  const props = schema.properties as Record<string, Record<string, unknown>>;
  const rulings = props.rulings!;
  rulings.minItems = ids.length;
  rulings.maxItems = ids.length;
  const itemProps = (rulings.items as Record<string, Record<string, Record<string, unknown>>>).properties!;
  itemProps.id = { type: "string", enum: ids };
  return schema;
}

const SCHEMAS_BY_ROLE: Readonly<Record<CheckerRole, Readonly<Record<string, unknown>>>> = {
  key_writer_a: KEY_WRITER_SCHEMA,
  key_writer_b: KEY_WRITER_SCHEMA,
  reviewer: REVIEWER_SCHEMA,
  integrity_judge: INTEGRITY_JUDGE_SCHEMA,
  arbiter: ARBITER_SCHEMA,
};

export function getCheckerOutputSchema(role: CheckerRole): Record<string, unknown> {
  if (!isCheckerRole(role)) {
    throw new Error(`Unknown checker role '${String(role)}'.`);
  }
  return structuredClone(SCHEMAS_BY_ROLE[role]) as Record<string, unknown>;
}

function asPlainObject(
  value: unknown,
  path: string,
  requiredKeys: ReadonlyArray<string>,
  errors: string[],
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push(`${path} must be a JSON object`);
    return null;
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(requiredKeys);
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      errors.push(`${path} missing required property '${key}'`);
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${path} has unexpected property '${key}'`);
    }
  }
  return obj;
}

function requireNonEmptyString(value: unknown, path: string, errors: string[]): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`${path} must be a non-empty string`);
    return "";
  }
  return value;
}

function requireCategorySlug(value: unknown, path: string, errors: string[]): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`${path} must be a non-empty category slug`);
    return "";
  }
  const normalized = normalizeCategorySlug(value);
  if (normalized.length === 0 || normalized.length > MAX_CATEGORY_SLUG_LENGTH) {
    errors.push(
      `${path} must normalize to a 1..${MAX_CATEGORY_SLUG_LENGTH} char lowercase hyphenated slug`,
    );
    return "";
  }
  return normalized;
}

const ENTRY_POINT_KIND_SET = new Set<string>(ENTRY_POINT_KINDS);
const RUNNER_RUNTIME_SET = new Set<string>(RUNNER_RUNTIMES);
const KEY_GRADE_MODE_SET = new Set<string>(KEY_GRADE_MODES);
const ORACLE_LANGUAGE_SET = new Set<string>(ORACLE_LANGUAGES);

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

export function validateEntryPointSpec(raw: unknown, path: string, errors: string[]): EntryPointSpec | null {
  const obj = asPlainObject(raw, path, ["kind", "name", "signature", "input_schema", "output_schema"], errors);
  if (!obj) return null;
  const kind = obj.kind;
  if (typeof kind !== "string" || !ENTRY_POINT_KIND_SET.has(kind)) {
    errors.push(`${path}.kind must be one of ${ENTRY_POINT_KINDS.join(", ")}`);
  }
  const name = requireNonEmptyString(obj.name, `${path}.name`, errors).trim();
  const signature = requireNonEmptyString(obj.signature, `${path}.signature`, errors).trim();
  const input_schema = requireNonEmptyString(obj.input_schema, `${path}.input_schema`, errors).trim();
  const output_schema = requireNonEmptyString(obj.output_schema, `${path}.output_schema`, errors).trim();
  if (errors.length > 0 && (!kind || !name || !signature || !input_schema || !output_schema)) return null;
  return {
    kind: kind as EntryPointKind,
    name,
    signature,
    input_schema,
    output_schema,
  };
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

export function validateRunnerDescriptor(raw: unknown, path: string, errors: string[]): RunnerDescriptor | null {
  const obj = asPlainObject(raw, path, ["runtime", "entry", "argv"], errors);
  if (!obj) return null;
  const runtime = obj.runtime;
  if (typeof runtime !== "string" || !RUNNER_RUNTIME_SET.has(runtime)) {
    errors.push(`${path}.runtime must be one of ${RUNNER_RUNTIMES.join(", ")}`);
  }
  const entry = requireNonEmptyString(obj.entry, `${path}.entry`, errors).trim();
  validateRunnerEntryPath(entry, path, errors);
  const argv: string[] = [];
  if (!Array.isArray(obj.argv)) {
    errors.push(`${path}.argv must be an array of strings`);
  } else {
    for (let i = 0; i < obj.argv.length; i += 1) {
      const a = obj.argv[i];
      if (typeof a !== "string" || a.includes("\0")) {
        errors.push(`${path}.argv[${i}] must be a valid string without NUL bytes`);
      } else {
        argv.push(a);
      }
    }
  }
  if (!runtime || !RUNNER_RUNTIME_SET.has(String(runtime)) || !entry) return null;
  const rt = runtime as RunnerRuntime;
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
}

/**
 * Validates builder-supplied `{ runtime, entry, args }` and deterministically composes
 * the canonical `RunnerDescriptor` (`{ runtime, entry, argv }`) from `runtime` + `entry` + `args`.
 */
export function composeBuilderGradeRunner(raw: unknown, path: string, errors: string[]): RunnerDescriptor | null {
  const obj = asPlainObject(raw, path, ["runtime", "entry", "args"], errors);
  if (!obj) return null;
  const runtime = obj.runtime;
  if (typeof runtime !== "string" || !RUNNER_RUNTIME_SET.has(runtime)) {
    errors.push(`${path}.runtime must be one of ${RUNNER_RUNTIMES.join(", ")}`);
  }
  const entry = requireNonEmptyString(obj.entry, `${path}.entry`, errors).trim();
  validateRunnerEntryPath(entry, path, errors);
  const args: string[] = [];
  if (!Array.isArray(obj.args)) {
    errors.push(`${path}.args must be an array of strings`);
  } else {
    for (let i = 0; i < obj.args.length; i += 1) {
      const a = obj.args[i];
      if (typeof a !== "string" || a.includes("\0")) {
        errors.push(`${path}.args[${i}] must be a valid string without NUL bytes`);
      } else {
        args.push(a);
      }
    }
  }
  if (!runtime || !RUNNER_RUNTIME_SET.has(String(runtime)) || !entry || !Array.isArray(obj.args)) {
    return null;
  }
  const rt = runtime as RunnerRuntime;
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
  const beforeCount = errors.length;
  const validated = validateRunnerDescriptor({ runtime: rt, entry, argv }, path, errors);
  if (errors.length > beforeCount || !validated) return null;
  return validated;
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

function parsePublicFixtures(raw: unknown, path: string, errors: string[]): PublicFixtureCase[] {
  if (!Array.isArray(raw)) {
    errors.push(`${path} must be an array`);
    return [];
  }
  const out: PublicFixtureCase[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      errors.push(`${path}[${i}] must be an object`);
      continue;
    }
    const obj = item as Record<string, unknown>;
    const hasInputJson = Object.prototype.hasOwnProperty.call(obj, "input_json");
    const hasRawInput = Object.prototype.hasOwnProperty.call(obj, "input");
    const allowedKeys = new Set(["layer", "rule", hasInputJson ? "input_json" : "input"]);
    for (const k of Object.keys(obj)) {
      if (!allowedKeys.has(k)) errors.push(`${path}[${i}] has unexpected property '${k}'`);
    }
    const layer = requireNonEmptyString(obj.layer, `${path}[${i}].layer`, errors).trim();
    const rule = requireNonEmptyString(obj.rule, `${path}[${i}].rule`, errors).trim();
    let inputVal: unknown;
    if (hasInputJson) {
      if (typeof obj.input_json !== "string" || obj.input_json.trim().length === 0) {
        errors.push(`${path}[${i}].input_json must be a non-empty JSON string`);
      } else {
        try {
          inputVal = JSON.parse(obj.input_json);
          if (typeof inputVal !== "object" || inputVal === null || Array.isArray(inputVal)) {
            errors.push(`${path}[${i}].input_json must parse to a JSON object (required by keytool.py)`);
            inputVal = undefined;
          }
        } catch (err) {
          errors.push(
            `${path}[${i}].input_json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else if (hasRawInput) {
      if (typeof obj.input !== "object" || obj.input === null || Array.isArray(obj.input)) {
        errors.push(`${path}[${i}].input must be a JSON object (required by keytool.py)`);
      } else {
        inputVal = obj.input;
      }
    } else {
      errors.push(`${path}[${i}] missing required 'input_json' (or 'input')`);
    }
    if (layer && rule && (hasInputJson || hasRawInput)) {
      out.push({ layer, rule, input: inputVal });
    }
  }
  return out;
}

function validateKeyWriterOutput(role: "key_writer_a" | "key_writer_b", output: unknown): KeyWriterOutput {
  const errors: string[] = [];
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    throw new CheckerOutputValidationError(role, ["output must be a JSON object"]);
  }
  const obj = output as Record<string, unknown>;
  const baseRequired = ["status", "oracle_command", "rules", "reason"];
  const optionalFixAKeys = new Set(["grade_mode", "entry_point", "base_runner", "public_fixtures"]);
  const allowedKeys = new Set([...baseRequired, ...optionalFixAKeys]);
  for (const key of baseRequired) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      errors.push(`output missing required property '${key}'`);
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      errors.push(`output has unexpected property '${key}'`);
    }
  }
  if (errors.length > 0) throw new CheckerOutputValidationError(role, errors);

  const status = obj.status;
  if (status !== "contract" && status !== "no_contract") {
    errors.push("status must be 'contract' or 'no_contract'");
  }
  const reason = requireNonEmptyString(obj.reason, "reason", errors);

  const oracleCommand = obj.oracle_command;
  if (oracleCommand !== null && typeof oracleCommand !== "string") {
    errors.push("oracle_command must be a string or null");
  }

  const rules: string[] = [];
  if (!Array.isArray(obj.rules)) {
    errors.push("rules must be an array of strings");
  } else {
    for (let i = 0; i < obj.rules.length; i++) {
      const rule = requireNonEmptyString(obj.rules[i], `rules[${i}]`, errors);
      if (rule) rules.push(rule);
    }
  }

  const hasTwoPhaseSpec =
    obj.entry_point !== undefined && obj.entry_point !== null;
  let gradeMode: KeyGradeMode | null | undefined;
  if (obj.grade_mode !== undefined) {
    if (obj.grade_mode === null) {
      gradeMode = null;
    } else if (typeof obj.grade_mode === "string" && KEY_GRADE_MODE_SET.has(obj.grade_mode)) {
      gradeMode = obj.grade_mode as KeyGradeMode;
    } else {
      errors.push(`grade_mode must be one of ${KEY_GRADE_MODES.join(", ")} or null`);
    }
  }

  let entryPoint: EntryPointSpec | null | undefined;
  if (obj.entry_point !== undefined) {
    entryPoint = obj.entry_point === null ? null : validateEntryPointSpec(obj.entry_point, "entry_point", errors);
  }

  let baseRunner: RunnerDescriptor | null | undefined;
  if (obj.base_runner !== undefined) {
    baseRunner = obj.base_runner === null ? null : validateRunnerDescriptor(obj.base_runner, "base_runner", errors);
  }

  let publicFixtures: PublicFixtureCase[] | undefined;
  if (obj.public_fixtures !== undefined) {
    publicFixtures = parsePublicFixtures(obj.public_fixtures, "public_fixtures", errors);
  }

  if (status === "contract") {
    if (!hasTwoPhaseSpec && (typeof oracleCommand !== "string" || oracleCommand.trim().length === 0)) {
      errors.push("oracle_command must be a non-empty string when status is 'contract'");
    }
    if (Array.isArray(obj.rules) && obj.rules.length === 0) {
      errors.push("rules must be non-empty when status is 'contract'");
    }
    if (hasTwoPhaseSpec) {
      if (!gradeMode) {
        errors.push("grade_mode must be 'oracle-grade' or 'old-code-grade' when entry_point is provided");
      }
      if (!publicFixtures || publicFixtures.length === 0) {
        errors.push("public_fixtures must be non-empty when entry_point is provided");
      }
    }
  } else if (status === "no_contract") {
    if (oracleCommand !== null) {
      errors.push("oracle_command must be null when status is 'no_contract'");
    }
    if (Array.isArray(obj.rules) && obj.rules.length > 0) {
      errors.push("rules must be empty when status is 'no_contract'");
    }
    if (entryPoint !== undefined && entryPoint !== null) {
      errors.push("entry_point must be null when status is 'no_contract'");
    }
    if (gradeMode !== undefined && gradeMode !== null) {
      errors.push("grade_mode must be null when status is 'no_contract'");
    }
  }

  if (errors.length > 0) throw new CheckerOutputValidationError(role, errors);
  return {
    status: status as "contract" | "no_contract",
    oracle_command: oracleCommand as string | null,
    rules,
    reason,
    ...(gradeMode !== undefined ? { grade_mode: gradeMode } : {}),
    ...(entryPoint !== undefined ? { entry_point: entryPoint } : {}),
    ...(baseRunner !== undefined ? { base_runner: baseRunner } : {}),
    ...(publicFixtures !== undefined ? { public_fixtures: publicFixtures } : {}),
  };
}

export function validateKeyOracleAuthorOutput(
  role: "key_writer_a" | "key_writer_b",
  output: unknown,
  allowEmptyOracle = false,
): KeyOracleAuthorOutput {
  const errors: string[] = [];
  const obj = asPlainObject(output, "output", ["language", "oracle_source", "input_gen_source", "reason"], errors);
  if (!obj) throw new CheckerOutputValidationError(role, errors);

  const language = obj.language;
  if (typeof language !== "string" || !ORACLE_LANGUAGE_SET.has(language)) {
    errors.push(`language must be one of ${ORACLE_LANGUAGES.join(", ")}`);
  }
  const oracle_source = allowEmptyOracle
    ? typeof obj.oracle_source === "string"
      ? obj.oracle_source
      : (errors.push("oracle_source must be a string"), "")
    : requireNonEmptyString(obj.oracle_source, "oracle_source", errors);
  const input_gen_source = requireNonEmptyString(obj.input_gen_source, "input_gen_source", errors);
  const reason = requireNonEmptyString(obj.reason, "reason", errors);
  if (errors.length > 0) throw new CheckerOutputValidationError(role, errors);
  return {
    language: language as OracleLanguage,
    oracle_source,
    input_gen_source,
    reason,
  };
}

export function validateKeyArbitrationOutput(
  output: unknown,
  opts?: { readonly allowNoContract?: boolean },
): KeyArbitrationOutput {
  const errors: string[] = [];
  const obj = asPlainObject(
    output,
    "output",
    ["ruling", "grade_mode", "entry_point", "rules", "public_fixtures", "base_runner", "reason"],
    errors,
  );
  if (!obj) throw new CheckerOutputValidationError("arbiter", errors);

  const allowNoContract = opts?.allowNoContract ?? true;
  const ruling = obj.ruling;
  if (
    ruling !== "select_a" &&
    ruling !== "select_b" &&
    ruling !== "synthesize" &&
    ruling !== "no_contract" &&
    ruling !== "ambiguous"
  ) {
    errors.push("ruling must be 'select_a', 'select_b', 'synthesize', 'no_contract', or 'ambiguous'");
  } else if (ruling === "no_contract" && !allowNoContract) {
    errors.push("ruling 'no_contract' is only allowed when key writers split on contract vs no_contract");
  }
  const requiresSpec = ruling === "select_a" || ruling === "select_b" || ruling === "synthesize";
  let gradeMode: KeyGradeMode | null = null;
  if (obj.grade_mode === null) {
    if (requiresSpec) {
      errors.push(`grade_mode must be one of ${KEY_GRADE_MODES.join(", ")} when ruling is '${String(ruling)}'`);
    }
  } else if (typeof obj.grade_mode === "string" && KEY_GRADE_MODE_SET.has(obj.grade_mode)) {
    if (ruling === "no_contract") {
      errors.push("grade_mode must be null when ruling is 'no_contract'");
    }
    gradeMode = obj.grade_mode as KeyGradeMode;
  } else {
    errors.push(`grade_mode must be one of ${KEY_GRADE_MODES.join(", ")} or null`);
  }

  let entryPoint: EntryPointSpec | null = null;
  if (obj.entry_point === null) {
    if (requiresSpec) {
      errors.push(`entry_point must be non-null when ruling is '${String(ruling)}'`);
    }
  } else {
    if (ruling === "no_contract") {
      errors.push("entry_point must be null when ruling is 'no_contract'");
    }
    entryPoint = validateEntryPointSpec(obj.entry_point, "entry_point", errors);
  }

  const rules: string[] = [];
  if (!Array.isArray(obj.rules)) {
    errors.push("rules must be an array of strings");
  } else {
    for (let i = 0; i < obj.rules.length; i += 1) {
      const r = requireNonEmptyString(obj.rules[i], `rules[${i}]`, errors);
      if (r) rules.push(r.trim());
    }
    if (requiresSpec && rules.length === 0) {
      errors.push(`rules must be non-empty when ruling is '${String(ruling)}'`);
    }
    if (ruling === "no_contract" && obj.rules.length > 0) {
      errors.push("rules must be empty when ruling is 'no_contract'");
    }
  }

  const publicFixtures = parsePublicFixtures(obj.public_fixtures, "public_fixtures", errors);
  if (requiresSpec && publicFixtures.length === 0) {
    errors.push(`public_fixtures must be non-empty when ruling is '${String(ruling)}'`);
  }
  if (ruling === "no_contract" && publicFixtures.length > 0) {
    errors.push("public_fixtures must be empty when ruling is 'no_contract'");
  }

  const baseRunner = obj.base_runner === null ? null : validateRunnerDescriptor(obj.base_runner, "base_runner", errors);
  if (ruling === "no_contract" && baseRunner !== null) {
    errors.push("base_runner must be null when ruling is 'no_contract'");
  }
  const reason = requireNonEmptyString(obj.reason, "reason", errors);

  if (errors.length > 0 || (requiresSpec && (!entryPoint || !gradeMode))) {
    throw new CheckerOutputValidationError("arbiter", errors);
  }
  return {
    ruling: ruling as KeyArbitrationOutput["ruling"],
    grade_mode: gradeMode,
    entry_point: entryPoint,
    rules: normalizeRuleIds(rules),
    public_fixtures: publicFixtures,
    base_runner: baseRunner,
    reason,
  };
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
  const obj = asPlainObject(output, "output", ["rulings", "summary"], errors);
  if (!obj) throw new CheckerOutputValidationError("arbiter", errors);

  const summary = requireNonEmptyString(obj.summary, "summary", errors).trim();
  const rulings: OracleCaseRuling[] = [];
  const seenIds = new Set<string>();

  if (!Array.isArray(obj.rulings)) {
    errors.push("rulings must be an array");
  } else {
    for (let i = 0; i < obj.rulings.length; i += 1) {
      const item = asPlainObject(obj.rulings[i], `rulings[${i}]`, ["id", "choice", "reason"], errors);
      if (!item) continue;
      const id = requireNonEmptyString(item.id, `rulings[${i}].id`, errors).trim();
      const choice = item.choice;
      if (choice !== "pick_a" && choice !== "pick_b" && choice !== "ambiguous") {
        errors.push(`rulings[${i}].choice must be 'pick_a', 'pick_b', or 'ambiguous'`);
      }
      const reason = requireNonEmptyString(item.reason, `rulings[${i}].reason`, errors).trim();
      if (id) {
        if (!expectedSet.has(id)) {
          errors.push(`rulings[${i}].id '${id}' is not in the expected disagreement ID set`);
        } else if (seenIds.has(id)) {
          errors.push(`duplicate ruling for disagreement id '${id}'`);
        } else {
          seenIds.add(id);
        }
      }
      if (id && (choice === "pick_a" || choice === "pick_b" || choice === "ambiguous") && reason) {
        rulings.push({ id, choice, reason });
      }
    }
  }

  for (const id of expectedSet) {
    if (!seenIds.has(id)) {
      errors.push(`missing ruling for disagreement id '${id}'`);
    }
  }

  if (errors.length > 0) throw new CheckerOutputValidationError("arbiter", errors);
  return { rulings, summary };
}

function validateReviewerOutput(output: unknown): ReviewerOutput {
  const errors: string[] = [];
  const obj = asPlainObject(output, "output", ["verdict", "reviewed_base", "reviewed_head", "findings"], errors);
  if (!obj) throw new CheckerOutputValidationError("reviewer", errors);

  const verdict = obj.verdict;
  if (verdict !== "APPROVE" && verdict !== "CHANGES") {
    errors.push("verdict must be 'APPROVE' or 'CHANGES'");
  }

  const reviewedBase = typeof obj.reviewed_base === "string" ? obj.reviewed_base : "";
  if (!FULL_SHA_RE.test(reviewedBase)) {
    errors.push("reviewed_base must be a 40-character lowercase hex SHA");
  }
  const reviewedHead = typeof obj.reviewed_head === "string" ? obj.reviewed_head : "";
  if (!FULL_SHA_RE.test(reviewedHead)) {
    errors.push("reviewed_head must be a 40-character lowercase hex SHA");
  }

  const findings: ReviewerFinding[] = [];
  const seenIds = new Set<string>();
  let hasBlocker = false;

  if (!Array.isArray(obj.findings)) {
    errors.push("findings must be an array");
  } else {
    for (let i = 0; i < obj.findings.length; i++) {
      const f = asPlainObject(
        obj.findings[i],
        `findings[${i}]`,
        ["id", "severity", "category", "file", "line", "summary", "claim_challenged"],
        errors,
      );
      if (!f) continue;

      const id = requireNonEmptyString(f.id, `findings[${i}].id`, errors);
      if (id) {
        if (seenIds.has(id)) errors.push(`duplicate finding id '${id}'`);
        seenIds.add(id);
      }

      const severity = f.severity;
      if (severity !== "blocker" && severity !== "should" && severity !== "nit") {
        errors.push(`findings[${i}].severity must be 'blocker', 'should', or 'nit'`);
      } else if (severity === "blocker") {
        hasBlocker = true;
      }

      const category = requireCategorySlug(f.category, `findings[${i}].category`, errors);

      const file = requireNonEmptyString(f.file, `findings[${i}].file`, errors);

      let line: number | null = null;
      if (f.line !== null) {
        if (typeof f.line !== "number" || !Number.isInteger(f.line) || f.line < 1) {
          errors.push(`findings[${i}].line must be a positive integer or null`);
        } else {
          line = f.line;
        }
      }

      const summary = requireNonEmptyString(f.summary, `findings[${i}].summary`, errors);

      let claimChallenged: string | null = null;
      if (f.claim_challenged !== null) {
        if (typeof f.claim_challenged !== "string" || f.claim_challenged.trim().length === 0) {
          errors.push(`findings[${i}].claim_challenged must be a non-empty string or null`);
        } else {
          claimChallenged = f.claim_challenged;
        }
      }

      findings.push({
        id,
        severity: severity as "blocker" | "should" | "nit",
        category,
        file,
        line,
        summary,
        claim_challenged: claimChallenged,
      });
    }
  }

  if (hasBlocker && verdict !== "CHANGES") {
    errors.push("verdict must be 'CHANGES' when any finding has severity 'blocker'");
  }
  if (verdict === "CHANGES" && Array.isArray(obj.findings) && obj.findings.length === 0) {
    errors.push("verdict 'CHANGES' requires at least one finding");
  }

  if (errors.length > 0) throw new CheckerOutputValidationError("reviewer", errors);
  return {
    verdict: verdict as "APPROVE" | "CHANGES",
    reviewed_base: reviewedBase,
    reviewed_head: reviewedHead,
    findings,
  };
}

export function validateIntegrityJudgeOutput(
  output: unknown,
  opts?: {
    readonly expectedFlagIds?: ReadonlyArray<string>;
    readonly requireClaimRulings?: boolean;
    /** Allows replaying already-completed pre-PY-1 journaled rulings that lacked `rule` and `alternative`. */
    readonly allowLegacyMissingRuleAndAlternative?: boolean;
  },
): IntegrityJudgeOutput {
  const errors: string[] = [];
  const hasClaimRulingsProp =
    typeof output === "object" &&
    output !== null &&
    !Array.isArray(output) &&
    Object.prototype.hasOwnProperty.call(output, "claim_rulings");
  const requiredTopKeys =
    opts?.requireClaimRulings || hasClaimRulingsProp
      ? ["verdict", "rulings", "claim_rulings"]
      : ["verdict", "rulings"];
  const obj = asPlainObject(output, "output", requiredTopKeys, errors);
  if (!obj) throw new CheckerOutputValidationError("integrity_judge", errors);

  const verdict = obj.verdict;
  if (verdict !== "PASS" && verdict !== "CHANGES") {
    errors.push("verdict must be 'PASS' or 'CHANGES'");
  }

  const rulings: IntegrityRuling[] = [];
  const seenFlags = new Set<string>();
  let hasBlockingRuling = false;

  if (!Array.isArray(obj.rulings)) {
    errors.push("rulings must be an array");
  } else {
    const validRules = new Set<string>(INTEGRITY_RULES);
    const allowLegacy = opts?.allowLegacyMissingRuleAndAlternative === true;
    for (let i = 0; i < obj.rulings.length; i++) {
      const rawItem = obj.rulings[i];
      const hasLegacyShape =
        allowLegacy &&
        typeof rawItem === "object" &&
        rawItem !== null &&
        !Array.isArray(rawItem) &&
        !Object.prototype.hasOwnProperty.call(rawItem, "rule") &&
        !Object.prototype.hasOwnProperty.call(rawItem, "alternative");
      const requiredKeys = hasLegacyShape
        ? ["flag_id", "ruling", "category", "reason"]
        : ["flag_id", "ruling", "rule", "category", "reason", "alternative"];
      const r = asPlainObject(rawItem, `rulings[${i}]`, requiredKeys, errors);
      if (!r) continue;

      const flagId = requireNonEmptyString(r.flag_id, `rulings[${i}].flag_id`, errors);
      if (flagId) {
        if (seenFlags.has(flagId)) errors.push(`duplicate ruling flag_id '${flagId}'`);
        seenFlags.add(flagId);
      }

      const ruling = r.ruling;
      if (ruling !== "KEEP" && ruling !== "REPLACE" && ruling !== "REVERT") {
        errors.push(`rulings[${i}].ruling must be 'KEEP', 'REPLACE', or 'REVERT'`);
      } else if (ruling === "REPLACE" || ruling === "REVERT") {
        hasBlockingRuling = true;
      }

      let rule: IntegrityRule | undefined;
      if (!hasLegacyShape) {
        if (typeof r.rule !== "string" || !validRules.has(r.rule)) {
          errors.push(`rulings[${i}].rule must be one of ${INTEGRITY_RULES.join(", ")}`);
        } else {
          rule = r.rule as IntegrityRule;
        }
      }

      const category = requireCategorySlug(r.category, `rulings[${i}].category`, errors);
      const reason = requireNonEmptyString(r.reason, `rulings[${i}].reason`, errors);

      let alternative: string | null | undefined;
      if (!hasLegacyShape) {
        if (r.alternative !== null && typeof r.alternative !== "string") {
          errors.push(`rulings[${i}].alternative must be a string or null`);
        } else {
          const trimmedAlt = typeof r.alternative === "string" ? r.alternative.trim() : "";
          if (ruling === "KEEP" && r.alternative !== null) {
            errors.push(`rulings[${i}].alternative must be null when ruling is 'KEEP'`);
          } else if ((ruling === "REPLACE" || ruling === "REVERT") && trimmedAlt.length === 0) {
            errors.push(`rulings[${i}].alternative must be a non-empty string when ruling is '${ruling}'`);
          }
          alternative = trimmedAlt.length > 0 ? trimmedAlt : null;
        }
      }

      rulings.push({
        flag_id: flagId,
        ruling: ruling as "KEEP" | "REPLACE" | "REVERT",
        ...(rule ? { rule } : {}),
        category,
        reason,
        ...(alternative !== undefined ? { alternative } : {}),
      });
    }
  }

  let claimRulings: IntegrityClaimRuling[] | undefined;
  if (hasClaimRulingsProp || opts?.requireClaimRulings) {
    if (!Array.isArray(obj.claim_rulings)) {
      errors.push("claim_rulings must be an array");
    } else {
      claimRulings = [];
      for (let i = 0; i < obj.claim_rulings.length; i++) {
        const cr = asPlainObject(
          obj.claim_rulings[i],
          `claim_rulings[${i}]`,
          ["claim", "status", "reason"],
          errors,
        );
        if (!cr) continue;
        const claim = requireNonEmptyString(cr.claim, `claim_rulings[${i}].claim`, errors);
        const status = cr.status;
        if (status !== "verified" && status !== "unverified" && status !== "contradicted") {
          errors.push(`claim_rulings[${i}].status must be 'verified', 'unverified', or 'contradicted'`);
        }
        const reason = requireNonEmptyString(cr.reason, `claim_rulings[${i}].reason`, errors);
        claimRulings.push({
          claim,
          status: status as IntegrityClaimStatus,
          reason,
        });
      }
    }
  }

  if (opts?.expectedFlagIds && opts.expectedFlagIds.length > 0 && Array.isArray(obj.rulings)) {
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

  if (hasBlockingRuling && verdict !== "CHANGES") {
    errors.push("verdict must be 'CHANGES' when any ruling is 'REPLACE' or 'REVERT'");
  }
  if (verdict === "CHANGES" && !hasBlockingRuling) {
    errors.push("verdict 'CHANGES' requires at least one 'REPLACE' or 'REVERT' ruling");
  }

  if (errors.length > 0) throw new CheckerOutputValidationError("integrity_judge", errors);
  return {
    verdict: verdict as "PASS" | "CHANGES",
    rulings,
    ...(claimRulings !== undefined ? { claim_rulings: claimRulings } : {}),
  };
}

function validateArbiterOutput(output: unknown): ArbiterOutput {
  const errors: string[] = [];
  const obj = asPlainObject(
    output,
    "output",
    [
      "ruling",
      "agrees_with",
      "category",
      "precedent_establishes_reading",
      "precedent_cited",
      "reversible",
      "decision",
      "reason",
    ],
    errors,
  );
  if (!obj) throw new CheckerOutputValidationError("arbiter", errors);

  const ruling = obj.ruling;
  if (ruling !== "uphold" && ruling !== "dismiss" && ruling !== "ambiguous") {
    errors.push("ruling must be 'uphold', 'dismiss', or 'ambiguous'");
  }

  const agreesWith = obj.agrees_with;
  if (agreesWith !== "builder" && agreesWith !== "reviewer" && agreesWith !== "neither") {
    errors.push("agrees_with must be 'builder', 'reviewer', or 'neither'");
  } else if (ruling === "uphold" && agreesWith !== "reviewer") {
    errors.push("agrees_with must be 'reviewer' when ruling is 'uphold'");
  } else if (ruling === "dismiss" && agreesWith !== "builder") {
    errors.push("agrees_with must be 'builder' when ruling is 'dismiss'");
  }

  const category = requireCategorySlug(obj.category, "category", errors);

  if (typeof obj.precedent_establishes_reading !== "boolean") {
    errors.push("precedent_establishes_reading must be a boolean");
  }

  let precedentCited: ArbiterPrecedentCitation | null = null;
  if (obj.precedent_cited !== null) {
    const pObj = asPlainObject(obj.precedent_cited, "precedent_cited", ["kind", "reference", "behavior"], errors);
    if (pObj) {
      const kind = pObj.kind;
      if (kind !== "codebase" && kind !== "standard") {
        errors.push("precedent_cited.kind must be 'codebase' or 'standard'");
      }
      const reference = requireNonEmptyString(pObj.reference, "precedent_cited.reference", errors);
      const behavior = requireNonEmptyString(pObj.behavior, "precedent_cited.behavior", errors);
      if ((kind === "codebase" || kind === "standard") && reference && behavior) {
        precedentCited = {
          kind,
          reference: reference.trim(),
          behavior: behavior.trim(),
        };
      }
    }
  }

  if (obj.precedent_establishes_reading === true && obj.precedent_cited === null) {
    errors.push("precedent_establishes_reading cannot be true when precedent_cited is null");
  }

  if (typeof obj.reversible !== "boolean") {
    errors.push("reversible must be a boolean");
  }

  const decision = requireNonEmptyString(obj.decision, "decision", errors);
  const reason = requireNonEmptyString(obj.reason, "reason", errors);

  if (errors.length > 0) throw new CheckerOutputValidationError("arbiter", errors);
  return {
    ruling: ruling as "uphold" | "dismiss" | "ambiguous",
    agrees_with: agreesWith as ArbiterAgreesWith,
    category,
    precedent_establishes_reading: obj.precedent_establishes_reading as boolean,
    precedent_cited: precedentCited,
    reversible: obj.reversible as boolean,
    decision,
    reason,
  };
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
  for (let i = 0; i < reviewFindings.length; i++) {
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
  const obj = asPlainObject(reply, "reply", ["responses"], errors);
  if (!obj) throw new BuilderReplyValidationError(errors);

  const responses: BuilderFindingResponse[] = [];
  const seenIds = new Set<string>();

  if (!Array.isArray(obj.responses)) {
    errors.push("responses must be an array");
  } else {
    for (let i = 0; i < obj.responses.length; i++) {
      const item = asPlainObject(
        obj.responses[i],
        `responses[${i}]`,
        ["finding_id", "action", "reason"],
        errors,
      );
      if (!item) continue;

      const findingId = requireNonEmptyString(item.finding_id, `responses[${i}].finding_id`, errors);
      const action = item.action;
      if (action !== "fix" && action !== "dispute" && action !== "decline") {
        errors.push(`responses[${i}].action must be 'fix', 'dispute', or 'decline'`);
      }

      const reason = typeof item.reason === "string" ? item.reason : null;
      if (reason === null) {
        errors.push(`responses[${i}].reason must be a string`);
      }

      const finding = findingId ? findingById.get(findingId) : undefined;
      if (findingId) {
        if (!finding) {
          errors.push(`responses[${i}].finding_id '${findingId}' is not in review findings`);
        } else if (seenIds.has(findingId)) {
          errors.push(`duplicate response for finding_id '${findingId}'`);
        } else {
          seenIds.add(findingId);
        }
      }

      if (finding && finding.severity === "blocker") {
        if (action === "decline") {
          errors.push(
            `blocker finding '${findingId}' cannot be declined; action must be 'fix' or 'dispute'`,
          );
        }
      }

      if ((action === "dispute" || action === "decline") && (reason === null || reason.trim().length === 0)) {
        errors.push(`responses[${i}].reason must be a non-empty string when action is '${action}'`);
      }

      if (findingId && (action === "fix" || action === "dispute" || action === "decline") && reason !== null) {
        responses.push({
          finding_id: findingId,
          action,
          reason,
        });
      }
    }
  }

  for (const finding of reviewFindings) {
    if (!seenIds.has(finding.id)) {
      errors.push(`missing response for finding_id '${finding.id}'`);
    }
  }

  if (errors.length > 0) throw new BuilderReplyValidationError(errors);
  return { responses };
}
