/**
 * Reducer table for post-merge correction-loop journal events.
 */

import { isRecord, omitUndefined, readEnum, readInt, readNumber, readString, readStringArray } from "../codec.ts";
import type {
  CorrectionCandidate,
  CorrectionCandidateResult,
  CorrectionEvidenceItem,
} from "../journal_events.ts";
import type { EventReducerTable } from "./types.ts";

export type CorrectionEventType =
  | "correction_candidates_detected"
  | "correction_loop_recorded";

const TRIGGERS = ["integrity_revert", "repeated_category"] as const;
const EVIDENCE_SOURCES = ["integrity_revert", "integrity", "review"] as const;
const SEVERITIES = ["blocker", "should", "nit"] as const;
const ACTIONS = ["pr_opened", "already_covered", "listed_only", "skipped"] as const;
const SCOPES = ["project", "universal", "both", "none"] as const;
const RECORDED_STATUSES = ["skipped_no_candidates", "routed", "failed"] as const;

function parseEvidenceItem(raw: unknown): CorrectionEvidenceItem | undefined {
  if (!isRecord(raw)) return undefined;
  const runId = readString(raw.runId);
  const source = readEnum(raw.source, EVIDENCE_SOURCES);
  const category = readString(raw.category);
  const summary = readString(raw.summary);
  if (!runId || !source || !category || summary === undefined) return undefined;
  return omitUndefined({
    runId,
    prNumber: readInt(raw.prNumber, 1),
    source,
    category,
    summary,
    headSha: readString(raw.headSha),
    findingId: readString(raw.findingId),
    flagId: readString(raw.flagId),
    rule: readString(raw.rule),
    severity: readEnum(raw.severity, SEVERITIES),
    file: readString(raw.file),
    line: raw.line === null ? null : readNumber(raw.line),
  });
}

function parseCandidate(raw: unknown): CorrectionCandidate | undefined {
  if (!isRecord(raw)) return undefined;
  const key = readString(raw.key);
  const trigger = readEnum(raw.trigger, TRIGGERS);
  const category = readString(raw.category);
  const count = readInt(raw.count, 1);
  if (!key || !trigger || !category || count === undefined) return undefined;
  const runIds = readStringArray(raw.runIds) ?? [];
  const prNumbers = Array.isArray(raw.prNumbers)
    ? raw.prNumbers.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1)
    : [];
  const evidence = Array.isArray(raw.evidence)
    ? raw.evidence.map(parseEvidenceItem).filter((e): e is CorrectionEvidenceItem => e !== undefined)
    : [];
  return { key, trigger, category, count, runIds, prNumbers, evidence };
}

function parseCandidateResult(raw: unknown): CorrectionCandidateResult | undefined {
  if (!isRecord(raw)) return undefined;
  const candidate_key = readString(raw.candidate_key);
  const action = readEnum(raw.action, ACTIONS);
  const scope = readEnum(raw.scope, SCOPES);
  const reason = readString(raw.reason);
  if (!candidate_key || !action || !scope || !reason) return undefined;
  return {
    candidate_key,
    action,
    scope,
    rule_id: raw.rule_id === null ? null : (readString(raw.rule_id) ?? null),
    pr_url: raw.pr_url === null ? null : (readString(raw.pr_url) ?? null),
    bstack_pr_url: raw.bstack_pr_url === null ? null : (readString(raw.bstack_pr_url) ?? null),
    reason,
  };
}

export const CORRECTION_REDUCERS: EventReducerTable<CorrectionEventType> = {
  correction_candidates_detected(ctx, entry, p) {
    const candidates = Array.isArray(p.candidates)
      ? p.candidates.map(parseCandidate).filter((c): c is CorrectionCandidate => c !== undefined)
      : [];
    const scannedPriorRuns = readInt(p.scannedPriorRuns, 0) ?? 0;
    ctx.correctionLoop = omitUndefined({
      status: "detected" as const,
      candidates,
      results: ctx.correctionLoop?.results ?? [],
      dedupedKeys: readStringArray(p.dedupedKeys) ?? [],
      cappedKeys: readStringArray(p.cappedKeys) ?? [],
      scannedPriorRuns,
      detectedSeq: entry.seq,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
  },

  correction_loop_recorded(ctx, entry, p) {
    const status = readEnum(p.status, RECORDED_STATUSES);
    if (!status) return;
    const candidates = Array.isArray(p.candidates)
      ? p.candidates.map(parseCandidate).filter((c): c is CorrectionCandidate => c !== undefined)
      : (ctx.correctionLoop?.candidates ?? []);
    const results = Array.isArray(p.results)
      ? p.results.map(parseCandidateResult).filter((r): r is CorrectionCandidateResult => r !== undefined)
      : [];
    const scannedPriorRuns = readInt(p.scannedPriorRuns, 0) ?? ctx.correctionLoop?.scannedPriorRuns ?? 0;
    ctx.correctionLoop = omitUndefined({
      status,
      candidates,
      results,
      dedupedKeys: readStringArray(p.dedupedKeys) ?? ctx.correctionLoop?.dedupedKeys ?? [],
      cappedKeys: readStringArray(p.cappedKeys) ?? ctx.correctionLoop?.cappedKeys ?? [],
      scannedPriorRuns,
      summary: readString(p.summary),
      error: readString(p.error),
      threadId: readString(p.threadId),
      threadRunId: readString(p.threadRunId),
      skillPath: readString(p.skillPath),
      bstackRepoRoot: readString(p.bstackRepoRoot),
      detectedSeq: ctx.correctionLoop?.detectedSeq,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
  },
};
