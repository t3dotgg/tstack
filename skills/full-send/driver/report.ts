import { formatDecisionMadeForYou } from "./arbiter.ts";
import {
  type ArbiterRulingRecord,
  type CiCheckRunRecord,
  type CorrectionLoopRecord,
  type GradeRunRecord,
  type IntegrityRunRecord,
  type KeyStageRecord,
  type MergeRecord,
  type PipelineMode,
  type ProofRunRecord,
  type PullRequestRecord,
  type RecordedDecisionRecord,
  replayJournal,
  type ReplayedRunState,
  resolveRunPaths,
  resolveStateDir,
  type RunStatus,
  type RunStoppedRecord,
  sha256Bytes,
  type SweepRunRecord,
} from "./journal.ts";
import { OWNER_DECISION_SCOPE_NOTE } from "./pr.ts";
import { formatPrecedentCitation } from "./schemas.ts";

export interface ReportDecisionItem {
  readonly round: number;
  readonly headSha: string;
  readonly findingId: string;
  readonly findingKey: string;
  readonly decision: string;
  readonly precedent: string;
  readonly reversible: true;
  readonly agreesWith: "builder" | "reviewer";
  readonly agreeingFamilies: readonly [string, string];
  readonly arbiterModel: string;
  readonly reason: string;
  readonly formatted: string;
}

export interface ReportBuildSummary {
  readonly headSha: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly completedSeq: number;
  readonly completedAt: string;
}

export interface JournalRunReport {
  readonly runId: string;
  readonly runDir?: string;
  readonly status: RunStatus;
  readonly pipelineMode: PipelineMode;
  readonly currentStage: string;
  readonly completedStages: ReadonlyArray<string>;
  readonly repoSlug?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly request: {
    readonly sha256?: string;
    readonly bytesLength?: number;
    readonly issueNumber?: number;
    readonly issueUrl?: string;
  };
  readonly preflight: {
    readonly bunPath?: string;
    readonly lockPath?: string;
    readonly lockSha256?: string;
    readonly tokenSid?: string;
    readonly tokenExpiresAt?: string;
  };
  readonly warnings: ReadonlyArray<string>;
  readonly stop?: RunStoppedRecord;
  readonly stages: {
    readonly key?: KeyStageRecord;
    readonly build?: ReportBuildSummary;
    readonly proofs: ReadonlyArray<ProofRunRecord>;
    readonly grades: ReadonlyArray<GradeRunRecord>;
    readonly sweeps: ReadonlyArray<SweepRunRecord>;
    readonly integrityRuns: ReadonlyArray<IntegrityRunRecord>;
    readonly review: {
      readonly roundsUsed: number;
      readonly maxRounds?: number;
      readonly approved: boolean;
      readonly approvedRound?: number;
      readonly approvedHeadSha?: string;
      readonly clearedBySettledDismissals?: boolean;
      readonly stoppedReason?: string;
    };
    readonly arbiterRulings: ReadonlyArray<ArbiterRulingRecord>;
    readonly pr?: PullRequestRecord;
    readonly ciChecks: ReadonlyArray<CiCheckRunRecord>;
    readonly merge?: MergeRecord;
    readonly correctionLoop?: CorrectionLoopRecord;
  };
  readonly decisionsMadeForYou: ReadonlyArray<ReportDecisionItem>;
  readonly scopeNote: typeof OWNER_DECISION_SCOPE_NOTE;
  readonly createdAt?: string;
  readonly completedAt?: string;
  readonly lastSeq: number;
}

function toReportDecisionItem(dec: RecordedDecisionRecord): ReportDecisionItem {
  return {
    round: dec.round,
    headSha: dec.headSha,
    findingId: dec.findingId,
    findingKey: dec.findingKey,
    decision: dec.decision,
    precedent: formatPrecedentCitation(dec.precedentCited),
    reversible: true,
    agreesWith: dec.agreesWith,
    agreeingFamilies: dec.agreeingFamilies,
    arbiterModel: dec.arbiterModel,
    reason: dec.reason,
    formatted: formatDecisionMadeForYou(dec),
  };
}

/**
 * Reconstructs the complete run report strictly from the persisted journal state
 * (`ReplayedRunState`), never from builder free-text.
 */
