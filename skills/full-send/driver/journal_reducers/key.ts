/**
 * Reducer table for key, build, proof, grade, sweep, and integrity journal events.
 */

import {
  isRecord,
  omitUndefined,
  readBool,
  readEnum,
  readInt,
  readNonEmpty,
  readNonEmptyTrimmedStringArray,
  readNumber,
  readString,
  readStringArray,
  readTrimmed,
} from "../codec.ts";
import type { IntegrityRulingEntry } from "../journal_events.ts";
import {
  INTEGRITY_RULES,
  type IntegrityClaimRuling,
  type IntegrityClaimStatus,
  type IntegrityRule,
  normalizeCategorySlug,
} from "../schemas.ts";
import {
  type EventReducerTable,
  parseKeyWriterSummary,
  parseLockedKeySpec,
  parseOracleResolutionMap,
  parseStoredRunnerDescriptor,
} from "./types.ts";

export type KeyAndCheckEventType =
  | "key_stage_decided"
  | "oracle_disagreements_resolved"
  | "build_completed"
  | "proof_recorded"
  | "grade_plan_recorded"
  | "grade_draw_pinned"
  | "grade_recorded"
  | "sweep_recorded"
  | "integrity_recorded";

const KEY_DECISIONS = [
  "skipped_no_contract",
  "contract_required",
  "key_writer_disagreement",
  "key_spec_ambiguous",
  "key_oracle_protocol_failed",
  "key_oracle_ambiguous",
] as const;

const GRADE_MODES = ["oracle-grade", "old-code-grade"] as const;
const VALID_INTEGRITY_RULES = new Set<string>(INTEGRITY_RULES);

function readCopyMatches(
  raw: unknown,
): ReadonlyArray<{ candidate: string; oracle: string; exactRun: number; normRun: number }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((m) => {
    if (!isRecord(m)) return [];
    const candidate = readString(m.candidate);
    const oracle = readString(m.oracle);
    if (candidate === undefined || oracle === undefined) return [];
    return [{ candidate, oracle, exactRun: readNumber(m.exactRun) ?? 0, normRun: readNumber(m.normRun) ?? 0 }];
  });
}

