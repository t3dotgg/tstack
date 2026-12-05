/**
 * Reducer table for review, builder-reply, arbiter, category-rule, decision,
 * and review-fix journal events.
 */

import {
  isRecord,
  omitUndefined,
  readBool,
  readEnum,
  readInt,
  readNonEmpty,
  readNumber,
  readString,
  readStringArray,
} from "../codec.ts";
import type {
  ArbiterRulingOutcome,
  ArbiterRulingRecord,
  JournalEntry,
  RecordedDecisionRecord,
  ReviewFixRecord,
} from "../journal_events.ts";
import {
  type ArbiterAgreesWith,
  type ArbiterPrecedentCitation,
  type BuilderFindingResponse,
  MISSING_GENERAL_RULE_CATEGORY,
  normalizeCategorySlug,
  parseArbiterPrecedentCitation,
  type ReviewerFinding,
} from "../schemas.ts";
import {
  type EventReducerTable,
  parsePersistedReviewContext,
  parseReviewerFinding,
} from "./types.ts";

export type ReviewAndArbiterEventType =
  | "review_round_started"
  | "review_round_completed"
  | "review_loop_approved"
  | "builder_reply_requested"
  | "builder_reply_rejected"
  | "builder_reply_recorded"
  | "arbiter_ruling_recorded"
  | "category_general_rule_triggered"
  | "finding_category_downgraded"
  | "decision_recorded"
  | "fix_completed";

function expectedOutcomeForArbiterRuling(
  ruling: "uphold" | "dismiss" | "ambiguous",
  agreesWith: ArbiterAgreesWith,
  precedentEstablishesReading: boolean,
  precedentCited: ArbiterPrecedentCitation | null,
  reversible: boolean,
): ArbiterRulingOutcome | null {
  if (precedentEstablishesReading && precedentCited === null) return null;
  if (ruling === "uphold") return agreesWith === "reviewer" ? "upheld" : null;
  if (ruling === "dismiss") return agreesWith === "builder" ? "dismissed" : null;
  const hasPrecedent = precedentEstablishesReading && precedentCited !== null;
  if (hasPrecedent && reversible && agreesWith === "builder") return "decided_for_builder";
  if (hasPrecedent && reversible && agreesWith === "reviewer") return "decided_for_reviewer";
  return "stopped_ambiguous";
}

function parseArbiterRulingRecord(
  entry: JournalEntry,
  p: Readonly<Record<string, unknown>>,
): ArbiterRulingRecord | undefined {
  const round = readInt(p.round, 1);
  const finding = parseReviewerFinding(p.finding);
  const ruling = readEnum(p.ruling, ["uphold", "dismiss", "ambiguous"] as const);
  const agreesWith = readEnum(p.agreesWith, ["builder", "reviewer", "neither"] as const);
  const precedentEstablishesReading = readBool(p.precedentEstablishesReading);
  const precedentCited = parseArbiterPrecedentCitation(p.precedentCited);
  const headSha = readString(p.headSha);
  const findingId = readString(p.findingId);
  const findingKey = readString(p.findingKey);
  const builderReason = readString(p.builderReason);
  const arbiterProvider = readString(p.arbiterProvider);
  const arbiterModel = readString(p.arbiterModel);
  const arbiterFamily = readString(p.arbiterFamily);
  const builderFamily = readString(p.builderFamily);
  const reviewerFamily = readString(p.reviewerFamily);
  const briefId = readString(p.briefId);
  const briefSha256 = readString(p.briefSha256);
  const clientRequestId = readString(p.clientRequestId);
  const reversible = readBool(p.reversible);
  const decision = readString(p.decision);
  const reason = readString(p.reason);
  const outcome = readString(p.outcome);

  if (
    round === undefined ||
    !finding ||
    !ruling ||
    !agreesWith ||
    precedentEstablishesReading === undefined ||
    precedentCited === undefined ||
    headSha === undefined ||
    findingId === undefined ||
    findingId !== finding.id ||
    !findingKey?.trim() ||
    builderReason === undefined ||
    arbiterProvider === undefined ||
    arbiterModel === undefined ||
    arbiterFamily === undefined ||
    builderFamily === undefined ||
    reviewerFamily === undefined ||
    briefId === undefined ||
    briefSha256 === undefined ||
    clientRequestId === undefined ||
    reversible === undefined ||
    !decision?.trim() ||
    !reason?.trim() ||
    outcome === undefined
  ) {
    return undefined;
  }
  if (arbiterFamily === builderFamily || arbiterFamily === reviewerFamily) {
    return undefined;
  }
  const expectedOutcome = expectedOutcomeForArbiterRuling(
    ruling,
    agreesWith,
    precedentEstablishesReading,
    precedentCited,
    reversible,
  );
  if (expectedOutcome === null || outcome !== expectedOutcome) {
    return undefined;
  }
  const category =
    typeof p.category === "string" ? normalizeCategorySlug(p.category) || undefined : undefined;
  return omitUndefined({
    round,
    headSha,
    findingId,
    findingKey,
    finding,
    builderReason,
    arbiterProvider,
    arbiterModel,
    arbiterFamily,
    builderFamily,
    reviewerFamily,
    briefId,
    briefSha256,
    clientRequestId,
    ruling,
    agreesWith,
    category,
    precedentEstablishesReading,
    precedentCited,
    reversible,
    decision,
    reason,
    outcome: expectedOutcome,
    recordedSeq: entry.seq,
    recordedAt: entry.ts,
  });
}

