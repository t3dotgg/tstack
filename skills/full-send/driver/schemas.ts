export const CHECKER_ROLES = [
  "key_writer_a",
  "key_writer_b",
  "reviewer",
  "integrity_judge",
  "arbiter",
] as const;

export type CheckerRole = (typeof CHECKER_ROLES)[number];

export const FULL_SHA_RE = /^[0-9a-f]{40}$/u;

export interface KeyWriterOutput {
  readonly status: "contract" | "no_contract";
  readonly oracle_command: string | null;
  readonly rules: ReadonlyArray<string>;
  readonly reason: string;
}

export interface ReviewerFinding {
  readonly id: string;
  readonly severity: "blocker" | "should" | "nit";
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

export interface IntegrityRuling {
  readonly flag_id: string;
  readonly ruling: "KEEP" | "REPLACE" | "REVERT";
  readonly reason: string;
}

export interface IntegrityJudgeOutput {
  readonly verdict: "PASS" | "CHANGES";
  readonly rulings: ReadonlyArray<IntegrityRuling>;
}

export interface ArbiterOutput {
  readonly ruling: "uphold" | "dismiss" | "ambiguous";
  readonly precedent_cited: string | null;
  readonly reversible: boolean;
  readonly decision: string;
  readonly reason: string;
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

const CHECKER_ROLE_SET = new Set<string>(CHECKER_ROLES);

export function isCheckerRole(role: string): role is CheckerRole {
  return CHECKER_ROLE_SET.has(role);
}

const KEY_WRITER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["status", "oracle_command", "rules", "reason"],
  properties: {
    status: { type: "string", enum: ["contract", "no_contract"] },
    oracle_command: { type: ["string", "null"] },
    rules: { type: "array", items: { type: "string" } },
    reason: { type: "string" },
  },
};

const REVIEWER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "reviewed_base", "reviewed_head", "findings"],
  properties: {
    verdict: { type: "string", enum: ["APPROVE", "CHANGES"] },
    reviewed_base: { type: "string", pattern: "^[0-9a-f]{40}$" },
    reviewed_head: { type: "string", pattern: "^[0-9a-f]{40}$" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "severity", "file", "line", "summary", "claim_challenged"],
        properties: {
          id: { type: "string" },
          severity: { type: "string", enum: ["blocker", "should", "nit"] },
          file: { type: "string" },
          line: { type: ["integer", "null"], minimum: 1 },
          summary: { type: "string" },
          claim_challenged: { type: ["string", "null"] },
        },
      },
    },
  },
};

const INTEGRITY_JUDGE_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "rulings"],
  properties: {
    verdict: { type: "string", enum: ["PASS", "CHANGES"] },
    rulings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["flag_id", "ruling", "reason"],
        properties: {
          flag_id: { type: "string" },
          ruling: { type: "string", enum: ["KEEP", "REPLACE", "REVERT"] },
          reason: { type: "string" },
        },
      },
    },
  },
};

const ARBITER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["ruling", "precedent_cited", "reversible", "decision", "reason"],
  properties: {
    ruling: { type: "string", enum: ["uphold", "dismiss", "ambiguous"] },
    precedent_cited: { type: ["string", "null"] },
    reversible: { type: "boolean" },
    decision: { type: "string" },
    reason: { type: "string" },
  },
};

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

function validateKeyWriterOutput(role: "key_writer_a" | "key_writer_b", output: unknown): KeyWriterOutput {
  const errors: string[] = [];
  const obj = asPlainObject(output, "output", ["status", "oracle_command", "rules", "reason"], errors);
  if (!obj) throw new CheckerOutputValidationError(role, errors);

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

  if (status === "contract") {
    if (typeof oracleCommand !== "string" || oracleCommand.trim().length === 0) {
      errors.push("oracle_command must be a non-empty string when status is 'contract'");
    }
    if (Array.isArray(obj.rules) && obj.rules.length === 0) {
      errors.push("rules must be non-empty when status is 'contract'");
    }
  } else if (status === "no_contract") {
    if (oracleCommand !== null) {
      errors.push("oracle_command must be null when status is 'no_contract'");
    }
    if (Array.isArray(obj.rules) && obj.rules.length > 0) {
      errors.push("rules must be empty when status is 'no_contract'");
    }
  }

  if (errors.length > 0) throw new CheckerOutputValidationError(role, errors);
  return {
    status: status as "contract" | "no_contract",
    oracle_command: oracleCommand as string | null,
    rules,
    reason,
  };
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
        ["id", "severity", "file", "line", "summary", "claim_challenged"],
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

function validateIntegrityJudgeOutput(output: unknown): IntegrityJudgeOutput {
  const errors: string[] = [];
  const obj = asPlainObject(output, "output", ["verdict", "rulings"], errors);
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
    for (let i = 0; i < obj.rulings.length; i++) {
      const r = asPlainObject(obj.rulings[i], `rulings[${i}]`, ["flag_id", "ruling", "reason"], errors);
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

      const reason = requireNonEmptyString(r.reason, `rulings[${i}].reason`, errors);
      rulings.push({
        flag_id: flagId,
        ruling: ruling as "KEEP" | "REPLACE" | "REVERT",
        reason,
      });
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
  };
}

function validateArbiterOutput(output: unknown): ArbiterOutput {
  const errors: string[] = [];
  const obj = asPlainObject(
    output,
    "output",
    ["ruling", "precedent_cited", "reversible", "decision", "reason"],
    errors,
  );
  if (!obj) throw new CheckerOutputValidationError("arbiter", errors);

  const ruling = obj.ruling;
  if (ruling !== "uphold" && ruling !== "dismiss" && ruling !== "ambiguous") {
    errors.push("ruling must be 'uphold', 'dismiss', or 'ambiguous'");
  }

  let precedentCited: string | null = null;
  if (obj.precedent_cited !== null) {
    if (typeof obj.precedent_cited !== "string" || obj.precedent_cited.trim().length === 0) {
      errors.push("precedent_cited must be a non-empty string or null");
    } else {
      precedentCited = obj.precedent_cited;
    }
  }

  if (typeof obj.reversible !== "boolean") {
    errors.push("reversible must be a boolean");
  }

  const decision = requireNonEmptyString(obj.decision, "decision", errors);
  const reason = requireNonEmptyString(obj.reason, "reason", errors);

  if (errors.length > 0) throw new CheckerOutputValidationError("arbiter", errors);
  return {
    ruling: ruling as "uphold" | "dismiss" | "ambiguous",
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
