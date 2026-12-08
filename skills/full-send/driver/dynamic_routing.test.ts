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
  effectiveThread,
  JOURNAL_SCHEMA_VERSION,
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
import { McpClient, type OrchestratorCapabilities } from "./t3.ts";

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
        expect(args.mode).toBe("initial");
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
        expect(args.mode).toBe("resolve_remaining");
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
        healthOutcomes.push(String(args.outcome ?? ""));
        return { ok: true, tripped: true };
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

    const validatedSlotsCalls: string[][] = [];
    const fake = startFakeT3Server({
      capabilities: makeOpaqueCapabilities(), // Notice retired-model-v0 is NOT in capabilities!
      validateAssignmentHandler: (args) => {
        const slots = Array.isArray(args.slots) ? (args.slots as string[]) : [];
        validatedSlotsCalls.push(slots);
        if (slots.includes("reviewer")) {
          return {
            ok: false,
            refusals: [{ slot: "reviewer", code: "banned", reason: "Model banned" }],
          };
        }
        return { ok: true, refusals: [] };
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
