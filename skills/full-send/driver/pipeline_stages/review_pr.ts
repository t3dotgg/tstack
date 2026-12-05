import { readFileSync } from "node:fs";
import { buildOwnerClarificationsSection } from "../brief.ts";
import { readTrimmed } from "../codec.ts";
import { replayJournal } from "../journal.ts";
import { buildReviewFixFeedback } from "../pipeline.ts";
import {
  assertPullRequestIdentity,
  buildPullRequestBody,
  formatPullRequestTitle,
  prMatchesIdentity,
  type PullRequestInfo,
  resolveEffectiveDiffBase,
  runIdPrMarker,
} from "../pr.ts";
import { FULL_SHA_RE } from "../schemas.ts";
import { runReviewLoop } from "../stages.ts";
import { type CycleOutcome, isReviewRoundPendingFix, type PipelineContext, type PipelineStage, ReviewFixVerificationStoppedError } from "./context.ts";

export async function runReviewForHead(
  ctx: PipelineContext,
  targetHeadSha: string,
  branch: string,
  baseBranch: string,
  currentClaims: ReadonlyArray<string> | undefined,
): Promise<CycleOutcome> {
  const { runId, opts, env, runPaths, append, checkpoint, stopCycle, ensureMcp, inStage, executeDurableFix, runVerificationCycle } = ctx;
  return inStage("review", async () => {
    const state = replayJournal(runPaths.journalPath).state;
    const reviewDiffBase = resolveEffectiveDiffBase(state.repoRoot!, baseBranch, targetHeadSha, state.baseSha!, env);
    const approved = state.reviewLoop?.approved;
    const approvedRound = approved
      ? state.reviewLoop?.rounds.find((r) => r.round === approved.round)
      : undefined;
    const approvedBaseSha = approvedRound?.baseSha ?? state.reviewLoop?.baseSha ?? state.baseSha;
    if (approved && approved.headSha === targetHeadSha && approvedBaseSha === reviewDiffBase) {
      if (!state.completedStages.includes("review")) {
        append("transition_completed", "review", `${runId}:review:completed`, {
          headSha: targetHeadSha,
          roundsUsed: approved.round,
        });
      }
      return { ok: true, headSha: targetHeadSha, claims: currentClaims };
    }

  await checkpoint("before_stage:review");
  const { client, preflight } = await ensureMcp("review");
  const lock = preflight.lock!;
  const caps = preflight.capabilities!;
  const latestProof = state.proofs.filter((p) => p.headSha === targetHeadSha).at(-1) ?? state.proofs.at(-1);
  const latestSweep = state.sweeps.filter((s) => s.headSha === targetHeadSha).at(-1) ?? state.sweeps.at(-1);
  const latestIntegrity =
    state.integrityRuns.filter((i) => i.headSha === targetHeadSha).at(-1) ?? state.integrityRuns.at(-1);
  let updatedClaims = currentClaims;

  const ownerClarifications = buildOwnerClarificationsSection(
    state.stopResumptions.flatMap((r) => (r.answer ? [r.answer] : [])),
  );
  let reviewResult: Awaited<ReturnType<typeof runReviewLoop>>;
  try {
    reviewResult = await runReviewLoop({
      runId,
      runDir: runPaths.runDir,
      requestPath: runPaths.requestPath,
      journalPath: runPaths.journalPath,
      repoRoot: state.repoRoot!,
      baseSha: reviewDiffBase,
      headSha: targetHeadSha,
      ...(reviewDiffBase !== state.baseSha ? { allowBaseShaAdvance: true } : {}),
      expectedRequestSha256: state.requestSha256!,
      lock,
      capabilities: caps,
      client,
      builderThreadId: state.build?.threadId,
      requestBuilderReply: opts.requestBuilderReply,
      enableArbiter: true,
      proofSummary: latestProof?.summary,
      sweepGroups: latestSweep?.groups,
      integrityRulings: latestIntegrity?.rulings.map((r) => `${r.flagId} ${r.ruling}: ${r.reason}`),
      getDriverRequiredFiles: () => {
        const runner = replayJournal(runPaths.journalPath).state.build?.gradeRunner;
        return runner ? [runner.entry] : [];
      },
      builderClaims: currentClaims,
      ...(ownerClarifications ? { extraInstructions: ownerClarifications } : {}),
      ...(state.extraLimits.review ? { extraMaxRounds: state.extraLimits.review } : {}),
      waitPollTimeoutMs: opts.waitPollTimeoutMs,
      noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
      wallTimeoutMs: opts.checkerWallTimeoutMs,
      now: opts.nowMsFn,
      sleep: opts.sleepMsFn,
      runtimeMode: opts.checkerRuntimeMode,
      onFix: async (fixCtx) => {
        const latestBeforeReviewFix = replayJournal(runPaths.journalPath).state;
        const roundFixCid = `fullsend:${runId}:fix:review:round-${fixCtx.round}:${fixCtx.headSha}`;
        const existingReviewPending =
          latestBeforeReviewFix.pendingFix &&
          isReviewRoundPendingFix(latestBeforeReviewFix.pendingFix) &&
          latestBeforeReviewFix.pendingFix.clientRequestId === roundFixCid
            ? latestBeforeReviewFix.pendingFix
            : undefined;
        const fixed = await executeDurableFix({
          stage: "review",
          attempt: fixCtx.round,
          headSha: fixCtx.headSha,
          branch,
          baseBranch,
          baseShaOverride: fixCtx.baseSha,
          clientRequestIdOverride: roundFixCid,
          feedback: buildReviewFixFeedback(fixCtx),
          findings: fixCtx.reviewOutput.findings,
          existingPending: existingReviewPending,
          allowUnchangedHeadReturn: true,
        });
        if (fixed.unchanged || !FULL_SHA_RE.test(fixed.newHeadSha) || fixed.newHeadSha === fixCtx.headSha) {
          return { proofPassed: false, headSha: fixCtx.headSha, failureReason: "Fix did not advance headSha." };
        }
        const recheck = await runVerificationCycle(
          fixed.newHeadSha,
          branch,
          baseBranch,
          fixed.claims ?? updatedClaims,
        );
        if (!recheck.ok) {
          // S3: Preserve the underlying verification Stop (proof/grade/sweep/integrity) instead of
          // overwriting it with review/fix_proof_failed so --extend-limit / config flags target the real stage.
          throw new ReviewFixVerificationStoppedError(recheck.stoppedState);
        }
        const refreshed = replayJournal(runPaths.journalPath).state;
        updatedClaims = recheck.claims;
        return {
          proofPassed: true,
          headSha: recheck.headSha,
          proofSummary: refreshed.proofs.at(-1)?.summary,
          sweepGroups: refreshed.sweeps.at(-1)?.groups,
          integrityRulings: refreshed.integrityRuns
            .at(-1)
            ?.rulings.map((r) => `${r.flagId} ${r.ruling}: ${r.reason}`),
          builderClaims: recheck.claims,
        };
      },
    });
  } catch (err) {
    if (err instanceof ReviewFixVerificationStoppedError) {
      return { ok: false, stoppedState: err.stoppedState };
    }
    throw err;
  }

  if (reviewResult.status === "stopped") {
    const ownerQ =
      readTrimmed(reviewResult.details?.ownerQuestion) ??
      `Review stopped after ${reviewResult.roundsUsed} round(s) (${reviewResult.reason}) with ${reviewResult.openFindings.length} open finding(s) on head ${reviewResult.headSha.slice(0, 12)}. Resume with \`fullsend resume ${runId} --answer "<decision>"\` or \`--extend-limit <N>\`.`;
    return stopCycle("review", reviewResult.reason, ownerQ, {
        headSha: reviewResult.headSha,
        roundsUsed: reviewResult.roundsUsed,
        ...(reviewResult.details ? { details: reviewResult.details } : {}),
      });
  }
  if (reviewResult.status !== "approved") {
    throw new Error(`Unexpected review loop status '${reviewResult.status}'.`);
  }
  append("transition_completed", "review", `${runId}:review:completed`, {
    headSha: reviewResult.headSha,
    roundsUsed: reviewResult.roundsUsed,
  });
  await checkpoint("after_stage:review");
  return { ok: true, headSha: reviewResult.headSha, claims: updatedClaims };
});
}