export const KEY_AND_CHECK_REDUCERS: EventReducerTable<KeyAndCheckEventType> = {
  key_stage_decided(ctx, entry, p) {
    const decision = readEnum(p.decision, KEY_DECISIONS);
    const baseSha = readString(p.baseSha);
    const requestSha256 = readString(p.requestSha256);
    const writerA = parseKeyWriterSummary(p.keyWriterA, "key_writer_a");
    const writerB = parseKeyWriterSummary(p.keyWriterB, "key_writer_b");
    if (!decision || baseSha === undefined || requestSha256 === undefined || !writerA || !writerB) return;

    const lockedSpec = parseLockedKeySpec(p.lockedSpec);
    ctx.keyStage = omitUndefined({
      decision,
      baseSha,
      requestSha256,
      keyWriterA: writerA,
      keyWriterB: writerB,
      lockedSpec,
      skipReason: readTrimmed(p.skipReason),
      arbitrated: p.arbitrated === true ? true : undefined,
      ambiguityReason: readTrimmed(p.ambiguityReason),
      decidedSeq: entry.seq,
      decidedAt: entry.ts,
    });
    if (lockedSpec?.resolutionsPath) {
      ctx.oracleResolutionsPath = lockedSpec.resolutionsPath;
    }
    if (lockedSpec?.oracleResolutions) {
      Object.assign(ctx.oracleDisagreementResolutions, lockedSpec.oracleResolutions);
    }
  },

  oracle_disagreements_resolved(ctx, _entry, p) {
    const parsedResolutions = parseOracleResolutionMap(p.resolutions);
    if (parsedResolutions) {
      Object.assign(ctx.oracleDisagreementResolutions, parsedResolutions);
    }
    const resolutionsPath = readTrimmed(p.resolutionsPath);
    if (resolutionsPath) {
      ctx.oracleResolutionsPath = resolutionsPath;
    }
    if (p.phase === "grade") {
      const headSha = readTrimmed(p.headSha);
      const attempt = readNumber(p.attempt);
      const drawSeed = readTrimmed(p.drawSeed);
      if (headSha && attempt !== undefined && drawSeed) {
        ctx.pinnedGradeDraws[`${headSha}:${attempt}`] = drawSeed;
      }
    }
    if (ctx.keyStage) {
      const nextOracleACmd = readTrimmed(p.oracleACommand) ?? ctx.keyStage.keyWriterA.oracleCommand;
      const nextOracleBCmd = readTrimmed(p.oracleBCommand) ?? ctx.keyStage.keyWriterB.oracleCommand;
      const nextOracleFiles =
        readNonEmptyTrimmedStringArray(p.oracleFiles) ?? ctx.keyStage.lockedSpec?.oracleFiles;
      ctx.keyStage = {
        ...ctx.keyStage,
        keyWriterA: { ...ctx.keyStage.keyWriterA, oracleCommand: nextOracleACmd },
        keyWriterB: { ...ctx.keyStage.keyWriterB, oracleCommand: nextOracleBCmd },
        ...(ctx.keyStage.lockedSpec
          ? {
              lockedSpec: {
                ...ctx.keyStage.lockedSpec,
                ...(nextOracleFiles && nextOracleFiles.length > 0 ? { oracleFiles: nextOracleFiles } : {}),
                ...(ctx.oracleResolutionsPath ? { resolutionsPath: ctx.oracleResolutionsPath } : {}),
                ...(Object.keys(ctx.oracleDisagreementResolutions).length > 0
                  ? { oracleResolutions: { ...ctx.oracleDisagreementResolutions } }
                  : {}),
              },
            }
          : {}),
      };
    }
  },

  build_completed(ctx, entry, p) {
    const headSha = readString(p.headSha);
    const branch = readString(p.branch);
    if (headSha === undefined || branch === undefined) return;
    ctx.headSha = headSha;
    ctx.branch = branch;
    const baseBranch = readNonEmpty(p.baseBranch);
    if (baseBranch) ctx.baseBranch = baseBranch;
    const gradeRunner = parseStoredRunnerDescriptor(p.gradeRunner) ?? ctx.build?.gradeRunner;
    ctx.build = omitUndefined({
      headSha,
      branch,
      baseBranch,
      threadId: readNonEmpty(p.threadId),
      threadRunId: readNonEmpty(p.threadRunId),
      worktreePath: readNonEmpty(p.worktreePath) ?? ctx.build?.worktreePath,
      claims: readStringArray(p.claims),
      gradeRunner,
      completedSeq: entry.seq,
      completedAt: entry.ts,
    });
  },

  grade_plan_recorded(ctx, entry, p) {
    const headSha = readString(p.headSha);
    const mode = readEnum(p.mode, GRADE_MODES);
    const runnerCommand = readTrimmed(p.runnerCommand);
    if (headSha === undefined || !mode || !runnerCommand) return;
    const oracleFiles = readNonEmptyTrimmedStringArray(p.oracleFiles);
    ctx.gradePlans[headSha] = omitUndefined({
      headSha,
      mode,
      runnerCommand,
      baseRunnerCommand: readTrimmed(p.baseRunnerCommand),
      inputsPath: readTrimmed(p.inputsPath),
      inputGen: readTrimmed(p.inputGen),
      oracleFiles: oracleFiles && oracleFiles.length > 0 ? oracleFiles : undefined,
      drawSeed: readTrimmed(p.drawSeed),
      resolutionsPath: readTrimmed(p.resolutionsPath),
      requiredRules: readStringArray(p.requiredRules) ?? [],
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
  },

  grade_draw_pinned(ctx, _entry, p) {
    const headSha = readTrimmed(p.headSha);
    const attempt = readInt(p.attempt, 1);
    const drawSeed = readTrimmed(p.drawSeed);
    if (headSha && attempt !== undefined && drawSeed) {
      ctx.pinnedGradeDraws[`${headSha}:${attempt}`] = drawSeed;
    }
  },

  proof_recorded(ctx, entry, p) {
    const attempt = readNumber(p.attempt);
    const headSha = readString(p.headSha);
    const passed = readBool(p.passed);
    const summary = readString(p.summary);
    if (attempt === undefined || headSha === undefined || passed === undefined || summary === undefined) return;
    ctx.headSha = headSha;
    ctx.proofs.push(
      omitUndefined({
        attempt,
        headSha,
        passed,
        commands: readStringArray(p.commands) ?? [],
        summary,
        failureReason: readString(p.failureReason),
        recordedSeq: entry.seq,
        recordedAt: entry.ts,
      }),
    );
  },

  grade_recorded(ctx, entry, p) {
    const attempt = readNumber(p.attempt);
    const headSha = readString(p.headSha);
    const status = readEnum(p.status, ["passed", "failed", "skipped_no_contract"] as const);
    if (attempt === undefined || headSha === undefined || !status) return;
    ctx.headSha = headSha;
    delete ctx.pinnedGradeDraws[`${headSha}:${attempt}`];
    ctx.grades.push(
      omitUndefined({
        attempt,
        headSha,
        status,
        backend: readEnum(p.backend, ["local", "ci", "remote"] as const),
        keySha256: readString(p.keySha256),
        casesSha256: readString(p.casesSha256),
        drawSeed: readTrimmed(p.drawSeed),
        resolutionsPath: readTrimmed(p.resolutionsPath),
        failedRuleIds: readStringArray(p.failedRuleIds) ?? [],
        canaryLeaked: readBool(p.canaryLeaked),
        receiptPath: readString(p.receiptPath),
        reason: readString(p.reason),
        copyMatches: readCopyMatches(p.copyMatches),
        recordedSeq: entry.seq,
        recordedAt: entry.ts,
      }),
    );
  },

  sweep_recorded(ctx, entry, p) {
    const attempt = readNumber(p.attempt);
    const headSha = readString(p.headSha);
    const status = readEnum(p.status, ["passed", "failed", "skipped"] as const);
    const reason = readString(p.reason);
    if (attempt === undefined || headSha === undefined || !status || reason === undefined) return;
    ctx.headSha = headSha;
    ctx.sweeps.push(
      omitUndefined({
        attempt,
        headSha,
        status,
        reason,
        contractPath: readString(p.contractPath),
        groups: readStringArray(p.groups) ?? [],
        unexplainedGroups: readStringArray(p.unexplainedGroups) ?? [],
        recordedSeq: entry.seq,
        recordedAt: entry.ts,
      }),
    );
  },

  integrity_recorded(ctx, entry, p) {
    const attempt = readNumber(p.attempt);
    const headSha = readString(p.headSha);
    const status = readEnum(p.status, ["clean", "passed", "changes_required"] as const);
    if (attempt === undefined || headSha === undefined || !status) return;

    ctx.headSha = headSha;
    const rulings: IntegrityRulingEntry[] = [];
    if (Array.isArray(p.rulings)) {
      for (const item of p.rulings) {
        if (!isRecord(item)) continue;
        const flagId = readString(item.flagId);
        const ruling = readEnum(item.ruling, ["KEEP", "REPLACE", "REVERT"] as const);
        const reason = readString(item.reason);
        if (flagId === undefined || !ruling || reason === undefined) continue;
        const rule =
          typeof item.rule === "string" && VALID_INTEGRITY_RULES.has(item.rule)
            ? (item.rule as IntegrityRule)
            : undefined;
        const cat =
          typeof item.category === "string" ? normalizeCategorySlug(item.category) || undefined : undefined;
        const originalRuling = readEnum(item.originalRuling, ["REPLACE", "REVERT"] as const);
        const alternative =
          item.alternative === null ? null : readTrimmed(item.alternative);
        rulings.push(
          omitUndefined({
            flagId,
            ruling,
            rule,
            category: cat,
            originalRuling,
            downgradedToNit: item.downgradedToNit === true ? true : undefined,
            contentHash: readTrimmed(item.contentHash),
            reason,
            alternative,
          }),
        );
        if (cat && (ruling === "REPLACE" || ruling === "REVERT" || originalRuling !== undefined)) {
          ctx.bumpCategoryCount(cat);
        }
      }
    }

    const claimRulings: IntegrityClaimRuling[] = [];
    if (Array.isArray(p.claimRulings)) {
      for (const item of p.claimRulings) {
        if (!isRecord(item)) continue;
        const claim = readString(item.claim);
        const claimStatus = readEnum(item.status, ["verified", "unverified", "contradicted"] as const);
        const reason = readString(item.reason);
        if (claim !== undefined && claimStatus && reason !== undefined) {
          claimRulings.push({ claim, status: claimStatus as IntegrityClaimStatus, reason });
        }
      }
    }

    ctx.integrityRuns.push(
      omitUndefined({
        attempt,
        headSha,
        baseSha: readTrimmed(p.baseSha),
        status,
        flags: readStringArray(p.flags) ?? [],
        rulings,
        claimRulings: claimRulings.length > 0 ? claimRulings : undefined,
        cachedFlagIds: readStringArray(p.cachedFlagIds),
        judgedFlagIds: readStringArray(p.judgedFlagIds),
        judgeModel: readString(p.judgeModel),
        recordedSeq: entry.seq,
        recordedAt: entry.ts,
      }),
    );
  },
};
