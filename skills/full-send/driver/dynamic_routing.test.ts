import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assembleBrief } from "./brief.ts";
import { runGraphCases } from "./graph_cases.ts";
import { runLockV2E2eCases } from "./lock_v2_e2e_cases.ts";
import { runChecker } from "./checker.ts";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server } from "./fake_t3.ts";
import {
  appendJournalEvent,
  effectiveAssignment,
  effectiveLockForState,
  effectiveThread,
  PipelineInvariantError,
  JOURNAL_SCHEMA_VERSION,
  parseJournalFile,
  replayJournal,
  resolveRunPaths,
  sha256Bytes,
  slotHistory,
} from "./journal.ts";
import { type LockFileV2, serializeLockSnapshot, validateLockFile } from "./lock.ts";
import { runDefaultT3Build, runPipeline } from "./pipeline.ts";
import { runPreflight } from "./preflight.ts";
import {
  assertReservationEpochFresh,
  prepareIsolatedWriteAttempt,
  reconcilePendingWriteAttempts,
  reserveParallelDispatches,
  RouteFailoverStopError,
  seedChildRoutingFromParent,
  StaleEpochFenceError,
  validateAndReassignSlots,
  verifyWriteAttempt,
} from "./routing.ts";
import { assertReplayedKeyStageValid } from "./stages.ts";
import { McpClient, type McpToolCaller, type OrchestratorCapabilities, ThreadStalledError } from "./t3.ts";

const GATE_PATH = fileURLToPath(new URL("../scripts/gate", import.meta.url));

