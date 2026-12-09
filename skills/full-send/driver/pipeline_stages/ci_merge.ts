import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeRunnerProtocolFrame, writeSharedContractBrief } from "../brief.ts";
import { reconcileAllPendingCappedCheckers } from "../checker.ts";
import { applyCheckFailure } from "../check_loop.ts";
import { receiptScopeKey, type ReplayedRunState, replayJournal } from "../journal.ts";
import type { CiCheckRecordedPayload } from "../journal_events.ts";
import type { GateRecordContext } from "../pipeline.ts";
import {
  type GateCheckItem, GateMergeRunner, GitHubApiError, isPrMergeStateReady, MergeBaseFetchRequiredError,
  MergeBaseUpdateRequiredError, MergeChecksNotReadyError, MergeOwnerActionError, MergePrecheckRefusedError,
  type MergeRunner, type PrClient, type PullRequestInfo, type RepoChecksPolicy, resolveEffectiveDiffBase,
} from "../pr.ts";
import { FULL_SHA_RE } from "../schemas.ts";
import { certifiedReviewBaseSha, hasPendingCappedCleanup, type PipelineStage, resolveBuilderCheckoutDir } from "./context.ts";
import { verifyPrIdentityIfMetadataPresent } from "./review_pr.ts";

export const ciMergeStage: PipelineStage = {
  id: "ci_merge",
  async run(ctx): Promise<ReplayedRunState | undefined> {
    const {
      runId, opts, env, runPaths, prClient, mergeRunner, effectiveGateRecorder, fetchBase,
      ciPollIntervalMs, ciTimeoutMs, emptyChecksGraceMs, clockNow, sleepMs, mergeMethod, maxCiFixRounds,
      append, checkpoint, stopRun, stopCycle, ensureMcp, verifyPinnedLockOnDisk, inStage, executeDurableFix,
      runVerificationCycle, runReviewForHead, runPrStage,
    } = ctx;
    const baseBranch = ctx.baseBranch;
    const branch = ctx.branch;
    let headSha = ctx.headSha;
    let claims = ctx.claims;
    let prInfo: PullRequestInfo = ctx.prInfo!;
    let replay = replayJournal(runPaths.journalPath);
    // === Stages 12-13: ci_wait & merge (revalidates before merge; pending revalidation returns to bounded CI wait) ===
    // General rule for any GitHub API error or rate limit: bounded retry (5 tries) with exponential backoff
    // capped at 2 minutes, then stop the run cleanly with a clear diagnostic reason.
    const GITHUB_API_MAX_RETRIES = 5;
    const GITHUB_API_BACKOFF_BASE_MS = 2_000;
    const GITHUB_API_BACKOFF_CAP_MS = 120_000;
    const callGitHubWithRetry = async <T>(
      label: string,
      fn: () => Promise<T>,
      meta: { readonly prNumber: number; readonly prUrl: string; readonly headSha: string },
      deadlineMs?: number,
    ): Promise<
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly stoppedState: ReplayedRunState }
    > => {
      let lastMessage = "unknown GitHub API error";
      for (let attempt = 1; attempt <= GITHUB_API_MAX_RETRIES; attempt += 1) {
        try {
          return { ok: true, value: await fn() };
        } catch (err) {
          if (!(err instanceof GitHubApiError)) throw err;
          lastMessage = err.message;
          if (attempt >= GITHUB_API_MAX_RETRIES) break;
          if (deadlineMs !== undefined && clockNow() >= deadlineMs) break;
          const expBackoffMs = Math.min(
            GITHUB_API_BACKOFF_CAP_MS,
            GITHUB_API_BACKOFF_BASE_MS * (2 ** (attempt - 1)),
          );
          const sleepForMs =
            deadlineMs !== undefined ? Math.min(expBackoffMs, Math.max(0, deadlineMs - clockNow())) : expBackoffMs;
          if (sleepForMs > 0) await sleepMs(sleepForMs);
          if (deadlineMs !== undefined && clockNow() >= deadlineMs) break;
        }
      }
      return stopCycle(
          "ci_wait",
          "github_api_error",
          `GitHub API error during ${label} on PR #${meta.prNumber} (${meta.prUrl}) after ${GITHUB_API_MAX_RETRIES} attempts: ${lastMessage}`,
          { prNumber: meta.prNumber, prUrl: meta.prUrl, headSha: meta.headSha },
        );
    };

    const recordCiCheck = (
      transitionPrefix: string,
      prNumber: number,
      checkHeadSha: string,
      result: Omit<CiCheckRecordedPayload, "attempt" | "prNumber" | "headSha">,
    ): void => {
      const attempt = replayJournal(runPaths.journalPath).state.ciChecks.length + 1;
      append("ci_check_recorded", "ci_wait", `${runId}:${transitionPrefix}${attempt}`, {
        attempt,
        prNumber,
        headSha: checkHeadSha,
        ...result,
      });
    };
    const recoverFromBaseDrift = async (params: {
      readonly mergeState: "BEHIND" | "DIRTY";
      readonly detail: string;
      readonly prNumber: number;
      readonly prUrl: string;
      readonly currentHeadSha: string;
      readonly failedChecks?: ReadonlyArray<GateCheckItem>;
    }): Promise<
      | {
          readonly ok: true;
          readonly headSha: string;
          readonly claims?: ReadonlyArray<string>;
          readonly prInfo: PullRequestInfo;
        }
      | { readonly ok: false; readonly stoppedState: ReplayedRunState }
    > => {
      const latestForBaseUpdate = replayJournal(runPaths.journalPath).state;
      fetchBase?.(latestForBaseUpdate.repoRoot!, baseBranch, env);
      const priorBaseUpdates = latestForBaseUpdate.mergeBaseUpdateCount ?? 0;
      const maxBaseUpdates = 2 + (latestForBaseUpdate.extraLimits.merge ?? 0);
      const canRunBuilderFix = Boolean(opts.fixRunner || latestForBaseUpdate.build?.threadId);
      if (!canRunBuilderFix || priorBaseUpdates >= maxBaseUpdates) {
        return stopCycle(
            "merge",
            "merge_base_update_required",
            `PR #${params.prNumber} (${params.prUrl}) has mergeStateStatus ${params.mergeState} against '${baseBranch}'${priorBaseUpdates >= maxBaseUpdates ? ` after ${priorBaseUpdates} base-merge attempt(s)` : ""} (${params.detail}). Update the branch from '${baseBranch}' (or resume with \`fullsend resume ${runId} --extend-limit 1\`).`,
            {
              prNumber: params.prNumber,
              prUrl: params.prUrl,
              headSha: params.currentHeadSha,
              mergeState: params.mergeState,
              ...(params.failedChecks ? { failedChecks: params.failedChecks } : {}),
            },
          );
      }
      const fixed = await executeDurableFix({
        stage: "merge",
        attempt: priorBaseUpdates + 1,
        headSha: params.currentHeadSha,
        branch,
        baseBranch,
        feedback: [
          `PR #${params.prNumber} (${params.prUrl}) cannot merge because GitHub reports mergeStateStatus ${params.mergeState} against base branch '${baseBranch}'.`,
          `Detail: ${params.detail}`,
          `Merge \`origin/${baseBranch}\` into branch \`${branch}\`, resolve any conflicts cleanly without weakening tests or requested behavior, commit the result, and submit the new 40-character \`head_sha\`.`,
        ].join("\n"),
      });
      const recheck = await runVerificationCycle(
        fixed.newHeadSha,
        branch,
        baseBranch,
        fixed.claims ?? claims,
      );
      if (!recheck.ok) {
        return { ok: false, stoppedState: recheck.stoppedState };
      }
      const reReviewed = await runReviewForHead(recheck.headSha, branch, baseBranch, recheck.claims);
      if (!reReviewed.ok) {
        return { ok: false, stoppedState: reReviewed.stoppedState };
      }
      const updatedPr = await runPrStage(reReviewed.headSha, branch, baseBranch);
      return {
        ok: true,
        headSha: reReviewed.headSha,
        claims: reReviewed.claims,
        prInfo: updatedPr,
      };
    };

    const waitForCiReady = async (
      forceRecheck: boolean,
      sharedDeadlineMs?: number,
    ): Promise<
      | { readonly ok: true }
      | { readonly ok: false; readonly stoppedState: ReplayedRunState }
    > =>
      inStage("ci_wait", async () => {
        let activeDeadlineMs = sharedDeadlineMs;
        replay = replayJournal(runPaths.journalPath);
      const latestCiCheckOnHead = replay.state.ciChecks
        .filter((c) => c.headSha === headSha && c.prNumber === prInfo.number)
        .at(-1);
      const ciGreenOnHead = !forceRecheck && latestCiCheckOnHead?.status === "green";
      if (ciGreenOnHead) {
        if (!replay.state.completedStages.includes("ci_wait")) {
          append("transition_completed", "ci_wait", `${runId}:ci_wait:completed`, {
            prNumber: prInfo.number,
            headSha,
          });
        }
        return { ok: true };
      }

      await checkpoint("before_stage:ci_wait");
      const repo = replay.state.repoSlug!;
      let ciFixAttempts = replay.state.ciChecks.filter((c) => c.status === "failed").length;

      while (true) {
        if (activeDeadlineMs !== undefined && clockNow() >= activeDeadlineMs) {
          recordCiCheck("ci:", prInfo.number, headSha, {
            status: "timed_out",
            checks: [],
            failingChecks: [],
            summary: `CI wait timed out after ${ciTimeoutMs}ms: shared deadline elapsed before polling.`,
          });
          return stopCycle(
              "ci_wait",
              "ci_wait_timeout",
              `CI checks on PR #${prInfo.number} (${prInfo.url}) timed out after ${ciTimeoutMs}ms on head ${headSha.slice(0, 12)}. Leaving PR open for owner inspection.`,
              { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
            );
        }
        // If the PR was already merged on GitHub for this head (e.g. externally after a gate refusal),
        // skip polling/retrying CI so `merge` can adopt and report the external merge accurately.
        const prBeforeCiRes = await callGitHubWithRetry(
          "PR state lookup",
          () => prClient.getPr({ repo, number: prInfo.number }),
          { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
          activeDeadlineMs,
        );
        if (!prBeforeCiRes.ok) return { ok: false, stoppedState: prBeforeCiRes.stoppedState };
        const prBeforeCi = prBeforeCiRes.value;
        if (prBeforeCi.state === "MERGED") {
          if (prBeforeCi.headSha !== headSha) {
            throw new Error(
              `PR #${prInfo.number} is already MERGED at head '${prBeforeCi.headSha}', not expected '${headSha}'; refusing to adopt unrelated merge.`,
            );
          }
          return { ok: true };
        }

        // Recover an already-recorded CI failure on this head without re-polling or double-counting it.
        const latestStateForCi = replayJournal(runPaths.journalPath).state;
        const latestCiOnHead = latestStateForCi.ciChecks
          .filter((c) => c.headSha === headSha && c.prNumber === prInfo.number)
          .at(-1);
        let failingChecksForFix: ReadonlyArray<string> | undefined;
        let summaryForFix: string | undefined;

        if (latestCiOnHead && latestCiOnHead.status === "failed") {
          failingChecksForFix = latestCiOnHead.failingChecks;
          summaryForFix = latestCiOnHead.summary;
        } else {
          const deadline = activeDeadlineMs ?? clockNow() + ciTimeoutMs;
          let finalSnap: Awaited<ReturnType<PrClient["getCheckRuns"]>> | undefined;
          let baseDriftToRepair: { readonly mergeState: "BEHIND" | "DIRTY"; readonly detail: string } | undefined;
          let checksPolicy: RepoChecksPolicy | undefined;
          let headObservedAtMs: number | undefined;
          let lastSnapSummary = "Waiting for status checks.";
          let lastPolicyNote = "";
          let lastSnapChecks: ReadonlyArray<{ readonly name: string; readonly status: string; readonly conclusion?: string | null; readonly url?: string }> = [];
          let lastSnapFailing: ReadonlyArray<string> = [];
          const stopCiTimeout = (
            summary: string,
            policyNote: string,
            checks: ReadonlyArray<{ readonly name: string; readonly status: string; readonly conclusion?: string | null; readonly url?: string }>,
            failingChecks: ReadonlyArray<string>,
          ): { readonly ok: false; readonly stoppedState: ReplayedRunState } => {
            recordCiCheck("ci:", prInfo.number, headSha, {
              status: "timed_out",
              checks,
              failingChecks,
              summary: `CI wait timed out after ${ciTimeoutMs}ms: ${summary}${policyNote}`,
            });
            return stopCycle(
                "ci_wait",
                "ci_wait_timeout",
                `CI checks on PR #${prInfo.number} (${prInfo.url}) timed out after ${ciTimeoutMs}ms on head ${headSha.slice(0, 12)}${policyNote}. Leaving PR open for owner inspection.`,
                { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
              );
          };
          let polledOnce = false;
          while (true) {
            if ((polledOnce || activeDeadlineMs !== undefined) && clockNow() >= deadline) {
              return stopCiTimeout(lastSnapSummary, lastPolicyNote, lastSnapChecks, lastSnapFailing);
            }
            polledOnce = true;
            if (prClient.getChecksPolicy && (!checksPolicy || !checksPolicy.requiredPolicyResolved)) {
              const policyRes = await callGitHubWithRetry(
                "required-check policy lookup",
                () => prClient.getChecksPolicy!({ repo, baseBranch, headSha }),
                { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
                deadline,
              );
              if (!policyRes.ok) return { ok: false, stoppedState: policyRes.stoppedState };
              checksPolicy = policyRes.value;
              const policyReqWorkflows = checksPolicy.requiredWorkflowCount ?? 0;
              lastPolicyNote =
                policyReqWorkflows > 0
                  ? ` (${policyReqWorkflows} required org workflow(s) configured)`
                  : !checksPolicy.requiredPolicyResolved
                    ? ` (required-check policy unresolved: ${checksPolicy.diagnostic ?? "unknown"})`
                    : "";
              if (clockNow() >= deadline) {
                return stopCiTimeout(lastSnapSummary, lastPolicyNote, lastSnapChecks, lastSnapFailing);
              }
            }
            const snapRes = await callGitHubWithRetry(
              "status checks lookup",
              () =>
                prClient.getCheckRuns({
                  repo,
                  number: prInfo.number,
                  headSha,
                  ...(checksPolicy ? { requiredChecks: checksPolicy.requiredChecks } : {}),
                }),
              { prNumber: prInfo.number, prUrl: prInfo.url, headSha },
              deadline,
            );
            if (!snapRes.ok) return { ok: false, stoppedState: snapRes.stoppedState };
            const snap = snapRes.value;
            lastSnapSummary = snap.summary;
            lastSnapChecks = snap.checks;
            lastSnapFailing = snap.failingChecks;
            if (snap.headObserved === true && headObservedAtMs === undefined) {
              headObservedAtMs = clockNow();
            }
            if (activeDeadlineMs !== undefined && clockNow() >= deadline) {
              return stopCiTimeout(snap.summary, lastPolicyNote, snap.checks, snap.failingChecks);
            }
            const requiredWorkflowCount = checksPolicy?.requiredWorkflowCount ?? 0;
            const prReadinessConfirmed = isPrMergeStateReady(snap, {
              locked: ctx.lockedRepo,
              requiredPolicyResolved: checksPolicy?.requiredPolicyResolved === true,
              requiredWorkflowCount,
            });
            const policyBlocksNonEmptyGreen =
              Boolean(prClient.getChecksPolicy) &&
              ((checksPolicy?.requiredPolicyResolved !== true || requiredWorkflowCount > 0) &&
                !prReadinessConfirmed);
            const policyBlocksEmptyPass =
              Boolean(prClient.getChecksPolicy) &&
              (checksPolicy?.requiredPolicyResolved !== true || requiredWorkflowCount > 0);
            const policyBlocked = snap.checks.length > 0 ? policyBlocksNonEmptyGreen : policyBlocksEmptyPass;
            lastPolicyNote =
              requiredWorkflowCount > 0
                ? ` (${requiredWorkflowCount} required org workflow(s) configured)`
                : policyBlocked
                  ? ` (required-check policy unresolved: ${checksPolicy?.diagnostic ?? "unknown"})`
                  : "";
            if (snap.state === "failed") {
              finalSnap = snap;
              break;
            }
            if (snap.state === "green") {
              const blocked = snap.checks.length > 0 ? policyBlocksNonEmptyGreen : policyBlocksEmptyPass;
              if (!blocked) {
                finalSnap = snap;
                break;
              }
              if (snap.mergeStateStatus === "BEHIND" || snap.mergeStateStatus === "DIRTY") {
                baseDriftToRepair = { mergeState: snap.mergeStateStatus, detail: snap.summary };
                break;
              }
            }
            // A required check added to the base after this branch was cut never reports until the branch is updated.
            if (
              snap.state === "pending" &&
              snap.mergeStateStatus === "BEHIND" &&
              (snap.missingRequiredChecks?.length ?? 0) > 0 &&
              snap.checks.every((c) => c.status.toUpperCase() === "COMPLETED")
            ) {
              baseDriftToRepair = { mergeState: "BEHIND", detail: snap.summary };
              break;
            }
            if (snap.mergeStateStatus === "DIRTY" && snap.checks.length === 0 && snap.state === "pending") {
              baseDriftToRepair = { mergeState: "DIRTY", detail: snap.summary };
              break;
            }
            if (
              snap.state === "pending" &&
              snap.checks.length === 0 &&
              snap.headObserved === true &&
              headObservedAtMs !== undefined &&
              prClient.getChecksPolicy &&
              checksPolicy?.requiredPolicyResolved === true &&
              checksPolicy.requiredChecks.length === 0 &&
              requiredWorkflowCount === 0 &&
              clockNow() - headObservedAtMs >= emptyChecksGraceMs
            ) {
              const actionsDetail =
                checksPolicy.actionsEnabled === false
                  ? "Actions disabled"
                  : checksPolicy.activeWorkflowCount === 0
                    ? "0 active workflows"
                    : `${checksPolicy.activeWorkflowCount ?? "unknown"} active workflow(s)`;
              finalSnap = {
                headSha,
                state: "green",
                checks: [],
                failingChecks: [],
                headObserved: true,
                summary: `No status checks configured or reported on ${headSha.slice(0, 12)} after ${emptyChecksGraceMs}ms grace window (0 required checks; ${actionsDetail}).`,
              };
              break;
            }
            if (clockNow() >= deadline) {
              return stopCiTimeout(snap.summary, lastPolicyNote, snap.checks, snap.failingChecks);
            }
            const nextSleepMs = Math.min(ciPollIntervalMs, Math.max(0, deadline - clockNow()));
            if (nextSleepMs > 0) {
              await sleepMs(nextSleepMs);
            }
          }

          if (baseDriftToRepair) {
            const repaired = await recoverFromBaseDrift({
              mergeState: baseDriftToRepair.mergeState,
              detail: baseDriftToRepair.detail,
              prNumber: prInfo.number,
              prUrl: prInfo.url,
              currentHeadSha: headSha,
            });
            if (!repaired.ok) {
              return { ok: false, stoppedState: repaired.stoppedState };
            }
            headSha = repaired.headSha;
            claims = repaired.claims;
            prInfo = repaired.prInfo;
            activeDeadlineMs = undefined;
            continue;
          }

          if (!finalSnap) {
            throw new Error("CI polling exited without a final status snapshot.");
          }
          recordCiCheck("ci:", prInfo.number, headSha, {
            status: finalSnap.state === "green" ? "green" : "failed",
            checks: finalSnap.checks,
            failingChecks: finalSnap.failingChecks,
            summary: finalSnap.summary,
          });

          if (finalSnap.state === "green") {
            append("transition_completed", "ci_wait", `${runId}:ci_wait:completed`, {
              prNumber: prInfo.number,
              headSha,
              summary: finalSnap.summary,
            });
            await checkpoint("after_stage:ci_wait");
            return { ok: true };
          }

          ciFixAttempts += 1;
          failingChecksForFix = finalSnap.failingChecks;
          summaryForFix = finalSnap.summary;
        }

        // Re-check live PR state before acting on a CI failure (in case the PR merged during polling).
        const prAfterCiFailure = await prClient.getPr({ repo, number: prInfo.number });
        if (prAfterCiFailure.state === "MERGED") {
          if (prAfterCiFailure.headSha !== headSha) {
            throw new Error(
              `PR #${prInfo.number} is already MERGED at head '${prAfterCiFailure.headSha}', not expected '${headSha}'; refusing to adopt unrelated merge.`,
            );
          }
          return { ok: true };
        }

        const ciHandled = await applyCheckFailure(
          "ci_wait",
          maxCiFixRounds,
          {
            failedCount: ciFixAttempts,
            stopReason: "ci_fix_limit_reached",
            limitQuestion: `CI checks failed on PR #${prInfo.number} (${prInfo.url}) on head ${headSha.slice(0, 12)} after ${maxCiFixRounds} fix round(s): ${(failingChecksForFix ?? []).join(", ") || summaryForFix || "unknown failure"}. Leaving PR open (not merged).`,
            limitExtra: { prNumber: prInfo.number, prUrl: prInfo.url, headSha, failingChecks: failingChecksForFix ?? [] },
            fix: {
              attempt: ciFixAttempts,
              failingChecks: failingChecksForFix ?? [],
              feedback: `CI failed on PR #${prInfo.number} (head ${headSha}): ${summaryForFix ?? "CI failure"}`,
            },
          },
          {
            stopCycle,
            dispatchFix: (stage, fix) =>
              executeDurableFix({ stage, attempt: fix.attempt, headSha, branch, baseBranch, failingChecks: fix.failingChecks, feedback: fix.feedback }),
          },
        );
        if (!ciHandled.ok) return ciHandled;
        const recheck = await runVerificationCycle(ciHandled.newHeadSha, branch, baseBranch, ciHandled.claims ?? claims);
        if (!recheck.ok) {
          return { ok: false, stoppedState: recheck.stoppedState };
        }
        // Every CI fix commit MUST also pass independent review before republishing and merging!
        const reReviewed = await runReviewForHead(recheck.headSha, branch, baseBranch, recheck.claims);
        if (!reReviewed.ok) {
          return { ok: false, stoppedState: reReviewed.stoppedState };
        }
        headSha = reReviewed.headSha;
        claims = reReviewed.claims;
        prInfo = await runPrStage(headSha, branch, baseBranch);
        activeDeadlineMs = undefined;
      }
    });

    const initialCi = await waitForCiReady(false);
    if (!initialCi.ok) {
      return initialCi.stoppedState;
    }

    // === Stage 13: merge (record gate receipts first if needed, then gate merge --method merge) ===
    replay = replayJournal(runPaths.journalPath);
    if (!replay.state.completedStages.includes("merge")) {
      const mergeStopped = await inStage("merge", async (): Promise<ReplayedRunState | undefined> => {
      await checkpoint("before_stage:merge");
      let revalidationDeadlineMs: number | undefined;
      // Adopt the head a base-drift repair produced, then wait for CI on it again (undefined: keep merging).
      const repairDriftThenRewait = async (
        drift: Parameters<typeof recoverFromBaseDrift>[0],
      ): Promise<ReplayedRunState | undefined> => {
        const repaired = await recoverFromBaseDrift(drift);
        if (!repaired.ok) return repaired.stoppedState;
        headSha = repaired.headSha;
        claims = repaired.claims;
        prInfo = repaired.prInfo;
        revalidationDeadlineMs = undefined;
        const rewaited = await waitForCiReady(true);
        return rewaited.ok ? undefined : rewaited.stoppedState;
      };
      const baseFetchRetryByHead = new Map<string, number>();
      while (true) {
        replay = replayJournal(runPaths.journalPath);
        const repo = replay.state.repoSlug!;
        const repoRoot = replay.state.repoRoot!;
        const prRec = replay.state.pr!;
        const currentHeadSha = replay.state.headSha ?? prRec.headSha;

        if (!replay.state.merge) {
          const stopRevalidationTimeout = (summary: string): ReplayedRunState => {
            recordCiCheck("ci:pre-merge:", prRec.number, currentHeadSha, {
              status: "timed_out",
              checks: [],
              failingChecks: [],
              summary: `Pre-merge check revalidation timed out after ${ciTimeoutMs}ms: ${summary}`,
            });
            return stopRun(
              "ci_wait",
              "ci_wait_timeout",
              `CI checks on PR #${prRec.number} (${prRec.url}) timed out during pre-merge revalidation after ${ciTimeoutMs}ms on head ${currentHeadSha.slice(0, 12)} (${summary}). Leaving PR open for owner inspection.`,
              { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
            );
          };
          if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
            return stopRevalidationTimeout("revalidation budget exhausted before recheck");
          }
          const livePrRes = await callGitHubWithRetry(
            "pre-merge PR lookup",
            () => prClient.getPr({ repo, number: prRec.number }),
            { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
            revalidationDeadlineMs,
          );
          if (!livePrRes.ok) return livePrRes.stoppedState;
          const livePr = livePrRes.value;
          verifyPrIdentityIfMetadataPresent(livePr, { repo, branch, baseBranch, runId }, "PR merge");
          const priorMergeDispatched =
            replay.state.mergeProgress?.phase === "merge_dispatched" &&
            replay.state.mergeProgress.prNumber === prRec.number &&
            replay.state.mergeProgress.headSha === currentHeadSha;
          if (livePr.state === "MERGED") {
            if (livePr.headSha !== currentHeadSha) {
              throw new Error(
                `PR #${prRec.number} is already MERGED at head '${livePr.headSha}', not expected '${currentHeadSha}'; refusing to adopt unrelated merge.`,
              );
            }
            if (!livePr.mergeCommitSha || !FULL_SHA_RE.test(livePr.mergeCommitSha)) {
              throw new Error(
                `PR #${prRec.number} is already MERGED, but GitHub returned no valid 40-hex mergeCommitSha.`,
              );
            }
            const externalMerge = !priorMergeDispatched;
            append("merge_recorded", "merge", `${runId}:merge:recorded`, {
              prNumber: prRec.number,
              prUrl: prRec.url,
              headSha: currentHeadSha,
              mergeCommitSha: livePr.mergeCommitSha,
              method: externalMerge ? "external" : (replay.state.mergeProgress?.method ?? mergeMethod),
              alreadyMerged: true,
              ...(externalMerge ? { externalMerge: true } : {}),
            });
          } else {
            // Recheck status checks and required-check policy immediately before merge so late-arriving
            // external checks or newly added required contexts are never bypassed.
            if (prClient.getChecksPolicy) {
              if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
                return stopRevalidationTimeout("revalidation budget exhausted before recheck");
              }
              const preMergePolicyRes = await callGitHubWithRetry(
                "pre-merge required-check policy lookup",
                () =>
                  prClient.getChecksPolicy!({
                    repo,
                    baseBranch,
                    headSha: currentHeadSha,
                  }),
                { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
                revalidationDeadlineMs,
              );
              if (!preMergePolicyRes.ok) return preMergePolicyRes.stoppedState;
              const preMergePolicy = preMergePolicyRes.value;
              if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
                return stopRevalidationTimeout(
                  `revalidation deadline elapsed during pre-merge policy lookup (${preMergePolicy.diagnostic ?? "policy"})`,
                );
              }
              const preMergeSnapRes = await callGitHubWithRetry(
                "pre-merge status checks lookup",
                () =>
                  prClient.getCheckRuns({
                    repo,
                    number: prRec.number,
                    headSha: currentHeadSha,
                    requiredChecks: preMergePolicy.requiredChecks,
                  }),
                { prNumber: prRec.number, prUrl: prRec.url, headSha: currentHeadSha },
                revalidationDeadlineMs,
              );
              if (!preMergeSnapRes.ok) return preMergeSnapRes.stoppedState;
              const preMergeSnap = preMergeSnapRes.value;
              if (revalidationDeadlineMs !== undefined && clockNow() >= revalidationDeadlineMs) {
                return stopRevalidationTimeout(
                  `revalidation deadline elapsed during pre-merge check (${preMergeSnap.summary})`,
                );
              }
              const preMergeRequiredWorkflows = preMergePolicy.requiredWorkflowCount ?? 0;
              const preMergePrReady = isPrMergeStateReady(preMergeSnap, {
                locked: ctx.lockedRepo,
                requiredPolicyResolved: preMergePolicy.requiredPolicyResolved,
                requiredWorkflowCount: preMergeRequiredWorkflows,
              });
              const readyNonEmptyGreen =
                preMergeSnap.state === "green" &&
                preMergeSnap.checks.length > 0 &&
                ((preMergePolicy.requiredPolicyResolved && preMergeRequiredWorkflows === 0) ||
                  preMergePrReady);
              const readyEmpty =
                (preMergeSnap.state === "green" ||
                  (preMergeSnap.state === "pending" && preMergeSnap.headObserved === true)) &&
                preMergeSnap.checks.length === 0 &&
                preMergePolicy.requiredPolicyResolved &&
                preMergePolicy.requiredChecks.length === 0 &&
                preMergeRequiredWorkflows === 0;
              if (!readyNonEmptyGreen && !readyEmpty) {
                if (preMergeSnap.state === "failed") {
                  recordCiCheck("ci:pre-merge:", prRec.number, currentHeadSha, {
                    status: "failed",
                    checks: preMergeSnap.checks,
                    failingChecks: preMergeSnap.failingChecks,
                    summary: `Pre-merge check revalidation found failed: ${preMergeSnap.summary}`,
                  });
                  throw new MergeChecksNotReadyError(
                    prRec.number,
                    `FAIL checks: failing: ${preMergeSnap.failingChecks.join(", ") || preMergeSnap.summary}`,
                  );
                }
                if (
                  (preMergeSnap.state === "green" &&
                    (preMergeSnap.mergeStateStatus === "BEHIND" || preMergeSnap.mergeStateStatus === "DIRTY")) ||
                  (preMergeSnap.mergeStateStatus === "DIRTY" &&
                    preMergeSnap.checks.length === 0 &&
                    preMergeSnap.state === "pending")
                ) {
                  const driftStopped = await repairDriftThenRewait({
                    mergeState: preMergeSnap.mergeStateStatus,
                    detail: preMergeSnap.summary,
                    prNumber: prRec.number,
                    prUrl: prRec.url,
                    currentHeadSha,
                  });
                  if (driftStopped) return driftStopped;
                  continue;
                }
                // Pending check or unresolved policy during pre-merge revalidation: enforce shared
                // deadline BEFORE starting another revalidation cycle, then return to bounded CI wait.
                revalidationDeadlineMs ??= clockNow() + ciTimeoutMs;
                if (clockNow() >= revalidationDeadlineMs) {
                  return stopRevalidationTimeout(preMergeSnap.summary);
                }
                recordCiCheck("ci:pre-merge:", prRec.number, currentHeadSha, {
                  status: "pending",
                  checks: preMergeSnap.checks,
                  failingChecks: preMergeSnap.failingChecks,
                  summary: `Pre-merge check revalidation returned to CI wait: ${preMergeSnap.summary}`,
                });
                if (ciPollIntervalMs > 0) {
                  const backoffMs = Math.min(ciPollIntervalMs, Math.max(0, revalidationDeadlineMs - clockNow()));
                  if (backoffMs > 0) await sleepMs(backoffMs);
                }
                if (clockNow() >= revalidationDeadlineMs) {
                  return stopRevalidationTimeout(preMergeSnap.summary);
                }
                const rewaited = await waitForCiReady(true, revalidationDeadlineMs);
                if (!rewaited.ok) return rewaited.stoppedState;
                if (replayJournal(runPaths.journalPath).state.headSha !== currentHeadSha) {
                  revalidationDeadlineMs = undefined;
                }
                continue;
              }
            }

            // Record hash-chained gate receipts on (currentHeadSha, liveMergeBase) so `gate merge` has complete evidence!
            const recordGateReceiptsForHead = async (forceRerecord: boolean): Promise<void> => {
              if (!effectiveGateRecorder) return;
              fetchBase?.(repoRoot, baseBranch, env);
              const latestBeforeRecord = replayJournal(runPaths.journalPath).state;
              const currentReceiptBaseSha = resolveEffectiveDiffBase(
                repoRoot,
                baseBranch,
                currentHeadSha,
                latestBeforeRecord.baseSha!,
                env,
              );
              const expectedReceiptKey = receiptScopeKey(currentHeadSha, currentReceiptBaseSha);
              const existingReceipts = latestBeforeRecord.gateReceipts;
              const latestGreenCiSeq = latestBeforeRecord.ciChecks
                .filter((c) => c.headSha === currentHeadSha && c.prNumber === prRec.number && c.status === "green")
                .at(-1)?.recordedSeq;
              const receiptsCurrent =
                existingReceipts !== undefined &&
                existingReceipts.key === expectedReceiptKey &&
                (latestGreenCiSeq === undefined || existingReceipts.recordedSeq > latestGreenCiSeq);
              if (!forceRerecord && receiptsCurrent) {
                return;
              }
              const { preflight } = await ensureMcp("merge");
              const latestState = replayJournal(runPaths.journalPath).state;
              const existingSharedBrief = join(runPaths.runDir, "shared-brief.md");
              const sharedFiles = [
                // R-P22: the canonical runner-protocol frame is shared on every oracle grade.
                writeRunnerProtocolFrame(runPaths.runDir),
                ...(latestState.keyStage?.lockedSpec
                  ? [
                      existsSync(existingSharedBrief)
                        ? existingSharedBrief
                        : writeSharedContractBrief(runPaths.runDir, {
                            ...latestState.keyStage.lockedSpec,
                            includeProtocolSnippet: false,
                          }),
                    ]
                  : []),
              ];
              const recordCtx: GateRecordContext = {
                runId,
                repoRoot: resolveBuilderCheckoutDir(latestState),
                repoSlug: repo,
                baseBranch,
                baseSha: latestState.baseSha!,
                headSha: currentHeadSha,
                prNumber: prRec.number,
                requestPath: runPaths.requestPath,
                sharedFiles,
                runDir: runPaths.runDir,
                lock: preflight.lock!,
                state: latestState,
              };
              const runRecordAll = () =>
                effectiveGateRecorder.recordAllAsync
                  ? effectiveGateRecorder.recordAllAsync(recordCtx)
                  : Promise.resolve(effectiveGateRecorder.recordAll(recordCtx));
              let receipts: ReadonlyArray<string>;
              try {
                receipts = await runRecordAll();
              } catch (recErr) {
                if (recErr instanceof MergePrecheckRefusedError) {
                  throw new MergePrecheckRefusedError(
                    prRec.number,
                    recErr.detail,
                    recErr.failedChecks,
                    prRec.url,
                  );
                }
                const msg = recErr instanceof Error ? recErr.message : String(recErr);
                if (msg.includes("fetch the PR base")) {
                  const fetched = fetchBase
                    ? fetchBase(repoRoot, baseBranch, env, { force: true })
                    : { attempted: false, ok: false, detail: "no fetchBase configured" };
                  if (!fetched.ok) {
                    throw new MergePrecheckRefusedError(
                      prRec.number,
                      `PR base '${baseBranch}' could not be fetched for gate receipt recording (${fetched.detail}; original error: ${msg})`,
                      undefined,
                      prRec.url,
                    );
                  }
                  try {
                    receipts = await runRecordAll();
                  } catch (retryErr) {
                    const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
                    if (retryErr instanceof MergePrecheckRefusedError || retryMsg.includes("fetch the PR base")) {
                      throw new MergePrecheckRefusedError(
                        prRec.number,
                        retryErr instanceof MergePrecheckRefusedError
                          ? retryErr.detail
                          : `Gate receipt recording still requires PR base '${baseBranch}' after forced fetch: ${retryMsg}`,
                        undefined,
                        prRec.url,
                      );
                    }
                    throw retryErr;
                  }
                } else {
                  throw recErr;
                }
              }
              const certifiedBaseSha = certifiedReviewBaseSha(latestState, latestState.baseSha!);
              const recordedKey = receiptScopeKey(currentHeadSha, certifiedBaseSha);
              append("gate_receipts_recorded", "merge", `${runId}:gate-receipts:${recordedKey}`, {
                key: recordedKey,
                headSha: currentHeadSha,
                baseSha: certifiedBaseSha,
                receipts,
              });
            };
            await recordGateReceiptsForHead(false);

            const verifyBeforeMerge = (): void => {
              verifyPinnedLockOnDisk(replayJournal(runPaths.journalPath).state);
            };
            const recordDispatch = async () => {
              verifyBeforeMerge();
              append("merge_progress", "merge", `${runId}:merge:dispatch`, {
                phase: "merge_dispatched",
                prNumber: prRec.number,
                headSha: currentHeadSha,
                method: mergeMethod,
              });
              await checkpoint("after_dispatch:merge");
              verifyBeforeMerge();
            };
            verifyBeforeMerge();
            const usesGateMergeRunner = mergeRunner instanceof GateMergeRunner;
            if (!usesGateMergeRunner) {
              await recordDispatch();
            }
            verifyBeforeMerge();
            fetchBase?.(repoRoot, baseBranch, env);
            let merged: Awaited<ReturnType<MergeRunner["mergePr"]>>;
            try {
              merged = await mergeRunner.mergePr({
                repo,
                prNumber: prRec.number,
                headSha: currentHeadSha,
                baseBranch,
                method: mergeMethod,
                repoRoot: resolveBuilderCheckoutDir(replay.state),
                priorMergeDispatched,
                ...(usesGateMergeRunner ? { onBeforeGateInvoke: recordDispatch } : {}),
              });
            } catch (mergeErr) {
              if (
                mergeErr instanceof MergeOwnerActionError ||
                mergeErr instanceof MergeBaseFetchRequiredError ||
                mergeErr instanceof MergeBaseUpdateRequiredError ||
                mergeErr instanceof MergeChecksNotReadyError ||
                mergeErr instanceof MergePrecheckRefusedError
              ) {
                append("merge_progress", "merge", `${runId}:merge:refused`, {
                  phase: "merge_refused",
                  prNumber: prRec.number,
                  headSha: currentHeadSha,
                  method: mergeMethod,
                });
              }
              if (mergeErr instanceof MergeBaseFetchRequiredError) {
                const usedRetries = baseFetchRetryByHead.get(currentHeadSha) ?? 0;
                if (usedRetries < 1) {
                  baseFetchRetryByHead.set(currentHeadSha, usedRetries + 1);
                  const fetched = fetchBase
                    ? fetchBase(repoRoot, baseBranch, env, { force: true })
                    : { attempted: false, ok: true, detail: "no fetchBase configured" };
                  if (!fetched.ok) {
                    return stopRun(
                      "merge",
                      "merge_precheck_refused",
                      `PR #${prRec.number} (${prRec.url}) needs base branch '${baseBranch}' fetched before \`gate merge\`, but \`git fetch\` failed (${fetched.detail}). Fetch '${baseBranch}' and run \`fullsend resume ${runId}\`.`,
                      {
                        prNumber: prRec.number,
                        prUrl: prRec.url,
                        headSha: currentHeadSha,
                        failedChecks: mergeErr.failedChecks,
                      },
                    );
                  }
                  await recordGateReceiptsForHead(true);
                  continue;
                }
                return stopRun(
                  "merge",
                  "merge_precheck_refused",
                  `PR #${prRec.number} (${prRec.url}) still reports a missing PR base commit after fetching '${baseBranch}' (${mergeErr.detail}). Fetch the PR base and run \`fullsend resume ${runId}\`.`,
                  {
                    prNumber: prRec.number,
                    prUrl: prRec.url,
                    headSha: currentHeadSha,
                    failedChecks: mergeErr.failedChecks,
                  },
                );
              }
              if (mergeErr instanceof MergeBaseUpdateRequiredError) {
                const driftStopped = await repairDriftThenRewait({
                  mergeState: mergeErr.mergeState,
                  detail: mergeErr.detail,
                  prNumber: prRec.number,
                  prUrl: prRec.url,
                  currentHeadSha,
                  failedChecks: mergeErr.failedChecks,
                });
                if (driftStopped) return driftStopped;
                continue;
              }
              if (mergeErr instanceof MergeChecksNotReadyError) {
                recordCiCheck("ci:recheck:", prRec.number, currentHeadSha, {
                  status: mergeErr.isDefinitiveFailure ? "failed" : "pending",
                  checks: [],
                  failingChecks: mergeErr.isDefinitiveFailure ? [mergeErr.checksLine.slice(0, 200)] : [],
                  summary: `Gate check detected incomplete/failing CI before merge: ${mergeErr.checksLine}`,
                });
                if (!mergeErr.isDefinitiveFailure) {
                  revalidationDeadlineMs ??= clockNow() + ciTimeoutMs;
                  if (clockNow() >= revalidationDeadlineMs) {
                    return stopRevalidationTimeout(mergeErr.checksLine);
                  }
                  const rewaited = await waitForCiReady(true, revalidationDeadlineMs);
                  if (!rewaited.ok) return rewaited.stoppedState;
                  if (replayJournal(runPaths.journalPath).state.headSha !== currentHeadSha) {
                    revalidationDeadlineMs = undefined;
                  }
                  continue;
                }
                return stopRun(
                  "merge",
                  "merge_checks_not_ready",
                  `PR #${prRec.number} (${prRec.url}) cannot merge because CI checks failed on head ${currentHeadSha.slice(0, 12)}: ${mergeErr.checksLine}. Resume with \`fullsend resume ${runId}\` to fix CI or inspect the failing checks.`,
                  {
                    prNumber: prRec.number,
                    prUrl: prRec.url,
                    headSha: currentHeadSha,
                    error: mergeErr.message,
                    errorName: mergeErr.name,
                    checksLine: mergeErr.checksLine,
                    ...(mergeErr.failedChecks ? { failedChecks: mergeErr.failedChecks } : {}),
                  },
                );
              }
              throw mergeErr;
            }
            if (!merged.merged || !FULL_SHA_RE.test(merged.mergeCommitSha)) {
              throw new Error(
                `Merge runner failed to produce a valid 40-hex mergeCommitSha for PR #${prRec.number}.`,
              );
            }
            await checkpoint("after_side_effect:merge");
            append("merge_recorded", "merge", `${runId}:merge:recorded`, {
              prNumber: prRec.number,
              prUrl: prRec.url,
              headSha: currentHeadSha,
              mergeCommitSha: merged.mergeCommitSha,
              method: merged.method,
              alreadyMerged: merged.alreadyMerged,
              ...(merged.externalMerge ? { externalMerge: true } : {}),
            });
          }
        }
        append("transition_completed", "merge", `${runId}:merge:completed`, {
          prNumber: prRec.number,
          mergeCommitSha: replayJournal(runPaths.journalPath).state.merge!.mergeCommitSha,
        });
        await checkpoint("after_stage:merge");
        break;
      }
      return undefined;
      });
      if (mergeStopped) return mergeStopped;
    }
    ctx.headSha = headSha;
    ctx.claims = claims;
    ctx.prInfo = prInfo;
    return undefined;
  },
};

export const reportStage: PipelineStage = {
  id: "report",
  async run(ctx): Promise<ReplayedRunState | undefined> {
    const { runId, runPaths, append, checkpoint, emitReportMarker, ensureMcp, inStage } = ctx;
    // === Stage 14: report & finalize (hash the finalized completed state!) ===
    return await inStage("report", async () => {
      if (hasPendingCappedCleanup(replayJournal(runPaths.journalPath).state)) {
        const { client } = await ensureMcp("report");
        await reconcileAllPendingCappedCheckers(client, runPaths.journalPath, runId);
      }
      await checkpoint("before_finalize");
      append("transition_completed", "report", `${runId}:report:completed`, { status: "completed" });
      append("run_completed", "report", `${runId}:complete`, {
        completedStages: replayJournal(runPaths.journalPath).state.completedStages,
      });
      emitReportMarker("completed");
      return replayJournal(runPaths.journalPath).state;
    });
  },
};
