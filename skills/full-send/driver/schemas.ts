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

export const ARBITER_AGREES_WITH = ["builder", "reviewer", "neither"] as const;
export type ArbiterAgreesWith = (typeof ARBITER_AGREES_WITH)[number];

const PRECEDENT_PLACEHOLDER_RE =
  /^(?:none|n\/a|na|null|nil|unknown|tbd|todo|unspecified|not\s+applicable|not\s+specified|nothing|[-—]+)\.?$/iu;
const PRECEDENT_NEGATION_PREFIX_RE =
  /^(?:no|none|not|neither|unable|cannot|can't|without|lack(?:s|ing)?|unclear|ambiguous|unknown|silent|whether)\b/iu;
const PRECEDENT_UNCERTAIN_OR_ABSENT_RE =
  /\?|\b(?:silent|whether|unclear|ambiguous|unknown|uncertain|undetermined|indeterminate|unspecified|undefined|unsettled|unresolved|unaddressed|contradictory|inconsistent|inconclusive)\b|\b(?:open\s+question|no\s+guidance|leaves\s+[\w\s]{0,20}open)\b|\b(?:no|none|without|lack(?:s|ing)?|absent|missing|zero)\b[\s\w,-]{0,40}\b(?:precedent|citation|reference|standard|spec(?:ification)?|behavior|behaviour|prior\s+art|evidence|rule|guidance|answer)\b|\b(?:not\s+found|(?:does\s+not|doesn't)\s+(?:exist|specify|define|clarify|cover|say|state|address|establish|indicate|mention|prescribe|resolve|decide|answer|settle)|not\s+(?:specified|defined|clear|addressed|mentioned|established|settled|resolved|answered|covered|prescribed)|(?:cannot|can't)\s+(?:determine|tell|confirm|establish))\b/iu;
const STANDARD_PROVISION_RE =
  /\b(?:RFC\s*\d+(?:\s*§\s*[0-9.]+)?|POSIX(?:\.\d+)?(?:\s+[A-Za-z_][A-Za-z0-9_]*|\s*§\s*[0-9.]+)?|ISO(?:\/IEC)?\s*\d+(?:-\d+)?|IEEE\s*\d+(?:\.\d+)?|ECMA-\d+(?:\s*§\s*[0-9.]+)?|ANSI\s+C\d*|IETF\s+[A-Za-z0-9-]+|W3C\s+[A-Za-z0-9-]+|WHATWG\s+[A-Za-z0-9-]+|PEP\s*\d+|SQL-\d+|HTTP\/\d(?:\.\d)?|JSON\s*Schema(?:\s+Draft\s+[0-9-]+)?|SemVer\s+\d+(?:\.\d+)*|Unicode\s+(?:UAX|UTS)\s*#?\d+|CommonMark\s+\d+(?:\.\d+)*|OAuth\s*\d(?:\.\d)?|TLS\s*\d(?:\.\d)?)\b/iu;
const CODE_LOCATION_RE =
  /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+(?::\d+)?|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|c|h|cc|cpp|java|rb|sh|md|json|yaml|yml|toml|sql)(?::\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*|\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*|\b[A-Za-z_][A-Za-z0-9_]*_[A-Za-z0-9_]+\b|\b[A-Za-z_][A-Za-z0-9_]*\(\))/u;
const BEHAVIOR_CLAUSE_RE =
  /\b(?:purges?|frees?|preserves?|allows?|permits?|forbids?|prohibits?|requires?|returns?|rejects?|accepts?|skips?|keeps?|drops?|splits?|parses?|encodes?|decodes?|truncates?|ignores?|clamps?|fails?|throws?|raises?|panics?|guarantees?|maintains?|retains?|clears?|sets?|uses?|defaults?|maps?|writes?|reads?|handles?|supports?|treats?|emits?|never|always|must)\b/iu;

/**
 * Checks that `precedent_cited` affirms BOTH:
 *   1. an identifiable code location (file path/line or symbol) or standard provision, AND
 *   2. the specific behavior it establishes,
 * while rejecting blank text, placeholders, negations, questions, silence, and uncertainty.
 */
export function isConcretePrecedentCitation(precedent: string | null | undefined): boolean {
  if (typeof precedent !== "string") return false;
  const trimmed = precedent.trim();
  if (trimmed.length === 0) return false;
  if (PRECEDENT_PLACEHOLDER_RE.test(trimmed)) return false;
  if (PRECEDENT_NEGATION_PREFIX_RE.test(trimmed)) return false;
  if (PRECEDENT_UNCERTAIN_OR_ABSENT_RE.test(trimmed)) return false;

  const stdMatch = trimmed.match(STANDARD_PROVISION_RE);
  const locMatch = trimmed.match(CODE_LOCATION_RE);
  const anchor = stdMatch?.[0] ?? locMatch?.[0];
  if (!anchor) return false;

  const remainder = trimmed.replace(anchor, " ").trim();
  const remainderWords = remainder.match(/[A-Za-z0-9_]+/gu) ?? [];
  if (remainderWords.length < 2) return false;
  return BEHAVIOR_CLAUSE_RE.test(remainder);
}

export interface ArbiterOutput {
  readonly ruling: "uphold" | "dismiss" | "ambiguous";
  readonly agrees_with: ArbiterAgreesWith;
  readonly precedent_cited: string | null;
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
  required: ["ruling", "agrees_with", "precedent_cited", "reversible", "decision", "reason"],
  properties: {
    ruling: { type: "string", enum: ["uphold", "dismiss", "ambiguous"] },
    agrees_with: { type: "string", enum: ["builder", "reviewer", "neither"] },
    precedent_cited: { type: ["string", "null"] },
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

export function getBuilderReplyOutputSchema(): Record<string, unknown> {
  return structuredClone(BUILDER_REPLY_OUTPUT_SCHEMA) as Record<string, unknown>;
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
    ["ruling", "agrees_with", "precedent_cited", "reversible", "decision", "reason"],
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

  let precedentCited: string | null = null;
  if (obj.precedent_cited !== null) {
    if (typeof obj.precedent_cited !== "string") {
      errors.push("precedent_cited must be a string or null");
    } else {
      const trimmed = obj.precedent_cited.trim();
      precedentCited = trimmed.length > 0 ? trimmed : null;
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
    agrees_with: agreesWith as ArbiterAgreesWith,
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
