import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SHARED_RUNNER_PROTOCOL_SNIPPET, writeSharedContractBrief } from "../brief.ts";
import {
  CheckerForbiddenToolError,
  cleanupRetainedChecker,
  findExhaustedForbiddenChecker,
  makeForbiddenErrorFromRecord,
} from "../checker.ts";
import { readNumber, readString } from "../codec.ts";
import { createAndVerifyIssue, resolveProjectIdForRepo } from "../driver.ts";
import { type FiledIssue, formatRequestIssueTitle, resolveBaseShaFromGit, resolveRepoSlugFromGit } from "../issue.ts";
import { type PendingFixRecord, PipelineInvariantError, type ReplayedRunState, replayJournal, resolveGitTopLevel, sha256Bytes, writeFileAtomic } from "../journal.ts";
import { assertValidFeatureBranch } from "../pipeline.ts";
import { runPreflight } from "../preflight.ts";
import { buildGeneralRuleBuilderInstruction, FULL_SHA_RE } from "../schemas.ts";
import { runSplitStage } from "../split.ts";
import { assertReplayedKeyStageValid, runKeyStage } from "../stages.ts";
import { isTransientStopReason } from "../stop.ts";
import { getFileModeOctal } from "../t3.ts";
import { harnessEnabled, readHarnessDecision, runHarnessKeyPhase } from "../harness.ts";

export const REFACTOR_KEY_SKIP_REASON = "refactor part: behavior-preserving, no new behavior";
import { hasPendingCappedCleanup, type PipelineStage } from "./context.ts";

