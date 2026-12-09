import { describe, expect, test } from "bun:test";

import {
  encodeRequireRulesArg,
  
  
  
  
  CheckerOutputValidationError,
  
  
  
  
  
  
  
  
  
  
  
  
  
  validateBuilderReply,
  validateCheckerOutput,
  
  validateIntegrityJudgeOutput,
  
  validateKeyOracleArbitrationOutput,
  
  
} from "./schemas.ts";

describe("Step 8: unified output schemas byte-for-byte snapshot & validator parity", () => {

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

test("encodeRequireRulesArg passes rules whose text contains commas as a JSON array", () => {
  expect([
    encodeRequireRulesArg(["R1", "R2"]),
    JSON.parse(encodeRequireRulesArg(["R1_OPEN: With no workspace yet, dev opens it", "R2"])),
  ]).toEqual(["R1,R2", ["R1_OPEN: With no workspace yet, dev opens it", "R2"]]);
});
