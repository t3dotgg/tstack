/**
 * Reducer table for PR, CI wait, and merge journal events.
 */

import { isRecord, omitUndefined, readEnum, readNumber, readString, readStringArray } from "../codec.ts";
import type { CiCheckItemRecord } from "../journal_events.ts";
import type { EventReducerTable } from "./types.ts";

export type PrMergeEventType =
  | "pr_progress"
  | "pr_recorded"
  | "ci_check_recorded"
  | "merge_progress"
  | "merge_recorded";

export const PR_MERGE_REDUCERS: EventReducerTable<PrMergeEventType> = {
  pr_progress(ctx, entry, p) {
    const phase = readEnum(p.phase, ["create_dispatched", "created", "updated"] as const);
    if (!phase) return;
    ctx.prProgress = omitUndefined({
      phase,
      number: readNumber(p.number),
      url: readString(p.url),
      headSha: readString(p.headSha),
      branch: readString(p.branch),
      baseBranch: readString(p.baseBranch),
      recordedSeq: entry.seq,
    });
  },

  pr_recorded(ctx, entry, p) {
    const number = readNumber(p.number);
    const url = readString(p.url);
    const headSha = readString(p.headSha);
    const branch = readString(p.branch);
    const baseBranch = readString(p.baseBranch);
    const title = readString(p.title);
    if (
      number === undefined ||
      url === undefined ||
      headSha === undefined ||
      branch === undefined ||
      baseBranch === undefined ||
      title === undefined
    ) {
      return;
    }
    ctx.headSha = headSha;
    ctx.branch = branch;
    ctx.baseBranch = baseBranch;
    ctx.pr = {
      number,
      url,
      headSha,
      branch,
      baseBranch,
      title,
      decisionsCount: readNumber(p.decisionsCount) ?? 0,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    };
  },

  ci_check_recorded(ctx, entry, p) {
    const attempt = readNumber(p.attempt);
    const prNumber = readNumber(p.prNumber);
    const headSha = readString(p.headSha);
    const status = readEnum(p.status, ["green", "failed", "timed_out", "pending"] as const);
    const summary = readString(p.summary);
    if (
      attempt === undefined ||
      prNumber === undefined ||
      headSha === undefined ||
      status === undefined ||
      summary === undefined
    ) {
      return;
    }
    const checks: CiCheckItemRecord[] = [];
    if (Array.isArray(p.checks)) {
      for (const item of p.checks) {
        if (!isRecord(item)) continue;
        const name = readString(item.name);
        const itemStatus = readString(item.status);
        if (name === undefined || itemStatus === undefined) continue;
        checks.push(
          omitUndefined({
            name,
            status: itemStatus,
            conclusion:
              item.conclusion === null ? null : readString(item.conclusion),
            url: readString(item.url),
          }),
        );
      }
    }
    ctx.ciChecks.push({
      attempt,
      prNumber,
      headSha,
      status,
      checks,
      failingChecks: readStringArray(p.failingChecks) ?? [],
      summary,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
  },

  merge_progress(ctx, entry, p) {
    const phase = readEnum(p.phase, ["merge_dispatched", "merge_refused"] as const);
    const prNumber = readNumber(p.prNumber);
    const headSha = readString(p.headSha);
    const method = readString(p.method);
    if (!phase || prNumber === undefined || headSha === undefined || method === undefined) return;
    ctx.mergeProgress = {
      phase,
      prNumber,
      headSha,
      method,
      recordedSeq: entry.seq,
    };
  },

  merge_recorded(ctx, entry, p) {
    const prNumber = readNumber(p.prNumber);
    const prUrl = readString(p.prUrl);
    const headSha = readString(p.headSha);
    const mergeCommitSha = readString(p.mergeCommitSha);
    const method = readString(p.method);
    if (
      prNumber === undefined ||
      prUrl === undefined ||
      headSha === undefined ||
      mergeCommitSha === undefined ||
      method === undefined
    ) {
      return;
    }
    ctx.merge = omitUndefined({
      prNumber,
      prUrl,
      headSha,
      mergeCommitSha,
      method,
      alreadyMerged: p.alreadyMerged === true,
      externalMerge: p.externalMerge === true ? true : undefined,
      recordedSeq: entry.seq,
      recordedAt: entry.ts,
    });
  },
};
