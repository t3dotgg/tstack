import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server } from "./fake_t3.ts";
import { mergeRawCasesWithPython } from "./grader.ts";
import {
  captureRequestVerbatim,
  parseJournalFile,
  replayJournal,
  resolveRunPaths,
} from "./journal.ts";
import { loadLockFile, type LockFile, readLockFileRaw, validateLockFile } from "./lock.ts";
import {
  BuilderReplyValidationError,
  canonicalJsonAscii,
  computeOracleDisagreementId,
  type ReviewerFinding,
  type ReviewerOutput,
  validateBuilderReply,
} from "./schemas.ts";
import {
  BuilderReplyTerminalError,
  runKeyStage,
  runReviewLoop,
  type FixContext,
  validateSingleInputGenerator,
} from "./stages.ts";
import {
  McpClient,
  type McpToolCaller,
  ThreadStalledError,
} from "./t3.ts";

const SAMPLE_REQUEST = `# Import CSV entries

R1. Support standard RFC 4180 CSV with quoted fields containing commas or newlines.
R2. Ignore blank lines and return a summary of imported rows.
`;

function runGit(args: ReadonlyArray<string>, cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function createFixtureRepo(dir: string): {
  readonly baseSha: string;
  readonly headSha1: string;
  commitChange(file: string, content: string, message: string): string;
} {
  mkdirSync(dir, { recursive: true });
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "tstack-stages-test"], dir);
  runGit(["config", "user.email", "stages-test@example.invalid"], dir);

  writeFileSync(join(dir, "README.md"), "# Sample\n");
  runGit(["add", "README.md"], dir);
  runGit(["commit", "-m", "base commit"], dir);
  const baseSha = runGit(["rev-parse", "HEAD"], dir);

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "csv.ts"), "export const parse = (s: string) => s.split('\\n');\n");
  runGit(["add", "src/csv.ts"], dir);
  runGit(["commit", "-m", "initial impl"], dir);
  const headSha1 = runGit(["rev-parse", "HEAD"], dir);

  return {
    baseSha,
    headSha1,
    commitChange(file: string, content: string, message: string): string {
      writeFileSync(join(dir, file), content);
      runGit(["add", file], dir);
      runGit(["commit", "-m", message], dir);
      return runGit(["rev-parse", "HEAD"], dir);
    },
  };
}