export function buildRunReportFromState(
  state: ReplayedRunState,
  runDir?: string,
): JournalRunReport {
  const reviewLoop = state.reviewLoop;
  const completedRounds = reviewLoop?.rounds.filter((r) => r.status === "completed").length ?? 0;

  return {
    runId: state.runId,
    ...(runDir ? { runDir } : {}),
    status: state.status,
    pipelineMode: state.pipelineMode,
    currentStage: state.currentStage,
    completedStages: [...state.completedStages],
    ...(state.repoSlug ? { repoSlug: state.repoSlug } : {}),
    ...(state.baseSha ? { baseSha: state.baseSha } : {}),
    ...(state.headSha ? { headSha: state.headSha } : {}),
    ...(state.branch ? { branch: state.branch } : {}),
    ...(state.baseBranch ? { baseBranch: state.baseBranch } : {}),
    request: {
      ...(state.requestSha256 ? { sha256: state.requestSha256 } : {}),
      ...(state.requestBytesLength !== undefined ? { bytesLength: state.requestBytesLength } : {}),
      ...(state.issue?.number !== undefined ? { issueNumber: state.issue.number } : {}),
      ...(state.issue?.url ? { issueUrl: state.issue.url } : {}),
    },
    preflight: {
      ...(state.bunPath ? { bunPath: state.bunPath } : {}),
      ...(state.lockPath ? { lockPath: state.lockPath } : {}),
      ...(state.lockSha256 ? { lockSha256: state.lockSha256 } : {}),
      ...(state.tokenSid ? { tokenSid: state.tokenSid } : {}),
      ...(state.tokenExpiresAt ? { tokenExpiresAt: state.tokenExpiresAt } : {}),
    },
    warnings: [...state.warnings],
    ...(state.runStopped && state.status !== "completed" ? { stop: state.runStopped } : {}),
    stages: {
      ...(state.keyStage ? { key: state.keyStage } : {}),
      ...(state.build
        ? {
            build: {
              headSha: state.build.headSha,
              branch: state.build.branch,
              ...(state.build.baseBranch ? { baseBranch: state.build.baseBranch } : {}),
              ...(state.build.threadId ? { threadId: state.build.threadId } : {}),
              ...(state.build.threadRunId ? { threadRunId: state.build.threadRunId } : {}),
              completedSeq: state.build.completedSeq,
              completedAt: state.build.completedAt,
            },
          }
        : {}),
      proofs: [...state.proofs],
      grades: [...state.grades],
      sweeps: [...state.sweeps],
      integrityRuns: [...state.integrityRuns],
      review: {
        roundsUsed: completedRounds,
        ...(reviewLoop?.maxRounds !== undefined ? { maxRounds: reviewLoop.maxRounds } : {}),
        approved: Boolean(reviewLoop?.approved),
        ...(reviewLoop?.approved ? { approvedRound: reviewLoop.approved.round } : {}),
        ...(reviewLoop?.approved ? { approvedHeadSha: reviewLoop.approved.headSha } : {}),
        ...(reviewLoop?.approved?.clearedBySettledDismissals
          ? { clearedBySettledDismissals: true }
          : {}),
        ...(reviewLoop?.stopped ? { stoppedReason: reviewLoop.stopped.reason } : {}),
      },
      arbiterRulings: [...state.arbiterRulings],
      ...(state.pr ? { pr: state.pr } : {}),
      ciChecks: [...state.ciChecks],
      ...(state.merge ? { merge: state.merge } : {}),
      ...(state.correctionLoop ? { correctionLoop: state.correctionLoop } : {}),
    },
    decisionsMadeForYou: state.decisionsMade.map(toReportDecisionItem),
    scopeNote: OWNER_DECISION_SCOPE_NOTE,
    ...(state.createdAt ? { createdAt: state.createdAt } : {}),
    ...(state.completedAt ? { completedAt: state.completedAt } : {}),
    lastSeq: state.lastSeq,
  };
}

export function buildRunReport(
  runId: string,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): JournalRunReport {
  const resolvedStateDir = resolveStateDir(stateDir, env);
  const runPaths = resolveRunPaths(resolvedStateDir, runId);
  const replay = replayJournal(runPaths.journalPath);
  return buildRunReportFromState(replay.state, runPaths.runDir);
}