function runGit(args: ReadonlyArray<string>, cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function makeOpaqueCapabilities(): OrchestratorCapabilities {
  return {
    providers: [
      ...DEFAULT_FAKE_CAPABILITIES.providers,
      {
        providerInstanceId: "openrouter",
        driverKind: "openrouter",
        canRunChildTask: true,
        models: [
          { id: "deepseek-r2" },
          { id: "qwen-3-coder" },
          { id: "mistral-large-3" },
        ],
      },
    ],
    features: {
      effectiveAccess: true,
      dynamicModelRouting: true,
    },
  };
}

function makeLockV2(overrides?: Partial<LockFileV2["roles"]>): LockFileV2 {
  const raw = {
    version: 2,
    snapshotId: "snap-dyn-001",
    checkerCaps: { noProgressTimeoutMs: 900_000, wallTimeoutMs: 3_600_000 },
    roles: {
      builder: {
        provider: "antigravity",
        model: "gemini-4-neon",
        canonicalModel: "google/gemini-4-neon",
        family: "cat-alpha",
        options: [{ id: "thought_level", value: "high" }],
        resolvedRoute: "route-builder-0",
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      fix_builder: {
        provider: "claudeAgent",
        model: "claude-opus-5-5",
        canonicalModel: "anthropic/claude-opus-5-5",
        family: "cat-beta",
        options: [{ id: "effort", value: "high" }],
        resolvedRoute: "route-fix-0",
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      key_writer_a: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        options: [{ id: "reasoningEffort", value: "high" }],
        resolvedRoute: "route-kwa-0",
        timeoutMs: 300_000,
        maxRounds: 1,
      },
      key_writer_b: {
        provider: "antigravity",
        model: "gemini-4-neon",
        canonicalModel: "google/gemini-4-neon",
        family: "cat-alpha",
        options: [{ id: "thought_level", value: "high" }],
        resolvedRoute: "route-kwb-0",
        timeoutMs: 300_000,
        maxRounds: 1,
      },
      key_arbiter: {
        provider: "claudeAgent",
        model: "claude-fable-5-2",
        canonicalModel: "anthropic/claude-fable-5-2",
        family: "cat-beta",
        options: [{ id: "effort", value: "high" }],
        resolvedRoute: "route-karb-0",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
      integrity_judge: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        options: [{ id: "reasoningEffort", value: "high" }],
        resolvedRoute: "route-ij-0",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
      reviewer: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        options: [{ id: "reasoningEffort", value: "high" }],
        resolvedRoute: "route-rev-0",
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      review_arbiter: {
        provider: "openrouter",
        model: "deepseek-r2",
        canonicalModel: "deepseek/deepseek-r2",
        family: "cat-delta",
        resolvedRoute: "route-rarb-0",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
      ...overrides,
    },
  };
  const checked = validateLockFile(raw);
  if (!checked.ok || checked.lock.version !== 2) {
    throw new Error(`Invalid test Lock v2: ${checked.ok ? "not v2" : checked.errors.join("; ")}`);
  }
  return checked.lock;
}

function initGitRepo(dir: string): { readonly baseSha: string } {
  mkdirSync(dir, { recursive: true });
  runGit(["init", "-b", "main"], dir);
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
  runGit(["add", "app.ts"], dir);
  runGit(["commit", "-m", "init"], dir);
  return { baseSha: runGit(["rev-parse", "HEAD"], dir) };
}

function seedRunCreated(journalPath: string, runId: string, repoDir: string, baseSha: string, requestPath: string, lockPath?: string): string {
  const requestBytes = Buffer.from("Implement feature X cleanly.\n", "utf8");
  writeFileSync(requestPath, requestBytes, { mode: 0o600 });
  const requestSha256 = sha256Bytes(requestBytes);
  appendJournalEvent(journalPath, {
    runId,
    type: "run_created",
    stage: "intake",
    transitionId: `${runId}:init`,
    payload: {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      pipelineMode: "full",
      repoRoot: repoDir,
      repoSlug: "owner/repo",
      baseSha,
      baseBranch: "main",
      projectId: "proj-1",
      ...(lockPath ? { lockPath } : {}),
      requestPath,
      requestSha256,
      requestBytesLength: requestBytes.byteLength,
    },
  });
  return requestSha256;
}

describe("Lock v2 constraint graph and dynamic model routing", () => {
  test("verifies Lock v2 constraint graph, dynamic model routing, scripts/gate provenance, and end-to-end slot routing", async () => {
    runGraphCases();
    await runLockV2E2eCases();
    // Epoch 0 preflight calls t3_resolve_models(mode: 'initial'), snapshots Lock v2, and respects static Lock v1 override
    {
    const tmp = mkdtempSync(join(tmpdir(), "fs-dyn-preflight-"));
    const stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    const v2Lock = makeLockV2();
    const capabilities = makeOpaqueCapabilities();
    let resolveCalls = 0;

    const fake = startFakeT3Server({
      capabilities,
      resolveModelsHandler: (args) => {
        resolveCalls += 1;
        expect("mode" in args).toBe(false);
        expect("distinctFamilyEdges" in args).toBe(false);
        expect(Array.isArray(args.slots)).toBe(true);
        expect((args.slots as unknown[]).length).toBe(8);
        expect(Array.isArray(args.constraints)).toBe(true);
        expect((args.constraints as unknown[]).length).toBe(10);
        return {
          ok: true,
          status: "ok",
          snapshotId: v2Lock.snapshotId,
          checkerCaps: v2Lock.checkerCaps,
          assignments: v2Lock.roles,
        };
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    await client.initialize();
    try {
      // 1. Dynamic preflight resolves Epoch 0 via t3_resolve_models(mode: "initial").
      const dynPf = await runPreflight({ dynamicRouting: true, client, stateDir });
      expect(dynPf.ok).toBe(true);
      expect(dynPf.dynamicResolved).toBe(true);
      expect(dynPf.lock?.version).toBe(2);
      expect(dynPf.lockBytes).toBeDefined();
      expect(dynPf.lockSha256).toBe(sha256Bytes(dynPf.lockBytes!));
      expect(resolveCalls).toBe(1);

      // 2. Explicit static Lock v1 file overrides dynamicRouting and never calls t3_resolve_models.
      const staticV1Path = join(tmp, "static.v1.lock.json");
      const defaultV1 = readFileSync(fileURLToPath(new URL("./lock.json", import.meta.url)));
      writeFileSync(staticV1Path, defaultV1);
      const staticPf = await runPreflight({
        dynamicRouting: true,
        lockPath: staticV1Path,
        client,
        stateDir,
      });
      expect(staticPf.ok).toBe(true);
      expect(staticPf.dynamicResolved).toBeUndefined();
      expect(staticPf.lock?.version).toBe(1);
      expect(resolveCalls).toBe(1);
    } finally {
      await client.close();
      fake.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
    }

    // validated dispatch, replaceable refusal reassignment, rate-limit escalation, quota_exhausted_resumable, served_model_mismatch quarantine, and read-only enforcement
    {
    const tmp = mkdtempSync(join(tmpdir(), "fs-dyn-failover-"));
    const repoDir = join(tmp, "repo");
    const stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    const { baseSha } = initGitRepo(repoDir);
    const runId = "dyn-failover";
    const runPaths = resolveRunPaths(stateDir, runId);
    mkdirSync(runPaths.runDir, { recursive: true });
    const v2Lock = makeLockV2();
    writeFileSync(runPaths.lockSnapshotPath, serializeLockSnapshot(v2Lock), { mode: 0o600 });
    const requestSha256 = seedRunCreated(
      runPaths.journalPath,
      runId,
      repoDir,
      baseSha,
      runPaths.requestPath,
      runPaths.lockSnapshotPath,
    );

    const capabilities = makeOpaqueCapabilities();
    let validateCount = 0;
    let resolveRemainingCount = 0;
    const healthOutcomes: string[] = [];
    let mismatchOnce = true;

    const fake = startFakeT3Server({
      capabilities,
      validateAssignmentHandler: () => {
        validateCount += 1;
        if (validateCount === 1) {
          return {
            ok: false,
            refusals: [{ slot: "reviewer", code: "eval_version_stale", reason: "Eval v1 expired" }],
          };
        }
        return { ok: true, refusals: [] };
      },
      resolveModelsHandler: (args) => {
        resolveRemainingCount += 1;
        expect("mode" in args).toBe(false);
        expect("distinctFamilyEdges" in args).toBe(false);
        expect(Array.isArray(args.slots)).toBe(true);
        expect(Array.isArray(args.constraints)).toBe(true);
        const slotList = args.slots as Array<{ slot: string; pinned?: { state: string; family: string } }>;
        // Reviewer is being replaced (unpinned); unchanged healthy slots carry per-slot in_flight pins.
        expect(slotList.find((s) => s.slot === "reviewer")?.pinned).toBeUndefined();
        expect(slotList.find((s) => s.slot === "builder")?.pinned?.state).toBe("in_flight");
        if (resolveRemainingCount === 1) {
          // Reassign reviewer to qwen-3-coder (cat-eps).
          return {
            ok: true,
            status: "ok",
            snapshotId: "snap-dyn-002",
            assignments: {
              reviewer: {
                provider: "openrouter",
                model: "qwen-3-coder",
                canonicalModel: "qwen/qwen-3-coder",
                family: "cat-eps",
                resolvedRoute: "route-rev-1",
              },
            },
          };
        }
        // Second reassignment (after served_model_mismatch quarantine) -> mistral-large-3 (cat-zeta).
        return {
          ok: true,
          status: "ok",
          snapshotId: "snap-dyn-003",
          assignments: {
            reviewer: {
              provider: "openrouter",
              model: "mistral-large-3",
              canonicalModel: "mistral/mistral-large-3",
              family: "cat-zeta",
              resolvedRoute: "route-rev-2",
            },
          },
        };
      },
      reportRouteHealthHandler: (args) => {
        expect("slot" in args).toBe(false);
        expect("provider" in args).toBe(false);
        expect("outcome" in args).toBe(false);
        const report = args.report as { state?: string; errorClass?: string } | undefined;
        expect(report?.state).toBe("tripped");
        healthOutcomes.push(String(report?.errorClass ?? ""));
        return {
          key: `${String(args.providerInstanceId)}:${String(args.model)}:${String(args.accountPoolId)}`,
          canonicalModel: String(args.model),
          health: {
            tier: "tripped",
            usable: false,
            headroomPercent: null,
            recoversAt: null,
            quotaRecovery: false,
          },
        };
      },
      executedModelForThread: (args) => {
        const ms = args.modelSelection as { model?: string } | undefined;
        // First launch on qwen-3-coder returns a wrong served model -> triggers served_model_mismatch quarantine!
        if (ms?.model === "qwen-3-coder" && mismatchOnce) {
          mismatchOnce = false;
          return "rogue-unregistered-model";
        }
        return ms?.model;
      },
      outputHandler: () => ({
        verdict: "APPROVE",
        reviewed_base: baseSha,
        reviewed_head: baseSha,
        findings: [],
      }),
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    await client.initialize();

    try {
      // Inject transient_rate_limit twice on mistral-large-3? No, inject once on qwen-3-coder launch to test bounded backoff!
      fake.injectFault("t3_thread_launch", {
        kind: "tool_error",
        message: "transient_rate_limit: 429 too many requests",
        remaining: 1,
      });

      const brief = assembleBrief({
        runDir: runPaths.runDir,
        requestPath: runPaths.requestPath,
        expectedRequestSha256: requestSha256,
        role: "reviewer",
        briefId: "rev-failover",
        baseSha,
        headSha: baseSha,
      });

      const result = await runChecker({
        runId,
        runDir: runPaths.runDir,
        requestPath: runPaths.requestPath,
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: baseSha,
        baseSha,
        brief,
        lock: v2Lock,
        capabilities,
        client,
        waitPollTimeoutMs: 200,
        rateLimitBackoffMs: 5,
      });

      // Ended up completing on mistral-large-3 after:
      // 1) eval_version_stale -> resolve_remaining -> qwen-3-coder (epoch 1)
      // 2) transient_rate_limit -> bounded backoff + rate_limited health report
      // 3) served_model_uncataloged -> attempt_quarantined + reportRouteHealth + resolve_remaining -> mistral-large-3 (epoch 2)
      expect(result.model).toBe("mistral-large-3");
      expect(validateCount).toBe(1);
      expect(resolveRemainingCount).toBe(2);
      expect(healthOutcomes).toContain("rate_limited");
      expect(healthOutcomes).toContain("served_model_uncataloged");

      // Every dynamic checker launch carries resolvedRoute AND effectiveAccess: "read_only"!
      const reviewerLaunches = fake.launchedThreads.filter((t) => t.title.includes("reviewer"));
      expect(reviewerLaunches.length).toBeGreaterThanOrEqual(2);
      for (const launch of reviewerLaunches) {
        expect(launch.effectiveAccess).toBe("read_only");
        expect(launch.resolvedRoute).toBeDefined();
      }

      // Check journal state & single-source accessors.
      const replayed = replayJournal(runPaths.journalPath).state;
      expect(replayed.routing?.currentEpoch).toBe(2);
      expect(effectiveAssignment(replayed, "reviewer", v2Lock)?.model).toBe("mistral-large-3");
      expect(effectiveAssignment(replayed, "reviewer")?.family).toBe("cat-zeta");
      expect(slotHistory(replayed, "reviewer").families).toEqual(["cat-zeta"]);
      const quarantined = Object.values(replayed.routing?.attempts ?? {}).filter((a) => a.status === "quarantined");
      expect(quarantined.length).toBe(1);
      expect(quarantined[0]!.quarantineErrorClass).toBe("served_model_uncataloged");

      // Also verify quota_exhausted parks with RouteFailoverStopError(quota_exhausted_resumable, earliestResetAt).
      const fakeQuota = startFakeT3Server({
        capabilities,
        validateAssignmentHandler: () => ({
          ok: false,
          refusals: [{ slot: "key_writer_a", code: "exhausted", earliestResetAt: "2026-12-08T01:00:00Z" }],
        }),
        resolveModelsHandler: () => ({
          ok: false,
          status: "quota_exhausted",
          earliestResetAt: "2026-12-08T01:00:00Z",
          reason: "All openai/fallback routes exhausted",
        }),
      });
      const qClient = new McpClient({ mcpUrl: fakeQuota.mcpUrl, token: fakeQuota.token });
      await qClient.initialize();
      try {
        let caught: unknown;
        try {
          await validateAndReassignSlots({
            runId,
            stage: "key",
            journalPath: runPaths.journalPath,
            client: qClient,
            baseLock: v2Lock,
            slots: ["key_writer_a"],
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(RouteFailoverStopError);
        const stopErr = caught as RouteFailoverStopError;
        expect(stopErr.stopReason).toBe("quota_exhausted_resumable");
        expect(stopErr.earliestResetAt).toBe("2026-12-08T01:00:00Z");
      } finally {
        await qClient.close();
        fakeQuota.stop();
      }
    } finally {
      await client.close();
      fake.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
    }

    // parallel dispatch serialization writes dispatch_reserved (pinReason: in_flight) and epoch fence blocks stale launch
    {
    const tmp = mkdtempSync(join(tmpdir(), "fs-dyn-fence-"));
    const repoDir = join(tmp, "repo");
    const stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    const { baseSha } = initGitRepo(repoDir);
    const runId = "dyn-fence";
    const runPaths = resolveRunPaths(stateDir, runId);
    mkdirSync(runPaths.runDir, { recursive: true });
    const v2Lock = makeLockV2();
    writeFileSync(runPaths.lockSnapshotPath, serializeLockSnapshot(v2Lock), { mode: 0o600 });
    seedRunCreated(runPaths.journalPath, runId, repoDir, baseSha, runPaths.requestPath, runPaths.lockSnapshotPath);

    const fake = startFakeT3Server({ capabilities: makeOpaqueCapabilities() });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    await client.initialize();
    try {
      const reserved = await reserveParallelDispatches({
        runId,
        stage: "split",
        journalPath: runPaths.journalPath,
        client,
        baseLock: v2Lock,
        entries: [
          { slot: "key_writer_a", clientRequestId: `fullsend:${runId}:split:key_writer_a:${baseSha}` },
          { slot: "key_writer_b", clientRequestId: `fullsend:${runId}:split:key_writer_b:${baseSha}` },
        ],
      });
      expect(reserved.epoch).toBe(0);
      const stateAfterReserve = replayJournal(runPaths.journalPath).state;
      const reservations = Object.values(stateAfterReserve.routing?.reservations ?? {});
      expect(reservations).toHaveLength(2);
      expect(reservations.every((r) => r.pinReason === "in_flight" && r.epoch === 0)).toBe(true);

      // Fresh epoch passes fence.
      expect(() => assertReservationEpochFresh(runPaths.journalPath, "key_writer_a", 0)).not.toThrow();

      // Advance epoch -> stale parallel launch is fenced immediately!
      appendJournalEvent(runPaths.journalPath, {
        runId,
        type: "assignment_epoch",
        stage: "split",
        transitionId: `${runId}:routing:epoch:1`,
        payload: {
          epoch: 1,
          snapshotId: "snap-dyn-002",
          mode: "resolve_remaining",
          assignments: {
            key_writer_b: {
              ...v2Lock.roles.key_writer_b,
              model: "qwen-3-coder",
              provider: "openrouter",
              canonicalModel: "qwen/qwen-3-coder",
              family: "cat-eps",
              resolvedRoute: "route-kwb-1",
            },
          },
        },
      });
      expect(() => assertReservationEpochFresh(runPaths.journalPath, "key_writer_a", 0)).toThrow(StaleEpochFenceError);

      // Two lanes reassigning at once (key lane + harness lane) commit one after the other, each on the epoch the
      // other committed, never two records for the same epoch.
      let route = 0;
      const fakeRace = startFakeT3Server({
        capabilities: makeOpaqueCapabilities(),
        resolveModelsHandler: () => ({
          ok: true,
          status: "ok",
          snapshotId: "snap-dyn-002",
          assignments: { reviewer: { ...v2Lock.roles.reviewer, resolvedRoute: `route-race-${++route}` } },
        }),
      });
      const raceClient = new McpClient({ mcpUrl: fakeRace.mcpUrl, token: fakeRace.token });
      await raceClient.initialize();
      try {
        const reassign = () => validateAndReassignSlots({
          runId, stage: "key", journalPath: runPaths.journalPath, client: raceClient, baseLock: v2Lock,
          slots: ["reviewer"], forceReassignReason: "race",
        });
        const epochs = (await Promise.all([reassign(), reassign()])).map((r) => r.epoch);
        expect(epochs).toEqual([2, 3]);
        const recorded = parseJournalFile(runPaths.journalPath).entries
          .filter((e) => e.type === "assignment_epoch")
          .map((e) => (e.payload as { epoch: number }).epoch);
        expect(recorded).toEqual([1, 2, 3]);
      } finally {
        await raceClient.close();
        fakeRace.stop();
      }

      // Stale-epoch fence -> :eN retry -> approval stall -> normal resume at current epoch must reattach to :eN
      // without redispatching; and a subsequent slot reassignment must not invalidate the completed receipt.
      const keyBrief = assembleBrief({
        runDir: runPaths.runDir,
        requestPath: runPaths.requestPath,
        expectedRequestSha256: replayJournal(runPaths.journalPath).state.requestSha256!,
        role: "key_writer_a",
        briefId: `key-writer-a-${baseSha.slice(0, 12)}`,
        baseSha,
        keyPhase: "spec",
      });
      const keyBaseCid = `fullsend:${runId}:key:key_writer_a:${baseSha}`;
      const fakeResume = startFakeT3Server({
        capabilities: makeOpaqueCapabilities(),
        exposeRunClientRequestId: true,
        outputHandler: () => ({
          status: "no_contract",
          oracle_command: null,
          rules: [],
          reason: "No deterministic contract.",
        }),
      });
      fakeResume.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1, remaining: 1 });
      const resumeClient = new McpClient({ mcpUrl: fakeResume.mcpUrl, token: fakeResume.token });
      await resumeClient.initialize();
      try {
        let launchCallCursor = 0;
        const drainLaunchCalls = () => {
          const all = fakeResume.calls.filter((c) => c.toolName === "t3_thread_launch");
          const next = all.slice(launchCallCursor);
          launchCallCursor = all.length;
          return next;
        };
        const drainLaunchCids = () => drainLaunchCalls().map((c) => c.args.clientRequestId);
        let launchedThreadCursor = 0;
        const drainLaunchedThreadCids = () => {
          const next = fakeResume.launchedThreads.slice(launchedThreadCursor);
          launchedThreadCursor = fakeResume.launchedThreads.length;
          return next.map((t) => t.clientRequestId);
        };

        // Epoch 2 is stale (current epoch is 3): launch fence forces retry under :e3, which then stalls on approval.
        let stallErr: unknown;
        try {
          await runChecker({
            runId,
            runDir: runPaths.runDir,
            requestPath: runPaths.requestPath,
            journalPath: runPaths.journalPath,
            repoRoot: repoDir,
            role: "key_writer_a",
            commitSha: baseSha,
            baseSha,
            brief: keyBrief,
            lock: v2Lock,
            capabilities: makeOpaqueCapabilities(),
            client: resumeClient,
            clientRequestId: keyBaseCid,
            expectedEpoch: 2,
            skipPreDispatchValidation: true,
          });
        } catch (err) {
          stallErr = err;
        }
        expect(stallErr).toBeInstanceOf(ThreadStalledError);
        expect((stallErr as ThreadStalledError).stopReason).toBe("stalled_on_approval");
        expect(drainLaunchCids()).toEqual([`${keyBaseCid}:e3`]);
        expect(drainLaunchedThreadCids()).toEqual([`${keyBaseCid}:e3`]);

        // Reassign key_writer_a at epoch 4 BEFORE the stalled :e3 checker completes and cleans up:
        // reattaching, completing, and cleaning up must keep the original epoch-0 model (not rewrite it to deepseek-r2),
        // even when called with the effective lock + immutable baseLock.
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "assignment_epoch",
          stage: "key",
          transitionId: `${runId}:routing:epoch:4`,
          payload: {
            epoch: 4,
            snapshotId: "snap-dyn-004",
            mode: "resolve_remaining",
            assignments: {
              key_writer_a: {
                ...v2Lock.roles.key_writer_a,
                provider: "openrouter",
                model: "deepseek-r2",
                canonicalModel: "deepseek/deepseek-r2",
                family: "cat-zeta",
                resolvedRoute: "route-kwa-4",
              },
            },
          },
        });
        const effLockEpoch4 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);

        // Normal resume at epoch 4 with unsuffixed baseCid must reattach to :e3 (still 1 launch RPC total),
        // complete & clean up with the original model, and NOT rewrite the replayed receipt to deepseek-r2.
        fakeResume.setThreadState(fakeResume.launchedThreads[0]!.threadId, { status: "completed", pendingRequestCount: 0 });
        const resumed = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch4,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: keyBaseCid,
          expectedEpoch: 4,
          skipPreDispatchValidation: true,
        });
        expect(resumed.reattached).toBe(true);
        expect(resumed.clientRequestId).toBe(`${keyBaseCid}:e3`);
        expect(resumed.model).toBe(v2Lock.roles.key_writer_a.model);
        expect(drainLaunchCids()).toEqual([]);
        expect(drainLaunchedThreadCids()).toEqual([]);
        const afterCleanup = replayJournal(runPaths.journalPath).state.checkers[`${keyBaseCid}:e3`];
        expect(afterCleanup?.cleanedUp).toBe(true);
        expect(afterCleanup?.modelSelection?.model).toBe(v2Lock.roles.key_writer_a.model);

        // Next resume after cleanup must still return the original epoch-0 model with zero extra launch RPCs.
        const cachedAfterReassign = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch4,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: keyBaseCid,
          expectedEpoch: 4,
          skipPreDispatchValidation: true,
        });
        expect(cachedAfterReassign.reattached).toBe(true);
        expect(cachedAfterReassign.clientRequestId).toBe(`${keyBaseCid}:e3`);
        expect(cachedAfterReassign.model).toBe(v2Lock.roles.key_writer_a.model);
        expect(drainLaunchCids()).toEqual([]);
        expect(drainLaunchedThreadCids()).toEqual([]);

        // Finding 3: an undispatched prepared :e1 record (launchDispatched: false, old model) must not strand
        // normal resume at epoch 4 when validation accepts the current assignment without reassigning.
        const stalePrepCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:stale-prep`;
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_prepared",
          stage: "checker",
          transitionId: `${stalePrepCid}:e1:prepared`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: `${stalePrepCid}:e1`,
            modelSelection: {
              provider: v2Lock.roles.key_writer_a.provider,
              model: v2Lock.roles.key_writer_a.model,
            },
            provider: v2Lock.roles.key_writer_a.provider,
            model: v2Lock.roles.key_writer_a.model,
            launchDispatched: false,
          },
        });
        const stalePrepRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch4,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: stalePrepCid,
        });
        expect(stalePrepRes.clientRequestId).toBe(`${stalePrepCid}:e4`);
        expect(stalePrepRes.model).toBe("deepseek-r2");
        expect(drainLaunchCids()).toEqual([`${stalePrepCid}:e4`]);
        expect(drainLaunchedThreadCids()).toEqual([`${stalePrepCid}:e4`]);

        // Finding 4: rate-limit backoff at a nonzero epoch (4) must preserve the exact clientRequestId
        // across same-route retries instead of switching to :e4 and duplicating the remote thread.
        const rlCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:rl-backoff`;
        fakeResume.injectFault("t3_thread_launch", {
          kind: "drop_after_launch",
          status: 429,
          message: "429 rate limited after launch accepted",
          remaining: 1,
          match: (args) => String(args.clientRequestId ?? "").startsWith(rlCid),
        });
        const rlRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch4,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: rlCid,
          expectedEpoch: 4,
          skipPreDispatchValidation: true,
          rateLimitBackoffMs: 1,
        });
        expect(rlRes.clientRequestId).toBe(rlCid);
        expect(drainLaunchCids()).toEqual([rlCid, rlCid]);
        expect(drainLaunchedThreadCids()).toEqual([rlCid]);
        const rlRec = replayJournal(runPaths.journalPath).state.checkers[rlCid];
        expect(rlRec?.cleanedUp).toBe(true);
        expect(rlRec?.projectId).toBeDefined();
        expect(fakeResume.projects.has(rlRec!.projectId!)).toBe(false);
        expect(fakeResume.deletedProjectIds).toContain(rlRec!.projectId!);

        // Sol R4 Finding 1: 429 after T3 accepts a key-writer launch + another slot advances the epoch during
        // backoff (leaving key_writer_a's route unchanged) -> stale-epoch retry must preserve the exact clientRequestId
        // instead of switching to :e5 and duplicating the remote thread.
        const rlEpochCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:rl-epoch-bump`;
        fakeResume.injectFault("t3_thread_launch", {
          kind: "drop_after_launch",
          status: 429,
          message: "429 rate limited after launch accepted before epoch bump",
          remaining: 1,
          match: (args) => String(args.clientRequestId ?? "").startsWith(rlEpochCid),
        });
        let bumpedDuringBackoff = false;
        const rlEpochRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch4,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: rlEpochCid,
          expectedEpoch: 4,
          skipPreDispatchValidation: true,
          rateLimitBackoffMs: 1,
          sleep: async () => {
            if (!bumpedDuringBackoff) {
              bumpedDuringBackoff = true;
              appendJournalEvent(runPaths.journalPath, {
                runId,
                type: "assignment_epoch",
                stage: "key",
                transitionId: `${runId}:routing:epoch:5`,
                payload: {
                  epoch: 5,
                  snapshotId: "snap-dyn-e5",
                  mode: "resolve_remaining",
                  reason: "reviewer_moved_during_kwa_backoff",
                  reassignedSlots: ["reviewer"],
                  assignments: {
                    reviewer: {
                      ...v2Lock.roles.reviewer,
                      resolvedRoute: "route-rev-e5",
                    },
                  },
                },
              });
            }
          },
        });
        expect(bumpedDuringBackoff).toBe(true);
        expect(rlEpochRes.clientRequestId).toBe(rlEpochCid);
        expect(drainLaunchCids()).toEqual([rlEpochCid, rlEpochCid]);
        expect(drainLaunchedThreadCids()).toEqual([rlEpochCid]);
        const rlEpochRec = replayJournal(runPaths.journalPath).state.checkers[rlEpochCid];
        expect(rlEpochRec?.cleanedUp).toBe(true);
        expect(rlEpochRec?.projectId).toBeDefined();
        expect(fakeResume.projects.has(rlEpochRec!.projectId!)).toBe(false);
        expect(fakeResume.deletedProjectIds).toContain(rlEpochRec!.projectId!);

        // Sol R4 Finding 2: a capped :e1 key writer resumed under epoch 5 (reassigned model) completes as
        // :e1:cap-retry-2 with actual assignmentEpoch=5; assertReplayedKeyStageValid must validate against the
        // recorded launch epoch (5), not the :e1 suffix in the clientRequestId.
        const capEpochBaseCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:cap-epoch`;
        const effLockEpoch5 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_capped",
          stage: "checker",
          transitionId: `${capEpochBaseCid}:e1:capped`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: `${capEpochBaseCid}:e1`,
            threadId: "fake-capped-e1",
            modelSelection: {
              provider: v2Lock.roles.key_writer_a.provider,
              model: v2Lock.roles.key_writer_a.model,
              ...(v2Lock.roles.key_writer_a.options ? { options: v2Lock.roles.key_writer_a.options } : {}),
            },
            provider: v2Lock.roles.key_writer_a.provider,
            model: v2Lock.roles.key_writer_a.model,
            assignmentEpoch: 1,
            family: v2Lock.roles.key_writer_a.family,
            resolvedRoute: v2Lock.roles.key_writer_a.resolvedRoute,
            capKind: "no_progress",
            attempt: 1,
            elapsedMs: 1000,
            capMs: 1000,
            interrupted: true,
            error: "capped on epoch 1",
          },
        });
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_cleaned_up",
          stage: "checker",
          transitionId: `${capEpochBaseCid}:e1:cleaned`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: `${capEpochBaseCid}:e1`,
            modelSelection: {
              provider: v2Lock.roles.key_writer_a.provider,
              model: v2Lock.roles.key_writer_a.model,
              ...(v2Lock.roles.key_writer_a.options ? { options: v2Lock.roles.key_writer_a.options } : {}),
            },
            provider: v2Lock.roles.key_writer_a.provider,
            model: v2Lock.roles.key_writer_a.model,
          },
        });
        const capRetryRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch5,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: capEpochBaseCid,
          expectedEpoch: 5,
          skipPreDispatchValidation: true,
        });
        expect(capRetryRes.clientRequestId).toBe(`${capEpochBaseCid}:e1:cap-retry-2`);
        expect(capRetryRes.model).toBe("deepseek-r2");
        expect(drainLaunchCids()).toEqual([`${capEpochBaseCid}:e1:cap-retry-2`]);
        expect(drainLaunchedThreadCids()).toEqual([`${capEpochBaseCid}:e1:cap-retry-2`]);
        const capState = replayJournal(runPaths.journalPath).state;
        const capRetryRec = capState.checkers[`${capEpochBaseCid}:e1:cap-retry-2`];
        expect(capRetryRec?.assignmentEpoch).toBe(5);
        expect(capRetryRec?.family).toBe("cat-zeta");
        expect(capRetryRec?.resolvedRoute).toBe("route-kwa-4");
        const kwbEpoch5 = effLockEpoch5.roles.key_writer_b;
        const syntheticWriterBRec = {
          role: "key_writer_b",
          briefId: "kwb-cap-check",
          briefSha256: "b".repeat(64),
          requestSha256: keyBrief.requestSha256,
          baseSha,
          commitSha: baseSha,
          clientRequestId: `fullsend:${runId}:key:key_writer_b:${baseSha}:cap-epoch`,
          status: "completed" as const,
          cleanedUp: true,
          startedSeq: capRetryRec!.startedSeq,
          completedSeq: capRetryRec!.completedSeq,
          modelSelection: {
            provider: kwbEpoch5.provider,
            model: kwbEpoch5.model,
            ...(kwbEpoch5.options && kwbEpoch5.options.length > 0 ? { options: kwbEpoch5.options } : {}),
          },
          provider: kwbEpoch5.provider,
          model: kwbEpoch5.model,
          assignmentEpoch: 5,
          family: kwbEpoch5.family,
          ...("canonicalModel" in kwbEpoch5 && kwbEpoch5.canonicalModel ? { canonicalModel: kwbEpoch5.canonicalModel } : {}),
          ...("resolvedRoute" in kwbEpoch5 && kwbEpoch5.resolvedRoute !== undefined ? { resolvedRoute: kwbEpoch5.resolvedRoute } : {}),
        };
        const capKeyDecision = {
          decision: "skipped_no_contract" as const,
          baseSha,
          requestSha256: keyBrief.requestSha256,
          decidedSeq: capState.lastSeq + 1,
          decidedAt: new Date().toISOString(),
          keyWriterA: {
            role: "key_writer_a" as const,
            family: "cat-zeta",
            provider: "openrouter",
            model: "deepseek-r2",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            status: "no_contract" as const,
            oracleCommand: null,
            rules: [],
            reason: "no contract",
          },
          keyWriterB: {
            role: "key_writer_b" as const,
            family: kwbEpoch5.family,
            provider: kwbEpoch5.provider,
            model: kwbEpoch5.model,
            briefId: "kwb-cap-check",
            briefSha256: "b".repeat(64),
            status: "no_contract" as const,
            oracleCommand: null,
            rules: [],
            reason: "no contract",
          },
          skipReason: "no contract",
        };
        const checkersForCapReplay = {
          [`${capEpochBaseCid}:e1:cap-retry-2`]: capRetryRec!,
          [syntheticWriterBRec.clientRequestId]: syntheticWriterBRec,
        };
        expect(() =>
          assertReplayedKeyStageValid(capKeyDecision, {
            baseSha,
            expectedRequestSha256: keyBrief.requestSha256,
            lock: effLockEpoch5,
            baseLock: v2Lock,
            routing: capState.routing,
            checkers: checkersForCapReplay,
          }),
        ).not.toThrow();
        // Forging keyWriterA back to epoch 1's model must still be rejected.
        expect(() =>
          assertReplayedKeyStageValid(
            {
              ...capKeyDecision,
              keyWriterA: {
                ...capKeyDecision.keyWriterA,
                family: v2Lock.roles.key_writer_a.family,
                provider: v2Lock.roles.key_writer_a.provider,
                model: v2Lock.roles.key_writer_a.model,
              },
            },
            {
              baseSha,
              expectedRequestSha256: keyBrief.requestSha256,
              lock: effLockEpoch5,
              baseLock: v2Lock,
              routing: capState.routing,
              checkers: checkersForCapReplay,
            },
          ),
        ).toThrow(PipelineInvariantError);
        // Sol R5 Finding 4 & T-86d605f6: replay must require exact match on (provider, model, canonicalModel,
        // options, family, resolvedRoute) and reject any assignment recorded after attempt.startedSeq.
        expect(() =>
          assertReplayedKeyStageValid(capKeyDecision, {
            baseSha,
            expectedRequestSha256: keyBrief.requestSha256,
            lock: effLockEpoch5,
            baseLock: v2Lock,
            routing: capState.routing,
            checkers: {
              ...checkersForCapReplay,
              [`${capEpochBaseCid}:e1:cap-retry-2`]: {
                ...capRetryRec!,
                canonicalModel: "forged/wrong-canonical-model",
              },
            },
          }),
        ).toThrow(PipelineInvariantError);
        expect(() =>
          assertReplayedKeyStageValid(capKeyDecision, {
            baseSha,
            expectedRequestSha256: keyBrief.requestSha256,
            lock: effLockEpoch5,
            baseLock: v2Lock,
            routing: capState.routing,
            checkers: {
              ...checkersForCapReplay,
              [`${capEpochBaseCid}:e1:cap-retry-2`]: {
                ...capRetryRec!,
                modelSelection: {
                  provider: capRetryRec!.modelSelection!.provider,
                  model: capRetryRec!.modelSelection!.model,
                  options: [{ id: "reasoningEffort", value: "low" }],
                },
              },
            },
          }),
        ).toThrow(PipelineInvariantError);
        expect(() =>
          assertReplayedKeyStageValid(capKeyDecision, {
            baseSha,
            expectedRequestSha256: keyBrief.requestSha256,
            lock: effLockEpoch5,
            baseLock: v2Lock,
            routing: {
              ...capState.routing!,
              epochs: capState.routing!.epochs.map((e) =>
                e.epoch === 5 ? { ...e, recordedSeq: capRetryRec!.startedSeq + 1 } : e,
              ),
            },
            checkers: checkersForCapReplay,
          }),
        ).toThrow(PipelineInvariantError);

        // Sol R4 Finding 3: a fresh harness dispatch (initial validation succeeds, no explicit expectedEpoch) must
        // still apply the epoch fence right before t3_thread_launch so a key-lane reassignment during project
        // creation never launches the harness on the superseded route.
        const harnessFenceCid = `fullsend:${runId}:key:harness:write:${baseSha}:fence`;
        let bumpedDuringProjectCreate = false;
        let supersededProjectId: string | undefined;
        const fenceClient: McpToolCaller = {
          supportsBeforeForwardHook: resumeClient.supportsBeforeForwardHook,
          async callTool(name, args, callHooks) {
            const res = await resumeClient.callTool(name, args, callHooks);
            if (name === "t3_project_create" && !bumpedDuringProjectCreate) {
              bumpedDuringProjectCreate = true;
              const projObj = (res as { project?: { id?: string }; id?: string } | null);
              supersededProjectId = projObj?.project?.id ?? projObj?.id;
              appendJournalEvent(runPaths.journalPath, {
                runId,
                type: "assignment_epoch",
                stage: "key",
                transitionId: `${runId}:routing:epoch:6`,
                payload: {
                  epoch: 6,
                  snapshotId: "snap-dyn-e6",
                  mode: "resolve_remaining",
                  reason: "key_lane_reassigned_during_harness_project_create",
                  reassignedSlots: ["key_writer_a"],
                  assignments: {
                    key_writer_a: {
                      ...v2Lock.roles.key_writer_a,
                      provider: "openrouter",
                      model: "qwen-3-coder",
                      canonicalModel: "qwen/qwen-3-coder",
                      family: "cat-alpha",
                      resolvedRoute: "route-kwa-e6",
                    },
                  },
                },
              });
            }
            return res;
          },
        };
        const harnessFenceRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          slot: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch5,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: fenceClient,
          clientRequestId: harnessFenceCid,
        });
        expect(bumpedDuringProjectCreate).toBe(true);
        expect(harnessFenceRes.clientRequestId).toBe(`${harnessFenceCid}:e6`);
        expect(harnessFenceRes.model).toBe("qwen-3-coder");
        const harnessFenceLaunches = drainLaunchCalls();
        expect(harnessFenceLaunches.map((c) => c.args.clientRequestId)).toEqual([`${harnessFenceCid}:e6`]);
        expect(harnessFenceLaunches[0]!.args.resolvedRoute).toBe("route-kwa-e6");
        expect(drainLaunchedThreadCids()).toEqual([`${harnessFenceCid}:e6`]);
        expect(supersededProjectId).toBeDefined();
        expect(fakeResume.deletedProjectIds).toContain(supersededProjectId!);

        // Sol R4 Finding 4: after a route-only reassignment (same provider/model/options, different resolvedRoute),
        // a resumed checker must record the route its launch actually used in attempt_accepted.
        const routeOnlyCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:route-only`;
        const effLockEpoch6 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        fakeResume.injectFault("t3_thread_wait", {
          kind: "stalled_on_approval",
          pendingRequestCount: 1,
          remaining: 1,
          match: (_args, thread) => thread?.clientRequestId === routeOnlyCid,
        });
        let routeOnlyErr: unknown;
        try {
          await runChecker({
            runId,
            runDir: runPaths.runDir,
            requestPath: runPaths.requestPath,
            journalPath: runPaths.journalPath,
            repoRoot: repoDir,
            role: "key_writer_a",
            commitSha: baseSha,
            baseSha,
            brief: keyBrief,
            lock: effLockEpoch6,
            baseLock: v2Lock,
            capabilities: makeOpaqueCapabilities(),
            client: resumeClient,
            clientRequestId: routeOnlyCid,
            expectedEpoch: 6,
            skipPreDispatchValidation: true,
          });
        } catch (err) {
          routeOnlyErr = err;
        }
        expect(routeOnlyErr).toBeInstanceOf(ThreadStalledError);
        expect(drainLaunchCids()).toEqual([routeOnlyCid]);
        expect(drainLaunchedThreadCids()).toEqual([routeOnlyCid]);
        // Route-only reassignment at epoch 7: identical provider, model, family, options; only resolvedRoute changes.
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "assignment_epoch",
          stage: "key",
          transitionId: `${runId}:routing:epoch:7`,
          payload: {
            epoch: 7,
            snapshotId: "snap-dyn-e7",
            mode: "resolve_remaining",
            reason: "route_only_reassignment",
            reassignedSlots: ["key_writer_a"],
            assignments: {
              key_writer_a: {
                ...v2Lock.roles.key_writer_a,
                provider: "openrouter",
                model: "qwen-3-coder",
                canonicalModel: "qwen/qwen-3-coder",
                family: "cat-alpha",
                resolvedRoute: "route-kwa-e7-only",
              },
            },
          },
        });
        const effLockEpoch7 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        const stalledRouteThread = fakeResume.launchedThreads.find((t) => t.clientRequestId === routeOnlyCid);
        expect(stalledRouteThread).toBeDefined();
        fakeResume.setThreadState(stalledRouteThread!.threadId, { status: "completed", pendingRequestCount: 0 });
        const routeOnlyResumed = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch7,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: routeOnlyCid,
          expectedEpoch: 7,
          skipPreDispatchValidation: true,
        });
        expect(routeOnlyResumed.reattached).toBe(true);
        expect(routeOnlyResumed.clientRequestId).toBe(routeOnlyCid);
        expect(drainLaunchCids()).toEqual([]);
        expect(drainLaunchedThreadCids()).toEqual([]);
        const acceptedRouteOnly = parseJournalFile(runPaths.journalPath).entries.find(
          (e) =>
            e.type === "attempt_accepted" &&
            (e.payload as { clientRequestId?: string }).clientRequestId === routeOnlyCid,
        );
        expect(acceptedRouteOnly).toBeDefined();
        expect((acceptedRouteOnly!.payload as { resolvedRoute?: unknown; epoch?: number }).resolvedRoute).toBe("route-kwa-e6");
        expect((acceptedRouteOnly!.payload as { resolvedRoute?: unknown; epoch?: number }).epoch).toBe(6);

        // Sol R5 Finding 1a: T3 accepts launch and returns 429, then the SAME slot's route changes during backoff
        // (epoch 7 -> epoch 8). Reconcile must resolve the accepted thread and reattach instead of launching a second
        // thread under :e8 or leaking the original project.
        const rlSameSlotAcceptedCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:rl-same-slot-accepted`;
        fakeResume.injectFault("t3_thread_launch", {
          kind: "drop_after_launch",
          status: 429,
          message: "429 rate limited after launch accepted before same-slot route change",
          remaining: 1,
          match: (args) => String(args.clientRequestId ?? "") === rlSameSlotAcceptedCid,
        });
        let sameSlotAcceptedBumped = false;
        const rlSameSlotAcceptedRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch7,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: rlSameSlotAcceptedCid,
          expectedEpoch: 7,
          skipPreDispatchValidation: true,
          rateLimitBackoffMs: 1,
          sleep: async () => {
            if (!sameSlotAcceptedBumped) {
              sameSlotAcceptedBumped = true;
              appendJournalEvent(runPaths.journalPath, {
                runId,
                type: "assignment_epoch",
                stage: "key",
                transitionId: `${runId}:routing:epoch:8`,
                payload: {
                  epoch: 8,
                  snapshotId: "snap-dyn-e8",
                  mode: "resolve_remaining",
                  reason: "same_slot_route_change_during_accepted_429_backoff",
                  reassignedSlots: ["key_writer_a"],
                  assignments: {
                    key_writer_a: {
                      ...v2Lock.roles.key_writer_a,
                      provider: "openrouter",
                      model: "deepseek-r2",
                      canonicalModel: "deepseek/deepseek-r2",
                      family: "cat-zeta",
                      resolvedRoute: "route-kwa-e8-changed",
                    },
                  },
                },
              });
            }
          },
        });
        expect(sameSlotAcceptedBumped).toBe(true);
        expect(rlSameSlotAcceptedRes.clientRequestId).toBe(rlSameSlotAcceptedCid);
        expect(rlSameSlotAcceptedRes.reattached).toBe(true);
        expect(rlSameSlotAcceptedRes.model).toBe("qwen-3-coder");
        expect(drainLaunchCids()).toEqual([rlSameSlotAcceptedCid]);
        expect(drainLaunchedThreadCids()).toEqual([rlSameSlotAcceptedCid]);
        const rlSameSlotAcceptedRec = replayJournal(runPaths.journalPath).state.checkers[rlSameSlotAcceptedCid];
        expect(rlSameSlotAcceptedRec?.status).toBe("completed");
        // Sol R7 Blocker 1: reattaching from reconcileDispatchedPreparedChecker always sets projectPreserved: true
        // so normal completion cleanup uses forceDelete: false and never force-deletes an archived bystander thread.
        expect(rlSameSlotAcceptedRec?.cleanedUp).toBe(false);
        expect(rlSameSlotAcceptedRec?.projectPreserved).toBe(true);
        expect(rlSameSlotAcceptedRec?.projectId).toBeDefined();
        expect(fakeResume.projects.has(rlSameSlotAcceptedRec!.projectId!)).toBe(true);
        expect(fakeResume.deletedProjectIds).not.toContain(rlSameSlotAcceptedRec!.projectId!);
        const acceptedDeletes = fakeResume.calls.filter(
          (c) => c.toolName === "t3_project_delete" && c.args.projectId === rlSameSlotAcceptedRec!.projectId,
        );
        expect(acceptedDeletes).toHaveLength(1);
        expect(acceptedDeletes[0]!.args.force).toBe(false);

        // Sol R5 Finding 1b: T3 rejects launch with 429 (no thread created), then the SAME slot's route changes
        // during backoff (epoch 8 -> epoch 9). Reconcile must clean up the original prepared project before
        // launching the replacement under :e9.
        const rlSameSlotRejectedCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:rl-same-slot-rejected`;
        const effLockEpoch8 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        fakeResume.injectFault("t3_thread_launch", {
          kind: "http_error",
          status: 429,
          message: "429 rejected before thread creation",
          remaining: 1,
          match: (args) => String(args.clientRequestId ?? "") === rlSameSlotRejectedCid,
        });
        let sameSlotRejectedBumped = false;
        const rlSameSlotRejectedRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch8,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: rlSameSlotRejectedCid,
          expectedEpoch: 8,
          skipPreDispatchValidation: true,
          rateLimitBackoffMs: 1,
          sleep: async () => {
            if (!sameSlotRejectedBumped) {
              sameSlotRejectedBumped = true;
              appendJournalEvent(runPaths.journalPath, {
                runId,
                type: "assignment_epoch",
                stage: "key",
                transitionId: `${runId}:routing:epoch:9`,
                payload: {
                  epoch: 9,
                  snapshotId: "snap-dyn-e9",
                  mode: "resolve_remaining",
                  reason: "same_slot_route_change_during_rejected_429_backoff",
                  reassignedSlots: ["key_writer_a"],
                  assignments: {
                    key_writer_a: {
                      ...v2Lock.roles.key_writer_a,
                      provider: "openrouter",
                      model: "qwen-3-coder",
                      canonicalModel: "qwen/qwen-3-coder",
                      family: "cat-alpha",
                      resolvedRoute: "route-kwa-e9-replacement",
                    },
                  },
                },
              });
            }
          },
        });
        expect(sameSlotRejectedBumped).toBe(true);
        expect(rlSameSlotRejectedRes.clientRequestId).toBe(`${rlSameSlotRejectedCid}:e9`);
        expect(rlSameSlotRejectedRes.model).toBe("qwen-3-coder");
        expect(drainLaunchCids()).toEqual([rlSameSlotRejectedCid, `${rlSameSlotRejectedCid}:e9`]);
        expect(drainLaunchedThreadCids()).toEqual([`${rlSameSlotRejectedCid}:e9`]);
        const afterRejectedState = replayJournal(runPaths.journalPath).state;
        const origRejectedRec = afterRejectedState.checkers[rlSameSlotRejectedCid];
        expect(origRejectedRec?.cleanedUp).toBe(true);
        expect(origRejectedRec?.projectId).toBeDefined();
        expect(fakeResume.projects.has(origRejectedRec!.projectId!)).toBe(false);
        expect(fakeResume.deletedProjectIds).toContain(origRejectedRec!.projectId!);
        const replAcceptedRec = afterRejectedState.checkers[`${rlSameSlotRejectedCid}:e9`];
        expect(replAcceptedRec?.status).toBe("completed");
        expect(replAcceptedRec?.cleanedUp).toBe(true);
        expect(replAcceptedRec?.projectId).toBeDefined();
        expect(fakeResume.projects.has(replAcceptedRec!.projectId!)).toBe(false);
        // Integrity judge T-2e1476d0: assert original launch -> original project deletion -> replacement launch order.
        const origLaunchIdx = fakeResume.calls.findIndex(
          (c) => c.toolName === "t3_thread_launch" && c.args.clientRequestId === rlSameSlotRejectedCid,
        );
        const origDeleteIdx = fakeResume.calls.findIndex(
          (c) =>
            c.toolName === "t3_project_delete" &&
            c.args.projectId === origRejectedRec!.projectId &&
            c.args.force === false,
        );
        const replLaunchIdx = fakeResume.calls.findIndex(
          (c) => c.toolName === "t3_thread_launch" && c.args.clientRequestId === `${rlSameSlotRejectedCid}:e9`,
        );
        expect(origLaunchIdx).toBeGreaterThanOrEqual(0);
        expect(origDeleteIdx).toBeGreaterThan(origLaunchIdx);
        expect(replLaunchIdx).toBeGreaterThan(origDeleteIdx);

        // Sol R6 Blocker 1: Reattaching after an accepted 429 when the project contains an unrelated thread must
        // carry projectPreserved through checker_started -> completion -> normal cleanup (forceDelete: false) so
        // the project and unrelated thread are preserved instead of force-deleted.
        const rlSameSlotUnrelatedCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:rl-same-slot-unrelated`;
        const effLockEpoch9 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        fakeResume.injectFault("t3_thread_launch", {
          kind: "drop_after_launch",
          status: 429,
          message: "429 rate limited after launch accepted with unrelated thread",
          remaining: 1,
          match: (args) => String(args.clientRequestId ?? "") === rlSameSlotUnrelatedCid,
        });
        let unrelatedInjected = false;
        let unrelatedBystanderThreadId = "";
        const rlUnrelatedRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch9,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: rlSameSlotUnrelatedCid,
          expectedEpoch: 9,
          skipPreDispatchValidation: true,
          rateLimitBackoffMs: 1,
          sleep: async () => {
            if (!unrelatedInjected) {
              unrelatedInjected = true;
              const prepProjectId = replayJournal(runPaths.journalPath).state.checkers[rlSameSlotUnrelatedCid]?.projectId;
              expect(prepProjectId).toBeDefined();
              const bystander = (await resumeClient.callTool("t3_thread_launch", {
                projectId: prepProjectId!,
                title: "Unrelated bystander thread in reattached project",
                message: "preserve this thread",
                clientRequestId: `unrelated-bystander-${runId}`,
              })) as { threadId?: string };
              unrelatedBystanderThreadId = String(bystander.threadId ?? "");
              // Sol R7 Blocker 1: archive the bystander so t3_thread_list omits it during reattachment;
              // reconcileDispatchedPreparedChecker must still set projectPreserved: true so cleanup never force-deletes it.
              fakeResume.setThreadState(unrelatedBystanderThreadId, { archived: true });
              appendJournalEvent(runPaths.journalPath, {
                runId,
                type: "assignment_epoch",
                stage: "key",
                transitionId: `${runId}:routing:epoch:10`,
                payload: {
                  epoch: 10,
                  snapshotId: "snap-dyn-e10",
                  mode: "resolve_remaining",
                  reason: "same_slot_route_change_during_accepted_429_with_unrelated",
                  reassignedSlots: ["key_writer_a"],
                  assignments: {
                    key_writer_a: {
                      ...v2Lock.roles.key_writer_a,
                      provider: "openrouter",
                      model: "deepseek-r2",
                      canonicalModel: "deepseek/deepseek-r2",
                      family: "cat-zeta",
                      resolvedRoute: "route-kwa-e10-unrelated",
                    },
                  },
                },
              });
            }
          },
        });
        expect(unrelatedInjected).toBe(true);
        const unrelatedBystanderLaunch = fakeResume.launchedThreads.find(
          (t) => t.clientRequestId === `unrelated-bystander-${runId}`,
        );
        expect(unrelatedBystanderLaunch).toBeDefined();
        expect(unrelatedBystanderThreadId).toBe(unrelatedBystanderLaunch!.threadId);
        expect(rlUnrelatedRes.clientRequestId).toBe(rlSameSlotUnrelatedCid);
        expect(rlUnrelatedRes.reattached).toBe(true);
        expect(rlUnrelatedRes.model).toBe("qwen-3-coder");
        expect(drainLaunchCids()).toEqual([rlSameSlotUnrelatedCid, `unrelated-bystander-${runId}`]);
        expect(drainLaunchedThreadCids()).toEqual([rlSameSlotUnrelatedCid, `unrelated-bystander-${runId}`]);
        const unrelatedRec = replayJournal(runPaths.journalPath).state.checkers[rlSameSlotUnrelatedCid];
        expect(unrelatedRec?.status).toBe("completed");
        expect(unrelatedRec?.cleanedUp).toBe(false);
        expect(unrelatedRec?.projectPreserved).toBe(true);
        expect(unrelatedRec?.projectId).toBeDefined();
        expect(unrelatedRec?.checkoutDir).toBeDefined();
        expect(existsSync(unrelatedRec!.checkoutDir!)).toBe(true);
        expect(fakeResume.projects.has(unrelatedRec!.projectId!)).toBe(true);
        expect(fakeResume.deletedProjectIds).not.toContain(unrelatedRec!.projectId!);
        const unrelatedDeletes = fakeResume.calls.filter(
          (c) => c.toolName === "t3_project_delete" && c.args.projectId === unrelatedRec!.projectId,
        );
        expect(unrelatedDeletes).toHaveLength(1);
        expect(unrelatedDeletes[0]!.args.force).toBe(false);
        // Unarchive the bystander to verify it survived intact inside the preserved project.
        fakeResume.setThreadState(unrelatedBystanderThreadId, { archived: false });
        const listedAfterUnrelated = (await resumeClient.callTool("t3_thread_list", {
          projectId: unrelatedRec!.projectId!,
          limit: 50,
          includeSubagents: true,
        })) as { threads?: Array<{ threadId?: string; id?: string }> };
        expect(
          (listedAfterUnrelated.threads ?? []).some((t) => (t.threadId ?? t.id) === unrelatedBystanderThreadId),
        ).toBe(true);
        // Cached completion resume must also preserve the project without force-deleting.
        const effLockEpoch10 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        const unrelatedCachedRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch10,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: rlSameSlotUnrelatedCid,
        });
        expect(unrelatedCachedRes.clientRequestId).toBe(rlSameSlotUnrelatedCid);
        expect(unrelatedCachedRes.reattached).toBe(true);
        expect(drainLaunchCids()).toEqual([]);
        expect(drainLaunchedThreadCids()).toEqual([]);
        expect(fakeResume.projects.has(unrelatedRec!.projectId!)).toBe(true);
        const unrelatedDeletesAfterCached = fakeResume.calls.filter(
          (c) => c.toolName === "t3_project_delete" && c.args.projectId === unrelatedRec!.projectId,
        );
        expect(unrelatedDeletesAfterCached).toHaveLength(2);
        expect(unrelatedDeletesAfterCached.map((c) => c.args.force)).toEqual([false, false]);

        // Sol R6 Blocker 2: When an accepted 429 launch is hidden from t3_thread_list and non-forced project
        // deletion fails (checker_cleanup_deferred), launchDispatched must be preserved across replay and resume
        // must fail closed without silently launching a replacement under :e11 while the old project still exists.
        const rlHiddenArchivedCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:rl-hidden-archived`;
        fakeResume.injectFault("t3_thread_launch", {
          kind: "drop_after_launch",
          status: 429,
          message: "429 rate limited after launch accepted before archive",
          remaining: 1,
          match: (args) => String(args.clientRequestId ?? "") === rlHiddenArchivedCid,
        });
        let hiddenArchivedSetup = false;
        let hiddenAcceptedThreadId = "";
        let hiddenErr1: unknown;
        try {
          await runChecker({
            runId,
            runDir: runPaths.runDir,
            requestPath: runPaths.requestPath,
            journalPath: runPaths.journalPath,
            repoRoot: repoDir,
            role: "key_writer_a",
            commitSha: baseSha,
            baseSha,
            brief: keyBrief,
            lock: effLockEpoch10,
            baseLock: v2Lock,
            capabilities: makeOpaqueCapabilities(),
            client: resumeClient,
            clientRequestId: rlHiddenArchivedCid,
            expectedEpoch: 10,
            skipPreDispatchValidation: true,
            rateLimitBackoffMs: 1,
            sleep: async () => {
              if (!hiddenArchivedSetup) {
                hiddenArchivedSetup = true;
                const acceptedThread = fakeResume.launchedThreads.find((t) => t.clientRequestId === rlHiddenArchivedCid);
                expect(acceptedThread).toBeDefined();
                hiddenAcceptedThreadId = acceptedThread!.threadId;
                fakeResume.setThreadState(hiddenAcceptedThreadId, { archived: true });
                appendJournalEvent(runPaths.journalPath, {
                  runId,
                  type: "assignment_epoch",
                  stage: "key",
                  transitionId: `${runId}:routing:epoch:11`,
                  payload: {
                    epoch: 11,
                    snapshotId: "snap-dyn-e11",
                    mode: "resolve_remaining",
                    reason: "same_slot_route_change_during_hidden_accepted_429",
                    reassignedSlots: ["key_writer_a"],
                    assignments: {
                      key_writer_a: {
                        ...v2Lock.roles.key_writer_a,
                        provider: "openrouter",
                        model: "qwen-3-coder",
                        canonicalModel: "qwen/qwen-3-coder",
                        family: "cat-alpha",
                        resolvedRoute: "route-kwa-e11-hidden",
                      },
                    },
                  },
                });
              }
            },
          });
        } catch (err) {
          hiddenErr1 = err;
        }
        expect(hiddenArchivedSetup).toBe(true);
        const hiddenRecAfterRun1 = replayJournal(runPaths.journalPath).state.checkers[rlHiddenArchivedCid];
        expect(hiddenRecAfterRun1?.status).toBe("prepared");
        expect(hiddenRecAfterRun1?.cleanedUp).toBe(false);
        expect(hiddenRecAfterRun1?.launchDispatched).toBe(true);
        expect(hiddenRecAfterRun1?.projectPreserved).toBe(true);
        expect(hiddenRecAfterRun1?.projectId).toBeDefined();
        const expectedHiddenDeleteRefusal = `MCP tool t3_project_delete failed: Project '${hiddenRecAfterRun1!.projectId!}' is not empty (1 thread(s) including archived); pass force=true to delete.`;
        expect(hiddenErr1).toBeInstanceOf(Error);
        expect((hiddenErr1 as Error).message).toBe(expectedHiddenDeleteRefusal);
        expect(fakeResume.projects.has(hiddenRecAfterRun1!.projectId!)).toBe(true);
        const hiddenDeletesAfterRun1 = fakeResume.calls.filter(
          (c) => c.toolName === "t3_project_delete" && c.args.projectId === hiddenRecAfterRun1!.projectId,
        );
        expect(hiddenDeletesAfterRun1).toHaveLength(1);
        expect(hiddenDeletesAfterRun1[0]!.args.force).toBe(false);
        expect(drainLaunchCids()).toEqual([rlHiddenArchivedCid]);
        expect(drainLaunchedThreadCids()).toEqual([rlHiddenArchivedCid]);

        // Sol R9 Blocker 1: even if a visible unrelated thread with the EXACT SAME title and NO clientRequestId
        // exists while the accepted thread is archived, reconcileDispatchedPreparedChecker must NOT bind/reattach
        // to the same-title bystander, must NOT launch :e11, and must keep preserving the project (force: false).
        const hiddenAcceptedThread = fakeResume.launchedThreads.find((t) => t.threadId === hiddenAcceptedThreadId);
        expect(hiddenAcceptedThread).toBeDefined();
        const sameTitleBystander = (await resumeClient.callTool("t3_thread_launch", {
          projectId: hiddenRecAfterRun1!.projectId!,
          title: hiddenAcceptedThread!.title,
          message: "unrelated same-title thread without clientRequestId",
        })) as { threadId?: string };
        const sameTitleBystanderId = String(sameTitleBystander.threadId ?? "");
        expect(sameTitleBystanderId).not.toBe("");
        expect(sameTitleBystanderId).not.toBe(hiddenAcceptedThreadId);
        expect(drainLaunchCids()).toEqual([undefined]);
        expect(drainLaunchedThreadCids()).toEqual([undefined]);

        // Normal resume at epoch 11 while the accepted thread is still hidden must NOT bind the same-title bystander,
        // treat the old attempt as undispatched, or launch a replacement under :e11.
        const effLockEpoch11 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        const expectedHiddenDeleteRefusal2 = `MCP tool t3_project_delete failed: Project '${hiddenRecAfterRun1!.projectId!}' is not empty (2 thread(s) including archived); pass force=true to delete.`;
        let hiddenErr2: unknown;
        try {
          await runChecker({
            runId,
            runDir: runPaths.runDir,
            requestPath: runPaths.requestPath,
            journalPath: runPaths.journalPath,
            repoRoot: repoDir,
            role: "key_writer_a",
            commitSha: baseSha,
            baseSha,
            brief: keyBrief,
            lock: effLockEpoch11,
            baseLock: v2Lock,
            capabilities: makeOpaqueCapabilities(),
            client: resumeClient,
            clientRequestId: rlHiddenArchivedCid,
          });
        } catch (err) {
          hiddenErr2 = err;
        }
        expect(hiddenErr2).toBeInstanceOf(Error);
        expect((hiddenErr2 as Error).message).toBe(expectedHiddenDeleteRefusal2);
        const hiddenRecAfterRun2 = replayJournal(runPaths.journalPath).state.checkers[rlHiddenArchivedCid];
        expect(hiddenRecAfterRun2?.status).toBe("prepared");
        expect(hiddenRecAfterRun2?.threadId).toBeUndefined();
        expect(hiddenRecAfterRun2?.cleanedUp).toBe(false);
        expect(hiddenRecAfterRun2?.projectPreserved).toBe(true);
        expect(fakeResume.interruptedThreads.some((it) => it.threadId === sameTitleBystanderId)).toBe(false);
        expect(drainLaunchCids()).toEqual([]);
        expect(drainLaunchedThreadCids()).toEqual([]);
        expect(fakeResume.projects.has(hiddenRecAfterRun1!.projectId!)).toBe(true);
        const hiddenDeletesAfterRun2 = fakeResume.calls.filter(
          (c) => c.toolName === "t3_project_delete" && c.args.projectId === hiddenRecAfterRun1!.projectId,
        );
        expect(hiddenDeletesAfterRun2).toHaveLength(2);
        expect(hiddenDeletesAfterRun2.map((c) => c.args.force)).toEqual([false, false]);

        // Once the hidden accepted thread becomes visible again, resume reattaches to it, scans its transcript,
        // completes without launching :e11, and keeps the preserved project safe (no force delete).
        fakeResume.setThreadState(hiddenAcceptedThreadId, { archived: false });
        const hiddenResumed = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch11,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: rlHiddenArchivedCid,
        });
        expect(hiddenResumed.clientRequestId).toBe(rlHiddenArchivedCid);
        expect(hiddenResumed.threadId).toBe(hiddenAcceptedThreadId);
        expect(hiddenResumed.reattached).toBe(true);
        expect(hiddenResumed.model).toBe("deepseek-r2");
        expect(drainLaunchCids()).toEqual([]);
        expect(drainLaunchedThreadCids()).toEqual([]);
        const hiddenRecFinal = replayJournal(runPaths.journalPath).state.checkers[rlHiddenArchivedCid];
        expect(hiddenRecFinal?.status).toBe("completed");
        expect(hiddenRecFinal?.transcriptScanned).toBe(true);
        expect(hiddenRecFinal?.transcriptScanOk).toBe(true);
        expect(hiddenRecFinal?.projectPreserved).toBe(true);
        expect(fakeResume.projects.has(hiddenRecAfterRun1!.projectId!)).toBe(true);
        const hiddenDeletesFinal = fakeResume.calls.filter(
          (c) => c.toolName === "t3_project_delete" && c.args.projectId === hiddenRecAfterRun1!.projectId,
        );
        expect(hiddenDeletesFinal).toHaveLength(3);
        expect(hiddenDeletesFinal.map((c) => c.args.force)).toEqual([false, false, false]);

        // Sol R7 Blocker 2: A crash after successful cleanup of an old prepared attempt leaves it
        // status="prepared", cleanedUp=true (with launchDispatched preserved by checker_cleaned_up).
        // Resume must treat cleaned-up prepared attempts (both baseCid and :eN) as retired and advance
        // to the replacement :eN request ID instead of failing on model mismatch.
        const retiredBaseCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:retired-prep-base`;
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_prepared",
          stage: "checker",
          transitionId: `${retiredBaseCid}:prepared`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: retiredBaseCid,
            projectId: "proj-retired-base",
            modelSelection: { provider: "openrouter", model: "deepseek-r2" },
            provider: "openrouter",
            model: "deepseek-r2",
            assignmentEpoch: 10,
            family: "cat-zeta",
            canonicalModel: "deepseek/deepseek-r2",
            resolvedRoute: "route-kwa-e10-unrelated",
            launchDispatched: false,
          },
        });
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_progress",
          stage: "checker",
          transitionId: `${retiredBaseCid}:dispatch`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: retiredBaseCid,
            projectId: "proj-retired-base",
            modelSelection: { provider: "openrouter", model: "deepseek-r2" },
            provider: "openrouter",
            model: "deepseek-r2",
            launchDispatched: true,
          },
        });
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_cleaned_up",
          stage: "checker",
          transitionId: `${retiredBaseCid}:cleaned`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: retiredBaseCid,
            projectId: "proj-retired-base",
            modelSelection: { provider: "openrouter", model: "deepseek-r2" },
            provider: "openrouter",
            model: "deepseek-r2",
          },
        });
        const retiredBaseReplayed = replayJournal(runPaths.journalPath).state.checkers[retiredBaseCid];
        expect(retiredBaseReplayed?.status).toBe("prepared");
        expect(retiredBaseReplayed?.cleanedUp).toBe(true);
        expect(retiredBaseReplayed?.launchDispatched).toBe(true);
        const retiredBaseRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch11,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: retiredBaseCid,
        });
        expect(retiredBaseRes.clientRequestId).toBe(`${retiredBaseCid}:e11`);
        expect(retiredBaseRes.model).toBe("qwen-3-coder");
        expect(drainLaunchCids()).toEqual([`${retiredBaseCid}:e11`]);
        expect(drainLaunchedThreadCids()).toEqual([`${retiredBaseCid}:e11`]);

        // Also verify a cleaned-up prepared :e10 attempt is treated as retired and advances to :e11.
        const retiredEpochCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:retired-prep-epoch`;
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_prepared",
          stage: "checker",
          transitionId: `${retiredEpochCid}:e10:prepared`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: `${retiredEpochCid}:e10`,
            projectId: "proj-retired-e10",
            modelSelection: { provider: "openrouter", model: "deepseek-r2" },
            provider: "openrouter",
            model: "deepseek-r2",
            assignmentEpoch: 10,
            family: "cat-zeta",
            canonicalModel: "deepseek/deepseek-r2",
            resolvedRoute: "route-kwa-e10-unrelated",
            launchDispatched: true,
          },
        });
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_cleaned_up",
          stage: "checker",
          transitionId: `${retiredEpochCid}:e10:cleaned`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: `${retiredEpochCid}:e10`,
            projectId: "proj-retired-e10",
            modelSelection: { provider: "openrouter", model: "deepseek-r2" },
            provider: "openrouter",
            model: "deepseek-r2",
          },
        });
        const retiredEpochReplayed = replayJournal(runPaths.journalPath).state.checkers[`${retiredEpochCid}:e10`];
        expect(retiredEpochReplayed?.status).toBe("prepared");
        expect(retiredEpochReplayed?.cleanedUp).toBe(true);
        expect(retiredEpochReplayed?.launchDispatched).toBe(true);
        const retiredEpochRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch11,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: retiredEpochCid,
        });
        expect(retiredEpochRes.clientRequestId).toBe(`${retiredEpochCid}:e11`);
        expect(retiredEpochRes.model).toBe("qwen-3-coder");
        expect(drainLaunchCids()).toEqual([`${retiredEpochCid}:e11`]);
        expect(drainLaunchedThreadCids()).toEqual([`${retiredEpochCid}:e11`]);

        // Sol R8 Finding 2 (dynamic lock): a cleaned-up status="started" checker at the current epoch (:e11)
        // must be treated as retired and allocate a fresh attempt ID (:e11:retry-1) instead of waiting on the
        // deleted thread.
        const retiredStartedCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:retired-started-e11`;
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_started",
          stage: "checker",
          transitionId: `${retiredStartedCid}:e11:started`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: `${retiredStartedCid}:e11`,
            projectId: "proj-retired-started-e11",
            threadId: "deleted-thread-retired-e11",
            modelSelection: { provider: "openrouter", model: "qwen-3-coder" },
            provider: "openrouter",
            model: "qwen-3-coder",
            assignmentEpoch: 11,
            family: "cat-alpha",
            canonicalModel: "qwen/qwen-3-coder",
            resolvedRoute: "route-kwa-e11-hidden",
          },
        });
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_cleaned_up",
          stage: "checker",
          transitionId: `${retiredStartedCid}:e11:cleaned`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: `${retiredStartedCid}:e11`,
            projectId: "proj-retired-started-e11",
            modelSelection: { provider: "openrouter", model: "qwen-3-coder" },
            provider: "openrouter",
            model: "qwen-3-coder",
          },
        });
        const retiredStartedRes = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch11,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: retiredStartedCid,
        });
        expect(retiredStartedRes.clientRequestId).toBe(`${retiredStartedCid}:e11:retry-1`);
        expect(retiredStartedRes.model).toBe("qwen-3-coder");
        expect(drainLaunchCids()).toEqual([`${retiredStartedCid}:e11:retry-1`]);
        expect(drainLaunchedThreadCids()).toEqual([`${retiredStartedCid}:e11:retry-1`]);

        // Sol R8 Finding 3: a writer prepared in epoch 11 (launchDispatched: false) that resumes and completes
        // under epoch 12 (which changed only key_writer_b's route) must validate against its journaled
        // dispatch/launch sequence (launchDispatchedSeq), NOT the earlier checker_prepared startedSeq.
        const prepInE11Cid = `fullsend:${runId}:key:key_writer_a:${baseSha}:prep-e11-resume-e12`;
        const prepCheckoutDir = join(tmp, "prep-e11-checkout");
        mkdirSync(join(prepCheckoutDir, ".git", "info"), { recursive: true });
        const prepProj = (await resumeClient.callTool("t3_project_create", {
          title: `fullsend-checker-${runId}-prep-e11`,
          workspaceRoot: prepCheckoutDir,
        })) as { project?: { id?: string }; id?: string };
        const prepProjId = String(prepProj.project?.id ?? prepProj.id ?? "");
        expect(fakeResume.projects.has(prepProjId)).toBe(true);
        appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "checker_prepared",
          stage: "checker",
          transitionId: `${prepInE11Cid}:prepared`,
          payload: {
            role: "key_writer_a",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            requestSha256: keyBrief.requestSha256,
            baseSha,
            commitSha: baseSha,
            clientRequestId: prepInE11Cid,
            projectId: prepProjId,
            checkoutDir: prepCheckoutDir,
            modelSelection: {
              provider: "openrouter",
              model: "qwen-3-coder",
              options: v2Lock.roles.key_writer_a.options,
            },
            provider: "openrouter",
            model: "qwen-3-coder",
            assignmentEpoch: 11,
            family: "cat-alpha",
            canonicalModel: "qwen/qwen-3-coder",
            resolvedRoute: "route-kwa-e11-hidden",
            launchDispatched: false,
          },
        });
        const prepBeforeE12 = replayJournal(runPaths.journalPath).state.checkers[prepInE11Cid]!;
        expect(prepBeforeE12.launchDispatchedSeq).toBeUndefined();

        // Unrelated routing change: epoch 12 changes ONLY key_writer_b's route.
        const epoch12Entry = appendJournalEvent(runPaths.journalPath, {
          runId,
          type: "assignment_epoch",
          stage: "key",
          transitionId: `${runId}:routing:epoch:12`,
          payload: {
            epoch: 12,
            snapshotId: "snap-dyn-e12",
            mode: "resolve_remaining",
            reason: "unrelated_writer_b_route_change",
            reassignedSlots: ["key_writer_b"],
            assignments: {
              key_writer_b: {
                ...v2Lock.roles.key_writer_b,
                provider: "claudeAgent",
                model: "claude-opus-5-5",
                canonicalModel: "anthropic/claude-opus-5-5",
                family: "cat-beta",
                options: [{ id: "effort", value: "high" }],
                resolvedRoute: "route-kwb-e12-only",
              },
            },
          },
        });
        const effLockEpoch12 = effectiveLockForState(v2Lock, replayJournal(runPaths.journalPath).state);
        const resumedInE12A = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_a",
          commitSha: baseSha,
          baseSha,
          brief: keyBrief,
          lock: effLockEpoch12,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: prepInE11Cid,
        });
        expect(resumedInE12A.clientRequestId).toBe(prepInE11Cid);
        expect(drainLaunchCids()).toEqual([prepInE11Cid]);
        expect(drainLaunchedThreadCids()).toEqual([prepInE11Cid]);

        const keyBriefB = assembleBrief({
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          expectedRequestSha256: replayJournal(runPaths.journalPath).state.requestSha256!,
          role: "key_writer_b",
          briefId: `key-writer-b-${baseSha.slice(0, 12)}`,
          baseSha,
          keyPhase: "spec",
        });
        const writerBE12Cid = `fullsend:${runId}:key:key_writer_b:${baseSha}:e12-peer`;
        const resumedInE12B = await runChecker({
          runId,
          runDir: runPaths.runDir,
          requestPath: runPaths.requestPath,
          journalPath: runPaths.journalPath,
          repoRoot: repoDir,
          role: "key_writer_b",
          commitSha: baseSha,
          baseSha,
          brief: keyBriefB,
          lock: effLockEpoch12,
          baseLock: v2Lock,
          capabilities: makeOpaqueCapabilities(),
          client: resumeClient,
          clientRequestId: writerBE12Cid,
        });
        expect(drainLaunchCids()).toEqual([resumedInE12B.clientRequestId]);
        expect(drainLaunchedThreadCids()).toEqual([resumedInE12B.clientRequestId]);

        const stateAfterE12 = replayJournal(runPaths.journalPath).state;
        const completedAInE12 = stateAfterE12.checkers[prepInE11Cid]!;
        expect(completedAInE12.assignmentEpoch).toBe(12);
        expect(completedAInE12.startedSeq).toBeLessThan(epoch12Entry.seq);
        expect(completedAInE12.launchDispatchedSeq).toBeDefined();
        expect(completedAInE12.launchDispatchedSeq!).toBeGreaterThan(epoch12Entry.seq);

        const e12KeyDecision = {
          decision: "skipped_no_contract" as const,
          baseSha,
          requestSha256: stateAfterE12.requestSha256!,
          decidedSeq: stateAfterE12.lastSeq + 1,
          decidedAt: new Date().toISOString(),
          keyWriterA: {
            role: "key_writer_a" as const,
            provider: "openrouter",
            model: "qwen-3-coder",
            family: "cat-alpha",
            briefId: keyBrief.briefId,
            briefSha256: keyBrief.briefSha256,
            status: "no_contract" as const,
            oracleCommand: null,
            rules: [],
            reason: "No deterministic contract.",
          },
          keyWriterB: {
            role: "key_writer_b" as const,
            provider: "claudeAgent",
            model: "claude-opus-5-5",
            family: "cat-beta",
            briefId: keyBriefB.briefId,
            briefSha256: keyBriefB.briefSha256,
            status: "no_contract" as const,
            oracleCommand: null,
            rules: [],
            reason: "No deterministic contract.",
          },
        };
        // Must pass replay: epoch 12 was recorded before writer A's dispatch/launch (even though after checker_prepared).
        expect(() =>
          assertReplayedKeyStageValid(e12KeyDecision, {
            runId,
            baseSha,
            expectedRequestSha256: stateAfterE12.requestSha256!,
            lock: effLockEpoch12,
            baseLock: v2Lock,
            routing: stateAfterE12.routing,
            checkers: {
              [prepInE11Cid]: completedAInE12,
              [resumedInE12B.clientRequestId]: stateAfterE12.checkers[resumedInE12B.clientRequestId]!,
            },
          }),
        ).not.toThrow();
        // Negative check: if writer A's launchDispatchedSeq preceded epoch 12, claiming assignmentEpoch=12 still fails replay.
        expect(() =>
          assertReplayedKeyStageValid(e12KeyDecision, {
            runId,
            baseSha,
            expectedRequestSha256: stateAfterE12.requestSha256!,
            lock: effLockEpoch12,
            baseLock: v2Lock,
            routing: stateAfterE12.routing,
            checkers: {
              [prepInE11Cid]: { ...completedAInE12, launchDispatchedSeq: epoch12Entry.seq - 1 },
              [resumedInE12B.clientRequestId]: stateAfterE12.checkers[resumedInE12B.clientRequestId]!,
            },
          }),
        ).toThrow(PipelineInvariantError);
      } finally {
        await resumeClient.close();
        fakeResume.stop();
      }
    } finally {
      await client.close();
      fake.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
    }

    // crash-safe isolated write protocol: worktree launch, Turn Verification Gate, atomic CAS, idempotent resume reconciliation, and missing threadId recovery
    {
    const tmp = mkdtempSync(join(tmpdir(), "fs-dyn-write-cas-"));
    const repoDir = join(tmp, "repo");
    const stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    const { baseSha } = initGitRepo(repoDir);
    const runId = "dyn-write-cas";
    const runPaths = resolveRunPaths(stateDir, runId);
    mkdirSync(runPaths.runDir, { recursive: true });
    const v2Lock = makeLockV2();
    writeFileSync(runPaths.lockSnapshotPath, serializeLockSnapshot(v2Lock), { mode: 0o600 });
    const requestSha256 = seedRunCreated(
      runPaths.journalPath,
      runId,
      repoDir,
      baseSha,
      runPaths.requestPath,
      runPaths.lockSnapshotPath,
    );

    const capabilities = makeOpaqueCapabilities();
    let capturedWorktreePath: string | undefined;

    const fake = startFakeT3Server({
      capabilities,
      initialProjects: [{ id: "proj-1", title: "repo", workspaceRoot: repoDir }],
      outputHandler: (args) => {
        const ws = args.workspaceStrategy as { type?: string; worktreePath?: string } | undefined;
        if (ws?.type === "existing_worktree" && ws.worktreePath) {
          capturedWorktreePath = ws.worktreePath;
          writeFileSync(join(ws.worktreePath, "app.ts"), "export const v = 42;\n");
          runGit(["add", "app.ts"], ws.worktreePath);
          runGit(["commit", "-m", "feat: set v = 42"], ws.worktreePath);
        }
        return { claims: ["Updated v to 42"], grade_runner: null };
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    await client.initialize();

    try {
      // 1. Full dynamic build via isolated worktree -> attempt_prepared -> attempt_bound -> attempt_verified -> CAS -> attempt_accepted.
      const built = await runDefaultT3Build({
        runId,
        runDir: runPaths.runDir,
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        baseSha,
        baseBranch: "main",
        requestPath: runPaths.requestPath,
        requestSha256,
        projectId: "proj-1",
        lock: v2Lock,
        capabilities,
        client,
        waitPollTimeoutMs: 200,
      });

      expect(capturedWorktreePath).toBeDefined();
      expect(existsSync(capturedWorktreePath!)).toBe(false); // Cleaned up after CAS promotion!
      expect(runGit(["rev-parse", "HEAD"], repoDir)).toBe(built.headSha);
      expect(runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoDir)).toBe(built.branch);

      const launch = fake.launchedThreads[0]!;
      expect(launch.workspaceStrategy).toEqual({
        type: "existing_worktree",
        worktreePath: capturedWorktreePath,
      });
      expect(launch.resolvedRoute).toBe("route-builder-0");

      const afterBuild = replayJournal(runPaths.journalPath).state;
      const buildAttempt = Object.values(afterBuild.routing?.attempts ?? {})[0]!;
      expect(buildAttempt.status).toBe("accepted");
      expect(buildAttempt.candidateHeadSha).toBe(built.headSha);
      expect(buildAttempt.requestEvidence).toBeDefined();
      expect(effectiveThread(afterBuild, "builder", v2Lock)?.threadId).toBe(built.threadId);
      expect(slotHistory(afterBuild, "builder").families).toEqual(["cat-alpha"]);

      // Reassigning builder to a new epoch/model invalidates effectiveThread (forces fresh-thread rehydration!).
      appendJournalEvent(runPaths.journalPath, {
        runId,
        type: "assignment_epoch",
        stage: "fix",
        transitionId: `${runId}:routing:epoch:1`,
        payload: {
          epoch: 1,
          snapshotId: "snap-dyn-002",
          mode: "resolve_remaining",
          assignments: {
            builder: {
              provider: "openrouter",
              model: "qwen-3-coder",
              canonicalModel: "qwen/qwen-3-coder",
              family: "cat-eps",
              resolvedRoute: "route-builder-1",
              timeoutMs: 600_000,
              maxRounds: 3,
            },
          },
        },
      });
      expect(effectiveThread(replayJournal(runPaths.journalPath).state, "builder", v2Lock)).toBeUndefined();

      // 2. Crash recovery: attempt_verified without attempt_accepted -> idempotent CAS reconciliation!
      const fixPrep = prepareIsolatedWriteAttempt({
        runId,
        runDir: runPaths.runDir,
        stage: "fix",
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        attemptId: "fix-crash-cas",
        slot: "fix_builder",
        epoch: 1,
        clientRequestId: `fullsend:${runId}:fix:crash-cas`,
        baseHeadSha: built.headSha,
        branch: built.branch,
        role: v2Lock.roles.fix_builder,
      });
      writeFileSync(join(fixPrep.worktreePath, "app.ts"), "export const v = 99;\n");
      runGit(["add", "app.ts"], fixPrep.worktreePath);
      runGit(["commit", "-m", "fix: set v = 99"], fixPrep.worktreePath);
      const fixHeadSha = runGit(["rev-parse", "HEAD"], fixPrep.worktreePath);

      await verifyWriteAttempt({
        runId,
        stage: "fix",
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        worktreePath: fixPrep.worktreePath,
        attemptId: "fix-crash-cas",
        slot: "fix_builder",
        epoch: 1,
        clientRequestId: `fullsend:${runId}:fix:crash-cas`,
        baseHeadSha: built.headSha,
        candidateHeadSha: fixHeadSha,
        acceptedRef: fixPrep.acceptedRef,
        branch: built.branch,
        role: v2Lock.roles.fix_builder,
      });

      // Also simulate crash after attempt_prepared (missing attempt_bound) where thread exists in T3!
      const orphanCid = `fullsend:${runId}:fix:orphan-bind`;
      await client.callTool("t3_thread_launch", {
        projectId: "proj-1",
        title: `orphan-attempt-recover`,
        clientRequestId: orphanCid,
        modelSelection: { provider: "claudeAgent", model: "claude-opus-5-5" },
        message: "orphan",
      });
      prepareIsolatedWriteAttempt({
        runId,
        runDir: runPaths.runDir,
        stage: "fix",
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        attemptId: "orphan-attempt-recover",
        slot: "fix_builder",
        epoch: 1,
        clientRequestId: orphanCid,
        baseHeadSha: fixHeadSha,
        branch: built.branch,
        role: v2Lock.roles.fix_builder,
      });

      // Reconcile both!
      const reconciled = await reconcilePendingWriteAttempts({
        runId,
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        projectId: "proj-1",
        client,
      });
      expect(reconciled.promotedAttempts.map((a) => a.attemptId)).toEqual(["fix-crash-cas"]);
      expect(reconciled.recoveredBindings.map((b) => b.attemptId)).toEqual(["orphan-attempt-recover"]);
      expect(runGit(["rev-parse", "HEAD"], repoDir)).toBe(fixHeadSha);

      const finalState = replayJournal(runPaths.journalPath).state;
      expect(finalState.routing?.attempts["fix-crash-cas"]?.status).toBe("accepted");
      expect(finalState.routing?.attempts["orphan-attempt-recover"]?.status).toBe("bound");
      expect(finalState.routing?.attempts["orphan-attempt-recover"]?.threadId).toBeDefined();
    } finally {
      await client.close();
      fake.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
    }

    // resume validates ONLY non-finished slots via t3_validate_assignment instead of hard-failing on finished slot's retired Epoch 0 model, and split child inherits Epoch 0 + epochs + historicalFamilies
    {
    const tmp = mkdtempSync(join(tmpdir(), "fs-dyn-resume-split-"));
    const repoDir = join(tmp, "repo");
    const stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    const { baseSha } = initGitRepo(repoDir);
    const runId = "dyn-resume-finished";
    const runPaths = resolveRunPaths(stateDir, runId);
    mkdirSync(runPaths.runDir, { recursive: true });

    // Lock v2 where key_writer_a used "retired-model-v0" at Epoch 0 (which is NO LONGER in capabilities on resume!).
    const v2Lock = makeLockV2({
      key_writer_a: {
        provider: "openrouter",
        model: "retired-model-v0",
        canonicalModel: "openrouter/retired-model-v0",
        family: "cat-gamma",
        resolvedRoute: "route-kwa-retired",
        timeoutMs: 300_000,
        maxRounds: 1,
      },
    });
    const epoch0Bytes = Buffer.from(serializeLockSnapshot(v2Lock), "utf8");
    writeFileSync(runPaths.lockSnapshotPath, epoch0Bytes, { mode: 0o600 });
    const lockSha256 = sha256Bytes(epoch0Bytes);
    const requestSha256 = seedRunCreated(
      runPaths.journalPath,
      runId,
      repoDir,
      baseSha,
      runPaths.requestPath,
      runPaths.lockSnapshotPath,
    );

    // Mark intake, issue, preflight, and key completed so key_writer_a is a FINISHED slot!
    for (const st of ["intake", "issue", "preflight", "key"] as const) {
      appendJournalEvent(runPaths.journalPath, {
        runId,
        type: "transition_completed",
        stage: st,
        transitionId: `${runId}:${st}:1`,
        payload: st === "preflight" ? { lockPath: runPaths.lockSnapshotPath, lockSha256 } : {},
      });
    }
    appendJournalEvent(runPaths.journalPath, {
      runId,
      type: "checker_completed",
      stage: "checker",
      transitionId: `fullsend:${runId}:key:key_writer_a:${baseSha}:completed`,
      payload: {
        role: "key_writer_a",
        briefId: "b1",
        briefSha256: "a".repeat(64),
        requestSha256,
        baseSha,
        commitSha: baseSha,
        clientRequestId: `fullsend:${runId}:key:key_writer_a:${baseSha}`,
        modelSelection: { provider: "openrouter", model: "retired-model-v0" },
        provider: "openrouter",
        model: "retired-model-v0",
        output: { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" },
      },
    });
    appendJournalEvent(runPaths.journalPath, {
      runId,
      type: "checker_completed",
      stage: "checker",
      transitionId: `fullsend:${runId}:key:key_writer_b:${baseSha}:completed`,
      payload: {
        role: "key_writer_b",
        briefId: "b2",
        briefSha256: "b".repeat(64),
        requestSha256,
        baseSha,
        commitSha: baseSha,
        clientRequestId: `fullsend:${runId}:key:key_writer_b:${baseSha}`,
        modelSelection: { provider: "antigravity", model: "gemini-4-neon" },
        provider: "antigravity",
        model: "gemini-4-neon",
        output: { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" },
      },
    });
    appendJournalEvent(runPaths.journalPath, {
      runId,
      type: "key_stage_decided",
      stage: "key",
      transitionId: `${runId}:key:decided`,
      payload: {
        decision: "skipped_no_contract",
        baseSha,
        requestSha256,
        keyWriterA: {
          role: "key_writer_a",
          family: "cat-gamma",
          provider: "openrouter",
          model: "retired-model-v0",
          briefId: "b1",
          briefSha256: "a".repeat(64),
          status: "no_contract",
          oracleCommand: null,
          rules: [],
          reason: "no contract",
        },
        keyWriterB: {
          role: "key_writer_b",
          family: "cat-alpha",
          provider: "antigravity",
          model: "gemini-4-neon",
          briefId: "b2",
          briefSha256: "b".repeat(64),
          status: "no_contract",
          oracleCommand: null,
          rules: [],
          reason: "no contract",
        },
        skipReason: "no contract",
      },
    });

    // Finding 8: assertReplayedKeyStageValid must validate each dynamic writer against its own accepted checker attempt
    // (an assignment from another epoch or harness reassignment must not satisfy a writer that ran on epoch 0).
    {
      const seeded = replayJournal(runPaths.journalPath).state;
      const fakeEpochRouting = {
        currentEpoch: 1,
        reservations: {},
        attempts: {},
        acceptedHistory: {},
        effectiveThreads: {},
        epochs: [
          {
            epoch: 1,
            snapshotId: "snap-other-epoch",
            recordedSeq: 100,
            recordedAt: new Date().toISOString(),
            mode: "resolve_remaining" as const,
            assignments: {
              key_writer_a: {
                ...v2Lock.roles.key_writer_a,
                provider: "openrouter",
                model: "deepseek-r2",
                canonicalModel: "deepseek/deepseek-r2",
                family: "cat-zeta",
                resolvedRoute: "route-kwa-other",
              },
            },
          },
        ],
      };
      // Valid epoch-0 key_stage_decided still passes even when lock is reassigned to epoch 1 (Finding 1).
      const effLockAfterKwaReassign = effectiveLockForState(v2Lock, { ...seeded, routing: fakeEpochRouting });
      expect(() =>
        assertReplayedKeyStageValid(seeded.keyStage!, {
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: fakeEpochRouting,
          checkers: seeded.checkers,
        }),
      ).not.toThrow();
      // Forged key_stage_decided claiming key_writer_a ran on epoch 1's deepseek-r2 must be rejected (Finding 8).
      expect(() =>
        assertReplayedKeyStageValid(
          {
            ...seeded.keyStage!,
            keyWriterA: {
              ...seeded.keyStage!.keyWriterA,
              family: "cat-zeta",
              provider: "openrouter",
              model: "deepseek-r2",
            },
          },
          {
            baseSha,
            expectedRequestSha256: requestSha256,
            lock: effLockAfterKwaReassign,
            baseLock: v2Lock,
            routing: fakeEpochRouting,
            checkers: seeded.checkers,
          },
        ),
      ).toThrow(PipelineInvariantError);

      // T-86d605f6: a forged key_stage_decided must not be satisfied by a later harness receipt, a pre-decision
      // harness receipt, a post-decision key-spec completion, or an epoch recorded after decidedSeq.
      const forgedKeyWriterA = {
        ...seeded.keyStage!.keyWriterA,
        family: "cat-zeta",
        provider: "openrouter",
        model: "deepseek-r2",
        briefId: "harness-write-forged",
        briefSha256: "c".repeat(64),
      };
      const forgedDecision = {
        ...seeded.keyStage!,
        keyWriterA: forgedKeyWriterA,
      };
      const laterHarnessReceipt = {
        role: "key_writer_a",
        briefId: forgedKeyWriterA.briefId,
        briefSha256: forgedKeyWriterA.briefSha256,
        requestSha256,
        baseSha,
        commitSha: baseSha,
        clientRequestId: `fullsend:${runId}:key:harness:write:${baseSha}:e1`,
        status: "completed" as const,
        cleanedUp: true,
        startedSeq: 110,
        completedSeq: 120,
        modelSelection: { provider: "openrouter", model: "deepseek-r2" },
        provider: "openrouter",
        model: "deepseek-r2",
        assignmentEpoch: 1,
        family: "cat-zeta",
        canonicalModel: "deepseek/deepseek-r2",
        resolvedRoute: "route-kwa-other",
      };
      // (a) Later harness receipt (role=key_writer_a, completedSeq > decidedSeq, epoch 1 recordedSeq > decidedSeq) -> rejected.
      expect(() =>
        assertReplayedKeyStageValid(forgedDecision, {
          runId,
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: fakeEpochRouting,
          checkers: { ...seeded.checkers, [laterHarnessReceipt.clientRequestId]: laterHarnessReceipt },
        }),
      ).toThrow(PipelineInvariantError);
      // (b) Pre-decision harness receipt (even if epoch 1 and completion both predate decidedSeq) -> rejected (not a key-spec CID).
      const preEpoch1Routing = {
        ...fakeEpochRouting,
        epochs: [{ ...fakeEpochRouting.epochs[0]!, recordedSeq: 1 }],
      };
      expect(() =>
        assertReplayedKeyStageValid(forgedDecision, {
          runId,
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: preEpoch1Routing,
          checkers: {
            ...seeded.checkers,
            [laterHarnessReceipt.clientRequestId]: {
              ...laterHarnessReceipt,
              startedSeq: 2,
              completedSeq: 3,
            },
          },
        }),
      ).toThrow(PipelineInvariantError);
      // (c) Post-decision key-spec completion (completedSeq > decidedSeq) -> rejected even with pre-decision epoch.
      const postDecidedKeySpecCid = `fullsend:${runId}:key:key_writer_a:${baseSha}:r2:e1`;
      expect(() =>
        assertReplayedKeyStageValid(forgedDecision, {
          runId,
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: preEpoch1Routing,
          checkers: {
            ...seeded.checkers,
            [postDecidedKeySpecCid]: {
              ...laterHarnessReceipt,
              clientRequestId: postDecidedKeySpecCid,
              startedSeq: 2,
              completedSeq: seeded.keyStage!.decidedSeq + 5,
            },
          },
        }),
      ).toThrow(PipelineInvariantError);
      // (d) Pre-decision key-spec completion referencing an epoch recorded AFTER decidedSeq -> rejected.
      expect(() =>
        assertReplayedKeyStageValid(forgedDecision, {
          runId,
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: fakeEpochRouting,
          checkers: {
            ...seeded.checkers,
            [postDecidedKeySpecCid]: {
              ...laterHarnessReceipt,
              clientRequestId: postDecidedKeySpecCid,
              startedSeq: 2,
              completedSeq: seeded.keyStage!.decidedSeq - 1,
            },
          },
        }),
      ).toThrow(PipelineInvariantError);
      // (e) Assignment epoch recorded AFTER attempt.startedSeq and BEFORE attempt.completedSeq -> rejected
      // (both with assignmentEpoch=1 and when assignmentEpoch is omitted).
      const postLaunchEpochRouting = {
        ...fakeEpochRouting,
        epochs: [{ ...fakeEpochRouting.epochs[0]!, recordedSeq: 4 }],
      };
      expect(() =>
        assertReplayedKeyStageValid(forgedDecision, {
          runId,
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: postLaunchEpochRouting,
          checkers: {
            ...seeded.checkers,
            [postDecidedKeySpecCid]: {
              ...laterHarnessReceipt,
              clientRequestId: postDecidedKeySpecCid,
              startedSeq: 2,
              completedSeq: seeded.keyStage!.decidedSeq - 1,
            },
          },
        }),
      ).toThrow(PipelineInvariantError);
      expect(() =>
        assertReplayedKeyStageValid(forgedDecision, {
          runId,
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: postLaunchEpochRouting,
          checkers: {
            ...seeded.checkers,
            [`fullsend:${runId}:key:key_writer_a:${baseSha}:r2`]: {
              ...laterHarnessReceipt,
              clientRequestId: `fullsend:${runId}:key:key_writer_a:${baseSha}:r2`,
              assignmentEpoch: undefined,
              startedSeq: 2,
              completedSeq: seeded.keyStage!.decidedSeq - 1,
            },
          },
        }),
      ).toThrow(PipelineInvariantError);
      // (f) Pre-launch epoch (recordedSeq <= startedSeq) with exact 6-field match passes, while any mismatch
      // in options/canonicalModel/resolvedRoute/family is rejected.
      const validPreLaunchReceipt = {
        ...laterHarnessReceipt,
        clientRequestId: postDecidedKeySpecCid,
        startedSeq: 2,
        completedSeq: seeded.keyStage!.decidedSeq - 1,
      };
      expect(() =>
        assertReplayedKeyStageValid(forgedDecision, {
          runId,
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: preEpoch1Routing,
          checkers: {
            ...seeded.checkers,
            [postDecidedKeySpecCid]: validPreLaunchReceipt,
          },
        }),
      ).not.toThrow();
      for (const badPatch of [
        { modelSelection: { provider: "openrouter", model: "deepseek-r2", options: [{ id: "effort", value: "low" }] } },
        { canonicalModel: undefined },
        { resolvedRoute: "route-wrong" },
        { family: undefined },
      ]) {
        expect(() =>
          assertReplayedKeyStageValid(forgedDecision, {
            runId,
            baseSha,
            expectedRequestSha256: requestSha256,
            lock: effLockAfterKwaReassign,
            baseLock: v2Lock,
            routing: preEpoch1Routing,
            checkers: {
              ...seeded.checkers,
              [postDecidedKeySpecCid]: { ...validPreLaunchReceipt, ...badPatch },
            },
          }),
        ).toThrow(PipelineInvariantError);
      }

      // T-95f2556f: synthetic refactor-part writers require recorded refactorScope and must match the
      // assignments in force at record.decidedSeq (rejecting assignments recorded after decidedSeq).
      const syntheticRefactorDecision = {
        ...seeded.keyStage!,
        decision: "skipped_no_contract" as const,
        keyWriterA: {
          ...seeded.keyStage!.keyWriterA,
          briefId: "refactor-part",
          briefSha256: "refactor-part",
        },
        keyWriterB: {
          ...seeded.keyStage!.keyWriterB,
          briefId: "refactor-part",
          briefSha256: "refactor-part",
        },
      };
      // Without recorded refactorScope, synthetic refactor-part writers must be rejected.
      expect(() =>
        assertReplayedKeyStageValid(syntheticRefactorDecision, {
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: fakeEpochRouting,
          checkers: {},
        }),
      ).toThrow(PipelineInvariantError);
      // With refactorScope, matching epoch 0 (in force at decidedSeq < 100) succeeds.
      expect(() =>
        assertReplayedKeyStageValid(syntheticRefactorDecision, {
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: fakeEpochRouting,
          checkers: {},
          refactorScope: ["app.ts"],
        }),
      ).not.toThrow();
      // With refactorScope, a synthetic writer claiming epoch 1 recorded AFTER decidedSeq (100 > decidedSeq) is rejected.
      expect(() =>
        assertReplayedKeyStageValid(
          {
            ...syntheticRefactorDecision,
            keyWriterA: {
              ...syntheticRefactorDecision.keyWriterA,
              family: "cat-zeta",
              provider: "openrouter",
              model: "deepseek-r2",
            },
          },
          {
            baseSha,
            expectedRequestSha256: requestSha256,
            lock: effLockAfterKwaReassign,
            baseLock: v2Lock,
            routing: fakeEpochRouting,
            checkers: {},
            refactorScope: ["app.ts"],
          },
        ),
      ).toThrow(PipelineInvariantError);
      // When epoch 1 was recorded BEFORE decidedSeq, synthetic writer must match epoch 1 (and reject stale epoch 0).
      const preDecisionRouting = {
        ...fakeEpochRouting,
        epochs: [{ ...fakeEpochRouting.epochs[0]!, recordedSeq: 1 }],
      };
      expect(() =>
        assertReplayedKeyStageValid(
          {
            ...syntheticRefactorDecision,
            keyWriterA: {
              ...syntheticRefactorDecision.keyWriterA,
              family: "cat-zeta",
              provider: "openrouter",
              model: "deepseek-r2",
            },
          },
          {
            baseSha,
            expectedRequestSha256: requestSha256,
            lock: effLockAfterKwaReassign,
            baseLock: v2Lock,
            routing: preDecisionRouting,
            checkers: {},
            refactorScope: ["app.ts"],
          },
        ),
      ).not.toThrow();
      expect(() =>
        assertReplayedKeyStageValid(syntheticRefactorDecision, {
          baseSha,
          expectedRequestSha256: requestSha256,
          lock: effLockAfterKwaReassign,
          baseLock: v2Lock,
          routing: preDecisionRouting,
          checkers: {},
          refactorScope: ["app.ts"],
        }),
      ).toThrow(PipelineInvariantError);
    }

    const validatedSlotsCalls: string[][] = [];
    const fake = startFakeT3Server({
      capabilities: makeOpaqueCapabilities(), // Notice retired-model-v0 is NOT in capabilities!
      validateAssignmentHandler: (args) => {
        expect("snapshotId" in args).toBe(false);
        const slots = Array.isArray(args.slots)
          ? (args.slots as Array<{ slot?: string }>).map((s) => String(s.slot ?? ""))
          : [];
        validatedSlotsCalls.push(slots);
        if (slots.includes("reviewer")) {
          return {
            valid: false,
            violations: ["Slot reviewer: model is banned."],
          };
        }
        return { valid: true, violations: [] };
      },
      resolveModelsHandler: () => ({
        ok: true,
        status: "ok",
        snapshotId: "snap-dyn-resumed",
        assignments: {
          reviewer: {
            provider: "openrouter",
            model: "qwen-3-coder",
            canonicalModel: "qwen/qwen-3-coder",
            family: "cat-eps",
            resolvedRoute: "route-rev-resumed",
          },
        },
      }),
    });

    try {
      // Resume pipeline into build stage (stop right after build via checkpoint to verify ensureMcp succeeded!).
      let builtHeadSha = "";
      try {
        await runPipeline(runId, {
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          buildRunner: async (bctx) => {
            writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
            runGit(["checkout", "-b", "feat/resumed"], repoDir);
            runGit(["add", "app.ts"], repoDir);
            runGit(["commit", "-m", "build"], repoDir);
            builtHeadSha = runGit(["rev-parse", "HEAD"], repoDir);
            // Verify reviewer was already reassigned during ensureMcp without failing on retired key_writer_a!
            expect(bctx.lock.version).toBe(2);
            expect(bctx.lock.roles.reviewer.model).toBe("qwen-3-coder");
            return { headSha: builtHeadSha, branch: "feat/resumed", claims: ["built"] };
          },
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped", reason: "none" }),
          integrityScanner: () => ({ flags: [] }),
          onCheckpoint: (pt) => {
            if (pt === "before_stage:review") throw new Error("stop-for-test-inspection");
          },
        });
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes("stop-for-test-inspection")) throw err;
      }
      const resumed = replayJournal(runPaths.journalPath).state;
      // First validateAssignment call checked ONLY non-finished slots (excluded finished key_writer_a/b/key_arbiter!).
      expect(validatedSlotsCalls.length).toBeGreaterThanOrEqual(1);
      expect(validatedSlotsCalls[0]).not.toContain("key_writer_a");
      expect(validatedSlotsCalls[0]).toContain("builder");
      expect(validatedSlotsCalls[0]).toContain("reviewer");
      expect(resumed.routing?.currentEpoch).toBe(1);
      expect(effectiveAssignment(resumed, "reviewer", v2Lock)?.model).toBe("qwen-3-coder");

      // Split-child inheritance: Epoch 0 lock.json stays byte-for-byte identical, child journal gets assignment_epoch + historicalFamilies!
      const childRunId = `${runId}-p1`;
      const childPaths = resolveRunPaths(stateDir, childRunId);
      mkdirSync(childPaths.runDir, { recursive: true });
      writeFileSync(childPaths.lockSnapshotPath, readFileSync(runPaths.lockSnapshotPath), { mode: 0o600 });
      seedRunCreated(childPaths.journalPath, childRunId, repoDir, baseSha, childPaths.requestPath, childPaths.lockSnapshotPath);
      seedChildRoutingFromParent({
        parentState: resumed,
        childRunId,
        childJournalPath: childPaths.journalPath,
      });

      expect(readFileSync(childPaths.lockSnapshotPath)).toEqual(epoch0Bytes);
      const childState = replayJournal(childPaths.journalPath).state;
      expect(childState.routing?.currentEpoch).toBe(1);
      expect(effectiveAssignment(childState, "reviewer")?.model).toBe("qwen-3-coder");
      expect(slotHistory(childState, "key_writer_a").families).toContain("cat-gamma");
      expect(slotHistory(childState, "key_writer_b").families).toContain("cat-alpha");
    } finally {
      fake.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
    }

    // scripts/gate supports repeatable --author-model, explicit opaque --author-family/--checker-family, --run-dir Lock v2 provenance, arbiter third-family stored-family checks, and legacy receipts
    {
    const tmp = mkdtempSync(join(tmpdir(), "fs-gate-opaque-"));
    const bareRemote = join(tmp, "origin.git");
    const repoDir = join(tmp, "repo");
    const runDir = join(tmp, "run-v2");
    const binDir = join(tmp, "bin");
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    runGit(["init", "--bare", "-b", "main"], bareRemote);
    const { baseSha } = initGitRepo(repoDir);
    runGit(["remote", "add", "origin", bareRemote], repoDir);
    runGit(["push", "-u", "origin", "main"], repoDir);
    runGit(["checkout", "-b", "feat/opaque-gate"], repoDir);
    writeFileSync(join(repoDir, "app.ts"), "export const v = 100;\n");
    runGit(["add", "app.ts"], repoDir);
    runGit(["commit", "-m", "change"], repoDir);
    const headSha = runGit(["rev-parse", "HEAD"], repoDir);

    // Fake gh reporting no open PR for the current branch (exact format gate's NO_PR expects).
    const fakeGhPath = join(binDir, "gh");
    writeFileSync(
      fakeGhPath,
      '#!/bin/sh\nbranch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo feat/opaque-gate)\necho "no pull requests found for branch \\"$branch\\"" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const fakeKeytoolPath = join(binDir, "keytool.py");
    writeFileSync(
      fakeKeytoolPath,
      `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
commit_sha = args[args.index("--commit-sha") + 1] if "--commit-sha" in args else ""
print(json.dumps({
  "accepted": True,
  "canary_leaked": False,
  "failing_rules": [],
  "inputs_sha256": "a" * 64,
  "commit_sha": commit_sha,
  "attempt": 1,
}))
`,
      { mode: 0o755 },
    );
    const gateEnv = {
      ...process.env,
      TSTACK_GH: fakeGhPath,
      TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };

    const runGate = (args: ReadonlyArray<string>, stdin?: string) =>
      Bun.spawnSync(["python3", GATE_PATH, ...args], {
        cwd: repoDir,
        env: gateEnv,
        stdin: stdin !== undefined ? Buffer.from(stdin, "utf8") : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

    try {
      // 1. Opaque families with repeatable --author-model & --author-family + --checker-family on integrity & review.
      const integRes = runGate([
        "record", "integrity", "--base", "main",
        "--author-model", "custom-alpha-1", "--author-family", "cat-alpha",
        "--author-model", "custom-beta-2", "--author-family", "cat-beta",
      ]);
      expect(integRes.exitCode).toBe(0);

      // Reviewer from same family as second author (cat-beta) must be rejected!
      const badRevRes = runGate([
        "record", "review",
        "--model", "custom-beta-reviewer", "--checker-family", "cat-beta",
        "--author-model", "custom-alpha-1", "--author-family", "cat-alpha",
        "--author-model", "custom-beta-2", "--author-family", "cat-beta",
        "--verdict", "CHANGES", "--rounds", "1",
        "--reviewed-base", baseSha, "--reviewed-head", headSha,
      ]);
      expect(badRevRes.exitCode).not.toBe(0);
      expect(badRevRes.stderr.toString("utf8")).toContain("cat-beta");

      // Reviewer from distinct opaque family (cat-gamma) succeeds and persists author_families + reviewer_family!
      const goodRevRes = runGate([
        "record", "review",
        "--model", "custom-gamma-reviewer", "--checker-family", "cat-gamma",
        "--author-model", "custom-alpha-1", "--author-family", "cat-alpha",
        "--author-model", "custom-beta-2", "--author-family", "cat-beta",
        "--verdict", "CHANGES", "--rounds", "1",
        "--reviewed-base", baseSha, "--reviewed-head", headSha,
      ]);
      expect(goodRevRes.exitCode).toBe(0);

      // 2. Arbiter third-family check compares against stored author_families & reviewer_family (no 4-family regex failure!).
      const sameAuthorArb = runGate(
        [
          "record", "review", "--arbiter", "--rulings", "-",
          "--model", "custom-gamma-reviewer", "--checker-family", "cat-gamma",
          "--author-model", "custom-alpha-1", "--author-family", "cat-alpha",
          "--rounds", "3", "--reviewed-base", baseSha, "--reviewed-head", headSha,
        ],
        JSON.stringify({
          model: "custom-beta-arbiter",
          family: "cat-beta",
          findings: [{ id: "F1", ruling: "out_of_scope", reason: "not in scope" }],
        }),
      );
      expect(sameAuthorArb.exitCode).not.toBe(0);
      expect(sameAuthorArb.stderr.toString("utf8")).toContain("cat-beta");

      // Third-family opaque arbiter (cat-delta) succeeds cleanly!
      const thirdFamArb = runGate(
        [
          "record", "review", "--arbiter", "--rulings", "-",
          "--model", "custom-gamma-reviewer", "--checker-family", "cat-gamma",
          "--author-model", "custom-alpha-1", "--author-family", "cat-alpha",
          "--rounds", "3", "--reviewed-base", baseSha, "--reviewed-head", headSha,
        ],
        JSON.stringify({
          model: "custom-delta-arbiter",
          family: "cat-delta",
          findings: [{ id: "F1", ruling: "out_of_scope", reason: "not in scope" }],
        }),
      );
      expect(thirdFamArb.exitCode).toBe(0);

      // 3. Verify receipts.jsonl persisted author_families and reviewer_family!
      const commonDir = runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir);
      const receiptsPath = join(commonDir, "tstack-gate", "feat__opaque-gate", "receipts.jsonl");
      const receipts = readFileSync(receiptsPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const integReceipt = receipts.find((r) => r.kind === "integrity")!;
      expect(integReceipt.author_families).toEqual(["cat-alpha", "cat-beta"]);
      const reviewReceipt = receipts.find((r) => r.kind === "review" && r.verdict === "CHANGES")!;
      expect(reviewReceipt.author_families).toEqual(["cat-alpha", "cat-beta"]);
      expect(reviewReceipt.reviewer_family).toBe("cat-gamma");

      // 4. Lock v2 provenance read from --run-dir resolves opaque families automatically!
      const v2Lock = makeLockV2({
        builder: {
          provider: "openrouter",
          model: "opaque-builder-x",
          canonicalModel: "custom/opaque-builder-x",
          family: "cat-alpha",
          resolvedRoute: "r1",
          timeoutMs: 600_000,
          maxRounds: 3,
        },
        reviewer: {
          provider: "openrouter",
          model: "opaque-reviewer-y",
          canonicalModel: "custom/opaque-reviewer-y",
          family: "cat-gamma",
          resolvedRoute: "r2",
          timeoutMs: 600_000,
          maxRounds: 3,
        },
      });
      writeFileSync(join(runDir, "lock.json"), serializeLockSnapshot(v2Lock));
      const runDirInteg = runGate([
        "record", "integrity", "--base", "main",
        "--author-model", "opaque-builder-x",
        "--run-dir", runDir,
      ]);
      expect(runDirInteg.exitCode).toBe(0);

      // 4b. answer-key oracle-grade with opaque --family-a / --family-b rejects same family and accepts distinct opaque families!
      const inputsFile = join(tmp, "inputs.json");
      writeFileSync(inputsFile, JSON.stringify({ cases: [{ id: "c1", rule: "R1", input: {} }] }));
      const badAk = runGate([
        "record", "answer-key", "--grade-mode", "oracle-grade",
        "--oracle-a", "true", "--model-a", "opaque-w1", "--family-a", "cat-same",
        "--oracle-b", "true", "--model-b", "opaque-w2", "--family-b", "cat-same",
        "--runner", "true", "--inputs", inputsFile, "--require-rules", "R1",
      ]);
      expect(badAk.exitCode).not.toBe(0);
      expect(badAk.stderr.toString("utf8")).toContain("cat-same");

      const goodAk = runGate([
        "record", "answer-key", "--grade-mode", "oracle-grade",
        "--oracle-a", "true", "--model-a", "opaque-w1", "--family-a", "cat-alpha",
        "--oracle-b", "true", "--model-b", "opaque-w2", "--family-b", "cat-gamma",
        "--runner", "true", "--inputs", inputsFile, "--require-rules", "R1",
      ]);
      expect(goodAk.exitCode).toBe(0);

      // 5. Legacy 4-family receipts (no author_families / reviewer_family) remain 100% backward-compatible!
      runGit(["checkout", "-b", "feat/legacy-gate", baseSha], repoDir);
      writeFileSync(join(repoDir, "app.ts"), "export const v = 200;\n");
      runGit(["add", "app.ts"], repoDir);
      runGit(["commit", "-m", "legacy change"], repoDir);
      const legacyHead = runGit(["rev-parse", "HEAD"], repoDir);

      expect(
        runGate(["record", "integrity", "--base", "main", "--author-model", "claude-opus-5-5"]).exitCode,
      ).toBe(0);
      expect(
        runGate([
          "record", "review", "--model", "gpt-6.2-sol", "--author-model", "claude-opus-5-5",
          "--verdict", "APPROVE", "--rounds", "1",
          "--reviewed-base", baseSha, "--reviewed-head", legacyHead,
        ]).exitCode,
      ).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    }
  }, 30_000);
});
