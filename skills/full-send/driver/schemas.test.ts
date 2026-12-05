import { describe, expect, test } from "bun:test";

import {
  BUILDER_GRADE_RUNNER_SCHEMA,
  BUILDER_REPLY_OUTPUT_SCHEMA,
  BuilderReplyValidationError,
  CHECKER_ROLES,
  CheckerOutputValidationError,
  ENTRY_POINT_SCHEMA,
  KEY_ARBITRATION_SCHEMA,
  KEY_ORACLE_ARBITRATION_OUTPUT_SCHEMA,
  KEY_ORACLE_AUTHOR_SCHEMA,
  RUNNER_DESCRIPTOR_SCHEMA,
  composeBuilderGradeRunner,
  getBuilderReplyOutputSchema,
  getCheckerOutputSchema,
  getIntegrityJudgeOutputSchema,
  getKeyArbitrationOutputSchema,
  getKeyOracleArbitrationOutputSchema,
  getKeyOracleAuthorOutputSchema,
  parseArbiterPrecedentCitation,
  validateBuilderReply,
  validateCheckerOutput,
  validateEntryPointSpec,
  validateIntegrityJudgeOutput,
  validateKeyArbitrationOutput,
  validateKeyOracleArbitrationOutput,
  validateKeyOracleAuthorOutput,
  validateRunnerDescriptor,
} from "./schemas.ts";

/**
 * Byte-for-byte JSON Schema baselines captured from the pre-Step-8 hand-written
 * schemas in `schemas.ts`. Every static constant, role getter, and dynamic
 * variant must serialize to these exact bytes.
 */