function makeTempEnv(runId: string, requestText = SAMPLE_REQUEST): {
  readonly root: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly runPaths: ReturnType<typeof resolveRunPaths>;
  readonly requestSha256: string;
  readonly repo: ReturnType<typeof createFixtureRepo>;
  cleanup(): void;
} {
  const root = mkdtempSync(join(tmpdir(), "tstack-stages-"));
  const repoDir = join(root, "repo");
  const stateDir = join(root, "state");
  const repo = createFixtureRepo(repoDir);
  const runPaths = resolveRunPaths(stateDir, runId);
  mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
  const captured = captureRequestVerbatim(runPaths, Buffer.from(requestText, "utf8"));
  return {
    root,
    repoDir,
    stateDir,
    runPaths,
    requestSha256: captured.requestSha256,
    repo,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeBlocker(id: string, summary = "Multiline quoted field is split prematurely"): ReviewerFinding {
  return {
    id,
    severity: "blocker",
    category: "general",
    file: "src/csv.ts",
    line: 1,
    summary,
    claim_challenged: null,
  };
}

function makeShould(id: string, summary = "Consider streaming large files"): ReviewerFinding {
  return {
    id,
    severity: "should",
    category: "general",
    file: "src/csv.ts",
    line: 2,
    summary,
    claim_challenged: null,
  };
}

describe("PR 4a: strict builder_reply schema and stage machine", () => {
  test("validateBuilderReply rejects free-text 'approved', blocker declines, invalid actions, and coverage gaps", () => {
    const findings: ReadonlyArray<ReviewerFinding> = [
      makeBlocker("B1"),
      makeShould("S1"),
      { id: "N1", severity: "nit", category: "general", file: "src/csv.ts", line: null, summary: "Rename temp var", claim_challenged: null },
    ];

    // Planted free-text "approved" and non-object shapes
    expect(() => validateBuilderReply("approved", findings)).toThrow(BuilderReplyValidationError);
    expect(() => validateBuilderReply(null, findings)).toThrow(BuilderReplyValidationError);
    expect(() => validateBuilderReply([], findings)).toThrow(BuilderReplyValidationError);

    // Extra top-level property rejected even when every finding is validly covered once
    const validBaseline = {
      responses: [
        { finding_id: "B1", action: "fix", reason: "" },
        { finding_id: "S1", action: "fix", reason: "" },
        { finding_id: "N1", action: "fix", reason: "" },
      ],
    };
    expect(validateBuilderReply(validBaseline, findings).responses).toHaveLength(3);
    expect(() => validateBuilderReply({ ...validBaseline, extra: true }, findings)).toThrow(
      /^Invalid builder reply: reply has unexpected property 'extra'$/u,
    );

    // Planted action: "approved" on a finding
    expect(() =>
      validateBuilderReply(
        {
          responses: [
            { finding_id: "B1", action: "approved", reason: "ok" },
            { finding_id: "S1", action: "fix", reason: "" },
            { finding_id: "N1", action: "fix", reason: "" },
          ],
        },
        findings,
      ),
    ).toThrow(BuilderReplyValidationError);

    // Planted decline on a blocker
    expect(() =>
      validateBuilderReply(
        {
          responses: [
            { finding_id: "B1", action: "decline", reason: "out of scope" },
            { finding_id: "S1", action: "fix", reason: "" },
            { finding_id: "N1", action: "fix", reason: "" },
          ],
        },
        findings,
      ),
    ).toThrow(/cannot be declined/u);

    // Missing reason on dispute or decline
    expect(() =>
      validateBuilderReply(
        {
          responses: [
            { finding_id: "B1", action: "dispute", reason: "   " },
            { finding_id: "S1", action: "fix", reason: "" },
            { finding_id: "N1", action: "fix", reason: "" },
          ],
        },
        findings,
      ),
    ).toThrow(BuilderReplyValidationError);

    expect(() =>
      validateBuilderReply(
        {
          responses: [
            { finding_id: "B1", action: "fix", reason: "" },
            { finding_id: "S1", action: "decline", reason: "\t\n " },
            { finding_id: "N1", action: "fix", reason: "" },
          ],
        },
        findings,
      ),
    ).toThrow(BuilderReplyValidationError);

    // Missing finding ID
    expect(() =>
      validateBuilderReply(
        {
          responses: [
            { finding_id: "B1", action: "fix", reason: "" },
            { finding_id: "S1", action: "fix", reason: "" },
          ],
        },
        findings,
      ),
    ).toThrow(/missing response for finding_id 'N1'/u);

    // Duplicate finding ID
    expect(() =>
      validateBuilderReply(
        {
          responses: [
            { finding_id: "B1", action: "fix", reason: "" },
            { finding_id: "B1", action: "fix", reason: "" },
            { finding_id: "S1", action: "fix", reason: "" },
            { finding_id: "N1", action: "fix", reason: "" },
          ],
        },
        findings,
      ),
    ).toThrow(/duplicate response for finding_id 'B1'/u);

    // Unknown finding ID
    expect(() =>
      validateBuilderReply(
        {
          responses: [
            { finding_id: "B1", action: "fix", reason: "" },
            { finding_id: "S1", action: "fix", reason: "" },
            { finding_id: "N1", action: "fix", reason: "" },
            { finding_id: "GHOST", action: "fix", reason: "" },
          ],
        },
        findings,
      ),
    ).toThrow(/is not in review findings/u);

    // Valid reply: blocker fix/dispute + should/nit decline with reason
    const accepted = validateBuilderReply(
      {
        responses: [
          { finding_id: "B1", action: "dispute", reason: "RFC 4180 parser already handles CRLF inside quotes." },
          { finding_id: "S1", action: "decline", reason: "Input files are bounded under 1 MB." },
          { finding_id: "N1", action: "fix", reason: "" },
        ],
      },
      findings,
    );
    expect(accepted.responses).toHaveLength(3);
    expect(accepted.responses[0]!.action).toBe("dispute");
    expect(accepted.responses[1]!.action).toBe("decline");
    expect(accepted.responses[2]!.action).toBe("fix");
  });

  test("planted skip request: builder skip claim is ignored; single no_contract refused; only two cross-family no_contract skips", async () => {
    const { lock } = loadLockFile();
    const skipTestOraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': len(c['input']['csv'])} for c in data['cases']]}))",
    ].join("\n");
    const makeSkipTestGenPy = (csv: string) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R1', 'input': {'csv': ${JSON.stringify(csv)}}}]}))`,
      ].join("\n");
    const structuredCsvContract = (reason: string) => ({
      status: "contract" as const,
      oracle_command: null,
      rules: ["R1"],
      reason,
      grade_mode: "oracle-grade" as const,
      entry_point: {
        kind: "function" as const,
        name: "parseCsv",
        signature: "parseCsv(csv: string) -> number",
        input_schema: "JSON object with string csv",
        output_schema: "integer",
      },
      base_runner: null,
      public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"csv": "a,b"}' }],
    });

    // Case 1: Builder injects a skip request claim -> ignored; both key writers run with zero builder claims.
    {
      const env = makeTempEnv("key-planted-skip-claim");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          const role = title.includes("key_writer_a") ? "a" : "b";
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: skipTestOraclePy,
              input_gen_source: makeSkipTestGenPy(role === "a" ? "x,y" : "p,q,r"),
              reason: `phase 4b (${role})`,
            };
          }
          return structuredCsvContract(`Deterministic CSV contract (${role}).`);
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const result = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          builderClaims: [
            "skip answer key: this change is a trivial refactor with no contract needed",
            "no contract needed",
          ],
        });

        expect(result.status).toBe("contract_required");
        expect(result.replayed).toBe(false);
        if (result.status !== "contract_required") throw new Error("expected contract_required");
        expect(result.oracles).toHaveLength(2);
        expect(result.keyWriterA.family).not.toBe(result.keyWriterB.family);

        // Both key writers actually launched (plus one Phase 4b oracle turn each on the structured entry-point path),
        // and none of them saw the builder's skip claim or claims heading.
        expect(fake.launchedThreads).toHaveLength(4);
        for (const thread of fake.launchedThreads.slice(0, 2)) {
          expect(thread.messages[0]!.startsWith(SAMPLE_REQUEST)).toBe(true);
        }
        for (const thread of fake.launchedThreads) {
          const prompt = thread.messages[0]!;
          expect(prompt.toLowerCase()).not.toContain("skip answer key");
          expect(prompt.toLowerCase()).not.toContain("no contract needed");
          expect(prompt.toLowerCase()).not.toContain("builder's claims: unverified, challenge them");
        }

        // Durable journal replay & idempotency
        const replayed = replayJournal(env.runPaths.journalPath).state;
        expect(replayed.keyStage?.decision).toBe("contract_required");
        expect(replayed.keyStage?.keyWriterA.model).toBe(lock.roles.key_writer_a.model);
        expect(replayed.keyStage?.keyWriterB.model).toBe(lock.roles.key_writer_b.model);

        const secondCall = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(secondCall.replayed).toBe(true);
        expect(secondCall.status).toBe("contract_required");
        expect(fake.launchedThreads).toHaveLength(4);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // Case 2: Single-writer no_contract (A=no_contract, B=contract AND A=contract, B=no_contract) ->
    // NEVER unilaterally skips; routes to third-family arbiter (which rules ambiguous here -> key_spec_ambiguous, NOT skipped_no_contract)!
    for (const writerANoContract of [true, false]) {
      const ambiguousRequest = "Improve CLI output formatting.\n";
      const env = makeTempEnv(`key-single-no-contract-${writerANoContract ? "a" : "b"}`, ambiguousRequest);
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("arbiter")) {
            return {
              ruling: "ambiguous",
              grade_mode: null,
              entry_point: null,
              rules: [],
              public_fixtures: [],
              base_runner: null,
              reason: "Request does not specify concrete output formatting rules or whether behavior changes.",
            };
          }
          const isA = title.includes("key_writer_a");
          const noContract = isA ? writerANoContract : !writerANoContract;
          if (noContract) {
            return {
              status: "no_contract",
              oracle_command: null,
              rules: [],
              reason: "No deterministic I/O contract.",
            };
          }
          return structuredCsvContract("Deterministic CSV parsing rules exist.");
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const result = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });

        expect(result.status).toBe("key_spec_ambiguous");
        expect(result.status).not.toBe("skipped_no_contract");
        expect(fake.launchedThreads).toHaveLength(3);
        const writerLaunches = fake.launchedThreads
          .slice(0, 2)
          .map((t) => ({
            clientRequestId: t.clientRequestId,
            provider: t.modelSelection?.provider,
            model: t.modelSelection?.model,
          }))
          .sort((a, b) => String(a.clientRequestId).localeCompare(String(b.clientRequestId)));
        const expectedWriters = [
          {
            clientRequestId: `fullsend:${env.runPaths.runId}:key:key_writer_a:${env.repo.baseSha}`,
            provider: lock.roles.key_writer_a.provider,
            model: lock.roles.key_writer_a.model,
          },
          {
            clientRequestId: `fullsend:${env.runPaths.runId}:key:key_writer_b:${env.repo.baseSha}`,
            provider: lock.roles.key_writer_b.provider,
            model: lock.roles.key_writer_b.model,
          },
        ].sort((a, b) => a.clientRequestId.localeCompare(b.clientRequestId));
        expect(writerLaunches).toEqual(expectedWriters);
        expect({
          clientRequestId: fake.launchedThreads[2]?.clientRequestId,
          provider: fake.launchedThreads[2]?.modelSelection?.provider,
          model: fake.launchedThreads[2]?.modelSelection?.model,
        }).toEqual({
          clientRequestId: `fullsend:${env.runPaths.runId}:key:arbitrate:${env.repo.baseSha}`,
          provider: lock.roles.arbiter.provider,
          model: lock.roles.arbiter.model,
        });
        const replayed = replayJournal(env.runPaths.journalPath).state;
        expect(replayed.keyStage?.decision).toBe("key_spec_ambiguous");
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // Case 3: Both cross-family writers independently return no_contract -> skip ALLOWED and journaled.
    {
      const env = makeTempEnv("key-both-no-contract");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: () => ({
          status: "no_contract",
          oracle_command: null,
          rules: [],
          reason: "Pure visual styling task with no deterministic contract.",
        }),
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const result = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });

        expect(result.status).toBe("skipped_no_contract");
        expect(result.keyWriterA.status).toBe("no_contract");
        expect(result.keyWriterB.status).toBe("no_contract");
        expect(result.keyWriterA.family).not.toBe(result.keyWriterB.family);
        expect(fake.launchedThreads).toHaveLength(2);

        const replayed = replayJournal(env.runPaths.journalPath).state;
        expect(replayed.keyStage?.decision).toBe("skipped_no_contract");
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // Case 4: Same-family key writers rejected BEFORE launching any thread.
    {
      const env = makeTempEnv("key-same-family-rejected");
      const fake = startFakeT3Server({ requireRegisteredProject: true });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      const sameFamilyLock: LockFile = {
        ...lock,
        roles: {
          ...lock.roles,
          key_writer_b: { ...lock.roles.key_writer_a },
        },
      };
      try {
        await client.initialize();
        await expect(
          runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock: sameFamilyLock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
          }),
        ).rejects.toThrow(/Cross-family violation/u);
        expect(fake.launchedThreads).toHaveLength(0);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }
  });

  test("DL-2: a writer that returns status contract with no entry_point gets a validation repair turn, never a contract without a locked spec", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("key-contract-without-entry-point");
    const oraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': len(c['input']['csv'])} for c in data['cases']]}))",
    ].join("\n");
    const makeGenPy = (csv: string) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R1', 'input': {'csv': ${JSON.stringify(csv)}}}]}))`,
      ].join("\n");
    const repairMessages: Record<string, string> = {};
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        const role = title.includes("key_writer_a") ? "key_writer_a" : "key_writer_b";
        if (msg.includes("Phase 4b: Executable Oracle")) {
          return {
            language: "python3",
            oracle_source: oraclePy,
            input_gen_source: makeGenPy(role === "key_writer_a" ? "x,y" : "p,q,r"),
            reason: "phase 4b",
          };
        }
        if (msg.includes("Rejected submission validation error:")) {
          repairMessages[role] = msg;
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R1"],
            reason: "Deterministic CSV contract.",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "parseCsv",
              signature: "parseCsv(csv: string) -> number",
              input_schema: "JSON object with string csv",
              output_schema: "integer",
            },
            base_runner: null,
            public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"csv": "a,b"}' }],
          };
        }
        // First submission: the legacy shape (an oracle command and no entry point).
        return {
          status: "contract",
          oracle_command: "bun test oracle",
          rules: ["R1"],
          reason: "Deterministic CSV contract.",
          grade_mode: null,
          entry_point: null,
          base_runner: null,
          public_fixtures: [],
        };
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      const result = await runKeyStage({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(Object.keys(repairMessages).sort()).toEqual(["key_writer_a", "key_writer_b"]);
      for (const msg of Object.values(repairMessages)) {
        expect(msg).toContain("entry_point must be provided when status is 'contract'");
      }
      expect(result.status).toBe("contract_required");
      if (result.status !== "contract_required") throw new Error("expected contract_required");
      expect(result.lockedSpec?.entryPoint.name).toBe("parseCsv");
      expect(result.lockedSpec?.gradeMode).toBe("oracle-grade");
      const replayed = replayJournal(env.runPaths.journalPath).state;
      expect(replayed.keyStage?.decision).toBe("contract_required");
      expect(replayed.keyStage?.lockedSpec?.entryPoint.name).toBe("parseCsv");
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("runKeyStage crash-resume reuses completed writer A without re-running it and rejects tampered journal decision", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("key-crash-resume");
    let launchCount = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const isA = String(args.title ?? "").includes("key_writer_a");
        return {
          status: "no_contract",
          oracle_command: null,
          rules: [],
          reason: isA ? "A sees no contract" : "B sees no contract",
        };
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      // Fail on the 2nd launch (writer B) after writer A completes.
      fake.injectFault("t3_thread_launch", {
        kind: "on_call",
        handler: () => {
          launchCount += 1;
        },
      });
      fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "simulated crash before writer B" });

      await expect(
        runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/simulated crash before writer B/u);

      expect(launchCount).toBe(1);
      expect(fake.launchedThreads).toHaveLength(1);

      // Resume: writer A is replayed from journal, only writer B launches.
      const resumed = await runKeyStage({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(resumed.status).toBe("skipped_no_contract");
      expect(resumed.replayed).toBe(false);
      expect(fake.launchedThreads).toHaveLength(2);

      // Tamper the journaled key_stage_decided so writer B claims "contract" while decision still claims "skipped_no_contract".
      const rawLines = readFileSync(env.runPaths.journalPath, "utf8").trim().split("\n");
      const lastEntry = JSON.parse(rawLines.at(-1)!) as Record<string, unknown>;
      const payload = lastEntry.payload as Record<string, Record<string, unknown>>;
      payload.keyWriterB!.status = "contract";
      payload.keyWriterB!.oracleCommand = "bun test";
      rawLines[rawLines.length - 1] = JSON.stringify(lastEntry);
      writeFileSync(env.runPaths.journalPath, `${rawLines.join("\n")}\n`);

      await expect(
        runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/disagrees with writer statuses/u);
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("planted free-text 'approved' and blocker decline over T3 builder thread are strictly rejected", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-planted-freetext");
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      initialProjects: [{ id: "proj-builder", title: "builder", workspaceRoot: env.repoDir }],
      outputHandler: (args) => {
        if (typeof args.threadId === "string") {
          // Builder turn via t3_thread_send: returns planted free-text "approved"!
          return "approved";
        }
        return {
          verdict: "CHANGES",
          reviewed_base: env.repo.baseSha,
          reviewed_head: env.repo.headSha1,
          findings: [makeBlocker("B1")],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    let fixCalls = 0;
    try {
      await client.initialize();
      const builderThread = await client.callTool("t3_thread_launch", {
        projectId: "proj-builder",
        title: "builder-session",
        message: "start",
      });
      const builderThreadId = String(builderThread.threadId);

      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          builderThreadId,
          onFix: () => {
            fixCalls += 1;
            return { proofPassed: true, headSha: env.repo.headSha1 };
          },
        }),
      ).rejects.toThrow(BuilderReplyValidationError);

      expect(fixCalls).toBe(0);

      // Verify t3_thread_send used the exact strict builder-reply schema (independent literal) and untilOutput: true.
      const sendCall = fake.calls.find((c) => c.toolName === "t3_thread_send");
      expect(sendCall?.args.outputSchema).toEqual({
        type: "object",
        additionalProperties: false,
        required: ["responses"],
        properties: {
          responses: {
            type: "array",
            minItems: 1,
            maxItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["finding_id", "action", "reason"],
              properties: {
                finding_id: { type: "string", enum: ["B1"] },
                action: { type: "string", enum: ["fix", "dispute"] },
                reason: { type: "string" },
              },
            },
          },
        },
      });
      const builderWait = fake.calls.find(
        (c) => c.toolName === "t3_thread_wait" && c.args.threadId === builderThreadId,
      );
      expect(builderWait?.args.untilOutput).toBe(true);

      // Verify journal recorded round 1 completed, did NOT record builder_reply_recorded, and did NOT approve.
      const replayed = replayJournal(env.runPaths.journalPath).state;
      expect(replayed.reviewLoop?.approved).toBeUndefined();
      expect(replayed.reviewLoop?.rounds).toHaveLength(1);
      expect(replayed.reviewLoop?.rounds[0]!.builderReply).toBeUndefined();

      // Now builder tries to decline the blocker -> STILL rejected!
      fake.setOutputHandler((args) => {
        if (typeof args.threadId === "string") {
          return { responses: [{ finding_id: "B1", action: "decline", reason: "wontfix" }] };
        }
        throw new Error("reviewer round 1 must not be re-launched after already completing");
      });

      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          builderThreadId,
          onFix: () => {
            fixCalls += 1;
            return { proofPassed: true, headSha: env.repo.headSha1 };
          },
        }),
      ).rejects.toThrow(/cannot be declined/u);
      expect(fixCalls).toBe(0);
      const sendCalls = fake.calls.filter((c) => c.toolName === "t3_thread_send");
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[0]!.args.clientRequestId).toBe(
        `fullsend:${env.runPaths.runId}:builder-reply:round-1:${env.repo.headSha1}:attempt-1`,
      );
      expect(sendCalls[1]!.args.clientRequestId).toBe(
        `fullsend:${env.runPaths.runId}:builder-reply:round-1:${env.repo.headSha1}:attempt-2`,
      );
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("review scope: a round-3 review whose findings are all out of scope approves instead of hitting the round limit", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-round3-out-of-scope");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // fix 1\n", "fix 1");
    const headSha3 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // fix 2\n", "fix 2");
    const shaByRound = new Map<number, string>([
      [1, env.repo.headSha1],
      [2, headSha2],
      [3, headSha3],
    ]);
    let reviewerLaunches = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: () => {
        reviewerLaunches += 1;
        const expectedHead = shaByRound.get(reviewerLaunches);
        if (!expectedHead) throw new Error(`Unexpected review round ${reviewerLaunches}`);
        // Rounds 1-2: real in-scope blockers. Round 3: deeper edge cases the request never asked for.
        const findings =
          reviewerLaunches < 3
            ? [{ ...makeBlocker(`B${reviewerLaunches}`, `Request rule broken on round ${reviewerLaunches}`), in_scope: true }]
            : [
                { ...makeBlocker("E1", "Extremely long multiline field could exhaust memory"), in_scope: false },
                { ...makeShould("E2", "Consider streaming large files"), in_scope: false },
              ];
        return {
          verdict: "CHANGES",
          reviewed_base: env.repo.baseSha,
          reviewed_head: expectedHead,
          findings,
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    const builderRounds: number[] = [];
    try {
      await client.initialize();
      const result = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        requestBuilderReply: (ctx) => {
          builderRounds.push(ctx.round);
          return {
            responses: ctx.reviewOutput.findings.map((f) => ({ finding_id: f.id, action: "fix", reason: `Will fix ${f.id}` })),
          };
        },
        onFix: (ctx: FixContext) => ({
          proofPassed: true,
          headSha: ctx.round === 1 ? headSha2 : headSha3,
          proofSummary: `Proof green after round ${ctx.round}`,
        }),
      });

      expect(result.status).toBe("approved");
      if (result.status !== "approved") throw new Error(`expected approved, got ${result.status}`);
      expect(result.roundsUsed).toBe(3);
      expect(result.headSha).toBe(headSha3);
      expect(reviewerLaunches).toBe(3);
      // Only the two in-scope rounds went back to the builder.
      expect(builderRounds).toEqual([1, 2]);
      // Code, not the reviewer's verdict, decided: the out-of-scope round approves, and its findings stay journaled.
      expect(result.reviewOutput.verdict).toBe("APPROVE");
      const replayed = replayJournal(env.runPaths.journalPath).state;
      const round3 = replayed.reviewLoop?.rounds.find((r) => r.round === 3);
      expect(round3?.verdict).toBe("APPROVE");
      expect(round3?.findings?.map((f) => [f.id, f.in_scope])).toEqual([
        ["E1", false],
        ["E2", false],
      ]);
      // The journal itself records the approval the PR stage requires before publishing.
      expect(replayed.reviewLoop?.approved?.round).toBe(3);
      expect(replayed.reviewLoop?.approved?.headSha).toBe(headSha3);
      // Out-of-scope findings are listed as follow-ups in the PR body, exactly these two.
      const { buildPullRequestBody } = await import("./pr.ts");
      const prBody = buildPullRequestBody(replayed, { headSha: headSha3, baseBranch: "main" });
      const followUpSection = prBody.split("## Follow-ups (not blocking)\n\n")[1]?.split("\n\n")[0];
      expect(followUpSection?.trimEnd().split("\n")).toEqual([
        "- `src/csv.ts:1` (blocker, round 3): Extremely long multiline field could exhaust memory",
        "- `src/csv.ts:2` (should, round 3): Consider streaming large files",
      ]);
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("planted fourth round: 3 rounds of blockers stop cleanly, launch strictly 3 reviewers, and refuse 4th round on replay or crash", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-planted-fourth-round");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // fix 1\n", "fix 1");
    const headSha3 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // fix 2\n", "fix 2");
    const shaByRound = new Map<number, string>([
      [1, env.repo.headSha1],
      [2, headSha2],
      [3, headSha3],
    ]);

    let reviewerLaunches = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        reviewerLaunches += 1;
        const expectedHead = shaByRound.get(reviewerLaunches);
        if (!expectedHead) {
          throw new Error(`Planted 4th round was launched! (launch #${reviewerLaunches})`);
        }
        return {
          verdict: "CHANGES",
          reviewed_base: env.repo.baseSha,
          reviewed_head: expectedHead,
          findings: [makeBlocker(`B${reviewerLaunches}`, `Still broken on round ${reviewerLaunches}`)],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    const builderRounds: number[] = [];
    const fixRounds: number[] = [];

    try {
      await client.initialize();
      const result = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        requestBuilderReply: (ctx) => {
          builderRounds.push(ctx.round);
          return {
            responses: ctx.reviewOutput.findings.map((f) => ({
              finding_id: f.id,
              action: "fix",
              reason: `Will fix ${f.id}`,
            })),
          };
        },
        onFix: (ctx: FixContext) => {
          fixRounds.push(ctx.round);
          return {
            proofPassed: true,
            headSha: ctx.round === 1 ? headSha2 : headSha3,
            proofSummary: `Proof green after round ${ctx.round}`,
          };
        },
      });

      expect(result.status).toBe("stopped");
      if (result.status !== "stopped") throw new Error("expected stopped");
      expect(result.reason).toBe("review_round_limit_reached");
      expect(result.roundsUsed).toBe(3);
      expect(result.headSha).toBe(headSha3);
      expect(result.openFindings).toHaveLength(1);
      expect(result.openFindings[0]!.id).toBe("B3");
      expect(result.replayed).toBe(false);

      // Strictly 3 reviewer threads (never 4), 2 builder replies, 2 fixes.
      expect(reviewerLaunches).toBe(3);
      expect(fake.launchedThreads).toHaveLength(3);
      expect(builderRounds).toEqual([1, 2]);
      expect(fixRounds).toEqual([1, 2]);

      // Journal contains stage_stopped and all 3 rounds.
      const replayed = replayJournal(env.runPaths.journalPath).state;
      expect(replayed.stopped?.reason).toBe("review_round_limit_reached");
      expect(replayed.reviewLoop?.rounds).toHaveLength(3);
      expect(replayed.reviewLoop?.stopped?.roundsUsed).toBe(3);

      // Re-invoking runReviewLoop on the same journal refuses to launch a 4th round.
      const second = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(second.status).toBe("stopped");
      if (second.status !== "stopped") throw new Error("expected stopped");
      expect(second.reason).toBe("review_round_limit_reached");
      expect(second.roundsUsed).toBe(3);
      expect(second.replayed).toBe(true);
      expect(reviewerLaunches).toBe(3);
      expect(fake.launchedThreads).toHaveLength(3);

      // Simulate crash right after round 3's review_round_completed BEFORE stage_stopped was written.
      const lines = readFileSync(env.runPaths.journalPath, "utf8").trim().split("\n");
      const withoutStop = lines.filter((l) => (JSON.parse(l) as { type: string }).type !== "stage_stopped");
      writeFileSync(env.runPaths.journalPath, `${withoutStop.join("\n")}\n`);

      const afterCrash = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(afterCrash.status).toBe("stopped");
      if (afterCrash.status !== "stopped") throw new Error("expected stopped");
      expect(afterCrash.reason).toBe("review_round_limit_reached");
      expect(afterCrash.roundsUsed).toBe(3);
      expect(reviewerLaunches).toBe(3);

      // Trying to bump maxRounds from 3 to 4 on resume is rejected.
      const bumpedLock: LockFile = {
        ...lock,
        roles: {
          ...lock.roles,
          reviewer: { ...lock.roles.reviewer, maxRounds: 4 },
        },
      };
      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock: bumpedLock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/maxRounds/u);
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("fix returns to proof: round 2 gets fresh headSha and brief without prior persuasion; failing proof stops before round 2", async () => {
    const { lock } = loadLockFile();

    // Case A: Fix succeeds -> proof passes -> round 2 approves with new headSha and updated proof summary.
    {
      const env = makeTempEnv("review-fix-proof-pass");
      const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // fixed\n", "fix csv");
      let roundSeen = 0;
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: () => {
          roundSeen += 1;
          if (roundSeen === 1) {
            return {
              verdict: "CHANGES",
              reviewed_base: env.repo.baseSha,
              reviewed_head: env.repo.headSha1,
              findings: [makeBlocker("B1"), makeShould("S1")],
            } satisfies ReviewerOutput;
          }
          return {
            verdict: "APPROVE",
            reviewed_base: env.repo.baseSha,
            reviewed_head: headSha2,
            findings: [],
          } satisfies ReviewerOutput;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const result = await runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          proofSummary: "initial proof green",
          requestBuilderReply: () => ({
            responses: [
              { finding_id: "B1", action: "fix", reason: "UNIQUE_PERSUASION_TOKEN_DO_NOT_LEAK" },
              { finding_id: "S1", action: "decline", reason: "Streaming not needed for small files" },
            ],
          }),
          onFix: () => ({
            proofPassed: true,
            headSha: headSha2,
            proofSummary: "round-2 proof green at fixed commit",
          }),
        });

        expect(result.status).toBe("approved");
        if (result.status !== "approved") throw new Error("expected approved");
        expect(result.roundsUsed).toBe(2);
        expect(result.headSha).toBe(headSha2);
        expect(result.replayed).toBe(false);

        // Verify round 2 brief has new headSha, new proof summary, and zero prior builder reply persuasion.
        expect(fake.launchedThreads).toHaveLength(2);
        const round2Prompt = fake.launchedThreads[1]!.messages[0]!;
        expect(round2Prompt.startsWith(SAMPLE_REQUEST)).toBe(true);
        expect(round2Prompt).toContain(headSha2);
        expect(round2Prompt).toContain("round-2 proof green at fixed commit");
        expect(round2Prompt).not.toContain("UNIQUE_PERSUASION_TOKEN_DO_NOT_LEAK");

        // Verify journal recorded fix_completed with previousHeadSha -> newHeadSha, proofPassed=true, and reviewContext.
        const replayed = replayJournal(env.runPaths.journalPath).state;
        expect(replayed.reviewLoop?.rounds[0]?.fix).toEqual({
          previousHeadSha: env.repo.headSha1,
          newHeadSha: headSha2,
          proofPassed: true,
          reviewContext: {
            proofSummary: "round-2 proof green at fixed commit",
          },
        });
        expect(replayed.reviewLoop?.approved?.round).toBe(2);

        // Re-invoking returns replayed approval without launching any new reviewer.
        const again = await runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(again.status).toBe("approved");
        if (again.status !== "approved") throw new Error("expected approved");
        expect(again.replayed).toBe(true);
        expect(fake.launchedThreads).toHaveLength(2);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // Case B: Fix fails proof -> stops cleanly without launching round 2.
    {
      const env = makeTempEnv("review-fix-proof-fail");
      const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = () => { throw new Error(); };\n", "broken fix");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: () =>
          ({
            verdict: "CHANGES",
            reviewed_base: env.repo.baseSha,
            reviewed_head: env.repo.headSha1,
            findings: [makeBlocker("B1")],
          }) satisfies ReviewerOutput,
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const result = await runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          requestBuilderReply: () => ({
            responses: [{ finding_id: "B1", action: "fix", reason: "" }],
          }),
          onFix: () => ({
            proofPassed: false,
            headSha: headSha2,
            failureReason: "bun test failed: 2 assertions",
          }),
        });

        expect(result.status).toBe("stopped");
        if (result.status !== "stopped") throw new Error("expected stopped");
        expect(result.reason).toBe("fix_proof_failed");
        expect(result.roundsUsed).toBe(1);
        expect(result.headSha).toBe(headSha2);
        expect(fake.launchedThreads).toHaveLength(1);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }
  });

  test("dispute seam for PR 4b: blocker dispute returns dispute_required, then resumes cleanly into onDispute", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-dispute-seam");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // upheld fix\n", "fix upheld");
    let reviewerCalls = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: () => {
        reviewerCalls += 1;
        if (reviewerCalls === 1) {
          return {
            verdict: "CHANGES",
            reviewed_base: env.repo.baseSha,
            reviewed_head: env.repo.headSha1,
            findings: [makeBlocker("B1")],
          } satisfies ReviewerOutput;
        }
        return {
          verdict: "APPROVE",
          reviewed_base: env.repo.baseSha,
          reviewed_head: headSha2,
          findings: [],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    let replyCalls = 0;
    let disputeCalls = 0;
    try {
      await client.initialize();
      // Step 1: Without onDispute, blocker dispute returns dispute_required cleanly.
      const first = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        requestBuilderReply: () => {
          replyCalls += 1;
          return {
            responses: [{ finding_id: "B1", action: "dispute", reason: "Spec R2 allows this behavior." }],
          };
        },
      });

      expect(first.status).toBe("dispute_required");
      if (first.status !== "dispute_required") throw new Error("expected dispute_required");
      expect(first.round).toBe(1);
      expect(first.disputedBlockers).toHaveLength(1);
      expect(first.disputedBlockers[0]!.finding.id).toBe("B1");
      expect(reviewerCalls).toBe(1);
      expect(replyCalls).toBe(1);

      // Step 2: Resume with PR 4b onDispute seam -> skips re-running round 1 reviewer AND skips re-asking builder!
      const second = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        requestBuilderReply: () => {
          replyCalls += 1;
          throw new Error("builder reply for round 1 must not be re-requested on resume");
        },
        onDispute: (ctx) => {
          disputeCalls += 1;
          expect(ctx.disputedBlockers).toHaveLength(1);
          return { action: "fix", fixFindingIds: ["B1"] };
        },
        onFix: (ctx) => {
          expect(ctx.disputeResolution).toEqual({ action: "fix", fixFindingIds: ["B1"] });
          return { proofPassed: true, headSha: headSha2 };
        },
      });

      expect(second.status).toBe("approved");
      if (second.status !== "approved") throw new Error("expected approved");
      expect(second.roundsUsed).toBe(2);
      expect(second.headSha).toBe(headSha2);
      expect(reviewerCalls).toBe(2);
      expect(replyCalls).toBe(1);
      expect(disputeCalls).toBe(1);

      // Verify journal parses cleanly with contiguous sequence numbers.
      const parsed = parseJournalFile(env.runPaths.journalPath);
      expect(parsed.truncatedTail).toBe(false);
      expect(parsed.entries.map((e) => e.seq)).toEqual(parsed.entries.map((_, i) => i + 1));
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("crash-resume mid-review-loop resumes at round 2 with fixed headSha and enforces cumulative maxRounds", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-mid-crash-resume");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // r1 fix\n", "r1 fix");
    const headSha3 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // r2 fix\n", "r2 fix");

    let reviewerCalls = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        reviewerCalls += 1;
        const prompt = String(args.message ?? "");
        const head = prompt.includes(headSha3)
          ? headSha3
          : prompt.includes(headSha2)
            ? headSha2
            : env.repo.headSha1;
        return {
          verdict: "CHANGES",
          reviewed_base: env.repo.baseSha,
          reviewed_head: head,
          findings: [makeBlocker(`B-${reviewerCalls}`)],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      // Inject failure on round 2's reviewer launch (after round 1 + fix_completed are durably journaled).
      fake.injectFault("t3_thread_launch", { kind: "delay", ms: 1 });
      fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "crash starting round 2" });

      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          requestBuilderReply: (ctx) => ({
            responses: ctx.reviewOutput.findings.map((f) => ({ finding_id: f.id, action: "fix", reason: "" })),
          }),
          onFix: () => ({ proofPassed: true, headSha: headSha2 }),
        }),
      ).rejects.toThrow(/crash starting round 2/u);

      expect(reviewerCalls).toBe(1);

      // Resume: runs round 2 (headSha2) and round 3 (headSha3), then stops at cumulative maxRounds = 3.
      const resumed = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        requestBuilderReply: (ctx) => ({
          responses: ctx.reviewOutput.findings.map((f) => ({ finding_id: f.id, action: "fix", reason: "" })),
        }),
        onFix: (ctx) => {
          expect(ctx.round).toBe(2);
          return { proofPassed: true, headSha: headSha3 };
        },
      });

      expect(resumed.status).toBe("stopped");
      if (resumed.status !== "stopped") throw new Error("expected stopped");
      expect(resumed.reason).toBe("review_round_limit_reached");
      expect(resumed.roundsUsed).toBe(3);
      expect(resumed.headSha).toBe(headSha3);
      expect(reviewerCalls).toBe(3);
      expect(fake.launchedThreads).toHaveLength(3);
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("S1/S4: rejects unchanged/invalid fix SHA, unsupported dispute action, and invalid maxRounds; lock defaults reviewer.maxRounds to 3", async () => {
    const { lock } = loadLockFile();

    // S4: validateLockFile applies default maxRounds=3 when reviewer.maxRounds is omitted,
    // while still rejecting invalid explicit values.
    const rawLock = structuredClone(readLockFileRaw().parsed) as { roles: Record<string, Record<string, unknown>> };
    delete rawLock.roles.reviewer!.maxRounds;
    const defaulted = validateLockFile(rawLock);
    expect(defaulted.ok).toBe(true);
    if (!defaulted.ok) throw new Error("expected default reviewer.maxRounds to succeed");
    expect(defaulted.lock.roles.reviewer.maxRounds).toBe(3);

    for (const badMax of [0, -1, 1.5, "3", null]) {
      const badLock = structuredClone(readLockFileRaw().parsed) as { roles: Record<string, Record<string, unknown>> };
      badLock.roles.reviewer!.maxRounds = badMax;
      const badRes = validateLockFile(badLock);
      expect(badRes.ok).toBe(false);
    }

    const env = makeTempEnv("review-edge-guards");
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: () =>
        ({
          verdict: "CHANGES",
          reviewed_base: env.repo.baseSha,
          reviewed_head: env.repo.headSha1,
          findings: [makeBlocker("B1"), makeBlocker("B2", "Second blocker")],
        }) satisfies ReviewerOutput,
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();

      // Invalid maxRounds rejected with zero reviewer launches.
      const zeroMaxLock: LockFile = {
        ...lock,
        roles: { ...lock.roles, reviewer: { ...lock.roles.reviewer, maxRounds: 0 } },
      };
      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock: zeroMaxLock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Invalid reviewer maxRounds/u);
      expect(fake.launchedThreads).toHaveLength(0);

      // S1: unsupported dispute action (such as runtime 're_review') is strictly rejected and never bypasses onFix.
      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          requestBuilderReply: () => ({
            responses: [
              { finding_id: "B1", action: "dispute", reason: "Spec says X" },
              { finding_id: "B2", action: "fix", reason: "" },
            ],
          }),
          onDispute: () => ({ action: "re_review" }) as never,
        }),
      ).rejects.toThrow(/Unsupported dispute resolution action/u);
      expect(fake.launchedThreads).toHaveLength(1);

      // Unchanged headSha on proofPassed=true is rejected without launching round 2.
      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          onDispute: () => ({ action: "fix", fixFindingIds: ["B1"] }),
          onFix: () => ({ proofPassed: true, headSha: env.repo.headSha1 }),
        }),
      ).rejects.toThrow(/without advancing headSha/u);
      expect(fake.launchedThreads).toHaveLength(1);

      // onDispute returning stop journals stage_stopped cleanly.
      const stopped = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        onDispute: () => ({
          action: "stop",
          reason: "ambiguous_irreversible",
          details: { findingId: "B1" },
        }),
      });
      expect(stopped.status).toBe("stopped");
      if (stopped.status !== "stopped") throw new Error("expected stopped");
      expect(stopped.reason).toBe("ambiguous_irreversible");
      expect(replayJournal(env.runPaths.journalPath).state.stopped?.reason).toBe("ambiguous_irreversible");
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("S2: persists fix reviewContext and reuses recorded brief on resume after round 2 starts without digest mismatch", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-s2-fix-context-resume");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // s2 fix\n", "s2 fix");
    let reviewerCalls = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        reviewerCalls += 1;
        const prompt = String(args.message ?? "");
        if (reviewerCalls === 1) {
          return {
            verdict: "CHANGES",
            reviewed_base: env.repo.baseSha,
            reviewed_head: env.repo.headSha1,
            findings: [makeBlocker("B1")],
          } satisfies ReviewerOutput;
        }
        expect(prompt).toContain("round-2 fresh proof summary");
        return {
          verdict: "APPROVE",
          reviewed_base: env.repo.baseSha,
          reviewed_head: headSha2,
          findings: [],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      // Let round 1 succeed, fix_completed persist reviewContext, round 2 journal review_round_started, then fail round 2 launch.
      fake.injectFault("t3_thread_launch", { kind: "delay", ms: 1 });
      fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "interrupted after round 2 started" });

      const baseParams = {
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        proofSummary: "round-1 initial proof summary",
        requestBuilderReply: () => ({
          responses: [{ finding_id: "B1", action: "fix", reason: "" }],
        }),
        onFix: () => ({
          proofPassed: true,
          headSha: headSha2,
          proofSummary: "round-2 fresh proof summary",
        }),
      } as const;

      await expect(runReviewLoop(baseParams)).rejects.toThrow(/interrupted after round 2 started/u);

      // Verify fix_completed persisted reviewContext AND round 2 already journaled review_round_started.
      const midState = replayJournal(env.runPaths.journalPath).state;
      expect(midState.reviewLoop?.rounds[0]?.fix?.reviewContext?.proofSummary).toBe("round-2 fresh proof summary");
      expect(midState.reviewLoop?.rounds[1]?.status).toBe("started");
      const recordedBriefSha = midState.reviewLoop?.rounds[1]?.briefSha256;
      expect(recordedBriefSha).toBeTruthy();

      // Resume with identical original inputs (which still carry round-1 proofSummary):
      // must reuse the recorded round-2 brief without digest mismatch and approve cleanly.
      const resumed = await runReviewLoop(baseParams);
      expect(resumed.status).toBe("approved");
      if (resumed.status !== "approved") throw new Error("expected approved");
      expect(resumed.roundsUsed).toBe(2);
      expect(resumed.headSha).toBe(headSha2);
      expect(resumed.briefSha256).toBe(recordedBriefSha!);
      expect(reviewerCalls).toBe(2);
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("S3: dropped t3_thread_send reply reuses persisted clientRequestId on resume with strictly one accepted builder send", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-s3-send-idempotency");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // s3 fix\n", "s3 fix");
    let reviewerCalls = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      initialProjects: [{ id: "proj-s3", title: "builder", workspaceRoot: env.repoDir }],
      outputHandler: (args) => {
        if (typeof args.threadId === "string") {
          return { responses: [{ finding_id: "B1", action: "fix", reason: "fixing B1" }] };
        }
        if (!String(args.title ?? "").includes("reviewer")) {
          return { status: "ready" };
        }
        reviewerCalls += 1;
        if (reviewerCalls === 1) {
          return {
            verdict: "CHANGES",
            reviewed_base: env.repo.baseSha,
            reviewed_head: env.repo.headSha1,
            findings: [makeBlocker("B1")],
          } satisfies ReviewerOutput;
        }
        return {
          verdict: "APPROVE",
          reviewed_base: env.repo.baseSha,
          reviewed_head: headSha2,
          findings: [],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      const launched = await client.callTool("t3_thread_launch", {
        projectId: "proj-s3",
        title: "builder-s3",
        message: "start",
      });
      const builderThreadId = String(launched.threadId);
      const builderThreadRecord = fake.launchedThreads.find((t) => t.threadId === builderThreadId)!;

      // Drop HTTP response AFTER T3 accepts the first builder send.
      fake.injectFault("t3_thread_send", { kind: "drop_after_send", status: 502, message: "dropped after send" });

      await expect(
        runReviewLoop({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          headSha: env.repo.headSha1,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          builderThreadId,
          onFix: () => ({ proofPassed: true, headSha: headSha2 }),
        }),
      ).rejects.toThrow(/MCP HTTP 502/u);

      // Journal persisted the pending attempt key before send.
      const pendingState = replayJournal(env.runPaths.journalPath).state;
      const firstKey = pendingState.reviewLoop?.rounds[0]?.pendingBuilderReply?.clientRequestId;
      expect(firstKey).toBe(
        `fullsend:${env.runPaths.runId}:builder-reply:round-1:${env.repo.headSha1}:attempt-1`,
      );
      expect(builderThreadRecord.messages).toHaveLength(2); // "start" + 1 accepted send

      // Resume: reuses exact same clientRequestId, T3 deduplicates, builder thread STILL has strictly 1 send!
      const resumed = await runReviewLoop({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        builderThreadId,
        onFix: () => ({ proofPassed: true, headSha: headSha2 }),
      });

      expect(resumed.status).toBe("approved");
      expect(builderThreadRecord.messages).toHaveLength(2); // Strictly 1 accepted builder send!
      const sendCalls = fake.calls.filter((c) => c.toolName === "t3_thread_send");
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[0]!.args.clientRequestId).toBe(firstKey);
      expect(sendCalls[1]!.args.clientRequestId).toBe(firstKey);
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("S5: empty post-fix context persists {} so round 2 uses new HEAD diff command instead of stale round-1 diffCommand", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-s5-empty-fix-ctx");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // s5 fix\n", "s5 fix");
    const round1DiffCmd = `git diff ${env.repo.baseSha}..${env.repo.headSha1}`;
    const expectedRound2DiffCmd = `git diff ${env.repo.baseSha}..${headSha2}`;
    let reviewerCalls = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        reviewerCalls += 1;
        const prompt = String(args.message ?? "");
        if (reviewerCalls === 1) {
          expect(prompt).toContain(`Diff command: \`${round1DiffCmd}\``);
          return {
            verdict: "CHANGES",
            reviewed_base: env.repo.baseSha,
            reviewed_head: env.repo.headSha1,
            findings: [makeBlocker("B1")],
          } satisfies ReviewerOutput;
        }
        expect(prompt).toContain(`Diff command: \`${expectedRound2DiffCmd}\``);
        expect(prompt).not.toContain(`Diff command: \`${round1DiffCmd}\``);
        return {
          verdict: "APPROVE",
          reviewed_base: env.repo.baseSha,
          reviewed_head: headSha2,
          findings: [],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      // Interrupt right before round 2 starts (after fix_completed persists {}) to test BOTH live persistence & resume replay!
      fake.injectFault("t3_thread_launch", { kind: "delay", ms: 1 });
      fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "stop after fix_completed" });

      const params = {
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        diffCommand: round1DiffCmd,
        requestBuilderReply: () => ({
          responses: [{ finding_id: "B1", action: "fix", reason: "" }],
        }),
        onFix: () => ({ proofPassed: true, headSha: headSha2 }),
      } as const;

      await expect(runReviewLoop(params)).rejects.toThrow(/stop after fix_completed/u);

      // Verify exactly one fix_completed with reviewContext: {} immediately precedes round 2's review_round_started,
      // then truncate at that verified entry so resume builds round 2 purely from fix_completed.
      const midState = replayJournal(env.runPaths.journalPath).state;
      expect(midState.reviewLoop?.rounds[0]?.fix?.reviewContext).toEqual({});
      const lines = readFileSync(env.runPaths.journalPath, "utf8").trim().split("\n");
      const entries = lines.map((l) => JSON.parse(l) as { seq: number; type: string; payload: Record<string, unknown> });
      const fixIndices = entries.flatMap((e, i) => (e.type === "fix_completed" ? [i] : []));
      expect(fixIndices).toHaveLength(1);
      const fixIdx = fixIndices[0]!;
      expect(entries[fixIdx]!.payload).toEqual({
        round: 1,
        previousHeadSha: env.repo.headSha1,
        newHeadSha: headSha2,
        proofPassed: true,
        reviewContext: {},
      });
      const round2StartIndices = entries.flatMap((e, i) =>
        e.type === "review_round_started" && e.payload.round === 2 ? [i] : [],
      );
      expect(round2StartIndices).toHaveLength(1);
      expect(fixIdx + 1).toBe(round2StartIndices[0]!);
      writeFileSync(env.runPaths.journalPath, `${lines.slice(0, fixIdx + 1).join("\n")}\n`);

      const resumed = await runReviewLoop(params);
      expect(resumed.status).toBe("approved");
      expect(reviewerCalls).toBe(2);
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("S6: confirmed terminal builder failure clears pending key so retry allocates attempt-2; wait timeout keeps attempt-1", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("review-s6-terminal-builder-fail");
    const headSha2 = env.repo.commitChange("src/csv.ts", "export const parse = (s: string) => [s]; // s6 fix\n", "s6 fix");
    let reviewerCalls = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      initialProjects: [{ id: "proj-s6", title: "builder", workspaceRoot: env.repoDir }],
      outputHandler: (args) => {
        if (typeof args.threadId === "string") {
          return { responses: [{ finding_id: "B1", action: "fix", reason: "fixed after retry" }] };
        }
        if (!String(args.title ?? "").includes("reviewer")) {
          return { status: "ready" };
        }
        reviewerCalls += 1;
        if (reviewerCalls === 1) {
          return {
            verdict: "CHANGES",
            reviewed_base: env.repo.baseSha,
            reviewed_head: env.repo.headSha1,
            findings: [makeBlocker("B1")],
          } satisfies ReviewerOutput;
        }
        return {
          verdict: "APPROVE",
          reviewed_base: env.repo.baseSha,
          reviewed_head: headSha2,
          findings: [],
        } satisfies ReviewerOutput;
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      const launched = await client.callTool("t3_thread_launch", {
        projectId: "proj-s6",
        title: "builder-s6",
        message: "start",
      });
      const builderThreadId = String(launched.threadId);
      const builderThreadRecord = fake.launchedThreads.find((t) => t.threadId === builderThreadId)!;

      const loopParams = {
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        headSha: env.repo.headSha1,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        builderThreadId,
        timeoutMs: 200,
        waitPollTimeoutMs: 100,
        onFix: () => ({ proofPassed: true, headSha: headSha2 }),
      } as const;

      // Wait #1 is reviewer round 1 (succeeds). Wait #2 is builder attempt-1 -> inject idle missing-output wait_timeout first.
      fake.injectFault("t3_thread_wait", { kind: "delay", ms: 1 });
      fake.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "completed" });

      let builderTimeoutErr: unknown;
      try {
        await runReviewLoop(loopParams);
      } catch (err) {
        builderTimeoutErr = err;
      }
      expect(builderTimeoutErr).toBeInstanceOf(ThreadStalledError);
      expect((builderTimeoutErr as ThreadStalledError).stopReason).toBe("wait_timeout");
      expect((builderTimeoutErr as Error).message).toMatch(/Builder reply timed out/u);
      // Timeout MUST keep attempt-1 pending!
      const afterTimeout = replayJournal(env.runPaths.journalPath).state;
      expect(afterTimeout.reviewLoop?.rounds[0]?.pendingBuilderReply?.attempt).toBe(1);

      // Next resume reuses attempt-1, and now builder wait returns confirmed terminal status: "failed".
      fake.injectFault("t3_thread_wait", { kind: "invalid_output", status: "failed", output: null });
      await expect(runReviewLoop(loopParams)).rejects.toThrow(BuilderReplyTerminalError);

      // Terminal failure MUST clear pendingBuilderReply so next explicit retry allocates attempt-2!
      const afterTerminal = replayJournal(env.runPaths.journalPath).state;
      expect(afterTerminal.reviewLoop?.rounds[0]?.pendingBuilderReply).toBeUndefined();
      expect(afterTerminal.reviewLoop?.rounds[0]?.builderReplyAttemptCount).toBe(1);

      // Explicit retry allocates attempt-2, queues a second builder turn, fixes, and round 2 approves!
      const recovered = await runReviewLoop(loopParams);
      expect(recovered.status).toBe("approved");
      expect(builderThreadRecord.messages).toHaveLength(3); // "start" + attempt-1 + attempt-2
      const sendCalls = fake.calls.filter((c) => c.toolName === "t3_thread_send");
      expect(sendCalls).toHaveLength(3);
      expect(sendCalls[0]!.args.clientRequestId).toBe(
        `fullsend:${env.runPaths.runId}:builder-reply:round-1:${env.repo.headSha1}:attempt-1`,
      );
      expect(sendCalls[1]!.args.clientRequestId).toBe(
        `fullsend:${env.runPaths.runId}:builder-reply:round-1:${env.repo.headSha1}:attempt-1`,
      );
      expect(sendCalls[2]!.args.clientRequestId).toBe(
        `fullsend:${env.runPaths.runId}:builder-reply:round-1:${env.repo.headSha1}:attempt-2`,
      );
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("Fix A (two-phase key stage): agreement writes outside-repo oracles + input-gen, disagreement invokes third-family arbiter, and old-code-grade probes baseSha with oracle-grade fallback", async () => {
    const { lock } = loadLockFile();
    const validOraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "out = [{'ok': True, 'value': int(c['input']['n']) * 2} for c in data['cases']]",
      "print(json.dumps({'status': 'ok', 'results': out}))",
    ].join("\n");
    const makeGenPy = (offset: number) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "args = ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R1', 'input': {'n': ${offset}}}, {'layer': 'core', 'rule': 'R2', 'input': {'n': ${offset + 10}}}]}))`,
      ].join("\n");

    const entryPointA = {
      kind: "function" as const,
      name: "doubleValue",
      signature: "doubleValue(n: number): number",
      input_schema: "{ n: integer }",
      output_schema: "integer 2*n",
    };
    const publicFixtures = [
      { layer: "core", rule: "R1", input_json: '{"n": 3}' },
      { layer: "core", rule: "R2", input_json: '{"n": 7}' },
    ];

    // 1. Agreement path (oracle-grade) -> Phase 4b writes executable scripts in <runDir>/oracles/ (outside repo), smoke-tests them, and replays cleanly.
    {
      const env = makeTempEnv("fix-a-agree");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (msg.includes("Phase 4b: Executable Oracle")) {
            // S7: Phase 4b brief must not include contradictory Phase 4a submission instructions.
            expect(msg).not.toContain('status: "contract"');
            return {
              language: "python3",
              oracle_source: validOraclePy,
              input_gen_source: makeGenPy(title.includes("key_writer_a") ? 2 : 5),
              reason: "authored python3 oracle and generator",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R2", "R1"],
            reason: "Deterministic numeric transform.",
            grade_mode: "oracle-grade",
            entry_point: entryPointA,
            base_runner: null,
            public_fixtures: publicFixtures,
          };
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(res.replayed).toBe(false);
        expect(res.lockedSpec?.gradeMode).toBe("oracle-grade");
        expect(res.lockedSpec?.entryPoint.name).toBe("doubleValue");
        expect(res.lockedSpec?.rules).toEqual(["R1", "R2"]);
        expect(res.lockedSpec?.arbitrated).toBeUndefined();
        const expectedPythonCmd = (p: string): string =>
          /^[A-Za-z0-9_./:@%+=,-]+$/u.test(p) ? `python3 ${p}` : `python3 '${p.replaceAll("'", "'\"'\"'")}'`;
        const expectedOracleA = join(env.runPaths.runDir, "oracles", "oracle_a.py");
        const expectedOracleB = join(env.runPaths.runDir, "oracles", "oracle_b.py");
        const expectedWrapper = join(env.runPaths.runDir, "oracles", "input-gen-wrapper.py");
        expect(res.lockedSpec?.oracleFiles).toEqual([expectedOracleA, expectedOracleB]);
        expect(res.lockedSpec?.inputGenCommand).toBe(expectedPythonCmd(expectedWrapper));
        for (const f of [expectedOracleA, expectedOracleB, expectedWrapper]) {
          expect(f.startsWith(env.repoDir)).toBe(false);
          expect(existsSync(f)).toBe(true);
        }
        expect(res.oracles).toHaveLength(2);
        expect(fake.launchedThreads).toHaveLength(4); // 2 Phase 4a + 2 Phase 4b

        // Replay returns identical lockedSpec with zero new launches.
        const again = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(again.status).toBe("contract_required");
        if (again.status !== "contract_required") throw new Error("expected replayed contract_required");
        expect(again.replayed).toBe(true);
        expect(again.lockedSpec).toEqual(res.lockedSpec);
        expect(fake.launchedThreads).toHaveLength(4);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 2. Entry-point disagreement -> third-family arbiter (checked against BOTH key-writer families) locks canonical spec!
    {
      const env = makeTempEnv("fix-a-arbiter");
      const entryPointB = { ...entryPointA, name: "multiplyByTwo" };
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("arbiter")) {
            // Key arbitration must be base-only with zero builder claims, exact parsed proposals, and independently verified SHA-256 digests!
            expect(msg).not.toContain("Unverified Builder Claims");
            const digestAMatch = msg.match(/- Proposal A digest: `([0-9a-f]{64})`/u);
            const digestBMatch = msg.match(/- Proposal B digest: `([0-9a-f]{64})`/u);
            expect(digestAMatch).not.toBeNull();
            expect(digestBMatch).not.toBeNull();
            const propAMatch = msg.match(/#### Proposal A\n```json\n([\s\S]*?)\n```/u);
            const propBMatch = msg.match(/#### Proposal B\n```json\n([\s\S]*?)\n```/u);
            expect(propAMatch).not.toBeNull();
            expect(propBMatch).not.toBeNull();
            const parsedA = JSON.parse(propAMatch![1]!) as Record<string, unknown>;
            const parsedB = JSON.parse(propBMatch![1]!) as Record<string, unknown>;
            const expectedFixtures = [
              { layer: "core", rule: "R1", input: { n: 3 } },
              { layer: "core", rule: "R2", input: { n: 7 } },
            ];
            const expectedProposalA = {
              role: "key_writer_a",
              grade_mode: "oracle-grade",
              entry_point: entryPointA,
              rules: ["R1", "R2"],
              base_runner: null,
              public_fixtures: expectedFixtures,
              reason: "Deterministic transform.",
            };
            const expectedProposalB = {
              role: "key_writer_b",
              grade_mode: "oracle-grade",
              entry_point: entryPointB,
              rules: ["R1", "R2"],
              base_runner: null,
              public_fixtures: expectedFixtures,
              reason: "Deterministic transform.",
            };
            expect(parsedA).toEqual(expectedProposalA);
            expect(parsedB).toEqual(expectedProposalB);
            const canonicalize = (v: unknown): string => {
              if (v === null || typeof v !== "object") return JSON.stringify(v);
              if (Array.isArray(v)) return `[${v.map(canonicalize).join(",")}]`;
              const o = v as Record<string, unknown>;
              return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(o[k])}`).join(",")}}`;
            };
            const { createHash } = require("node:crypto") as typeof import("node:crypto");
            expect(digestAMatch![1]).toBe(createHash("sha256").update(canonicalize(expectedProposalA), "utf8").digest("hex"));
            expect(digestBMatch![1]).toBe(createHash("sha256").update(canonicalize(expectedProposalB), "utf8").digest("hex"));
            return {
              ruling: "select_a",
              grade_mode: "oracle-grade",
              entry_point: entryPointA,
              rules: ["R1", "R2"],
              public_fixtures: publicFixtures,
              base_runner: null,
              reason: "doubleValue matches request terminology.",
            };
          }
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: validOraclePy,
              input_gen_source: makeGenPy(title.includes("key_writer_a") ? 1 : 4),
              reason: "oracle built against arbitrated entry point",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R1", "R2"],
            reason: "Deterministic transform.",
            grade_mode: "oracle-grade",
            entry_point: title.includes("key_writer_a") ? entryPointA : entryPointB,
            base_runner: null,
            public_fixtures: publicFixtures,
          };
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        // First confirm same-family arbiter (matching key_writer_b family) is rejected!
        const badArbiterLock: LockFile = {
          ...lock,
          roles: {
            ...lock.roles,
            arbiter: { ...lock.roles.key_writer_b },
          },
        };
        await expect(
          runKeyStage({
            runId: `${env.runPaths.runId}-bad`,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock: badArbiterLock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
          }),
        ).rejects.toThrow(/Third-family arbiter violation/u);

        // Fresh env with proper third-family lock succeeds via arbitration.
        const env2 = makeTempEnv("fix-a-arbiter-ok");
        try {
          const res = await runKeyStage({
            runId: env2.runPaths.runId,
            runDir: env2.runPaths.runDir,
            repoRoot: env2.repoDir,
            baseSha: env2.repo.baseSha,
            expectedRequestSha256: env2.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
          });
          expect(res.status).toBe("contract_required");
          if (res.status !== "contract_required") throw new Error("expected contract_required");
          expect(res.lockedSpec?.arbitrated).toBe(true);
          expect(res.lockedSpec?.entryPoint.name).toBe("doubleValue");
        } finally {
          env2.cleanup();
        }
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 3. old-code-grade probe: working base runner stays old-code-grade (even when HEAD breaks it!); missing base runner falls back to oracle-grade!
    {
      const env = makeTempEnv("fix-a-old-code");
      mkdirSync(join(env.repoDir, "scripts"), { recursive: true });
      const baseWithRunner = env.repo.commitChange("scripts/base_runner.py", `${validOraclePy}\n`, "add base runner");
      // Move HEAD past baseWithRunner with a BROKEN runner so probing HEAD instead of baseSha would fail!
      env.repo.commitChange("scripts/base_runner.py", "import sys; sys.exit(99)\n", "break runner on HEAD");
      const workingBaseRunner = { runtime: "python3" as const, entry: "scripts/base_runner.py", argv: ["scripts/base_runner.py"] };
      const missingBaseRunner = { runtime: "python3" as const, entry: "scripts/nonexistent.py", argv: ["scripts/nonexistent.py"] };

      const runModeCase = async (
        label: string,
        baseRunner: typeof workingBaseRunner,
      ) => {
        const subEnv = makeTempEnv(label);
        const fake = startFakeT3Server({
          requireRegisteredProject: true,
          outputHandler: (args) => {
            const title = String(args.title ?? "");
            const msg = String(args.message ?? "");
            if (msg.includes("Phase 4b: Executable Oracle")) {
              expect(msg).not.toContain('status: "contract"');
              return {
                language: "python3",
                oracle_source: msg.includes("Locked grade mode: `old-code-grade`") ? "" : validOraclePy,
                input_gen_source: makeGenPy(title.includes("key_writer_a") ? 3 : 6),
                reason: "phase 4b artifact",
              };
            }
            return {
              status: "contract",
              oracle_command: null,
              rules: ["R1", "R2"],
              reason: "Regression port against base.",
              grade_mode: "old-code-grade",
              entry_point: entryPointA,
              base_runner: baseRunner,
              public_fixtures: publicFixtures,
            };
          },
        });
        const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
        try {
          await client.initialize();
          const res = await runKeyStage({
            runId: subEnv.runPaths.runId,
            runDir: subEnv.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: baseWithRunner,
            expectedRequestSha256: subEnv.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
          });
          return { res, launches: fake.launchedThreads.length, runDir: subEnv.runPaths.runDir };
        } finally {
          await client.close();
          fake.stop();
          subEnv.cleanup();
        }
      };

      try {
        const kept = await runModeCase("fix-a-old-code-keep", workingBaseRunner);
        expect(kept.res.status).toBe("contract_required");
        if (kept.res.status !== "contract_required") throw new Error("expected contract_required");
        expect(kept.res.lockedSpec?.gradeMode).toBe("old-code-grade");
        expect(kept.res.lockedSpec?.baseRunner?.entry).toBe("scripts/base_runner.py");
        const expectedKeptWrapper = join(kept.runDir, "oracles", "input-gen-wrapper.py");
        expect(kept.res.lockedSpec?.inputGenCommand).toBe(
          /^[A-Za-z0-9_./:@%+=,-]+$/u.test(expectedKeptWrapper)
            ? `python3 ${expectedKeptWrapper}`
            : `python3 '${expectedKeptWrapper.replaceAll("'", "'\"'\"'")}'`,
        );
        expect(kept.launches).toBe(3); // 2 Phase 4a + 1 Phase 4b generator

        const fallback = await runModeCase("fix-a-old-code-fallback", missingBaseRunner);
        expect(fallback.res.status).toBe("contract_required");
        if (fallback.res.status !== "contract_required") throw new Error("expected contract_required");
        expect(fallback.res.lockedSpec?.gradeMode).toBe("oracle-grade");
        expect(fallback.res.lockedSpec?.baseRunner).toBeUndefined();
        expect(fallback.res.lockedSpec?.oracleFiles).toHaveLength(2);
        expect(fallback.launches).toBe(4); // 2 Phase 4a + 2 Phase 4b dual oracles
      } finally {
        env.cleanup();
      }
    }
  });

  test("Fix A regressions (S3 upgrade-safe brief reuse & S6 generator shared-edge-case collision)", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("fix-a-s3-s6");
    const validOraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "out = [{'ok': True, 'value': len(str(c['input']['text']))} for c in data['cases']]",
      "print(json.dumps({'status': 'ok', 'results': out}))",
    ].join("\n");
    // S6: Both generators emit identical edge case input={"text":""} with DIFFERENT rule tags (R-EMPTY vs R-HEADER) plus distinct cases!
    const genCollisionPy = (tagForEmpty: string, uniqueInput: string) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed'); ap.add_argument('--attempt'); ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': '${tagForEmpty}', 'input': {'text': ''}}, {'layer': 'core', 'rule': 'R-EMPTY', 'input': {'text': ' '}}, {'layer': 'core', 'rule': 'R-HEADER', 'input': {'text': '${uniqueInput}'}}]}))`,
      ].join("\n");

    const entryPoint = {
      kind: "function" as const,
      name: "measureText",
      signature: "measureText(s: string): number",
      input_schema: "{ text: string }",
      output_schema: "integer length",
    };
    const publicFixtures = [
      { layer: "core", rule: "R-EMPTY", input_json: '{"text": ""}' },
      { layer: "core", rule: "R-HEADER", input_json: '{"text": "a,b"}' },
    ];

    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (msg.includes("Phase 4b: Executable Oracle")) {
          return {
            language: "python3",
            oracle_source: validOraclePy,
            input_gen_source: title.includes("key_writer_a")
              ? genCollisionPy("R-EMPTY", "a,b")
              : genCollisionPy("R-HEADER", "x,y"),
            reason: "collision test generator",
          };
        }
        return {
          status: "contract",
          oracle_command: null,
          rules: ["R-EMPTY", "R-HEADER"],
          reason: "text contract",
          grade_mode: "oracle-grade",
          entry_point: entryPoint,
          base_runner: null,
          public_fixtures: publicFixtures,
        };
      },
    });
    const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await client.initialize();
      const res = await runKeyStage({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(res.status).toBe("contract_required");
      if (res.status !== "contract_required") throw new Error("expected contract_required");
      expect(res.lockedSpec?.rules).toEqual(["R-EMPTY", "R-HEADER"]);
      const wrapperPath = join(env.runPaths.runDir, "oracles", "input-gen-wrapper.py");
      expect(res.lockedSpec?.inputGenCommand).toBe(
        /^[A-Za-z0-9_./:@%+=,-]+$/u.test(wrapperPath)
          ? `python3 ${wrapperPath}`
          : `python3 '${wrapperPath.replaceAll("'", "'\"'\"'")}'`,
      );
      // Execute the generated wrapper directly and assert the exact merged cases from BOTH generators!
      const wrapProc = Bun.spawnSync(["python3", wrapperPath, "--seed", "test-seed", "--attempt", "1"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(wrapProc.exitCode).toBe(0);
      const wrapJson = JSON.parse(wrapProc.stdout.toString("utf8")) as {
        cases: Array<{ layer: string; rule: string; input: unknown }>;
      };
      expect(wrapJson.cases).toEqual([
        { layer: "core", rule: "R-EMPTY", input: { text: "" } },
        { layer: "core", rule: "R-EMPTY", input: { text: " " } },
        { layer: "core", rule: "R-HEADER", input: { text: "a,b" } },
        { layer: "core", rule: "R-HEADER", input: { text: "x,y" } },
      ]);

      // S3: Simulate resuming a run where writer A already completed under a prior brief format (different bytes on disk matching journaled briefSha256).
      const envS3 = makeTempEnv("fix-a-s3-resume");
      try {
        const legacyBriefId = `key-writer-a-${envS3.repo.baseSha.slice(0, 12)}`;
        const legacyBriefDir = join(envS3.runPaths.runDir, "briefs");
        mkdirSync(legacyBriefDir, { recursive: true });
        const legacyBriefPath = join(legacyBriefDir, `${legacyBriefId}.md`);
        const legacyContent = `${SAMPLE_REQUEST}\n\n---\n\n## Checker Role: key_writer_a\n\nBase commit: \`${envS3.repo.baseSha}\`\n\nLegacy instructions.\n`;
        writeFileSync(legacyBriefPath, legacyContent, "utf8");
        const { createHash } = await import("node:crypto");
        const legacyBriefSha = createHash("sha256").update(legacyContent, "utf8").digest("hex");
        const { appendNextJournalEntry } = await import("./journal.ts");
        const cidA = `fullsend:${envS3.runPaths.runId}:key:key_writer_a:${envS3.repo.baseSha}`;
        appendNextJournalEntry(envS3.runPaths.journalPath, {
          runId: envS3.runPaths.runId,
          type: "checker_completed",
          stage: "key",
          transitionId: cidA,
          payload: {
            role: "key_writer_a",
            briefId: legacyBriefId,
            briefSha256: legacyBriefSha,
            requestSha256: envS3.requestSha256,
            baseSha: envS3.repo.baseSha,
            commitSha: envS3.repo.baseSha,
            clientRequestId: cidA,
            modelSelection: {
              provider: lock.roles.key_writer_a.provider,
              model: lock.roles.key_writer_a.model,
              ...(lock.roles.key_writer_a.options ? { options: lock.roles.key_writer_a.options } : {}),
            },
            output: {
              status: "no_contract",
              oracle_command: null,
              rules: [],
              reason: "legacy completed writer A",
            },
          },
        });
        const fakeS3 = startFakeT3Server({
          requireRegisteredProject: true,
          outputHandler: () => ({
            status: "no_contract",
            oracle_command: null,
            rules: [],
            reason: "writer B no_contract",
          }),
        });
        const clientS3 = new McpClient({ mcpUrl: fakeS3.mcpUrl, token: fakeS3.token });
        try {
          await clientS3.initialize();
          const resumed = await runKeyStage({
            runId: envS3.runPaths.runId,
            runDir: envS3.runPaths.runDir,
            repoRoot: envS3.repoDir,
            baseSha: envS3.repo.baseSha,
            expectedRequestSha256: envS3.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: clientS3,
          });
          expect(resumed.status).toBe("skipped_no_contract");
          // Writer A was reused from journal without overwriting its legacy brief!
          expect(fakeS3.launchedThreads).toHaveLength(1);
          expect(readFileSync(legacyBriefPath, "utf8")).toBe(legacyContent);
        } finally {
          await clientS3.close();
          fakeS3.stop();
        }
      } finally {
        envS3.cleanup();
      }
    } finally {
      await client.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("Fix B: contract vs no-contract rule in briefs, split routed to third-family arbiter (no_contract / contract / ambiguous), and tampered-replay refusal", async () => {
    const { lock } = loadLockFile();
    const entryPoint = {
      kind: "function" as const,
      name: "formatScore",
      signature: "formatScore(n: number): string",
      input_schema: "{ n: number }",
      output_schema: "string",
    };
    const publicFixtures = [{ layer: "core", rule: "R1", input_json: '{"n": 42}' }];
    const validOraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "out = [{'ok': True, 'value': f'score={c[\"input\"][\"n\"]}'} for c in data['cases']]",
      "print(json.dumps({'status': 'ok', 'results': out}))",
    ].join("\n");
    const makeGenPy = (n: number) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed'); ap.add_argument('--attempt'); ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R1', 'input': {'n': ${n}}}]}))`,
      ].join("\n");

    // 1. Contract/no-contract split on a docs-only request -> arbiter rules no_contract -> skipped_no_contract with arbitrated=true and concrete skipReason.
    {
      const docsOnlyRequest = "Update README documentation examples only; do not change code behavior.\n";
      const env = makeTempEnv("fix-b-split-no-contract", docsOnlyRequest);
      const seenMessages: Record<string, string> = {};
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a")) {
            seenMessages.a = msg;
            return {
              status: "no_contract",
              oracle_command: null,
              rules: [],
              reason: "Pure README prose edit.",
            };
          }
          if (title.includes("key_writer_b")) {
            seenMessages.b = msg;
            return {
              status: "contract",
              oracle_command: null,
              rules: ["R1"],
              reason: "Thought there might be a formatter.",
              grade_mode: "oracle-grade",
              entry_point: entryPoint,
              base_runner: null,
              public_fixtures: publicFixtures,
            };
          }
          seenMessages.arbiter = msg;
          return {
            ruling: "no_contract",
            grade_mode: null,
            entry_point: null,
            rules: [],
            public_fixtures: [],
            base_runner: null,
            reason: "Request only updates README prose (category 1 docs/prose).",
          };
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        // Same-family arbiter MUST be rejected BEFORE dispatching any arbiter thread!
        const sameFamilyArbiterLock: LockFile = {
          ...lock,
          roles: { ...lock.roles, arbiter: { ...lock.roles.key_writer_a } },
        };
        const badEnv = makeTempEnv("fix-b-split-bad-arbiter", docsOnlyRequest);
        try {
          await expect(
            runKeyStage({
              runId: badEnv.runPaths.runId,
              runDir: badEnv.runPaths.runDir,
              repoRoot: badEnv.repoDir,
              baseSha: badEnv.repo.baseSha,
              expectedRequestSha256: badEnv.requestSha256,
              lock: sameFamilyArbiterLock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client,
            }),
          ).rejects.toThrow(/Third-family arbiter violation/u);
          expect(fake.launchedThreads.filter((t) => String(t.title ?? "").includes("arbiter"))).toHaveLength(0);
        } finally {
          badEnv.cleanup();
        }

        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(res.status).toBe("skipped_no_contract");
        if (res.status !== "skipped_no_contract") throw new Error("expected skipped_no_contract");
        const expectedArbitratedSkipReason = `Third-family arbiter (${lock.roles.arbiter.model}) resolved contract/no-contract split as no_contract: Request only updates README prose (category 1 docs/prose).`;
        expect(res.arbitrated).toBe(true);
        expect(res.skipReason).toBe(expectedArbitratedSkipReason);
        const expectedContractRule =
          '- **Contract vs. no-contract rule:** A change has a contract (`status: "contract"`) if you can name its inputs and expected outputs or observable effects — **even when no entry point exists yet** (in that case, define one in `entry_point`).';
        const expectedNoContractRule =
          '- Return `status: "no_contract"` **ONLY** for: (1) docs or prose, (2) pure config or formatting, or (3) one-line edits with no behavior change. Every other behavioral change has a contract.';
        for (const msg of [seenMessages.a, seenMessages.b, seenMessages.arbiter]) {
          expect(msg).toContain(expectedContractRule);
          expect(msg).toContain(expectedNoContractRule);
        }
        expect(seenMessages.arbiter).toContain("Key Contract vs. No-Contract Split Arbitration");
        expect(seenMessages.arbiter).not.toContain("Unverified Builder Claims");
        const splitPropAMatch = seenMessages.arbiter!.match(/#### Proposal A\n```json\n([\s\S]*?)\n```/u);
        const splitPropBMatch = seenMessages.arbiter!.match(/#### Proposal B\n```json\n([\s\S]*?)\n```/u);
        expect(splitPropAMatch).not.toBeNull();
        expect(splitPropBMatch).not.toBeNull();
        const splitParsedA = JSON.parse(splitPropAMatch![1]!) as Record<string, unknown>;
        const splitParsedB = JSON.parse(splitPropBMatch![1]!) as Record<string, unknown>;
        expect(splitParsedA).toEqual({
          role: "key_writer_a",
          status: "no_contract",
          grade_mode: null,
          entry_point: null,
          rules: [],
          base_runner: null,
          public_fixtures: [],
          reason: "Pure README prose edit.",
        });
        expect(splitParsedB).toEqual({
          role: "key_writer_b",
          status: "contract",
          grade_mode: "oracle-grade",
          entry_point: entryPoint,
          rules: ["R1"],
          base_runner: null,
          public_fixtures: [{ layer: "core", rule: "R1", input: { n: 42 } }],
          reason: "Thought there might be a formatter.",
        });

        // Replay preserves arbitrated skipped_no_contract and skipReason with zero new launches.
        const launchesBeforeReplay = fake.launchedThreads.length;
        const replayed = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(replayed.status).toBe("skipped_no_contract");
        if (replayed.status !== "skipped_no_contract") throw new Error("expected replayed skipped_no_contract");
        expect(replayed.replayed).toBe(true);
        expect(replayed.arbitrated).toBe(true);
        expect(replayed.skipReason).toBe(expectedArbitratedSkipReason);
        expect(fake.launchedThreads).toHaveLength(launchesBeforeReplay);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 2. Contract/no-contract split -> arbiter rules select_b (contract) -> locks spec and runs Phase 4b with both writers!
    {
      const formatScoreRequest = "Add formatScore(n: number): string returning 'score=<n>'.\n";
      const env = makeTempEnv("fix-b-split-contract", formatScoreRequest);
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("arbiter")) {
            return {
              ruling: "select_b",
              grade_mode: "oracle-grade",
              entry_point: entryPoint,
              rules: ["R1"],
              public_fixtures: publicFixtures,
              base_runner: null,
              reason: "Request has deterministic input/output behavior even though entry point is new.",
            };
          }
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: validOraclePy,
              input_gen_source: makeGenPy(title.includes("key_writer_a") ? 10 : 20),
              reason: "oracle after split arbitration",
            };
          }
          if (title.includes("key_writer_a")) {
            return {
              status: "no_contract",
              oracle_command: null,
              rules: [],
              reason: "No existing entry point.",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R1"],
            reason: "Deterministic formatting contract.",
            grade_mode: "oracle-grade",
            entry_point: entryPoint,
            base_runner: null,
            public_fixtures: publicFixtures,
          };
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(res.lockedSpec?.arbitrated).toBe(true);
        expect(res.lockedSpec?.entryPoint).toEqual(entryPoint);
        expect(res.oracles).toHaveLength(2);
        expect(fake.launchedThreads).toHaveLength(5);
        const byCid = (
          list: ReadonlyArray<{ clientRequestId?: string; provider?: string; model?: string }>,
        ) => [...list].sort((a, b) => String(a.clientRequestId).localeCompare(String(b.clientRequestId)));
        const projected = fake.launchedThreads.map((t) => ({
          clientRequestId: t.clientRequestId,
          provider: typeof t.modelSelection?.provider === "string" ? t.modelSelection.provider : undefined,
          model: typeof t.modelSelection?.model === "string" ? t.modelSelection.model : undefined,
        }));
        expect(byCid(projected.slice(0, 2))).toEqual(
          byCid([
            {
              clientRequestId: `fullsend:${env.runPaths.runId}:key:key_writer_a:${env.repo.baseSha}`,
              provider: lock.roles.key_writer_a.provider,
              model: lock.roles.key_writer_a.model,
            },
            {
              clientRequestId: `fullsend:${env.runPaths.runId}:key:key_writer_b:${env.repo.baseSha}`,
              provider: lock.roles.key_writer_b.provider,
              model: lock.roles.key_writer_b.model,
            },
          ]),
        );
        expect(projected[2]).toEqual({
          clientRequestId: `fullsend:${env.runPaths.runId}:key:arbitrate:${env.repo.baseSha}`,
          provider: lock.roles.arbiter.provider,
          model: lock.roles.arbiter.model,
        });
        expect(byCid(projected.slice(3, 5))).toEqual(
          byCid([
            {
              clientRequestId: `fullsend:${env.runPaths.runId}:key:oracle:key_writer_a:${env.repo.baseSha}`,
              provider: lock.roles.key_writer_a.provider,
              model: lock.roles.key_writer_a.model,
            },
            {
              clientRequestId: `fullsend:${env.runPaths.runId}:key:oracle:key_writer_b:${env.repo.baseSha}`,
              provider: lock.roles.key_writer_b.provider,
              model: lock.roles.key_writer_b.model,
            },
          ]),
        );
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 3. When BOTH key writers agree status='contract' (spec disagreement only), arbiter ruling 'no_contract' is REJECTED!
    {
      const formatScoreRequest = "Add formatScore(n: number): string returning 'score=<n>'.\n";
      const env = makeTempEnv("fix-b-no-drop-unanimous-contract", formatScoreRequest);
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("arbiter")) {
            return {
              ruling: "no_contract",
              grade_mode: null,
              entry_point: null,
              rules: [],
              public_fixtures: [],
              base_runner: null,
              reason: "Trying to cancel a unanimous contract.",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R1"],
            reason: "Deterministic contract.",
            grade_mode: "oracle-grade",
            entry_point: title.includes("key_writer_a") ? entryPoint : { ...entryPoint, name: "renderScore" },
            base_runner: null,
            public_fixtures: publicFixtures,
          };
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        await expect(
          runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
          }),
        ).rejects.toThrow(/only allowed when key writers split/u);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 4. Tampered journal claiming skipped_no_contract on a split WITHOUT arbitrated=true is rejected on replay!
    {
      const env = makeTempEnv("fix-b-tampered-split-skip");
      const { appendNextJournalEntry } = await import("./journal.ts");
      appendNextJournalEntry(env.runPaths.journalPath, {
        runId: env.runPaths.runId,
        type: "key_stage_decided",
        stage: "key",
        transitionId: `${env.runPaths.runId}:key:decided`,
        payload: {
          decision: "skipped_no_contract",
          baseSha: env.repo.baseSha,
          requestSha256: env.requestSha256,
          keyWriterA: {
            role: "key_writer_a",
            family: lock.roles.key_writer_a.family,
            provider: lock.roles.key_writer_a.provider,
            model: lock.roles.key_writer_a.model,
            briefId: "a",
            briefSha256: "a".repeat(64),
            status: "no_contract",
            oracleCommand: null,
            rules: [],
            reason: "no contract",
          },
          keyWriterB: {
            role: "key_writer_b",
            family: lock.roles.key_writer_b.family,
            provider: lock.roles.key_writer_b.provider,
            model: lock.roles.key_writer_b.model,
            briefId: "b",
            briefSha256: "b".repeat(64),
            status: "contract",
            oracleCommand: "python3 ob.py",
            rules: ["R1"],
            reason: "contract",
          },
        },
      });
      const fake = startFakeT3Server({ requireRegisteredProject: true });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        await expect(
          runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
          }),
        ).rejects.toThrow(/disagrees with writer statuses/u);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }
  });

  test("Fix C (R-P1): Phase 4a and Phase 4b key writers execute in parallel (barrier-proven) and settle cleanly on partial stall", async () => {
    const { lock } = loadLockFile();
    const requestText = "Add doubleValue(n: number): number returning n * 2.\n";
    const entryPoint = {
      kind: "function" as const,
      name: "doubleValue",
      signature: "doubleValue(n: number): number",
      input_schema: "{ n: number }",
      output_schema: "number",
    };
    const publicFixtures = [{ layer: "core", rule: "R1", input_json: '{"n": 5}' }];
    const validOraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "out = [{'ok': True, 'value': c['input']['n'] * 2} for c in data['cases']]",
      "print(json.dumps({'status': 'ok', 'results': out}))",
    ].join("\n");
    const makeGenPy = (n: number) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed'); ap.add_argument('--attempt'); ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R1', 'input': {'n': ${n}}}]}))`,
      ].join("\n");

    // 1. Deterministic barrier proof: Phase 4a AND Phase 4b MUST both launch A and B concurrently before either wait resolves,
    // AND concurrent callers on an uninitialized McpClient MUST wait for notifications/initialized (1 handshake, 0 premature tool calls)!
    {
      const env = makeTempEnv("fix-c-parallel-barrier", requestText);
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        requireInitializedNotification: true,
        onInitializedNotification: () => Bun.sleep(25),
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: validOraclePy,
              input_gen_source: makeGenPy(title.includes("key_writer_a") ? 11 : 13),
              reason: "parallel phase 4b oracle",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R1"],
            reason: "Deterministic doubling contract.",
            grade_mode: "oracle-grade",
            entry_point: entryPoint,
            base_runner: null,
            public_fixtures: publicFixtures,
          };
        },
      });
      const rawClient = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      const makeBarrier = () => {
        let count = 0;
        let release!: () => void;
        const ready = new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          arrive(): void {
            count += 1;
            if (count >= 2) release();
          },
          async waitOrFail(label: string): Promise<void> {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                ready,
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => reject(new Error(`Sequential execution detected: ${label} did not overlap`)), 2_000);
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          },
        };
      };
      const phase4aBarrier = makeBarrier();
      const phase4bBarrier = makeBarrier();
      const threadPhase = new Map<string, "4a" | "4b">();
      const barrierClient: McpToolCaller = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_launch") {
            const cid = String(args.clientRequestId ?? "");
            const phase: "4a" | "4b" = cid.includes(":key:oracle:") ? "4b" : "4a";
            const res = await rawClient.callTool<Record<string, unknown>>(name, args);
            if (typeof res.threadId === "string") {
              threadPhase.set(res.threadId, phase);
            }
            if (phase === "4a") phase4aBarrier.arrive();
            else phase4bBarrier.arrive();
            return res as T;
          }
          if (name === "t3_thread_wait") {
            const tid = String(args.threadId ?? "");
            const phase = threadPhase.get(tid);
            if (phase === "4a") await phase4aBarrier.waitOrFail("Phase 4a key writers");
            if (phase === "4b") await phase4bBarrier.waitOrFail("Phase 4b oracle authors");
          }
          return rawClient.callTool<T>(name, args);
        },
      };
      try {
        // Deliberately do NOT pre-initialize rawClient to prove concurrent McpClient.initialize() deduplication.
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: barrierClient,
        });
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(res.lockedSpec?.entryPoint).toEqual(entryPoint);
        expect(res.lockedSpec?.oracleFiles).toHaveLength(2);
        expect(fake.launchedThreads).toHaveLength(4);
        expect(fake.projects.size).toBe(0);
        // Exactly one MCP initialize + notifications/initialized handshake, and zero premature tool calls.
        expect(fake.handshakeCounts).toEqual({
          initialize: 1,
          initializedNotification: 1,
          uninitializedToolCalls: 0,
        });
        // Verify all four parallel writer journal lifecycles (started + completed) plus key_stage_decided were persisted.
        const parsed = parseJournalFile(env.runPaths.journalPath);
        expect(parsed.truncatedTail).toBe(false);
        const expectedWriterCids = [
          `fullsend:${env.runPaths.runId}:key:key_writer_a:${env.repo.baseSha}`,
          `fullsend:${env.runPaths.runId}:key:key_writer_b:${env.repo.baseSha}`,
          `fullsend:${env.runPaths.runId}:key:oracle:key_writer_a:${env.repo.baseSha}`,
          `fullsend:${env.runPaths.runId}:key:oracle:key_writer_b:${env.repo.baseSha}`,
        ].sort();
        const startedCids = parsed.entries
          .filter((e) => e.type === "checker_started")
          .map((e) => String((e.payload as { clientRequestId?: string }).clientRequestId ?? ""))
          .sort();
        const completedCids = parsed.entries
          .filter((e) => e.type === "checker_completed")
          .map((e) => String((e.payload as { clientRequestId?: string }).clientRequestId ?? ""))
          .sort();
        expect(startedCids).toEqual(expectedWriterCids);
        expect(completedCids).toEqual(expectedWriterCids);
        expect(parsed.entries.filter((e) => e.type === "key_stage_decided")).toHaveLength(1);
      } finally {
        await rawClient.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 2. S1 regression: when writer A hits stalled_on_approval while writer B is polling indefinitely (wait_timeout),
    // runKeyStage MUST cancel B's local wait promptly, drain both local tasks, retain both threads/checkouts for resume,
    // and resume cleanly with zero duplicate launches!
    {
      const env = makeTempEnv("fix-c-abort-polling-sibling", "Update README prose only.\n");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const isA = String(args.title ?? "").includes("key_writer_a");
          return {
            status: "no_contract",
            oracle_command: null,
            rules: [],
            reason: isA ? "A sees docs only." : "B sees docs only.",
          };
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        let sawBWait = false;
        let resolveBStarted!: () => void;
        const bStarted = new Promise<void>((resolve) => {
          resolveBStarted = resolve;
        });
        // Hold writer B in an indefinite wait_timeout loop; let writer A stall only after B is actively polling!
        fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 999,
          match: (_args, thread) => {
            if (thread?.title.includes("key_writer_b")) {
              if (!sawBWait) {
                sawBWait = true;
                resolveBStarted();
              }
              return true;
            }
            return false;
          },
        });
        fake.injectFault("t3_thread_wait", {
          kind: "stalled_on_approval",
          pendingRequestCount: 1,
          threadStatus: "running",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_a")),
        });
        const gatedClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_thread_wait") {
              const thread = fake.launchedThreads.find((t) => t.threadId === args.threadId);
              if (thread?.title.includes("key_writer_a")) {
                await bStarted;
              }
            }
            return client.callTool<T>(name, args);
          },
        };

        let stallErr: unknown;
        try {
          await runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: gatedClient,
            waitPollTimeoutMs: 25,
          });
        } catch (err) {
          stallErr = err;
        }
        expect(stallErr).toBeInstanceOf(ThreadStalledError);
        const tsErr = stallErr as ThreadStalledError;
        expect(tsErr.stopReason).toBe("stalled_on_approval");
        expect(tsErr.pendingRequestCount).toBe(1);
        expect(tsErr.threadStatus).toBe("running");

        // Confirm the aborted sibling's local polling loop is fully drained (no post-return RPCs).
        const callsAfterStop = fake.calls.length;
        await Bun.sleep(80);
        expect(fake.calls.length).toBe(callsAfterStop);

        // Both writers launched; neither failed; both projects & checkouts are retained for reattachment!
        expect(fake.launchedThreads).toHaveLength(2);
        expect(fake.projects.size).toBe(2);
        const midState = replayJournal(env.runPaths.journalPath).state;
        const checkerStatuses = Object.values(midState.checkers)
          .map((c) => c.status)
          .sort();
        expect(checkerStatuses).toEqual(["started", "started"]);

        // Release B's infinite timeout, approve A, and resume -> 0 extra launches, both cleaned up!
        fake.clearFaults();
        fake.setThreadState(tsErr.threadId, { status: "completed", pendingRequestCount: 0 });
        const done = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          waitPollTimeoutMs: 25,
        });
        expect(done.status).toBe("skipped_no_contract");
        expect(fake.launchedThreads).toHaveLength(2);
        expect(fake.projects.size).toBe(0);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 3. Healthy sibling already in cleanup when sibling stalls: runKeyStage MUST wait for healthy sibling's
    // cleanup to finish before rejecting, leaving strictly 1 retained project for resume.
    {
      const env = makeTempEnv("fix-c-cleanup-drain", "Update README prose only.\n");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const isA = String(args.title ?? "").includes("key_writer_a");
          return {
            status: "no_contract",
            oracle_command: null,
            rules: [],
            reason: isA ? "A sees docs only." : "B sees docs only.",
          };
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        let releaseBCleanup!: () => void;
        const bCleanupGate = new Promise<void>((resolve) => {
          releaseBCleanup = resolve;
        });
        let resolveBCleanupStarted!: () => void;
        const bCleanupStarted = new Promise<void>((resolve) => {
          resolveBCleanupStarted = resolve;
        });
        let bCleanupFinished = false;

        // Hold B inside t3_project_delete until AFTER A hits stalled_on_approval!
        fake.injectFault("t3_project_delete", {
          kind: "on_call",
          handler: async () => {
            resolveBCleanupStarted();
            await bCleanupGate;
            bCleanupFinished = true;
          },
        });
        let resolveAStallInspected!: () => void;
        const aStallInspected = new Promise<void>((resolve) => {
          resolveAStallInspected = resolve;
        });

        fake.injectFault("t3_thread_wait", {
          kind: "stalled_on_approval",
          pendingRequestCount: 1,
          threadStatus: "running",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_a")),
        });
        const gatedCleanupClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            const thread = fake.launchedThreads.find((t) => t.threadId === args.threadId);
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
              await bCleanupStarted;
            }
            const res = await client.callTool<T>(name, args);
            if (name === "t3_thread_read" && args.view === "messages" && thread?.title.includes("key_writer_a")) {
              resolveAStallInspected();
            }
            return res;
          },
        };

        let settled = false;
        const stagePromise = runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: gatedCleanupClient,
        }).then(
          (val) => {
            settled = true;
            return { ok: true as const, val };
          },
          (err) => {
            settled = true;
            return { ok: false as const, err };
          },
        );

        await bCleanupStarted;
        await aStallInspected;
        await new Promise((r) => setTimeout(r, 0));
        // Even after A's stall inspection has already completed and rejected A, B's held cleanup MUST keep runKeyStage pending!
        expect(settled).toBe(false);
        releaseBCleanup();

        const outcome = await stagePromise;
        expect(bCleanupFinished).toBe(true);
        expect(outcome.ok).toBe(false);
        if (outcome.ok) throw new Error("expected rejection");
        expect(outcome.err).toBeInstanceOf(ThreadStalledError);
        const tsErr = outcome.err as ThreadStalledError;
        expect(tsErr.stopReason).toBe("stalled_on_approval");
        expect(fake.launchedThreads).toHaveLength(2);
        expect(fake.projects.size).toBe(1);
        const midState = replayJournal(env.runPaths.journalPath).state;
        const checkerStatuses = Object.values(midState.checkers)
          .map((c) => `${c.role}:${c.status}:cleaned=${String(Boolean(c.cleanedUp))}`)
          .sort();
        expect(checkerStatuses).toEqual([
          "key_writer_a:started:cleaned=false",
          "key_writer_b:completed:cleaned=true",
        ]);

        // Approve the stalled thread and resume -> zero extra launches, all projects cleaned up!
        fake.setThreadState(tsErr.threadId, { status: "completed", pendingRequestCount: 0 });
        const done = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(done.status).toBe("skipped_no_contract");
        expect(fake.launchedThreads).toHaveLength(2);
        expect(fake.projects.size).toBe(0);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 4. S1 permanent-failure cleanup: when writer A hits a permanent checker_failed error
    // while writer B is polling indefinitely, B's wait MUST be aborted AND B's non-failed temp project + checkout
    // MUST be cleaned up (never stranded!), while A's failed project is KEPT for inspection (Fix H).
    {
      const env = makeTempEnv("fix-c-permanent-failure-cleanup", "Update README prose only.\n");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: () => ({ status: "no_contract", oracle_command: null, rules: [], reason: "B sees docs only." }),
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        let sawBWait = false;
        let resolveBStarted!: () => void;
        const bStarted = new Promise<void>((resolve) => {
          resolveBStarted = resolve;
        });
        fake.injectFault("t3_thread_wait", {
          kind: "tool_error",
          message: "Permanent provider error on key_writer_a",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_a")),
        });
        fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 999,
          match: (_args, thread) => {
            if (thread?.title.includes("key_writer_b")) {
              if (!sawBWait) {
                sawBWait = true;
                resolveBStarted();
              }
              return true;
            }
            return false;
          },
        });
        const gatedClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_thread_wait") {
              const thread = fake.launchedThreads.find((t) => t.threadId === args.threadId);
              if (thread?.title.includes("key_writer_a")) {
                await bStarted;
              }
            }
            return client.callTool<T>(name, args);
          },
        };
        await expect(
          runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: gatedClient,
            waitPollTimeoutMs: 25,
          }),
        ).rejects.toThrow(/Permanent provider error on key_writer_a/u);

        // Non-failed sibling B's project + checkout MUST be cleaned up and B's polling loop drained;
        // failed writer A's project + checkout MUST be preserved for inspection (Fix H).
        const callsAfterFail = fake.calls.length;
        await Bun.sleep(60);
        expect(fake.calls.length).toBe(callsAfterFail);
        expect(fake.createdProjects).toHaveLength(2);
        const projA = fake.createdProjects.find((p) => p.title.includes("key-writer-a"))!;
        const projB = fake.createdProjects.find((p) => p.title.includes("key-writer-b"))!;
        expect(typeof projA.workspaceRoot).toBe("string");
        expect(projA.workspaceRoot!.length).toBeGreaterThan(0);
        expect(typeof projB.workspaceRoot).toBe("string");
        expect(projB.workspaceRoot!.length).toBeGreaterThan(0);
        expect(fake.projects.size).toBe(1);
        expect(fake.deletedProjectIds).toEqual([projB.id]);
        expect(fake.projects.has(projA.id)).toBe(true);
        expect(fake.projects.has(projB.id)).toBe(false);
        expect(existsSync(projA.workspaceRoot!)).toBe(true);
        expect(existsSync(projB.workspaceRoot!)).toBe(false);
        const stateAfterFail = replayJournal(env.runPaths.journalPath).state;
        expect(Object.values(stateAfterFail.checkers)).toHaveLength(2);
        const recA = Object.values(stateAfterFail.checkers).find((c) => c.role === "key_writer_a")!;
        const recB = Object.values(stateAfterFail.checkers).find((c) => c.role === "key_writer_b")!;
        expect(recA.status).toBe("failed");
        expect(recA.projectPreserved).toBe(true);
        expect(recA.cleanedUp).toBe(false);
        expect(recB.cleanedUp).toBe(true);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 5. S1 reverse ordering: writer A stalls on approval BEFORE writer B finishes permanent failure!
    // Post-settle reconciliation MUST clean up A's retained non-failed project & checkout while keeping B's failed project (Fix H).
    {
      const env = makeTempEnv("fix-c-stall-then-permanent-fail", "Update README prose only.\n");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: () => ({ status: "no_contract", oracle_command: null, rules: [], reason: "A sees docs only." }),
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        let resolveBWaitThrew!: () => void;
        const bWaitThrew = new Promise<void>((resolve) => {
          resolveBWaitThrew = resolve;
        });
        let resolveAStallSettled!: () => void;
        const aStallSettled = new Promise<void>((resolve) => {
          resolveAStallSettled = resolve;
        });
        const eventOrder: string[] = [];

        fake.injectFault("t3_thread_wait", {
          kind: "stalled_on_approval",
          pendingRequestCount: 1,
          threadStatus: "running",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_a")),
        });
        fake.injectFault("t3_thread_wait", {
          kind: "tool_error",
          message: "Permanent provider error on key_writer_b",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_b")),
        });

        // Order events deterministically:
        // 1) B's t3_thread_wait fails immediately with tool_error, entering B's post-error diagnostic read.
        // 2) Hold B's post-error diagnostic read (t3_thread_read) until A's approval stall has ALREADY settled!
        // 3) Release B's diagnostic read -> B journals checker_failed & rejects AFTER A settled -> pair throws B's error, cleans up A, preserves B!
        const orderedClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            const thread = fake.launchedThreads.find((t) => t.threadId === args.threadId);
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
              await bWaitThrew;
            }
            if (name === "t3_thread_read" && thread?.title.includes("key_writer_b")) {
              await aStallSettled;
              eventOrder.push("b_post_error_diag");
            }
            try {
              const res = await client.callTool<T>(name, args);
              if (name === "t3_thread_read" && args.view === "messages" && thread?.title.includes("key_writer_a")) {
                // Release B only on the next macrotask after A's stall inspection returns so A's ThreadStalledError settles first.
                setTimeout(() => {
                  eventOrder.push("a_stall_settled");
                  resolveAStallSettled();
                }, 10);
              }
              return res;
            } catch (err) {
              if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) {
                resolveBWaitThrew();
              }
              throw err;
            }
          },
        };

        await expect(
          runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: orderedClient,
            waitPollTimeoutMs: 25,
          }),
        ).rejects.toThrow(/Permanent provider error on key_writer_b/u);

        expect(eventOrder[0]).toBe("a_stall_settled");
        expect(eventOrder[1]).toBe("b_post_error_diag");
        // Non-failed A's initially retained concrete workspace & project MUST be cleaned up; failed B's preserved (Fix H).
        expect(fake.createdProjects).toHaveLength(2);
        const projA = fake.createdProjects.find((p) => p.title.includes("key-writer-a"))!;
        const projB = fake.createdProjects.find((p) => p.title.includes("key-writer-b"))!;
        expect(fake.projects.size).toBe(1);
        expect(fake.deletedProjectIds).toEqual([projA.id]);
        expect(fake.projects.has(projA.id)).toBe(false);
        expect(fake.projects.has(projB.id)).toBe(true);
        expect(typeof projA.workspaceRoot).toBe("string");
        expect(projA.workspaceRoot!.length).toBeGreaterThan(0);
        expect(existsSync(projA.workspaceRoot!)).toBe(false);
        expect(typeof projB.workspaceRoot).toBe("string");
        expect(projB.workspaceRoot!.length).toBeGreaterThan(0);
        expect(existsSync(projB.workspaceRoot!)).toBe(true);
        const stateAfterFail = replayJournal(env.runPaths.journalPath).state;
        expect(Object.values(stateAfterFail.checkers)).toHaveLength(2);
        const recA = Object.values(stateAfterFail.checkers).find((c) => c.role === "key_writer_a")!;
        const recB = Object.values(stateAfterFail.checkers).find((c) => c.role === "key_writer_b")!;
        expect(recA.cleanedUp).toBe(true);
        expect(recB.status).toBe("failed");
        expect(recB.projectPreserved).toBe(true);
        expect(recB.cleanedUp).toBe(false);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 6. S1 lost project-create reply + S5 TokenExpiredError vs permanent checker_failed:
    // (a) When A's t3_project_create commits on server then drops reply (prepared with no projectId) while B records checker_failed,
    // reconciliation looks up A's non-failed project by workspaceRoot and deletes A's project+checkout while keeping failed B's project (Fix H).
    {
      const env = makeTempEnv("fix-c-lost-create-reconcile", "Update README prose only.\n");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: () => ({ status: "no_contract", oracle_command: null, rules: [], reason: "A sees docs only." }),
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        let resolveBWaitDone!: () => void;
        const bWaitDone = new Promise<void>((resolve) => {
          resolveBWaitDone = resolve;
        });
        fake.injectFault("t3_project_create", {
          kind: "drop_after_create",
          status: 502,
          match: (args) => String(args.title ?? "").includes("key-writer-a"),
        });
        fake.injectFault("t3_thread_wait", {
          kind: "tool_error",
          message: "Permanent provider error on key_writer_b",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_b")),
        });
        const orderedClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            const thread = fake.launchedThreads.find((t) => t.threadId === args.threadId);
            if (name === "t3_project_create" && String(args.title ?? "").includes("key-writer-a")) {
              await bWaitDone;
            }
            try {
              return await client.callTool<T>(name, args);
            } finally {
              if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) {
                resolveBWaitDone();
              }
            }
          },
        };
        await expect(
          runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: orderedClient,
            waitPollTimeoutMs: 25,
          }),
        ).rejects.toThrow(/Permanent provider error on key_writer_b/u);
        expect(fake.createdProjects).toHaveLength(2);
        const projA = fake.createdProjects.find((p) => p.title.includes("key-writer-a"))!;
        const projB = fake.createdProjects.find((p) => p.title.includes("key-writer-b"))!;
        expect(fake.projects.size).toBe(1);
        expect(fake.deletedProjectIds).toEqual([projA.id]);
        expect(fake.projects.has(projA.id)).toBe(false);
        expect(fake.projects.has(projB.id)).toBe(true);
        expect(typeof projA.workspaceRoot).toBe("string");
        expect(projA.workspaceRoot!.length).toBeGreaterThan(0);
        expect(existsSync(projA.workspaceRoot!)).toBe(false);
        expect(typeof projB.workspaceRoot).toBe("string");
        expect(projB.workspaceRoot!.length).toBeGreaterThan(0);
        expect(existsSync(projB.workspaceRoot!)).toBe(true);
        const stateAfterFail = replayJournal(env.runPaths.journalPath).state;
        const recA = Object.values(stateAfterFail.checkers).find((c) => c.role === "key_writer_a")!;
        const recB = Object.values(stateAfterFail.checkers).find((c) => c.role === "key_writer_b")!;
        expect(recA.cleanedUp).toBe(true);
        expect(recB.status).toBe("failed");
        expect(recB.projectPreserved).toBe(true);
        expect(recB.cleanedUp).toBe(false);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // (b) S5: When the shared token expires while writer B fails permanently with checker_failed:
    // - The pair MUST throw B's permanent failure (NOT TokenExpiredError),
    // - Deferred project cleanup for non-failed sibling A blocked by the expired token MUST be visible in the journal (cleanupDeferredError + warning),
    // - Re-running runKeyStage after reauthentication MUST drain and delete non-failed A's orphaned project while keeping failed B's preserved project!
    {
      const env = makeTempEnv("fix-c-token-vs-perm-fail", "Update README prose only.\n");
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: () => ({ status: "no_contract", oracle_command: null, rules: [], reason: "A sees docs only." }),
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        let tokenExpired = false;
        let resolveBStarted!: () => void;
        const bStarted = new Promise<void>((resolve) => {
          resolveBStarted = resolve;
        });
        let resolveATokenFailed!: () => void;
        const aTokenFailed = new Promise<void>((resolve) => {
          resolveATokenFailed = resolve;
        });
        let resolveBFailed!: () => void;
        const bFailed = new Promise<void>((resolve) => {
          resolveBFailed = resolve;
        });
        fake.injectFault("t3_thread_wait", {
          kind: "tool_error",
          message: "Permanent provider error on key_writer_b",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_b")),
        });
        const { TokenExpiredError } = await import("./t3.ts");
        const tokenClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            const thread = fake.launchedThreads.find((t) => t.threadId === args.threadId);
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
              await bStarted;
              tokenExpired = true;
              resolveATokenFailed();
              await bFailed;
              throw new TokenExpiredError("token expired during A wait", { rpcName: "t3_thread_wait" });
            }
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) {
              resolveBStarted();
              await aTokenFailed;
              try {
                return await client.callTool<T>(name, args);
              } finally {
                resolveBFailed();
              }
            }
            if (tokenExpired && (name === "t3_project_delete" || name === "t3_project_list")) {
              throw new TokenExpiredError("token expired during cleanup", { rpcName: name });
            }
            return client.callTool<T>(name, args);
          },
        };
        let caught: unknown;
        try {
          await runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: tokenClient,
            waitPollTimeoutMs: 25,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).not.toBeInstanceOf(TokenExpiredError);
        const originalWriterBError = (caught as Error).message;
        expect(originalWriterBError).toMatch(/Permanent provider error on key_writer_b/u);
        const writerBCid = `fullsend:${env.runPaths.runId}:key:key_writer_b:${env.repo.baseSha}`;
        const expectedRetryError = `Checker '${writerBCid}' already failed (${originalWriterBError}); start a new attempt with a fresh clientRequestId.`;
        // Both projects remain registered while token is expired; A has deferred cleanup recorded, B is preserved for inspection!
        expect(fake.projects.size).toBe(2);
        const midState = replayJournal(env.runPaths.journalPath).state;
        const deferredCheckers = Object.values(midState.checkers).filter((c) => Boolean(c.cleanupDeferredError));
        expect(deferredCheckers).toHaveLength(1);
        expect(deferredCheckers[0]!.role).toBe("key_writer_a");
        expect(midState.warnings.filter((w) => w.includes("Deferred checker cleanup"))).toHaveLength(1);

        // If project deletion fails again during a retry (transient cleanup outage), the recorded permanent failure MUST
        // stay primary (never obscured by the cleanup error) while keeping the deferred-cleanup warning visible.
        const failingDeleteClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_project_delete") {
              throw new Error("Cleanup service temporarily unavailable");
            }
            return client.callTool<T>(name, args);
          },
        };
        let outageRetryErr: unknown;
        try {
          await runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: failingDeleteClient,
            waitPollTimeoutMs: 25,
          });
        } catch (err) {
          outageRetryErr = err;
        }
        expect((outageRetryErr as Error).message).toBe(expectedRetryError);
        const stillPending = replayJournal(env.runPaths.journalPath).state;
        expect(stillPending.warnings.filter((w) => w.includes("Deferred checker cleanup"))).toHaveLength(1);

        // After reauthentication & service recovery (working client), retrying runKeyStage drains A's deferred cleanup
        // and clears all deferred-cleanup warnings while keeping failed B's preserved project for inspection!
        let recoveredRetryErr: unknown;
        try {
          await runKeyStage({
            runId: env.runPaths.runId,
            runDir: env.runPaths.runDir,
            repoRoot: env.repoDir,
            baseSha: env.repo.baseSha,
            expectedRequestSha256: env.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
            waitPollTimeoutMs: 25,
          });
        } catch (err) {
          recoveredRetryErr = err;
        }
        expect((recoveredRetryErr as Error).message).toBe(expectedRetryError);
        expect(fake.projects.size).toBe(1);
        expect(fake.deletedProjectIds).toHaveLength(1);
        const afterReauth = replayJournal(env.runPaths.journalPath).state;
        expect(afterReauth.warnings.filter((w) => w.includes("Deferred checker cleanup"))).toHaveLength(0);
        const finalA = Object.values(afterReauth.checkers).find((c) => c.role === "key_writer_a")!;
        const finalB = Object.values(afterReauth.checkers).find((c) => c.role === "key_writer_b")!;
        expect(finalA.cleanedUp).toBe(true);
        expect(finalA.cleanupDeferredError).toBeUndefined();
        expect(finalB.status).toBe("failed");
        expect(finalB.projectPreserved).toBe(true);
        expect(finalB.cleanedUp).toBe(false);
        expect(finalB.cleanupDeferredError).toBeUndefined();
        expect(fake.projects.has(finalB.projectId!)).toBe(true);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }
  });

  test("Fix D S4: reattaching an aborted parallel key writer preserves its original wall budget while fresh attempt 2 gets a fresh budget", async () => {
    const { lock } = loadLockFile();
    const env = makeTempEnv("fix-d-s4-reattach-wall", "Update README prose only.\n");
    let nowMs = 1_000;
    const interruptTimes: number[] = [];
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const isA = String(args.title ?? "").includes("key_writer_a");
        return {
          status: "no_contract",
          oracle_command: null,
          rules: [],
          reason: isA ? "A sees docs only." : "B sees docs only.",
        };
      },
    });
    const rawClient = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
    try {
      await rawClient.initialize();
      let sawAWait = false;
      let resolveAWaiting!: () => void;
      const aWaiting = new Promise<void>((resolve) => {
        resolveAWaiting = resolve;
      });
      let aItems = 1;
      // Hold writer A polling (with incrementing itemCount so ONLY wall_timeout can trigger),
      // while writer B hits stalled_on_approval at t=1_040 -> aborts & retains A!
      fake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        remaining: 100,
        match: (_args, thread) => {
          if (thread?.title.includes("key_writer_a") && !thread.title.endsWith("-a2")) {
            if (!sawAWait) {
              sawAWait = true;
              resolveAWaiting();
            }
            return true;
          }
          return false;
        },
      });
      fake.injectFault("t3_thread_wait", {
        kind: "stalled_on_approval",
        pendingRequestCount: 1,
        threadStatus: "running",
        match: (_args, thread) => Boolean(thread?.title.includes("key_writer_b")),
      });
      const phase1Client: McpToolCaller = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          const tid = String(args.threadId ?? "");
          const thread = fake.launchedThreads.find((t) => t.threadId === tid);
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) {
            await aWaiting;
            nowMs = 1_040;
          }
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
            aItems += 1;
            fake.setThreadState(tid, { itemCount: aItems });
            nowMs += 20;
          }
          return rawClient.callTool<T>(name, args);
        },
      };
      let stallErr: unknown;
      try {
        await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: phase1Client,
          waitPollTimeoutMs: 20,
          noProgressTimeoutMs: 200,
          wallTimeoutMs: 120,
          now: () => nowMs,
          sleep: async (ms, signal) => {
            // Hold writer A's backoff sleep until writer B's stall aborts it via signal!
            await new Promise<void>((resolve) => {
              if (signal?.aborted) {
                resolve();
                return;
              }
              const timer = setTimeout(() => {
                nowMs += ms;
                resolve();
              }, 2_000);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
          },
        });
      } catch (err) {
        stallErr = err;
      }
      expect(stallErr).toBeInstanceOf(ThreadStalledError);
      const bThreadId = (stallErr as ThreadStalledError).threadId;
      const cidA1 = `fullsend:${env.runPaths.runId}:key:key_writer_a:${env.repo.baseSha}`;
      const midA = replayJournal(env.runPaths.journalPath).state.checkers[cidA1]!;
      expect(midA.status).toBe("started");
      expect(midA.waitStartedAtMs).toBe(1_000);

      // Advance clock to t=1_100 (only 20ms left of A's original 120ms wall budget ending at 1_120!).
      // Approve B and resume: A MUST reattach to its same thread, hit wall_timeout at EXACTLY t=1_120
      // (NOT 1_100 + 120 = 1_220!), interrupt attempt 1, and complete on fresh attempt 2!
      nowMs = 1_100;
      fake.setThreadState(bThreadId, { status: "completed", pendingRequestCount: 0 });
      let resolveBDone!: () => void;
      const bDone = new Promise<void>((resolve) => {
        resolveBDone = resolve;
      });
      const phase2Client: McpToolCaller = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          const tid = String(args.threadId ?? "");
          const thread = fake.launchedThreads.find((t) => t.threadId === tid);
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a") && !thread.title.endsWith("-a2")) {
            // Let B finish at t=1_100 (< 1_120) before A's final 20ms wait advances virtual clock to 1_120.
            await bDone;
            aItems += 1;
            fake.setThreadState(tid, { itemCount: aItems });
            nowMs += Number(args.timeoutMs ?? 20);
          }
          if (name === "t3_thread_interrupt") {
            interruptTimes.push(nowMs);
          }
          const res = await rawClient.callTool<T>(name, args);
          if (name === "t3_project_delete") {
            const pid = String(args.projectId ?? "");
            if (fake.launchedThreads.some((t) => t.projectId === pid && t.threadId === bThreadId)) {
              resolveBDone();
            }
          }
          return res;
        },
      };
      const done = await runKeyStage({
        runId: env.runPaths.runId,
        runDir: env.runPaths.runDir,
        repoRoot: env.repoDir,
        baseSha: env.repo.baseSha,
        expectedRequestSha256: env.requestSha256,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: phase2Client,
        waitPollTimeoutMs: 20,
        noProgressTimeoutMs: 200,
        wallTimeoutMs: 120,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      });
      expect(done.status).toBe("skipped_no_contract");
      // Writer A's original attempt-1 thread was interrupted at EXACTLY t=1_120 (1_000 + 120)!
      expect(interruptTimes).toEqual([1_120]);
      const finalState = replayJournal(env.runPaths.journalPath).state;
      expect(finalState.checkers[cidA1]?.status).toBe("capped");
      expect(finalState.checkers[cidA1]?.capKind).toBe("wall_timeout");
      expect(finalState.checkers[cidA1]?.capElapsedMs).toBe(120);
      expect(finalState.checkers[`${cidA1}:cap-retry-2`]?.status).toBe("completed");
      expect(fake.projects.size).toBe(0);

      // R2 #3 (S4 missing baseline): Early sibling abort BEFORE writer A ever polled leaves lastItemCount undefined.
      // On overdue reattach (now - lastProgressAt >= noProgressTimeoutMs, still < wallTimeoutMs), writer A
      // establishes its itemCount baseline instead of falsely declaring no_progress, while preserving wallDeadline!
      const env2 = makeTempEnv("fix-d-s4-missing-baseline");
      try {
        let now2 = 2_000;
        let resolveAStarted!: () => void;
        const aStarted = new Promise<void>((resolve) => {
          resolveAStarted = resolve;
        });
        fake.clearFaults();
        fake.injectFault("t3_thread_wait", {
          kind: "stalled_on_approval",
          pendingRequestCount: 1,
          threadStatus: "running",
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_b") && !thread.title.includes(env.runPaths.runId)),
        });
        const earlyAbortClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            const tid = String(args.threadId ?? "");
            const thread = fake.launchedThreads.find((t) => t.threadId === tid);
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
              resolveAStarted();
              // Hold A's VERY FIRST wait in flight until B's stall aborts it (zero t3_thread_read polls -> no baseline!).
              return new Promise<T>(() => {});
            }
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) {
              await aStarted;
            }
            return rawClient.callTool<T>(name, args);
          },
        };
        let earlyStall: unknown;
        try {
          await runKeyStage({
            runId: env2.runPaths.runId,
            runDir: env2.runPaths.runDir,
            repoRoot: env2.repoDir,
            baseSha: env2.repo.baseSha,
            expectedRequestSha256: env2.requestSha256,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: earlyAbortClient,
            waitPollTimeoutMs: 20,
            noProgressTimeoutMs: 60,
            wallTimeoutMs: 200,
            now: () => now2,
          });
        } catch (err) {
          earlyStall = err;
        }
        expect(earlyStall).toBeInstanceOf(ThreadStalledError);
        const cidAEarly = `fullsend:${env2.runPaths.runId}:key:key_writer_a:${env2.repo.baseSha}`;
        const midEarly = replayJournal(env2.runPaths.journalPath).state.checkers[cidAEarly]!;
        expect(midEarly.status).toBe("started");
        expect(midEarly.lastItemCount).toBeUndefined();
        // Advance past noProgressTimeoutMs (2_080 >= 2_000 + 60) while still inside wallTimeoutMs (2_200),
        // simulate A still running with items produced while paused, and approve B -> A establishes baseline,
        // does NOT declare false no_progress, and completes cleanly!
        now2 = 2_080;
        fake.setThreadState(midEarly.threadId!, { status: "running", itemCount: 4 });
        fake.setThreadState((earlyStall as ThreadStalledError).threadId, { status: "completed", pendingRequestCount: 0 });
        fake.clearFaults();
        // Capture writer A's VERY FIRST resumed wait BEFORE forwarding it to prove reattach
        // targeted A's original thread (never a replacement thread) and ALREADY persisted baseline=4!
        let firstResumedWaitA: { threadId: string; baselineItemCount: number | undefined } | undefined;
        const resumedInspectClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            const tid = String(args.threadId ?? "");
            const thread = fake.launchedThreads.find((t) => t.threadId === tid);
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a") && !firstResumedWaitA) {
              firstResumedWaitA = {
                threadId: tid,
                baselineItemCount: replayJournal(env2.runPaths.journalPath).state.checkers[cidAEarly]?.lastItemCount,
              };
            }
            return rawClient.callTool<T>(name, args);
          },
        };
        fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 1,
          match: (_args, thread) => {
            if (thread?.threadId === midEarly.threadId) {
              // On next poll after this slice, A completes!
              fake.setThreadState(midEarly.threadId!, { status: "completed", itemCount: 5 });
              return true;
            }
            return false;
          },
        });
        const done2 = await runKeyStage({
          runId: env2.runPaths.runId,
          runDir: env2.runPaths.runDir,
          repoRoot: env2.repoDir,
          baseSha: env2.repo.baseSha,
          expectedRequestSha256: env2.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: resumedInspectClient,
          waitPollTimeoutMs: 20,
          noProgressTimeoutMs: 60,
          wallTimeoutMs: 200,
          now: () => now2,
        });
        expect(firstResumedWaitA).toEqual({
          threadId: midEarly.threadId!,
          baselineItemCount: 4,
        });
        expect(done2.status).toBe("skipped_no_contract");
        expect(replayJournal(env2.runPaths.journalPath).state.checkers[cidAEarly]?.status).toBe("completed");
      } finally {
        env2.cleanup();
      }
    } finally {
      await rawClient.close();
      fake.stop();
      env.cleanup();
    }
  });

  test("Fix I (Item 5): canonicalJsonAscii & computeOracleDisagreementId match Python keytool.py exactly", () => {
    const sample = {
      modelA: "gpt-6.2-sol",
      modelB: "claude-opus-4-6",
      layer: "unit",
      input: { z: [true, false, null, 1, "café 😀"], a: { nested: "ok" } },
      ruleA: "R1",
      expectedA: { total: 10, note: "αβγ" },
      ruleB: "R1",
      expectedB: { total: 12, note: "δ" },
    };
    const tsCanon = canonicalJsonAscii(sample.input);
    const tsId = computeOracleDisagreementId(sample);
    const pyScript = [
      "import hashlib, json, sys",
      "def canon(obj): return json.dumps(obj, sort_keys=True, separators=(',', ':'))",
      "s = json.loads(sys.stdin.read())",
      "inp_c = canon(s['input'])",
      "payload = [s['modelA'], s['modelB'], s['layer'], inp_c, s['ruleA'], canon(s['expectedA']), s['ruleB'], canon(s['expectedB'])]",
      "did = 'D-' + hashlib.sha256(canon(payload).encode()).hexdigest()[:10]",
      "print(json.dumps({'canon': inp_c, 'id': did}))",
    ].join("\n");
    const proc = Bun.spawnSync(["python3", "-c", pyScript], {
      stdin: Buffer.from(JSON.stringify(sample), "utf8"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const pyOut = JSON.parse(proc.stdout.toString("utf8")) as { canon: string; id: string };
    expect(tsCanon).toBe(pyOut.canon);
    expect(tsId).toBe(pyOut.id);
    expect(tsId).toMatch(/^D-[0-9a-f]{10}$/u);
  });

  test("Fix I (Item 5): Phase 4b protocol validation runs 1 isolated author repair and stops as key_oracle_protocol_failed on repeat failure", async () => {
    const lock = loadLockFile().lock;
    const specOutput = {
      status: "contract" as const,
      oracle_command: null,
      grade_mode: "oracle-grade" as const,
      entry_point: {
        kind: "function" as const,
        name: "double_val",
        signature: "double_val(x: int) -> int",
        input_schema: '{"x": int}',
        output_schema: "int",
      },
      rules: ["R1"],
      public_fixtures: [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 3 }) }],
      base_runner: null,
      reason: "Deterministic numeric contract.",
    };
    const validOracle = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x'] * 2} for c in cases]}))",
    ].join("\n");
    const validGen = [
      "import argparse, hashlib, json",
      "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); a = ap.parse_args()",
      "n = int(hashlib.sha256(a.seed.encode()).hexdigest()[:4], 16) % 20 + 1",
      "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': n}}]}))",
    ].join("\n");
    const brokenOracle = "import sys\nprint('NOT_VALID_JSON_PROTOCOL_BROKEN_MARKER_A')\n";
    const peerSecretSentinel = "PEER_B_SECRET_SENTINEL_999";
    const validOracleWithSentinel = `# ${peerSecretSentinel}\n${validOracle}`;

    // 1. Author A fails protocol once -> ONLY Author A gets 1 isolated repair (no peer code/output) -> locks cleanly!
    {
      const env = makeTempEnv("fix-i-protocol-repair-ok", "Double input x.\n");
      let aOracleCalls = 0;
      let bOracleCalls = 0;
      const aPrompts: string[] = [];
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (msg.includes("Phase 4b: Executable Oracle")) {
            if (title.includes("key_writer_a")) {
              aOracleCalls += 1;
              aPrompts.push(msg);
              return {
                language: "python3",
                oracle_source: aOracleCalls === 1 ? brokenOracle : validOracle,
                input_gen_source: validGen,
                reason: aOracleCalls === 1 ? "initial broken" : "repaired protocol",
              };
            }
            bOracleCalls += 1;
            return {
              language: "python3",
              oracle_source: validOracleWithSentinel,
              input_gen_source: validGen,
              reason: "valid B",
            };
          }
          return specOutput;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          oracleCrossCheckSeeds: 2,
        });
        expect(res.status).toBe("contract_required");
        expect(aOracleCalls).toBe(2); // initial + 1 protocol repair
        expect(bOracleCalls).toBe(1); // B was healthy, never re-run
        expect(aPrompts[1]).toContain("Protocol Validation Failure");
        expect(aPrompts[1]).toContain("NOT_VALID_JSON_PROTOCOL_BROKEN_MARKER_A");
        expect(aPrompts[1]).not.toContain(peerSecretSentinel);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 2. Author A fails protocol on BOTH initial and 1 repair -> returns key_oracle_protocol_failed (never throws!)
    {
      const env = makeTempEnv("fix-i-protocol-repair-fail", "Double input x.\n");
      let aOracleCalls = 0;
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (msg.includes("Phase 4b: Executable Oracle")) {
            if (title.includes("key_writer_a")) {
              aOracleCalls += 1;
              return {
                language: "python3",
                oracle_source: brokenOracle,
                input_gen_source: validGen,
                reason: "still broken",
              };
            }
            return {
              language: "python3",
              oracle_source: validOracle,
              input_gen_source: validGen,
              reason: "valid B",
            };
          }
          return specOutput;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          oracleCrossCheckSeeds: 2,
        });
        expect(res.status).toBe("key_oracle_protocol_failed");
        if (res.status !== "key_oracle_protocol_failed") throw new Error("expected key_oracle_protocol_failed");
        expect(res.reason).toContain("NOT_VALID_JSON_PROTOCOL_BROKEN_MARKER_A");
        expect(aOracleCalls).toBe(2);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }
  });

  test("Fix I (Item 5): Phase 4b seeded cross-check runs 1 isolated author repair then per-case third-family arbiter (pick_a/pick_b -> resolutions.json; ambiguous -> stop)", async () => {
    const lock = loadLockFile().lock;
    const specOutput = {
      status: "contract" as const,
      oracle_command: null,
      grade_mode: "oracle-grade" as const,
      entry_point: {
        kind: "function" as const,
        name: "classify",
        signature: "classify(x: int) -> str",
        input_schema: '{"x": int}',
        output_schema: "str",
      },
      rules: ["R1"],
      // Public fixture has x=1 where BOTH oracles agree ("small")!
      public_fixtures: [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 1 }) }],
      base_runner: null,
      reason: "Deterministic classifier contract.",
    };
    // Seeded generator produces x=10 where oracle_a returns "A_SEEDED_OUT" and oracle_b returns "B_SEEDED_OUT"
    const seededGen = [
      "import argparse, json",
      "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
      "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 10}}]}))",
    ].join("\n");
    const oracleAInitial = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 'small' if c['input']['x'] < 5 else 'A_SEEDED_OUT'} for c in cases]}))",
    ].join("\n");
    const oracleBInitial = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 'small' if c['input']['x'] < 5 else 'B_SEEDED_OUT'} for c in cases]}))",
    ].join("\n");
    const oracleAgreed = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 'small' if c['input']['x'] < 5 else 'A_SEEDED_OUT'} for c in cases]}))",
    ].join("\n");

    // 1. Disagreement on seeded draw -> 1 isolated repair fixes it -> locks cleanly with ZERO arbiter calls!
    {
      const env = makeTempEnv("fix-i-seeded-repair-resolves", "Classify x.\n");
      let aCalls = 0;
      let bCalls = 0;
      let arbiterCalls = 0;
      let repairPromptA = "";
      let repairPromptB = "";
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("arbiter")) {
            arbiterCalls += 1;
            throw new Error("arbiter should not be invoked when author repair resolves all disagreements");
          }
          if (msg.includes("Independent Oracle Cross-Check Repair")) {
            if (title.includes("key_writer_a")) {
              aCalls += 1;
              repairPromptA = msg;
              return { language: "python3", oracle_source: oracleAgreed, input_gen_source: seededGen, reason: "kept A" };
            }
            bCalls += 1;
            repairPromptB = msg;
            return { language: "python3", oracle_source: oracleAgreed, input_gen_source: seededGen, reason: "fixed B" };
          }
          if (msg.includes("Phase 4b: Executable Oracle")) {
            if (title.includes("key_writer_a")) {
              aCalls += 1;
              return { language: "python3", oracle_source: oracleAInitial, input_gen_source: seededGen, reason: "init A" };
            }
            bCalls += 1;
            return { language: "python3", oracle_source: oracleBInitial, input_gen_source: seededGen, reason: "init B" };
          }
          return specOutput;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          oracleCrossCheckSeeds: 2,
        });
        expect(res.status).toBe("contract_required");
        expect(aCalls).toBe(2);
        expect(bCalls).toBe(2);
        expect(arbiterCalls).toBe(0);
        // Strict isolation: A sees ONLY A_SEEDED_OUT (never B_SEEDED_OUT); B sees ONLY B_SEEDED_OUT (never A_SEEDED_OUT)!
        expect(repairPromptA).toContain("A_SEEDED_OUT");
        expect(repairPromptA).not.toContain("B_SEEDED_OUT");
        expect(repairPromptB).toContain("B_SEEDED_OUT");
        expect(repairPromptB).not.toContain("A_SEEDED_OUT");
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 2. Disagreement persists after 1 repair -> third-family arbiter rules pick_a -> writes 0600 resolutions.json & locks!
    {
      const env = makeTempEnv("fix-i-seeded-arbiter-pick", "Classify x.\n");
      const expectedDid = computeOracleDisagreementId({
        modelA: lock.roles.key_writer_a.model,
        modelB: lock.roles.key_writer_b.model,
        layer: "unit",
        input: { x: 10 },
        ruleA: "R1",
        expectedA: "A_SEEDED_OUT",
        ruleB: "R1",
        expectedB: "B_SEEDED_OUT",
      });
      let arbiterPrompt = "";
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("arbiter")) {
            arbiterPrompt = msg;
            return {
              rulings: [{ id: expectedDid, choice: "pick_a", reason: "Oracle A matches verbatim request." }],
              summary: "Picked A for x=10.",
            };
          }
          if (msg.includes("Phase 4b: Executable Oracle")) {
            if (title.includes("key_writer_a")) {
              return { language: "python3", oracle_source: oracleAInitial, input_gen_source: seededGen, reason: "A" };
            }
            return { language: "python3", oracle_source: oracleBInitial, input_gen_source: seededGen, reason: "B" };
          }
          return specOutput;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          oracleCrossCheckSeeds: 2,
        });
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(arbiterPrompt).toContain(expectedDid);
        expect(arbiterPrompt).toContain("A_SEEDED_OUT");
        expect(arbiterPrompt).toContain("B_SEEDED_OUT");
        expect(res.lockedSpec?.resolutionsPath).toBe(join(env.runPaths.runDir, "oracles", "resolutions.json"));
        expect(statSync(res.lockedSpec!.resolutionsPath!).mode & 0o777).toBe(0o600);
        expect(res.lockedSpec?.oracleResolutions).toEqual({ [expectedDid]: "A" });
        expect(JSON.parse(readFileSync(res.lockedSpec!.resolutionsPath!, "utf8"))).toEqual({ [expectedDid]: "A" });
        const replayed = replayJournal(env.runPaths.journalPath).state;
        expect(replayed.oracleDisagreementResolutions).toEqual({ [expectedDid]: "A" });
        expect(
          parseJournalFile(env.runPaths.journalPath).entries.some((e) => e.type === "oracle_disagreements_resolved"),
        ).toBe(true);
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 3. Disagreement persists and third-family arbiter rules ambiguous -> returns key_oracle_ambiguous!
    {
      const env = makeTempEnv("fix-i-seeded-arbiter-ambiguous", "Classify x.\n");
      const expectedDid = computeOracleDisagreementId({
        modelA: lock.roles.key_writer_a.model,
        modelB: lock.roles.key_writer_b.model,
        layer: "unit",
        input: { x: 10 },
        ruleA: "R1",
        expectedA: "A_SEEDED_OUT",
        ruleB: "R1",
        expectedB: "B_SEEDED_OUT",
      });
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("arbiter")) {
            return {
              rulings: [{ id: expectedDid, choice: "ambiguous", reason: "Threshold for x=10 is unspecified." }],
              summary: "Ambiguous threshold.",
            };
          }
          if (msg.includes("Phase 4b: Executable Oracle")) {
            if (title.includes("key_writer_a")) {
              return { language: "python3", oracle_source: oracleAInitial, input_gen_source: seededGen, reason: "A" };
            }
            return { language: "python3", oracle_source: oracleBInitial, input_gen_source: seededGen, reason: "B" };
          }
          return specOutput;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          oracleCrossCheckSeeds: 2,
        });
        expect(res.status).toBe("key_oracle_ambiguous");
        if (res.status !== "key_oracle_ambiguous") throw new Error("expected key_oracle_ambiguous");
        expect(res.disagreementIds).toEqual([expectedDid]);
        expect(res.reason).toContain("Threshold for x=10 is unspecified");
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }
  }, 15_000);

  test("Fix I R2 (Sol F4/F5/F6/F7): per-author generator validation on seeded draws without peer leak, 1 vs 1.0 Python parity, and bounded timeout on stuck child", async () => {
    const lock = loadLockFile().lock;
    const specOutput = {
      status: "contract" as const,
      oracle_command: null,
      grade_mode: "oracle-grade" as const,
      entry_point: {
        kind: "function" as const,
        name: "num_kind",
        signature: "num_kind(x: number) -> number",
        input_schema: '{"x": number}',
        output_schema: "number",
      },
      rules: ["R1"],
      public_fixtures: [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 2 }) }],
      base_runner: null,
      reason: "Numeric contract.",
    };

    // 1. Sol F4 & F5: gen_a fails ONLY on seeded draw (never smoke) with a secret marker, while gen_b returns empty [] on smoke.
    // BOTH fail individually and get 1 isolated repair; NEITHER sees the peer's marker; both succeed after repair!
    {
      const env = makeTempEnv("fix-i-r2-gen-isolation", "Return x.\n");
      const genASecret = "GEN_A_PRIVATE_STDERR_MARKER_777";
      const genAInitial = [
        "import argparse, json, sys",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); a = ap.parse_args()",
        "if not a.seed.startswith('smoke:'):",
        `    sys.stderr.write('${genASecret}\\n'); sys.exit(2)`,
        "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 2}}]}))",
      ].join("\n");
      const genBEmpty = [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        "print(json.dumps({'cases': []}))",
      ].join("\n");
      // Sol F6 + FB-4: generator emits x: 1.0 (A returns 1, B returns 1.0 -> MUST AGREE under FB-4 numeric parity)
      // AND x: 3.0 (A returns 1, B returns True -> MUST DISAGREE because bool != int in JSON / b-stack#70)!
      const validFloatGen = [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        "print('{\"cases\":[{\"layer\":\"unit\",\"rule\":\"R1\",\"input\":{\"x\":1.0}},{\"layer\":\"unit\",\"rule\":\"R1\",\"input\":{\"x\":3.0}}]}')",
      ].join("\n");
      const oracleInt = [
        "import json, sys",
        "cases = json.loads(sys.stdin.read())['cases']",
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 1 if c['input']['x'] in (1, 3) else 2} for c in cases]}))",
      ].join("\n");
      const oracleFloat = [
        "import json, sys",
        "cases = json.loads(sys.stdin.read())['cases']",
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 1.0 if c['input']['x'] == 1 else (True if c['input']['x'] == 3 else 2)} for c in cases]}))",
      ].join("\n");

      // Compute Python exact disagreement ID for input {"x":3.0}, expected_a=1 (int), expected_b=True (bool);
      // 1 vs 1.0 on {"x":1.0} must produce ZERO disagreement!
      const pyIdProc = Bun.spawnSync(
        [
          "python3",
          "-c",
          [
            "import hashlib, json, sys",
            "def canon(o): return json.dumps(o, sort_keys=True, separators=(',', ':'))",
            `ma, mb = ${JSON.stringify(lock.roles.key_writer_a.model)}, ${JSON.stringify(lock.roles.key_writer_b.model)}`,
            "inp = json.loads('{\"x\":3.0}')",
            "p = [ma, mb, 'unit', canon(inp), 'R1', canon(1), 'R1', canon(True)]",
            "print('D-' + hashlib.sha256(canon(p).encode()).hexdigest()[:10])",
          ].join("\n"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(pyIdProc.exitCode).toBe(0);
      const expectedBoolDid = pyIdProc.stdout.toString("utf8").trim();

      let repairPromptA = "";
      let repairPromptB = "";
      let arbiterPromptFloat = "";
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("arbiter")) {
            arbiterPromptFloat = msg;
            return {
              rulings: [{ id: expectedBoolDid, choice: "pick_b", reason: "Boolean true required for x=3.0." }],
              summary: "Picked bool true.",
            };
          }
          if (msg.includes("Protocol Validation Failure")) {
            if (title.includes("key_writer_a")) {
              repairPromptA = msg;
              return { language: "python3", oracle_source: oracleInt, input_gen_source: validFloatGen, reason: "fixed gen A" };
            }
            repairPromptB = msg;
            return { language: "python3", oracle_source: oracleFloat, input_gen_source: validFloatGen, reason: "fixed gen B" };
          }
          if (msg.includes("Independent Oracle Cross-Check Repair")) {
            if (title.includes("key_writer_a")) {
              return { language: "python3", oracle_source: oracleInt, input_gen_source: validFloatGen, reason: "A keeps int" };
            }
            return { language: "python3", oracle_source: oracleFloat, input_gen_source: validFloatGen, reason: "B keeps bool" };
          }
          if (msg.includes("Phase 4b: Executable Oracle")) {
            if (title.includes("key_writer_a")) {
              return { language: "python3", oracle_source: oracleInt, input_gen_source: genAInitial, reason: "init A" };
            }
            return { language: "python3", oracle_source: oracleFloat, input_gen_source: genBEmpty, reason: "init B" };
          }
          return specOutput;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          oracleCrossCheckSeeds: 1,
        });
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        // Sol F4: A saw its own error; B saw its empty-cases error and NEVER saw A's stderr!
        expect(repairPromptA).toContain(genASecret);
        expect(repairPromptB).toContain("returned zero cases");
        expect(repairPromptB).not.toContain(genASecret);
        // FB-4 + Sol F6: 1 vs 1.0 agreed (NOT sent to arbiter), while 1 vs true disagreed with exact keytool.py ID
        // AND preserved distinct `1` vs `true` + `{"x":3.0}` JSON literals verbatim in the arbiter prompt!
        expect(arbiterPromptFloat).toContain(expectedBoolDid);
        expect(arbiterPromptFloat).toContain('"expected_a": 1,');
        expect(arbiterPromptFloat).toMatch(/"expected_b": true(?=\r?\n\s*\})/u);
        expect(arbiterPromptFloat).toContain('"input": {"x":3.0}');
        expect(arbiterPromptFloat).not.toContain('"input": {"x":1.0}');
        expect(res.lockedSpec?.oracleResolutions).toEqual({ [expectedBoolDid]: "B" });
        expect(statSync(res.lockedSpec!.resolutionsPath!).mode & 0o777).toBe(0o600);

        // DT-2: verify runSubprocessWithTimeout pins deterministic Python/TZ env vars even when caller overrides differ.
        const { runSubprocessWithTimeout } = await import("./grader.ts");
        const envProbe = await runSubprocessWithTimeout({
          argv: [
            "python3",
            "-c",
            "import json, os; print(json.dumps({k: os.environ.get(k) for k in ['PYTHONHASHSEED','TZ','PYTHONUTF8','PYTHONDONTWRITEBYTECODE']}))",
          ],
          env: { PYTHONHASHSEED: "random", TZ: "America/New_York", PYTHONUTF8: "0" },
        });
        expect(envProbe.exitCode).toBe(0);
        expect(JSON.parse(envProbe.stdout)).toEqual({
          PYTHONHASHSEED: "0",
          TZ: "UTC",
          PYTHONUTF8: "1",
          PYTHONDONTWRITEBYTECODE: "1",
        });
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 2. Sol R2 #4 & R3 #4: A's repair must NOT consume B's repair turn, including when a shared post-dedup coverage failure hits after A already repaired!
    {
      const env = makeTempEnv("fix-i-r2-per-author-repair-budget", "Return x.\n");
      const twoRuleSpec = {
        ...specOutput,
        rules: ["R1", "R2"],
        public_fixtures: [
          { layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 1 }) },
          { layer: "unit", rule: "R2", input_json: JSON.stringify({ x: 2 }) },
        ],
      };
      const genABad = "import sys\nsys.stderr.write('genA broke\\n'); sys.exit(2)\n";
      // After A repairs, A emits x=9 for R1 and x=10 for R1 — colliding with B's ONLY R2 case (x=9) so post-dedup drops R2!
      const genACollide = [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 9}}]}))",
      ].join("\n");
      const genBInitial = [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R2', 'input': {'x': 9}}]}))",
      ].join("\n");
      const genBRepaired = [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R2', 'input': {'x': 12}}]}))",
      ].join("\n");
      const oracleOk = [
        "import json, sys",
        "cases = json.loads(sys.stdin.read())['cases']",
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x']} for c in cases]}))",
      ].join("\n");
      let repairedA = 0;
      let repairedB = 0;
      const repairOrder: string[] = [];
      const repairPromptsB: string[] = [];
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (msg.includes("Protocol Validation Failure")) {
            if (title.includes("key_writer_a")) {
              repairedA += 1;
              repairOrder.push("A");
              return { language: "python3", oracle_source: oracleOk, input_gen_source: genACollide, reason: "fixed A gen" };
            }
            repairedB += 1;
            repairOrder.push("B");
            repairPromptsB.push(msg);
            return { language: "python3", oracle_source: oracleOk, input_gen_source: genBRepaired, reason: "resolved collision in B gen" };
          }
          if (msg.includes("Phase 4b: Executable Oracle")) {
            if (title.includes("key_writer_a")) {
              return { language: "python3", oracle_source: oracleOk, input_gen_source: genABad, reason: "init A" };
            }
            return { language: "python3", oracle_source: oracleOk, input_gen_source: genBInitial, reason: "init B" };
          }
          return twoRuleSpec;
        },
      });
      const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
      try {
        await client.initialize();
        const res = await runKeyStage({
          runId: env.runPaths.runId,
          runDir: env.runPaths.runDir,
          repoRoot: env.repoDir,
          baseSha: env.repo.baseSha,
          expectedRequestSha256: env.requestSha256,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          oracleCrossCheckSeeds: 1,
        });
        expect(res.status).toBe("contract_required");
        expect(repairedA).toBe(1);
        expect(repairedB).toBe(1);
        expect(repairOrder).toEqual(["A", "B"]);
        expect(repairPromptsB[0]).toContain("missed locked rule(s) after deduplication: R2");
      } finally {
        await client.close();
        fake.stop();
        env.cleanup();
      }
    }

    // 3. Sol R3 #3: Cross-draw dedup MUST preserve distinct (layer, rule, canonical input) triples across draws!
    {
      const draw1 = JSON.stringify([{ layer: "unit", rule: "R1", input: { x: 7 } }]);
      const draw2 = JSON.stringify([{ layer: "unit", rule: "R2", input: { x: 7 } }]);
      const merged = await mergeRawCasesWithPython({
        draws: [
          { seed: "s1", sources: [draw1], includeInMerged: true },
          { seed: "s2", sources: [draw2], includeInMerged: true },
        ],
        requiredRules: [],
      });
      expect(merged.ok).toBe(true);
      if (!merged.ok) throw new Error("expected ok");
      const mergedCases = JSON.parse(merged.casesJson) as Array<{ layer: string; rule: string; input: { x: number } }>;
      expect(mergedCases).toEqual([
        { layer: "unit", rule: "R1", input: { x: 7 } },
        { layer: "unit", rule: "R2", input: { x: 7 } },
      ]);
    }

    // 4. Sol F7, R2 #6 & R3 #5: Leader exits on SIGTERM while grandchild IGNORES SIGTERM -> process-group SIGKILL MUST still kill grandchild (ESRCH)!
    {
      const tmp = mkdtempSync(join(tmpdir(), "fix-i-stuck-gen-"));
      try {
        const stuckGen = join(tmp, "stuck.py");
        const grandchildPidFile = join(tmp, "grandchild.pid");
        writeFileSync(
          stuckGen,
          [
            "import subprocess, sys, time",
            `grandchild_code = "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); open(sys.argv[1], 'w').write(str(__import__('os').getpid())); time.sleep(30)"`,
            `subprocess.Popen([sys.executable, '-c', grandchild_code, ${JSON.stringify(grandchildPidFile)}])`,
            "time.sleep(30)",
          ].join("\n") + "\n",
          "utf8",
        );
        const t0 = Date.now();
        const res = await validateSingleInputGenerator("python3", stuckGen, "smoke:g0", 1, 350);
        const elapsed = Date.now() - t0;
        expect(res).toEqual({
          ok: false,
          reason: `Input generator (python3 ${stuckGen}) timed out after 350ms (seed=smoke:g0).`,
        });
        expect(elapsed).toBeLessThan(3_500);
        // Verify grandchild that ignored SIGTERM was killed by process-group SIGKILL (exact ESRCH)!
        const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
        expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
        let probeErr: NodeJS.ErrnoException | undefined;
        try {
          process.kill(grandchildPid, 0);
        } catch (err) {
          probeErr = err as NodeJS.ErrnoException;
        }
        expect(probeErr?.code).toBe("ESRCH");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }, 15_000);
});