function parseRecordedDecisionRecord(
  entry: JournalEntry,
  p: Readonly<Record<string, unknown>>,
): RecordedDecisionRecord | undefined {
  const round = readInt(p.round, 1);
  const precedentCited = parseArbiterPrecedentCitation(p.precedentCited);
  const headSha = readString(p.headSha);
  const findingId = readString(p.findingId);
  const findingKey = readString(p.findingKey);
  const decision = readString(p.decision);
  const agreesWith = readEnum(p.agreesWith, ["builder", "reviewer"] as const);
  const arbiterModel = readString(p.arbiterModel);
  const reason = readString(p.reason);
  if (
    round === undefined ||
    headSha === undefined ||
    findingId === undefined ||
    findingKey === undefined ||
    !decision?.trim() ||
    precedentCited === null ||
    precedentCited === undefined ||
    p.reversible !== true ||
    !agreesWith ||
    !Array.isArray(p.agreeingFamilies) ||
    p.agreeingFamilies.length !== 2 ||
    typeof p.agreeingFamilies[0] !== "string" ||
    typeof p.agreeingFamilies[1] !== "string" ||
    p.agreeingFamilies[0].trim().length === 0 ||
    p.agreeingFamilies[1].trim().length === 0 ||
    p.agreeingFamilies[0] === p.agreeingFamilies[1] ||
    arbiterModel === undefined ||
    reason === undefined
  ) {
    return undefined;
  }
  return {
    round,
    headSha,
    findingId,
    findingKey,
    decision,
    precedentCited,
    reversible: true,
    agreesWith,
    agreeingFamilies: [p.agreeingFamilies[0], p.agreeingFamilies[1]] as const,
    arbiterModel,
    reason,
    recordedSeq: entry.seq,
    recordedAt: entry.ts,
  };
}

