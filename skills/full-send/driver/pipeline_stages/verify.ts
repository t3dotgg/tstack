import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assembleBrief, buildOwnerClarificationsSection, writeRunnerProtocolFrame, writeSharedContractBrief } from "../brief.ts";
import { runChecker } from "../checker.ts";
import { checkHarnessOnHead, harnessEnabled, ruleHarnessVariantsWithArbiter } from "../harness.ts";
import { type CheckLoopHost, type CheckRunOutcome, defineVerificationCheck, runVerificationCheck } from "../check_loop.ts";
import { assertCommitLockedGradeResult, describeOracleCopyDetected, describePublicFixtureMismatches, formatEffectiveRunnerCommand, GradeOracleDisagreementError, type Grader, type GradeRequest, type GradeResult, KeytoolGrader, mergeRawCasesWithPython, NonFiniteNumberError, type OracleDisagreementReport, type OracleSpec, oracleFileExtensions, verifyRunnerShimOnCommit } from "../grader.ts";
import { applyCategoryGeneralRulePolicy, computeCategoryStateBeforeSeq, effectiveAssignment, type IntegrityRunRecord, parseJournalFile, replayJournal, sha256Bytes } from "../journal.ts";
import type { LockFile } from "../lock.ts";
import { computeIntegrityFlagContentHash, formatIntegrityScanFlagForBrief, type IntegrityScanFlag, listExistingChangedFiles } from "../pipeline.ts";
import { resolveEffectiveDiffBase } from "../pr.ts";
import { buildGeneralRuleBuilderInstruction, CATEGORY_GENERAL_RULE_THRESHOLD, getIntegrityJudgeOutputSchema, type IntegrityRule, normalizeRuleIds, type PublicFixtureCase, validateIntegrityJudgeOutput } from "../schemas.ts";
import { drawSeededInputCasesFromCommand, ensureFiniteInputGenCommand, inferOracleLanguageFromPath, type KeyOracleSpec, repairOracleAuthorsForDisagreements, resolveOracleDisagreementsWithArbiter } from "../stages.ts";
import { type CycleOutcome, isReviewRoundPendingFix, type PipelineContext, type PipelineStage, resolveBuilderCheckoutDir } from "./context.ts";

function baseIntegrityFlagId(flagId: string): string {
  return flagId.replace(/-\d+$/u, "");
}

interface CachedIntegrityKeepRuling {
  readonly flagId: string;
  readonly ruling: "KEEP";
  readonly rule?: IntegrityRule;
  readonly category?: string;
  readonly reason: string;
  readonly contentHash: string;
  readonly judgeModel?: string;
}

function extractDispatchedIntegrityFlagIds(
  briefBytes: Buffer,
  requestBytes: Buffer,
): ReadonlyArray<string> | null {
  if (
    briefBytes.byteLength < requestBytes.byteLength ||
    !briefBytes.subarray(0, requestBytes.byteLength).equals(requestBytes)
  ) {
    return null;
  }
  const suffixText = briefBytes.subarray(requestBytes.byteLength).toString("utf8");
  const claimsMarker = "\n## Builder's claims:";
  const claimsIdx = suffixText.indexOf(claimsMarker);
  const beforeClaims = claimsIdx === -1 ? suffixText : suffixText.slice(0, claimsIdx);
  const scanHeaderIdx = beforeClaims.indexOf("### Finding / Scan Context");
  if (scanHeaderIdx === -1) return null;
  const afterScanHeader = beforeClaims.slice(scanHeaderIdx);
  const earlierIdx = afterScanHeader.indexOf("\nEarlier rulings");
  const instructionsIdx = afterScanHeader.indexOf("\nInstructions:");
  const cutoff =
    earlierIdx !== -1 && (instructionsIdx === -1 || earlierIdx < instructionsIdx)
      ? earlierIdx
      : instructionsIdx;
  const scanSection = cutoff === -1 ? afterScanHeader : afterScanHeader.slice(0, cutoff);
  const ids: string[] = [];
  for (const line of scanSection.split("\n")) {
    const m = line.match(/^- \[([^\]]+)\]\s/u);
    if (m?.[1]) ids.push(m[1]);
  }
  return ids.length > 0 ? ids : null;
}

function buildIntegrityKeepCache(
  integrityRuns: ReadonlyArray<IntegrityRunRecord>,
  baseSha: string,
  expectedJudgeModel: string,
): Map<string, CachedIntegrityKeepRuling> {
  const byExactHash = new Map<string, CachedIntegrityKeepRuling>();
  const evictBaseId = (baseId: string): void => {
    for (const [k, v] of byExactHash.entries()) {
      if (baseIntegrityFlagId(v.flagId) === baseId) byExactHash.delete(k);
    }
  };
  for (const run of integrityRuns) {
    if (run.judgeModel && run.judgeModel !== expectedJudgeModel) continue;
    if (run.baseSha && run.baseSha !== baseSha) continue;
    const blockedBaseIds = new Set<string>();
    for (const r of run.rulings) {
      if (r.ruling !== "KEEP" || r.downgradedToNit === true) {
        blockedBaseIds.add(baseIntegrityFlagId(r.flagId));
      }
    }
    for (const b of blockedBaseIds) {
      evictBaseId(b);
    }
    for (const r of run.rulings) {
      if (r.ruling !== "KEEP" || r.downgradedToNit === true) continue;
      if (!r.contentHash) continue;
      if (blockedBaseIds.has(baseIntegrityFlagId(r.flagId))) continue;
      byExactHash.set(`${r.flagId}:${r.contentHash}`, {
        flagId: r.flagId,
        ruling: "KEEP",
        ...(r.rule ? { rule: r.rule } : {}),
        ...(r.category ? { category: r.category } : {}),
        reason: r.reason,
        contentHash: r.contentHash,
        ...(run.judgeModel ? { judgeModel: run.judgeModel } : {}),
      });
    }
  }
  return byExactHash;
}

function buildOracleSpecsFromKeyStage(
  oracles: ReadonlyArray<KeyOracleSpec>,
  lock: LockFile,
): ReadonlyArray<OracleSpec> {
  return oracles.map((o) => {
    const roleCfg = lock.roles[o.role];
    return {
      id: o.role,
      family: roleCfg.family,
      provider: roleCfg.provider,
      model: roleCfg.model,
      oracleSha256: sha256Bytes(Buffer.from(`${o.role}:${o.oracleCommand}:${o.rules.join(",")}`, "utf8")),
      runnerCommand: o.oracleCommand.trim().split(/\s+/u).filter(Boolean),
      rawCommand: o.oracleCommand,
    };
  });
}

