import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDisputesWithArbiter } from "./arbiter.ts";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server } from "./fake_t3.ts";
import { replayJournal, resolveRunPaths, sha256Bytes } from "./journal.ts";
import { serializeLockSnapshot, validateLockFile } from "./lock.ts";
import { runPreflight } from "./preflight.ts";
import { runKeyStage } from "./stages.ts";
import { McpClient, type OrchestratorCapabilities } from "./t3.ts";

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

describe("Lock v2 end-to-end slot routing journey", () => {
  test("routes preflight, key-stage arbitration (key_arbiter), and review arbitration (review_arbiter) with opaque families while keeping checker role 'arbiter'", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-lock-v2-journey-"));
    const repoDir = join(tmp, "repo");
    const stateDir = join(tmp, "state");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    runGit(["init", "-b", "main"], repoDir);
    writeFileSync(join(repoDir, "app.ts"), "export const answer = 1;\n");
    runGit(["add", "app.ts"], repoDir);
    runGit(["commit", "-m", "base"], repoDir);
    const baseSha = runGit(["rev-parse", "HEAD"], repoDir);

    writeFileSync(join(repoDir, "app.ts"), "export const answer = 2;\n");
    runGit(["add", "app.ts"], repoDir);
    runGit(["commit", "-m", "head"], repoDir);
    const headSha = runGit(["rev-parse", "HEAD"], repoDir);

    const capabilities: OrchestratorCapabilities = {
      providers: [
        ...DEFAULT_FAKE_CAPABILITIES.providers,
        {
          providerInstanceId: "openrouter",
          driverKind: "openrouter",
          canRunChildTask: true,
          models: [{ id: "deepseek-r2" }],
        },
      ],
    };

    const rawV2 = {
      version: 2,
      snapshotId: "snap-journey-001",
      checkerCaps: { noProgressTimeoutMs: 900_000, wallTimeoutMs: 3_600_000 },
      roles: {
        builder: {
          provider: "antigravity",
          model: "gemini-4-neon",
          canonicalModel: "google/gemini-4-neon",
          family: "cat-alpha",
          options: [{ id: "thought_level", value: "high" }],
          resolvedRoute: "route-builder",
          timeoutMs: 600_000,
          maxRounds: 3,
        },
        fix_builder: {
          provider: "claudeAgent",
          model: "claude-opus-5-5",
          canonicalModel: "anthropic/claude-opus-5-5",
          family: "cat-beta",
          options: [{ id: "effort", value: "high" }],
          resolvedRoute: { routeId: "route-fix" },
          timeoutMs: 600_000,
          maxRounds: 3,
        },
        key_writer_a: {
          provider: "codex",
          model: "gpt-6.2-sol",
          canonicalModel: "openai/gpt-6.2-sol",
          family: "cat-gamma",
          options: [{ id: "reasoningEffort", value: "high" }],
          resolvedRoute: "route-kwa",
          timeoutMs: 300_000,
          maxRounds: 1,
        },
        key_writer_b: {
          provider: "antigravity",
          model: "gemini-4-neon",
          canonicalModel: "google/gemini-4-neon",
          family: "cat-alpha",
          options: [{ id: "thought_level", value: "high" }],
          resolvedRoute: "route-kwb",
          timeoutMs: 300_000,
          maxRounds: 1,
        },
        key_arbiter: {
          provider: "claudeAgent",
          model: "claude-fable-5-2",
          canonicalModel: "anthropic/claude-fable-5-2",
          family: "cat-key-arb",
          options: [{ id: "effort", value: "high" }],
          resolvedRoute: "route-karb",
          timeoutMs: 300_000,
          maxRounds: 2,
        },
        integrity_judge: {
          provider: "codex",
          model: "gpt-6.2-sol",
          canonicalModel: "openai/gpt-6.2-sol",
          family: "cat-gamma",
          options: [{ id: "reasoningEffort", value: "high" }],
          resolvedRoute: "route-ij",
          timeoutMs: 300_000,
          maxRounds: 2,
        },
        reviewer: {
          provider: "codex",
          model: "gpt-6.2-sol",
          canonicalModel: "openai/gpt-6.2-sol",
          family: "cat-gamma",
          options: [{ id: "reasoningEffort", value: "high" }],
          resolvedRoute: "route-rev",
          timeoutMs: 600_000,
          maxRounds: 3,
        },
        review_arbiter: {
          provider: "openrouter",
          model: "deepseek-r2",
          canonicalModel: "deepseek/deepseek-r2",
          family: "cat-rev-arb",
          resolvedRoute: { routeId: "route-rarb" },
          timeoutMs: 300_000,
          maxRounds: 2,
        },
      },
    };
    const parsed = validateLockFile(rawV2);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.lock.version !== 2) throw new Error("expected valid v2");

    const lockPath = join(tmp, "lock.v2.json");
    writeFileSync(lockPath, serializeLockSnapshot(parsed.lock), "utf8");

    const fake = startFakeT3Server({
      capabilities,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const cid = String(args.clientRequestId ?? "");
        if (title.includes("key_writer_a")) {
          return {
            status: "contract",
            oracle_command: null,
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "answer",
              signature: "answer(): number",
              input_schema: "{}",
              output_schema: "number",
            },
            rules: ["R1"],
            base_runner: null,
            public_fixtures: [{ layer: "unit", rule: "R1", input_json: "{}" }],
            reason: "Has contract.",
          };
        }
        if (title.includes("key_writer_b")) {
          return {
            status: "no_contract",
            oracle_command: null,
            rules: [],
            reason: "No contract.",
          };
        }
        if (cid.includes(":key:arbitrate:")) {
          return {
            ruling: "no_contract",
            grade_mode: null,
            entry_point: null,
            rules: [],
            public_fixtures: [],
            base_runner: null,
            reason: "Trivial constant update needs no answer key.",
          };
        }
        if (cid.includes(":arbiter:round-1:")) {
          return {
            ruling: "dismiss",
            agrees_with: "builder",
            category: "edge-case",
            precedent_establishes_reading: false,
            precedent_cited: null,
            reversible: true,
            decision: "Keep answer = 2.",
            reason: "Matches request.",
          };
        }
        return {};
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    await client.initialize();

    try {
      // 1. Preflight validates Lock v2 against capabilities and summarizes all 8 slots with opaque families.
      const preflight = await runPreflight({ lockPath, client, stateDir });
      expect(preflight.ok).toBe(true);
      expect(preflight.lock?.version).toBe(2);
      expect(preflight.roles?.key_arbiter).toEqual({
        provider: "claudeAgent",
        model: "claude-fable-5-2",
        family: "cat-key-arb",
      });
      expect(preflight.roles?.review_arbiter).toEqual({
        provider: "openrouter",
        model: "deepseek-r2",
        family: "cat-rev-arb",
      });

      const runId = "lock-v2-journey";
      const runPaths = resolveRunPaths(stateDir, runId);
      mkdirSync(runPaths.runDir, { recursive: true });
      const requestBytes = Buffer.from("Update answer from 1 to 2.\n", "utf8");
      writeFileSync(runPaths.requestPath, requestBytes);
      const requestSha256 = sha256Bytes(requestBytes);

      // 2. Key-stage disagreement dispatches key_arbiter (claude-fable-5-2) while keeping checker role "arbiter".
      const keyResult = await runKeyStage({
        runId,
        runDir: runPaths.runDir,
        requestPath: runPaths.requestPath,
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        baseSha,
        expectedRequestSha256: requestSha256,
        lock: preflight.lock!,
        capabilities: preflight.capabilities!,
        client,
        waitPollTimeoutMs: 500,
      });
      expect(keyResult.status).toBe("skipped_no_contract");
      const keyArbLaunch = fake.launchedThreads.find((t) =>
        String(t.clientRequestId ?? "").includes(":key:arbitrate:"),
      );
      expect(keyArbLaunch?.providerInstanceId).toBe("claudeAgent");
      expect(keyArbLaunch?.model).toBe("claude-fable-5-2");
      expect(keyArbLaunch?.title).toContain("arbiter");

      // 3. Review dispute arbitration dispatches review_arbiter (deepseek-r2) while keeping checker role "arbiter".
      const disputeResult = await resolveDisputesWithArbiter({
        runId,
        runDir: runPaths.runDir,
        requestPath: runPaths.requestPath,
        journalPath: runPaths.journalPath,
        repoRoot: repoDir,
        round: 1,
        baseSha,
        headSha,
        expectedRequestSha256: requestSha256,
        disputedBlockers: [
          {
            finding: {
              id: "B1",
              severity: "blocker",
              category: "edge-case",
              file: "app.ts",
              line: 1,
              summary: "Answer changed",
              claim_challenged: null,
            },
            response: {
              finding_id: "B1",
              action: "dispute",
              reason: "The request explicitly asks for answer = 2.",
            },
          },
        ],
        lock: preflight.lock!,
        capabilities: preflight.capabilities!,
        client,
        waitPollTimeoutMs: 500,
      });
      expect(disputeResult.action).toBe("dismissed_all");
      expect(disputeResult.rulings[0]!.arbiterProvider).toBe("openrouter");
      expect(disputeResult.rulings[0]!.arbiterModel).toBe("deepseek-r2");
      expect(disputeResult.rulings[0]!.arbiterFamily).toBe("cat-rev-arb");
      expect(disputeResult.rulings[0]!.builderFamily).toBe("cat-alpha");
      expect(disputeResult.rulings[0]!.reviewerFamily).toBe("cat-gamma");

      const revArbLaunch = fake.launchedThreads.find((t) =>
        String(t.clientRequestId ?? "").includes(":arbiter:round-1:"),
      );
      expect(revArbLaunch?.providerInstanceId).toBe("openrouter");
      expect(revArbLaunch?.model).toBe("deepseek-r2");
      expect(revArbLaunch?.title).toContain("arbiter");

      // Briefs and journal preserve checker role "arbiter" (never renamed to key_arbiter or review_arbiter).
      const replayed = replayJournal(runPaths.journalPath).state;
      const arbiterCheckers = Object.values(replayed.checkers).filter((c) => c.role === "arbiter");
      expect(arbiterCheckers).toHaveLength(2);
      const keyArbRec = arbiterCheckers.find((c) => c.clientRequestId.includes(":key:arbitrate:"))!;
      const revArbRec = arbiterCheckers.find((c) => c.clientRequestId.includes(":arbiter:round-1:"))!;
      const keyArbBrief = readFileSync(join(runPaths.runDir, "briefs", `${keyArbRec.briefId}.md`), "utf8");
      const revArbBrief = readFileSync(join(runPaths.runDir, "briefs", `${revArbRec.briefId}.md`), "utf8");
      expect(keyArbBrief).toContain("## Checker Role: arbiter");
      expect(keyArbBrief).not.toContain("key_arbiter");
      expect(revArbBrief).toContain("## Code-Assembled Context (arbiter)");
      expect(revArbBrief).not.toContain("review_arbiter");
    } finally {
      await client.close();
      fake.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