export const REVIEW_AND_ARBITER_REDUCERS: EventReducerTable<ReviewAndArbiterEventType> = {
  review_round_started(ctx, entry, p) {
    const round = readInt(p.round, 1);
    if (round === undefined) return;
    const maxRounds = readInt(p.maxRounds, 1);
    if (maxRounds !== undefined) ctx.reviewMaxRounds = maxRounds;
    const hardCapRounds = readInt(p.hardCapRounds, 1);
    if (hardCapRounds !== undefined) ctx.reviewHardCapRounds = hardCapRounds;
    const rBase = readString(p.baseSha) ?? ctx.reviewBaseSha ?? ctx.baseSha ?? "";
    const rHead = readString(p.headSha) ?? ctx.reviewCurrentHeadSha ?? "";
    if (rBase) ctx.reviewBaseSha = rBase;
    if (rHead) ctx.reviewCurrentHeadSha = rHead;
    if (ctx.reviewApproved && rHead && rHead !== ctx.reviewApproved.headSha) {
      ctx.reviewApproved = undefined;
      ctx.reviewStopped = undefined;
    }
    const prev = ctx.reviewRounds.get(round);
    const reviewContext = parsePersistedReviewContext(p.reviewContext) ?? prev?.reviewContext;
    ctx.reviewRounds.set(
      round,
      omitUndefined({
        round,
        baseSha: rBase,
        headSha: rHead,
        briefId: readString(p.briefId) ?? (prev?.briefId || undefined),
        briefSha256: readString(p.briefSha256) ?? (prev?.briefSha256 || undefined),
        reviewContext,
        status: prev?.status ?? "started",
        verdict: prev?.verdict,
        findings: prev?.findings,
        builderReply: prev?.builderReply,
        fix: prev?.fix,
        startedSeq: prev?.startedSeq ?? entry.seq,
        completedSeq: prev?.completedSeq,
      }),
    );
  },

  review_round_completed(ctx, entry, p) {
    const round = readInt(p.round, 1);
    if (round === undefined) return;
    const prev = ctx.reviewRounds.get(round);
    const rBase = readString(p.baseSha) ?? prev?.baseSha ?? ctx.reviewBaseSha ?? ctx.baseSha ?? "";
    const rHead = readString(p.headSha) ?? prev?.headSha ?? ctx.reviewCurrentHeadSha ?? "";
    const verdict = readEnum(p.verdict, ["APPROVE", "CHANGES"] as const);
    const briefId = readString(p.briefId) ?? prev?.briefId;
    const briefSha256 = readString(p.briefSha256) ?? prev?.briefSha256;
    const findings = Array.isArray(p.findings)
      ? (p.findings as ReadonlyArray<unknown>)
          .map((item) => parseReviewerFinding(item))
          .filter((item): item is ReviewerFinding => item !== undefined)
      : prev?.findings;
    const preRoundTriggered = new Set(ctx.generalRuleCategories);
    if (Array.isArray(p.findings)) {
      for (const item of p.findings) {
        // Out-of-scope review findings never block, so they never count toward a category's general rule.
        if (isRecord(item) && item.in_scope !== false) ctx.bumpCategoryCount(item.category);
      }
    }
    const roundNewlyTriggered = [...ctx.generalRuleCategories].some((cat) => !preRoundTriggered.has(cat));
    if (rBase) ctx.reviewBaseSha = rBase;
    if (rHead) ctx.reviewCurrentHeadSha = rHead;
    ctx.reviewRounds.set(
      round,
      omitUndefined({
        round,
        baseSha: rBase,
        headSha: rHead,
        briefId: briefId || undefined,
        briefSha256: briefSha256 || undefined,
        reviewContext: prev?.reviewContext,
        status: "completed" as const,
        verdict,
        findings,
        pendingBuilderReply: prev?.pendingBuilderReply,
        builderReplyAttemptCount: prev?.builderReplyAttemptCount,
        builderReply: prev?.builderReply,
        fix: prev?.fix,
        startedSeq: prev?.startedSeq ?? entry.seq,
        completedSeq: entry.seq,
      }),
    );
    if (verdict === "APPROVE" && rHead && briefSha256 && !roundNewlyTriggered) {
      ctx.reviewApproved = { round, headSha: rHead, briefSha256 };
      ctx.headSha = rHead;
    }
  },

  review_loop_approved(ctx, _entry, p) {
    const round = readInt(p.round, 1);
    const headSha = readNonEmpty(p.headSha);
    const briefSha256 = readNonEmpty(p.briefSha256);
    if (round === undefined || !headSha || !briefSha256) return;
    ctx.headSha = headSha;
    ctx.reviewApproved = omitUndefined({
      round,
      headSha,
      briefSha256,
      clearedBySettledDismissals: p.clearedBySettledDismissals === true ? true : undefined,
      clearedByCategoryDowngrade: p.clearedByCategoryDowngrade === true ? true : undefined,
      downgradedFindingIds: readStringArray(p.downgradedFindingIds),
    });
  },

  arbiter_ruling_recorded(ctx, entry, p) {
    const rec = parseArbiterRulingRecord(entry, p);
    if (!rec) return;
    ctx.arbiterRulings.push(rec);
    const findingCat = normalizeCategorySlug(rec.finding.category);
    if (rec.category && rec.category !== findingCat && findingCat !== MISSING_GENERAL_RULE_CATEGORY) {
      ctx.bumpCategoryCount(rec.category);
    }
  },

  category_general_rule_triggered(ctx, _entry, p) {
    const raw = readString(p.category);
    if (raw === undefined) return;
    const slug = normalizeCategorySlug(raw);
    if (slug && slug !== MISSING_GENERAL_RULE_CATEGORY) {
      ctx.generalRuleCategories.add(slug);
    }
  },

  finding_category_downgraded(ctx, entry, p) {
    const slug = typeof p.category === "string" ? normalizeCategorySlug(p.category) : "";
    const count = readNumber(p.count);
    const findingId = readNonEmpty(p.findingId);
    const originalSeverity = readString(p.originalSeverity);
    if (!slug || count === undefined || !findingId || originalSeverity === undefined || p.downgradedSeverity !== "nit") {
      return;
    }
    ctx.generalRuleCategories.add(slug);
    ctx.downgradedFindings.push(
      omitUndefined({
        category: slug,
        count,
        stage: entry.stage,
        round: readNumber(p.round),
        attempt: readNumber(p.attempt),
        findingId,
        originalSeverity,
        downgradedSeverity: "nit" as const,
        recordedSeq: entry.seq,
        recordedAt: entry.ts,
      }),
    );
  },

  decision_recorded(ctx, entry, p) {
    const rec = parseRecordedDecisionRecord(entry, p);
    if (rec) ctx.decisionsMade.push(rec);
  },

  builder_reply_requested(ctx, _entry, p) {
    const round = readInt(p.round, 1);
    const attempt = readInt(p.attempt, 1);
    const clientRequestId = readNonEmpty(p.clientRequestId);
    if (round === undefined || attempt === undefined || !clientRequestId) return;
    const prev = ctx.reviewRounds.get(round);
    if (!prev) return;
    ctx.reviewRounds.set(round, {
      ...prev,
      pendingBuilderReply: omitUndefined({
        attempt,
        clientRequestId,
        threadId: readNonEmpty(p.threadId),
      }),
      builderReplyAttemptCount: Math.max(prev.builderReplyAttemptCount ?? 0, attempt),
    });
  },

  builder_reply_rejected(ctx, _entry, p) {
    const round = readInt(p.round, 1);
    if (round === undefined) return;
    const attempt = readInt(p.attempt, 1);
    const prev = ctx.reviewRounds.get(round);
    if (!prev) return;
    const { pendingBuilderReply: _cleared, ...rest } = prev;
    ctx.reviewRounds.set(round, {
      ...rest,
      builderReplyAttemptCount: Math.max(prev.builderReplyAttemptCount ?? 0, attempt ?? 0),
    });
  },

  builder_reply_recorded(ctx, _entry, p) {
    const round = readInt(p.round, 1);
    if (round === undefined || !Array.isArray(p.responses)) return;
    const prev = ctx.reviewRounds.get(round);
    if (!prev) return;
    const { pendingBuilderReply: _cleared, ...rest } = prev;
    ctx.reviewRounds.set(round, {
      ...rest,
      builderReply: p.responses as ReadonlyArray<BuilderFindingResponse>,
    });
  },

  fix_completed(ctx, _entry, p) {
    const round = readInt(p.round, 1);
    const previousHeadSha = readString(p.previousHeadSha);
    const newHeadSha = readString(p.newHeadSha);
    const proofPassed = readBool(p.proofPassed);
    if (round === undefined || previousHeadSha === undefined || newHeadSha === undefined || proofPassed === undefined) {
      return;
    }
    const prev = ctx.reviewRounds.get(round);
    const fix: ReviewFixRecord = omitUndefined({
      previousHeadSha,
      newHeadSha,
      proofPassed,
      failureReason: readString(p.failureReason),
      reviewContext: parsePersistedReviewContext(p.reviewContext),
    });
    if (prev) {
      ctx.reviewRounds.set(round, { ...prev, fix });
    }
    if (fix.proofPassed && fix.newHeadSha) {
      ctx.reviewCurrentHeadSha = fix.newHeadSha;
      ctx.headSha = fix.newHeadSha;
    }
  },
};