const BASELINE_SCHEMA_JSON: Readonly<Record<string, string>> = {
  ENTRY_POINT_SCHEMA:
    '{"type":"object","additionalProperties":false,"required":["kind","name","signature","input_schema","output_schema"],"properties":{"kind":{"type":"string","enum":["function","command","ui_action"]},"name":{"type":"string"},"signature":{"type":"string"},"input_schema":{"type":"string"},"output_schema":{"type":"string"}}}',
  RUNNER_DESCRIPTOR_SCHEMA:
    '{"type":"object","additionalProperties":false,"required":["runtime","entry","argv"],"properties":{"runtime":{"type":"string","enum":["python3","bun","node","cargo","swift"]},"entry":{"type":"string"},"argv":{"type":"array","items":{"type":"string"}}}}',
  BUILDER_GRADE_RUNNER_SCHEMA:
    '{"type":"object","additionalProperties":false,"required":["runtime","entry","args"],"properties":{"runtime":{"type":"string","enum":["python3","bun","node","cargo","swift"]},"entry":{"type":"string"},"args":{"type":"array","items":{"type":"string"}}}}',
  KEY_ORACLE_AUTHOR_SCHEMA:
    '{"type":"object","additionalProperties":false,"required":["language","oracle_source","input_gen_source","reason"],"properties":{"language":{"type":"string","enum":["python3","bun"]},"oracle_source":{"type":"string"},"input_gen_source":{"type":"string"},"reason":{"type":"string"}}}',
  KEY_ARBITRATION_SCHEMA:
    '{"type":"object","additionalProperties":false,"required":["ruling","grade_mode","entry_point","rules","public_fixtures","base_runner","reason"],"properties":{"ruling":{"type":"string","enum":["select_a","select_b","synthesize","no_contract","ambiguous"]},"grade_mode":{"anyOf":[{"type":"string","enum":["oracle-grade","old-code-grade"]},{"type":"null"}]},"entry_point":{"anyOf":[{"type":"object","additionalProperties":false,"required":["kind","name","signature","input_schema","output_schema"],"properties":{"kind":{"type":"string","enum":["function","command","ui_action"]},"name":{"type":"string"},"signature":{"type":"string"},"input_schema":{"type":"string"},"output_schema":{"type":"string"}}},{"type":"null"}]},"rules":{"type":"array","items":{"type":"string"}},"public_fixtures":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["layer","rule","input_json"],"properties":{"layer":{"type":"string"},"rule":{"type":"string"},"input_json":{"type":"string"}}}},"base_runner":{"anyOf":[{"type":"object","additionalProperties":false,"required":["runtime","entry","argv"],"properties":{"runtime":{"type":"string","enum":["python3","bun","node","cargo","swift"]},"entry":{"type":"string"},"argv":{"type":"array","items":{"type":"string"}}}},{"type":"null"}]},"reason":{"type":"string"}}}',
  BUILDER_REPLY_OUTPUT_SCHEMA:
    '{"type":"object","additionalProperties":false,"required":["responses"],"properties":{"responses":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string"},"action":{"type":"string","enum":["fix","dispute","decline"]},"reason":{"type":"string"}}}}}}',
  KEY_ORACLE_ARBITRATION_OUTPUT_SCHEMA:
    '{"type":"object","additionalProperties":false,"required":["rulings","summary"],"properties":{"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","choice","reason"],"properties":{"id":{"type":"string"},"choice":{"type":"string","enum":["pick_a","pick_b","ambiguous"]},"reason":{"type":"string"}}}},"summary":{"type":"string"}}}',
  checker_key_writer_a:
    '{"type":"object","additionalProperties":false,"required":["status","oracle_command","rules","reason","grade_mode","entry_point","base_runner","public_fixtures"],"properties":{"status":{"type":"string","enum":["contract","no_contract"]},"oracle_command":{"type":["string","null"]},"rules":{"type":"array","items":{"type":"string"}},"reason":{"type":"string"},"grade_mode":{"anyOf":[{"type":"string","enum":["oracle-grade","old-code-grade"]},{"type":"null"}]},"entry_point":{"anyOf":[{"type":"object","additionalProperties":false,"required":["kind","name","signature","input_schema","output_schema"],"properties":{"kind":{"type":"string","enum":["function","command","ui_action"]},"name":{"type":"string"},"signature":{"type":"string"},"input_schema":{"type":"string"},"output_schema":{"type":"string"}}},{"type":"null"}]},"base_runner":{"anyOf":[{"type":"object","additionalProperties":false,"required":["runtime","entry","argv"],"properties":{"runtime":{"type":"string","enum":["python3","bun","node","cargo","swift"]},"entry":{"type":"string"},"argv":{"type":"array","items":{"type":"string"}}}},{"type":"null"}]},"public_fixtures":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["layer","rule","input_json"],"properties":{"layer":{"type":"string"},"rule":{"type":"string"},"input_json":{"type":"string"}}}}}}',
  checker_key_writer_b:
    '{"type":"object","additionalProperties":false,"required":["status","oracle_command","rules","reason","grade_mode","entry_point","base_runner","public_fixtures"],"properties":{"status":{"type":"string","enum":["contract","no_contract"]},"oracle_command":{"type":["string","null"]},"rules":{"type":"array","items":{"type":"string"}},"reason":{"type":"string"},"grade_mode":{"anyOf":[{"type":"string","enum":["oracle-grade","old-code-grade"]},{"type":"null"}]},"entry_point":{"anyOf":[{"type":"object","additionalProperties":false,"required":["kind","name","signature","input_schema","output_schema"],"properties":{"kind":{"type":"string","enum":["function","command","ui_action"]},"name":{"type":"string"},"signature":{"type":"string"},"input_schema":{"type":"string"},"output_schema":{"type":"string"}}},{"type":"null"}]},"base_runner":{"anyOf":[{"type":"object","additionalProperties":false,"required":["runtime","entry","argv"],"properties":{"runtime":{"type":"string","enum":["python3","bun","node","cargo","swift"]},"entry":{"type":"string"},"argv":{"type":"array","items":{"type":"string"}}}},{"type":"null"}]},"public_fixtures":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["layer","rule","input_json"],"properties":{"layer":{"type":"string"},"rule":{"type":"string"},"input_json":{"type":"string"}}}}}}',
  checker_reviewer:
    '{"type":"object","additionalProperties":false,"required":["verdict","reviewed_base","reviewed_head","findings"],"properties":{"verdict":{"type":"string","enum":["APPROVE","CHANGES"]},"reviewed_base":{"type":"string"},"reviewed_head":{"type":"string"},"findings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","severity","category","file","line","summary","claim_challenged","in_scope"],"properties":{"id":{"type":"string"},"severity":{"type":"string","enum":["blocker","should","nit"]},"category":{"type":"string"},"file":{"type":"string"},"line":{"anyOf":[{"type":"integer","minimum":1},{"type":"null"}]},"summary":{"type":"string"},"claim_challenged":{"anyOf":[{"type":"string"},{"type":"null"}]},"in_scope":{"type":"boolean"}}}}}}',
  checker_integrity_judge:
    '{"type":"object","additionalProperties":false,"required":["verdict","rulings","claim_rulings"],"properties":{"verdict":{"type":"string","enum":["PASS","CHANGES"]},"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["flag_id","ruling","rule","category","reason","alternative"],"properties":{"flag_id":{"type":"string"},"ruling":{"type":"string","enum":["KEEP","REPLACE","REVERT"]},"rule":{"type":"string","enum":["R1","R2","R3","R4","R5","R6","R7","R8"]},"category":{"type":"string"},"reason":{"type":"string"},"alternative":{"anyOf":[{"type":"string"},{"type":"null"}]}}}},"claim_rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["claim","status","reason"],"properties":{"claim":{"type":"string"},"status":{"type":"string","enum":["verified","unverified","contradicted"]},"reason":{"type":"string"}}}}}}',
  checker_arbiter:
    '{"type":"object","additionalProperties":false,"required":["ruling","agrees_with","category","precedent_establishes_reading","precedent_cited","reversible","decision","reason"],"properties":{"ruling":{"type":"string","enum":["uphold","dismiss","ambiguous"]},"agrees_with":{"type":"string","enum":["builder","reviewer","neither"]},"category":{"type":"string"},"precedent_establishes_reading":{"type":"boolean"},"precedent_cited":{"anyOf":[{"type":"object","additionalProperties":false,"required":["kind","reference","behavior"],"properties":{"kind":{"type":"string","enum":["codebase","standard"]},"reference":{"type":"string"},"behavior":{"type":"string"}}},{"type":"null"}]},"reversible":{"type":"boolean"},"decision":{"type":"string"},"reason":{"type":"string"}}}',
  key_oracle_author_fn:
    '{"type":"object","additionalProperties":false,"required":["language","oracle_source","input_gen_source","reason"],"properties":{"language":{"type":"string","enum":["python3","bun"]},"oracle_source":{"type":"string"},"input_gen_source":{"type":"string"},"reason":{"type":"string"}}}',
  key_arbitration_fn:
    '{"type":"object","additionalProperties":false,"required":["ruling","grade_mode","entry_point","rules","public_fixtures","base_runner","reason"],"properties":{"ruling":{"type":"string","enum":["select_a","select_b","synthesize","no_contract","ambiguous"]},"grade_mode":{"anyOf":[{"type":"string","enum":["oracle-grade","old-code-grade"]},{"type":"null"}]},"entry_point":{"anyOf":[{"type":"object","additionalProperties":false,"required":["kind","name","signature","input_schema","output_schema"],"properties":{"kind":{"type":"string","enum":["function","command","ui_action"]},"name":{"type":"string"},"signature":{"type":"string"},"input_schema":{"type":"string"},"output_schema":{"type":"string"}}},{"type":"null"}]},"rules":{"type":"array","items":{"type":"string"}},"public_fixtures":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["layer","rule","input_json"],"properties":{"layer":{"type":"string"},"rule":{"type":"string"},"input_json":{"type":"string"}}}},"base_runner":{"anyOf":[{"type":"object","additionalProperties":false,"required":["runtime","entry","argv"],"properties":{"runtime":{"type":"string","enum":["python3","bun","node","cargo","swift"]},"entry":{"type":"string"},"argv":{"type":"array","items":{"type":"string"}}}},{"type":"null"}]},"reason":{"type":"string"}}}',
  integrity_default:
    '{"type":"object","additionalProperties":false,"required":["verdict","rulings","claim_rulings"],"properties":{"verdict":{"type":"string","enum":["PASS","CHANGES"]},"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["flag_id","ruling","rule","category","reason","alternative"],"properties":{"flag_id":{"type":"string"},"ruling":{"type":"string","enum":["KEEP","REPLACE","REVERT"]},"rule":{"type":"string","enum":["R1","R2","R3","R4","R5","R6","R7","R8"]},"category":{"type":"string"},"reason":{"type":"string"},"alternative":{"anyOf":[{"type":"string"},{"type":"null"}]}}}},"claim_rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["claim","status","reason"],"properties":{"claim":{"type":"string"},"status":{"type":"string","enum":["verified","unverified","contradicted"]},"reason":{"type":"string"}}}}}}',
  integrity_no_claims:
    '{"type":"object","additionalProperties":false,"required":["verdict","rulings"],"properties":{"verdict":{"type":"string","enum":["PASS","CHANGES"]},"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["flag_id","ruling","rule","category","reason","alternative"],"properties":{"flag_id":{"type":"string"},"ruling":{"type":"string","enum":["KEEP","REPLACE","REVERT"]},"rule":{"type":"string","enum":["R1","R2","R3","R4","R5","R6","R7","R8"]},"category":{"type":"string"},"reason":{"type":"string"},"alternative":{"anyOf":[{"type":"string"},{"type":"null"}]}}}}}}',
  integrity_empty_flags:
    '{"type":"object","additionalProperties":false,"required":["verdict","rulings","claim_rulings"],"properties":{"verdict":{"type":"string","enum":["PASS","CHANGES"]},"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["flag_id","ruling","rule","category","reason","alternative"],"properties":{"flag_id":{"type":"string"},"ruling":{"type":"string","enum":["KEEP","REPLACE","REVERT"]},"rule":{"type":"string","enum":["R1","R2","R3","R4","R5","R6","R7","R8"]},"category":{"type":"string"},"reason":{"type":"string"},"alternative":{"anyOf":[{"type":"string"},{"type":"null"}]}}}},"claim_rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["claim","status","reason"],"properties":{"claim":{"type":"string"},"status":{"type":"string","enum":["verified","unverified","contradicted"]},"reason":{"type":"string"}}}}}}',
  integrity_flags_with_claims:
    '{"type":"object","additionalProperties":false,"required":["verdict","rulings","claim_rulings"],"properties":{"verdict":{"type":"string","enum":["PASS","CHANGES"]},"rulings":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"object","additionalProperties":false,"required":["flag_id","ruling","rule","category","reason","alternative"],"properties":{"flag_id":{"type":"string","enum":["T-11111111","T-22222222"]},"ruling":{"type":"string","enum":["KEEP","REPLACE","REVERT"]},"rule":{"type":"string","enum":["R1","R2","R3","R4","R5","R6","R7","R8"]},"category":{"type":"string"},"reason":{"type":"string"},"alternative":{"anyOf":[{"type":"string"},{"type":"null"}]}}}},"claim_rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["claim","status","reason"],"properties":{"claim":{"type":"string"},"status":{"type":"string","enum":["verified","unverified","contradicted"]},"reason":{"type":"string"}}}}}}',
  integrity_flags_no_claims:
    '{"type":"object","additionalProperties":false,"required":["verdict","rulings"],"properties":{"verdict":{"type":"string","enum":["PASS","CHANGES"]},"rulings":{"type":"array","minItems":1,"maxItems":1,"items":{"type":"object","additionalProperties":false,"required":["flag_id","ruling","rule","category","reason","alternative"],"properties":{"flag_id":{"type":"string","enum":["T-11111111"]},"ruling":{"type":"string","enum":["KEEP","REPLACE","REVERT"]},"rule":{"type":"string","enum":["R1","R2","R3","R4","R5","R6","R7","R8"]},"category":{"type":"string"},"reason":{"type":"string"},"alternative":{"anyOf":[{"type":"string"},{"type":"null"}]}}}}}}',
  builder_reply_default:
    '{"type":"object","additionalProperties":false,"required":["responses"],"properties":{"responses":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string"},"action":{"type":"string","enum":["fix","dispute","decline"]},"reason":{"type":"string"}}}}}}',
  builder_reply_empty:
    '{"type":"object","additionalProperties":false,"required":["responses"],"properties":{"responses":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string"},"action":{"type":"string","enum":["fix","dispute","decline"]},"reason":{"type":"string"}}}}}}',
  builder_reply_blank_ids:
    '{"type":"object","additionalProperties":false,"required":["responses"],"properties":{"responses":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string"},"action":{"type":"string","enum":["fix","dispute","decline"]},"reason":{"type":"string"}}}}}}',
  builder_reply_blockers_only:
    '{"type":"object","additionalProperties":false,"required":["responses"],"properties":{"responses":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string","enum":["B1 ","B2"]},"action":{"type":"string","enum":["fix","dispute"]},"reason":{"type":"string"}}}}}}',
  builder_reply_non_blockers_only:
    '{"type":"object","additionalProperties":false,"required":["responses"],"properties":{"responses":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string","enum":["S1","N1"]},"action":{"type":"string","enum":["fix","dispute","decline"]},"reason":{"type":"string"}}}}}}',
  builder_reply_mixed:
    '{"type":"object","additionalProperties":false,"required":["responses"],"properties":{"responses":{"type":"array","minItems":3,"maxItems":3,"items":{"anyOf":[{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string","enum":["B1","B2"]},"action":{"type":"string","enum":["fix","dispute"]},"reason":{"type":"string"}}},{"type":"object","additionalProperties":false,"required":["finding_id","action","reason"],"properties":{"finding_id":{"type":"string","enum":["N1"]},"action":{"type":"string","enum":["fix","dispute","decline"]},"reason":{"type":"string"}}}]}}}}',
  oracle_arb_default:
    '{"type":"object","additionalProperties":false,"required":["rulings","summary"],"properties":{"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","choice","reason"],"properties":{"id":{"type":"string"},"choice":{"type":"string","enum":["pick_a","pick_b","ambiguous"]},"reason":{"type":"string"}}}},"summary":{"type":"string"}}}',
  oracle_arb_empty:
    '{"type":"object","additionalProperties":false,"required":["rulings","summary"],"properties":{"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","choice","reason"],"properties":{"id":{"type":"string"},"choice":{"type":"string","enum":["pick_a","pick_b","ambiguous"]},"reason":{"type":"string"}}}},"summary":{"type":"string"}}}',
  oracle_arb_blank:
    '{"type":"object","additionalProperties":false,"required":["rulings","summary"],"properties":{"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","choice","reason"],"properties":{"id":{"type":"string"},"choice":{"type":"string","enum":["pick_a","pick_b","ambiguous"]},"reason":{"type":"string"}}}},"summary":{"type":"string"}}}',
  oracle_arb_ids:
    '{"type":"object","additionalProperties":false,"required":["rulings","summary"],"properties":{"rulings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","choice","reason"],"properties":{"id":{"type":"string","enum":["D-1111111111","D-2222222222 "]},"choice":{"type":"string","enum":["pick_a","pick_b","ambiguous"]},"reason":{"type":"string"}}},"minItems":2,"maxItems":2},"summary":{"type":"string"}}}',
};

