import type { ModelFamily } from "./lock.ts";

export interface OracleSpec {
  readonly id: string;
  readonly family: ModelFamily;
  readonly provider: string;
  readonly model: string;
  readonly oracleSha256: string;
  readonly runnerCommand: ReadonlyArray<string>;
}

export interface GradeRequest {
  readonly runId: string;
  readonly repoRoot: string;
  readonly baseCommitSha: string;
  readonly headCommitSha: string;
  readonly requestSha256: string;
  readonly keyPath?: string;
  readonly keySha256?: string;
  readonly oracles: ReadonlyArray<OracleSpec>;
  readonly trackedFiles: ReadonlyArray<string>;
  readonly attempt: number;
}

export interface GradeFailure {
  readonly ruleId: string;
  readonly summary?: string;
}

export interface GradeResult {
  readonly accepted: boolean;
  readonly headCommitSha: string;
  readonly keySha256: string;
  readonly casesSha256: string;
  readonly failedRuleIds: ReadonlyArray<string>;
  readonly failures?: ReadonlyArray<GradeFailure>;
  readonly canaryLeaked: boolean;
  readonly backend: "local" | "ci" | "remote";
  readonly receiptPath?: string;
  readonly gradedAt: string;
}

export interface Grader {
  readonly name: string;
  readonly backend: "local" | "ci" | "remote";
  grade(request: GradeRequest): Promise<GradeResult>;
}

export function assertCommitLockedGradeResult(request: GradeRequest, result: GradeResult): void {
  if (result.headCommitSha !== request.headCommitSha) {
    throw new Error(
      `Grade result commit mismatch: expected '${request.headCommitSha}', got '${result.headCommitSha}'.`,
    );
  }
  if (result.accepted && result.canaryLeaked) {
    throw new Error("Grade result cannot be accepted when canaryLeaked is true.");
  }
  if (result.accepted && result.failedRuleIds.length > 0) {
    throw new Error(
      `Grade result cannot be accepted with failed rules: ${result.failedRuleIds.join(", ")}.`,
    );
  }
}