export const verifyPrIdentityIfMetadataPresent = (
  pr: PullRequestInfo,
  expected: { readonly repo: string; readonly branch: string; readonly baseBranch: string; readonly runId: string },
  context: string,
): void => {
  const hasAnyIdentityField =
    pr.headRefName !== undefined ||
    pr.baseRefName !== undefined ||
    pr.headRepoOwner !== undefined ||
    pr.headRepoName !== undefined ||
    pr.body !== undefined;
  if (hasAnyIdentityField) {
    assertPullRequestIdentity(pr, expected, context);
  }
};


export async function runPrStage(
  ctx: PipelineContext,
  headSha: string,
  branch: string,
  baseBranch: string,
): Promise<PullRequestInfo> {
  const { runId, runPaths, prClient, pushBranch, append, checkpoint, inStage } = ctx;
  return inStage("pr", async () => {
    await checkpoint("before_stage:pr");
  const current = replayJournal(runPaths.journalPath).state;
  // Publication boundary invariant: NEVER push or publish a commit without an APPROVED review on that exact SHA.
  if (current.reviewLoop?.approved?.headSha !== headSha) {
    throw new Error(
      `Refusing to publish commit '${headSha}': latest approved review is on '${current.reviewLoop?.approved?.headSha ?? "none"}'.`,
    );
  }
  const repo = current.repoSlug!;
  const repoRoot = current.repoRoot!;
  const requestBytes = readFileSync(runPaths.requestPath);
  const title = formatPullRequestTitle(runId, requestBytes);
  const body = buildPullRequestBody(current, { headSha, baseBranch });

  // Check remote branch PR ownership & target base BEFORE pushing so we never clobber an unrelated or retargeted PR.
  if (prClient.listOpenPrsForBranch) {
    const [ownerRaw, nameRaw] = repo.split("/");
    const owner = ownerRaw?.toLowerCase();
    const name = nameRaw?.toLowerCase();
    const openOnBranch = await prClient.listOpenPrsForBranch({ repo, branch });
    for (const openPr of openOnBranch) {
      if (
        !openPr.headRefName ||
        !openPr.baseRefName ||
        !openPr.headRepoOwner ||
        !openPr.headRepoName
      ) {
        throw new Error(
          `Refusing to push branch '${branch}': open PR #${openPr.number} (${openPr.url}) returned incomplete identity metadata.`,
        );
      }
      const sameOriginRepo =
        openPr.headRefName === branch &&
        openPr.headRepoOwner.toLowerCase() === owner &&
        openPr.headRepoName.toLowerCase() === name;
      if (sameOriginRepo && !prMatchesIdentity(openPr, { repo, branch, baseBranch, runId })) {
        throw new Error(
          `Refusing to push branch '${branch}': open PR #${openPr.number} (${openPr.url}) on ${repo}:${branch} does not match expected base '${baseBranch}' and run marker '${runIdPrMarker(runId)}'.`,
        );
      }
    }
  }

  await pushBranch({ repoRoot, branch, baseBranch, headSha });

  let prInfo: PullRequestInfo;
  if (current.pr) {
    if (current.pr.headSha === headSha) {
      prInfo = {
        number: current.pr.number,
        url: current.pr.url,
        state: "OPEN",
        headSha: current.pr.headSha,
      };
    } else {
      const existingPr = await prClient.getPr({ repo, number: current.pr.number });
      verifyPrIdentityIfMetadataPresent(existingPr, { repo, branch, baseBranch, runId }, "PR update");
      prInfo = await prClient.updatePr({ repo, number: current.pr.number, body });
      append("pr_progress", "pr", `${runId}:pr:updated:${headSha.slice(0, 12)}`, {
        phase: "updated",
        number: prInfo.number,
        url: prInfo.url,
        headSha,
        branch,
        baseBranch,
      });
      append("pr_recorded", "pr", `${runId}:pr:recorded:${headSha.slice(0, 12)}`, {
        number: prInfo.number,
        url: prInfo.url,
        headSha,
        branch,
        baseBranch,
        title,
        decisionsCount: current.decisionsMade.length,
      });
    }
  } else if (current.prProgress?.phase === "created" && current.prProgress.number !== undefined) {
    const existingPr = await prClient.getPr({ repo, number: current.prProgress.number });
    verifyPrIdentityIfMetadataPresent(existingPr, { repo, branch, baseBranch, runId }, "PR resume update");
    prInfo = await prClient.updatePr({ repo, number: current.prProgress.number, body });
    append("pr_recorded", "pr", `${runId}:pr:recorded`, {
      number: prInfo.number,
      url: prInfo.url,
      headSha,
      branch,
      baseBranch,
      title,
      decisionsCount: current.decisionsMade.length,
    });
  } else if (current.prProgress?.phase === "create_dispatched") {
    const existing = await prClient.findExistingPr({ repo, branch, baseBranch, runId });
    if (existing) {
      prInfo = await prClient.updatePr({ repo, number: existing.number, body });
      append("pr_progress", "pr", `${runId}:pr:created`, {
        phase: "created",
        number: prInfo.number,
        url: prInfo.url,
        headSha,
        branch,
        baseBranch,
      });
    } else {
      prInfo = await prClient.createPr({ repo, branch, baseBranch, title, body });
      append("pr_progress", "pr", `${runId}:pr:created`, {
        phase: "created",
        number: prInfo.number,
        url: prInfo.url,
        headSha,
        branch,
        baseBranch,
      });
      await checkpoint("after_created:pr");
    }
    append("pr_recorded", "pr", `${runId}:pr:recorded`, {
      number: prInfo.number,
      url: prInfo.url,
      headSha,
      branch,
      baseBranch,
      title,
      decisionsCount: current.decisionsMade.length,
    });
  } else {
    append("pr_progress", "pr", `${runId}:pr:dispatch`, {
      phase: "create_dispatched",
      headSha,
      branch,
      baseBranch,
    });
    await checkpoint("after_dispatch:pr");
    const existing = await prClient.findExistingPr({ repo, branch, baseBranch, runId });
    if (existing) {
      prInfo = await prClient.updatePr({ repo, number: existing.number, body });
    } else {
      prInfo = await prClient.createPr({ repo, branch, baseBranch, title, body });
    }
    append("pr_progress", "pr", `${runId}:pr:created`, {
      phase: "created",
      number: prInfo.number,
      url: prInfo.url,
      headSha,
      branch,
      baseBranch,
    });
    await checkpoint("after_created:pr");
    append("pr_recorded", "pr", `${runId}:pr:recorded`, {
      number: prInfo.number,
      url: prInfo.url,
      headSha,
      branch,
      baseBranch,
      title,
      decisionsCount: current.decisionsMade.length,
    });
  }

  if (!replayJournal(runPaths.journalPath).state.completedStages.includes("pr")) {
    append("transition_completed", "pr", `${runId}:pr:completed`, {
      number: prInfo.number,
      url: prInfo.url,
      headSha,
    });
  }
  await checkpoint("after_stage:pr");
  return prInfo;
});
}

export const reviewStage: PipelineStage = {
  id: "review",
  async run(ctx) {
    const reviewed = await ctx.runReviewForHead(ctx.headSha, ctx.branch, ctx.baseBranch, ctx.claims);
    if (!reviewed.ok) return reviewed.stoppedState;
    ctx.headSha = reviewed.headSha;
    ctx.claims = reviewed.claims;
    return undefined;
  },
};

export const prStage: PipelineStage = {
  id: "pr",
  async run(ctx) {
    const state = ctx.state();
    ctx.headSha = state.headSha ?? ctx.headSha;
    if (state.completedStages.includes("pr") && state.pr && state.pr.headSha === ctx.headSha) {
      ctx.prInfo = { number: state.pr.number, url: state.pr.url, state: "OPEN", headSha: state.pr.headSha };
    } else {
      ctx.prInfo = await ctx.runPrStage(ctx.headSha, ctx.branch, ctx.baseBranch);
    }
    return undefined;
  },
};