describe("Step 8: unified output schemas byte-for-byte snapshot & validator parity", () => {
  test("every exported schema and dynamic schema variant matches baseline JSON byte for byte", () => {
    const actual: Record<string, unknown> = {
      ENTRY_POINT_SCHEMA,
      RUNNER_DESCRIPTOR_SCHEMA,
      BUILDER_GRADE_RUNNER_SCHEMA,
      KEY_ORACLE_AUTHOR_SCHEMA,
      KEY_ARBITRATION_SCHEMA,
      BUILDER_REPLY_OUTPUT_SCHEMA,
      KEY_ORACLE_ARBITRATION_OUTPUT_SCHEMA,
      checker_key_writer_a: getCheckerOutputSchema("key_writer_a"),
      checker_key_writer_b: getCheckerOutputSchema("key_writer_b"),
      checker_reviewer: getCheckerOutputSchema("reviewer"),
      checker_integrity_judge: getCheckerOutputSchema("integrity_judge"),
      checker_arbiter: getCheckerOutputSchema("arbiter"),
      key_oracle_author_fn: getKeyOracleAuthorOutputSchema(),
      key_arbitration_fn: getKeyArbitrationOutputSchema(),
      integrity_default: getIntegrityJudgeOutputSchema(),
      integrity_no_claims: getIntegrityJudgeOutputSchema({ includeClaimRulings: false }),
      integrity_empty_flags: getIntegrityJudgeOutputSchema({ expectedFlagIds: [], includeClaimRulings: true }),
      integrity_flags_with_claims: getIntegrityJudgeOutputSchema({
        expectedFlagIds: ["T-11111111", "T-22222222", "T-11111111"],
        includeClaimRulings: true,
      }),
      integrity_flags_no_claims: getIntegrityJudgeOutputSchema({
        expectedFlagIds: ["T-11111111"],
        includeClaimRulings: false,
      }),
      builder_reply_default: getBuilderReplyOutputSchema(),
      builder_reply_empty: getBuilderReplyOutputSchema([]),
      builder_reply_blank_ids: getBuilderReplyOutputSchema([{ id: "   ", severity: "blocker" }]),
      builder_reply_blockers_only: getBuilderReplyOutputSchema([
        { id: "B1 ", severity: "blocker" },
        { id: "B1 ", severity: "blocker" },
        { id: "B2", severity: "blocker" },
      ]),
      builder_reply_non_blockers_only: getBuilderReplyOutputSchema([
        { id: "S1", severity: "should" },
        { id: "N1", severity: "nit" },
      ]),
      builder_reply_mixed: getBuilderReplyOutputSchema([
        { id: "B1", severity: "blocker" },
        { id: "B2", severity: "blocker" },
        { id: "N1", severity: "nit" },
      ]),
      oracle_arb_default: getKeyOracleArbitrationOutputSchema(),
      oracle_arb_empty: getKeyOracleArbitrationOutputSchema([]),
      oracle_arb_blank: getKeyOracleArbitrationOutputSchema(["", "  "]),
      oracle_arb_ids: getKeyOracleArbitrationOutputSchema(["D-1111111111", "D-2222222222 ", "D-1111111111"]),
    };

    expect(Object.keys(actual)).toEqual(Object.keys(BASELINE_SCHEMA_JSON));
    for (const [name, expectedJson] of Object.entries(BASELINE_SCHEMA_JSON)) {
      const actualJson = JSON.stringify(actual[name]);
      expect(actualJson, `schema snapshot mismatch for ${name}`).toBe(expectedJson);
      expect(actualJson).not.toContain('"pattern"');
    }
  });

  test("schema getters return fresh independent copies and reject unknown checker roles", () => {
    for (const role of CHECKER_ROLES) {
      const first = getCheckerOutputSchema(role);
      const before = JSON.stringify(first);
      first.mutated = true;
      (first.properties as Record<string, unknown>).injected = { type: "string" };
      expect(JSON.stringify(getCheckerOutputSchema(role))).toBe(before);
    }

    const author = getKeyOracleAuthorOutputSchema();
    author.mutated = true;
    expect(JSON.stringify(getKeyOracleAuthorOutputSchema())).toBe(BASELINE_SCHEMA_JSON.key_oracle_author_fn);

    const arb = getKeyArbitrationOutputSchema();
    arb.mutated = true;
    expect(JSON.stringify(getKeyArbitrationOutputSchema())).toBe(BASELINE_SCHEMA_JSON.key_arbitration_fn);

    expect(() => getCheckerOutputSchema("not_a_role" as never)).toThrow(/Unknown checker role 'not_a_role'/u);
    expect(() => validateCheckerOutput("not_a_role" as never, {})).toThrow(/Unknown checker role 'not_a_role'/u);
  });

  test("unified validators preserve normalization, edge cases, and error reporting", () => {
    // parseArbiterPrecedentCitation
    expect(parseArbiterPrecedentCitation(null)).toBeNull();
    expect(parseArbiterPrecedentCitation("not-an-object")).toBeUndefined();
    expect(parseArbiterPrecedentCitation({ kind: "codebase", reference: " a.ts:1 ", behavior: " returns 0 " })).toEqual({
      kind: "codebase",
      reference: "a.ts:1",
      behavior: "returns 0",
    });
    expect(parseArbiterPrecedentCitation({ kind: "codebase", reference: "a.ts:1", behavior: "x", extra: 1 })).toBeUndefined();

    // validateEntryPointSpec trims fields and rejects extra keys
    const epErrs: string[] = [];
    const ep = validateEntryPointSpec(
      {
        kind: "function",
        name: " parseCsv ",
        signature: " parseCsv(text: string) ",
        input_schema: " { text: string } ",
        output_schema: " string[][] ",
      },
      "entry_point",
      epErrs,
    );
    expect(epErrs).toEqual([]);
    expect(ep).toEqual({
      kind: "function",
      name: "parseCsv",
      signature: "parseCsv(text: string)",
      input_schema: "{ text: string }",
      output_schema: "string[][]",
    });
    const epExtraErrs: string[] = [];
    expect(validateEntryPointSpec({ ...ep, extra: true }, "entry_point", epExtraErrs)).toBeNull();
    expect(epExtraErrs).toEqual(["entry_point has unexpected property 'extra'"]);

    // validateRunnerDescriptor & composeBuilderGradeRunner
    const rdErrs: string[] = [];
    expect(validateRunnerDescriptor({ runtime: "bun", entry: "run.ts", argv: ["run", "run.ts"] }, "base_runner", rdErrs)).toEqual({
      runtime: "bun",
      entry: "run.ts",
      argv: ["run", "run.ts"],
    });
    expect(rdErrs).toEqual([]);

    const brErrs: string[] = [];
    expect(composeBuilderGradeRunner({ runtime: "bun", entry: "run.ts", args: ["--flag"] }, "grade_runner", brErrs)).toEqual({
      runtime: "bun",
      entry: "run.ts",
      argv: ["run", "run.ts", "--flag"],
    });
    expect(brErrs).toEqual([]);

    // Key writer: a 4-key payload keeps omitted optional keys absent, a contract needs an entry point,
    // and the full two-phase payload accepts input_json and raw input
    const kwFourKey = validateCheckerOutput("key_writer_a", {
      status: "no_contract",
      oracle_command: null,
      rules: [],
      reason: "4-key no_contract",
    });
    expect("grade_mode" in kwFourKey).toBe(false);
    expect("entry_point" in kwFourKey).toBe(false);
    expect(() =>
      validateCheckerOutput("key_writer_a", {
        status: "contract",
        oracle_command: "bun run oracle.ts",
        rules: ["R1"],
        reason: "Legacy 4-key contract",
      }),
    ).toThrow(/entry_point must be provided when status is 'contract'/u);

    const kwTwoPhase = validateCheckerOutput("key_writer_a", {
      status: "contract",
      oracle_command: null,
      rules: ["R1"],
      reason: "Two-phase contract",
      grade_mode: "oracle-grade",
      entry_point: ep,
      base_runner: null,
      public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"a":1}' }],
    });
    expect(kwTwoPhase.public_fixtures).toEqual([{ layer: "core", rule: "R1", input: { a: 1 } }]);

    expect(() =>
      validateCheckerOutput("key_writer_a", {
        status: "contract",
        oracle_command: null,
        rules: ["R1"],
        reason: "Bad json fixture",
        grade_mode: "oracle-grade",
        entry_point: ep,
        base_runner: null,
        public_fixtures: [{ layer: "core", rule: "R1", input_json: "[1,2]" }],
      }),
    ).toThrow(/must parse to a JSON object/u);

    // Key oracle author (allowEmptyOracle false vs true)
    expect(() =>
      validateKeyOracleAuthorOutput("key_writer_a", {
        language: "python3",
        oracle_source: "",
        input_gen_source: "print(1)",
        reason: "old-code mode",
      }),
    ).toThrow(CheckerOutputValidationError);
    expect(
      validateKeyOracleAuthorOutput(
        "key_writer_a",
        {
          language: "python3",
          oracle_source: "",
          input_gen_source: "print(1)",
          reason: "old-code mode",
        },
        true,
      ).oracle_source,
    ).toBe("");

    // Key arbitration
    const keyArb = validateKeyArbitrationOutput({
      ruling: "select_a",
      grade_mode: "oracle-grade",
      entry_point: ep,
      rules: [" R2 ", "R1", "R1"],
      public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"x":1}' }],
      base_runner: null,
      reason: "Writer A is complete",
    });
    expect(keyArb.rules).toEqual(["R1", "R2"]);
    expect(() =>
      validateKeyArbitrationOutput(
        {
          ruling: "no_contract",
          grade_mode: null,
          entry_point: null,
          rules: [],
          public_fixtures: [],
          base_runner: null,
          reason: "Disallowed",
        },
        { allowNoContract: false },
      ),
    ).toThrow(/only allowed when key writers split/u);

    // Key oracle arbitration
    const oraArb = validateKeyOracleArbitrationOutput(
      {
        rulings: [{ id: " D-1 ", choice: "pick_a", reason: " matches spec " }],
        summary: " resolved ",
      },
      ["D-1"],
    );
    expect(oraArb).toEqual({
      rulings: [{ id: "D-1", choice: "pick_a", reason: "matches spec" }],
      summary: "resolved",
    });
    expect(() =>
      validateKeyOracleArbitrationOutput({ rulings: [], summary: "empty" }, ["D-1"]),
    ).toThrow(/missing ruling for disagreement id 'D-1'/u);

    // Integrity judge claim_rulings optional vs required
    const ijWithoutClaims = validateIntegrityJudgeOutput({
      verdict: "PASS",
      rulings: [
        { flag_id: "T-1", ruling: "KEEP", rule: "R7", category: "Test Coverage", reason: "Good", alternative: null },
      ],
    });
    expect("claim_rulings" in ijWithoutClaims).toBe(false);
    expect(ijWithoutClaims.rulings[0]!.category).toBe("test-coverage");
    expect(() =>
      validateIntegrityJudgeOutput(
        {
          verdict: "PASS",
          rulings: [
            { flag_id: "T-1", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Good", alternative: null },
          ],
        },
        { requireClaimRulings: true },
      ),
    ).toThrow(/missing required property 'claim_rulings'/u);

    // Builder reply rejects non-array reviewFindings and unexpected IDs when findings are empty
    expect(() => validateBuilderReply({ responses: [] }, null as never)).toThrow(BuilderReplyValidationError);
    expect(() =>
      validateBuilderReply({ responses: [{ finding_id: "GHOST", action: "fix", reason: "" }] }, []),
    ).toThrow(/is not in review findings/u);
  });

  test("multi-error reporting preserves cross-field diagnostics alongside field errors for repair turns", () => {
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);

    // Reviewer APPROVE with blocker whose line is invalid must report BOTH line error AND verdict error.
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "APPROVE",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [
          {
            id: "B1",
            severity: "blocker",
            category: "general",
            file: "src/app.ts",
            line: "12",
            summary: "Bad state transition",
            claim_challenged: null,
          },
        ],
      }),
    ).toThrow(/findings\[0\]\.line must be a positive integer or null.*verdict must be 'CHANGES' when any finding has severity 'blocker'/u);

    // Integrity PASS with REVERT whose category is invalid must report BOTH category error AND verdict error (without false missing-flag error).
    let integrityErr: Error | undefined;
    try {
      validateIntegrityJudgeOutput(
        {
          verdict: "PASS",
          rulings: [
            {
              flag_id: "T-11111111",
              ruling: "REVERT",
              rule: "R4",
              category: "!!!",
              reason: "Weakened test",
              alternative: "Restore exact assertion",
            },
          ],
        },
        { expectedFlagIds: ["T-11111111"] },
      );
    } catch (err) {
      integrityErr = err as Error;
    }
    expect(integrityErr).toBeInstanceOf(CheckerOutputValidationError);
    expect(integrityErr!.message).toContain("rulings[0].category");
    expect(integrityErr!.message).toContain("verdict must be 'CHANGES' when any ruling is 'REPLACE' or 'REVERT'");
    expect(integrityErr!.message).not.toContain("missing rulings");

    // Builder reply declining a blocker with non-string reason must report BOTH reason type error AND blocker-decline error.
    expect(() =>
      validateBuilderReply(
        {
          responses: [{ finding_id: "B1", action: "decline", reason: 123 }],
        },
        [
          {
            id: "B1",
            severity: "blocker",
            category: "general",
            file: "src/app.ts",
            line: 12,
            summary: "Bug",
            claim_challenged: null,
          },
        ],
      ),
    ).toThrow(/responses\[0\]\.reason must be a string.*blocker finding 'B1' cannot be declined/u);

    // Malformed element at index 0 must NOT shift diagnostic indices for subsequent elements.
    expect(() =>
      validateBuilderReply(
        {
          responses: [null, { finding_id: "B1", action: "dispute", reason: "   " }],
        },
        [
          {
            id: "B1",
            severity: "blocker",
            category: "general",
            file: "src/app.ts",
            line: 12,
            summary: "Bug",
            claim_challenged: null,
          },
        ],
      ),
    ).toThrow(/responses\[0\] must be a JSON object.*responses\[1\]\.reason must be a non-empty string/u);

    expect(() =>
      validateIntegrityJudgeOutput({
        verdict: "CHANGES",
        rulings: [
          null,
          {
            flag_id: "T-2",
            ruling: "REPLACE",
            rule: "R2",
            category: "test-coverage",
            reason: "Too loose",
            alternative: null,
          },
        ],
      }),
    ).toThrow(/rulings\[0\] must be a JSON object.*rulings\[1\]\.alternative must be a non-empty string/u);

    expect(() =>
      validateKeyOracleArbitrationOutput(
        {
          rulings: [null, { id: "D-WRONG", choice: "pick_a", reason: "ok" }],
          summary: "done",
        },
        ["D-1"],
      ),
    ).toThrow(/rulings\[0\] must be a JSON object.*rulings\[1\]\.id 'D-WRONG' is not in the expected disagreement ID set/u);
  });
});