export function formatRunReportMarkdown(report: JournalRunReport): string {
  const lines: string[] = [
    `# Full-Send Run Report: \`${report.runId}\``,
    "",
    `- **Status:** \`${report.status}\` (mode: \`${report.pipelineMode}\`, stage: \`${report.currentStage}\`)`,
    `- **Repository:** ${report.repoSlug ?? "unknown"}`,
    `- **Request Issue:** ${report.request.issueUrl ?? "not filed"}`,
    `- **Request SHA-256:** \`${report.request.sha256 ?? "unknown"}\``,
    `- **Base SHA:** \`${report.baseSha ?? "unknown"}\``,
    `- **Head SHA:** \`${report.headSha ?? "none"}\``,
  ];

  if (report.branch) {
    lines.push(`- **Branch:** \`${report.branch}\`${report.baseBranch ? ` -> \`${report.baseBranch}\`` : ""}`);
  }
  if (report.stages.pr) {
    lines.push(`- **Pull Request:** ${report.stages.pr.url} (#${report.stages.pr.number})`);
  } else if (report.stop?.prUrl) {
    lines.push(`- **Pull Request (Open):** ${report.stop.prUrl}`);
  }
  if (report.stages.merge) {
    const isExternal = report.stages.merge.externalMerge === true || report.stages.merge.method === "external";
    lines.push(
      isExternal
        ? `- **Merge Commit:** \`${report.stages.merge.mergeCommitSha}\` (observed externally on GitHub)`
        : `- **Merge Commit:** \`${report.stages.merge.mergeCommitSha}\` (method: \`${report.stages.merge.method}\`${report.stages.merge.alreadyMerged ? ", already merged on resume" : ""})`,
    );
  }
  if (report.preflight.tokenExpiresAt) {
    lines.push(`- **T3 Token Expires At:** \`${report.preflight.tokenExpiresAt}\``);
  }

  if (report.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const warning of report.warnings) {
      lines.push(`- ${warning}`);
    }
  }

  if (report.stop) {
    lines.push("", "## Stopped — Owner Action Required", "");
    lines.push(`- **Stop Reason:** \`${report.stop.stopReason}\``);
    lines.push(`- **Stage:** \`${report.stop.stage}\``);
    if (report.stop.threadId) {
      lines.push(`- **Thread ID:** \`${report.stop.threadId}\``);
    }
    if (report.stop.pendingRequestCount !== undefined) {
      lines.push(`- **Pending Requests:** ${report.stop.pendingRequestCount}`);
    }
    if (report.stop.pendingRequests && report.stop.pendingRequests.length > 0) {
      for (const req of report.stop.pendingRequests) {
        const label = [req.kind, req.id ? `#${req.id}` : undefined].filter(Boolean).join(" ");
        const desc = [req.title, req.detail].filter(Boolean).join(": ");
        lines.push(`- **Pending Request Detail:** [${label}]${desc ? ` ${desc}` : ""}`);
      }
    }
    if (report.stop.prUrl) {
      lines.push(`- **Open PR:** ${report.stop.prUrl}`);
    }
    if (report.stop.drawSeed) {
      lines.push(`- **Draw Seed:** \`${report.stop.drawSeed}\``);
    }
    if (report.stop.disagreementIds && report.stop.disagreementIds.length > 0) {
      lines.push(`- **Disagreement IDs:** ${report.stop.disagreementIds.map((id) => `\`${id}\``).join(", ")}`);
    }
    if (report.stop.pendingHarnessCheckers && report.stop.pendingHarnessCheckers.length > 0) {
      lines.push(
        `- **Pending Harness Checkers:** ${report.stop.pendingHarnessCheckers.map((id) => `\`${id}\``).join(", ")}`,
      );
    }
    if (report.stop.logPath) {
      lines.push(`- **Log Path:** \`${report.stop.logPath}\``);
    }
    if (report.stop.error) {
      lines.push(`- **Error:** ${report.stop.error}`);
    }
    lines.push(`- **Question:** ${report.stop.question}`);
  }

  lines.push("", "## Stage Ledger", "");
  lines.push(`- **Completed Stages:** ${report.completedStages.join(", ") || "none"}`);

  if (report.stages.key) {
    const k = report.stages.key;
    lines.push(
      `- **Answer Key:** \`${k.decision}\` (A: ${k.keyWriterA.model}/${k.keyWriterA.family}=${k.keyWriterA.status}, B: ${k.keyWriterB.model}/${k.keyWriterB.family}=${k.keyWriterB.status})`,
    );
  }
  if (report.stages.build) {
    const b = report.stages.build;
    lines.push(
      `- **Build:** head \`${b.headSha.slice(0, 12)}\` on branch \`${b.branch}\`${b.threadId ? ` (thread \`${b.threadId}\`)` : ""}`,
    );
  }
  const latestProof = report.stages.proofs.at(-1);
  if (latestProof) {
    lines.push(
      `- **Proof:** ${latestProof.passed ? "PASS" : "FAIL"} (${report.stages.proofs.length} run(s); latest on \`${latestProof.headSha.slice(0, 12)}\`: ${latestProof.summary})`,
    );
  }
  const latestGrade = report.stages.grades.at(-1);
  if (latestGrade) {
    const gradeDetail =
      latestGrade.status === "skipped_no_contract"
        ? "skipped (two independent cross-family no_contract verdicts)"
        : `${latestGrade.status} (backend=${latestGrade.backend ?? "local"}, failed_rules=${latestGrade.failedRuleIds.join(", ") || "none"}, canary_leaked=${latestGrade.canaryLeaked ? "yes" : "no"})`;
    lines.push(`- **Grade:** ${gradeDetail}`);
  }
  const latestSweep = report.stages.sweeps.at(-1);
  if (latestSweep) {
    lines.push(`- **Sweep:** ${latestSweep.status} (${latestSweep.reason})`);
  }
  const latestIntegrity = report.stages.integrityRuns.at(-1);
  if (latestIntegrity) {
    lines.push(
      `- **Integrity:** ${latestIntegrity.status} (flags=${latestIntegrity.flags.length}${latestIntegrity.judgeModel ? `, judge=${latestIntegrity.judgeModel}` : ""})`,
    );
  }
  if (report.stages.review.roundsUsed > 0 || report.stages.review.approved || report.stages.review.stoppedReason) {
    const r = report.stages.review;
    lines.push(
      `- **Review:** ${r.approved ? "APPROVED" : r.stoppedReason ? `STOPPED (${r.stoppedReason})` : "IN PROGRESS"} (rounds: ${r.roundsUsed}${r.maxRounds ? `/${r.maxRounds}` : ""}${r.clearedBySettledDismissals ? ", cleared by settled dismissals" : ""})`,
    );
  }
  if (report.stages.arbiterRulings.length > 0) {
    lines.push(
      `- **Arbiter Rulings:** ${report.stages.arbiterRulings.length} (${report.stages.arbiterRulings.map((a) => `${a.findingId}:${a.outcome}`).join(", ")})`,
    );
  }
  const latestCi = report.stages.ciChecks.at(-1);
  if (latestCi) {
    lines.push(
      `- **CI Checks:** ${latestCi.status.toUpperCase()} (${report.stages.ciChecks.length} check cycle(s); ${latestCi.summary})`,
    );
  }
  if (report.stages.merge) {
    const isExternal = report.stages.merge.externalMerge === true || report.stages.merge.method === "external";
    lines.push(
      isExternal
        ? `- **Merge:** MERGED externally (observed on GitHub, not dispatched via \`gate merge\`) (\`${report.stages.merge.mergeCommitSha}\`)`
        : `- **Merge:** MERGED via \`gate merge --method ${report.stages.merge.method}\` (\`${report.stages.merge.mergeCommitSha}\`)`,
    );
  }
  if (report.stages.correctionLoop) {
    const cl = report.stages.correctionLoop;
    const prUrls = cl.results
      .flatMap((r) => [r.pr_url, r.bstack_pr_url])
      .filter((u): u is string => Boolean(u));
    lines.push(
      `- **Correction Loop:** ${cl.status} (candidates=${cl.candidates.length}, scanned_prior_runs=${cl.scannedPriorRuns}${prUrls.length > 0 ? `, prs=${prUrls.join(", ")}` : ""}${cl.error ? `, error=${cl.error}` : ""})`,
    );
  }

  if (report.stages.correctionLoop && report.stages.correctionLoop.candidates.length > 0) {
    const cl = report.stages.correctionLoop;
    lines.push("", "## Correction Loop", "");
    if (cl.summary) {
      lines.push(cl.summary, "");
    }
    if (cl.error) {
      lines.push(`- **Error:** ${cl.error}`);
    }
    for (const c of cl.candidates) {
      const result = cl.results.find((r) => r.candidate_key === c.key);
      const prParts = [
        result?.pr_url ? `project PR: ${result.pr_url}` : undefined,
        result?.bstack_pr_url ? `b-stack PR: ${result.bstack_pr_url}` : undefined,
      ].filter(Boolean);
      const outcomeText = result
        ? ` -> \`${result.action}\` (scope: \`${result.scope}\`${result.rule_id ? `, rule: \`${result.rule_id}\`` : ""}${prParts.length > 0 ? `, ${prParts.join(", ")}` : ""}): ${result.reason}`
        : "";
      lines.push(
        `- \`${c.key}\` (${c.trigger}, count=${c.count}, runs=${c.runIds.join(", ")})${outcomeText}`,
      );
    }
    if (cl.dedupedKeys.length > 0) {
      lines.push(`- **Deduped against prior runs:** ${cl.dedupedKeys.map((k) => `\`${k}\``).join(", ")}`);
    }
    if (cl.cappedKeys.length > 0) {
      lines.push(`- **Deferred by per-run cap:** ${cl.cappedKeys.map((k) => `\`${k}\``).join(", ")}`);
    }
  }

  lines.push("", "## Decisions made for you", "");
  if (report.decisionsMadeForYou.length === 0) {
    lines.push("None.");
  } else {
    for (const dec of report.decisionsMadeForYou) {
      lines.push(`- ${dec.formatted}`);
    }
  }

  lines.push("", `_${report.scopeNote}_`);
  return `${lines.join("\n")}\n`;
}

export function hashRunReport(report: JournalRunReport): string {
  return sha256Bytes(Buffer.from(formatRunReportMarkdown(report), "utf8"));
}