export async function runVerificationCycle(
  ctx: PipelineContext,
  initialHeadSha: string,
  branch: string,
  baseBranch: string,
  initialClaims: ReadonlyArray<string> | undefined,
): Promise<CycleOutcome> {
  const { runId, opts, env, runPaths, proofRunner, sweepRunner, integrityScanner, maxProofFixRounds, maxGradeFixRounds, maxSweepFixRounds, maxIntegrityFixRounds, effectiveProofCommands, priorStoppedBeforeResume, append, checkpoint, stopCycle, ensureMcp, inStage, executeDurableFix } = ctx;
  let headSha = initialHeadSha;
  let claims = initialClaims;

  const checkHost: CheckLoopHost = {
    replayState: () => replayJournal(runPaths.journalPath).state,
    inStage,
    checkpoint,
    appendCompleted: (stage, payload) => append("transition_completed", stage, `${runId}:${stage}:completed`, payload),
    stopCycle,
    dispatchFix: (stage, fix) =>
      executeDurableFix({ stage, attempt: fix.attempt, headSha, branch, baseBranch, feedback: fix.feedback, failedRuleIds: fix.failedRuleIds, failingChecks: fix.failingChecks }),
  };

  while (true) {
    const state = replayJournal(runPaths.journalPath).state;

    // If a fix for proof/grade/sweep/integrity (or an owner-directed review fix) was interrupted by a stall,
    // crash, or builder_no_output, resume THAT fix first! Round-level review fixes are resumed inside runReviewLoop's onFix.
    if (
      state.pendingFix &&
      state.pendingFix.stage !== "ci_wait" &&
      state.pendingFix.stage !== "merge" &&
      !isReviewRoundPendingFix(state.pendingFix)
    ) {
      const pf = state.pendingFix;
      const resumed = await inStage(pf.stage, () =>
        executeDurableFix({
          stage: pf.stage, attempt: pf.attempt, headSha: pf.headSha, branch: pf.branch, baseBranch,
          feedback: pf.feedback, failedRuleIds: pf.failedRuleIds, failingChecks: pf.failingChecks, existingPending: pf,
        }),
      );
      headSha = resumed.newHeadSha;
      if (resumed.claims) claims = resumed.claims;
      continue;
    }

    const repoRoot = state.repoRoot!;
    const baseSha = state.baseSha!;
    const requestSha256 = state.requestSha256!;
    const { client, preflight } = await inStage("proof", () => ensureMcp("proof"));
    const lock = preflight.lock!;
    const caps = preflight.capabilities!;
    // Differential harness against base: first check on every build or fix head, so heads that later checks
    // reject or supersede are still compared. A fix restarts the cycle; it never spends a review round.
    // A refactor part is always checked (scope and zero difference), whatever the harness setting on this resume.
    if (state.splitParent?.refactorScope || harnessEnabled(opts.differentialHarness, env)) {
      const harnessHead = headSha;
      const harness = await inStage("harness", async () => {
        // After a base-drift merge, compare against the updated base, not the run's original one.
        const compareBaseSha = (state.mergeBaseUpdateCount ?? 0) > 0
          ? resolveEffectiveDiffBase(repoRoot, baseBranch, harnessHead, baseSha, env)
          : baseSha;
        return checkHarnessOnHead({
          runId, runDir: runPaths.runDir, journalPath: runPaths.journalPath, repoRoot, baseSha, headSha: harnessHead,
          state: replayJournal(runPaths.journalPath).state, env,
          ...(compareBaseSha !== baseSha ? { compareBaseSha } : {}),
          // Differences the allowed list missed go to the arbiter before any builder fix. A refactor part allows none.
          ...(state.splitParent?.refactorScope ? {} : {
            requestText: readFileSync(runPaths.requestPath, "utf8"),
            ruleVariants: (variants, setId) => ruleHarnessVariantsWithArbiter({
              runId, runDir: runPaths.runDir, requestPath: runPaths.requestPath, journalPath: runPaths.journalPath, repoRoot, baseSha,
              expectedRequestSha256: requestSha256, lock, capabilities: caps, client, state: replayJournal(runPaths.journalPath).state,
              waitPollTimeoutMs: opts.waitPollTimeoutMs, noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
              wallTimeoutMs: opts.checkerWallTimeoutMs, now: opts.nowMsFn, sleep: opts.sleepMsFn, runtimeMode: opts.checkerRuntimeMode,
              headSha: harnessHead, compareBaseSha,
            }, variants, setId),
            appendRuling: (payload) => append("harness_variants_ruled", "harness", `${runId}:harness:ruled:${payload.headSha.slice(0, 12)}:${payload.baseSha.slice(0, 12)}`, payload),
          }),
          ...(state.splitParent?.refactorScope ? {
            refactorScope: state.splitParent.refactorScope,
            // After a base-drift merge, upstream changes outside the scope are not the builder's: diff from the updated base.
            scopeBaseSha: (state.mergeBaseUpdateCount ?? 0) > 0
              ? resolveEffectiveDiffBase(repoRoot, baseBranch, harnessHead, baseSha, env)
              : baseSha,
          } : {}),
          append: (payload) => append("harness_recorded", "harness", `${runId}:harness:${payload.attempt}`, payload),
        });
      });
      if (harness.kind === "limit") {
        return stopCycle("harness", "harness_regressions_unresolved", harness.question, { headSha });
      }
      if (harness.kind === "fix") {
        const fixed = await inStage("harness", () =>
          executeDurableFix({ stage: "harness", attempt: harness.attempt, headSha: harnessHead, branch, baseBranch, feedback: harness.feedback }),
        );
        headSha = fixed.newHeadSha;
        if (fixed.claims) claims = fixed.claims;
        continue;
      }
    }

    const resumeHint = `Resume with \`fullsend resume ${runId} --extend-limit <N>\` or \`--answer "<guidance>"\`.`;

    const proofCheck = defineVerificationCheck({
      id: "proof",
      maxFixRounds: maxProofFixRounds,
      passedPayload: (p, sha) => ({ headSha: sha, summary: p.summary }),
      limitFix: (_s, latest, failedCount, sha) => ({ attempt: failedCount, feedback: `Proof failed on commit ${sha}: ${latest.failureReason ?? latest.summary}` }),
      run: async (s, sha): Promise<CheckRunOutcome> => {
        const attempt = s.proofs.length + 1;
        const proofOut = await proofRunner({
          runId, runDir: runPaths.runDir, repoRoot, baseSha, headSha: sha, attempt, commands: effectiveProofCommands,
        });
        append("proof_recorded", "proof", `${runId}:proof:${attempt}`, {
          attempt, headSha: sha, passed: proofOut.passed, commands: proofOut.commands, summary: proofOut.summary,
          failureReason: proofOut.failureReason || undefined,
        });
        if (!proofOut.passed) {
          if (proofOut.needsConfig) {
            return stopCycle(
              "proof", "proof_command_required",
              `No base-commit proof command was found at '${baseSha.slice(0, 12)}' (no scripts/check.py and no --proof-cmd provided). Resume with \`fullsend resume ${runId} --proof-cmd "<command>"\`.`,
              { headSha: sha },
            );
          }
          const failedCount = replayJournal(runPaths.journalPath).state.proofs.filter((p) => !p.passed).length;
          return {
            kind: "failed",
            failure: {
              failedCount,
              limitQuestion: `Proof failed on head ${sha.slice(0, 12)} after ${failedCount} attempt(s) (limit ${maxProofFixRounds}): ${proofOut.failureReason ?? proofOut.summary}. ${resumeHint}`,
              limitExtra: { headSha: sha },
              fix: { attempt: failedCount, feedback: `Proof failed on commit ${sha}: ${proofOut.failureReason ?? proofOut.summary}` },
            },
          };
        }
        return { kind: "passed", completedPayload: { headSha: sha, summary: proofOut.summary } };
      },
    });

    const gradeCheck = defineVerificationCheck({
      id: "grade",
      maxFixRounds: maxGradeFixRounds,
      passedPayload: (_p, sha) => ({ headSha: sha }),
      limitFix: (_s, latest, failedCount, sha) => ({
        attempt: failedCount,
        failedRuleIds: latest.failedRuleIds,
        feedback: latest.reason ?? `Answer-key grade failed on commit ${sha}. Failed rule IDs: ${latest.failedRuleIds.join(", ") || "(none)"}.`,
      }),
      run: async (postProofState): Promise<CheckRunOutcome> => {
      const attempt = postProofState.grades.length + 1;
      if (postProofState.keyStage?.decision === "skipped_no_contract") {
        append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
          attempt,
          headSha,
          status: "skipped_no_contract",
          failedRuleIds: [],
          reason:
            postProofState.keyStage.skipReason ??
            "Both independent cross-family key writers returned no_contract.",
        });
      } else {
        const keyStage = postProofState.keyStage;
        if (!keyStage || keyStage.decision !== "contract_required" || !keyStage.lockedSpec) {
          throw new Error("Grade stage requires a completed key stage decision with a locked spec.");
        }
        const lockedSpec = keyStage.lockedSpec;
        // S2: Mode was resolved once in runKeyStage (including the base-probe fallback); honor lockedSpec.gradeMode.
        const effectiveMode = lockedSpec.gradeMode;
        const candidateRunner = postProofState.build?.gradeRunner;

        if (!opts.grader) {
          let shimError: string | undefined;
          if (!candidateRunner) {
            shimError =
              `Builder did not report a structured grade_runner descriptor for locked entry point '${lockedSpec.entryPoint.name}' (${lockedSpec.entryPoint.kind}). Commit a tracked runner shim and submit grade_runner via t3_submit_output.`;
          } else {
            const shimCheck = await verifyRunnerShimOnCommit({
              repoRoot,
              commitSha: headSha,
              workRoot: join(runPaths.runDir, "shim-verify"),
              runDir: runPaths.runDir,
              runner: candidateRunner,
              fixtures: lockedSpec.publicFixtures,
              label: "candidate runner shim",
              ...(effectiveMode === "oracle-grade"
                ? { forbiddenEntryExtensions: oracleFileExtensions(lockedSpec.oracleFiles ?? []) }
                : {}),
            });
            if (!shimCheck.ok) {
              shimError = `Candidate runner shim verification failed on commit ${headSha.slice(0, 12)}: ${shimCheck.reason}`;
            }
          }
          if (shimError) {
            append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
              attempt,
              headSha,
              status: "failed",
              backend: "local",
              failedRuleIds: ["runner_shim_invalid"],
              canaryLeaked: false,
              reason: shimError,
            });
            const failedCount = replayJournal(runPaths.journalPath).state.grades.filter((g) => g.status === "failed").length;
            return {
              kind: "failed",
              failure: {
                failedCount,
                limitQuestion: `Candidate runner shim verification failed on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s): ${shimError}. ${resumeHint}`,
                limitExtra: { headSha, failedRuleIds: ["runner_shim_invalid"] },
                fix: { attempt: failedCount, failedRuleIds: ["runner_shim_invalid"], feedback: shimError },
              },
            };
          }
        }

        const effectiveRunnerCommand = candidateRunner
          ? formatEffectiveRunnerCommand(candidateRunner, { repoRoot, commitSha: headSha, runDir: runPaths.runDir })
          : undefined;
        const effectiveBaseRunnerCommand = lockedSpec.baseRunner
          ? formatEffectiveRunnerCommand(lockedSpec.baseRunner, { repoRoot, commitSha: baseSha, runDir: runPaths.runDir })
          : undefined;
        const effectiveInputGen = lockedSpec.inputGenCommand
          ? ensureFiniteInputGenCommand(lockedSpec.inputGenCommand, runPaths.runDir)
          : undefined;
        const effectiveOracleFiles = effectiveMode === "oracle-grade" ? lockedSpec.oracleFiles : undefined;
        const requiredRules = normalizeRuleIds(lockedSpec.rules);

        const existingResolutionsPath =
          postProofState.oracleResolutionsPath ?? lockedSpec.resolutionsPath ?? undefined;
        const gradeOracleAmbiguityResumptions = postProofState.stopResumptions.filter(
          (r) => r.stage === "grade" && r.stopReason === "key_oracle_ambiguous",
        );
        const pinnedGradeSeed =
          postProofState.pinnedGradeDraws?.[`${headSha}:${attempt}`] ??
          (priorStoppedBeforeResume?.stage === "grade" &&
          (priorStoppedBeforeResume.stopReason === "key_oracle_ambiguous" ||
            priorStoppedBeforeResume.stopReason === "non_finite_number") &&
          priorStoppedBeforeResume.drawSeed
            ? priorStoppedBeforeResume.drawSeed
            : undefined);

        const activeGrader: Grader =
          opts.grader ??
          new KeytoolGrader({
            mode: effectiveMode,
            runnerCommand: effectiveRunnerCommand,
            baseRunnerCommand: effectiveBaseRunnerCommand,
            inputGen: effectiveInputGen,
            ...(existingResolutionsPath ? { resolutionsPath: existingResolutionsPath } : {}),
            receiptOutDir: join(runPaths.runDir, "grade-receipts"),
            env,
          });

        if (activeGrader instanceof KeytoolGrader && !activeGrader.isConfigured()) {
          throw new Error(
            `Grade stage cannot configure the keytool grader for locked mode '${effectiveMode}' on ${headSha.slice(0, 12)} (missing runner, input generator or base runner).`,
          );
        }

        if (effectiveRunnerCommand) {
          append("grade_plan_recorded", "grade", `${runId}:grade:plan:${attempt}:${headSha.slice(0, 12)}`, {
            headSha,
            mode: effectiveMode,
            runnerCommand: effectiveRunnerCommand,
            ...(effectiveBaseRunnerCommand ? { baseRunnerCommand: effectiveBaseRunnerCommand } : {}),
            ...(effectiveInputGen ? { inputGen: effectiveInputGen } : {}),
            ...(effectiveOracleFiles && effectiveOracleFiles.length > 0
              ? { oracleFiles: effectiveOracleFiles }
              : {}),
            ...(pinnedGradeSeed ? { drawSeed: pinnedGradeSeed } : {}),
            ...(existingResolutionsPath ? { resolutionsPath: existingResolutionsPath } : {}),
            requiredRules,
          });
        }

        const buildGradeRequest = (reqOpts?: {
          readonly oracleACmd?: string | null;
          readonly oracleBCmd?: string | null;
          readonly oracleFiles?: ReadonlyArray<string>;
          readonly seed?: string;
          readonly resolutionsPath?: string;
        }): GradeRequest => {
          const keyOracles: KeyOracleSpec[] = [];
          const cmdA = reqOpts?.oracleACmd !== undefined ? reqOpts.oracleACmd : keyStage.keyWriterA.oracleCommand;
          const cmdB = reqOpts?.oracleBCmd !== undefined ? reqOpts.oracleBCmd : keyStage.keyWriterB.oracleCommand;
          if (cmdA) {
            keyOracles.push({
              role: "key_writer_a",
              family: keyStage.keyWriterA.family,
              oracleCommand: cmdA,
              rules: requiredRules,
              reason: keyStage.keyWriterA.reason,
            });
          }
          if (cmdB) {
            keyOracles.push({
              role: "key_writer_b",
              family: keyStage.keyWriterB.family,
              oracleCommand: cmdB,
              rules: requiredRules,
              reason: keyStage.keyWriterB.reason,
            });
          }
          const files = reqOpts?.oracleFiles ?? effectiveOracleFiles;
          const resPath = reqOpts?.resolutionsPath ?? existingResolutionsPath;
          const existingSharedBrief = join(runPaths.runDir, "shared-brief.md");
          const sharedFiles = [
            // R-P22: the canonical runner-protocol frame is shared on every oracle grade.
            writeRunnerProtocolFrame(runPaths.runDir),
            ...(keyStage.lockedSpec
              ? [
                  existsSync(existingSharedBrief)
                    ? existingSharedBrief
                    : writeSharedContractBrief(runPaths.runDir, {
                        ...keyStage.lockedSpec,
                        includeProtocolSnippet: false,
                      }),
                ]
              : []),
          ];
          const effectiveBaseSha =
            (postProofState.mergeBaseUpdateCount ?? 0) > 0
              ? resolveEffectiveDiffBase(repoRoot, baseBranch, headSha, baseSha, env)
              : baseSha;
          return {
            runId,
            repoRoot,
            baseCommitSha: baseSha,
            // Keep copy-check discounting pinned to the locked oracle base (baseCommitSha), while
            // selecting changed candidate files against effectiveBaseSha after base-drift merges.
            headCommitSha: headSha,
            requestSha256,
            oracles: buildOracleSpecsFromKeyStage(keyOracles, lock),
            ...(files && files.length > 0 ? { oracleFiles: files } : {}),
            ...(requiredRules.length > 0 ? { requiredRules } : {}),
            ...(reqOpts?.seed ? { seed: reqOpts.seed } : {}),
            ...(resPath ? { resolutionsPath: resPath } : {}),
            requestPath: runPaths.requestPath,
            sharedFiles,
            trackedFiles: listExistingChangedFiles(repoRoot, effectiveBaseSha, headSha),
            attempt,
          };
        };

        let activeGradeReq = buildGradeRequest({
          ...(pinnedGradeSeed ? { seed: pinnedGradeSeed } : {}),
          ...(existingResolutionsPath ? { resolutionsPath: existingResolutionsPath } : {}),
        });
        let finalOracleFilesForPlan = effectiveOracleFiles;
        let gradeRes: GradeResult | undefined;
        try {
          gradeRes = await activeGrader.grade(activeGradeReq);
        } catch (gradeErr) {
          if (gradeErr instanceof NonFiniteNumberError) {
            const failedSeed = gradeErr.drawSeed ?? pinnedGradeSeed;
            if (failedSeed && postProofState.pinnedGradeDraws?.[`${headSha}:${attempt}`] !== failedSeed) {
              append(
                "grade_draw_pinned",
                "grade",
                `${runId}:grade:draw-pinned:${headSha.slice(0, 12)}:a${attempt}`,
                {
                  headSha,
                  attempt,
                  drawSeed: failedSeed,
                },
              );
            }
            throw gradeErr;
          }
          if (!(gradeErr instanceof GradeOracleDisagreementError)) {
            throw gradeErr;
          }
          // Item 5: keytool exit 3 at grade follows the EXACT same path as pre-build cross-check:
          // pin draw seed durably -> 1 independent isolated author repair on separate paths validated against full draw ->
          // replay exact --seed -> per-case third-family arbiter -> replay --seed --resolutions.
          const oraclesDir = join(runPaths.runDir, "oracles");
          const oracleRunArgs = {
            runId,
            runDir: runPaths.runDir,
            requestPath: runPaths.requestPath,
            journalPath: runPaths.journalPath,
            repoRoot,
            baseSha,
            expectedRequestSha256: requestSha256,
            lock,
            capabilities: caps,
            client,
            oraclesDir,
          };
          let activeReport: OracleDisagreementReport = gradeErr.report;
          if (postProofState.pinnedGradeDraws?.[`${headSha}:${attempt}`] !== activeReport.drawSeed) {
            append(
              "grade_draw_pinned",
              "grade",
              `${runId}:grade:draw-pinned:${headSha.slice(0, 12)}:a${attempt}`,
              {
                headSha,
                attempt,
                drawSeed: activeReport.drawSeed,
              },
            );
          }
          const gradeOwnerClarifications = gradeOracleAmbiguityResumptions.flatMap((r) => (r.answer ? [r.answer] : []));
          const gradeOwnerSection =
            gradeOwnerClarifications.length > 0
              ? buildOwnerClarificationsSection(gradeOwnerClarifications)
              : undefined;
          const resumeGen = gradeOracleAmbiguityResumptions.length;
          const resumeBriefSuffix = resumeGen > 0 ? `-r${resumeGen}` : "";
          const resumeCidSuffix = resumeGen > 0 ? `:r${resumeGen}` : "";

          const lockedOracleACmd = keyStage.keyWriterA.oracleCommand;
          const lockedOracleBCmd = keyStage.keyWriterB.oracleCommand;
          const lockedOracleFiles = effectiveOracleFiles;
          let activeOracleACmd = lockedOracleACmd;
          let activeOracleBCmd = lockedOracleBCmd;
          let activeOracleFiles = lockedOracleFiles;
          let activeResolutionsPath = existingResolutionsPath;

          // Step 1: 1 independent isolated author repair when Phase 4b oracle files exist on disk.
          // Writes repaired candidates to separate immutable paths and validates on the FULL pinned draw
          // (public fixtures + full drawn cases + disagreement cases) so a broken repair NEVER corrupts locked oracles.
          if (
            effectiveMode === "oracle-grade" &&
            lockedSpec &&
            lockedOracleFiles &&
            lockedOracleFiles.length >= 2 &&
            lockedOracleACmd &&
            lockedOracleBCmd
          ) {
            const rawDisagreementCasesJson = `[${activeReport.disagreements
              .map((d) => {
                const rawInput = d.input_json ?? JSON.stringify(d.input);
                return `{"layer":${JSON.stringify(d.layer)},"rule":${JSON.stringify(d.rule_a)},"input":${rawInput}}`;
              })
              .join(",")}]`;
            const rawValidationSources: string[] = [
              JSON.stringify(lockedSpec.publicFixtures),
              rawDisagreementCasesJson,
            ];
            let fullDrawReplayErr: string | undefined;
            if (effectiveInputGen) {
              const fullDraw = await drawSeededInputCasesFromCommand(
                effectiveInputGen,
                activeReport.drawSeed,
                attempt,
                requiredRules,
                repoRoot,
              );
              if (!fullDraw.ok) {
                fullDrawReplayErr = `Failed to replay pinned grade draw (seed=${activeReport.drawSeed}, attempt=${attempt}) via ${effectiveInputGen}: ${fullDraw.reason}`;
              } else {
                rawValidationSources.push(fullDraw.rawStdout);
              }
            }
            if (fullDrawReplayErr) {
              return stopCycle("grade", "key_oracle_protocol_failed", fullDrawReplayErr, {
                  headSha,
                  drawSeed: activeReport.drawSeed,
                  disagreementIds: activeReport.disagreements.map((d) => d.id),
                  error: fullDrawReplayErr,
                });
            }
            const mergedValidation = await mergeRawCasesWithPython({ rawSources: rawValidationSources });
            if (!mergedValidation.ok) {
              const mergeErr = `Failed to assemble full grade-repair validation batch (seed=${activeReport.drawSeed}, attempt=${attempt}): ${mergedValidation.reason}`;
              return stopCycle("grade", "key_oracle_protocol_failed", mergeErr, {
                  headSha,
                  drawSeed: activeReport.drawSeed,
                  disagreementIds: activeReport.disagreements.map((d) => d.id),
                  error: mergeErr,
                });
            }
            const validationCases: PublicFixtureCase[] = [
              ...lockedSpec.publicFixtures,
              ...activeReport.disagreements.map((d) => ({ layer: d.layer, rule: d.rule_a, input: d.input })),
            ];
            const pathA = lockedOracleFiles[0]!;
            const pathB = lockedOracleFiles[1]!;
            const repairPathPrefix = `grade-repair-${headSha.slice(0, 12)}-a${attempt}${resumeBriefSuffix}`;
            const repaired = await repairOracleAuthorsForDisagreements({
              ...oracleRunArgs,
              lockedSpec,
              disagreements: activeReport.disagreements,
              validationCases,
              validationPayloadJson: mergedValidation.runnerPayloadJson,
              validationExpectedCount: mergedValidation.caseCount,
              outputPathPrefix: repairPathPrefix,
              existingOracleA: {
                language: inferOracleLanguageFromPath(pathA),
                path: pathA,
                command: lockedOracleACmd,
              },
              existingOracleB: {
                language: inferOracleLanguageFromPath(pathB),
                path: pathB,
                command: lockedOracleBCmd,
              },
              briefIdPrefix: `grade-oracle-repair-${headSha.slice(0, 12)}-a${attempt}${resumeBriefSuffix}`,
              cidPrefix: `fullsend:${runId}:grade:oracle-disagreement-repair:${headSha}:${activeReport.drawSeed}:a${attempt}${resumeCidSuffix}`,
              waitPollTimeoutMs: opts.waitPollTimeoutMs,
              noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
              wallTimeoutMs: opts.checkerWallTimeoutMs,
              now: opts.nowMsFn,
              sleep: opts.sleepMsFn,
              runtimeMode: opts.checkerRuntimeMode,
              preserveExistingLanguage: true,
              ...(gradeOwnerSection ? { ownerClarificationSection: gradeOwnerSection } : {}),
            });
            const candidateOracleACmd = repaired.oracleA.command;
            const candidateOracleBCmd = repaired.oracleB.command;
            const candidateOracleFiles = [repaired.oracleA.path, repaired.oracleB.path];

            const candidateGradeReq = buildGradeRequest({
              oracleACmd: candidateOracleACmd,
              oracleBCmd: candidateOracleBCmd,
              oracleFiles: candidateOracleFiles,
              seed: activeReport.drawSeed,
              resolutionsPath: activeResolutionsPath,
            });
            try {
              gradeRes = await activeGrader.grade(candidateGradeReq);
              activeGradeReq = candidateGradeReq;
              activeOracleACmd = candidateOracleACmd;
              activeOracleBCmd = candidateOracleBCmd;
              activeOracleFiles = candidateOracleFiles;
              finalOracleFilesForPlan = activeOracleFiles;
              append(
                "oracle_disagreements_resolved",
                "grade",
                `${runId}:grade:oracle-repaired:${headSha.slice(0, 12)}:a${attempt}${resumeCidSuffix}`,
                {
                  phase: "grade",
                  headSha,
                  attempt,
                  drawSeed: activeReport.drawSeed,
                  resolvedByAuthorRepair: true,
                  oracleACommand: activeOracleACmd,
                  oracleBCommand: activeOracleBCmd,
                  oracleFiles: activeOracleFiles,
                },
              );
            } catch (afterRepairErr) {
              if (afterRepairErr instanceof GradeOracleDisagreementError) {
                // Candidate repaired oracles passed full-draw protocol and narrowed disagreements -> adopt them for arbitration.
                activeOracleACmd = candidateOracleACmd;
                activeOracleBCmd = candidateOracleBCmd;
                activeOracleFiles = candidateOracleFiles;
                finalOracleFilesForPlan = activeOracleFiles;
                activeReport = afterRepairErr.report;
              } else {
                // Candidate repair failed protocol on the full pinned draw -> keep untouched locked oracles for arbitration!
                activeOracleACmd = lockedOracleACmd;
                activeOracleBCmd = lockedOracleBCmd;
                activeOracleFiles = lockedOracleFiles;
                finalOracleFilesForPlan = lockedOracleFiles;
              }
            }
          }

          // Step 2: Per-case third-family arbiter ruling for any remaining disagreements.
          if (!gradeRes) {
            const entryPoint = lockedSpec.entryPoint;
            const arbRes = await resolveOracleDisagreementsWithArbiter({
              ...oracleRunArgs,
              journalStage: "grade",
              phase: "grade",
              entryPoint,
              rules: requiredRules,
              modelA: activeReport.modelA,
              modelB: activeReport.modelB,
              disagreements: activeReport.disagreements,
              briefId: `grade-oracle-arbiter-${headSha.slice(0, 12)}-a${attempt}${resumeBriefSuffix}`,
              clientRequestId: `fullsend:${runId}:grade:oracle-arbiter:${headSha}:${activeReport.drawSeed}:a${attempt}${resumeCidSuffix}`,
              transitionId: `${runId}:grade:oracle-disagreements-resolved:${headSha.slice(0, 12)}:a${attempt}${resumeCidSuffix}`,
              headSha,
              attempt,
              drawSeed: activeReport.drawSeed,
              ...(activeOracleACmd ? { oracleACommand: activeOracleACmd } : {}),
              ...(activeOracleBCmd ? { oracleBCommand: activeOracleBCmd } : {}),
              ...(activeOracleFiles && activeOracleFiles.length > 0 ? { oracleFiles: activeOracleFiles } : {}),
              waitPollTimeoutMs: opts.waitPollTimeoutMs,
              noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
              wallTimeoutMs: opts.checkerWallTimeoutMs,
              now: opts.nowMsFn,
              sleep: opts.sleepMsFn,
              runtimeMode: opts.checkerRuntimeMode,
              ...(gradeOwnerSection ? { ownerClarificationSection: gradeOwnerSection } : {}),
            });
            if (arbRes.status === "ambiguous") {
              const ambIds = arbRes.ambiguousRulings.map((r) => r.id);
              return stopCycle(
                  "grade",
                  "key_oracle_ambiguous",
                  `Independent oracles disagreed on grade draw seed '${activeReport.drawSeed}' and the third-family arbiter ruled ${ambIds.length} case(s) ambiguous (${ambIds.join(", ")}): ${arbRes.reason}. Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
                  {
                    headSha,
                    drawSeed: activeReport.drawSeed,
                    disagreementIds: ambIds,
                    reason: arbRes.reason,
                  },
                );
            }
            activeResolutionsPath = arbRes.resolutionsPath;
            finalOracleFilesForPlan = activeOracleFiles;
            activeGradeReq = buildGradeRequest({
              oracleACmd: activeOracleACmd,
              oracleBCmd: activeOracleBCmd,
              oracleFiles: activeOracleFiles,
              seed: activeReport.drawSeed,
              resolutionsPath: activeResolutionsPath,
            });
            try {
              gradeRes = await activeGrader.grade(activeGradeReq);
            } catch (postArbErr) {
              if (postArbErr instanceof GradeOracleDisagreementError) {
                const remainingIds = postArbErr.report.disagreements.map((d) => d.id);
                return stopCycle(
                    "grade",
                    "key_oracle_protocol_failed",
                    `Oracles still reported unresolved disagreement(s) (${remainingIds.join(", ")}) after author repair and third-family arbiter resolutions on draw seed '${postArbErr.report.drawSeed}' (possible non-deterministic oracle). Resume with \`fullsend resume ${runId}\`.`,
                    {
                      headSha,
                      drawSeed: postArbErr.report.drawSeed,
                      disagreementIds: remainingIds,
                      error: postArbErr.message,
                    },
                  );
              }
              throw postArbErr;
            }
          }
        }
        assertCommitLockedGradeResult(activeGradeReq, gradeRes);

        const recordedDrawSeed = gradeRes.drawSeed ?? activeGradeReq.seed;
        const recordedResolutionsPath = activeGradeReq.resolutionsPath;
        if (
          effectiveRunnerCommand &&
          (recordedDrawSeed || recordedResolutionsPath || finalOracleFilesForPlan !== effectiveOracleFiles)
        ) {
          append("grade_plan_recorded", "grade", `${runId}:grade:plan:final:${attempt}:${headSha.slice(0, 12)}`, {
            headSha,
            mode: effectiveMode,
            runnerCommand: effectiveRunnerCommand,
            ...(effectiveBaseRunnerCommand ? { baseRunnerCommand: effectiveBaseRunnerCommand } : {}),
            ...(effectiveInputGen ? { inputGen: effectiveInputGen } : {}),
            ...(finalOracleFilesForPlan && finalOracleFilesForPlan.length > 0
              ? { oracleFiles: finalOracleFilesForPlan }
              : {}),
            ...(recordedDrawSeed ? { drawSeed: recordedDrawSeed } : {}),
            ...(recordedResolutionsPath ? { resolutionsPath: recordedResolutionsPath } : {}),
            requiredRules,
          });
        }

        // R-P21: rule IDs alone can't tell the builder what output the oracles expect, so a failed oracle grade also
        // shows the failed rules' public fixtures. Built before the grade is journaled and stored as its `reason`, so a
        // resume or a limit extension replays the same feedback.
        const ruleList = gradeRes.failedRuleIds.join(", ");
        const fixtureFeedback =
          !gradeRes.accepted && !gradeRes.copyMatches && effectiveMode === "oracle-grade" && candidateRunner
            ? await describePublicFixtureMismatches({
                repoRoot,
                commitSha: headSha,
                workRoot: join(runPaths.runDir, "fixture-feedback"),
                runDir: runPaths.runDir,
                runner: candidateRunner,
                oracles: activeGradeReq.oracles,
                fixtures: lockedSpec.publicFixtures,
                failedRuleIds: gradeRes.failedRuleIds,
              })
            : undefined;
        // R-P22: a copy flag reaches the builder as itself (file + oracle), never as every rule failing.
        const failureFeedback = gradeRes.copyMatches
          ? describeOracleCopyDetected(headSha, gradeRes.copyMatches)
          : `Answer-key grade failed on commit ${headSha}. Failed rule IDs: ${ruleList || "(none)"}.${fixtureFeedback ? `\n\n${fixtureFeedback}` : ""}`;
        append("grade_recorded", "grade", `${runId}:grade:${attempt}`, {
          attempt,
          headSha: gradeRes.headCommitSha,
          status: gradeRes.accepted ? "passed" : "failed",
          backend: gradeRes.backend,
          keySha256: gradeRes.keySha256,
          casesSha256: gradeRes.casesSha256,
          ...(recordedDrawSeed ? { drawSeed: recordedDrawSeed } : {}),
          ...(recordedResolutionsPath ? { resolutionsPath: recordedResolutionsPath } : {}),
          failedRuleIds: gradeRes.failedRuleIds,
          canaryLeaked: gradeRes.canaryLeaked,
          ...(gradeRes.receiptPath ? { receiptPath: gradeRes.receiptPath } : {}),
          ...(gradeRes.accepted ? {} : { reason: failureFeedback }),
          ...(gradeRes.copyMatches ? { copyMatches: gradeRes.copyMatches } : {}),
        });

        if (!gradeRes.accepted) {
          const failedCount = replayJournal(runPaths.journalPath).state.grades.filter((g) => g.status === "failed").length;
          return {
            kind: "failed",
            failure: {
              failedCount,
              limitQuestion: `Grading failed on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s) (failed rules: ${ruleList || "canary/unknown"}). ${resumeHint}`,
              limitExtra: { headSha, failedRuleIds: gradeRes.failedRuleIds },
              fix: { attempt: failedCount, failedRuleIds: gradeRes.failedRuleIds, feedback: failureFeedback },
            },
          };
        }
      }
      return { kind: "passed", completedPayload: { headSha } };
      },
    });

    const sweepCheck = defineVerificationCheck({
      id: "sweep",
      maxFixRounds: maxSweepFixRounds,
      passedPayload: (sw, sha) => ({ headSha: sha, status: sw.status }),
      limitFix: (_s, latest, failedCount, sha) => ({
        attempt: failedCount,
        feedback: `Regression sweep failed on commit ${sha}: ${latest.reason}${latest.unexplainedGroups.length > 0 ? ` (unexplained: ${latest.unexplainedGroups.join(", ")})` : ""}`,
      }),
      run: async (postGradeState, sha): Promise<CheckRunOutcome> => {
        const attempt = postGradeState.sweeps.length + 1;
        const sweepDiffBase =
          (postGradeState.mergeBaseUpdateCount ?? 0) > 0
            ? resolveEffectiveDiffBase(repoRoot, baseBranch, sha, baseSha, env)
            : baseSha;
        const sweepOut = await sweepRunner({
          runId, repoRoot: resolveBuilderCheckoutDir(postGradeState), baseSha: sweepDiffBase, headSha: sha, baseBranch,
          sweepConfig: postGradeState.sweepConfig, gatePath: opts.gatePath, env, attempt,
        });
        const unexplained = sweepOut.unexplainedGroups ?? [];
        const sweepPassed = sweepOut.status === "skipped" || (sweepOut.status === "passed" && unexplained.length === 0);
        append("sweep_recorded", "sweep", `${runId}:sweep:${attempt}`, {
          attempt, headSha: sha, status: sweepPassed ? sweepOut.status : "failed", reason: sweepOut.reason,
          contractPath: sweepOut.contractPath || undefined, groups: sweepOut.groups ?? [], unexplainedGroups: unexplained,
        });
        if (!sweepPassed) {
          if (sweepOut.needsAdapter) {
            return stopCycle(
              "sweep", "sweep_adapter_required",
              `A regression sweep is required for this change (${sweepOut.reason}), but no sweep configuration was supplied. Resume with \`fullsend resume ${runId} --sweep-dir <work folder> --sweep-new-cmd "<cmd>"\`.`,
              { headSha: sha, contractPath: sweepOut.contractPath, unexplainedGroups: unexplained },
            );
          }
          const failedCount = replayJournal(runPaths.journalPath).state.sweeps.filter((s) => s.status === "failed").length;
          return {
            kind: "failed",
            failure: {
              failedCount,
              limitQuestion: `Regression sweep found unexplained groups on head ${sha.slice(0, 12)} (${unexplained.join(", ") || sweepOut.reason}) after ${failedCount} attempt(s). ${resumeHint}`,
              limitExtra: { headSha: sha, unexplainedGroups: unexplained },
              fix: { attempt: failedCount, feedback: `Regression sweep failed on commit ${sha}: ${sweepOut.reason}${unexplained.length > 0 ? ` (unexplained: ${unexplained.join(", ")})` : ""}` },
            },
          };
        }
        return { kind: "passed", completedPayload: { headSha: sha, status: sweepOut.status } };
      },
    });

    const integrityCheck = defineVerificationCheck({
      id: "integrity",
      maxFixRounds: maxIntegrityFixRounds,
      passedPayload: (_i, sha) => ({ headSha: sha }),
      limitFix: (s, latest, failedCount, sha) => {
        const blocking = latest.rulings.filter((r) => r.ruling === "REPLACE" || r.ruling === "REVERT");
        const resumedTriggeredCats = [
          ...new Set(blocking.map((b) => b.category).filter((c): c is string => Boolean(c && s.generalRuleCategories.includes(c)))),
        ];
        const resumedGeneralRule =
          resumedTriggeredCats.length > 0 ? `\n\n${buildGeneralRuleBuilderInstruction(resumedTriggeredCats)}` : "";
        return {
          attempt: failedCount,
          feedback: `Test-integrity rulings require changes on commit ${sha}:\n${blocking.map((b) => `- ${b.flagId} ${b.ruling}${b.rule ? ` ${b.rule}` : ""}${b.category ? ` (category=${b.category})` : ""}: ${b.reason}${b.alternative ? ` Alternative: ${b.alternative}` : ""}`).join("\n")}${resumedGeneralRule}`,
        };
      },
      run: async (postSweepState): Promise<CheckRunOutcome> => {
      const attempt = postSweepState.integrityRuns.length + 1;
      const integrityDiffBase =
        (postSweepState.mergeBaseUpdateCount ?? 0) > 0
          ? resolveEffectiveDiffBase(repoRoot, baseBranch, headSha, baseSha, env)
          : baseSha;
      const scan = await integrityScanner({
        runId,
        runDir: runPaths.runDir,
        repoRoot,
        baseSha: integrityDiffBase,
        headSha,
        attempt,
      });
      if (scan.flags.length === 0) {
        append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
          attempt,
          headSha,
          baseSha: integrityDiffBase,
          status: "clean",
          flags: [],
          rulings: [],
          cachedFlagIds: [],
          judgedFlagIds: [],
        });
      } else {
        // Item 13: Reuse genuine KEEP rulings cached by flag content hash from earlier attempts in this run.
        const expectedJudgeModel =
          effectiveAssignment(postSweepState, "integrity_judge", lock)?.model ?? lock.roles.integrity_judge.model;
        const keepCache = buildIntegrityKeepCache(postSweepState.integrityRuns, integrityDiffBase, expectedJudgeModel);
        const enrichedFlags = scan.flags.map((f) => ({
          flag: f,
          contentHash: f.cacheable === false ? undefined : computeIntegrityFlagContentHash(integrityDiffBase, f),
        }));
        const cachedByFlagId = new Map<string, CachedIntegrityKeepRuling>();
        let flagsToJudge: Array<{ readonly flag: IntegrityScanFlag; readonly contentHash?: string }> = [];
        const integrityCid = `fullsend:${runId}:integrity:${attempt}:${headSha}`;
        const existingIntegrityChecker = postSweepState.checkers[integrityCid];
        let reusedExistingBrief:
          | {
              readonly briefId: string;
              readonly briefPath: string;
              readonly briefSha256: string;
              readonly requestSha256: string;
            }
          | undefined;
        let existingDispatchedFlagIds: Set<string> | null = null;
        if (existingIntegrityChecker?.briefId && existingIntegrityChecker.briefSha256) {
          const candidateBriefPath = join(runPaths.runDir, "briefs", `${existingIntegrityChecker.briefId}.md`);
          if (existsSync(candidateBriefPath)) {
            const candidateBytes = readFileSync(candidateBriefPath);
            if (sha256Bytes(candidateBytes) === existingIntegrityChecker.briefSha256) {
              reusedExistingBrief = {
                briefId: existingIntegrityChecker.briefId,
                briefPath: candidateBriefPath,
                briefSha256: existingIntegrityChecker.briefSha256,
                requestSha256: existingIntegrityChecker.requestSha256 ?? requestSha256,
              };
              // Recover exact dispatched flag IDs strictly from the verified code-assembled scan section
              // (never matching against the verbatim user request or builder claims!).
              const extracted = extractDispatchedIntegrityFlagIds(
                candidateBytes,
                readFileSync(runPaths.requestPath),
              );
              existingDispatchedFlagIds = extracted ? new Set(extracted) : null;
            }
          }
        }

        if (reusedExistingBrief && existingDispatchedFlagIds === null) {
          // Unrecognized existing brief format: fail safe by requiring all scanned flags from the existing checker.
          flagsToJudge = [...enrichedFlags];
        } else {
          for (const entry of enrichedFlags) {
            if (existingDispatchedFlagIds?.has(entry.flag.id)) {
              // This flag was explicitly dispatched to the existing checker (e.g. legacy completed REVERT):
              // NEVER skip it via an older cache entry!
              flagsToJudge.push(entry);
              continue;
            }
            if (entry.flag.cacheable === false || !entry.contentHash) {
              flagsToJudge.push(entry);
              continue;
            }
            const hit = keepCache.get(`${entry.flag.id}:${entry.contentHash}`);
            if (hit) {
              cachedByFlagId.set(entry.flag.id, hit);
            } else {
              flagsToJudge.push(entry);
            }
          }
        }

        const cachedKeepRuling = (
          flagId: string,
          cached: NonNullable<ReturnType<typeof cachedByFlagId.get>>,
          contentHash: string | undefined,
        ) => ({
          flagId,
          ruling: "KEEP" as const,
          ...(cached.rule ? { rule: cached.rule } : {}),
          ...(cached.category ? { category: cached.category } : {}),
          ...(contentHash ? { contentHash } : {}),
          reason: cached.reason,
          alternative: null,
        });

        if (flagsToJudge.length === 0) {
          const mergedCachedRulings = enrichedFlags.map(({ flag, contentHash }) =>
            cachedKeepRuling(flag.id, cachedByFlagId.get(flag.id)!, contentHash),
          );
          append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
            attempt,
            headSha,
            baseSha: integrityDiffBase,
            status: "passed",
            flags: scan.flags.map((f) => f.id),
            rulings: mergedCachedRulings,
            cachedFlagIds: scan.flags.map((f) => f.id),
            judgedFlagIds: [],
            judgeModel: expectedJudgeModel,
          });
        } else {
          const expectedFlagIds = flagsToJudge.map((e) => e.flag.id);
          const flagLines = flagsToJudge.map((e) => formatIntegrityScanFlagForBrief(e.flag)).join("\n\n");
          const earlierRulingsSection =
            cachedByFlagId.size > 0
              ? `\n\nEarlier rulings (reused from cache for ${cachedByFlagId.size} unchanged KEEP flag(s); judge ONLY the ${flagsToJudge.length} flag(s) listed above and do NOT include cached IDs in \`rulings\`):\n${[...cachedByFlagId.values()].map((c) => `* ${c.flagId} KEEP${c.rule ? ` ${c.rule}` : ""}: ${c.reason}`).join("\n")}`
              : "\n\nEarlier rulings: none";
          const briefId = `integrity-${attempt}-${headSha.slice(0, 12)}`;
          const briefRef =
            reusedExistingBrief ??
            (() => {
              const assembled = assembleBrief({
                runDir: runPaths.runDir,
                requestPath: runPaths.requestPath,
                expectedRequestSha256: requestSha256,
                role: "integrity_judge",
                briefId,
                baseSha: integrityDiffBase,
                headSha,
                findingContext: `Test-integrity scan flags:\n${flagLines}${earlierRulingsSection}`,
                builderClaims: claims,
              });
              return {
                briefId: assembled.briefId,
                briefPath: assembled.briefPath,
                briefSha256: assembled.briefSha256,
                requestSha256: assembled.requestSha256,
              };
            })();
          // R-P14 + PY-1 ("code owns the judge's answer shape"): constrain flag_id to an enum of scanned IDs,
          // require rule (R1..R8) and non-empty alternative on REPLACE/REVERT, keep builder claims in separate
          // claim_rulings, and validate inside runChecker BEFORE cleanup so misses route through repair -> retry -> stop.
          const checked = await runChecker({
            runId,
            runDir: runPaths.runDir,
            requestPath: runPaths.requestPath,
            journalPath: runPaths.journalPath,
            repoRoot,
            role: "integrity_judge",
            commitSha: headSha,
            baseSha: integrityDiffBase,
            brief: briefRef,
            lock,
            capabilities: caps,
            client,
            clientRequestId: integrityCid,
            outputSchemaOverride: getIntegrityJudgeOutputSchema({
              expectedFlagIds,
              includeClaimRulings: true,
            }),
            validateOutputOverride: (raw) =>
              validateIntegrityJudgeOutput(raw, {
                expectedFlagIds,
              }),
            waitPollTimeoutMs: opts.waitPollTimeoutMs,
            noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
            wallTimeoutMs: opts.checkerWallTimeoutMs,
            now: opts.nowMsFn,
            sleep: opts.sleepMsFn,
            runtimeMode: opts.checkerRuntimeMode,
          });

          const priorCategoryState = computeCategoryStateBeforeSeq(runPaths.journalPath);
          const blockingRaw = checked.output.rulings.filter(
            (r) => r.ruling === "REPLACE" || r.ruling === "REVERT",
          );
          const integrityCategoryPolicy = applyCategoryGeneralRulePolicy({
            priorCounts: priorCategoryState.counts,
            alreadyTriggered: priorCategoryState.triggeredCategories,
            items: blockingRaw.map((r) => ({
              id: r.flag_id,
              category: r.category,
              blocking: true,
              originalSeverity: r.ruling,
            })),
          });
          const downgradedIntegrityIds = new Set(integrityCategoryPolicy.downgraded.map((d) => d.findingId));
          const judgedByFlagId = new Map(checked.output.rulings.map((r) => [r.flag_id, r]));
          const rulings = enrichedFlags.map(({ flag, contentHash }) => {
            const cached = cachedByFlagId.get(flag.id);
            if (cached) return cachedKeepRuling(flag.id, cached, contentHash);
            const r = judgedByFlagId.get(flag.id)!;
            if (downgradedIntegrityIds.has(r.flag_id) && (r.ruling === "REPLACE" || r.ruling === "REVERT")) {
              return {
                flagId: r.flag_id,
                ruling: "KEEP" as const,
                ...(r.rule ? { rule: r.rule } : {}),
                category: r.category,
                originalRuling: r.ruling,
                downgradedToNit: true,
                ...(contentHash ? { contentHash } : {}),
                reason: `[downgraded to nit: category '${r.category}' reached ${CATEGORY_GENERAL_RULE_THRESHOLD}+] ${r.reason}`,
                ...(r.alternative !== undefined ? { alternative: r.alternative } : {}),
              };
            }
            return {
              flagId: r.flag_id,
              ruling: r.ruling,
              ...(r.rule ? { rule: r.rule } : {}),
              category: r.category,
              ...(contentHash ? { contentHash } : {}),
              reason: r.reason,
              ...(r.alternative !== undefined ? { alternative: r.alternative } : {}),
            };
          });
          const blocking = rulings.filter((r) => r.ruling === "REPLACE" || r.ruling === "REVERT");
          const status =
            (checked.output.verdict === "PASS" || downgradedIntegrityIds.size > 0) && blocking.length === 0
              ? "passed"
              : "changes_required";
          append("integrity_recorded", "integrity", `${runId}:integrity:${attempt}`, {
            attempt,
            headSha,
            baseSha: integrityDiffBase,
            status,
            flags: scan.flags.map((f) => f.id),
            rulings,
            ...(checked.output.claim_rulings && checked.output.claim_rulings.length > 0
              ? { claimRulings: checked.output.claim_rulings }
              : {}),
            cachedFlagIds: [...cachedByFlagId.keys()],
            judgedFlagIds: expectedFlagIds,
            judgeModel: checked.model,
          });
          const existingIntegrityTids = new Set(
            parseJournalFile(runPaths.journalPath).entries.map((e) => e.transitionId),
          );
          for (const trig of integrityCategoryPolicy.newlyTriggered) {
            const tid = `${runId}:category-rule:${trig.category}`;
            if (!existingIntegrityTids.has(tid)) {
              append("category_general_rule_triggered", "integrity", tid, {
                category: trig.category,
                count: trig.count,
                attempt,
                headSha,
              });
              existingIntegrityTids.add(tid);
            }
          }
          for (const dg of integrityCategoryPolicy.downgraded) {
            const tid = `${runId}:integrity:attempt-${attempt}:downgrade:${dg.findingId}`;
            if (!existingIntegrityTids.has(tid)) {
              append("finding_category_downgraded", "integrity", tid, {
                category: dg.category,
                count: dg.count,
                attempt,
                headSha,
                findingId: dg.findingId,
                originalSeverity: dg.originalSeverity,
                downgradedSeverity: "nit",
              });
              existingIntegrityTids.add(tid);
            }
          }
          if (status === "changes_required") {
            const failedCount = replayJournal(runPaths.journalPath).state.integrityRuns.filter(
              (i) => i.status === "changes_required",
            ).length;
            const integrityGeneralRule =
              integrityCategoryPolicy.newlyTriggered.length > 0
                ? `\n\n${buildGeneralRuleBuilderInstruction(integrityCategoryPolicy.newlyTriggered.map((t) => t.category))}`
                : "";
            return {
              kind: "failed",
              failure: {
                failedCount,
                limitQuestion: `Test-integrity judge ruled REPLACE/REVERT on head ${headSha.slice(0, 12)} after ${failedCount} attempt(s): ${blocking.map((b) => `${b.flagId}=${b.ruling}`).join(", ")}. ${resumeHint}`,
                limitExtra: { headSha, blockingRulings: blocking },
                fix: {
                  attempt: failedCount,
                  feedback: `Test-integrity rulings require changes on commit ${headSha}:\n${blocking.map((b) => `- ${b.flagId} ${b.ruling}${b.rule ? ` ${b.rule}` : ""} (category=${b.category}): ${b.reason}${b.alternative ? ` Alternative: ${b.alternative}` : ""}`).join("\n")}${integrityGeneralRule}`,
                },
              },
            };
          }
        }
      }
      return { kind: "passed", completedPayload: { headSha } };
      },
    });

    let restarted = false;
    for (const check of [proofCheck, gradeCheck, sweepCheck, integrityCheck]) {
      const step = await runVerificationCheck(check, headSha, checkHost);
      if (!step.ok) return step;
      if (step.restart) {
        headSha = step.newHeadSha!;
        if (step.claims) claims = step.claims;
        restarted = true;
        break;
      }
    }
    if (restarted) continue;

    return { ok: true, headSha, claims };
  }
}

export const verifyStage: PipelineStage = {
  id: "verify",
  async run(ctx) {
    const verified = await ctx.runVerificationCycle(ctx.headSha, ctx.branch, ctx.baseBranch, ctx.claims);
    if (!verified.ok) return verified.stoppedState;
    ctx.headSha = verified.headSha;
    ctx.claims = verified.claims;
    return undefined;
  },
};