export const earlyStages: PipelineStage = {
  id: "early",
  async run(ctx): Promise<ReplayedRunState | undefined> {
    const {
      runId, opts, env, stateDir, runPaths, issueFiler, buildRunner, cliLockPath, driverOpts, warnWindowMs,
      priorStoppedBeforeResume, append, checkpoint, stopRun, ensureMcp, inStage, executeDurableFix,
    } = ctx;
    let replay = replayJournal(runPaths.journalPath);
    // === Stage 1: intake ===
    replay = replayJournal(runPaths.journalPath);
    if (!replay.state.completedStages.includes("intake")) {
      await inStage("intake", async () => {
      await checkpoint("before_stage:intake");
      const tid = `${runId}:intake:1`;
      append("transition_started", "intake", tid, { clientRequestId: `fullsend:${runId}:intake`, attempt: 1 });
      await checkpoint("after_intent:intake");
      const requestBytes = readFileSync(runPaths.requestPath);
      const actualSha = sha256Bytes(requestBytes);
      if (replay.state.requestSha256 && actualSha !== replay.state.requestSha256) {
        throw new PipelineInvariantError(
          `Request hash mismatch on disk: expected ${replay.state.requestSha256}, observed ${actualSha}.`,
        );
      }
      const mode = getFileModeOctal(runPaths.requestPath);
      if (mode !== 0o600) {
        throw new Error(`Expected request.txt mode 0600, got 0${mode.toString(8)}.`);
      }
      const repoRoot = replay.state.repoRoot ?? resolveGitTopLevel(process.cwd());
      const baseSha = replay.state.baseSha ?? resolveBaseShaFromGit(repoRoot);
      const repoSlug = replay.state.repoSlug ?? resolveRepoSlugFromGit(repoRoot);
      const projectId =
        driverOpts.projectId?.trim() ||
        replay.state.projectId ||
        env.FULLSEND_PROJECT_ID?.trim() ||
        (await resolveProjectIdForRepo(repoRoot, driverOpts, stateDir, env));
      append("transition_completed", "intake", tid, {
        requestPath: runPaths.requestPath,
        requestSha256: actualSha,
        requestBytesLength: requestBytes.byteLength,
        repoRoot,
        repoSlug,
        baseSha,
        projectId,
      });
      await checkpoint("after_stage:intake");
      });
    }

    // === Stage 2: issue ===
    replay = replayJournal(runPaths.journalPath);
    if (!replay.state.completedStages.includes("issue")) {
      await inStage("issue", async () => {
      await checkpoint("before_stage:issue");
      const tid = `${runId}:issue:1`;
      const progress =
        replay.state.inFlightTransition?.stage === "issue"
          ? replay.state.inFlightTransition.progress
          : replay.state.lastIssueProgress;
      if (replay.state.inFlightTransition?.stage !== "issue") {
        append("transition_started", "issue", tid, { clientRequestId: `fullsend:${runId}:issue`, attempt: 1 });
        await checkpoint("after_intent:issue");
      }
      const requestBytes = readFileSync(runPaths.requestPath);
      const requestSha256 = replay.state.requestSha256 ?? sha256Bytes(requestBytes);
      const repoSlug = replay.state.repoSlug!;
      const phase = readString(progress?.phase);
      const persistedNumber = readNumber(progress?.number);
      let filed: FiledIssue | null = null;

      if (phase === "created" && persistedNumber !== undefined && issueFiler.verifyRequestIssue) {
        filed = await issueFiler.verifyRequestIssue({
          repo: repoSlug,
          number: persistedNumber,
          requestBytes,
          requestSha256,
        });
      } else if (phase === "create_dispatched" && issueFiler.findExistingIssue) {
        filed = await issueFiler.findExistingIssue({
          runId,
          transitionId: tid,
          repo: repoSlug,
          requestBytes,
          requestSha256,
        });
      }
      if (!filed) {
        if (phase === "create_dispatched" && !opts.allowIssueRetry) {
          throw new Error(
            `Pending issue creation for run '${runId}' is ambiguous; re-run resume or pass --allow-issue-retry.`,
          );
        }
        append("transition_progress", "issue", tid, { phase: "create_dispatched" });
        await checkpoint("after_dispatch:issue");
        filed = await createAndVerifyIssue(
          issueFiler,
          {
            runId,
            transitionId: tid,
            repo: repoSlug,
            title: formatRequestIssueTitle(runId, requestBytes),
            requestBytes,
            requestSha256,
          },
          (created) => {
            append("transition_progress", "issue", tid, {
              phase: "created",
              number: created.number,
              url: created.url,
            });
          },
          async () => {
            await checkpoint("after_created:issue");
          },
        );
      }
      if (filed.bodySha256 !== requestSha256) {
        throw new Error(`Filed issue body digest ${filed.bodySha256} does not match ${requestSha256}.`);
      }
      append("transition_completed", "issue", tid, { issue: filed });
      await checkpoint("after_stage:issue");
      });
    }

    // === Stage 3: preflight ===
    replay = replayJournal(runPaths.journalPath);
    if (!replay.state.completedStages.includes("preflight")) {
      await inStage("preflight", async () => {
      await checkpoint("before_stage:preflight");
      const tid = `${runId}:preflight:1`;
      append("transition_started", "preflight", tid, { clientRequestId: `fullsend:${runId}:preflight`, attempt: 1 });
      await checkpoint("after_intent:preflight");
      const snapshotAlreadyExists = existsSync(runPaths.lockSnapshotPath);
      const effectiveLockPath = snapshotAlreadyExists
        ? runPaths.lockSnapshotPath
        : (replay.state.lockPath ?? cliLockPath);
      const preflight = await runPreflight({
        lockPath: effectiveLockPath,
        stateDir,
        t3Home: driverOpts.t3Home,
        mcpUrl: driverOpts.mcpUrl,
        token: driverOpts.token,
        tokenClaims: driverOpts.tokenClaims,
        client: driverOpts.client,
        env,
        nowMs: opts.nowMs,
        tokenWarnWindowMs: warnWindowMs,
        fetchImpl: opts.fetchImpl,
        dynamicRouting: opts.dynamicRouting,
        fromRunSnapshot: snapshotAlreadyExists,
        skipLockCapabilityValidation: snapshotAlreadyExists && (replay.state.routing?.epochs.length ?? 0) > 0,
      });
      if (!preflight.ok) {
        if (preflight.stopError) throw preflight.stopError;
        throw new Error(`Preflight refused run: ${preflight.errors.join("; ")}`);
      }
      if (!preflight.lockBytes) {
        throw new Error(`Preflight succeeded without lock file bytes for '${preflight.lockPath}'.`);
      }
      // R-P13: Snapshot validated lock.json once into <runDir>/lock.json so neither target-repo edits
      // nor a crash between snapshot write and transition_completed can replace the run's pinned lock.
      if (!snapshotAlreadyExists) {
        writeFileAtomic(runPaths.lockSnapshotPath, preflight.lockBytes, 0o600);
      }
      await checkpoint("after_snapshot:preflight");
      ctx.setCachedPreflight({ ...preflight, lockPath: runPaths.lockSnapshotPath });
      append("transition_completed", "preflight", tid, {
        bunPath: preflight.bunPath,
        lockPath: runPaths.lockSnapshotPath,
        sourceLockPath: snapshotAlreadyExists ? (replay.state.lockPath ?? preflight.lockPath) : preflight.lockPath,
        lockSha256: preflight.lockSha256,
        origin: preflight.origin,
        tokenSid: preflight.tokenSid,
        tokenExpiresAt: preflight.tokenExpiresAt,
        warnings: preflight.warnings,
        roles: preflight.roles,
      });
      await checkpoint("after_stage:preflight");
      });
    }

    // S5: If any capped checker still has pending interruption or deferred project/checkout cleanup,
    // authenticate and drain it before any stage cache can bypass `runChecker`.
    {
      const preDrainState = replayJournal(runPaths.journalPath).state;
      if (hasPendingCappedCleanup(preDrainState)) {
        await ensureMcp(preDrainState.currentStage);
      }
    }

    // === Split: a request both key writers keep whole continues below unchanged; a split one runs its parts as child runs ===
    const splitTerminal = await runSplitStage(ctx);
    if (splitTerminal) return splitTerminal;

    // === Stage 4: key ===
    replay = replayJournal(runPaths.journalPath);
    if (!replay.state.completedStages.includes("key")) {
      const keyStopped = await inStage("key", async (): Promise<ReplayedRunState | undefined> => {
      await checkpoint("before_stage:key");
      const { client, preflight, baseLock } = await ensureMcp("key");
      // S2: Advance attempt for key re-decision resumptions (owner clarifications AND oracle protocol failures);
      // transient stops (stalled_on_approval, wait_timeout, token_expired) reattach to attempt N without duplicating checkers.
      const keyReDecisionResumptions = replay.state.stopResumptions.filter(
        (r) => r.stage === "key" && !isTransientStopReason(r.stopReason),
      );
      const keyOwnerClarifications = keyReDecisionResumptions.flatMap((r) => (r.answer ? [r.answer] : []));
      // A harness checker kept for resume (wait timeout, approval stall, or lost launch reply) whose remote thread may still be live.
      const keptHarnessCheckers = (): string[] =>
        Object.values(replayJournal(runPaths.journalPath).state.checkers)
          .filter(
            (c) =>
              c.clientRequestId.includes(":key:harness:") &&
              (c.status === "started" || (c.status === "prepared" && c.launchDispatched === true)) &&
              !c.cleanedUp,
          )
          .map((c) => c.clientRequestId);
      const uncleanedHarnessCheckers = (): string[] =>
        Object.values(replayJournal(runPaths.journalPath).state.checkers)
          .filter(
            (c) =>
              c.clientRequestId.includes(":key:harness:") &&
              (c.status === "started" ||
                (c.status === "prepared" && (c.launchDispatched === true || Boolean(c.projectId || c.checkoutDir)))) &&
              !c.cleanedUp,
          )
          .map((c) => c.clientRequestId);
      const withKeptHarness = <T extends object>(extra: T): T & { pendingHarnessCheckers?: string[] } => {
        const kept = keptHarnessCheckers();
        return kept.length > 0 ? { ...extra, pendingHarnessCheckers: kept } : extra;
      };
      // Resumed with the harness turned off: nothing will reattach a kept harness checker, so stop, scan, and clean it up now
      // (including before returning refactor_unverifiable for refactor children).
      if (!harnessEnabled(opts.differentialHarness, env)) {
        for (const cid of uncleanedHarnessCheckers()) await cleanupRetainedChecker(client, runPaths.journalPath, runId, cid);
      }
      // Enforce any recorded harness forbidden-tool scan failure regardless of whether the harness is currently enabled or disabled
      // (e.g., if a prior key-writer approval stall stopped the run after the harness scanned and cleaned up).
      // A first-attempt forbidden hit that already recovered on its fresh-thread retry does not block, and when the harness
      // is enabled a single un-retried hit proceeds into runHarnessKeyPhase for its one allowed retry.
      const forbiddenHarnessChecker = findExhaustedForbiddenChecker(
        replayJournal(runPaths.journalPath).state.checkers,
        (c) => c.clientRequestId.includes(":key:harness:"),
        { treatUnretriedAsBlocked: !harnessEnabled(opts.differentialHarness, env) },
      );
      if (forbiddenHarnessChecker) {
        throw makeForbiddenErrorFromRecord(forbiddenHarnessChecker);
      }
      const refactorScope = replay.state.splitParent?.refactorScope;
      // A refactor part adds no behavior: no answer key, and the zero-difference harness is its only gate.
      if (refactorScope && !harnessEnabled(opts.differentialHarness, env)) {
        return stopRun("key", "refactor_unverifiable", `This split part is a behavior-preserving refactor, but the differential harness is turned off, so it can't be verified. Turn the harness on (FULLSEND_DIFFERENTIAL_HARNESS=1) and resume with \`fullsend resume ${runId}\`.`);
      }
      if (refactorScope && !replay.state.keyStage) {
        const skipped = (role: "key_writer_a" | "key_writer_b") => {
          const r = preflight.lock!.roles[role];
          return {
            role, family: r.family, provider: r.provider, model: r.model, briefId: "refactor-part", briefSha256: "refactor-part",
            status: "no_contract" as const, oracleCommand: null, rules: [], reason: REFACTOR_KEY_SKIP_REASON,
          };
        };
        append("key_stage_decided", "key", `${runId}:key:decided`, {
          decision: "skipped_no_contract", baseSha: replay.state.baseSha!, requestSha256: replay.state.requestSha256!,
          keyWriterA: skipped("key_writer_a"), keyWriterB: skipped("key_writer_b"), skipReason: REFACTOR_KEY_SKIP_REASON,
        });
      }
      // The harness lane reads only the request and base, never the locked key spec, so it runs beside the key lane.
      // Both lanes are drained before any stop or completion, so neither leaves a checker running behind it.
      const harnessLane = harnessEnabled(opts.differentialHarness, env)
        ? runHarnessKeyPhase({
            runId,
            runDir: runPaths.runDir,
            requestPath: runPaths.requestPath,
            journalPath: runPaths.journalPath,
            repoRoot: replay.state.repoRoot!,
            baseSha: replay.state.baseSha!,
            expectedRequestSha256: replay.state.requestSha256!,
            lock: preflight.lock!,
            baseLock: baseLock ?? preflight.lock!,
            capabilities: preflight.capabilities!,
            client,
            state: replayJournal(runPaths.journalPath).state,
            append: (payload) => append("harness_decided", "key", `${runId}:key:harness-decided`, payload),
            waitPollTimeoutMs: opts.waitPollTimeoutMs,
            noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
            wallTimeoutMs: opts.checkerWallTimeoutMs,
            now: opts.nowMsFn,
            sleep: opts.sleepMsFn,
            runtimeMode: opts.checkerRuntimeMode,
            env,
            ...(refactorScope ? { zeroAllowed: true } : {}),
          })
        : undefined;
      const keyLane = runKeyStage({
        runId,
        runDir: runPaths.runDir,
        requestPath: runPaths.requestPath,
        journalPath: runPaths.journalPath,
        repoRoot: replay.state.repoRoot!,
        baseSha: replay.state.baseSha!,
        expectedRequestSha256: replay.state.requestSha256!,
        lock: preflight.lock!,
        baseLock: baseLock ?? preflight.lock!,
        capabilities: preflight.capabilities!,
        client,
        waitPollTimeoutMs: opts.waitPollTimeoutMs,
        noProgressTimeoutMs: opts.checkerNoProgressTimeoutMs,
        wallTimeoutMs: opts.checkerWallTimeoutMs,
        now: opts.nowMsFn,
        sleep: opts.sleepMsFn,
        runtimeMode: opts.checkerRuntimeMode,
        attempt: keyReDecisionResumptions.length + 1,
        ...(opts.oracleCrossCheckSeeds !== undefined ? { oracleCrossCheckSeeds: opts.oracleCrossCheckSeeds } : {}),
        ...(keyOwnerClarifications.length > 0 ? { ownerClarifications: keyOwnerClarifications } : {}),
      });
      const [keySettled, harnessSettled] = await Promise.allSettled([keyLane, harnessLane]);
      // Never let a transient key-lane stall or non-forbidden outcome mask a harness forbidden-tool violation.
      if (
        harnessSettled.status === "rejected" &&
        harnessSettled.reason instanceof CheckerForbiddenToolError &&
        !(keySettled.status === "rejected" && keySettled.reason instanceof CheckerForbiddenToolError)
      ) {
        throw harnessSettled.reason;
      }
      // A key-lane failure or stop wins, as it did when the harness lane ran only after the key lane.
      if (keySettled.status === "rejected") throw keySettled.reason;
      const keyResult = keySettled.value;
      if (keyResult.status === "key_writer_disagreement") {
        return stopRun(
          "key",
          "key_writer_disagreement",
          `Independent cross-family key writers disagreed on whether this request has a deterministic contract (${keyResult.keyWriterA.model}=${keyResult.keyWriterA.status}, ${keyResult.keyWriterB.model}=${keyResult.keyWriterB.status}). Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
          withKeptHarness({ keyWriterA: keyResult.keyWriterA, keyWriterB: keyResult.keyWriterB }),
        );
      }
      if (keyResult.status === "key_spec_ambiguous") {
        return stopRun(
          "key",
          "key_spec_ambiguous",
          `Independent cross-family key writers disagreed on the entry point or contract rules, and the third-family arbiter ruled the specification ambiguous: ${keyResult.reason}. Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
          withKeptHarness({ keyWriterA: keyResult.keyWriterA, keyWriterB: keyResult.keyWriterB, reason: keyResult.reason }),
        );
      }
      if (keyResult.status === "key_oracle_protocol_failed") {
        return stopRun(
          "key",
          "key_oracle_protocol_failed",
          `Answer-key oracle/generator protocol validation failed after independent author repair: ${keyResult.reason}. Resume with \`fullsend resume ${runId}\` (or pass \`--answer "<guidance>"\`).`,
          withKeptHarness({ keyWriterA: keyResult.keyWriterA, keyWriterB: keyResult.keyWriterB, error: keyResult.reason, reason: keyResult.reason }),
        );
      }
      if (keyResult.status === "key_oracle_ambiguous") {
        return stopRun(
          "key",
          "key_oracle_ambiguous",
          `Independent cross-family oracles disagreed on pre-build cross-check inputs after author repair, and the third-family arbiter ruled one or more cases ambiguous: ${keyResult.reason}. Resume with \`fullsend resume ${runId} --answer "<clarification>"\`.`,
          withKeptHarness({
            keyWriterA: keyResult.keyWriterA,
            keyWriterB: keyResult.keyWriterB,
            disagreementIds: keyResult.disagreementIds?.length ? keyResult.disagreementIds : undefined,
            reason: keyResult.reason,
          }),
        );
      }
      if (harnessSettled.status === "rejected") throw harnessSettled.reason;
      const harnessResult = harnessSettled.value;
      if (harnessResult) {
        if (harnessResult.status === "stopped") return stopRun("key", harnessResult.stopReason, harnessResult.question);
        if (refactorScope && readHarnessDecision(runPaths.journalPath)?.status !== "provided") {
          return stopRun("key", "refactor_unverifiable", `This split part is a behavior-preserving refactor, but the differential harness was ruled not applicable, so it can't be verified. Resume with \`fullsend resume ${runId} --answer "<how to verify it>"\`.`);
        }
      }
      append("transition_completed", "key", `${runId}:key:completed`, {
        decision: keyResult.status,
      });
      await checkpoint("after_stage:key");
      return undefined;
      });
      if (keyStopped) return keyStopped;
    }

    // S1: Unconditionally require and validate a persisted keyStage decision before downstream stages consume it,
    // even when `key` is already in `completedStages` (e.g. on crash-resume or tampered journal).
    replay = replayJournal(runPaths.journalPath);
    if (!replay.state.keyStage) {
      throw new PipelineInvariantError(
        "Completed key stage is missing a valid journaled key_stage_decided record; refusing to proceed.",
      );
    }
    {
      const { preflight, baseLock } = await inStage("key", () => ensureMcp("key"));
      try {
        assertReplayedKeyStageValid(replay.state.keyStage, {
          runId,
          baseSha: replay.state.baseSha!,
          expectedRequestSha256: replay.state.requestSha256!,
          lock: preflight.lock!,
          baseLock: baseLock ?? preflight.lock!,
          routing: replay.state.routing,
          checkers: replay.state.checkers,
          refactorScope: replay.state.splitParent?.refactorScope,
        });
      } catch (invErr) {
        throw new PipelineInvariantError(invErr instanceof Error ? invErr.message : String(invErr));
      }
    }

    // === Stage 5: build ===
    replay = replayJournal(runPaths.journalPath);
    const baseBranch = opts.baseBranch?.trim() || replay.state.baseBranch || "main";
    if (!replay.state.build) {
      await inStage("build", async () => {
      await checkpoint("before_stage:build");
      const tid = `${runId}:build:1`;
      const inFlightBuildProgress =
        replay.state.transitions[tid]?.progress ??
        (replay.state.inFlightTransition?.stage === "build" ? replay.state.inFlightTransition.progress : undefined);
      const buildNoOutputResumptions = replay.state.stopResumptions.filter(
        (r) => r.stage === "build" && r.stopReason === "builder_no_output",
      ).length;
      const progressResumedCycle = readNumber(inFlightBuildProgress?.resumedCycle) ?? 0;
      const buildResumedFromNoOutput =
        buildNoOutputResumptions > 0 && progressResumedCycle < buildNoOutputResumptions;
      const buildStopped =
        replay.state.runStopped?.stage === "build"
          ? replay.state.runStopped
          : priorStoppedBeforeResume?.stage === "build"
            ? priorStoppedBeforeResume
            : undefined;
      const rawExistingThreadId = readString(inFlightBuildProgress?.threadId) ?? buildStopped?.threadId;
      const rawExistingThreadRunId = readString(inFlightBuildProgress?.threadRunId) ?? buildStopped?.threadRunId;
      const rawExistingRecoveryPhase =
        inFlightBuildProgress?.recoveryPhase === "initial" ||
        inFlightBuildProgress?.recoveryPhase === "repair" ||
        inFlightBuildProgress?.recoveryPhase === "retry"
          ? inFlightBuildProgress.recoveryPhase
          : undefined;
      const existingThreadId = buildResumedFromNoOutput ? undefined : rawExistingThreadId;
      const existingThreadRunId = buildResumedFromNoOutput ? undefined : rawExistingThreadRunId;
      const existingWorktreePath = readString(inFlightBuildProgress?.worktreePath);
      const existingRecoveryPhase = buildResumedFromNoOutput ? undefined : rawExistingRecoveryPhase;
      const existingFirstThreadId = buildResumedFromNoOutput ? undefined : readString(inFlightBuildProgress?.firstThreadId);
      const existingFirstError = buildResumedFromNoOutput ? undefined : readString(inFlightBuildProgress?.firstError);
      append("transition_started", "build", tid, { clientRequestId: `fullsend:${runId}:build`, attempt: 1 });
      const { client, preflight } = await ensureMcp("build");
      // S4: Pass durable owner clarifications (e.g. after key_spec_ambiguous --answer) to builder after `---`.
      const buildOwnerClarifications = replay.state.stopResumptions.flatMap((r) => (r.answer ? [r.answer] : []));
      // Persist the shared contract & runner-protocol brief at build dispatch for new runs.
      // Include SHARED_RUNNER_PROTOCOL_SNIPPET ONLY when recorded oracle briefs establish that both
      // oracle authors actually received it (so upgrading between Phase 4b and build never masks unshared code).
      if (replay.state.keyStage?.lockedSpec && !existingThreadId) {
        const sharedBriefPath = join(runPaths.runDir, "shared-brief.md");
        if (!existsSync(sharedBriefPath)) {
          const briefsDir = join(runPaths.runDir, "briefs");
          let bothOraclesSawSnippet = false;
          if (existsSync(briefsDir)) {
            const briefNames = readdirSync(briefsDir);
            const oracleABriefs = briefNames.filter((n) => n.startsWith("key-writer-a-oracle-") && n.endsWith(".md"));
            const oracleBBriefs = briefNames.filter((n) => n.startsWith("key-writer-b-oracle-") && n.endsWith(".md"));
            const hasSnippet = (names: string[]): boolean =>
              names.length > 0 &&
              names.some((n) => readFileSync(join(briefsDir, n), "utf8").includes(SHARED_RUNNER_PROTOCOL_SNIPPET));
            bothOraclesSawSnippet = hasSnippet(oracleABriefs) && hasSnippet(oracleBBriefs);
          }
          writeSharedContractBrief(runPaths.runDir, {
            ...replay.state.keyStage.lockedSpec,
            includeProtocolSnippet: bothOraclesSawSnippet,
          });
        }
      }
      const built = await buildRunner({
        runId,
        runDir: runPaths.runDir,
        journalPath: runPaths.journalPath,
        repoRoot: replay.state.repoRoot!,
        baseSha: replay.state.baseSha!,
        baseBranch,
        requestPath: runPaths.requestPath,
        requestSha256: replay.state.requestSha256!,
        projectId: replay.state.projectId!,
        lock: preflight.lock!,
        capabilities: preflight.capabilities!,
        client,
        existingThreadId,
        existingThreadRunId,
        existingWorktreePath,
        existingRecoveryPhase,
        existingFirstThreadId,
        existingFirstError,
        ...(buildNoOutputResumptions > 0 ? { resumedCycle: buildNoOutputResumptions } : {}),
        runtimeMode: "full-access",
        ...(replay.state.keyStage?.lockedSpec ? { lockedKeySpec: replay.state.keyStage.lockedSpec } : {}),
        ...(buildOwnerClarifications.length > 0 ? { ownerClarifications: buildOwnerClarifications } : {}),
        ...(opts.waitPollTimeoutMs !== undefined ? { waitPollTimeoutMs: opts.waitPollTimeoutMs } : {}),
        onThreadStarted: ({ threadId, threadRunId, worktreePath, recoveryPhase, firstThreadId, firstError }) => {
          append("transition_progress", "build", tid, {
            threadId, threadRunId: threadRunId || undefined, worktreePath: worktreePath || undefined, recoveryPhase,
            firstThreadId: firstThreadId || undefined, firstError: firstError || undefined,
            resumedCycle: buildNoOutputResumptions > 0 ? buildNoOutputResumptions : undefined,
          });
        },
      });
      if (!FULL_SHA_RE.test(built.headSha)) {
        throw new Error(`Build runner returned invalid headSha '${built.headSha}'.`);
      }
      const validatedBranch = assertValidFeatureBranch(built.branch, built.baseBranch ?? baseBranch);
      append("build_completed", "build", `${runId}:build:record`, {
        headSha: built.headSha, branch: validatedBranch, baseBranch: built.baseBranch ?? baseBranch,
        threadId: built.threadId || undefined, threadRunId: built.threadRunId || undefined,
        worktreePath: built.worktreePath || undefined,
        claims: built.claims, gradeRunner: built.gradeRunner,
      });
      append("transition_completed", "build", tid, {
        headSha: built.headSha,
        branch: validatedBranch,
      });
      await checkpoint("after_stage:build");
      });
    } else if (!replay.state.completedStages.includes("build")) {
      append("transition_completed", "build", `${runId}:build:1`, {
        headSha: replay.state.build.headSha,
        branch: replay.state.build.branch,
      });
    }

    replay = replayJournal(runPaths.journalPath);
    let headSha = replay.state.headSha ?? replay.state.build!.headSha;
    const branch = assertValidFeatureBranch(replay.state.branch ?? replay.state.build!.branch, baseBranch);
    let claims = replay.state.build?.claims;

    // If resuming an interrupted CI or merge base-update fix, resolve that pending fix FIRST before re-verifying/reviewing/polling CI!
    if (replay.state.pendingFix?.stage === "ci_wait" || replay.state.pendingFix?.stage === "merge") {
      const pf = replay.state.pendingFix;
      const fixed = await inStage(pf.stage, () =>
        executeDurableFix({
          stage: pf.stage,
          attempt: pf.attempt,
          headSha: pf.headSha,
          branch: pf.branch,
          baseBranch,
          feedback: pf.feedback,
          failingChecks: pf.failingChecks,
          existingPending: pf,
        }),
      );
      headSha = fixed.newHeadSha;
      if (fixed.claims) claims = fixed.claims;
    }

    // If an owner resumed a post-build stop with --answer, apply their authoritative ruling as a durable fix
    // before running verification & review (skipped if already completed after the stop_resumed event).
    replay = replayJournal(runPaths.journalPath);
    const pendingOwnerAnswerFix = !replay.state.pendingFix
      ? replay.state.stopResumptions
          .filter(
            (r) =>
              r.answer &&
              r.stopReason !== "key_oracle_ambiguous" &&
              (r.stage === "proof" ||
                r.stage === "grade" ||
                r.stage === "sweep" ||
                r.stage === "integrity" ||
                r.stage === "review" ||
                r.stage === "ci_wait") &&
              (replay.state.build?.completedSeq ?? 0) < r.recordedSeq,
          )
          .at(-1)
      : undefined;
    if (pendingOwnerAnswerFix && pendingOwnerAnswerFix.answer) {
      const fixStage = pendingOwnerAnswerFix.stage as PendingFixRecord["stage"];
      // S4: Carry any pending category general-rule requirement into the owner-answer fix prompt
      // so resuming integrity/review stops with --answer never omits a triggered general-rule instruction.
      const pendingGeneralRuleCats =
        (fixStage === "integrity" || fixStage === "review") && replay.state.generalRuleCategories.length > 0
          ? replay.state.generalRuleCategories
          : [];
      const pendingGeneralRuleSection =
        pendingGeneralRuleCats.length > 0
          ? ["", buildGeneralRuleBuilderInstruction(pendingGeneralRuleCats)]
          : [];
      const fixed = await inStage(fixStage, () =>
        executeDurableFix({
          stage: fixStage,
          attempt: pendingOwnerAnswerFix.stopSeq,
          headSha,
          branch,
          baseBranch,
          feedback: [
            `Owner authoritative ruling to unblock ${fixStage} stop (${pendingOwnerAnswerFix.stopReason}):`,
            "",
            pendingOwnerAnswerFix.answer!,
            "",
            `Apply this ruling on commit ${headSha} and commit the updated changes.`,
            ...pendingGeneralRuleSection,
          ].join("\n"),
        }),
      );
      headSha = fixed.newHeadSha;
      if (fixed.claims) claims = fixed.claims;
    }
    ctx.baseBranch = baseBranch;
    ctx.headSha = headSha;
    ctx.branch = branch;
    ctx.claims = claims;
    return undefined;
  },
};
