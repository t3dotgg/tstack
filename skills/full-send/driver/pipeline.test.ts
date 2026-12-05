import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assembleBrief } from "./brief.ts";
import {
  CHECKER_NO_OUTPUT_REPAIR_PROMPT,
  CheckerNoOutputError,
  CheckerRunawayError,
  runChecker,
} from "./checker.ts";
import { getRunStatus, initializeRun } from "./driver.ts";
import { DEFAULT_FAKE_CAPABILITIES, makeFakeBearerToken, startFakeT3Server } from "./fake_t3.ts";
import { KeytoolGrader } from "./grader.ts";
import type { FiledIssue, IssueFiler } from "./issue.ts";
import { parseJournalFile, replayJournal, type ArbiterRulingRecord, type JournalEventType } from "./journal.ts";
import { loadLockFile } from "./lock.ts";
import { assertValidFeatureBranch, defaultPushBranch, PipelineInvariantError, prepareDetachedResume, runPipeline, ShellGateRecorder } from "./pipeline.ts";
import {
  classifyGateRefusal,
  evaluateStatusCheckRollup,
  fetchOriginBaseBranch,
  GateMergeRunner,
  GhPrClient,
  GitHubApiError,
  MergeBaseFetchRequiredError,
  MergeBaseUpdateRequiredError,
  MergeChecksNotReadyError,
  MergeOwnerActionError,
  MergePrecheckRefusedError,
  OWNER_DECISION_SCOPE_NOTE,
  parseGateCheckJson,
  resolveEffectiveDiffBase,
  runIdPrMarker,
  type MergePrInput,
  type MergePrResult,
  type MergeRunner,
  type PrChecksSnapshot,
  type PrClient,
  type PullRequestInfo,
  type RepoChecksPolicy,
} from "./pr.ts";
import { buildRunReport, formatRunReportMarkdown, hashRunReport } from "./report.ts";
import {
  CHECKER_ROLES,
  computeOracleDisagreementId,
  getCheckerOutputSchema,
  type KeyWriterOutput,
  type ReviewerOutput,
  type RunnerDescriptor,
} from "./schemas.ts";
import {
  CheckerCapExceededError,
  classifyThreadInspectionIdleState,
  getFileModeOctal,
  McpClient,
  ThreadStalledError,
  TokenExpiredError,
  WaitAbortedError,
  waitWithStallDetection,
} from "./t3.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REAL_GATE_PATH = join(SCRIPT_DIR, "..", "scripts", "gate");

function runGit(args: ReadonlyArray<string>, cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "tstack-test"], dir);
  runGit(["config", "user.email", "test@example.invalid"], dir);
  runGit(["remote", "add", "origin", "https://github.com/BrettHamlin/tstack.git"], dir);
  writeFileSync(join(dir, "app.ts"), "export const answer = 41;\n");
  runGit(["add", "app.ts"], dir);
  runGit(["commit", "-m", "base"], dir);
  return runGit(["rev-parse", "HEAD"], dir);
}

function commitFile(dir: string, filename: string, content: string, message: string): string {
  writeFileSync(join(dir, filename), content);
  runGit(["add", filename], dir);
  runGit(["commit", "-m", message], dir);
  return runGit(["rev-parse", "HEAD"], dir);
}

function argValue(cmd: ReadonlyArray<string>, flag: string): string | undefined {
  const idx = cmd.indexOf(flag);
  if (idx === -1 || idx + 1 >= cmd.length) return undefined;
  return cmd[idx + 1];
}

class InMemoryIssueFiler implements IssueFiler {
  calls = 0;
  async fileRequestIssue(input: {
    readonly repo: string;
    readonly requestSha256: string;
  }): Promise<FiledIssue> {
    this.calls += 1;
    return {
      number: 70 + this.calls,
      url: `https://github.com/${input.repo}/issues/${70 + this.calls}`,
      createdAt: "2026-12-03T18:00:00Z",
      repo: input.repo,
      bodySha256: input.requestSha256,
    };
  }
}

class FakePrClient implements PrClient {
  createCalls = 0;
  updateCalls = 0;
  lastCreatedBody = "";
  lastUpdatedBody = "";
  currentHeadSha = "0".repeat(40);
  pr: PullRequestInfo | null = null;
  getChecksPolicy?: PrClient["getChecksPolicy"];
  checkResponder: (query: { repo: string; number: number; headSha: string }) => PrChecksSnapshot = ({ headSha }) => ({
    headSha,
    state: "green",
    checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
    failingChecks: [],
    summary: "All 1 check(s) green.",
  });

  async findExistingPr(query: { readonly runId?: string }): Promise<PullRequestInfo | null> {
    if (!this.pr || this.pr.state !== "OPEN") return null;
    if (query.runId && !this.lastCreatedBody.includes(runIdPrMarker(query.runId))) return null;
    return this.pr;
  }

  async createPr(input: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequestInfo> {
    this.createCalls += 1;
    this.lastCreatedBody = input.body;
    const headMatch = input.body.match(/\*\*Head Commit:\*\* `([0-9a-f]{40})`/u);
    const headSha = headMatch?.[1] ?? this.currentHeadSha;
    this.currentHeadSha = headSha;
    const num = 100 + this.createCalls;
    this.pr = {
      number: num,
      url: `https://github.com/${input.repo}/pull/${num}`,
      state: "OPEN",
      headSha,
    };
    return this.pr;
  }

  async updatePr(input: { readonly number: number; readonly body: string }): Promise<PullRequestInfo> {
    this.updateCalls += 1;
    this.lastUpdatedBody = input.body;
    if (!this.pr || this.pr.number !== input.number) {
      throw new Error(`Unknown PR #${input.number}`);
    }
    const headMatch = input.body.match(/\*\*Head Commit:\*\* `([0-9a-f]{40})`/u);
    if (headMatch?.[1]) {
      this.currentHeadSha = headMatch[1];
      this.pr = { ...this.pr, headSha: headMatch[1] };
    }
    return this.pr;
  }

  async getPr(query: { readonly number: number }): Promise<PullRequestInfo> {
    if (!this.pr || this.pr.number !== query.number) {
      throw new Error(`Unknown PR #${query.number}`);
    }
    return this.pr;
  }

  async getCheckRuns(query: {
    readonly repo: string;
    readonly number: number;
    readonly headSha: string;
  }): Promise<PrChecksSnapshot> {
    return this.checkResponder(query);
  }
}

describe("PR 9: full-send end-to-end pipeline, stall detection, token warnings, CI/merge, and crash-resume", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-pr9-pipeline-"));
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("full end-to-end happy path on FakeT3Server: token warning, grade rule-id retry, integrity judge, arbiter precedent decision, PR body, CI wait, gate merge, and journal report", async () => {
    const caseDir = join(tmpDir, "e2e-happy");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/pr9-happy"], repoDir);
    const buildSha = commitFile(repoDir, "app.ts", "export const answer = 41; // draft\n", "build draft");
    const gradeFixSha = commitFile(repoDir, "app.ts", "export const answer = 42;\n", "fix grade R-02");
    const mergeCommitSha = "abcdef0123456789abcdef0123456789abcdef01";

    const nowMs = Date.UTC(2026, 11, 3, 18, 0, 0);
    const nearExpiryToken = makeFakeBearerToken("sid-warn-e2e", nowMs + 24 * 3_600_000);

    let reviewCalls = 0;
    let gradeAttempts = 0;
    let gradeFixFeedbackSeen = "";
    let ciPollCount = 0;
    const pushedBranches: string[] = [];
    const answerOraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 42} for c in data['cases']]}))",
    ].join("\n") + "\n";
    const makeAnswerGenPy = (start: number) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "args = ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R-01', 'input': {'k': ${start}}}, {'layer': 'core', 'rule': 'R-02', 'input': {'k': 0}}]}))`,
      ].join("\n") + "\n";

    const fakeT3 = startFakeT3Server({
      token: nearExpiryToken,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: answerOraclePy,
              input_gen_source: makeAnswerGenPy(title.includes("key_writer_a") ? 1 : 2),
              reason: "phase 4b oracle & generator",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R-01", "R-02"],
            reason: "Deterministic output contract.",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "answer",
              signature: "answer(k: int) -> int",
              input_schema: "JSON object with integer k",
              output_schema: "integer 42",
            },
            base_runner: null,
            public_fixtures: [
              { layer: "core", rule: "R-01", input_json: '{"k": 3}' },
              { layer: "core", rule: "R-02", input_json: '{"k": 0}' },
            ],
          };
        }
        if (title.includes("integrity_judge")) {
          return {
            verdict: "PASS",
            rulings: [
              {
                flag_id: "T-11112222",
                ruling: "KEEP",
                rule: "R7",
                category: "test-integrity",
                reason: "Strengthened assertion.",
                alternative: null,
              },
            ],
          };
        }
        if (title.includes("reviewer")) {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: gradeFixSha,
              findings: [
                {
                  id: "F-1",
                  severity: "blocker", category: "general",
                  file: "app.ts",
                  line: 1,
                  summary: "Export name should be answerValue instead of answer",
                  claim_challenged: "Kept existing export name",
                },
              ],
            };
          }
          return {
            verdict: "APPROVE",
            reviewed_base: baseSha,
            reviewed_head: gradeFixSha,
            findings: [],
          };
        }
        if (title.includes("arbiter")) {
          return {
            ruling: "ambiguous",
            agrees_with: "builder",
            category: "general",
            precedent_establishes_reading: true,
            precedent_cited: {
              kind: "codebase",
              reference: "app.ts:1",
              behavior: "Existing module already exports `answer`.",
            },
            reversible: true,
            decision: "Keep exported identifier name `answer`.",
            reason: "Request does not mandate renaming and existing codebase precedent uses `answer`.",
          };
        }
        return { status: "ready" };
      },
    });

    const issueFiler = new InMemoryIssueFiler();
    const prClient = new FakePrClient();
    prClient.checkResponder = ({ headSha }) => {
      ciPollCount += 1;
      if (ciPollCount === 1) {
        return {
          headSha,
          state: "pending",
          checks: [{ name: "gate", status: "IN_PROGRESS", conclusion: null }],
          failingChecks: [],
          summary: "1 check(s), pending completion.",
        };
      }
      return {
        headSha,
        state: "green",
        checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
        failingChecks: [],
        summary: "All 1 check(s) green.",
      };
    };

    const recordedGateMergeCmds: ReadonlyArray<string>[] = [];
    const gateMergeRunner = new GateMergeRunner({
      prClient,
      gatePath: "/fake/skills/full-send/scripts/gate",
      execCmd: (cmd) => {
        recordedGateMergeCmds.push(cmd);
        prClient.pr = {
          ...prClient.pr!,
          state: "MERGED",
          mergeCommitSha,
        };
        return { exitCode: 0, stdout: "merged\n", stderr: "" };
      },
    });

    // Strict keytool fixture: verifies exact --commit-sha and --attempt CLI arguments before returning response!
    const grader = new KeytoolGrader({
      keytoolPath: "/fake/keytool.py",
      runCommand: (cmd) => {
        gradeAttempts += 1;
        expect(cmd).toContain("oracle-grade");
        expect(cmd).toContain("--json");
        const passedSha = argValue(cmd, "--commit-sha");
        const passedAttempt = argValue(cmd, "--attempt");
        expect(passedAttempt).toBe(String(gradeAttempts));
        if (gradeAttempts === 1) {
          expect(passedSha).toBe(buildSha);
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              accepted: false,
              commit_sha: passedSha,
              inputs_sha256: "2".repeat(64),
              failing_rules: ["R-02"],
              secret_oracle_output: "DO_NOT_LEAK_THIS",
              canary_leaked: false,
            }),
            stderr: "",
          };
        }
        expect(passedSha).toBe(gradeFixSha);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            accepted: true,
            commit_sha: passedSha,
            inputs_sha256: "3".repeat(64),
            failing_rules: [],
            canary_leaked: false,
          }),
          stderr: "",
        };
      },
    });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Return 42 from app.ts answer export.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        projectId: "proj-e2e",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      const finalState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        nowMs,
        issueFiler,
        prClient,
        mergeRunner: gateMergeRunner,
        grader,
        pushBranch: ({ branch }) => {
          pushedBranches.push(branch);
        },
        buildRunner: () => ({
          headSha: buildSha,
          branch: "feat/pr9-happy",
          baseBranch: "main",
          threadId: "builder-thread-1",
          claims: ["Kept existing export name"],
        }),
        proofRunner: ({ headSha }) => ({
          passed: true,
          commands: ["bun test"],
          summary: `Passed on ${headSha.slice(0, 12)}`,
        }),
        fixRunner: (ctx) => {
          expect(ctx.stage).toBe("grade");
          expect(ctx.failedRuleIds).toEqual(["R-02"]);
          gradeFixFeedbackSeen = ctx.feedback;
          return { headSha: gradeFixSha, claims: ["Fixed R-02 and kept existing export name"] };
        },
        integrityScanner: () => ({
          flags: [{ id: "T-11112222", summary: "app.test.ts: assertion changed" }],
        }),
        requestBuilderReply: () => ({
          responses: [
            {
              finding_id: "F-1",
              action: "dispute",
              reason: "Existing codebase exports `answer` and the request does not ask to rename it.",
            },
          ],
        }),
        ciPollIntervalMs: 0,
      });

      expect(finalState.status).toBe("completed");
      expect(finalState.completedStages).toEqual([
        "intake",
        "issue",
        "preflight",
        "key",
        "build",
        "proof",
        "grade",
        "sweep",
        "integrity",
        "review",
        "pr",
        "ci_wait",
        "merge",
        "report",
      ]);

      // Rule-id-only grade feedback never leaked secret oracle internals.
      expect(gradeFixFeedbackSeen).toContain("R-02");
      expect(gradeFixFeedbackSeen).not.toContain("DO_NOT_LEAK_THIS");

      // PR body is journal-built and contains run marker, verbatim request issue, SHA-256, token warning, scope note, and Decisions made for you.
      expect(prClient.createCalls).toBe(1);
      expect(prClient.lastCreatedBody).toContain(runIdPrMarker(init.runId));
      expect(prClient.lastCreatedBody).toContain(finalState.issue!.url);
      expect(prClient.lastCreatedBody).toContain(init.requestSha256);
      expect(prClient.lastCreatedBody).toContain("## Decisions made for you");
      expect(prClient.lastCreatedBody).toContain("Keep exported identifier name `answer`.");
      expect(prClient.lastCreatedBody).toContain("expires in 24h");
      expect(prClient.lastCreatedBody).toContain(OWNER_DECISION_SCOPE_NOTE);
      expect(prClient.lastCreatedBody).toContain("intended to merge via");
      expect(pushedBranches).toEqual(["feat/pr9-happy"]);

      // Merge strictly invoked gate merge --method merge (NEVER --admin).
      expect(recordedGateMergeCmds.length).toBe(1);
      expect(recordedGateMergeCmds[0]).toEqual([
        "python3",
        "/fake/skills/full-send/scripts/gate",
        "merge",
        "--repo",
        "BrettHamlin/tstack",
        "--pr",
        "101",
        "--method",
        "merge",
      ]);
      expect(recordedGateMergeCmds[0]).not.toContain("--admin");

      // Status, report, and finalized report SHA match byte-for-byte.
      const status = getRunStatus(init.runId, stateDir);
      expect(status.status).toBe("completed");
      expect(status.prUrl).toBe("https://github.com/BrettHamlin/tstack/pull/101");
      expect(status.mergeSha).toBe(mergeCommitSha);
      expect(status.warnings.some((w) => w.includes("expires in 24h"))).toBe(true);

      const report = buildRunReport(init.runId, stateDir);
      expect(finalState.reportEmitted?.reportSha256).toBe(hashRunReport(report));
      expect(report.status).toBe("completed");
      expect(report.stages.pr?.url).toBe("https://github.com/BrettHamlin/tstack/pull/101");
      expect(report.stages.merge?.mergeCommitSha).toBe(mergeCommitSha);
      expect(report.warnings.some((w) => w.includes("expires in 24h"))).toBe(true);
      expect(report.decisionsMadeForYou.length).toBe(1);
      expect(report.decisionsMadeForYou[0]!.decision).toBe("Keep exported identifier name `answer`.");

      const md = formatRunReportMarkdown(report);
      expect(md).toContain("## Warnings");
      expect(md).toContain("expires in 24h");
      expect(md).toContain("## Decisions made for you");
      expect(md).toContain("Keep exported identifier name `answer`.");
      expect(md).toContain(mergeCommitSha);
    } finally {
      fakeT3.stop();
    }
  });

  test("DL-2 legacy resume: a grade_fix_limit_reached resume that carried --grade-* overrides regrades the current head first; a plain limit extension dispatches the fix first", async () => {
    const { appendJournalEvent } = await import("./journal.ts");
    const oraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 42} for c in data['cases']]}))",
    ].join("\n") + "\n";
    const makeGenPy = (start: number) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R-01', 'input': {'k': ${start}}}]}))`,
      ].join("\n") + "\n";

    const runCase = async (label: string, legacyGradeOverride: boolean) => {
      const caseDir = join(tmpDir, `dl2-legacy-resume-${label}`);
      const repoDir = join(caseDir, "repo");
      const stateDir = join(caseDir, "state");
      const baseSha = initGitRepo(repoDir);
      runGit(["checkout", "-b", `feat/dl2-${label}`], repoDir);
      const buildSha = commitFile(repoDir, "app.ts", "export const answer = 41; // draft\n", "build draft");
      const fakeT3 = startFakeT3Server({
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            if (msg.includes("Phase 4b: Executable Oracle")) {
              return {
                language: "python3",
                oracle_source: oraclePy,
                input_gen_source: makeGenPy(title.includes("key_writer_a") ? 1 : 2),
                reason: "phase 4b",
              };
            }
            return {
              status: "contract",
              oracle_command: null,
              rules: ["R-01"],
              reason: "Deterministic output contract.",
              grade_mode: "oracle-grade",
              entry_point: {
                kind: "function",
                name: "answer",
                signature: "answer(k: int) -> int",
                input_schema: "JSON object with integer k",
                output_schema: "integer 42",
              },
              base_runner: null,
              public_fixtures: [{ layer: "core", rule: "R-01", input_json: '{"k": 3}' }],
            };
          }
          return { status: "ready" };
        },
      });
      const events: string[] = [];
      const grader = new KeytoolGrader({
        keytoolPath: "/fake/keytool.py",
        runCommand: (cmd) => {
          events.push(`grade:${argValue(cmd, "--commit-sha")}`);
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              accepted: false,
              commit_sha: argValue(cmd, "--commit-sha"),
              inputs_sha256: "2".repeat(64),
              failing_rules: ["R-01"],
              canary_leaked: false,
            }),
            stderr: "",
          };
        },
      });
      const opts = {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        grader,
        maxGradeFixRounds: 0,
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: buildSha, branch: `feat/dl2-${label}`, baseBranch: "main" }),
        proofRunner: ({ headSha }: { readonly headSha: string }) => ({
          passed: true,
          commands: ["bun test"],
          summary: `Passed on ${headSha.slice(0, 12)}`,
        }),
        fixRunner: (ctx: { readonly stage: string }) => {
          events.push(`fix:${ctx.stage}`);
          throw new Error("stop after the first post-resume action");
        },
      };
      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Return 42 from app.ts answer export.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          projectId: `proj-dl2-${label}`,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          mode: "full",
        });
        const stopped = await runPipeline(init.runId, opts);
        expect(stopped.runStopped?.stopReason).toBe("grade_fix_limit_reached");
        expect(events).toEqual([`grade:${buildSha}`]);

        // The resume an older driver journaled: one extra round, plus (legacy) a --grade-* override.
        appendJournalEvent(init.runPaths.journalPath, {
          runId: init.runId,
          type: "stop_resumed",
          stage: "grade",
          transitionId: `${init.runId}:resume:legacy-test`,
          payload: {
            stopSeq: stopped.runStopped!.stoppedSeq,
            stopReason: "grade_fix_limit_reached",
            extraRounds: 1,
            ...(legacyGradeOverride
              ? ({ gradeConfig: { runnerCommand: "python3 runner.py" } } as Record<string, unknown>)
              : {}),
          },
        });
        events.length = 0;
        await runPipeline(init.runId, opts);
        return { firstAction: events[0], buildSha };
      } finally {
        fakeT3.stop();
      }
    };

    const legacy = await runCase("legacy-override", true);
    expect(legacy.firstAction).toBe(`grade:${legacy.buildSha}`);
    const plain = await runCase("plain-extension", false);
    expect(plain.firstAction).toBe("fix:grade");
  });

  test("real skills/full-send/scripts/gate end-to-end: ShellGateRecorder writes all 5 receipts and real gate merge executes and merges with fake gh", async () => {
    const caseDir = join(tmpDir, "real-gate-e2e");
    const bareRemote = join(caseDir, "origin.git");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    mkdirSync(bareRemote, { recursive: true });
    runGit(["init", "--bare", "-b", "main"], bareRemote);

    const baseSha = initGitRepo(repoDir);
    runGit(["remote", "set-url", "origin", bareRemote], repoDir);
    runGit(["push", "-u", "origin", "main"], repoDir);
    runGit(["checkout", "-b", "feat/real-gate-test"], repoDir);
    const headSha = commitFile(repoDir, "app.ts", "export const answer = 42;\n", "update answer");
    const mergeSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

    // Create a fake gh binary supporting PR list/create/view/checks/merge for real skills/full-send/scripts/gate!
    const ghDbPath = join(caseDir, "fake-gh-db.json");
    const fakeGhPath = join(caseDir, "fake-gh");
    writeFileSync(
      ghDbPath,
      JSON.stringify({
        created: false,
        body: "",
        merged: false,
        mergeCalls: 0,
        baseSha,
        headSha,
        mergeSha,
      }),
    );
    const fakeGhSrc = `#!/usr/bin/env python3
import json, sys
db_path = ${JSON.stringify(ghDbPath)}
def load():
    with open(db_path) as f: return json.load(f)
def save(d):
    with open(db_path, "w") as f: json.dump(d, f)
args = sys.argv[1:]
db = load()
if args[:2] == ["pr", "list"]:
    if "--head" in args:
        head_arg = args[args.index("--head") + 1]
        if ":" in head_arg:
            sys.stderr.write(f"unsupported owner:branch filter in gh pr list --head: {head_arg}\\n")
            sys.exit(2)
    if db["created"] and not db["merged"]:
        print(json.dumps([{
            "number": 77,
            "url": "https://github.com/BrettHamlin/tstack/pull/77",
            "state": "OPEN",
            "headRefOid": db["headSha"],
            "headRefName": "feat/real-gate-test",
            "baseRefName": "main",
            "headRepository": {"name": "tstack"},
            "headRepositoryOwner": {"login": "BrettHamlin"},
            "body": db["body"],
            "mergeCommit": None,
        }]))
    else:
        print(json.dumps([]))
    sys.exit(0)
if args[:2] == ["pr", "create"]:
    db["body"] = sys.stdin.read()
    db["created"] = True
    save(db)
    print("https://github.com/BrettHamlin/tstack/pull/77")
    sys.exit(0)
if args[:2] == ["pr", "view"]:
    state = "MERGED" if db["merged"] else "OPEN"
    mc = {"oid": db["mergeSha"]} if db["merged"] else None
    print(json.dumps({
        "number": 77,
        "url": "https://github.com/BrettHamlin/tstack/pull/77",
        "state": state,
        "isDraft": False,
        "baseRefName": "main",
        "baseRefOid": db["baseSha"],
        "headRefName": "feat/real-gate-test",
        "headRefOid": db["headSha"],
        "headRepository": {"name": "tstack"},
        "headRepositoryOwner": {"login": "BrettHamlin"},
        "body": db["body"],
        "mergeStateStatus": "CLEAN",
        "mergeable": "MERGEABLE",
        "reviewDecision": "",
        "reviews": [],
        "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "mergeCommit": mc,
    }))
    sys.exit(0)
if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.invalid/ci"}]))
    sys.exit(0)
if args[:2] == ["pr", "merge"]:
    expected = ["pr", "merge", "77", "-R", "BrettHamlin/tstack", "--merge", "--match-head-commit", db["headSha"]]
    if args != expected:
        sys.stderr.write(f"unexpected gh pr merge args: got {args}, expected {expected}\\n")
        sys.exit(2)
    db["merged"] = True
    db["mergeCalls"] += 1
    save(db)
    print("Merged pull request #77")
    sys.exit(0)
if args[:1] == ["api"]:
    if "graphql" in args:
        print(json.dumps({"data": {"repository": {"pullRequest": {
            "baseRefName": "main",
            "baseRefOid": db["baseSha"],
            "headRefName": "feat/real-gate-test",
            "headRefOid": db["headSha"],
            "isDraft": False,
            "state": "MERGED" if db["merged"] else "OPEN",
            "mergeStateStatus": "CLEAN",
            "mergeable": "MERGEABLE",
            "reviewDecision": None,
            "reviews": {"nodes": []},
            "reviewThreads": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}},
            "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}},
            "commits": {"nodes": [{"commit": {"oid": db["headSha"], "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}}}}]},
        }}}}))
        sys.exit(0)
    if "rules/branches" in " ".join(args):
        print("[]")
        sys.exit(0)
    if "protection/required_status_checks" in " ".join(args):
        print(json.dumps({"contexts": ["ci"]}))
        sys.exit(0)
    print("{}")
    sys.exit(0)
sys.stderr.write(f"unexpected fake-gh args: {args}\\n")
sys.exit(2)
`;
    writeFileSync(fakeGhPath, fakeGhSrc, { mode: 0o700 });
    chmodSync(fakeGhPath, 0o700);

    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "simple constant edit" };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    const fakeEnv: Record<string, string | undefined> = {
      ...process.env,
      TSTACK_GH: fakeGhPath,
    };
    const prClient = new GhPrClient({ ghBin: fakeGhPath });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Update answer constant to 42.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-real-gate",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      const finalState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        env: fakeEnv,
        gatePath: REAL_GATE_PATH,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: fakeEnv }),
        mergeRunner: new GateMergeRunner({
          prClient,
          gatePath: REAL_GATE_PATH,
          execCmd: (cmd, cwd) => {
            const proc = Bun.spawnSync([...cmd], { cwd, env: fakeEnv, stdout: "pipe", stderr: "pipe" });
            return { exitCode: proc.exitCode, stdout: proc.stdout.toString("utf8"), stderr: proc.stderr.toString("utf8") };
          },
        }),
        buildRunner: () => ({ headSha, branch: "feat/real-gate-test", baseBranch: "main" }),
        ciPollIntervalMs: 0,
      });

      expect(finalState.status).toBe("completed");
      expect(finalState.gateReceipts?.headSha).toBe(headSha);
      expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
      expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
      const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as { merged: boolean; mergeCalls: number };
      expect(db.merged).toBe(true);
      expect(db.mergeCalls).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("real skills/full-send/scripts/gate end-to-end with required oracle-grade answer-key AND required checkpoints.json sweep", async () => {
    const caseDir = join(tmpDir, "real-gate-contract-and-sweep");
    const bareRemote = join(caseDir, "origin.git");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    mkdirSync(bareRemote, { recursive: true });
    runGit(["init", "--bare", "-b", "main"], bareRemote);

    initGitRepo(repoDir);
    writeFileSync(
      join(repoDir, "checkpoints.json"),
      JSON.stringify({ sweep_paths: ["app.ts"] }, null, 2) + "\n",
    );
    writeFileSync(join(repoDir, "obsolete.ts"), "export const old = 1;\n");
    runGit(["add", "checkpoints.json", "obsolete.ts"], repoDir);
    runGit(["commit", "-m", "add checkpoints contract and obsolete file"], repoDir);
    const baseSha = runGit(["rev-parse", "HEAD"], repoDir);
    runGit(["remote", "set-url", "origin", bareRemote], repoDir);
    runGit(["push", "-u", "origin", "main"], repoDir);

    runGit(["checkout", "-b", "feat/contract-sweep-e2e"], repoDir);
    // Delete obsolete.ts alongside updating app.ts to verify deleted files are excluded from keytool --files!
    runGit(["rm", "-q", "obsolete.ts"], repoDir);
    writeFileSync(join(repoDir, "app.ts"), "export const answer = 42;\n");
    mkdirSync(join(repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(repoDir, "scripts", "grade_runner.py"),
      [
        "import json, sys",
        "data = json.load(sys.stdin)",
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 42} for c in data['cases']]}))",
      ].join("\n") + "\n",
    );
    runGit(["add", "app.ts", "scripts/grade_runner.py"], repoDir);
    runGit(["commit", "-m", "implement contract with runner shim and remove obsolete"], repoDir);
    const headSha = runGit(["rev-parse", "HEAD"], repoDir);
    const mergeSha = "dddddddddddddddddddddddddddddddddddddddd";

    // Build a clean checkout at baseSha + sweep work folder matching real gate record sweep requirements.
    const baseCheckoutDir = join(caseDir, "base-checkout");
    runGit(["clone", "-q", bareRemote, baseCheckoutDir], caseDir);
    runGit(["checkout", "-q", baseSha], baseCheckoutDir);
    const sweepDir = join(caseDir, "sweep-work");
    for (const sub of ["run", "directed"]) {
      mkdirSync(join(sweepDir, sub), { recursive: true });
      writeFileSync(
        join(sweepDir, sub, "checkpoints.json"),
        JSON.stringify({ sweep_paths: ["app.ts"] }, null, 2) + "\n",
      );
      writeFileSync(
        join(sweepDir, sub, "checkpoints.json.verified.json"),
        JSON.stringify({ cmd: "echo old-capture", cmd_cwd: baseCheckoutDir }) + "\n",
      );
      writeFileSync(join(sweepDir, sub, "inputs.jsonl"), '{"id":1}\n');
      writeFileSync(join(sweepDir, sub, "old.jsonl"), '{"id":1,"out":41}\n');
      writeFileSync(join(sweepDir, sub, "new.jsonl"), '{"id":1,"out":42}\n');
      writeFileSync(
        join(sweepDir, sub, "groups.json"),
        JSON.stringify({ groups: [{ name: "answer-change", intended: true, reason: "requested update to 42" }] }) + "\n",
      );
    }
    const resolvedSweepDir = realpathSync(sweepDir);

    // Fake checkpoints audit script requiring exact [--handback, resolvedSweepDir, --json] args!
    const fakeAuditPath = join(caseDir, "fake-audit.py");
    writeFileSync(
      fakeAuditPath,
      `#!/usr/bin/env python3
import json, sys
expected = ["--handback", ${JSON.stringify(resolvedSweepDir)}, "--json"]
if sys.argv[1:] != expected:
    sys.stderr.write(f"unexpected audit args: got {sys.argv[1:]}, expected {expected}\\n")
    sys.exit(2)
print(json.dumps({
    "ok": True,
    "isolated": "NA",
    "isolated_na_reason": "nested",
    "checks": [{"status": "PASS", "name": "sweep", "detail": "all groups intended"}],
    "coverage_unaudited": [],
}))
`,
      { mode: 0o700 },
    );
    chmodSync(fakeAuditPath, 0o700);

    // Fake keytool.py strictly validating oracle-grade flags on the structured entry-point path: the builder's runner
    // shim, the locked input generator, both oracle files, --require-rules R-1,R-2, --commit-sha, and exact
    // --files == ["app.ts", "scripts/grade_runner.py"] on the grading call (deleted obsolete.ts excluded)!
    const keytoolCallsPath = join(caseDir, "keytool-calls.jsonl");
    const fakeKeytoolPath = join(caseDir, "fake-keytool.py");
    writeFileSync(
      fakeKeytoolPath,
      `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open(${JSON.stringify(keytoolCallsPath)}, "a") as f:
    f.write(json.dumps(args) + "\\n")
if not args or args[0] != "oracle-grade":
    sys.stderr.write(f"expected oracle-grade, got {args}\\n")
    sys.exit(2)
def flag(name):
    if name not in args:
        sys.stderr.write(f"missing {name}\\n")
        sys.exit(2)
    return args[args.index(name) + 1]
if flag("--commit-sha") != ${JSON.stringify(headSha)}:
    sys.stderr.write("commit_sha mismatch\\n")
    sys.exit(2)
if flag("--runner") != "python3 scripts/grade_runner.py" or "--inputs" in args or not flag("--input-gen").endswith("/oracles/input-gen-wrapper.py"):
    sys.stderr.write("runner/input-gen mismatch\\n")
    sys.exit(2)
if flag("--require-rules") != "R-1,R-2":
    sys.stderr.write(f"require-rules mismatch: {flag('--require-rules')}\\n")
    sys.exit(2)
if not flag("--oracle-a").endswith("/oracles/oracle_a.py") or not flag("--oracle-b").endswith("/oracles/oracle_b.py"):
    sys.stderr.write(f"oracle files not passed: {flag('--oracle-a')!r} / {flag('--oracle-b')!r}\\n")
    sys.exit(2)
if "--receipt-out" in args:
    if "--files" not in args:
        sys.stderr.write("grading call omitted --files\\n")
        sys.exit(2)
    fi = args.index("--files") + 1
    files = []
    while fi < len(args) and not args[fi].startswith("--"):
        files.append(args[fi])
        fi += 1
    if files != ["app.ts", "scripts/grade_runner.py"]:
        sys.stderr.write(f"expected --files == ['app.ts', 'scripts/grade_runner.py'], got {files}\\n")
        sys.exit(2)
print(json.dumps({
    "accepted": True,
    "commit_sha": ${JSON.stringify(headSha)},
    "inputs_sha256": "${"a".repeat(64)}",
    "failing_rules": [],
    "attempt": int(flag("--attempt")),
    "canary_leaked": False,
}))
`,
      { mode: 0o700 },
    );
    chmodSync(fakeKeytoolPath, 0o700);

    // Fake gh verifying exact PR merge args including --match-head-commit!
    const ghDbPath = join(caseDir, "fake-gh-db.json");
    const fakeGhPath = join(caseDir, "fake-gh");
    writeFileSync(ghDbPath, JSON.stringify({ created: false, body: "", merged: false, mergeCalls: 0 }));
    writeFileSync(
      fakeGhPath,
      `#!/usr/bin/env python3
import json, sys
db_path = ${JSON.stringify(ghDbPath)}
def load():
    with open(db_path) as f: return json.load(f)
def save(d):
    with open(db_path, "w") as f: json.dump(d, f)
args = sys.argv[1:]
db = load()
if args[:2] == ["pr", "list"]:
    print(json.dumps([]))
    sys.exit(0)
if args[:2] == ["pr", "create"]:
    db["body"] = sys.stdin.read()
    db["created"] = True
    save(db)
    print("https://github.com/BrettHamlin/tstack/pull/88")
    sys.exit(0)
if args[:2] == ["pr", "view"]:
    if not db["created"]:
        sys.stderr.write('no pull requests found for branch "feat/contract-sweep-e2e"\\n')
        sys.exit(1)
    print(json.dumps({
        "number": 88,
        "url": "https://github.com/BrettHamlin/tstack/pull/88",
        "state": "MERGED" if db["merged"] else "OPEN",
        "isDraft": False,
        "baseRefName": "main",
        "baseRefOid": ${JSON.stringify(baseSha)},
        "headRefName": "feat/contract-sweep-e2e",
        "headRefOid": ${JSON.stringify(headSha)},
        "headRepository": {"name": "tstack"},
        "headRepositoryOwner": {"login": "BrettHamlin"},
        "body": db["body"],
        "mergeStateStatus": "CLEAN",
        "mergeable": "MERGEABLE",
        "reviewDecision": "",
        "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "mergeCommit": {"oid": ${JSON.stringify(mergeSha)}} if db["merged"] else None,
    }))
    sys.exit(0)
if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.invalid/ci"}]))
    sys.exit(0)
if args[:2] == ["pr", "merge"]:
    expected = ["pr", "merge", "88", "-R", "BrettHamlin/tstack", "--merge", "--match-head-commit", ${JSON.stringify(headSha)}]
    if args != expected:
        sys.stderr.write(f"unexpected gh pr merge args: got {args}, expected {expected}\\n")
        sys.exit(2)
    db["merged"] = True
    db["mergeCalls"] += 1
    save(db)
    print("Merged pull request #88")
    sys.exit(0)
if args[:1] == ["api"]:
    if "graphql" in args:
        print(json.dumps({"data": {"repository": {"pullRequest": {
            "baseRefName": "main",
            "baseRefOid": ${JSON.stringify(baseSha)},
            "headRefName": "feat/contract-sweep-e2e",
            "headRefOid": ${JSON.stringify(headSha)},
            "isDraft": False,
            "state": "MERGED" if db["merged"] else "OPEN",
            "mergeStateStatus": "CLEAN",
            "mergeable": "MERGEABLE",
            "reviewDecision": None,
            "latestReviews": {"nodes": []},
            "reviewThreads": {"nodes": []},
        }}}}))
        sys.exit(0)
    if "rules/branches" in " ".join(args):
        print("[]")
        sys.exit(0)
    if "protection/required_status_checks" in " ".join(args):
        print(json.dumps({"contexts": ["ci"]}))
        sys.exit(0)
    print("{}")
    sys.exit(0)
sys.stderr.write(f"unexpected fake-gh args: {args}\\n")
sys.exit(2)
`,
      { mode: 0o700 },
    );
    chmodSync(fakeGhPath, 0o700);

    const answerOraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 42} for c in data['cases']]}))",
    ].join("\n") + "\n";
    const makeAnswerGenPy = (start: number) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "args = ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R-1', 'input': {'k': ${start}}}, {'layer': 'core', 'rule': 'R-2', 'input': {'k': 0}}]}))`,
      ].join("\n") + "\n";
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: answerOraclePy,
              input_gen_source: makeAnswerGenPy(title.includes("key_writer_a") ? 1 : 2),
              reason: "phase 4b oracle & generator",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R-1", "R-2"],
            reason: "contract",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "answer",
              signature: "answer(k: int) -> int",
              input_schema: "JSON object with integer k",
              output_schema: "integer 42",
            },
            base_runner: null,
            public_fixtures: [
              { layer: "core", rule: "R-1", input_json: '{"k": 3}' },
              { layer: "core", rule: "R-2", input_json: '{"k": 0}' },
            ],
          };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    const fakeEnv: Record<string, string | undefined> = {
      ...process.env,
      TSTACK_GH: fakeGhPath,
      TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath,
      TSTACK_CHECKPOINTS_AUDIT: fakeAuditPath,
    };
    const prClient = new GhPrClient({ ghBin: fakeGhPath });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Implement deterministic contract with checkpoints sweep.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        sweepConfig: {
          dir: sweepDir,
          newCmd: `sh -c 'printf "{\\"id\\":1,\\"out\\":42}\\n" > {out}'`,
        },
        projectId: "proj-contract-sweep",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      const finalState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        env: fakeEnv,
        gatePath: REAL_GATE_PATH,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: fakeEnv }),
        mergeRunner: new GateMergeRunner({
          prClient,
          gatePath: REAL_GATE_PATH,
          execCmd: (cmd, cwd) => {
            const proc = Bun.spawnSync([...cmd], { cwd, env: fakeEnv, stdout: "pipe", stderr: "pipe" });
            return { exitCode: proc.exitCode, stdout: proc.stdout.toString("utf8"), stderr: proc.stderr.toString("utf8") };
          },
        }),
        buildRunner: () => ({
          headSha,
          branch: "feat/contract-sweep-e2e",
          baseBranch: "main",
          gradeRunner: { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] },
        }),
        ciPollIntervalMs: 0,
      });

      expect(finalState.status).toBe("completed");
      expect(finalState.grades.at(-1)?.status).toBe("passed");
      expect(finalState.sweeps.at(-1)?.status).toBe("passed");
      expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
      expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
      const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as { merged: boolean; mergeCalls: number };
      expect(db.merged).toBe(true);
      expect(db.mergeCalls).toBe(1);

      // Verify on-disk hash-chained gate receipts for HEAD contain the real oracle-grade answer_key and sweep receipts!
      const receiptsFile = join(repoDir, ".git", "tstack-gate", "feat__contract-sweep-e2e", "receipts.jsonl");
      const diskReceipts = readFileSync(receiptsFile, "utf8")
        .trim()
        .split(/\r?\n/u)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const akReceipt = diskReceipts.filter((r) => r.kind === "answer_key" && r.head === headSha).at(-1);
      expect(akReceipt).toBeDefined();
      expect(akReceipt?.grade_mode).toBe("oracle-grade");
      expect(akReceipt?.inputs_sha256).toBe("a".repeat(64));
      expect(akReceipt?.accepted).toBe(true);
      const sweepReceipt = diskReceipts.filter((r) => r.kind === "sweep" && r.head === headSha).at(-1);
      expect(sweepReceipt).toBeDefined();
      expect(sweepReceipt?.ok).toBe(true);
      expect(sweepReceipt?.dir).toBe(resolvedSweepDir);

      // Verify both grading invocations occurred and the KeytoolGrader call explicitly passed --files ["app.ts"]!
      const ktCalls = readFileSync(keytoolCallsPath, "utf8")
        .trim()
        .split(/\r?\n/u)
        .map((line) => JSON.parse(line) as string[]);
      expect(ktCalls.length).toBe(2);
      // Both calls (driver grade + gate answer-key) pass the builder's runner shim, the locked input-gen wrapper and
      // both run-local oracle files as exact commands, and never a fixed inputs file.
      const oraclesDir = join(stateDir, "runs", init.runId, "oracles");
      const expectedPythonCmd = (p: string): string =>
        /^[A-Za-z0-9_./:@%+=,-]+$/u.test(p) ? `python3 ${p}` : `python3 '${p.replaceAll("'", "'\"'\"'")}'`;
      for (const argv of ktCalls) {
        const flagValue = (name: string): string | undefined => {
          const idx = argv.indexOf(name);
          return idx === -1 ? undefined : argv[idx + 1];
        };
        expect(flagValue("--runner")).toBe("python3 scripts/grade_runner.py");
        expect(flagValue("--input-gen")).toBe(expectedPythonCmd(join(oraclesDir, "input-gen-wrapper.py")));
        expect(flagValue("--oracle-a")).toBe(expectedPythonCmd(join(oraclesDir, "oracle_a.py")));
        expect(flagValue("--oracle-b")).toBe(expectedPythonCmd(join(oraclesDir, "oracle_b.py")));
        expect(argv).not.toContain("--inputs");
      }
      const gradeCall = ktCalls.find((argv) => argv.includes("--receipt-out"));
      expect(gradeCall).toBeDefined();
      const filesIdx = gradeCall!.indexOf("--files");
      expect(filesIdx).toBeGreaterThan(-1);
      const filesEnd = gradeCall!.findIndex((arg, i) => i > filesIdx && arg.startsWith("--"));
      expect(filesEnd).toBeGreaterThan(filesIdx);
      expect(gradeCall!.slice(filesIdx + 1, filesEnd)).toEqual(["app.ts", "scripts/grade_runner.py"]);
    } finally {
      fakeT3.stop();
    }
  });

  test("stall detection: pendingRequestCount > 0 on wait timeout stops cleanly with stalled_on_approval, surfaces owner question, and resumes cleanly after approval", async () => {
    const caseDir = join(tmpDir, "stall-detection");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/stall-test"], repoDir);
    const buildSha = commitFile(repoDir, "app.ts", "export const answer = 99;\n", "build");

    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Prose/simple change." };
        }
        if (title.includes("fullsend-build-")) {
          return { head_sha: buildSha, branch: "feat/stall-test", claims: ["Updated answer"] };
        }
        if (title.includes("reviewer")) {
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: buildSha, findings: [] };
        }
        return { status: "ready" };
      },
    });
    const issueFiler = new InMemoryIssueFiler();
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr() {
        return {
          merged: true,
          mergeCommitSha: "1234567890abcdef1234567890abcdef12345678",
          method: "merge",
          alreadyMerged: false,
        };
      },
    };

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Update answer constant to 99.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-stall",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      let waitIdx = 0;
      fakeT3.injectFault("t3_thread_wait", {
        kind: "on_call",
        remaining: 2,
        handler: () => {
          waitIdx += 1;
        },
      });
      fakeT3.injectFault("t3_thread_wait", {
        kind: "stalled_on_approval",
        pendingRequestCount: 2,
        threadStatus: "waiting",
        remaining: 1,
      });

      const stoppedState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });

      expect(waitIdx).toBe(2);
      expect(stoppedState.status).toBe("stopped");
      expect(stoppedState.runStopped?.stopReason).toBe("stalled_on_approval");
      expect(stoppedState.runStopped?.pendingRequestCount).toBe(2);
      expect(stoppedState.runStopped?.stage).toBe("build");
      const stalledThreadId = stoppedState.runStopped?.threadId;
      expect(typeof stalledThreadId).toBe("string");
      expect(stoppedState.runStopped?.question).toContain("stalled waiting for user/approval input");
      expect(stoppedState.runStopped?.question).toContain("2 pending request(s)");

      const status = getRunStatus(init.runId, stateDir);
      expect(status.status).toBe("stopped");
      expect(status.stopReason).toBe("stalled_on_approval");
      expect(status.stopQuestion).toContain("2 pending request(s)");

      const reportMd = formatRunReportMarkdown(buildRunReport(init.runId, stateDir));
      expect(reportMd).toContain("## Stopped — Owner Action Required");
      expect(reportMd).toContain("stalled_on_approval");
      expect(reportMd).toContain(stalledThreadId!);

      fakeT3.setThreadState(stalledThreadId!, { pendingRequestCount: 0, status: "completed" });
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-")).length).toBe(1);

      const resumedState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });

      expect(resumedState.status).toBe("completed");
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-")).length).toBe(1);
      expect(resumedState.grades.at(-1)?.status).toBe("skipped_no_contract");
    } finally {
      fakeT3.stop();
    }
  });

  test("expired token is refused before MCP calls, and long-running resume records newly triggered token-expiry warning", async () => {
    const caseDir = join(tmpDir, "token-expiry");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    const nowMs = Date.UTC(2026, 11, 3, 18, 0, 0);

    const expiredToken = makeFakeBearerToken("sid-expired", nowMs - 1_000);
    const fakeT3Expired = startFakeT3Server({ token: expiredToken });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Refuse expired token.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-exp",
        stateDir,
        mcpUrl: fakeT3Expired.mcpUrl,
        mode: "full",
      });
      const expiredStopped = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3Expired.mcpUrl,
        token: expiredToken,
        nowMs,
        issueFiler: new InMemoryIssueFiler(),
      });
      expect(expiredStopped.status).toBe("stopped");
      expect(expiredStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
      expect(expiredStopped.runStopped?.stage).toBe("preflight");
      expect(expiredStopped.runStopped?.error).toBe(
        `Preflight refused run: T3 bearer token (sid=sid-expired) expired at ${new Date(nowMs - 1_000).toISOString()}.`,
      );
      expect(expiredStopped.runStopped?.logPath).toBeTruthy();
      expect(existsSync(expiredStopped.runStopped!.logPath!)).toBe(true);
      expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);
      expect(fakeT3Expired.calls.length).toBe(0);
      expect(fakeT3Expired.launchedThreads.length).toBe(0);
    } finally {
      fakeT3Expired.stop();
    }

    const stateDir2 = join(caseDir, "state-resume-warn");
    const tokenExpMs = nowMs + 10 * 24 * 3_600_000;
    const healthyToken = makeFakeBearerToken("sid-resume-warn", tokenExpMs);
    const fakeT3 = startFakeT3Server({
      token: healthyToken,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: baseSha, findings: [] };
      },
    });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Long-running token warning propagation.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-warn",
        stateDir: stateDir2,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      await expect(
        runPipeline(init.runId, {
          stateDir: stateDir2,
          mcpUrl: fakeT3.mcpUrl,
          token: healthyToken,
          nowMs,
          issueFiler: new InMemoryIssueFiler(),
          onCheckpoint: (pt) => {
            if (pt === "after_stage:preflight") throw new Error("simulated crash after preflight");
          },
        }),
      ).rejects.toThrow("simulated crash after preflight");
      expect(getRunStatus(init.runId, stateDir2).warnings).toEqual([]);

      const resumedNowMs = nowMs + 8 * 24 * 3_600_000;
      const buildSha = commitFile(repoDir, "app.ts", "export const answer = 43;\n", "commit");
      fakeT3.setOutputHandler((args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: buildSha, findings: [] };
      });
      const prClient = new FakePrClient();
      const resumed = await runPipeline(init.runId, {
        stateDir: stateDir2,
        mcpUrl: fakeT3.mcpUrl,
        token: healthyToken,
        nowMs: resumedNowMs,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner: {
          async mergePr() {
            return {
              merged: true,
              mergeCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              method: "merge",
              alreadyMerged: false,
            };
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: buildSha, branch: "feat/warn-resume", baseBranch: "main" }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });

      expect(resumed.status).toBe("completed");
      expect(resumed.warnings.some((w) => w.includes("expires in 48h"))).toBe(true);
      expect(getRunStatus(init.runId, stateDir2).warnings.some((w) => w.includes("expires in 48h"))).toBe(true);
      expect(formatRunReportMarkdown(buildRunReport(init.runId, stateDir2))).toContain("expires in 48h");
    } finally {
      fakeT3.stop();
    }
  });

  test("CI failure -> durable fix (survives stall!) -> proof -> fresh review on replacement SHA -> green CI -> merge, and CI failure at limit -> Stop leaving PR open", async () => {
    const caseDir = join(tmpDir, "ci-retry-and-limit");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/ci-test"], repoDir);
    const sha1 = commitFile(repoDir, "app.ts", "export const answer = 1;\n", "c1");
    const sha2 = commitFile(repoDir, "app.ts", "export const answer = 2;\n", "c2");

    // Case A: CI fails on sha1 -> fix stalls on approval -> resume finishes pending fix WITHOUT burning budget ->
    // re-runs proof AND fresh review on sha2 -> green -> merge!
    const stateA = join(caseDir, "state-a");
    const reviewedHeads: string[] = [];
    const fakeT3A = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        if (title.includes("fullsend-build-")) {
          runGit(["reset", "--hard", sha1], repoDir);
          return { claims: ["c1"], grade_runner: null };
        }
        if (msg.includes("## Fix Required (ci_wait")) {
          runGit(["reset", "--hard", sha2], repoDir);
          return { claims: ["fixed CI"], grade_runner: null };
        }
        const headMatch = msg.match(/- Head commit: `([0-9a-f]{40})`/u);
        const reviewedHead = headMatch?.[1] ?? sha1;
        reviewedHeads.push(reviewedHead);
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: reviewedHead, findings: [] };
      },
    });
    const prClientA = new FakePrClient();
    prClientA.checkResponder = ({ headSha }) =>
      headSha === sha1
        ? {
            headSha,
            state: "failed",
            checks: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }],
            failingChecks: ["unit (FAILURE)"],
            summary: "1/1 check(s) failed: unit (FAILURE)",
          }
        : {
            headSha,
            state: "green",
            checks: [{ name: "unit", status: "COMPLETED", conclusion: "SUCCESS" }],
            failingChecks: [],
            summary: "All 1 check(s) green.",
          };
    let mergeCallsA = 0;
    const proofShasA: string[] = [];

    try {
      const initA = initializeRun({
        requestBytes: Buffer.from("CI retry with stall recovery and re-review.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-ci-a",
        stateDir: stateA,
        mcpUrl: fakeT3A.mcpUrl,
        mode: "full",
      });

      // Inject stall on the 5th wait call: keyA(1), keyB(2), build(3), review1(4), ci_wait fix(5)!
      fakeT3A.injectFault("t3_thread_wait", { kind: "on_call", remaining: 4, handler: () => undefined });
      fakeT3A.injectFault("t3_thread_wait", {
        kind: "stalled_on_approval",
        pendingRequestCount: 1,
        threadStatus: "waiting",
        remaining: 1,
      });

      const sharedOptsA = {
        stateDir: stateA,
        mcpUrl: fakeT3A.mcpUrl,
        token: fakeT3A.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: prClientA,
        mergeRunner: {
          async mergePr(input: MergePrInput): Promise<MergePrResult> {
            mergeCallsA += 1;
            expect(input.headSha).toBe(sha2);
            return {
              merged: true,
              mergeCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              method: "merge",
              alreadyMerged: false,
            };
          },
        },
        pushBranch: () => undefined,
        proofRunner: ({ headSha }: { readonly headSha: string }) => {
          proofShasA.push(headSha);
          return { passed: true, commands: ["bun test"], summary: "ok" };
        },
        integrityScanner: () => ({ flags: [] }),
        maxCiFixRounds: 1,
        ciPollIntervalMs: 0,
      };

      const stalled = await runPipeline(initA.runId, sharedOptsA);
      expect(stalled.status).toBe("stopped");
      expect(stalled.runStopped?.stopReason).toBe("stalled_on_approval");
      expect(stalled.pendingFix?.stage).toBe("ci_wait");
      expect(stalled.pendingFix?.attempt).toBe(1);
      const fixThreadId = stalled.runStopped!.threadId!;
      const sendCountBeforeResume = fakeT3A.calls.filter((c) => c.toolName === "t3_thread_send").length;
      expect(sendCountBeforeResume).toBe(1);

      // Unblock approval and resume: must NOT re-send t3_thread_send or re-count failed CI!
      fakeT3A.setThreadState(fixThreadId, { pendingRequestCount: 0, status: "completed" });
      const resA = await runPipeline(initA.runId, sharedOptsA);

      expect(resA.status).toBe("completed");
      expect(fakeT3A.calls.filter((c) => c.toolName === "t3_thread_send").length).toBe(1);
      expect(proofShasA).toEqual([sha1, sha2]);
      expect(reviewedHeads).toEqual([sha1, sha2]);
      expect(prClientA.createCalls).toBe(1);
      expect(prClientA.updateCalls).toBe(1);
      expect(mergeCallsA).toBe(1);
      expect(resA.ciChecks.map((c) => c.status)).toEqual(["failed", "green"]);
    } finally {
      fakeT3A.stop();
    }

    // Case B: CI fails beyond limit -> Stop leaving PR open, 0 merge calls
    const stateB = join(caseDir, "state-b");
    const fakeT3B = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        const headMatch = msg.match(/- Head commit: `([0-9a-f]{40})`/u);
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headMatch?.[1] ?? sha1, findings: [] };
      },
    });
    const prClientB = new FakePrClient();
    prClientB.checkResponder = ({ headSha }) => ({
      headSha,
      state: "failed",
      checks: [{ name: "gate", status: "COMPLETED", conclusion: "FAILURE" }],
      failingChecks: ["gate (FAILURE)"],
      summary: "1/1 check(s) failed: gate (FAILURE)",
    });
    let mergeCallsB = 0;

    try {
      const initB = initializeRun({
        requestBytes: Buffer.from("CI limit stop path.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-ci-b",
        stateDir: stateB,
        mcpUrl: fakeT3B.mcpUrl,
        mode: "full",
      });
      const resB = await runPipeline(initB.runId, {
        stateDir: stateB,
        mcpUrl: fakeT3B.mcpUrl,
        token: fakeT3B.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: prClientB,
        mergeRunner: {
          async mergePr() {
            mergeCallsB += 1;
            return {
              merged: true,
              mergeCommitSha: "cccccccccccccccccccccccccccccccccccccccc",
              method: "merge",
              alreadyMerged: false,
            };
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: sha1, branch: "feat/ci-test", baseBranch: "main" }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        fixRunner: () => ({ headSha: sha2 }),
        integrityScanner: () => ({ flags: [] }),
        maxCiFixRounds: 1,
        ciPollIntervalMs: 0,
      });

      expect(resB.status).toBe("stopped");
      expect(resB.runStopped?.stopReason).toBe("ci_fix_limit_reached");
      expect(resB.runStopped?.prUrl).toBe("https://github.com/BrettHamlin/tstack/pull/101");
      expect(mergeCallsB).toBe(0);
      expect(prClientB.pr?.state).toBe("OPEN");
    } finally {
      fakeT3B.stop();
    }
  });

  test("crash-resume idempotency across pr, ci_wait, and merge never opens duplicate PR or double-merges", async () => {
    const caseDir = join(tmpDir, "crash-pr-merge");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/idempotent-pr"], repoDir);
    const buildSha = commitFile(repoDir, "app.ts", "export const answer = 7;\n", "build");
    const mergeSha = "dddddddddddddddddddddddddddddddddddddddd";

    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: buildSha, findings: [] };
      },
    });
    const issueFiler = new InMemoryIssueFiler();
    const prClient = new FakePrClient();
    let mergeCalls = 0;
    const mergeRunner: MergeRunner = {
      async mergePr() {
        mergeCalls += 1;
        prClient.pr = { ...prClient.pr!, state: "MERGED", headSha: buildSha, mergeCommitSha: mergeSha };
        return { merged: true, mergeCommitSha: mergeSha, method: "merge", alreadyMerged: false };
      },
    };

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Test crash idempotency in PR and merge.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-idem",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      const sharedOpts = {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: buildSha, branch: "feat/idempotent-pr", baseBranch: "main" }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      };

      await expect(
        runPipeline(init.runId, {
          ...sharedOpts,
          onCheckpoint: (pt) => {
            if (pt === "after_created:pr") throw new Error("crash after PR created");
          },
        }),
      ).rejects.toThrow("crash after PR created");
      expect(prClient.createCalls).toBe(1);

      await expect(
        runPipeline(init.runId, {
          ...sharedOpts,
          onCheckpoint: (pt) => {
            if (pt === "after_side_effect:merge") throw new Error("crash after merge executed");
          },
        }),
      ).rejects.toThrow("crash after merge executed");
      expect(prClient.createCalls).toBe(1);
      expect(mergeCalls).toBe(1);

      const finalState = await runPipeline(init.runId, sharedOpts);
      expect(finalState.status).toBe("completed");
      expect(prClient.createCalls).toBe(1);
      expect(mergeCalls).toBe(1);
      expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
      expect(finalState.merge?.alreadyMerged).toBe(true);
      expect(replayJournal(init.runPaths.journalPath).state.merge?.mergeCommitSha).toBe(mergeSha);
    } finally {
      fakeT3.stop();
    }
  });

  test("GhPrClient, evaluateStatusCheckRollup, KeytoolGrader, branch push guards, and GateMergeRunner enforce exact rules", async () => {
    const head = "1".repeat(40);
    // Strict rollup: missing head -> pending, mismatched head -> pending, empty [] -> pending, malformed -> throws!
    expect(evaluateStatusCheckRollup([], head, undefined).state).toBe("pending");
    expect(evaluateStatusCheckRollup([], head, "2".repeat(40)).state).toBe("pending");
    expect(evaluateStatusCheckRollup([], head, head).state).toBe("pending");
    expect(() => evaluateStatusCheckRollup(null, head, head)).toThrow(/malformed non-array statusCheckRollup/iu);
    expect(
      evaluateStatusCheckRollup([{ name: "ci", status: "IN_PROGRESS", conclusion: null }], head, head).state,
    ).toBe("pending");
    expect(
      evaluateStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }], head, head).state,
    ).toBe("failed");
    expect(
      evaluateStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], head, head).state,
    ).toBe("green");

    // Protected branch, remote default branch ('trunk'), & mismatched SHA push guards
    expect(() => assertValidFeatureBranch("main", "main")).toThrow(/protected\/base\/default branch/iu);
    expect(() => assertValidFeatureBranch("release", "release")).toThrow(/protected\/base\/default branch/iu);
    expect(() => assertValidFeatureBranch("trunk", "release", "trunk")).toThrow(/protected\/base\/default branch/iu);
    const guardBare = join(tmpDir, "push-guard-trunk-origin.git");
    mkdirSync(guardBare, { recursive: true });
    runGit(["init", "--bare", "-b", "trunk"], guardBare);
    const guardRepo = join(tmpDir, "push-guard-repo");
    mkdirSync(guardRepo, { recursive: true });
    runGit(["init", "-b", "trunk"], guardRepo);
    runGit(["config", "user.name", "tstack-test"], guardRepo);
    runGit(["config", "user.email", "test@example.invalid"], guardRepo);
    runGit(["remote", "add", "origin", guardBare], guardRepo);
    const guardBase = commitFile(guardRepo, "README.md", "# trunk\n", "init");
    runGit(["push", "-u", "origin", "trunk"], guardRepo);
    expect(() =>
      defaultPushBranch({ repoRoot: guardRepo, branch: "trunk", baseBranch: "release", headSha: guardBase }),
    ).toThrow(/protected\/base\/default branch/iu);
    runGit(["checkout", "-b", "feat/guard"], guardRepo);
    expect(() =>
      defaultPushBranch({ repoRoot: guardRepo, branch: "feat/guard", baseBranch: "release", headSha: "9".repeat(40) }),
    ).toThrow(/does not match journaled headSha/iu);
    expect(guardBase.length).toBe(40);

    // GhPrClient passes bare branch name to `gh pr list --head`, requires complete identity metadata, and ignores foreign forks
    const ghCalls: Array<ReadonlyArray<string>> = [];
    const ghPrClient = new GhPrClient({
      runGh: (args, stdin) => {
        ghCalls.push(args);
        if (args[0] === "pr" && args[1] === "list") {
          const headIdx = args.indexOf("--head");
          expect(headIdx).toBeGreaterThan(-1);
          expect(args[headIdx + 1]).toBe("feat/x");
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                // Incomplete identity metadata MUST NOT match!
                number: 43,
                url: "https://github.com/BrettHamlin/tstack/pull/43",
                state: "OPEN",
                headRefOid: head,
                body: runIdPrMarker("run-1"),
              },
              {
                number: 44,
                url: "https://github.com/BrettHamlin/tstack/pull/44",
                state: "OPEN",
                headRefOid: head,
                headRefName: "feat/x",
                baseRefName: "main",
                headRepository: { name: "tstack" },
                headRepositoryOwner: { login: "other-fork" },
                body: runIdPrMarker("run-1"),
              },
              {
                number: 55,
                url: "https://github.com/BrettHamlin/tstack/pull/55",
                state: "OPEN",
                headRefOid: head,
                headRefName: "feat/x",
                baseRefName: "main",
                headRepository: { name: "tstack" },
                headRepositoryOwner: { login: "BrettHamlin" },
                body: runIdPrMarker("run-1"),
              },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "create") {
          expect(args).toContain("BrettHamlin:feat/x");
          expect(Buffer.from(stdin ?? []).toString("utf8")).toContain("body text");
          return { exitCode: 0, stdout: "https://github.com/BrettHamlin/tstack/pull/55\n", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              number: 55,
              url: "https://github.com/BrettHamlin/tstack/pull/55",
              state: "OPEN",
              headRefOid: head,
              mergeCommit: null,
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const found = await ghPrClient.findExistingPr({
      repo: "BrettHamlin/tstack",
      branch: "feat/x",
      baseBranch: "main",
      runId: "run-1",
    });
    expect(found?.number).toBe(55);
    const created = await ghPrClient.createPr({
      repo: "BrettHamlin/tstack",
      branch: "feat/x",
      baseBranch: "main",
      title: "Test PR",
      body: "body text",
    });
    expect(created.number).toBe(55);
    expect(ghCalls.every((args) => args.includes("--repo") && args.includes("BrettHamlin/tstack"))).toBe(true);

    // KeytoolGrader rejects empty {} receipt on exit 0 AND rejects same-family oracles
    const emptyReceiptGrader = new KeytoolGrader({ runCommand: () => ({ exitCode: 0, stdout: "{}", stderr: "" }) });
    await expect(
      emptyReceiptGrader.grade({
        runId: "r1",
        repoRoot: tmpDir,
        baseCommitSha: "a".repeat(40),
        headCommitSha: "b".repeat(40),
        requestSha256: "c".repeat(64),
        oracles: [
          { id: "a", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "1", runnerCommand: ["echo"] },
          { id: "b", family: "google", provider: "antigravity", model: "gemini-4-neon", oracleSha256: "2", runnerCommand: ["echo"] },
        ],
        trackedFiles: [],
        attempt: 1,
      }),
    ).rejects.toThrow(/missing required boolean 'accepted'/iu);

    // KeytoolGrader.isConfigured() enforces exclusive inputsPath vs inputGen and old-code-grade baseRunner
    expect(
      new KeytoolGrader({
        mode: "oracle-grade",
        runnerCommand: "echo c",
        inputsPath: "/tmp/in.json",
        inputGen: "echo gen",
      }).isConfigured(),
    ).toBe(false);
    expect(
      new KeytoolGrader({
        mode: "old-code-grade",
        runnerCommand: "echo c",
        inputsPath: "/tmp/in.json",
      }).isConfigured(),
    ).toBe(false);
    expect(
      new KeytoolGrader({
        mode: "old-code-grade",
        baseRunnerCommand: "echo base",
        runnerCommand: "echo c",
        inputsPath: "/tmp/in.json",
      }).isConfigured(),
    ).toBe(true);

    const badGrader = new KeytoolGrader({ runCommand: () => ({ exitCode: 0, stdout: "{}", stderr: "" }) });
    await expect(
      badGrader.grade({
        runId: "r1",
        repoRoot: tmpDir,
        baseCommitSha: "a".repeat(40),
        headCommitSha: "b".repeat(40),
        requestSha256: "c".repeat(64),
        oracles: [
          { id: "a", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "1", runnerCommand: ["echo"] },
          { id: "b", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "2", runnerCommand: ["echo"] },
        ],
        trackedFiles: [],
        attempt: 1,
      }),
    ).rejects.toThrow(/cross-family violation/iu);
  });

  test("live T3 wire compatibility: checker schemas omit forbidden JSON Schema 'pattern' and accept outputless Antigravity dynamic_tool items strictly once matching waited.output", async () => {
    const containsPatternKey = (node: unknown): boolean => {
      if (typeof node !== "object" || node === null) return false;
      if (Array.isArray(node)) return node.some(containsPatternKey);
      const rec = node as Record<string, unknown>;
      if ("pattern" in rec) return true;
      return Object.values(rec).some(containsPatternKey);
    };
    for (const role of CHECKER_ROLES) {
      expect(containsPatternKey(getCheckerOutputSchema(role))).toBe(false);
    }

    const caseDir = join(tmpDir, "agy-outputless-submit");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    const { lock } = loadLockFile();
    const validKeyOut: KeyWriterOutput = { status: "no_contract", oracle_command: null, rules: [], reason: "prose only" };
    const differentValidKeyOut = { status: "no_contract", oracle_command: null, rules: [], reason: "different reason" };
    const invalidKeyOut = { status: "contract", oracle_command: null, rules: [], reason: "missing oracle" };

    const init = initializeRun({
      requestBytes: Buffer.from("Prose typo fix.\n", "utf8"),
      repoRoot: repoDir,
      repoSlug: "BrettHamlin/tstack",
      baseSha,
      projectId: "proj-agy",
      stateDir,
    });

    const fakeT3 = startFakeT3Server({ defaultOutput: validKeyOut });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    await client.initialize();
    try {
      const briefOk = assembleBrief({
        runDir: init.runPaths.runDir,
        expectedRequestSha256: init.requestSha256,
        role: "key_writer_b",
        briefId: "agy-one-valid",
        baseSha,
      });
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          { status: "completed", output: invalidKeyOut, omitToolOutput: true },
          { status: "completed", output: validKeyOut, omitToolOutput: true },
        ],
      });
      const res = await runChecker({
        runId: init.runId,
        runDir: init.runPaths.runDir,
        repoRoot: repoDir,
        role: "key_writer_b",
        commitSha: baseSha,
        brief: briefOk,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(res.output).toEqual(validKeyOut);

      // Fix H: Trust T3's own output receipt (non-null waited.output) even for large truncated
      // input-first Antigravity payloads whose inner JSON contains "name"/"toolName" keys!
      const briefLarge = assembleBrief({
        runDir: init.runPaths.runDir,
        expectedRequestSha256: init.requestSha256,
        role: "key_writer_b",
        briefId: "agy-large-truncated-receipt",
        baseSha,
      });
      const largeKeyOut = {
        ...validKeyOut,
        reason: `{"name":"inner_key","toolName":"inner_tool"} ${"a".repeat(25_000)}`,
      };
      const largeLaunchesBefore = fakeT3.launchedThreads.length;
      const largeSendsBefore = fakeT3.calls.filter((c) => c.toolName === "t3_thread_send").length;
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          { status: "completed", output: largeKeyOut, omitToolOutput: true, inputFirst: true },
        ],
      });
      const largeRes = await runChecker({
        runId: init.runId,
        runDir: init.runPaths.runDir,
        repoRoot: repoDir,
        role: "key_writer_b",
        commitSha: baseSha,
        brief: briefLarge,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(largeRes.output).toEqual(largeKeyOut);
      expect(fakeT3.launchedThreads.length - largeLaunchesBefore).toBe(1);
      expect(fakeT3.calls.filter((c) => c.toolName === "t3_thread_send").length - largeSendsBefore).toBe(0);
      expect(fakeT3.projects.size).toBe(0);

      // When T3 returns null output (no accepted t3_submit_output) across repair + retry,
      // Fix H stops with CheckerNoOutputError and preserves the failed checker's projects!
      const briefNoOut = assembleBrief({
        runDir: init.runPaths.runDir,
        expectedRequestSha256: init.requestSha256,
        role: "key_writer_b",
        briefId: "agy-null-output",
        baseSha,
      });
      fakeT3.setDefaultOutput(null);
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        remaining: 2,
        submissions: [],
        clearOutput: true,
        assistantMessage: "Finished in prose without submitting.",
      });
      fakeT3.injectFault("t3_thread_send", {
        kind: "activity_submissions",
        remaining: 2,
        submissions: [],
        clearOutput: true,
        assistantMessage: "Still forgot to call t3_submit_output.",
      });
      let nullOutErr: unknown;
      try {
        await runChecker({
          runId: init.runId,
          runDir: init.runPaths.runDir,
          repoRoot: repoDir,
          role: "key_writer_b",
          commitSha: baseSha,
          brief: briefNoOut,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
      } catch (err) {
        nullOutErr = err;
      }
      expect(nullOutErr).toBeInstanceOf(CheckerNoOutputError);
      expect(fakeT3.projects.size).toBe(2);
    } finally {
      await client.close();
      fakeT3.stop();
    }
  });

  test("Round 2 regressions: stalled replacement-SHA review resumes on B, issue recovery avoids duplicates, CI failure crash recovers without double-count, unrelated open PR blocks push, and approval_required stops cleanly", async () => {
    const caseDir = join(tmpDir, "round2-regressions");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/r2-reg"], repoDir);
    const shaA = commitFile(repoDir, "app.ts", "export const v = 1;\n", "commit A");
    const shaB = commitFile(repoDir, "app.ts", "export const v = 2;\n", "commit B");
    const mergeSha = "cccccccccccccccccccccccccccccccccccccccc";

    // 1. Stalled review of CI replacement SHA B MUST resume review on B (never reuse A's approval!)
    //    AND transient issue verification error MUST NOT create a duplicate issue on resume!
    //    AND crash after ci_check_recorded (before pending_fix_started) MUST NOT double-count against maxCiFixRounds=1!
    //    AND missing GitHub approval stops cleanly with approval_required and resumes once approved!
    let issueCreateCount = 0;
    let failFirstVerify = true;
    const flakyIssueFiler: IssueFiler = {
      async fileRequestIssue(input) {
        const created = await this.createRequestIssue!(input);
        return this.verifyRequestIssue!({
          repo: input.repo,
          number: created.number,
          requestBytes: input.requestBytes,
          requestSha256: input.requestSha256,
        });
      },
      async createRequestIssue(input) {
        issueCreateCount += 1;
        return {
          number: 101,
          url: `https://github.com/${input.repo}/issues/101`,
          createdAt: "2026-12-03T18:00:00Z",
          repo: input.repo,
          bodySha256: input.requestSha256,
        };
      },
      async verifyRequestIssue(input) {
        if (failFirstVerify) {
          failFirstVerify = false;
          throw new Error("Transient GitHub 502 verifying issue");
        }
        return {
          number: input.number,
          url: `https://github.com/${input.repo}/issues/${input.number}`,
          createdAt: "2026-12-03T18:00:00Z",
          repo: input.repo,
          bodySha256: input.requestSha256,
        };
      },
    };

    let reviewerCalls = 0;
    let stallSecondReviewOnce = true;
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        reviewerCalls += 1;
        return {
          verdict: "APPROVE",
          reviewed_base: baseSha,
          reviewed_head: reviewerCalls === 1 ? shaA : shaB,
          findings: [],
        };
      },
    });
    const prClient = new FakePrClient();
    let ciPollsOnA = 0;
    prClient.checkResponder = (query) => {
      if (query.headSha === shaA) {
        ciPollsOnA += 1;
        return {
          headSha: shaA,
          state: "failed",
          checks: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
          failingChecks: ["ci (FAILURE)"],
          summary: "ci failed on A",
        };
      }
      return {
        headSha: shaB,
        state: "green",
        checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        failingChecks: [],
        summary: "ci green on B",
      };
    };
    let blockApprovalOnce = true;
    const gateMergeRunner = new GateMergeRunner({
      prClient,
      execCmd: () => {
        if (blockApprovalOnce) {
          blockApprovalOnce = false;
          return {
            exitCode: 1,
            stdout: "FAIL merge_state: mergeStateStatus BLOCKED: a required approval is missing (reviewDecision REVIEW_REQUIRED); ask the user\nGATE FAIL\n",
            stderr: "gate: not merging\n",
          };
        }
        prClient.pr = {
          ...prClient.pr!,
          state: "MERGED",
          mergeCommitSha: mergeSha,
        };
        return { exitCode: 0, stdout: "gate: merge requested\n", stderr: "" };
      },
    });
    const pushedShas: string[] = [];

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Round 2 regressions test.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-r2-reg",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      const sharedOpts = {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: flakyIssueFiler,
        prClient,
        mergeRunner: gateMergeRunner,
        pushBranch: ({ headSha }: { readonly headSha: string }) => {
          pushedShas.push(headSha);
        },
        buildRunner: () => ({ headSha: shaA, branch: "feat/r2-reg", baseBranch: "main" }),
        fixRunner: () => ({ headSha: shaB, claims: ["Fixed CI on B"] }),
        integrityScanner: () => ({ flags: [] }),
        maxCiFixRounds: 1,
        ciPollIntervalMs: 0,
      };

      // Step 1: Transient issue verify failure after create -> stops resumably (never run_failed), then resume MUST NOT re-create issue!
      const issueErrStopped = await runPipeline(init.runId, sharedOpts);
      expect(issueErrStopped.status).toBe("stopped");
      expect(issueErrStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
      expect(issueErrStopped.runStopped?.stage).toBe("issue");
      expect(issueErrStopped.runStopped?.error).toBe("Transient GitHub 502 verifying issue");
      expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);
      expect(issueCreateCount).toBe(1);

      // Step 2: Resume -> runs through A, fails CI on A, fixes to B, and stalls during round 2 review on B!
      // Inject stall right after round 1 approves A (so round 2 review on B stalls on approval).
      let injectedStall = false;
      const stalledOnB = await runPipeline(init.runId, {
        ...sharedOpts,
        onCheckpoint: (cp) => {
          if (cp === "after_stage:pr" && !injectedStall && stallSecondReviewOnce) {
            injectedStall = true;
            stallSecondReviewOnce = false;
            fakeT3.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });
          }
        },
      });
      expect(issueCreateCount).toBe(1);
      expect(stalledOnB.status).toBe("stopped");
      expect(stalledOnB.runStopped?.stage).toBe("review");
      expect(stalledOnB.runStopped?.stopReason).toBe("stalled_on_approval");
      // Replacement SHA B MUST NOT have been pushed before review approval!
      expect(pushedShas).toEqual([shaA]);

      // Clear pending approval on the stalled review thread and resume!
      fakeT3.setThreadState(stalledOnB.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });
      const stoppedOnApproval = await runPipeline(init.runId, sharedOpts);
      // Review on B completed -> pushed B -> CI green -> merge stopped cleanly on missing GitHub approval!
      expect(stoppedOnApproval.status).toBe("stopped");
      expect(stoppedOnApproval.runStopped?.stopReason).toBe("approval_required");
      expect(stoppedOnApproval.reviewLoop?.approved?.headSha).toBe(shaB);
      expect(pushedShas).toEqual([shaA, shaB]);

      // Step 3: Resume after GitHub approval -> completes and clears prior stop!
      const done = await runPipeline(init.runId, sharedOpts);
      expect(done.status).toBe("completed");
      expect(done.runStopped).toBeUndefined();
      expect(done.merge?.mergeCommitSha).toBe(mergeSha);
      expect(reviewerCalls).toBe(2);
      expect(ciPollsOnA).toBe(1);

      // Step 3b: Crash after ci_check_recorded (before pending_fix_started) recovers without re-polling or double-counting!
      const ciCrashStateDir = join(caseDir, "state-ci-crash");
      const ciCrashInit = initializeRun({
        requestBytes: Buffer.from("CI failure crash recovery.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-ci-crash",
        stateDir: ciCrashStateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const ciCrashPrClient = new FakePrClient();
      let crashPollsOnA = 0;
      ciCrashPrClient.checkResponder = (query) => {
        if (query.headSha === shaA) {
          crashPollsOnA += 1;
          return {
            headSha: shaA,
            state: "failed",
            checks: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
            failingChecks: ["ci (FAILURE)"],
            summary: "ci failed on A",
          };
        }
        return {
          headSha: shaB,
          state: "green",
          checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
          failingChecks: [],
          summary: "ci green on B",
        };
      };
      let failFixDispatchOnce = true;
      let crashReviewerCalls = 0;
      const crashFakeT3 = startFakeT3Server({
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
          }
          crashReviewerCalls += 1;
          return {
            verdict: "APPROVE",
            reviewed_base: baseSha,
            reviewed_head: crashReviewerCalls === 1 ? shaA : shaB,
            findings: [],
          };
        },
      });
      try {
        const crashOpts = {
          stateDir: ciCrashStateDir,
          mcpUrl: crashFakeT3.mcpUrl,
          token: crashFakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: ciCrashPrClient,
          mergeRunner: {
            mergePr: async () => ({ merged: true, mergeCommitSha: mergeSha, method: "merge" as const, alreadyMerged: false }),
          },
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: shaA, branch: "feat/r2-reg", baseBranch: "main" }),
          fixRunner: () => {
            if (failFixDispatchOnce) {
              failFixDispatchOnce = false;
              throw new Error("Simulated crash right after ci_check_recorded");
            }
            return { headSha: shaB, claims: ["Fixed CI on B"] };
          },
          integrityScanner: () => ({ flags: [] }),
          maxCiFixRounds: 1,
          ciPollIntervalMs: 0,
        };
        const fixErrStopped = await runPipeline(ciCrashInit.runId, crashOpts);
        expect(fixErrStopped.status).toBe("stopped");
        expect(fixErrStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
        expect(fixErrStopped.runStopped?.error).toBe("Simulated crash right after ci_check_recorded");
        expect(parseJournalFile(ciCrashInit.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(
          false,
        );
        // Explicitly simulate crashing BEFORE pending_fix_started was written by truncating back to ci_check_recorded!
        const rawLines = readFileSync(ciCrashInit.runPaths.journalPath, "utf8").trim().split(/\r?\n/u);
        const ciIdx = rawLines.findIndex((l) => JSON.parse(l).type === "ci_check_recorded");
        expect(ciIdx).toBeGreaterThan(-1);
        writeFileSync(ciCrashInit.runPaths.journalPath, `${rawLines.slice(0, ciIdx + 1).join("\n")}\n`);
        expect(replayJournal(ciCrashInit.runPaths.journalPath).state.pendingFix).toBeUndefined();
        expect(crashPollsOnA).toBe(1);
        const recovered = await runPipeline(ciCrashInit.runId, crashOpts);
        expect(recovered.status).toBe("completed");
        // Resuming from ci_check_recorded (with NO pending_fix_started) MUST NOT re-poll shaA or double-count!
        expect(crashPollsOnA).toBe(1);
      } finally {
        crashFakeT3.stop();
      }

      // Step 4: Pre-push check refuses to push for unrelated PR, retargeted PR (with run marker!), and incomplete metadata!
      const unrelatedStateDir = join(caseDir, "state-unrelated-pr");
      const unrelatedInit = initializeRun({
        requestBytes: Buffer.from("Unrelated PR guard.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-unrelated",
        stateDir: unrelatedStateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let unrelatedPushed = false;
      const makeGuardedPrClient = (openPr: PullRequestInfo): PrClient => ({
        listOpenPrsForBranch: async () => [openPr],
        findExistingPr: async () => null,
        createPr: prClient.createPr.bind(prClient),
        updatePr: prClient.updatePr.bind(prClient),
        getPr: prClient.getPr.bind(prClient),
        getCheckRuns: prClient.getCheckRuns.bind(prClient),
      });
      // 4a. Unrelated open PR (missing marker)
      const unrelatedStopped = await runPipeline(unrelatedInit.runId, {
        stateDir: unrelatedStateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: makeGuardedPrClient({
          number: 999,
          url: "https://github.com/BrettHamlin/tstack/pull/999",
          state: "OPEN",
          headSha: shaA,
          headRefName: "feat/r2-reg",
          baseRefName: "main",
          headRepoOwner: "BrettHamlin",
          headRepoName: "tstack",
          body: "Unrelated manual PR with no run marker",
        }),
        pushBranch: () => {
          unrelatedPushed = true;
        },
        buildRunner: () => ({ headSha: shaB, branch: "feat/r2-reg", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
      });
      expect(unrelatedStopped.status).toBe("stopped");
      expect(unrelatedStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
      expect(unrelatedStopped.runStopped?.error).toBe(
        `Refusing to push branch 'feat/r2-reg': open PR #999 (https://github.com/BrettHamlin/tstack/pull/999) on BrettHamlin/tstack:feat/r2-reg does not match expected base 'main' and run marker '${runIdPrMarker(unrelatedInit.runId)}'.`,
      );
      expect(parseJournalFile(unrelatedInit.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(
        false,
      );
      expect(unrelatedPushed).toBe(false);

      // 4b. Retargeted PR (has run marker, wrong baseRefName) -> refused BEFORE push!
      const retargetedStopped = await runPipeline(unrelatedInit.runId, {
        stateDir: unrelatedStateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: makeGuardedPrClient({
          number: 998,
          url: "https://github.com/BrettHamlin/tstack/pull/998",
          state: "OPEN",
          headSha: shaA,
          headRefName: "feat/r2-reg",
          baseRefName: "release",
          headRepoOwner: "BrettHamlin",
          headRepoName: "tstack",
          body: runIdPrMarker(unrelatedInit.runId),
        }),
        pushBranch: () => {
          unrelatedPushed = true;
        },
        buildRunner: () => ({ headSha: shaB, branch: "feat/r2-reg", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
      });
      expect(retargetedStopped.status).toBe("stopped");
      expect(retargetedStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
      expect(retargetedStopped.runStopped?.error).toBe(
        `Refusing to push branch 'feat/r2-reg': open PR #998 (https://github.com/BrettHamlin/tstack/pull/998) on BrettHamlin/tstack:feat/r2-reg does not match expected base 'main' and run marker '${runIdPrMarker(unrelatedInit.runId)}'.`,
      );
      expect(parseJournalFile(unrelatedInit.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(
        false,
      );
      expect(unrelatedPushed).toBe(false);

      // 4c. Incomplete PR metadata -> refused BEFORE push!
      const incompleteStopped = await runPipeline(unrelatedInit.runId, {
        stateDir: unrelatedStateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: makeGuardedPrClient({
          number: 997,
          url: "https://github.com/BrettHamlin/tstack/pull/997",
          state: "OPEN",
          headSha: shaA,
        }),
        pushBranch: () => {
          unrelatedPushed = true;
        },
        buildRunner: () => ({ headSha: shaB, branch: "feat/r2-reg", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
      });
      expect(incompleteStopped.status).toBe("stopped");
      expect(incompleteStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
      expect(incompleteStopped.runStopped?.error).toBe(
        `Refusing to push branch 'feat/r2-reg': open PR #997 (https://github.com/BrettHamlin/tstack/pull/997) returned incomplete identity metadata.`,
      );
      expect(parseJournalFile(unrelatedInit.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(
        false,
      );
      expect(unrelatedPushed).toBe(false);

      // Step 5: Rename out of a covered sweep_paths directory STILL triggers required sweep!
      const renameRepo = join(caseDir, "rename-sweep-repo");
      initGitRepo(renameRepo);
      mkdirSync(join(renameRepo, "covered"), { recursive: true });
      writeFileSync(join(renameRepo, "checkpoints.json"), JSON.stringify({ sweep_paths: ["covered/"] }) + "\n");
      writeFileSync(join(renameRepo, "covered", "mod.ts"), "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n");
      runGit(["add", "checkpoints.json", "covered/mod.ts"], renameRepo);
      runGit(["commit", "-m", "add covered file"], renameRepo);
      const renameBaseSha = runGit(["rev-parse", "HEAD"], renameRepo);
      runGit(["checkout", "-b", "feat/rename-out"], renameRepo);
      mkdirSync(join(renameRepo, "other"), { recursive: true });
      runGit(["mv", "covered/mod.ts", "other/mod.ts"], renameRepo);
      runGit(["commit", "-m", "move file out of covered dir"], renameRepo);
      const renameHeadSha = runGit(["rev-parse", "HEAD"], renameRepo);
      const renameStateDir = join(caseDir, "state-rename");
      const renameInit = initializeRun({
        requestBytes: Buffer.from("Move mod.ts out of covered/.\n", "utf8"),
        repoRoot: renameRepo,
        repoSlug: "BrettHamlin/tstack",
        baseSha: renameBaseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-rename",
        stateDir: renameStateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const renameRes = await runPipeline(renameInit.runId, {
        stateDir: renameStateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        buildRunner: () => ({ headSha: renameHeadSha, branch: "feat/rename-out", baseBranch: "main" }),
      });
      expect(renameRes.status).toBe("stopped");
      expect(renameRes.runStopped?.stopReason).toBe("sweep_adapter_required");

      // Step 6: External merge after approval_required refusal MUST record externalMerge=true (never gate merge)!
      const extStateDir = join(caseDir, "state-ext-after-refusal");
      const extInit = initializeRun({
        requestBytes: Buffer.from("External merge after refusal.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-ext-refusal",
        stateDir: extStateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const extPrClient = new FakePrClient();
      const extGateRunner = new GateMergeRunner({
        prClient: extPrClient,
        execCmd: () => ({
          exitCode: 1,
          stdout: "FAIL merge_state: mergeStateStatus BLOCKED: a required approval is missing (reviewDecision REVIEW_REQUIRED); ask the user\nGATE FAIL\n",
          stderr: "gate: not merging\n",
        }),
      });
      const extStopped = await runPipeline(extInit.runId, {
        stateDir: extStateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: extPrClient,
        mergeRunner: extGateRunner,
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: shaB, branch: "feat/r2-reg", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });
      expect(extStopped.status).toBe("stopped");
      expect(extStopped.runStopped?.stopReason).toBe("approval_required");
      // Owner manually merges on GitHub instead of approving & letting gate merge run!
      extPrClient.pr = { ...extPrClient.pr!, state: "MERGED", mergeCommitSha: mergeSha };
      const extResumed = await runPipeline(extInit.runId, {
        stateDir: extStateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: extPrClient,
        mergeRunner: extGateRunner,
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: shaB, branch: "feat/r2-reg", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });
      expect(extResumed.status).toBe("completed");
      expect(extResumed.merge?.externalMerge).toBe(true);
      expect(extResumed.merge?.method).toBe("external");
    } finally {
      fakeT3.stop();
    }
  });

  test("Fix F (unit): policy resolution, required-check app identity, and SKIPPED/failed precedence", async () => {
    const head = "a".repeat(40);

    // 1. Required check with integrationId: spoofed check from wrong app does NOT satisfy it!
    const spoofed = evaluateStatusCheckRollup(
      [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
      head,
      head,
      {
        requiredChecks: [{ context: "gate", integrationId: 15368 }],
        checkRunsWithApp: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS", appId: 99999 }],
      },
    );
    expect(spoofed.state).toBe("pending");
    expect(spoofed.missingRequiredChecks).toEqual(["gate (app 15368)"]);

    // Matching required check with exact integrationId passes!
    const authentic = evaluateStatusCheckRollup(
      [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
      head,
      head,
      {
        requiredChecks: [{ context: "gate", integrationId: 15368 }],
        checkRunsWithApp: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS", appId: 15368 }],
      },
    );
    expect(authentic.state).toBe("green");

    // Sol R3 S7: GitHub treats SKIPPED as passing for required checks; absent required checks remain pending.
    const requiredSkipped = evaluateStatusCheckRollup(
      [{ name: "gate", status: "COMPLETED", conclusion: "SKIPPED" }],
      head,
      head,
      { requiredChecks: [{ context: "gate", integrationId: null }] },
    );
    expect(requiredSkipped.state).toBe("green");
    const requiredMissing = evaluateStatusCheckRollup(
      [],
      head,
      head,
      { requiredChecks: [{ context: "gate", integrationId: null }] },
    );
    expect(requiredMissing.state).toBe("pending");
    expect(requiredMissing.missingRequiredChecks).toEqual(["gate"]);

    // Completed failure MUST NOT be masked as pending by a missing required check when no check is pending.
    const failedWithMissingRequired = evaluateStatusCheckRollup(
      [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }],
      head,
      head,
      { requiredChecks: [{ context: "gate", integrationId: null }] },
    );
    expect(failedWithMissingRequired.state).toBe("failed");
    expect(failedWithMissingRequired.failingChecks).toEqual(["lint (FAILURE)"]);
    expect(failedWithMissingRequired.missingRequiredChecks).toEqual(["gate"]);

    // Even when statusCheckRollup is empty, a completed failure in checkRunsWithApp MUST NOT be masked as pending!
    const emptyRollupFailedApp = evaluateStatusCheckRollup([], head, head, {
      requiredChecks: [
        { context: "lint", integrationId: 15368 },
        { context: "gate", integrationId: 15368 },
      ],
      checkRunsWithApp: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE", appId: 15368 }],
    });
    expect(emptyRollupFailedApp.state).toBe("failed");
    expect(emptyRollupFailedApp.failingChecks).toEqual(["lint (app 15368) (REQUIRED_FAILED)"]);
    expect(emptyRollupFailedApp.missingRequiredChecks).toEqual(["gate (app 15368)"]);

    // 2. GhPrClient.getChecksPolicy: definitive unprotected vs ambiguous 404/403 vs ruleset+protection required checks
    const unprotectedClient = new GhPrClient({
      runGh: (args) => {
        const endpoint = args[2] ?? "";
        if (endpoint.includes("/rules/branches/")) {
          return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n[]", stderr: "" };
        }
        if (endpoint.includes("/protection/required_status_checks")) {
          return {
            exitCode: 1,
            stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Branch not protected"}',
            stderr: "gh: Branch not protected (HTTP 404)",
          };
        }
        if (endpoint.includes("/actions/permissions")) {
          return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"enabled":false}', stderr: "" };
        }
        return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n{}", stderr: "" };
      },
    });
    const unprotectedPolicy = await unprotectedClient.getChecksPolicy({
      repo: "BrettHamlin/no-ci",
      baseBranch: "main",
      headSha: head,
    });
    expect(unprotectedPolicy.requiredPolicyResolved).toBe(true);
    expect(unprotectedPolicy.requiredChecks).toEqual([]);
    expect(unprotectedPolicy.actionsEnabled).toBe(false);
    expect(unprotectedPolicy.activeWorkflowCount).toBe(0);

    const ambiguous404Client = new GhPrClient({
      runGh: (args) => {
        const endpoint = args[2] ?? "";
        if (endpoint.includes("/rules/branches/")) {
          return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n[]", stderr: "" };
        }
        if (endpoint.includes("/protection/required_status_checks")) {
          return {
            exitCode: 1,
            stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}',
            stderr: "gh: Not Found (HTTP 404)",
          };
        }
        return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n{}", stderr: "" };
      },
    });
    const ambiguousPolicy = await ambiguous404Client.getChecksPolicy({
      repo: "BrettHamlin/private-no-perm",
      baseBranch: "main",
      headSha: head,
    });
    expect(ambiguousPolicy.requiredPolicyResolved).toBe(false);

    const rulesetClient = new GhPrClient({
      runGh: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              headRefOid: head,
              statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
            }),
            stderr: "",
          };
        }
        const endpoint = args[2] ?? "";
        if (endpoint.includes("/rules/branches/")) {
          return {
            exitCode: 0,
            stdout:
              'HTTP/2.0 200 OK\r\n\r\n[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci","integration_id":15368}]}}]',
            stderr: "",
          };
        }
        if (endpoint.includes("/protection/required_status_checks")) {
          return {
            exitCode: 1,
            stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Branch not protected"}',
            stderr: "",
          };
        }
        if (endpoint.includes("/check-runs")) {
          return {
            exitCode: 0,
            stdout:
              'HTTP/2.0 200 OK\r\n\r\n{"check_runs":[{"name":"ci","status":"completed","conclusion":"success","app":{"id":15368}}]}',
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"enabled":true,"workflows":[]}', stderr: "" };
      },
    });
    const rulesetPolicy = await rulesetClient.getChecksPolicy({
      repo: "BrettHamlin/ruleset-repo",
      baseBranch: "main",
      headSha: head,
    });
    expect(rulesetPolicy.requiredPolicyResolved).toBe(true);
    expect(rulesetPolicy.requiredChecks).toEqual([{ context: "ci", integrationId: 15368 }]);
    const rulesetSnap = await rulesetClient.getCheckRuns({
      repo: "BrettHamlin/ruleset-repo",
      number: 1,
      headSha: head,
      requiredChecks: rulesetPolicy.requiredChecks,
    });
    expect(rulesetSnap.state).toBe("green");

    // 3. Sol R1/R2/R3 S1: app-bound required commit status (StatusContext) resolved via GraphQL isRequired(pullRequestNumber);
    //    - One StatusContext with isRequired=true MUST NOT satisfy two distinct app requirements for the same context name.
    //    - A green CheckRun from App A plus a same-name StatusContext(isRequired=true) from App A MUST NOT satisfy missing App B when PR is BLOCKED!
    const statusCtxClient = new GhPrClient({
      runGh: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              headRefOid: head,
              mergeStateStatus: "CLEAN",
              statusCheckRollup: [{ __typename: "StatusContext", context: "ci/app-status", state: "SUCCESS" }],
            }),
            stderr: "",
          };
        }
        if (args[0] === "api" && args[2]?.includes("/check-runs")) {
          return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"check_runs":[]}', stderr: "" };
        }
        if (args[0] === "api" && args[2] === "graphql") {
          return {
            exitCode: 0,
            stdout:
              'HTTP/2.0 200 OK\r\n\r\n' +
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      commits: {
                        nodes: [
                          {
                            commit: {
                              oid: head,
                              statusCheckRollup: {
                                contexts: {
                                  pageInfo: { hasNextPage: false, endCursor: null },
                                  nodes: [
                                    {
                                      __typename: "StatusContext",
                                      context: "ci/app-status",
                                      state: "SUCCESS",
                                      isRequired: true,
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n{}", stderr: "" };
      },
    });
    const statusCtxSnap = await statusCtxClient.getCheckRuns({
      repo: "BrettHamlin/status-ctx",
      number: 5,
      headSha: head,
      requiredChecks: [{ context: "ci/app-status", integrationId: 12345 }],
    });
    expect(statusCtxSnap.state).toBe("green");
    const dualAppStatusSnap = await statusCtxClient.getCheckRuns({
      repo: "BrettHamlin/status-ctx",
      number: 5,
      headSha: head,
      requiredChecks: [
        { context: "ci/app-status", integrationId: 12345 },
        { context: "ci/app-status", integrationId: 67890 },
      ],
    });
    expect(dualAppStatusSnap.state).toBe("pending");
    expect(dualAppStatusSnap.missingRequiredChecks).toEqual(["ci/app-status (app 67890)"]);

    // R3 S1 reproduction: App A CheckRun + App A StatusContext(isRequired=true) with PR BLOCKED -> App B MUST stay missing!
    const crossAppBlocked = evaluateStatusCheckRollup(
      [
        { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
      ],
      head,
      head,
      {
        mergeStateStatus: "BLOCKED",
        requiredChecks: [
          { context: "ci", integrationId: 12345 },
          { context: "ci", integrationId: 67890 },
        ],
        checkRunsWithApp: [
          { name: "ci", status: "COMPLETED", conclusion: "SUCCESS", appId: 12345, kind: "check_run" },
          { name: "ci", status: "COMPLETED", conclusion: "SUCCESS", appId: null, isRequired: true, kind: "status_context" },
        ],
      },
    );
    expect(crossAppBlocked.state).toBe("pending");
    expect(crossAppBlocked.missingRequiredChecks).toEqual(["ci (app 67890)"]);

    // 4. Sol R1/R2 S2 & S6: paginated rulesets collect page 2 required checks & org `workflows` rules; failing page 2 keeps policy unresolved
    const pagedRulesClient = new GhPrClient({
      runGh: (args) => {
        const ep = args[2] ?? "";
        if (ep.includes("/rules/branches/") && !ep.includes("page=2")) {
          return {
            exitCode: 0,
            stdout:
              'HTTP/2.0 200 OK\r\nLink: <https://api.github.com/repos/BrettHamlin/paged/rules/branches/main?per_page=100&page=2>; rel="next"\r\n\r\n[{"type":"workflows","parameters":{"workflows":[{"path":".github/workflows/org.yml","repository_id":1}]}}]',
            stderr: "",
          };
        }
        if (ep.includes("page=2")) {
          return {
            exitCode: 0,
            stdout:
              'HTTP/2.0 200 OK\r\n\r\n[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"page2-check","integration_id":15368}]}}]',
            stderr: "",
          };
        }
        if (ep.includes("/protection/required_status_checks")) {
          return { exitCode: 1, stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Branch not protected"}', stderr: "" };
        }
        return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"enabled":false}', stderr: "" };
      },
    });
    const pagedPolicy = await pagedRulesClient.getChecksPolicy({
      repo: "BrettHamlin/paged",
      baseBranch: "main",
      headSha: head,
    });
    expect(pagedPolicy.requiredPolicyResolved).toBe(true);
    expect(pagedPolicy.requiredChecks).toEqual([{ context: "page2-check", integrationId: 15368 }]);
    expect(pagedPolicy.requiredWorkflowCount).toBe(1);

    // Sol R2/R3 S3: fine-grained token without Administration:read gets 403 on /protection:
    // - protected=false on branch metadata resolves policy with [].
    // - protected=true with enabled protection MUST keep policy unresolved (never downgrade app bindings to null).
    const branchMetaFallbackClient = new GhPrClient({
      runGh: (args) => {
        const ep = args[2] ?? "";
        if (ep.includes("/rules/branches/")) return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n[]", stderr: "" };
        if (ep.includes("/protection/required_status_checks")) {
          return { exitCode: 1, stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}', stderr: "" };
        }
        if (ep === "repos/BrettHamlin/fg/branches/main") {
          return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"name":"main","protected":false}', stderr: "" };
        }
        return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"enabled":false}', stderr: "" };
      },
    });
    const branchMetaPolicy = await branchMetaFallbackClient.getChecksPolicy({
      repo: "BrettHamlin/fg",
      baseBranch: "main",
      headSha: head,
    });
    expect(branchMetaPolicy.requiredPolicyResolved).toBe(true);
    expect(branchMetaPolicy.requiredChecks).toEqual([]);

    const protectedBranchFallbackClient = new GhPrClient({
      runGh: (args) => {
        const ep = args[2] ?? "";
        if (ep.includes("/rules/branches/")) return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n[]", stderr: "" };
        if (ep.includes("/protection/required_status_checks")) {
          return { exitCode: 1, stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}', stderr: "" };
        }
        if (ep === "repos/BrettHamlin/fg-prot/branches/main") {
          return {
            exitCode: 0,
            stdout:
              'HTTP/2.0 200 OK\r\n\r\n{"name":"main","protected":true,"protection":{"enabled":true,"required_status_checks":{"contexts":["ci"]}}}',
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"enabled":false}', stderr: "" };
      },
    });
    const protectedBranchPolicy = await protectedBranchFallbackClient.getChecksPolicy({
      repo: "BrettHamlin/fg-prot",
      baseBranch: "main",
      headSha: head,
    });
    expect(protectedBranchPolicy.requiredPolicyResolved).toBe(false);

    const brokenPage2Client = new GhPrClient({
      runGh: (args) => {
        const ep = args[2] ?? "";
        if (ep.includes("/rules/branches/") && !ep.includes("page=2")) {
          return {
            exitCode: 0,
            stdout:
              'HTTP/2.0 200 OK\r\nLink: <https://api.github.com/repos/BrettHamlin/paged/rules/branches/main?per_page=100&page=2>; rel="next"\r\n\r\n[]',
            stderr: "",
          };
        }
        if (ep.includes("page=2")) {
          return { exitCode: 1, stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible"}', stderr: "HTTP 403" };
        }
        if (ep.includes("/protection/required_status_checks")) {
          return { exitCode: 1, stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Branch not protected"}', stderr: "" };
        }
        return { exitCode: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{"enabled":false}', stderr: "" };
      },
    });
    const brokenPage2Policy = await brokenPage2Client.getChecksPolicy({
      repo: "BrettHamlin/paged",
      baseBranch: "main",
      headSha: head,
    });
    expect(brokenPage2Policy.requiredPolicyResolved).toBe(false);
  });

  test("Fix F (pipeline — grace window, unresolved policy, and late failing check)", async () => {
    const otherHead = "b".repeat(40);
    // Pipeline E2E with no configured checks: passes after emptyChecksGraceMs (NOT 30-min timeout) and merges!
    const caseDir = join(tmpDir, "fix-f-empty-checks");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-f-empty"], repoDir);
    const headSha = commitFile(repoDir, "doc.md", "docs update\n", "docs update");
    const mergeCommitSha = "f".repeat(40);
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    try {
      const stateNoCi = join(caseDir, "state-no-ci");
      const initNoCi = initializeRun({
        requestBytes: Buffer.from("Update docs.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/no-ci-repo",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-no-ci",
        stateDir: stateNoCi,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      // 1. Controlled clock: grace timer MUST NOT start before headObserved and MUST NOT pass before emptyChecksGraceMs!
      let graceClock = 1_000_000;
      const graceSleeps: number[] = [];
      let headLagPolls = 0;
      let gracePassClockAtMerge = -1;
      const noCiPrClient: PrClient = {
        ...new FakePrClient(),
        async findExistingPr() {
          return null;
        },
        async createPr(input) {
          return { number: 7, url: `https://github.com/${input.repo}/pull/7`, state: "OPEN", headSha };
        },
        async updatePr(input) {
          return { number: input.number, url: `https://github.com/${input.repo}/pull/${input.number}`, state: "OPEN", headSha };
        },
        async getPr(query) {
          return { number: query.number, url: `https://github.com/${query.repo}/pull/${query.number}`, state: "OPEN", headSha };
        },
        async getChecksPolicy(): Promise<RepoChecksPolicy> {
          return {
            requiredChecks: [],
            requiredPolicyResolved: true,
            actionsEnabled: false,
            activeWorkflowCount: 0,
          };
        },
        async getCheckRuns(query): Promise<PrChecksSnapshot> {
          headLagPolls += 1;
          // Poll 1 (t=1_000_000): stale headSha (headObserved=false). Grace MUST NOT start here!
          if (headLagPolls === 1) {
            return evaluateStatusCheckRollup([], query.headSha, otherHead);
          }
          return evaluateStatusCheckRollup([], query.headSha, query.headSha, {
            requiredChecks: query.requiredChecks,
          });
        },
      };
      const noCiFinal = await runPipeline(initNoCi.runId, {
        stateDir: stateNoCi,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: noCiPrClient,
        mergeRunner: {
          async mergePr() {
            gracePassClockAtMerge = graceClock;
            return { merged: true, mergeCommitSha, method: "merge", alreadyMerged: false };
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-empty", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        nowMsFn: () => graceClock,
        sleepMsFn: async (ms) => {
          graceSleeps.push(ms);
          graceClock += ms;
        },
        ciPollIntervalMs: 20_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 1_800_000,
      });
      expect(noCiFinal.status).toBe("completed");
      expect(noCiFinal.merge?.mergeCommitSha).toBe(mergeCommitSha);
      expect(graceSleeps).toEqual([20_000, 20_000, 20_000, 20_000]);
      expect(gracePassClockAtMerge).toBe(1_080_000);
      expect(headLagPolls).toBe(6);

      // 2. Unresolved required-check policy (403/ambiguous 404): MUST NOT pass empty checks!
      const stateUnknown = join(caseDir, "state-unknown-policy");
      const initUnknown = initializeRun({
        requestBytes: Buffer.from("Update docs (unknown policy).\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/unknown-policy",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-unknown",
        stateDir: stateUnknown,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const unknownPrClient: PrClient = {
        ...noCiPrClient,
        async getChecksPolicy(): Promise<RepoChecksPolicy> {
          return {
            requiredChecks: [],
            requiredPolicyResolved: false,
            diagnostic: "branch protection ambiguous 404",
          };
        },
        async getCheckRuns(query): Promise<PrChecksSnapshot> {
          return evaluateStatusCheckRollup([], query.headSha, query.headSha);
        },
      };
      let unknownClock = 2_000_000;
      const unknownStopped = await runPipeline(initUnknown.runId, {
        stateDir: stateUnknown,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: unknownPrClient,
        mergeRunner: {
          async mergePr() {
            throw new Error("must not merge when required-check policy is unresolved");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-empty", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        nowMsFn: () => unknownClock,
        sleepMsFn: async (ms) => {
          unknownClock += ms;
        },
        ciPollIntervalMs: 30_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 120_000,
      });
      expect(unknownStopped.status).toBe("stopped");
      expect(unknownStopped.runStopped?.stopReason).toBe("ci_wait_timeout");
      expect(unknownStopped.runStopped?.question).toContain("required-check policy unresolved");
      expect(unknownClock).toBe(2_120_000);

      // 3. Late failing check appearing right before merge is caught by pre-merge recheck!
      const stateLate = join(caseDir, "state-late-check");
      const initLate = initializeRun({
        requestBytes: Buffer.from("Update docs (late check).\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/late-check-repo",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-late",
        stateDir: stateLate,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let lateCheckActive = false;
      let lateClock = 3_000_000;
      const latePrClient: PrClient = {
        ...noCiPrClient,
        async getCheckRuns(query): Promise<PrChecksSnapshot> {
          if (!lateCheckActive) {
            return evaluateStatusCheckRollup([], query.headSha, query.headSha);
          }
          return evaluateStatusCheckRollup(
            [{ name: "external-bot", status: "COMPLETED", conclusion: "FAILURE" }],
            query.headSha,
            query.headSha,
          );
        },
      };
      let mergeCalled = false;
      const lateStopped = await runPipeline(initLate.runId, {
        stateDir: stateLate,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: latePrClient,
        mergeRunner: {
          async mergePr() {
            mergeCalled = true;
            throw new Error("must not merge when pre-merge recheck sees failing check");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-empty", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        onCheckpoint: (pt) => {
          if (pt === "after_stage:ci_wait") lateCheckActive = true;
        },
        nowMsFn: () => lateClock,
        sleepMsFn: async (ms) => {
          lateClock += ms;
        },
        ciPollIntervalMs: 30_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 600_000,
      });
      expect(mergeCalled).toBe(false);
      expect(lateStopped.status).toBe("stopped");
      expect(lateStopped.runStopped?.stopReason).toBe("merge_checks_not_ready");
      expect(lateStopped.runStopped?.stage).toBe("merge");
      expect(lateStopped.runStopped?.errorName).toBe("MergeChecksNotReadyError");
      expect(lateStopped.runStopped?.error).toBe(
        "gate merge refused PR #7 because CI checks are not ready: FAIL checks: failing: external-bot (FAILURE)",
      );
      expect(parseJournalFile(initLate.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);
    } finally {
      fakeT3.stop();
    }
  });

  test("Fix F (pipeline — general GitHub API retry rule, pre-merge revalidation, and org workflows)", async () => {
    const caseDir = join(tmpDir, "fix-f-reval-checks");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-f-empty"], repoDir);
    const headSha = commitFile(repoDir, "doc.md", "docs update\n", "docs update");
    const mergeCommitSha = "f".repeat(40);
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    const noCiPrClient: PrClient = {
      ...new FakePrClient(),
      async findExistingPr() {
        return null;
      },
      async createPr(input) {
        return { number: 7, url: `https://github.com/${input.repo}/pull/7`, state: "OPEN", headSha };
      },
      async updatePr(input) {
        return { number: input.number, url: `https://github.com/${input.repo}/pull/${input.number}`, state: "OPEN", headSha };
      },
      async getPr(query) {
        return { number: query.number, url: `https://github.com/${query.repo}/pull/${query.number}`, state: "OPEN", headSha };
      },
      async getChecksPolicy(): Promise<RepoChecksPolicy> {
        return {
          requiredChecks: [],
          requiredPolicyResolved: true,
          actionsEnabled: false,
          activeWorkflowCount: 0,
        };
      },
      async getCheckRuns(query): Promise<PrChecksSnapshot> {
        return evaluateStatusCheckRollup([], query.headSha, query.headSha, {
          requiredChecks: query.requiredChecks,
        });
      },
    };
    try {
      // 1. General GitHub API error/rate-limit rule: bounded exponential-backoff retry (5 tries, capped at 2 min),
      //    recovers on transient error, and stops cleanly with a clear reason once retries are exhausted.
      const stateRetryOk = join(caseDir, "state-gh-retry-ok");
      const initRetryOk = initializeRun({
        requestBytes: Buffer.from("Test transient GitHub API error recovery.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/gh-retry-ok",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-retry-ok",
        stateDir: stateRetryOk,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let retryOkClock = 4_000_000;
      const retryOkSleeps: number[] = [];
      let transientFails = 0;
      const retryOkFinal = await runPipeline(initRetryOk.runId, {
        stateDir: stateRetryOk,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...noCiPrClient,
          async getChecksPolicy(): Promise<RepoChecksPolicy> {
            if (transientFails < 2) {
              transientFails += 1;
              throw new GitHubApiError("HTTP 429 API rate limit exceeded", 429);
            }
            return { requiredChecks: [], requiredPolicyResolved: false, diagnostic: "403 classic protection" };
          },
          async getCheckRuns(query): Promise<PrChecksSnapshot> {
            return evaluateStatusCheckRollup(
              [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
              query.headSha,
              query.headSha,
              { mergeStateStatus: "CLEAN" },
            );
          },
        },
        mergeRunner: {
          async mergePr() {
            return { merged: true, mergeCommitSha, method: "merge", alreadyMerged: false };
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-empty", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        nowMsFn: () => retryOkClock,
        sleepMsFn: async (ms) => {
          retryOkSleeps.push(ms);
          retryOkClock += ms;
        },
        ciPollIntervalMs: 1_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 600_000,
      });
      expect(retryOkFinal.status).toBe("completed");
      expect(retryOkFinal.merge?.mergeCommitSha).toBe(mergeCommitSha);
      expect(retryOkSleeps).toEqual([2_000, 4_000]);

      const stateRetryFail = join(caseDir, "state-gh-retry-fail");
      const initRetryFail = initializeRun({
        requestBytes: Buffer.from("Test persistent GitHub API error stop.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/gh-retry-fail",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-retry-fail",
        stateDir: stateRetryFail,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let retryFailClock = 4_500_000;
      const retryFailSleeps: number[] = [];
      let retryFailAttempts = 0;
      const retryFailStopped = await runPipeline(initRetryFail.runId, {
        stateDir: stateRetryFail,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...noCiPrClient,
          async getChecksPolicy(): Promise<RepoChecksPolicy> {
            retryFailAttempts += 1;
            throw new GitHubApiError("HTTP 503 Service Unavailable", 503);
          },
        },
        mergeRunner: {
          async mergePr() {
            throw new Error("must not merge after GitHub API retries are exhausted");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-empty", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        nowMsFn: () => retryFailClock,
        sleepMsFn: async (ms) => {
          retryFailSleeps.push(ms);
          retryFailClock += ms;
        },
        ciPollIntervalMs: 1_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 600_000,
      });
      expect(retryFailStopped.status).toBe("stopped");
      expect(retryFailStopped.runStopped?.stopReason).toBe("github_api_error");
      expect(retryFailStopped.runStopped?.question).toContain("HTTP 503 Service Unavailable");
      expect(retryFailAttempts).toBe(5);
      expect(retryFailSleeps).toEqual([2_000, 4_000, 8_000, 16_000]);

      // 2. Pre-merge revalidation: pending check returns to ci_wait -> fresh green revalidation -> merge;
      //    repeated oscillation stops at shared revalidation deadline.
      const stateReval = join(caseDir, "state-premerge-reval");
      const initReval = initializeRun({
        requestBytes: Buffer.from("Test pre-merge revalidation.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/reval-repo",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-reval",
        stateDir: stateReval,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let revalClock = 5_000_000;
      const revalTimeline: string[] = [];
      let inPreMerge = false;
      let preMergePendingInjected = false;
      let rewaitPendingInjected = false;
      const revalFinal = await runPipeline(initReval.runId, {
        stateDir: stateReval,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...noCiPrClient,
          async getCheckRuns(query): Promise<PrChecksSnapshot> {
            if (inPreMerge && !preMergePendingInjected) {
              preMergePendingInjected = true;
              revalTimeline.push(`reval:pending@${revalClock}`);
              return evaluateStatusCheckRollup(
                [{ name: "late-check", status: "IN_PROGRESS", conclusion: null }],
                query.headSha,
                query.headSha,
                { mergeStateStatus: "BLOCKED" },
              );
            }
            if (preMergePendingInjected && !rewaitPendingInjected) {
              rewaitPendingInjected = true;
              revalTimeline.push(`rewait:pending@${revalClock}`);
              return evaluateStatusCheckRollup(
                [{ name: "late-check", status: "IN_PROGRESS", conclusion: null }],
                query.headSha,
                query.headSha,
                { mergeStateStatus: "BLOCKED" },
              );
            }
            revalTimeline.push(`${inPreMerge ? "reval:green" : "ci:green"}@${revalClock}`);
            return evaluateStatusCheckRollup(
              [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
              query.headSha,
              query.headSha,
              { mergeStateStatus: "CLEAN" },
            );
          },
        },
        mergeRunner: {
          async mergePr() {
            revalTimeline.push(`merge@${revalClock}`);
            return { merged: true, mergeCommitSha, method: "merge", alreadyMerged: false };
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-empty", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        onCheckpoint: (pt) => {
          if (pt === "before_stage:merge") inPreMerge = true;
          if (pt === "before_stage:ci_wait") inPreMerge = false;
          if (pt === "after_stage:ci_wait" && preMergePendingInjected) inPreMerge = true;
        },
        nowMsFn: () => revalClock,
        sleepMsFn: async (ms) => {
          revalTimeline.push(`sleep:${ms}`);
          revalClock += ms;
        },
        ciPollIntervalMs: 1_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 60_000,
      });
      expect(revalFinal.status).toBe("completed");
      expect(revalFinal.merge?.mergeCommitSha).toBe(mergeCommitSha);
      expect(revalTimeline).toEqual([
        "ci:green@5000000",
        "reval:pending@5000000",
        "sleep:1000",
        "rewait:pending@5001000",
        "sleep:1000",
        "ci:green@5002000",
        "reval:green@5002000",
        "merge@5002000",
      ]);

      // 3. Org `workflows` ruleset (requiredWorkflowCount > 0) blocks empty rollup pass after grace window.
      const stateOrgWf = join(caseDir, "state-org-wf");
      const initOrgWf = initializeRun({
        requestBytes: Buffer.from("Test required org workflows.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/org-wf-repo",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-org-wf",
        stateDir: stateOrgWf,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let wfClock = 6_000_000;
      const orgWfStopped = await runPipeline(initOrgWf.runId, {
        stateDir: stateOrgWf,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...noCiPrClient,
          async getChecksPolicy(): Promise<RepoChecksPolicy> {
            return {
              requiredChecks: [],
              requiredPolicyResolved: true,
              requiredWorkflowCount: 1,
              actionsEnabled: true,
              activeWorkflowCount: 1,
            };
          },
          async getCheckRuns(query): Promise<PrChecksSnapshot> {
            return evaluateStatusCheckRollup([], query.headSha, query.headSha);
          },
        },
        mergeRunner: {
          async mergePr() {
            throw new Error("must not merge empty rollup when org workflows rule is active");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-empty", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        nowMsFn: () => wfClock,
        sleepMsFn: async (ms) => {
          wfClock += ms;
        },
        ciPollIntervalMs: 30_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 120_000,
      });
      expect(orgWfStopped.status).toBe("stopped");
      expect(orgWfStopped.runStopped?.stopReason).toBe("ci_wait_timeout");
      expect(orgWfStopped.runStopped?.question).toContain("required org workflow(s)");
    } finally {
      fakeT3.stop();
    }
  });

  test("Fix F (pipeline — pre-merge oscillation and CI deadline boundaries)", async () => {
    const caseDir = join(tmpDir, "fix-f-deadlines");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-f-deadlines"], repoDir);
    const headSha = commitFile(repoDir, "doc.md", "docs deadlines\n", "docs deadlines");
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    const basePrClient: PrClient = {
      ...new FakePrClient(),
      async findExistingPr() {
        return null;
      },
      async createPr(input) {
        return { number: 9, url: `https://github.com/${input.repo}/pull/9`, state: "OPEN", headSha };
      },
      async updatePr(input) {
        return { number: input.number, url: `https://github.com/${input.repo}/pull/${input.number}`, state: "OPEN", headSha };
      },
      async getPr(query) {
        return { number: query.number, url: `https://github.com/${query.repo}/pull/${query.number}`, state: "OPEN", headSha };
      },
      async getChecksPolicy(): Promise<RepoChecksPolicy> {
        return { requiredChecks: [], requiredPolicyResolved: true, actionsEnabled: false, activeWorkflowCount: 0 };
      },
      async getCheckRuns(query): Promise<PrChecksSnapshot> {
        return evaluateStatusCheckRollup(
          [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
          query.headSha,
          query.headSha,
          { mergeStateStatus: "CLEAN" },
        );
      },
    };
    try {
      // 1. Repeated pre-merge pending / ci_wait green oscillation stops at shared revalidation deadline.
      const stateOsc = join(caseDir, "state-osc");
      const initOsc = initializeRun({
        requestBytes: Buffer.from("Oscillation deadline.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/osc-repo",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-osc",
        stateDir: stateOsc,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let oscClock = 5_000_000;
      let oscInMerge = false;
      const oscStopped = await runPipeline(initOsc.runId, {
        stateDir: stateOsc,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...basePrClient,
          async getCheckRuns(query): Promise<PrChecksSnapshot> {
            if (oscInMerge) {
              return evaluateStatusCheckRollup(
                [{ name: "flapping", status: "IN_PROGRESS", conclusion: null }],
                query.headSha,
                query.headSha,
                { mergeStateStatus: "BLOCKED" },
              );
            }
            return basePrClient.getCheckRuns(query);
          },
        },
        mergeRunner: {
          async mergePr() {
            throw new Error("must not merge while pre-merge revalidation oscillates pending");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-deadlines", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        onCheckpoint: (pt) => {
          if (pt === "before_stage:merge" || pt === "after_stage:ci_wait") oscInMerge = true;
          if (pt === "before_stage:ci_wait") oscInMerge = false;
        },
        nowMsFn: () => oscClock,
        sleepMsFn: async (ms) => {
          oscClock += ms;
        },
        ciPollIntervalMs: 10_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 30_000,
      });
      expect(oscStopped.status).toBe("stopped");
      expect(oscStopped.runStopped?.stopReason).toBe("ci_wait_timeout");
      expect(oscClock).toBe(5_030_000);

      // 2. Pre-merge recheck finishing after shared deadline stops instead of merging.
      const stateLateFinish = join(caseDir, "state-late-finish");
      const initLateFinish = initializeRun({
        requestBytes: Buffer.from("Slow pre-merge check.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/slow-reval",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-slow-reval",
        stateDir: stateLateFinish,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let slowClock = 5_500_000;
      let slowInMerge = false;
      let slowRevalCount = 0;
      const slowStopped = await runPipeline(initLateFinish.runId, {
        stateDir: stateLateFinish,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...basePrClient,
          async getCheckRuns(query): Promise<PrChecksSnapshot> {
            if (slowInMerge) {
              slowRevalCount += 1;
              if (slowRevalCount === 1) {
                return evaluateStatusCheckRollup(
                  [{ name: "late", status: "IN_PROGRESS", conclusion: null }],
                  query.headSha,
                  query.headSha,
                  { mergeStateStatus: "BLOCKED" },
                );
              }
              slowClock += 15_000;
            }
            return basePrClient.getCheckRuns(query);
          },
        },
        mergeRunner: {
          async mergePr() {
            throw new Error("must not merge when pre-merge check finishes past revalidation deadline");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-deadlines", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        onCheckpoint: (pt) => {
          if (pt === "before_stage:merge" || pt === "after_stage:ci_wait") slowInMerge = true;
          if (pt === "before_stage:ci_wait") slowInMerge = false;
        },
        nowMsFn: () => slowClock,
        sleepMsFn: async (ms) => {
          slowClock += ms;
        },
        ciPollIntervalMs: 10_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 20_000,
      });
      expect(slowStopped.status).toBe("stopped");
      expect(slowStopped.runStopped?.stopReason).toBe("ci_wait_timeout");
      expect(slowClock).toBe(5_525_000);

      // 3. Policy lookup returning at deadline stops with zero getCheckRuns calls.
      const stateSlowPolicy = join(caseDir, "state-slow-policy");
      const initSlowPolicy = initializeRun({
        requestBytes: Buffer.from("Slow policy at deadline.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/slow-policy",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-slow-pol",
        stateDir: stateSlowPolicy,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let slowPolClock = 7_000_000;
      let slowPolCheckCalls = 0;
      const slowPolStopped = await runPipeline(initSlowPolicy.runId, {
        stateDir: stateSlowPolicy,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...basePrClient,
          async getChecksPolicy(): Promise<RepoChecksPolicy> {
            slowPolClock += 10_000;
            return { requiredChecks: [], requiredPolicyResolved: true, actionsEnabled: false, activeWorkflowCount: 0 };
          },
          async getCheckRuns(query): Promise<PrChecksSnapshot> {
            slowPolCheckCalls += 1;
            return basePrClient.getCheckRuns(query);
          },
        },
        mergeRunner: {
          async mergePr() {
            throw new Error("must not merge when policy lookup returns at deadline");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-deadlines", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        nowMsFn: () => slowPolClock,
        sleepMsFn: async (ms) => {
          slowPolClock += ms;
        },
        ciPollIntervalMs: 1_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 10_000,
      });
      expect(slowPolStopped.status).toBe("stopped");
      expect(slowPolStopped.runStopped?.stopReason).toBe("ci_wait_timeout");
      expect(slowPolCheckCalls).toBe(0);

      // 4. Revalidation check returning at shared deadline stops with zero merge-reentry getPr calls.
      const stateReentry = join(caseDir, "state-reentry-deadline");
      const initReentry = initializeRun({
        requestBytes: Buffer.from("Revalidation at shared deadline.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/reentry-dl",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-reentry",
        stateDir: stateReentry,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      let reentryClock = 8_000_000;
      let inMergeStage = false;
      let sawPreMergePending = false;
      let mergeGetPrCalls = 0;
      const reentryStopped = await runPipeline(initReentry.runId, {
        stateDir: stateReentry,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: {
          ...basePrClient,
          async getPr(query) {
            if (inMergeStage) mergeGetPrCalls += 1;
            return basePrClient.getPr(query);
          },
          async getCheckRuns(query): Promise<PrChecksSnapshot> {
            if (inMergeStage && !sawPreMergePending) {
              sawPreMergePending = true;
              return evaluateStatusCheckRollup(
                [{ name: "late", status: "IN_PROGRESS", conclusion: null }],
                query.headSha,
                query.headSha,
                { mergeStateStatus: "BLOCKED" },
              );
            }
            if (sawPreMergePending) {
              reentryClock = 8_010_000;
            }
            return basePrClient.getCheckRuns(query);
          },
        },
        mergeRunner: {
          async mergePr() {
            throw new Error("must not merge when revalidation check returns at shared deadline");
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-f-deadlines", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        onCheckpoint: (pt) => {
          if (pt === "before_stage:merge") inMergeStage = true;
        },
        nowMsFn: () => reentryClock,
        sleepMsFn: async (ms) => {
          reentryClock += ms;
        },
        ciPollIntervalMs: 1_000,
        emptyChecksGraceMs: 60_000,
        ciTimeoutMs: 10_000,
      });
      expect(reentryStopped.status).toBe("stopped");
      expect(reentryStopped.runStopped?.stopReason).toBe("ci_wait_timeout");
      expect(mergeGetPrCalls).toBe(2);
    } finally {
      fakeT3.stop();
    }
  });

  test("Fix A (pipeline — zero --grade-* flags end-to-end with real gate and shim verification retry)", async () => {
    const caseDir = join(tmpDir, "fix-a-zero-flags");
    const bareRemote = join(caseDir, "origin.git");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    mkdirSync(bareRemote, { recursive: true });
    runGit(["init", "--bare", "-b", "main"], bareRemote);

    initGitRepo(repoDir);
    const baseSha = runGit(["rev-parse", "HEAD"], repoDir);
    runGit(["remote", "set-url", "origin", bareRemote], repoDir);
    runGit(["push", "-u", "origin", "main"], repoDir);

    runGit(["checkout", "-b", "feat/fix-a-zero-flags"], repoDir);
    const firstHeadSha = commitFile(repoDir, "app.py", "def double_value(n):\n    return n * 2\n", "initial impl without shim");

    const runnerShimPy = [
      "import json, os, sys",
      "sys.path.insert(0, os.getcwd())",
      "from app import double_value",
      "data = json.load(sys.stdin)",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': double_value(int(c['input']['n']))} for c in data['cases']]}))",
    ].join("\n") + "\n";
    const oraclePy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': int(c['input']['n']) * 2} for c in data['cases']]}))",
    ].join("\n") + "\n";
    const makeGenPy = (start: number) =>
      [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "args = ap.parse_args()",
        `print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R-DOUBLE', 'input': {'n': ${start}}}, {'layer': 'core', 'rule': 'R-ZERO', 'input': {'n': 0}}]}))`,
      ].join("\n") + "\n";

    // Executable keytool.py harness that ACTUALLY runs --input-gen, --oracle-a, --oracle-b, and --runner,
    // AND asserts --oracle-files (outside repo) and --files (tracked inside repo) were passed!
    const keytoolPath = join(caseDir, "realish-keytool.py");
    const keytoolLogPath = join(caseDir, "keytool-calls.jsonl");
    writeFileSync(
      keytoolPath,
      `#!/usr/bin/env python3
import hashlib, json, os, shlex, subprocess, sys
args = sys.argv[1:]
# Log every invocation on entry (before any assertions) so failed early invocations can never escape the count!
with open(${JSON.stringify(keytoolLogPath)}, "a") as lf:
    entry_sha = args[args.index("--commit-sha") + 1] if "--commit-sha" in args else ""
    lf.write(json.dumps({"event": "entry", "commit_sha": entry_sha}) + "\\n")
mode = args[0]
assert mode == "oracle-grade", f"expected oracle-grade, got {mode}"
def get_one(flag):
    idx = args.index(flag)
    return args[idx + 1]
def get_many(flag):
    idx = args.index(flag) + 1
    out = []
    while idx < len(args) and not args[idx].startswith("--"):
        out.append(args[idx])
        idx += 1
    return out
oracle_a = get_one("--oracle-a")
oracle_b = get_one("--oracle-b")
runner = get_one("--runner")
input_gen = get_one("--input-gen")
repo = get_one("--repo")
commit_sha = get_one("--commit-sha")
attempt = int(get_one("--attempt"))
require_rules = get_one("--require-rules")
files = get_many("--files")
oracle_files = get_many("--oracle-files")
assert len(files) > 0, "expected non-empty --files"
assert len(oracle_files) == 2 and oracle_files[0] != oracle_files[1], f"expected 2 distinct --oracle-files, got {oracle_files}"
for of in oracle_files:
    assert os.path.isfile(of), f"oracle file missing: {of}"
    assert not os.path.abspath(of).startswith(os.path.abspath(repo)), f"oracle file inside repo: {of}"
oa_argv = shlex.split(oracle_a)
ob_argv = shlex.split(oracle_b)
assert os.path.abspath(oa_argv[1]) == os.path.abspath(oracle_files[0]), f"oracle_a {oa_argv} != {oracle_files[0]}"
assert os.path.abspath(ob_argv[1]) == os.path.abspath(oracle_files[1]), f"oracle_b {ob_argv} != {oracle_files[1]}"

gen_proc = subprocess.run([*shlex.split(input_gen), "--seed", f"seed-{commit_sha[:8]}", "--attempt", str(attempt)], capture_output=True, text=True)
assert gen_proc.returncode == 0, f"input-gen failed: {gen_proc.stderr}"
cases = json.loads(gen_proc.stdout)["cases"]
for c in cases:
    assert isinstance(c.get("input"), dict), f"keytool requires JSON object input, got {c!r}"
expected_cases = [
    {"layer": "core", "rule": "R-DOUBLE", "input": {"n": 2}},
    {"layer": "core", "rule": "R-ZERO", "input": {"n": 0}},
    {"layer": "core", "rule": "R-DOUBLE", "input": {"n": 5}},
]
assert cases == expected_cases, f"unexpected drawn cases: {cases}"
payload = json.dumps({"cases": [{"layer": c["layer"], "input": c["input"]} for c in cases]})

def run_cmd(cmd_str, cwd):
    env = dict(os.environ)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    p = subprocess.run(shlex.split(cmd_str), input=payload, capture_output=True, text=True, cwd=cwd, env=env)
    assert p.returncode == 0, f"{cmd_str} failed: {p.stderr}"
    return json.loads(p.stdout)

res_a = run_cmd(oracle_a, repo)
res_b = run_cmd(oracle_b, repo)
res_c = run_cmd(runner, repo)
expected_results = {"status": "ok", "results": [{"ok": True, "value": 4}, {"ok": True, "value": 0}, {"ok": True, "value": 10}]}
assert res_a == res_b == res_c == expected_results, f"mismatch: a={res_a} b={res_b} c={res_c}"

with open(${JSON.stringify(keytoolLogPath)}, "a") as lf:
    lf.write(json.dumps({"event": "completed", "commit_sha": commit_sha, "files": files, "oracle_files": oracle_files, "oracle_a": oracle_a, "oracle_b": oracle_b, "cases": cases, "require_rules": require_rules}) + "\\n")

receipt = {
    "accepted": True,
    "commit_sha": commit_sha,
    "attempt": attempt,
    "inputs_sha256": hashlib.sha256(payload.encode()).hexdigest(),
    "key_sha256": hashlib.sha256(f"{oracle_a}:{oracle_b}".encode()).hexdigest(),
    "failing_rules": [],
    "canary_leaked": False,
}
if "--receipt-out" in args:
    out_p = get_one("--receipt-out")
    os.makedirs(os.path.dirname(out_p), exist_ok=True)
    with open(out_p, "w") as rf:
        json.dump(receipt, rf)
print(json.dumps(receipt))
`,
      { mode: 0o700 },
    );
    chmodSync(keytoolPath, 0o700);

    const ghDbPath = join(caseDir, "fake-gh-db.json");
    const fakeGhPath = join(caseDir, "fake-gh.py");
    const mergeSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    let fixedHeadSha = "";
    writeFileSync(
      ghDbPath,
      JSON.stringify({ created: false, merged: false, mergeCalls: 0, body: "", baseSha, headSha: firstHeadSha, mergeSha }),
    );
    writeFileSync(
      fakeGhPath,
      `#!/usr/bin/env python3
import json, sys
db_path = ${JSON.stringify(ghDbPath)}
def load():
    with open(db_path) as f: return json.load(f)
def save(d):
    with open(db_path, "w") as f: json.dump(d, f)
args = sys.argv[1:]
db = load()
if args[:2] == ["pr", "list"]:
    if db["created"] and not db["merged"]:
        print(json.dumps([{"number": 91, "url": "https://github.com/BrettHamlin/tstack/pull/91", "state": "OPEN", "headRefOid": db["headSha"], "headRefName": "feat/fix-a-zero-flags", "baseRefName": "main", "headRepository": {"name": "tstack"}, "headRepositoryOwner": {"login": "BrettHamlin"}, "body": db["body"], "mergeCommit": None}]))
    else:
        print("[]")
    sys.exit(0)
if args[:2] == ["pr", "create"]:
    db["body"] = sys.stdin.read()
    db["created"] = True
    save(db)
    print("https://github.com/BrettHamlin/tstack/pull/91")
    sys.exit(0)
if args[:2] == ["pr", "view"]:
    print(json.dumps({"number": 91, "url": "https://github.com/BrettHamlin/tstack/pull/91", "state": "MERGED" if db["merged"] else "OPEN", "isDraft": False, "baseRefName": "main", "baseRefOid": db["baseSha"], "headRefName": "feat/fix-a-zero-flags", "headRefOid": db["headSha"], "headRepository": {"name": "tstack"}, "headRepositoryOwner": {"login": "BrettHamlin"}, "body": db["body"], "mergeStateStatus": "CLEAN", "mergeable": "MERGEABLE", "reviewDecision": "", "reviews": [], "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}], "mergeCommit": {"oid": db["mergeSha"]} if db["merged"] else None}))
    sys.exit(0)
if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.invalid/ci"}]))
    sys.exit(0)
if args[:2] == ["pr", "merge"]:
    db["merged"] = True
    db["mergeCalls"] += 1
    save(db)
    print("Merged pull request #91")
    sys.exit(0)
if args[:1] == ["api"]:
    if "graphql" in args:
        print(json.dumps({"data": {"repository": {"pullRequest": {"baseRefName": "main", "baseRefOid": db["baseSha"], "headRefName": "feat/fix-a-zero-flags", "headRefOid": db["headSha"], "isDraft": False, "state": "MERGED" if db["merged"] else "OPEN", "mergeStateStatus": "CLEAN", "mergeable": "MERGEABLE", "reviewDecision": None, "reviews": {"nodes": []}, "reviewThreads": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}}, "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}}, "commits": {"nodes": [{"commit": {"oid": db["headSha"], "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}}}}]}, }}}}))
        sys.exit(0)
    if "rules/branches" in " ".join(args):
        print("[]")
        sys.exit(0)
    if "protection/required_status_checks" in " ".join(args):
        print(json.dumps({"contexts": ["ci"]}))
        sys.exit(0)
    print("{}")
    sys.exit(0)
sys.exit(2)
`,
      { mode: 0o700 },
    );
    chmodSync(fakeGhPath, 0o700);

    const reviewerBriefs: string[] = [];
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: oraclePy,
              input_gen_source: makeGenPy(title.includes("key_writer_a") ? 2 : 5),
              reason: "phase 4b oracle & generator",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R-DOUBLE", "R-ZERO"],
            reason: "Deterministic double_value contract.",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "double_value",
              signature: "double_value(n: int) -> int",
              input_schema: "integer n",
              output_schema: "integer 2*n",
            },
            base_runner: null,
            public_fixtures: [
              { layer: "core", rule: "R-DOUBLE", input_json: '{"n": 4}' },
              { layer: "core", rule: "R-ZERO", input_json: '{"n": 0}' },
            ],
          };
        }
        reviewerBriefs.push(msg);
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: fixedHeadSha, findings: [] };
      },
    });

    const fakeEnv: Record<string, string | undefined> = {
      ...process.env,
      TSTACK_GH: fakeGhPath,
      TSTACK_ANSWER_KEY_TOOL: keytoolPath,
    };

    try {
      // Notice: ZERO gradeConfig passed to initializeRun!
      const init = initializeRun({
        requestBytes: Buffer.from("Implement double_value(n) returning 2*n (R-DOUBLE) and 0 for 0 (R-ZERO).\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["python3 -B -c 'import app; assert app.double_value(3) == 6'"],
        projectId: "proj-fix-a-zero",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      const seenFixFeedback: string[] = [];
      let sawLockedSpecInBuild = false;
      const prClient = new GhPrClient({ ghBin: fakeGhPath });
      const finalState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        env: fakeEnv,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        gatePath: REAL_GATE_PATH,
        mergeRunner: new GateMergeRunner({
          prClient,
          gatePath: REAL_GATE_PATH,
          execCmd: (cmd, cwd) => {
            const proc = Bun.spawnSync([...cmd], { cwd, env: fakeEnv, stdout: "pipe", stderr: "pipe" });
            return { exitCode: proc.exitCode, stdout: proc.stdout.toString("utf8"), stderr: proc.stderr.toString("utf8") };
          },
        }),
        gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: fakeEnv }),
        buildRunner: (ctx) => {
          // Builder receives the locked entry point automatically!
          sawLockedSpecInBuild = ctx.lockedKeySpec?.entryPoint.name === "double_value";
          // First build omits gradeRunner so we verify driver catches missing shim before grading!
          return { headSha: firstHeadSha, branch: "feat/fix-a-zero-flags", baseBranch: "main" };
        },
        fixRunner: (ctx) => {
          seenFixFeedback.push(ctx.feedback);
          expect(ctx.stage).toBe("grade");
          expect(ctx.lockedKeySpec?.entryPoint.name).toBe("double_value");
          // Commit the tracked shim and report structured gradeRunner!
          mkdirSync(join(repoDir, "scripts"), { recursive: true });
          fixedHeadSha = commitFile(repoDir, "scripts/grade_runner.py", runnerShimPy, "add tracked runner shim");
          const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as Record<string, unknown>;
          db.headSha = fixedHeadSha;
          writeFileSync(ghDbPath, JSON.stringify(db));
          return {
            headSha: fixedHeadSha,
            gradeRunner: {
              runtime: "python3",
              entry: "scripts/grade_runner.py",
              argv: ["scripts/grade_runner.py"],
            },
          };
        },
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 1,
      });

      expect(sawLockedSpecInBuild).toBe(true);
      expect(seenFixFeedback).toEqual([
        "Builder did not report a structured grade_runner descriptor for locked entry point 'double_value' (function). Commit a tracked runner shim and submit grade_runner via t3_submit_output.",
      ]);
      expect(finalState.status).toBe("completed");
      expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
      expect(finalState.gradePlans?.[fixedHeadSha]?.mode).toBe("oracle-grade");
      expect(finalState.gradePlans?.[fixedHeadSha]?.oracleFiles).toHaveLength(2);
      expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);

      // R-P18: the reviewer is told the driver required the runner shim, so it never asks to delete it.
      expect(reviewerBriefs).toHaveLength(1);
      // Whole section, bounded by a blank line before its heading and the next heading or `Instructions:` after it.
      const sectionHeading = "### Driver-Required Files (not unrequested scope)";
      const expectedDriverRequiredSection = [
        sectionHeading,
        "",
        "The full-send driver required the builder to commit these files (for example the grading runner shim for the locked test entry point). They are part of the pipeline's contract, not scope the builder added on its own: never ask to delete or move them out of the change. Real defects inside them may still be reported.",
        "- `scripts/grade_runner.py`",
      ].join("\n");
      const reviewerBrief = reviewerBriefs[0]!;
      expect(reviewerBrief.split(sectionHeading)).toHaveLength(2);
      const sectionOpening = `\n\n${sectionHeading}\n`;
      expect(reviewerBrief.includes(sectionOpening)).toBe(true);
      const sectionStart = reviewerBrief.indexOf(sectionOpening) + 2;
      const sectionBoundaries = ["\n\n### ", "\n\nInstructions:"]
        .map((boundary) => reviewerBrief.indexOf(boundary, sectionStart + sectionHeading.length))
        .filter((index) => index !== -1);
      expect(sectionBoundaries).not.toHaveLength(0);
      expect(reviewerBrief.slice(sectionStart, Math.min(...sectionBoundaries))).toBe(expectedDriverRequiredSection);

      // Both driver grade stage AND ShellGateRecorder (`gate record answer-key`) ran keytool.py with --oracle-files and --files, and ZERO failed early invocations occurred!
      const ktRecords = readFileSync(keytoolLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const ktEntries = ktRecords.filter((r) => r.event === "entry");
      const ktCalls = ktRecords.filter((r) => r.event === "completed") as Array<{
        commit_sha: string;
        files: string[];
        oracle_files: string[];
        oracle_a: string;
        oracle_b: string;
        cases: Array<{ layer: string; rule: string; input: { n: number } }>;
        require_rules: string;
      }>;
      expect(ktEntries).toEqual([
        { event: "entry", commit_sha: fixedHeadSha },
        { event: "entry", commit_sha: fixedHeadSha },
      ]);
      expect(ktCalls).toHaveLength(2);
      const expectedOracleFiles = [
        join(stateDir, "runs", init.runId, "oracles", "oracle_a.py"),
        join(stateDir, "runs", init.runId, "oracles", "oracle_b.py"),
      ];
      const expectedPythonCmd = (p: string): string =>
        /^[A-Za-z0-9_./:@%+=,-]+$/u.test(p) ? `python3 ${p}` : `python3 '${p.replaceAll("'", "'\"'\"'")}'`;
      for (const c of ktCalls) {
        expect(c.commit_sha).toBe(fixedHeadSha);
        expect(c.files).toEqual(["app.py", "scripts/grade_runner.py"]);
        expect(c.oracle_files).toEqual(expectedOracleFiles);
        expect(c.oracle_a).toBe(expectedPythonCmd(expectedOracleFiles[0]!));
        expect(c.oracle_b).toBe(expectedPythonCmd(expectedOracleFiles[1]!));
        expect(c.cases).toEqual([
          { layer: "core", rule: "R-DOUBLE", input: { n: 2 } },
          { layer: "core", rule: "R-ZERO", input: { n: 0 } },
          { layer: "core", rule: "R-DOUBLE", input: { n: 5 } },
        ]);
        expect(c.require_rules).toBe("R-DOUBLE,R-ZERO");
      }
    } finally {
      fakeT3.stop();
    }
  });

  test("Fix A (pipeline — key_spec_ambiguous stop, runner descriptors, grader file lists, fix-completion replay)", async () => {
    const caseDir = join(tmpDir, "fix-a-override-and-ambiguous");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-a-override"], repoDir);
    const headSha = commitFile(repoDir, "app.py", "def f(n): return n * 2\n", "impl");

    // 1. Ambiguous arbiter ruling on entry-point disagreement stops cleanly with key_spec_ambiguous.
    const fakeAmbig = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("arbiter")) {
          return {
            ruling: "ambiguous",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "f",
              signature: "f(n)",
              input_schema: "int",
              output_schema: "int",
            },
            rules: ["R1"],
            public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"n": 1}' }],
            base_runner: null,
            reason: "Request does not specify whether negative numbers clamp or negate.",
          };
        }
        return {
          status: "contract",
          oracle_command: null,
          rules: ["R1"],
          reason: "contract",
          grade_mode: "oracle-grade",
          entry_point: {
            kind: "function",
            name: title.includes("key_writer_a") ? "clampValue" : "negateValue",
            signature: "fn(n: int) -> int",
            input_schema: "{ n: int }",
            output_schema: "int",
          },
          base_runner: null,
          public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"n": -1}' }],
        };
      },
    });
    try {
      const stateAmbig = join(caseDir, "state-ambig");
      const initAmbig = initializeRun({
        requestBytes: Buffer.from("Handle negative inputs appropriately.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-ambig",
        stateDir: stateAmbig,
        mcpUrl: fakeAmbig.mcpUrl,
        mode: "full",
      });
      const stopped = await runPipeline(initAmbig.runId, {
        stateDir: stateAmbig,
        mcpUrl: fakeAmbig.mcpUrl,
        token: fakeAmbig.token,
        issueFiler: new InMemoryIssueFiler(),
        buildRunner: () => {
          throw new Error("build must not start when key_spec_ambiguous stops the run");
        },
      });
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("key_spec_ambiguous");
      expect(stopped.runStopped?.question).toContain("negative numbers clamp or negate");
    } finally {
      fakeAmbig.stop();
    }

    // 2. Runner descriptor validation, KeytoolGrader file lists, and fix-completion replay (fake T3 server for initializeRun).
    const oraclePy = "import json, sys\nd = json.load(sys.stdin)\nprint(json.dumps({'status':'ok','results':[{'ok':True,'value':int(c['input']['n'])*2} for c in d['cases']]}))\n";
    const genPy = "import argparse, json\nap=argparse.ArgumentParser(); ap.add_argument('--seed'); ap.add_argument('--attempt'); ap.parse_args()\nprint(json.dumps({'cases':[{'layer':'core','rule':'R1','input':{'n':2}}]}))\n";
    const overrideInputs = join(caseDir, "override-inputs.json");
    writeFileSync(overrideInputs, JSON.stringify({ cases: [{ layer: "core", rule: "R1", input: { n: 5 } }] }));
    const fakeOverride = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return { language: "python3", oracle_source: oraclePy, input_gen_source: genPy, reason: "phase 4b" };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R1"],
            reason: "contract",
            grade_mode: "oracle-grade",
            entry_point: { kind: "function", name: "f", signature: "f(n)", input_schema: "{ n: int }", output_schema: "int" },
            base_runner: null,
            public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"n": 2}' }],
          };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    try {
      // S1 & S3: Runner descriptor binds argv to entry via explicit allowlist, handles Swift Package.swift before .swift, rejects conflicting selectors/unsupported leading flags, and accepts `python3 -u`.
      const { validateRunnerDescriptor, runnerDescriptorToExecArgv } = await import("./schemas.ts");
      const s1Errors: string[] = [];
      validateRunnerDescriptor(
        { runtime: "python3", entry: "README.md", argv: ["scripts/actual_runner.py"] },
        "runner",
        s1Errors,
      );
      expect(s1Errors.join("; ")).toContain("must equal runner.entry");

      const unsupportedFlagErrors: string[] = [];
      validateRunnerDescriptor(
        { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["-W", "ignore", "scripts/grade_runner.py"] },
        "runner",
        unsupportedFlagErrors,
      );
      expect(unsupportedFlagErrors.join("; ")).toContain("unsupported leading flag '-W'");

      const swiftErrors: string[] = [];
      const swiftPkg = validateRunnerDescriptor(
        { runtime: "swift", entry: "Package.swift", argv: ["run", "GradeRunner"] },
        "swiftPkg",
        swiftErrors,
      );
      expect(swiftErrors).toEqual([]);
      expect(runnerDescriptorToExecArgv(swiftPkg!)).toEqual(["swift", "run", "--package-path", ".", "GradeRunner"]);

      const badSwiftErrors: string[] = [];
      validateRunnerDescriptor(
        { runtime: "swift", entry: "Package.swift", argv: ["run", "--package-path=other", "GradeRunner"] },
        "swiftPkg",
        badSwiftErrors,
      );
      expect(badSwiftErrors.join("; ")).toContain("--package-path must equal '.'");

      const pyFlagErrors: string[] = [];
      const pyUnbuffered = validateRunnerDescriptor(
        { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["-u", "scripts/grade_runner.py"] },
        "pyUnbuffered",
        pyFlagErrors,
      );
      expect(pyFlagErrors).toEqual([]);
      expect(runnerDescriptorToExecArgv(pyUnbuffered!)).toEqual(["python3", "-u", "scripts/grade_runner.py"]);

      // S8: Binary assets stay in `--files` while `--candidate-files` passes only UTF-8 text files and `--oracle-files` forwards the complete oracle list!
      const pngPath = join(repoDir, "icon.png");
      writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]));
      const { KeytoolGrader: KTGrader } = await import("./grader.ts");
      let capturedBinaryArgs: ReadonlyArray<string> = [];
      const binGrader = new KTGrader({
        mode: "oracle-grade",
        runnerCommand: "python3 scripts/grade_runner.py",
        inputsPath: overrideInputs,
        runCommand: (cmd) => {
          capturedBinaryArgs = cmd;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              accepted: true,
              commit_sha: headSha,
              inputs_sha256: "e".repeat(64),
              failing_rules: [],
              canary_leaked: false,
            }),
            stderr: "",
          };
        },
      });
      await binGrader.grade({
        runId: "s8-bin",
        repoRoot: repoDir,
        baseCommitSha: baseSha,
        headCommitSha: headSha,
        requestSha256: "1".repeat(64),
        oracles: [
          { id: "a", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "a".repeat(64), runnerCommand: ["python3", "oa.py"] },
          { id: "b", family: "google", provider: "antigravity", model: "gemini-4-neon", oracleSha256: "b".repeat(64), runnerCommand: ["python3", "ob.py"] },
        ],
        oracleFiles: ["/tmp/oa.py", "/tmp/ob.py"],
        trackedFiles: ["app.py", "icon.png"],
        attempt: 1,
      });
      const extractFlagList = (argv: ReadonlyArray<string>, flag: string): string[] => {
        const start = argv.indexOf(flag);
        if (start === -1) return [];
        const vals: string[] = [];
        for (let i = start + 1; i < argv.length && !argv[i]!.startsWith("--"); i += 1) {
          vals.push(argv[i]!);
        }
        return vals;
      };
      expect(extractFlagList(capturedBinaryArgs, "--files")).toEqual(["app.py", "icon.png"]);
      expect(extractFlagList(capturedBinaryArgs, "--candidate-files")).toEqual(["app.py"]);
      expect(extractFlagList(capturedBinaryArgs, "--oracle-files")).toEqual(["/tmp/oa.py", "/tmp/ob.py"]);
      rmSync(pngPath, { force: true });

      // S4: Replay after pending_fix_completed (before build_completed) atomically restores newHeadSha, claims, and gradeRunner!
      const s4StateDir = join(caseDir, "state-s4");
      const s4Init = initializeRun({
        requestBytes: Buffer.from("Test S4 atomic fix completion.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-s4",
        stateDir: s4StateDir,
        mcpUrl: fakeOverride.mcpUrl,
        mode: "full",
      });
      const { appendNextJournalEntry, resolveRunPaths } = await import("./journal.ts");
      const s4JournalPath = resolveRunPaths(s4StateDir, s4Init.runId).journalPath;
      appendNextJournalEntry(s4JournalPath, {
        runId: s4Init.runId,
        type: "build_completed",
        stage: "build",
        transitionId: `${s4Init.runId}:build:1`,
        payload: { headSha: baseSha, branch: "feat/s4", baseBranch: "main", claims: ["initial"] },
      });
      appendNextJournalEntry(s4JournalPath, {
        runId: s4Init.runId,
        type: "pending_fix_completed",
        stage: "grade",
        transitionId: `${s4Init.runId}:fix:grade:1:done`,
        payload: {
          clientRequestId: `fullsend:${s4Init.runId}:fix:grade:1:${baseSha}`,
          previousHeadSha: baseSha,
          newHeadSha: headSha,
          claims: ["fixed-shim"],
          gradeRunner: { runtime: "python3", entry: "scripts/grade_runner.py", argv: ["scripts/grade_runner.py"] },
        },
      });
      const s4Replayed = replayJournal(s4JournalPath).state;
      expect(s4Replayed.headSha).toBe(headSha);
      expect(s4Replayed.build?.headSha).toBe(headSha);
      expect(s4Replayed.build?.claims).toEqual(["fixed-shim"]);
      expect(s4Replayed.build?.gradeRunner).toEqual({
        runtime: "python3",
        entry: "scripts/grade_runner.py",
        argv: ["scripts/grade_runner.py"],
      });
    } finally {
      fakeOverride.stop();
    }
  });

  test("Fix B (part 1 — key/review/limit CLI resume and S4 clarification forwarding)", async () => {
    const caseDir = join(tmpDir, "fix-b-pipeline-resume-1");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fixb"], repoDir);
    const sha1 = commitFile(repoDir, "feature.txt", "v1\n", "commit 1");
    const sha2 = commitFile(repoDir, "feature.txt", "v2\n", "commit 2");
    const sha3 = commitFile(repoDir, "feature.txt", "v3\n", "commit 3");
    const mergeSha = "9".repeat(40);
    const { runCli } = await import("./fullsend.ts");
    const makeFakeMerge = (client: FakePrClient): MergeRunner => ({
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (client.pr) {
          client.pr = { ...client.pr, state: "MERGED", mergeCommitSha: mergeSha };
        }
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    });

    // 1. key_spec_ambiguous -> bare CLI resume stays stopped (exit 2) -> CLI `resume --answer-file`
    //    re-runs key with authoritative clarification, forwards clarification to default T3 builder (S4), and merges!
    {
      const stateDir = join(caseDir, "state-key-ambig");
      const prClient = new FakePrClient();
      const mergeRunner = makeFakeMerge(prClient);
      const seenResumedKeyMessages: Record<string, string> = {};
      let seenBuilderPrompt = "";
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            if (msg.includes("Owner Clarification (Authoritative)")) {
              seenResumedKeyMessages[title.includes("key_writer_a") ? "key_writer_a" : "key_writer_b"] = msg;
              return {
                status: "no_contract",
                oracle_command: null,
                rules: [],
                reason: "Owner confirmed docs-only edit with no behavioral contract.",
              };
            }
            if (title.includes("key_writer_a")) {
              return {
                status: "no_contract",
                oracle_command: null,
                rules: [],
                reason: "Looks like docs.",
              };
            }
            return {
              status: "contract",
              oracle_command: null,
              rules: ["R1"],
              reason: "Looks like behavior.",
              grade_mode: "oracle-grade",
              entry_point: {
                kind: "command",
                name: "help",
                signature: "cli --help",
                input_schema: "{ args: string[] }",
                output_schema: "string",
              },
              base_runner: null,
              public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"args": ["--help"]}' }],
            };
          }
          if (title.includes("arbiter")) {
            return {
              ruling: "ambiguous",
              grade_mode: null,
              entry_point: null,
              rules: [],
              public_fixtures: [],
              base_runner: null,
              reason: "Request does not clarify whether docs-only or behavioral change.",
            };
          }
          if (title.startsWith("fullsend-build-")) {
            runGit(["reset", "--hard", sha1], repoDir);
            seenBuilderPrompt = msg;
            return {
              claims: ["Updated README example only"],
              grade_runner: null,
            };
          }
          if (title.includes("reviewer")) {
            return {
              verdict: "APPROVE",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [],
            };
          }
          return {};
        },
      });
      try {
        fake.registerProject({ id: "proj-fixb-1", title: "fixb-1", workspaceRoot: repoDir });
        const init = initializeRun({
          requestBytes: Buffer.from("Update CLI help text.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fixb-1",
          stateDir,
          mcpUrl: fake.mcpUrl,
          mode: "full",
        });
        const sharedOpts = {
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          // Default T3 buildRunner is intentionally used here so S4 is verified on the real builder prompt!
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        };
        const stopped = await runPipeline(init.runId, sharedOpts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("key_spec_ambiguous");
        expect(stopped.runStopped?.question).toBe(
          `Independent cross-family key writers disagreed on the entry point or contract rules, and the third-family arbiter ruled the specification ambiguous: Request does not clarify whether docs-only or behavioral change.. Resume with \`fullsend resume ${init.runId} --answer "<clarification>"\`.`,
        );

        // Bare CLI resume without --answer stays stopped (exit 2) with zero extra checker launches and identical stop record.
        const launchesAtStop = fake.launchedThreads.length;
        const bareCode = await runCli(
          ["resume", init.runId, "--state-dir", stateDir, "--mcp-url", fake.mcpUrl],
          { pipeline: sharedOpts },
        );
        expect(bareCode).toBe(2);
        expect(fake.launchedThreads).toHaveLength(launchesAtStop);
        expect(replayJournal(init.runPaths.journalPath).state.runStopped).toEqual(stopped.runStopped);

        // CLI --detach without required --answer exits 2 without spawning a worker!
        const detachBlockedCode = await runCli(["resume", init.runId, "--detach", "--state-dir", stateDir]);
        expect(detachBlockedCode).toBe(2);
        expect(fake.launchedThreads).toHaveLength(launchesAtStop);

        // CLI validation checks: mutually exclusive --answer/--answer-file and invalid --extend-limit 0.
        const answerFilePath = join(caseDir, "owner-answer.txt");
        writeFileSync(answerFilePath, "This is strictly a docs-only edit; no behavioral contract.\n", "utf8");
        await expect(
          runCli(["resume", init.runId, "--answer", "hi", "--answer-file", answerFilePath, "--state-dir", stateDir]),
        ).rejects.toThrow(/either --answer or --answer-file/u);
        await expect(
          runCli(["resume", init.runId, "--extend-limit", "0", "--state-dir", stateDir]),
        ).rejects.toThrow(/Invalid --extend-limit/u);

        // Real CLI `resume --answer-file` persists stop_resumed, re-runs key, passes clarification to default builder (S4), and completes!
        const resumedCode = await runCli(
          ["resume", init.runId, "--answer-file", answerFilePath, "--state-dir", stateDir, "--mcp-url", fake.mcpUrl],
          { pipeline: sharedOpts },
        );
        expect(resumedCode).toBe(0);
        const completed = replayJournal(init.runPaths.journalPath).state;
        expect(completed.status).toBe("completed");
        expect(completed.merge?.mergeCommitSha).toBe(mergeSha);
        expect(completed.stopResumptions).toHaveLength(1);
        expect(completed.stopResumptions[0]?.stopReason).toBe("key_spec_ambiguous");
        expect(completed.stopResumptions[0]?.answer).toBe(
          "This is strictly a docs-only edit; no behavioral contract.",
        );
        expect(completed.keyStage?.decision).toBe("skipped_no_contract");
        expect(completed.grades[0]?.reason).toBe(
          "Both independent cross-family key writers returned no_contract: Owner confirmed docs-only edit with no behavioral contract.",
        );
        // Assert exact authoritative owner clarification block after `---` in BOTH resumed key writers AND the default builder prompt (S4), while request.txt stayed verbatim!
        const expectedAnswerSection = [
          "### Owner Clarification (Authoritative)",
          "",
          "The owner provided the following authoritative clarification(s) to resolve earlier stops/ambiguity. Treat these as binding requirements alongside the verbatim user request above:",
          "1. This is strictly a docs-only edit; no behavioral contract.",
        ].join("\n");
        for (const text of [
          seenResumedKeyMessages.key_writer_a,
          seenResumedKeyMessages.key_writer_b,
          seenBuilderPrompt,
        ]) {
          expect(typeof text).toBe("string");
          const sepIdx = text!.indexOf("\n---\n");
          expect(sepIdx).toBeGreaterThan(-1);
          const afterSep = text!.slice(sepIdx + 5);
          const headingIdx = afterSep.indexOf("### Owner Clarification (Authoritative)");
          expect(headingIdx).toBeGreaterThan(-1);
          const restFromHeading = afterSep.slice(headingIdx);
          const nextSectionMatch = restFromHeading.slice(1).match(/\n##+ /u);
          const actualSection = (
            nextSectionMatch?.index !== undefined
              ? restFromHeading.slice(0, nextSectionMatch.index + 1)
              : restFromHeading
          ).trim();
          expect(actualSection).toBe(expectedAnswerSection);
        }
        expect(readFileSync(init.runPaths.requestPath, "utf8")).toBe("Update CLI help text.\n");

        // Completed run rejects extra CLI resume flags.
        await expect(
          runCli(
            ["resume", init.runId, "--answer", "too late", "--state-dir", stateDir, "--mcp-url", fake.mcpUrl],
            { pipeline: sharedOpts },
          ),
        ).rejects.toThrow(/already 'completed'/u);
      } finally {
        fake.stop();
      }
    }

    // 2. ambiguous_requires_owner in review -> CLI `resume --answer` runs builder fix, re-verifies, reviews new head with owner ruling, and merges!
    {
      const stateDir = join(caseDir, "state-review-owner");
      const prClient = new FakePrClient();
      const mergeRunner = makeFakeMerge(prClient);
      const fixFeedbacks: string[] = [];
      let reviewerMsgOnSha2 = "";
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
          }
          if (title.includes("arbiter")) {
            return {
              ruling: "ambiguous",
              category: "general",
              reason: "Both interpretations of the error format are plausible without owner decision.",
              precedent_establishes_reading: false,
              precedent_cited: null,
              reversible: false,
              agrees_with: "neither",
              decision: "Should errors print JSON or plain text?",
            };
          }
          if (title.includes("reviewer")) {
            if (msg.includes(sha2)) {
              reviewerMsgOnSha2 = msg;
              return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
            }
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [
                {
                  id: "F1",
                  severity: "blocker", category: "general",
                  file: "feature.txt",
                  line: 1,
                  summary: "Error format unclear.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return {};
        },
      });
      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Format CLI error output.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fixb-2",
          stateDir,
          mcpUrl: fake.mcpUrl,
          mode: "full",
        });
        const sharedOpts = {
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha1, branch: "feat/fixb-review-ans", baseBranch: "main" }),
          fixRunner: (ctx: { readonly feedback: string }) => {
            fixFeedbacks.push(ctx.feedback);
            return { headSha: sha2 };
          },
          requestBuilderReply: () => ({
            responses: [{ finding_id: "F1", action: "dispute", reason: "Plain text matches CLI style." }],
          }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        };
        const stopped = await runPipeline(init.runId, sharedOpts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("ambiguous_requires_owner");
        expect(stopped.runStopped?.question).toBe(
          'Owner decision required for ambiguous blocker [F1] at feature.txt:1 ("Error format unclear."): cannot auto-decide (no_precedent_cited, irreversible, no_two_family_agreement). Arbiter (claude-fable-5-2): Both interpretations of the error format are plausible without owner decision.',
        );

        expect(
          await runCli(["resume", init.runId, "--state-dir", stateDir, "--mcp-url", fake.mcpUrl], {
            pipeline: sharedOpts,
          }),
        ).toBe(2);

        const code = await runCli(
          [
            "resume",
            init.runId,
            "--answer",
            "Always print plain text errors.",
            "--state-dir",
            stateDir,
            "--mcp-url",
            fake.mcpUrl,
          ],
          { pipeline: sharedOpts },
        );
        expect(code).toBe(0);
        const completed = replayJournal(init.runPaths.journalPath).state;
        expect(completed.status).toBe("completed");
        expect(completed.headSha).toBe(sha2);
        expect(completed.merge?.mergeCommitSha).toBe(mergeSha);
        expect(completed.stopResumptions[0]?.answer).toBe("Always print plain text errors.");
        expect(fixFeedbacks).toEqual([
          [
            "Owner authoritative ruling to unblock review stop (ambiguous_requires_owner):",
            "",
            "Always print plain text errors.",
            "",
            `Apply this ruling on commit ${sha1} and commit the updated changes.`,
          ].join("\n"),
        ]);
        const revSepIdx = reviewerMsgOnSha2.indexOf("\n---\n");
        expect(revSepIdx).toBeGreaterThan(-1);
        const revAfterSep = reviewerMsgOnSha2.slice(revSepIdx + 5);
        const revHeadingIdx = revAfterSep.indexOf("### Owner Clarification (Authoritative)");
        expect(revHeadingIdx).toBeGreaterThan(-1);
        const revRest = revAfterSep.slice(revHeadingIdx);
        const revNextMatch = revRest.slice(1).match(/\n##+ /u);
        const revActualSection = (
          revNextMatch?.index !== undefined ? revRest.slice(0, revNextMatch.index + 1) : revRest
        ).trim();
        expect(revActualSection).toBe(
          [
            "### Owner Clarification (Authoritative)",
            "",
            "The owner provided the following authoritative clarification(s) to resolve earlier stops/ambiguity. Treat these as binding requirements alongside the verbatim user request above:",
            "1. Always print plain text errors.",
          ].join("\n"),
        );
      } finally {
        fake.stop();
      }
    }

    // 3. review_round_limit_reached -> CLI `resume --extend-limit 1` extends review budget and merges!
    {
      const stateDir = join(caseDir, "state-review-limit");
      const prClient = new FakePrClient();
      const mergeRunner = makeFakeMerge(prClient);
      const customLockPath = join(caseDir, "lock-1-round.json");
      const baseLock = JSON.parse(readFileSync(join(import.meta.dir, "lock.json"), "utf8")) as Record<string, unknown>;
      const rolesObj = { ...(baseLock.roles as Record<string, Record<string, unknown>>) };
      rolesObj.reviewer = { ...rolesObj.reviewer, maxRounds: 1 };
      writeFileSync(customLockPath, JSON.stringify({ ...baseLock, roles: rolesObj }, null, 2), "utf8");

      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
          }
          if (title.includes("reviewer")) {
            if (msg.includes(sha2)) {
              return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
            }
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [
                {
                  id: "F1",
                  severity: "blocker", category: "general",
                  file: "feature.txt",
                  line: 1,
                  summary: "Fix typo.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return {};
        },
      });
      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Fix typo.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fixb-3",
          lockPath: customLockPath,
          stateDir,
          mcpUrl: fake.mcpUrl,
          mode: "full",
        });
        const sharedOpts = {
          stateDir,
          lockPath: customLockPath,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha1, branch: "feat/fixb-rev-lim", baseBranch: "main" }),
          fixRunner: () => ({ headSha: sha2 }),
          requestBuilderReply: () => ({ responses: [{ finding_id: "F1", action: "fix", reason: "Fixing typo." }] }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        };
        const stopped = await runPipeline(init.runId, sharedOpts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("review_round_limit_reached");
        expect(
          await runCli(["resume", init.runId, "--state-dir", stateDir, "--lock", customLockPath, "--mcp-url", fake.mcpUrl], {
            pipeline: sharedOpts,
          }),
        ).toBe(2);

        const code = await runCli(
          [
            "resume",
            init.runId,
            "--extend-limit",
            "1",
            "--state-dir",
            stateDir,
            "--lock",
            customLockPath,
            "--mcp-url",
            fake.mcpUrl,
          ],
          { pipeline: sharedOpts },
        );
        expect(code).toBe(0);
        const completed = replayJournal(init.runPaths.journalPath).state;
        expect(completed.status).toBe("completed");
        expect(completed.headSha).toBe(sha2);
        expect(completed.stopResumptions[0]?.extraRounds).toBe(1);
        expect(completed.reviewLoop?.maxRounds).toBe(2);
        expect(completed.reviewLoop?.approved?.round).toBe(2);
      } finally {
        fake.stop();
      }
    }
  });

  test("Fix B (part 2 — proof/grade/sweep/CI recovery and S1-S3 regressions)", async () => {
    const caseDir = join(tmpDir, "fix-b-pipeline-resume-2");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fixb"], repoDir);
    const sha1 = commitFile(repoDir, "feature.txt", "v1\n", "commit 1");
    const sha2 = commitFile(repoDir, "feature.txt", "v2\n", "commit 2");
    const sha3 = commitFile(repoDir, "feature.txt", "v3\n", "commit 3");
    const mergeSha = "9".repeat(40);
    const { runCli } = await import("./fullsend.ts");
    const makeFakeMerge = (client: FakePrClient): MergeRunner => ({
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (client.pr) {
          client.pr = { ...client.pr, state: "MERGED", mergeCommitSha: mergeSha };
        }
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    });

    // 4. All config & limit & transient stops via CLI (exercising the REAL KeytoolGrader with deterministic fixtures!):
    //    proof_command_required -> CLI --proof-cmd, proof_fix_limit_reached -> CLI --extend-limit 1 (no double-count!),
    //    the fix reports the builder's runner shim so the REAL keytool.py grades on the locked entry-point spec,
    //    sweep_adapter_required -> CLI --sweep-dir/--sweep-new-cmd, and ci_wait_timeout -> bare CLI resume!
    {
      const stateDir = join(caseDir, "state-cfg-lim-ci");
      const repo4Dir = join(caseDir, "repo-real-grade");
      const base4Sha = initGitRepo(repo4Dir);
      runGit(["checkout", "-b", "feat/fixb-multi-stop"], repo4Dir);
      const r4Sha1 = commitFile(repo4Dir, "feature.txt", "v1\n", "commit 1");
      const deterministicPy = [
        "import json, sys",
        "data = json.load(sys.stdin)",
        "out = [{'ok': True, 'value': c['input']['n'] * 2} for c in data['cases']]",
        "print(json.dumps({'status': 'ok', 'results': out}))",
      ].join("\n");
      const r4Sha2 = commitFile(repo4Dir, "runner.py", `${deterministicPy}\n`, "add deterministic runner");
      const prClient = new FakePrClient();
      const mergeRunner = makeFakeMerge(prClient);
      const proofHeadsSeen: string[] = [];
      const proofCommandsSeen: Array<ReadonlyArray<string>> = [];
      const seenSweepConfigs: Array<{ dir: string; newCmd: string } | undefined> = [];
      let ciTimeoutOnce = true;
      const origGetCheckRuns = prClient.getCheckRuns.bind(prClient);
      prClient.getCheckRuns = async (params) => {
        if (ciTimeoutOnce) {
          ciTimeoutOnce = false;
          return {
            headSha: params.headSha,
            state: "pending",
            checks: [{ name: "ci", status: "IN_PROGRESS", conclusion: null }],
            failingChecks: [],
            summary: "CI still running.",
          };
        }
        return origGetCheckRuns(params);
      };
      // Written independently of runner.py so keytool's oracle copy check does not flag the candidate.
      const doublingOraclePy = [
        "import sys, json as j",
        "payload = j.loads(sys.stdin.read())",
        "values = []",
        "for case in payload['cases']:",
        "    k = case['input']['n']",
        "    values.append({'ok': True, 'value': k + k})",
        "sys.stdout.write(j.dumps({'status': 'ok', 'results': values}))",
      ].join("\n");
      const doublingGenPy = [
        "import argparse, json",
        "ap = argparse.ArgumentParser()",
        "ap.add_argument('--seed', required=True)",
        "ap.add_argument('--attempt', required=True)",
        "ap.parse_args()",
        "print(json.dumps({'cases': [{'layer': 'core', 'rule': 'R1', 'input': {'n': 3}}, {'layer': 'core', 'rule': 'R1', 'input': {'n': 7}}]}))",
      ].join("\n");
      const sweepDirPath = join(caseDir, "sweep-work");
      mkdirSync(sweepDirPath, { recursive: true });
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            if (msg.includes("Phase 4b: Executable Oracle")) {
              return {
                language: "python3",
                oracle_source: `${doublingOraclePy}\n`,
                input_gen_source: `${doublingGenPy}\n`,
                reason: "phase 4b oracle & generator",
              };
            }
            return {
              status: "contract",
              oracle_command: null,
              rules: ["R1"],
              reason: "Deterministic doubling contract.",
              grade_mode: "oracle-grade",
              entry_point: {
                kind: "function",
                name: "double",
                signature: "double(n: int) -> int",
                input_schema: "JSON object with integer n",
                output_schema: "integer 2*n",
              },
              base_runner: null,
              public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"n": 5}' }],
            };
          }
          if (title.includes("reviewer")) {
            return { verdict: "APPROVE", reviewed_base: base4Sha, reviewed_head: r4Sha2, findings: [] };
          }
          return {};
        },
      });
      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Double input integer n via runner.py.\n", "utf8"),
          repoRoot: repo4Dir,
          repoSlug: "BrettHamlin/tstack",
          baseSha: base4Sha,
          baseBranch: "main",
          projectId: "proj-fixb-4",
          stateDir,
          mcpUrl: fake.mcpUrl,
          mode: "full",
        });
        const makeSharedOpts = (ciTimeoutMs: number) => ({
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: r4Sha1, branch: "feat/fixb-multi-stop", baseBranch: "main" }),
          fixRunner: () => ({
            headSha: r4Sha2,
            gradeRunner: { runtime: "python3" as const, entry: "runner.py", argv: ["runner.py"] },
          }),
          proofRunner: (ctx: { readonly headSha: string; readonly commands: ReadonlyArray<string> }) => {
            if (ctx.commands.length === 0) {
              return {
                passed: false,
                needsConfig: true,
                commands: [],
                summary: "missing proof cmd",
                failureReason: "missing proof cmd",
              };
            }
            proofHeadsSeen.push(ctx.headSha);
            proofCommandsSeen.push([...ctx.commands]);
            if (ctx.headSha === r4Sha1) {
              return { passed: false, commands: ctx.commands, summary: "fail on sha1", failureReason: "fail on sha1" };
            }
            return { passed: true, commands: ctx.commands, summary: "pass on sha2" };
          },
          // No fake grader override: real KeytoolGrader executes keytool.py with the builder's runner and the locked input generator!
          sweepRunner: (ctx: { readonly sweepConfig?: { readonly dir: string; readonly newCmd: string } }) => {
            seenSweepConfigs.push(ctx.sweepConfig);
            if (!ctx.sweepConfig) {
              return {
                status: "failed" as const,
                needsAdapter: true,
                reason: "sweep required",
                contractPath: "checkpoints.json",
                unexplainedGroups: ["sweep-required:checkpoints.json"],
              };
            }
            return { status: "passed" as const, reason: "sweep green", groups: ["core"], unexplainedGroups: [] };
          },
          integrityScanner: () => ({ flags: [] }),
          maxProofFixRounds: 0,
          ciPollIntervalMs: 0,
          ciTimeoutMs,
        });

        // Step A: stops on proof_command_required.
        const stopA = await runPipeline(init.runId, makeSharedOpts(0));
        expect(stopA.status).toBe("stopped");
        expect(stopA.runStopped?.stopReason).toBe("proof_command_required");

        // Step B: CLI `resume --proof-cmd` -> runs proof on r4Sha1 -> fails -> proof_fix_limit_reached!
        expect(
          await runCli(
            ["resume", init.runId, "--proof-cmd", "bun test", "--state-dir", stateDir, "--mcp-url", fake.mcpUrl],
            { pipeline: makeSharedOpts(0) },
          ),
        ).toBe(2);
        const stopB = replayJournal(init.runPaths.journalPath).state;
        expect(stopB.runStopped?.stopReason).toBe("proof_fix_limit_reached");
        expect(stopB.proofCommands).toEqual(["bun test"]);
        expect(proofHeadsSeen).toEqual([r4Sha1]);
        expect(proofCommandsSeen).toEqual([["bun test"]]);

        // Step C: CLI `resume --extend-limit 1` -> fixes r4Sha1->r4Sha2 WITHOUT re-running r4Sha1 -> proof passes ->
        // REAL KeytoolGrader grades r4Sha2 on the locked spec -> passes -> hits sweep_adapter_required!
        expect(
          await runCli(
            ["resume", init.runId, "--extend-limit", "1", "--state-dir", stateDir, "--mcp-url", fake.mcpUrl],
            { pipeline: makeSharedOpts(0) },
          ),
        ).toBe(2);
        const stopD = replayJournal(init.runPaths.journalPath).state;
        expect(stopD.runStopped?.stopReason).toBe("sweep_adapter_required");
        expect(proofHeadsSeen).toEqual([r4Sha1, r4Sha2]);
        expect(proofCommandsSeen).toEqual([["bun test"], ["bun test"]]);
        const realGradeRec = stopD.grades.find((g) => g.headSha === r4Sha2 && g.status === "passed");
        expect(realGradeRec?.backend).toBe("local");
        expect(typeof realGradeRec?.receiptPath).toBe("string");
        // The locked generator draws the same two cases on every seed, so the inputs digest is fixed.
        const { createHash } = await import("node:crypto");
        const expectedInputsSha = createHash("sha256")
          .update(
            JSON.stringify([
              ["core", "R1", '{"n":3}'],
              ["core", "R1", '{"n":7}'],
            ]),
            "utf8",
          )
          .digest("hex");
        const realReceipt = JSON.parse(readFileSync(realGradeRec!.receiptPath!, "utf8")) as {
          accepted: boolean;
          commit_sha: string;
          inputs_sha256: string;
        };
        expect(realReceipt.accepted).toBe(true);
        expect(realReceipt.commit_sha).toBe(r4Sha2);
        expect(realReceipt.inputs_sha256).toBe(expectedInputsSha);

        // Step E: CLI `resume --sweep-dir ... --sweep-new-cmd ...` persists sweepConfig -> sweep passes -> review approves -> hits ci_wait_timeout!
        expect(
          await runCli(
            [
              "resume",
              init.runId,
              "--sweep-dir",
              sweepDirPath,
              "--sweep-new-cmd",
              "python3 capture.py",
              "--state-dir",
              stateDir,
              "--mcp-url",
              fake.mcpUrl,
            ],
            { pipeline: makeSharedOpts(0) },
          ),
        ).toBe(2);
        const stopE = replayJournal(init.runPaths.journalPath).state;
        expect(stopE.runStopped?.stopReason).toBe("ci_wait_timeout");
        expect(stopE.sweepConfig).toEqual({ dir: sweepDirPath, newCmd: "python3 capture.py" });
        expect(seenSweepConfigs.at(-1)).toEqual({ dir: sweepDirPath, newCmd: "python3 capture.py" });

        // Step F: bare CLI `resume` on ci_wait_timeout retries CI polling -> green -> merges -> completed!
        expect(
          await runCli(["resume", init.runId, "--state-dir", stateDir, "--mcp-url", fake.mcpUrl], {
            pipeline: makeSharedOpts(5_000),
          }),
        ).toBe(0);
        const done = replayJournal(init.runPaths.journalPath).state;
        expect(done.status).toBe("completed");
        expect(done.headSha).toBe(r4Sha2);
        expect(done.merge?.mergeCommitSha).toBe(mergeSha);
        expect(done.stopResumptions.map((r) => r.stopReason)).toEqual([
          "proof_command_required",
          "proof_fix_limit_reached",
          "sweep_adapter_required",
          "ci_wait_timeout",
        ]);
      } finally {
        fake.stop();
      }
    }

    // 5. S1, S2, S3, S5 regressions:
    //    - S1: tampered completed keyStage (arbitrated stripped on a split) refused BEFORE build/grade
    //    - S2: transient key-stage stall resumes WITHOUT incrementing attempt or duplicating writer launches
    //    - S3: proof_fix_limit_reached inside review onFix preserves stage='proof', extends proof, no double-count, approves review
    //    - S5: skeleton stalled_on_approval resumed via CLI records stop_resumed
    {
      // S1: Tampered completed keyStage
      const s1StateDir = join(caseDir, "state-s1-tamper");
      const fakeS1 = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
          }
          if (title.includes("key_writer_b")) {
            return {
              status: "contract",
              oracle_command: null,
              rules: ["R1"],
              reason: "Contract.",
              grade_mode: "oracle-grade",
              entry_point: { kind: "function", name: "f", signature: "f(n)", input_schema: "{ n: int }", output_schema: "int" },
              base_runner: null,
              public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"n": 1}' }],
            };
          }
          return {
            ruling: "no_contract",
            grade_mode: null,
            entry_point: null,
            rules: [],
            public_fixtures: [],
            base_runner: null,
            reason: "Docs-only change.",
          };
        },
      });
      try {
        const s1Init = initializeRun({
          requestBytes: Buffer.from("Update README only.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-s1",
          stateDir: s1StateDir,
          mcpUrl: fakeS1.mcpUrl,
          mode: "full",
        });
        await expect(
          runPipeline(s1Init.runId, {
            stateDir: s1StateDir,
            mcpUrl: fakeS1.mcpUrl,
            token: fakeS1.token,
            issueFiler: new InMemoryIssueFiler(),
            onCheckpoint: (pt) => {
              if (pt === "after_stage:key") throw new Error("Simulated crash after completed key stage");
            },
          }),
        ).rejects.toThrow(/Simulated crash after completed key stage/u);

        // Tamper with journal.jsonl: strip arbitrated:true from the completed key_stage_decided entry!
        const rawJournal = readFileSync(s1Init.runPaths.journalPath, "utf8");
        const tampered = rawJournal.replace('"arbitrated":true,', "").replace(',"arbitrated":true', "");
        expect(tampered).not.toBe(rawJournal);
        writeFileSync(s1Init.runPaths.journalPath, tampered, "utf8");

        let buildCalled = false;
        await expect(
          runPipeline(s1Init.runId, {
            stateDir: s1StateDir,
            mcpUrl: fakeS1.mcpUrl,
            token: fakeS1.token,
            issueFiler: new InMemoryIssueFiler(),
            buildRunner: () => {
              buildCalled = true;
              return { headSha: sha1, branch: "feat/s1", baseBranch: "main" };
            },
          }),
        ).rejects.toThrow(/disagrees with writer statuses/u);
        expect(buildCalled).toBe(false);

        // S1b: Stripping keyWriterB completely (so replay drops keyStage while completedStages still has 'key') MUST also refuse before build!
        const lines = rawJournal.trim().split("\n");
        const strippedB = lines
          .map((line) => {
            const obj = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
            if (obj.type === "key_stage_decided" && obj.payload) {
              delete obj.payload.keyWriterB;
            }
            return JSON.stringify(obj);
          })
          .join("\n") + "\n";
        writeFileSync(s1Init.runPaths.journalPath, strippedB, "utf8");
        await expect(
          runPipeline(s1Init.runId, {
            stateDir: s1StateDir,
            mcpUrl: fakeS1.mcpUrl,
            token: fakeS1.token,
            issueFiler: new InMemoryIssueFiler(),
            buildRunner: () => {
              buildCalled = true;
              return { headSha: sha1, branch: "feat/s1", baseBranch: "main" };
            },
          }),
        ).rejects.toThrow(/missing a valid journaled key_stage_decided record/u);
        expect(buildCalled).toBe(false);
      } finally {
        fakeS1.stop();
      }

      // S2: Transient key-stage stall resumes cleanly with ZERO duplicate key-writer launches
      const s2StateDir = join(caseDir, "state-s2-key-stall");
      const s2PrClient = new FakePrClient();
      const s2Merge = makeFakeMerge(s2PrClient);
      const fakeS2 = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
          }
          if (title.includes("reviewer")) {
            return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha1, findings: [] };
          }
          return {};
        },
      });
      try {
        fakeS2.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });
        const s2Init = initializeRun({
          requestBytes: Buffer.from("Docs edit with transient stall.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-s2",
          stateDir: s2StateDir,
          mcpUrl: fakeS2.mcpUrl,
          mode: "full",
        });
        const s2Opts = {
          stateDir: s2StateDir,
          mcpUrl: fakeS2.mcpUrl,
          token: fakeS2.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: s2PrClient,
          mergeRunner: s2Merge,
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha1, branch: "feat/s2-stall", baseBranch: "main" }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        };
        const stalled = await runPipeline(s2Init.runId, s2Opts);
        expect(stalled.status).toBe("stopped");
        expect(stalled.runStopped?.stage).toBe("key");
        expect(stalled.runStopped?.stopReason).toBe("stalled_on_approval");
        // Fix C: both key writers launch in parallel; one stalled while the other completed cleanly!
        expect(fakeS2.launchedThreads).toHaveLength(2);

        // Approve the stalled thread and resume bare via CLI -> exact 2 key launches total (never 3 or 4)!
        fakeS2.setThreadState(stalled.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });
        expect(
          await runCli(["resume", s2Init.runId, "--state-dir", s2StateDir, "--mcp-url", fakeS2.mcpUrl], {
            pipeline: s2Opts,
          }),
        ).toBe(0);
        const s2KeyLaunches = fakeS2.launchedThreads.filter(
          (t) => String(t.title ?? "").includes("key_writer_a") || String(t.title ?? "").includes("key_writer_b"),
        );
        expect(s2KeyLaunches).toHaveLength(2);
        const s2Done = replayJournal(s2Init.runPaths.journalPath).state;
        expect(s2Done.status).toBe("completed");
        expect(s2Done.stopResumptions[0]?.stopReason).toBe("stalled_on_approval");
      } finally {
        fakeS2.stop();
      }

      // S3: Proof fix limit hit inside review onFix preserves stage='proof', extends proof, no double-count, then approves review!
      const s3StateDir = join(caseDir, "state-s3-review-proof-limit");
      const s3PrClient = new FakePrClient();
      const s3Merge = makeFakeMerge(s3PrClient);
      const s3ProofHeads: string[] = [];
      const fakeS3 = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
          }
          if (title.includes("reviewer")) {
            if (msg.includes(sha3)) {
              return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha3, findings: [] };
            }
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [
                {
                  id: "F1",
                  severity: "blocker", category: "general",
                  file: "feature.txt",
                  line: 1,
                  summary: "Fix edge case.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return {};
        },
      });
      try {
        const s3Init = initializeRun({
          requestBytes: Buffer.from("Review fix hits proof limit.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-s3",
          stateDir: s3StateDir,
          mcpUrl: fakeS3.mcpUrl,
          mode: "full",
        });
        const s3Opts = {
          stateDir: s3StateDir,
          mcpUrl: fakeS3.mcpUrl,
          token: fakeS3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: s3PrClient,
          mergeRunner: s3Merge,
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha1, branch: "feat/s3-proof-in-rev", baseBranch: "main" }),
          fixRunner: (ctx: { readonly headSha: string }) => ({ headSha: ctx.headSha === sha1 ? sha2 : sha3 }),
          requestBuilderReply: () => ({ responses: [{ finding_id: "F1", action: "fix", reason: "Fixing edge case." }] }),
          proofRunner: (ctx: { readonly headSha: string; readonly commands: ReadonlyArray<string> }) => {
            s3ProofHeads.push(ctx.headSha);
            if (ctx.headSha === sha2) {
              return { passed: false, commands: ctx.commands, summary: "sha2 proof fail", failureReason: "sha2 proof fail" };
            }
            return { passed: true, commands: ctx.commands, summary: "ok" };
          },
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          maxProofFixRounds: 0,
          ciPollIntervalMs: 0,
        };
        const s3Stopped = await runPipeline(s3Init.runId, s3Opts);
        expect(s3Stopped.status).toBe("stopped");
        // Underlying proof stop MUST be preserved instead of overwritten by review/fix_proof_failed!
        expect(s3Stopped.runStopped?.stage).toBe("proof");
        expect(s3Stopped.runStopped?.stopReason).toBe("proof_fix_limit_reached");
        expect(s3ProofHeads).toEqual([sha1, sha2]);

        expect(
          await runCli(
            ["resume", s3Init.runId, "--extend-limit", "1", "--state-dir", s3StateDir, "--mcp-url", fakeS3.mcpUrl],
            { pipeline: s3Opts },
          ),
        ).toBe(0);
        const s3Done = replayJournal(s3Init.runPaths.journalPath).state;
        expect(s3Done.status).toBe("completed");
        expect(s3Done.headSha).toBe(sha3);
        expect(s3Done.extraLimits.proof).toBe(1);
        expect(s3Done.extraLimits.review ?? 0).toBe(0);
        // sha2 was NOT re-run or double-counted; builder fixed sha2 -> sha3 directly!
        expect(s3ProofHeads).toEqual([sha1, sha2, sha3]);
        expect(s3Done.reviewLoop?.approved?.headSha).toBe(sha3);
      } finally {
        fakeS3.stop();
      }

      // S3b: Transient stall inside integrity judge during review onFix records stage='integrity' (not 'review') and resumes cleanly!
      const s3bStateDir = join(caseDir, "state-s3b-integrity-stall");
      const s3bPrClient = new FakePrClient();
      const s3bMerge = makeFakeMerge(s3bPrClient);
      let injectIntegrityStall = true;
      const fakeS3b = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
          }
          if (title.includes("integrity_judge")) {
            return {
              verdict: "PASS",
              rulings: [
                {
                  flag_id: "T-11111111",
                  ruling: "KEEP",
                  rule: "R7",
                  category: "test-integrity",
                  reason: "Legitimate test addition.",
                  alternative: null,
                },
              ],
            };
          }
          if (title.includes("reviewer")) {
            if (msg.includes(sha2)) {
              return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
            }
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [
                {
                  id: "F1",
                  severity: "blocker", category: "general",
                  file: "feature.txt",
                  line: 1,
                  summary: "Fix edge case.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return {};
        },
      });
      try {
        const s3bInit = initializeRun({
          requestBytes: Buffer.from("Review fix stalls inside integrity judge.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-s3b",
          stateDir: s3bStateDir,
          mcpUrl: fakeS3b.mcpUrl,
          mode: "full",
        });
        const s3bOpts = {
          stateDir: s3bStateDir,
          mcpUrl: fakeS3b.mcpUrl,
          token: fakeS3b.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: s3bPrClient,
          mergeRunner: s3bMerge,
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha1, branch: "feat/s3b-int-stall", baseBranch: "main" }),
          fixRunner: () => ({ headSha: sha2 }),
          requestBuilderReply: () => ({ responses: [{ finding_id: "F1", action: "fix", reason: "Fixing." }] }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: (ctx: { readonly headSha: string }) => {
            if (ctx.headSha === sha2) {
              if (injectIntegrityStall) {
                injectIntegrityStall = false;
                fakeS3b.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });
              }
              return { flags: [{ id: "T-11111111", summary: "new test" }] };
            }
            return { flags: [] };
          },
          ciPollIntervalMs: 0,
        };
        const s3bStopped = await runPipeline(s3bInit.runId, s3bOpts);
        expect(s3bStopped.status).toBe("stopped");
        expect(s3bStopped.runStopped?.stage).toBe("integrity");
        expect(s3bStopped.runStopped?.stopReason).toBe("stalled_on_approval");
        fakeS3b.setThreadState(s3bStopped.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });
        expect(
          await runCli(["resume", s3bInit.runId, "--state-dir", s3bStateDir, "--mcp-url", fakeS3b.mcpUrl], {
            pipeline: s3bOpts,
          }),
        ).toBe(0);
        const s3bDone = replayJournal(s3bInit.runPaths.journalPath).state;
        expect(s3bDone.status).toBe("completed");
        expect(s3bDone.headSha).toBe(sha2);
        expect(s3bDone.stopResumptions[0]?.stage).toBe("integrity");
      } finally {
        fakeS3b.stop();
      }
    }
  });

  test("Fix C (R-P1): full-mode wait_timeout automatically re-waits across key/build/review while still stopping immediately on stalled_on_approval and terminal status", async () => {
    const caseDir = join(tmpDir, "fix-c-rewait");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fixc-rewait"], repoDir);
    const sha1 = commitFile(repoDir, "README.md", "updated docs\n", "docs update");
    const mergeSha = "c".repeat(40);
    const makeFakeMerge = (client: FakePrClient): MergeRunner => ({
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (client.pr) {
          client.pr = { ...client.pr, state: "MERGED", mergeCommitSha: mergeSha };
        }
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    });

    // 1. Multiple consecutive wait_timeouts across key, default T3 build, and review -> auto re-wait, ZERO stops, merges cleanly!
    {
      const stateDir = join(caseDir, "state-auto-rewait");
      const prClient = new FakePrClient();
      const mergeRunner = makeFakeMerge(prClient);
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs-only edit." };
          }
          if (title.startsWith("fullsend-build-")) {
            return { head_sha: sha1, branch: "feat/fixc-rewait", claims: ["Updated README"], grade_runner: null };
          }
          if (title.includes("reviewer")) {
            return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha1, findings: [] };
          }
          return {};
        },
      });
      try {
        fake.registerProject({ id: "proj-fixc-1", title: "fixc-1", workspaceRoot: repoDir });
        // Inject 2 wait_timeouts PER STAGE (key_writer_a, default T3 build, and reviewer) so every stage proves auto re-wait!
        fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 2,
          match: (_args, thread) => Boolean(thread?.title.includes("key_writer_a")),
        });
        fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 2,
          match: (_args, thread) => Boolean(thread?.title.startsWith("fullsend-build-")),
        });
        fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 2,
          match: (_args, thread) => Boolean(thread?.title.includes("reviewer")),
        });
        const init = initializeRun({
          requestBytes: Buffer.from("Update README wording.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fixc-1",
          stateDir,
          mcpUrl: fake.mcpUrl,
          mode: "full",
        });
        const done = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          waitPollTimeoutMs: 20,
          ciPollIntervalMs: 0,
        });
        expect(done.status).toBe("completed");
        expect(done.merge?.mergeCommitSha).toBe(mergeSha);
        expect(done.runStopped).toBeUndefined();
        expect(done.stopResumptions).toEqual([]);
        // Assert exact per-stage re-waits on the SAME (threadId, runId) across key, build, and review!
        const waitCalls = fake.calls.filter((c) => c.toolName === "t3_thread_wait");
        expect(waitCalls).toHaveLength(10);
        const findThread = (pred: (title: string) => boolean) => {
          const found = fake.launchedThreads.find((t) => pred(t.title));
          if (!found) throw new Error("expected launched thread");
          return found;
        };
        const keyAThread = findThread((t) => t.includes("key_writer_a"));
        const keyBThread = findThread((t) => t.includes("key_writer_b"));
        const buildThread = findThread((t) => t.startsWith("fullsend-build-"));
        const reviewerThread = findThread((t) => t.includes("reviewer"));
        const waitsFor = (tid: string) => waitCalls.filter((c) => c.args.threadId === tid);
        expect(waitsFor(keyAThread.threadId).map((c) => c.args.runId)).toEqual([
          keyAThread.runId,
          keyAThread.runId,
          keyAThread.runId,
        ]);
        expect(waitsFor(keyBThread.threadId).map((c) => c.args.runId)).toEqual([keyBThread.runId]);
        expect(waitsFor(buildThread.threadId).map((c) => c.args.runId)).toEqual([
          buildThread.runId,
          buildThread.runId,
          buildThread.runId,
        ]);
        expect(waitsFor(reviewerThread.threadId).map((c) => c.args.runId)).toEqual([
          reviewerThread.runId,
          reviewerThread.runId,
          reviewerThread.runId,
        ]);
        const stallReadCalls = fake.calls.filter((c) => c.toolName === "t3_thread_read" && c.args.view === "messages");
        expect(stallReadCalls).toHaveLength(6);
      } finally {
        fake.stop();
      }
    }

    // 2. Two wait_timeouts followed by stalled_on_approval (status='running' + pendingRequestCount=2 to isolate pendingRequestCount > 0)
    // -> re-waits through timeouts, stops immediately on pendingRequestCount > 0, and resumes cleanly!
    {
      const stateDir = join(caseDir, "state-rewait-then-stall");
      const prClient = new FakePrClient();
      const mergeRunner = makeFakeMerge(prClient);
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs-only edit." };
          }
          if (title.startsWith("fullsend-build-")) {
            return { head_sha: sha1, branch: "feat/fixc-rewait", claims: ["Updated README"], grade_runner: null };
          }
          if (title.includes("reviewer")) {
            return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha1, findings: [] };
          }
          return {};
        },
      });
      try {
        fake.registerProject({ id: "proj-fixc-2", title: "fixc-2", workspaceRoot: repoDir });
        const init = initializeRun({
          requestBytes: Buffer.from("Update README with approval stall after re-wait.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fixc-2",
          stateDir,
          mcpUrl: fake.mcpUrl,
          mode: "full",
        });
        let injectedBuildFaults = false;
        const opts = {
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          waitPollTimeoutMs: 20,
          ciPollIntervalMs: 0,
          onCheckpoint: (pt: string) => {
            if (pt === "before_stage:build" && !injectedBuildFaults) {
              injectedBuildFaults = true;
              fake.injectFault("t3_thread_wait", {
                kind: "wait_timeout",
                remaining: 2,
                match: (_args, thread) => Boolean(thread?.title.startsWith("fullsend-build-")),
              });
              fake.injectFault("t3_thread_wait", {
                kind: "stalled_on_approval",
                pendingRequestCount: 2,
                threadStatus: "running",
                match: (_args, thread) => Boolean(thread?.title.startsWith("fullsend-build-")),
              });
            }
          },
        };
        const stopped = await runPipeline(init.runId, opts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stage).toBe("build");
        expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
        expect(stopped.runStopped?.pendingRequestCount).toBe(2);
        expect(stopped.runStopped?.threadStatus).toBe("running");
        // 2 key waits + 2 build wait_timeouts + 1 build stalled_on_approval = 5 waits before stopping!
        expect(fake.calls.filter((c) => c.toolName === "t3_thread_wait")).toHaveLength(5);

        fake.setThreadState(stopped.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });
        const resumed = await runPipeline(init.runId, opts);
        expect(resumed.status).toBe("completed");
        expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
      } finally {
        fake.stop();
      }
    }

    // 3. Settled terminal failure from T3 after a timed-out poll exits cleanly with T3's terminal status.
    {
      const { waitWithStallDetection } = await import("./t3.ts");
      const calls: string[] = [];
      let waits = 0;
      const res = await waitWithStallDetection(
        {
          async callTool(name) {
            calls.push(name);
            if (name === "t3_thread_wait") {
              waits += 1;
              if (waits === 1) {
                return { timedOut: true, runId: "run-term", status: "running", output: null };
              }
              return { timedOut: false, runId: "run-term", status: "failed", output: null };
            }
            return {
              thread: { status: "running", latestRunId: "run-term", activeRunId: "run-term", pendingRequestCount: 0 },
              recentRuns: [{ runId: "run-term", ordinal: 1, status: "running" }],
            };
          },
        },
        { threadId: "t-terminal", runId: "run-term", pollCapMs: 10, pollBackoffMs: 0 },
      );
      expect(res).toEqual({ timedOut: false, runId: "run-term", status: "failed", output: null });
      expect(calls).toEqual(["t3_thread_wait", "t3_thread_read", "t3_thread_wait"]);
    }
  });

  test("Fix D (R-P5): runaway reviewer caps interrupt own thread twice, stop pipeline with checker_runaway, and resume cleanly to merge", async () => {
    const caseDir = join(tmpDir, "fix-d-pipeline-runaway");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fixd-runaway"], repoDir);
    const sha1 = commitFile(repoDir, "README.md", "docs update for fix d\n", "docs update");
    const mergeSha = "d".repeat(40);
    const prClient = new FakePrClient();
    let mergeCallCount = 0;
    const mergeRunner: MergeRunner = {
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        mergeCallCount += 1;
        if (prClient.pr) {
          prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
        }
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    };

    let nowMs = 1_800_000_000_000;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs-only edit." };
        }
        if (title.startsWith("fullsend-build-")) {
          return { head_sha: sha1, branch: "feat/fixd-runaway", claims: ["Updated README"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha1, findings: [] };
        }
        return {};
      },
    });
    try {
      fake.registerProject({ id: "proj-fixd", title: "fixd", workspaceRoot: repoDir });
      // Force BOTH reviewer attempts to hang with wait_timeout (advancing virtual clock on every wait).
      fake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        remaining: 100,
        match: (args, thread) => {
          if (thread?.title.includes("reviewer")) {
            nowMs += Number(args.timeoutMs ?? 25);
            return true;
          }
          return false;
        },
      });
      const init = initializeRun({
        requestBytes: Buffer.from("Update README wording.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-fixd",
        stateDir,
        mcpUrl: fake.mcpUrl,
        mode: "full",
      });
      const opts = {
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
        integrityScanner: () => ({ flags: [] }),
        waitPollTimeoutMs: 25,
        checkerNoProgressTimeoutMs: 60,
        checkerWallTimeoutMs: 120,
        nowMsFn: () => nowMs,
        sleepMsFn: async (ms: number) => {
          nowMs += ms;
        },
        ciPollIntervalMs: 0,
      };
      const stopped = await runPipeline(init.runId, opts);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stage).toBe("review");
      expect(stopped.runStopped?.stopReason).toBe("checker_runaway");
      const reviewerThreads = fake.launchedThreads.filter((t) => t.title.includes("reviewer"));
      expect(reviewerThreads).toHaveLength(2);
      expect(stopped.runStopped?.question).toMatch(/Checker 'reviewer' hit runaway cap twice/u);
      expect(stopped.runStopped?.question).toContain(`attempt 2: no-progress cap on thread '${reviewerThreads[1]!.threadId}'`);
      expect(fake.interruptedThreads.map((i) => ({ threadId: i.threadId, stop: i.stop }))).toEqual([
        { threadId: reviewerThreads[0]!.threadId, stop: true },
        { threadId: reviewerThreads[1]!.threadId, stop: true },
      ]);
      // Only the registered app project remains; both capped reviewer temp projects were cleaned up.
      expect([...fake.projects.keys()]).toEqual(["proj-fixd"]);
      expect(mergeCallCount).toBe(0);

      // Clear the hang and resume -> records stop_resumed, runs reviewer on fresh resumed cycle, and merges cleanly!
      fake.clearFaults();
      const resumed = await runPipeline(init.runId, opts);
      expect(resumed.status).toBe("completed");
      expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
      expect(mergeCallCount).toBe(1);
      expect(resumed.stopResumptions.map((r) => r.stopReason)).toEqual(["checker_runaway"]);
      expect(fake.launchedThreads.filter((t) => t.title.includes("reviewer"))).toHaveLength(3);

      // R2 #4 (S5) + R2 #6 (legacy lockSha256 upgrade):
      // 1) A run whose capped attempt 1 suffered a transient project_delete failure AND whose attempt 2
      //    recorded a cached review approval (bypassing runChecker on resume) MUST still drain and delete
      //    attempt 1's stranded project on authenticated resume!
      // 2) A run whose journaled lockSha256 came from the pre-Fix-D lock.json (without checkerCaps) MUST
      //    resume cleanly on the upgraded lock.json, while any role/model drift is rejected!
      {
        const s5StateDir = join(caseDir, "state-s5-cached-review-drain");
        const s5PrClient = new FakePrClient();
        let s5MergeCalls = 0;
        const s5Merge: MergeRunner = {
          async mergePr(input) {
            if (!input.method) throw new Error("expected merge method");
            s5MergeCalls += 1;
            if (s5PrClient.pr) {
              s5PrClient.pr = { ...s5PrClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
            }
            return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
          },
        };
        let s5Now = 1_800_000_000_000;
        let failedFirstReviewerDelete = false;
        fake.clearFaults();
        fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 50,
          match: (args, thread) => {
            if (thread?.title.includes("reviewer") && !thread.title.endsWith("-a2")) {
              s5Now += Number(args.timeoutMs ?? 25);
              return true;
            }
            return false;
          },
        });
        const s5Init = initializeRun({
          requestBytes: Buffer.from("Update README with deferred capped cleanup.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fixd",
          stateDir: s5StateDir,
          mcpUrl: fake.mcpUrl,
          mode: "full",
        });
        const { McpClient } = await import("./t3.ts");
        const rawMcp = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
        await rawMcp.initialize();
        try {
          const flakyDeleteMcp = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              if (name === "t3_project_delete" && !failedFirstReviewerDelete) {
                const pid = String(args.projectId ?? "");
                if (fake.launchedThreads.some((t) => t.projectId === pid && t.title.includes("reviewer"))) {
                  failedFirstReviewerDelete = true;
                  throw new Error("transient delete outage on capped attempt 1");
                }
              }
              return rawMcp.callTool<T>(name, args);
            },
          };
          // T-c5555ca0 + General Rule: cleanup delete failure MUST stop the pipeline immediately with
          // checker_cleanup_uncertain (zero review approval, zero retry launches, zero merges, project & checkout preserved)!
          const { existsSync } = await import("node:fs");
          const reviewerLaunchesBeforeS5 = fake.launchedThreads.filter((t) => t.title.includes("reviewer")).length;
          const stoppedUncertain = await runPipeline(s5Init.runId, {
            stateDir: s5StateDir,
            mcpUrl: fake.mcpUrl,
            token: fake.token,
            client: flakyDeleteMcp,
            issueFiler: new InMemoryIssueFiler(),
            prClient: s5PrClient,
            mergeRunner: s5Merge,
            pushBranch: () => undefined,
            proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
            sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
            integrityScanner: () => ({ flags: [] }),
            waitPollTimeoutMs: 25,
            checkerNoProgressTimeoutMs: 60,
            checkerWallTimeoutMs: 120,
            nowMsFn: () => s5Now,
            sleepMsFn: async (ms: number) => {
              s5Now += ms;
            },
            ciPollIntervalMs: 0,
          });
          expect(stoppedUncertain.status).toBe("stopped");
          expect(stoppedUncertain.runStopped?.stopReason).toBe("checker_cleanup_uncertain");
          expect(stoppedUncertain.completedStages).not.toContain("review");
          expect(s5MergeCalls).toBe(0);
          expect(fake.launchedThreads.filter((t) => t.title.includes("reviewer"))).toHaveLength(
            reviewerLaunchesBeforeS5 + 1,
          );
          expect(fake.projects.size).toBe(2); // proj-fixd + stranded capped attempt 1
          const midS5 = replayJournal(s5Init.runPaths.journalPath).state;
          const strandedRec = Object.values(midS5.checkers).find((c) => c.status === "capped")!;
          expect(strandedRec.cleanedUp).toBe(false);
          expect(strandedRec.projectPreserved).toBe(true);
          expect(existsSync(strandedRec.checkoutDir!)).toBe(true);

          // Resuming while the preserved project STILL exists MUST stop again with checker_cleanup_uncertain,
          // keep checkout, launch ZERO retry threads, never call t3_project_delete, and perform zero merges!
          const callsBeforeStop2 = fake.calls.length;
          const stoppedAgain = await runPipeline(s5Init.runId, {
            stateDir: s5StateDir,
            mcpUrl: fake.mcpUrl,
            token: fake.token,
            client: rawMcp,
            issueFiler: new InMemoryIssueFiler(),
            prClient: s5PrClient,
            mergeRunner: s5Merge,
            pushBranch: () => undefined,
            proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
            sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
            integrityScanner: () => ({ flags: [] }),
            ciPollIntervalMs: 0,
          });
          expect(stoppedAgain.status).toBe("stopped");
          expect(stoppedAgain.runStopped?.stopReason).toBe("checker_cleanup_uncertain");
          expect(s5MergeCalls).toBe(0);
          expect(fake.launchedThreads.filter((t) => t.title.includes("reviewer"))).toHaveLength(
            reviewerLaunchesBeforeS5 + 1,
          );
          expect(
            fake.calls
              .slice(callsBeforeStop2)
              .filter((c) => c.toolName === "t3_project_delete" && c.args.projectId === strandedRec.projectId),
          ).toEqual([]);
          expect(fake.projects.has(strandedRec.projectId!)).toBe(true);
          expect(existsSync(strandedRec.checkoutDir!)).toBe(true);

          // Once the project is deleted from T3, hold t3_project_list's absence response to prove
          // checkout stays intact, cleanup remains pending, zero retry launches and zero merges happen
          // until t3_project_list confirms absence, after which attempt 2 runs and completes to MERGED!
          await rawMcp.callTool("t3_project_delete", { projectId: strandedRec.projectId!, force: true });
          let pListHeld = false;
          let markPListStarted!: () => void;
          const pListStarted = new Promise<void>((resolve) => {
            markPListStarted = resolve;
          });
          let unblockPList!: () => void;
          const pListGate = new Promise<void>((resolve) => {
            unblockPList = resolve;
          });
          let pStateDuringHeldList:
            | { checkoutExists: boolean; cleanedUp: boolean | undefined; reviewerLaunches: number; merges: number }
            | undefined;
          const heldListMcp = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              if (name === "t3_project_list" && !pListHeld) {
                pListHeld = true;
                markPListStarted();
                await pListGate;
                pStateDuringHeldList = {
                  checkoutExists: existsSync(strandedRec.checkoutDir!),
                  cleanedUp: replayJournal(s5Init.runPaths.journalPath).state.checkers[strandedRec.clientRequestId]?.cleanedUp,
                  reviewerLaunches: fake.launchedThreads.filter((t) => t.title.includes("reviewer")).length,
                  merges: s5MergeCalls,
                };
              }
              return rawMcp.callTool<T>(name, args);
            },
          };
          const doneS5Promise = runPipeline(s5Init.runId, {
            stateDir: s5StateDir,
            mcpUrl: fake.mcpUrl,
            token: fake.token,
            client: heldListMcp,
            issueFiler: new InMemoryIssueFiler(),
            prClient: s5PrClient,
            mergeRunner: s5Merge,
            pushBranch: () => undefined,
            proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
            sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
            integrityScanner: () => ({ flags: [] }),
            ciPollIntervalMs: 0,
          });
          await pListStarted;
          await Promise.resolve();
          expect(existsSync(strandedRec.checkoutDir!)).toBe(true);
          expect(replayJournal(s5Init.runPaths.journalPath).state.checkers[strandedRec.clientRequestId]?.cleanedUp).toBe(false);
          expect(fake.launchedThreads.filter((t) => t.title.includes("reviewer"))).toHaveLength(
            reviewerLaunchesBeforeS5 + 1,
          );
          expect(s5MergeCalls).toBe(0);
          unblockPList();
          const doneS5 = await doneS5Promise;
          expect(pStateDuringHeldList).toEqual({
            checkoutExists: true,
            cleanedUp: false,
            reviewerLaunches: reviewerLaunchesBeforeS5 + 1,
            merges: 0,
          });
          expect(existsSync(strandedRec.checkoutDir!)).toBe(false);
          expect(fake.launchedThreads.filter((t) => t.title.includes("reviewer"))).toHaveLength(
            reviewerLaunchesBeforeS5 + 2,
          );
          expect(doneS5.status).toBe("completed");
          expect(s5MergeCalls).toBe(1);
          expect([...fake.projects.keys()]).toEqual(["proj-fixd"]);
          const cleanedRec = doneS5.checkers[strandedRec.clientRequestId]!;
          expect(cleanedRec.cleanedUp).toBe(true);

          // R4 #3: Confirmed deletion (cleanedUp: true) is terminal even if interrupt failed earlier ->
          // prepareDetachedResume MUST return ready: false instead of spawning endless cleanup workers!
          const { prepareDetachedResume } = await import("./pipeline.ts");
          const { appendNextJournalEntry } = await import("./journal.ts");
          appendNextJournalEntry(s5Init.runPaths.journalPath, {
            runId: s5Init.runId,
            type: "checker_capped",
            stage: "review",
            transitionId: `${s5Init.runId}:checker:capped:failed-int-after-delete`,
            payload: {
              role: cleanedRec.role,
              briefId: cleanedRec.briefId,
              briefSha256: cleanedRec.briefSha256,
              requestSha256: cleanedRec.requestSha256 ?? "",
              baseSha: cleanedRec.baseSha ?? baseSha,
              commitSha: cleanedRec.commitSha,
              clientRequestId: cleanedRec.clientRequestId,
              projectId: cleanedRec.projectId,
              checkoutDir: cleanedRec.checkoutDir,
              threadId: cleanedRec.threadId,
              modelSelection: cleanedRec.modelSelection,
              attempt: 1,
              capKind: "no_progress",
              elapsedMs: 60,
              capMs: 60,
              interrupted: false,
              interruptError: "thread already deleted with project",
              error: "capped",
            },
          });
          appendNextJournalEntry(s5Init.runPaths.journalPath, {
            runId: s5Init.runId,
            type: "checker_cleaned_up",
            stage: "review",
            transitionId: `${s5Init.runId}:checker:cleaned:terminal`,
            payload: {
              role: cleanedRec.role,
              briefId: cleanedRec.briefId,
              briefSha256: cleanedRec.briefSha256,
              requestSha256: cleanedRec.requestSha256 ?? "",
              baseSha: cleanedRec.baseSha ?? baseSha,
              commitSha: cleanedRec.commitSha,
              clientRequestId: cleanedRec.clientRequestId,
              projectId: cleanedRec.projectId,
              checkoutDir: cleanedRec.checkoutDir,
              modelSelection: cleanedRec.modelSelection,
            },
          });
          const prep = prepareDetachedResume(s5Init.runId, s5StateDir);
          expect(prep.ready).toBe(false);
          expect(prep.state.checkers[cleanedRec.clientRequestId]?.interrupted).toBe(false);
          expect(prep.state.checkers[cleanedRec.clientRequestId]?.cleanedUp).toBe(true);

          // R3 #2 (TOCTOU lock-digest check): swapping lock.json back to matching pinned lock bytes DURING
          // preflight's orchestrator_capabilities RPC MUST NOT approve a modified lock that preflight parsed!
          const { defaultLockPath } = await import("./lock.ts");
          const toctouDir = join(caseDir, "state-toctou-lock");
          const tempLockPath = join(caseDir, "toctou-lock.json");
          const goodLockText = readFileSync(defaultLockPath(), "utf8");
          const mutatedObj = JSON.parse(goodLockText) as Record<string, unknown>;
          ((mutatedObj.roles as Record<string, Record<string, unknown>>).reviewer!).timeoutMs = 123_456;
          writeFileSync(tempLockPath, `${JSON.stringify(mutatedObj, null, 2)}\n`, "utf8");
          const toctouInit = initializeRun({
            requestBytes: Buffer.from("TOCTOU lock check.\n", "utf8"),
            repoRoot: repoDir,
            repoSlug: "BrettHamlin/tstack",
            baseSha,
            baseBranch: "main",
            proofCommands: ["true"],
            projectId: "proj-fixd",
            lockPath: tempLockPath,
            stateDir: toctouDir,
            mcpUrl: fake.mcpUrl,
            mode: "full",
          });
          appendNextJournalEntry(toctouInit.runPaths.journalPath, {
            runId: toctouInit.runId,
            type: "transition_completed",
            stage: "preflight",
            transitionId: `${toctouInit.runId}:preflight:1`,
            payload: { lockPath: tempLockPath, lockSha256: midS5.lockSha256! },
          });
          const toctouClient = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              if (name === "orchestrator_capabilities") {
                writeFileSync(tempLockPath, goodLockText, "utf8");
              }
              return rawMcp.callTool<T>(name, args);
            },
          };
          await expect(
            runPipeline(toctouInit.runId, {
              stateDir: toctouDir,
              mcpUrl: fake.mcpUrl,
              token: fake.token,
              client: toctouClient,
              issueFiler: new InMemoryIssueFiler(),
              prClient: new FakePrClient(),
              mergeRunner: s5Merge,
              pushBranch: () => undefined,
              proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
              sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
              integrityScanner: () => ({ flags: [] }),
              ciPollIntervalMs: 0,
            }),
          ).rejects.toThrow(/Lock file digest changed since preflight/u);
        } finally {
          await rawMcp.close();
        }
      }
    } finally {
      fake.stop();
    }
  });

  test("Fix G (same outcome, one rule): required category slug, cross-round/stage counting, general-rule trigger at 3, next-review verification, and auto-downgrade to non-blocking nit", async () => {
    const {
      CheckerOutputValidationError,
      normalizeCategorySlug,
      validateCheckerOutput,
    } = await import("./schemas.ts");
    const { applyCategoryGeneralRulePolicy } = await import("./journal.ts");
    const { loadLockFile } = await import("./lock.ts");

    // 1. Schema validation requires a short category slug on reviewer, integrity_judge, and arbiter,
    //    rejects missing/empty/punctuation-only/overlong slugs, and normalizes slugs to lowercase hyphens.
    expect(normalizeCategorySlug("  GitHub_Rate Limit!! ")).toBe("github-rate-limit");
    // S5 + S2: Prototype-named slug ('constructor') counts numerically (never Object.prototype.constructor),
    // and 'missing-general-rule' is exempt from triggering or downgrading even at 4+ occurrences!
    const protoPolicy = applyCategoryGeneralRulePolicy({
      priorCounts: {},
      alreadyTriggered: [],
      items: [
        { id: "C1", category: "constructor", blocking: true, originalSeverity: "blocker" },
        { id: "C2", category: "constructor", blocking: true, originalSeverity: "blocker" },
        { id: "C3", category: "constructor", blocking: true, originalSeverity: "blocker" },
        { id: "C4", category: "constructor", blocking: true, originalSeverity: "blocker" },
        { id: "M1", category: "missing-general-rule", blocking: true, originalSeverity: "blocker" },
        { id: "M2", category: "missing-general-rule", blocking: true, originalSeverity: "blocker" },
        { id: "M3", category: "missing-general-rule", blocking: true, originalSeverity: "blocker" },
        { id: "M4", category: "missing-general-rule", blocking: true, originalSeverity: "blocker" },
      ],
    });
    expect(protoPolicy.counts["constructor"]).toBe(4);
    expect(protoPolicy.newlyTriggered).toEqual([{ category: "constructor", count: 3 }]);
    expect(protoPolicy.downgraded.map((d) => d.findingId)).toEqual(["C4"]);
    expect(protoPolicy.triggeredCategories).toEqual(["constructor"]);

    const { lock: defaultLock } = loadLockFile();
    const baseHex = "a".repeat(40);
    const headHex = "b".repeat(40);
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "CHANGES",
        reviewed_base: baseHex,
        reviewed_head: headHex,
        findings: [{ id: "F1", severity: "blocker", file: "a.ts", line: 1, summary: "x", claim_challenged: null }],
      }),
    ).toThrow(CheckerOutputValidationError);
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "CHANGES",
        reviewed_base: baseHex,
        reviewed_head: headHex,
        findings: [
          { id: "F1", severity: "blocker", category: "!!!", file: "a.ts", line: 1, summary: "x", claim_challenged: null },
        ],
      }),
    ).toThrow(CheckerOutputValidationError);
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "CHANGES",
        reviewed_base: baseHex,
        reviewed_head: headHex,
        findings: [
          {
            id: "F1",
            severity: "blocker",
            category: "a".repeat(65),
            file: "a.ts",
            line: 1,
            summary: "x",
            claim_challenged: null,
          },
        ],
      }),
    ).toThrow(CheckerOutputValidationError);
    expect(() =>
      validateCheckerOutput("integrity_judge", {
        verdict: "PASS",
        rulings: [{ flag_id: "T-1", ruling: "KEEP", reason: "ok" }],
      }),
    ).toThrow(CheckerOutputValidationError);
    expect(() =>
      validateCheckerOutput("arbiter", {
        ruling: "dismiss",
        agrees_with: "builder",
        precedent_establishes_reading: false,
        precedent_cited: null,
        reversible: true,
        decision: "keep",
        reason: "ok",
      }),
    ).toThrow(CheckerOutputValidationError);
    const normalizedRev = validateCheckerOutput("reviewer", {
      verdict: "CHANGES",
      reviewed_base: baseHex,
      reviewed_head: headHex,
      findings: [
        {
          id: "F1",
          severity: "blocker",
          category: "  GitHub_Rate Limit  ",
          file: "a.ts",
          line: 1,
          summary: "handle 429",
          claim_challenged: null,
        },
      ],
    });
    expect(normalizedRev.findings[0]!.category).toBe("github-rate-limit");
    const normalizedInt = validateCheckerOutput("integrity_judge", {
      verdict: "CHANGES",
      rulings: [
        {
          flag_id: "T-1",
          ruling: "REPLACE",
          rule: "R2",
          category: "GitHub Rate Limit",
          reason: "check retry",
          alternative: "Assert exact retry backoff delays.",
        },
      ],
    });
    expect(normalizedInt.rulings[0]!.category).toBe("github-rate-limit");
    const normalizedArb = validateCheckerOutput("arbiter", {
      ruling: "dismiss",
      agrees_with: "builder",
      category: "GitHub_Rate_Limit",
      precedent_establishes_reading: false,
      precedent_cited: null,
      reversible: true,
      decision: "generalize",
      reason: "covered",
    });
    expect(normalizedArb.category).toBe("github-rate-limit");

    // 2. End-to-end pipeline: 1 integrity finding ("GitHub Rate Limit", count=1) + review round 1 ("github_rate_limit", count=2)
    //    + review round 2 ("github-rate-limit", count=3 -> TRIGGER!) -> sends fixed general-rule instruction to builder
    //    -> review round 3 brief requires checking one general rule exists -> review round 3 emits 4th finding
    //    ("GITHUB-RATE-LIMIT", blocker, count=4) -> auto-downgraded to non-blocking nit, recorded in journal,
    //    and pipeline completes cleanly to MERGED!
    const caseDir = join(tmpDir, "fix-g-same-outcome-one-rule");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fixg-category-rule"], repoDir);
    const sha1 = commitFile(repoDir, "README.md", "v1\n", "v1");
    const sha2 = commitFile(repoDir, "README.md", "v2\n", "v2");
    const sha3 = commitFile(repoDir, "README.md", "v3\n", "v3");
    const sha4 = commitFile(repoDir, "README.md", "v4\n", "v4");
    const mergeSha = "g".replace("g", "e").repeat(40);

    const reviewerBriefs: string[] = [];
    const replyGeneralRuleInstructions: Array<string | undefined> = [];
    const fixFeedbacks: string[] = [];
    let integrityCalls = 0;
    let reviewCalls = 0;
    let fixCalls = 0;
    let mergeCalls = 0;
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        mergeCalls += 1;
        if (prClient.pr) {
          prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
        }
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    };

    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs-only edit." };
        }
        if (title.startsWith("fullsend-build-")) {
          runGit(["reset", "--hard", sha1], repoDir);
          return { claims: ["Initial impl"], grade_runner: null };
        }
        if (title.includes("integrity_judge")) {
          integrityCalls += 1;
          if (integrityCalls === 1) {
            return {
              verdict: "CHANGES",
              rulings: [
                {
                  flag_id: "T-0001",
                  ruling: "REPLACE",
                  rule: "R2",
                  category: "GitHub Rate Limit",
                  reason: "Retry test for 429 missing backoff check.",
                  alternative: "Assert exact exponential backoff intervals for 429 retries.",
                },
              ],
            };
          }
          return {
            verdict: "PASS",
            rulings: [
              {
                flag_id: "T-0001",
                ruling: "KEEP",
                rule: "R7",
                category: "test-integrity",
                reason: "Clean.",
                alternative: null,
              },
            ],
          };
        }
        if (title.includes("reviewer")) {
          reviewCalls += 1;
          reviewerBriefs.push(msg);
          if (reviewCalls === 1) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha2,
              findings: [
                {
                  id: "RL-2",
                  severity: "blocker",
                  category: "github_rate_limit",
                  file: "README.md",
                  line: 1,
                  summary: "Secondary 403 rate-limit response unhandled.",
                  claim_challenged: null,
                },
              ],
            };
          }
          if (reviewCalls === 2) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha3,
              findings: [
                {
                  id: "RL-3",
                  severity: "blocker",
                  category: "github-rate-limit",
                  file: "README.md",
                  line: 1,
                  summary: "Retry-After header missing on 429.",
                  claim_challenged: null,
                },
              ],
            };
          }
          // Round 3: 4th finding in same normalized category -> auto-downgraded to non-blocking nit!
          return {
            verdict: "CHANGES",
            reviewed_base: baseSha,
            reviewed_head: sha4,
            findings: [
              {
                id: "RL-4",
                severity: "blocker",
                category: "GITHUB-RATE-LIMIT",
                file: "README.md",
                line: 1,
                summary: "Another edge-case retry status code.",
                claim_challenged: null,
              },
            ],
          };
        }
        return {};
      },
    });

    try {
      fake.registerProject({ id: "proj-fixg", title: "fixg", workspaceRoot: repoDir });
      const init = initializeRun({
        requestBytes: Buffer.from("Handle GitHub API errors consistently.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-fixg",
        stateDir,
        mcpUrl: fake.mcpUrl,
        mode: "full",
      });

      const done = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
        integrityScanner: ({ headSha }) => ({
          flags: headSha === sha1 ? [{ id: "T-0001", summary: "retry test check" }] : [],
        }),
        requestBuilderReply: (ctx) => {
          replyGeneralRuleInstructions.push(ctx.generalRuleInstruction);
          return {
            responses: ctx.reviewOutput.findings.map((f) => ({
              finding_id: f.id,
              action: "fix" as const,
              reason: "Fixing finding.",
            })),
          };
        },
        fixRunner: (fixCtx) => {
          fixCalls += 1;
          fixFeedbacks.push(fixCtx.feedback);
          const nextSha = fixCalls === 1 ? sha2 : fixCalls === 2 ? sha3 : sha4;
          return { headSha: nextSha, claims: [`Fix ${fixCalls}`] };
        },
        ciPollIntervalMs: 0,
      });

      expect(done.status).toBe("completed");
      expect(done.merge?.mergeCommitSha).toBe(mergeSha);
      expect(mergeCalls).toBe(1);
      expect(reviewCalls).toBe(3);
      // Round 1 (count=2): no trigger yet. Round 2 (count=3): independent literal verification of
      // the outbound builder instruction (one code path and one test, one general rule, category slug).
      expect(replyGeneralRuleInstructions[0]).toBeUndefined();
      expect(replyGeneralRuleInstructions[1]).toContain("'github-rate-limit'");
      expect(replyGeneralRuleInstructions[1]).toContain("ONE general rule");
      expect(replyGeneralRuleInstructions[1]).toContain("one code path and one test");
      expect(fixFeedbacks[2]).toContain("'github-rate-limit'");
      expect(fixFeedbacks[2]).toContain("ONE general rule");
      expect(fixFeedbacks[2]).toContain("one code path and one test");
      // Round 3 brief MUST independently direct the reviewer to verify ONE general rule (one code path and one test)!
      expect(reviewerBriefs[0]).not.toContain("### General Rule Verification (Required)");
      expect(reviewerBriefs[1]).not.toContain("### General Rule Verification (Required)");
      expect(reviewerBriefs[2]).toContain("### General Rule Verification (Required)");
      expect(reviewerBriefs[2]).toContain("`github-rate-limit`");
      expect(reviewerBriefs[2]).toContain(
        "Verify that the code implements ONE general rule (one code path and one test)",
      );
      expect(reviewerBriefs[2]).toContain("missing-general-rule");
      // Journal records category counts, trigger, and the exact downgrade of RL-4 to nit!
      expect(done.categoryFindingCounts["github-rate-limit"]).toBe(4);
      expect(done.generalRuleCategories).toEqual(["github-rate-limit"]);
      expect(done.downgradedFindings).toHaveLength(1);
      expect(done.downgradedFindings[0]).toMatchObject({
        category: "github-rate-limit",
        count: 4,
        stage: "review",
        round: 3,
        findingId: "RL-4",
        originalSeverity: "blocker",
        downgradedSeverity: "nit",
      });
      expect(done.reviewLoop?.approved?.clearedByCategoryDowngrade).toBe(true);
      expect(done.reviewLoop?.approved?.downgradedFindingIds).toEqual(["RL-4"]);

      // 3. S1 + S2: Three nits + 1 blocker in the same category in round 1 MUST NOT approve before sending
      //    the general-rule instruction and running next-review verification; and 3+ 'missing-general-rule'
      //    blockers across rounds 2 and 3 MUST stay blocking (never downgraded) so the builder can't skip!
      const skipStateDir = join(caseDir, "state-skip-blocked");
      let skipReviewCalls = 0;
      let skipFixCalls = 0;
      let skipMergeCalls = 0;
      const skipFixFeedbacks: string[] = [];
      const skipFake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs-only edit." };
          }
          if (title.startsWith("fullsend-build-")) {
            runGit(["reset", "--hard", sha1], repoDir);
            return { claims: ["Initial"], grade_runner: null };
          }
          if (title.includes("reviewer")) {
            skipReviewCalls += 1;
            if (skipReviewCalls === 1) {
              // S1: 3 nits + 1 blocker -> blocker is count 4 (downgraded to nit), leaving ALL findings as nit,
              // yet newlyTriggered=['retry-edge'] MUST prevent premature approval and force the general-rule fix!
              return {
                verdict: "CHANGES",
                reviewed_base: baseSha,
                reviewed_head: sha1,
                findings: [
                  { id: "S1", severity: "nit", category: "retry-edge", file: "README.md", line: 1, summary: "case 1", claim_challenged: null },
                  { id: "S2", severity: "nit", category: "retry-edge", file: "README.md", line: 1, summary: "case 2", claim_challenged: null },
                  { id: "S3", severity: "nit", category: "retry-edge", file: "README.md", line: 1, summary: "case 3", claim_challenged: null },
                  { id: "S4", severity: "blocker", category: "retry-edge", file: "README.md", line: 1, summary: "case 4", claim_challenged: null },
                ],
              };
            }
            // S2: Emit 3 'missing-general-rule' blockers in round 2 and 3 more in round 3 -> MUST NEVER downgrade!
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: skipReviewCalls === 2 ? sha2 : sha3,
              findings: [
                { id: `S-DG-${skipReviewCalls}`, severity: "blocker", category: "retry-edge", file: "README.md", line: 1, summary: "extra edge", claim_challenged: null },
                { id: `S-SKIP-${skipReviewCalls}-A`, severity: "blocker", category: "missing-general-rule", file: "README.md", line: 1, summary: "Builder skipped general rule (A).", claim_challenged: null },
                { id: `S-SKIP-${skipReviewCalls}-B`, severity: "blocker", category: "missing-general-rule", file: "README.md", line: 1, summary: "Builder skipped general rule (B).", claim_challenged: null },
                { id: `S-SKIP-${skipReviewCalls}-C`, severity: "blocker", category: "missing-general-rule", file: "README.md", line: 1, summary: "Builder skipped general rule (C).", claim_challenged: null },
              ],
            };
          }
          return {};
        },
      });
      try {
        skipFake.registerProject({ id: "proj-fixg-skip", title: "fixg-skip", workspaceRoot: repoDir });
        const skipInit = initializeRun({
          requestBytes: Buffer.from("Handle retry errors with one general rule.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fixg-skip",
          stateDir: skipStateDir,
          mcpUrl: skipFake.mcpUrl,
          mode: "full",
        });
        const skipStopped = await runPipeline(skipInit.runId, {
          stateDir: skipStateDir,
          mcpUrl: skipFake.mcpUrl,
          token: skipFake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          mergeRunner: {
            async mergePr() {
              skipMergeCalls += 1;
              return { merged: true, mergeCommitSha: mergeSha, method: "merge", alreadyMerged: false };
            },
          },
          pushBranch: () => undefined,
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
          integrityScanner: () => ({ flags: [] }),
          requestBuilderReply: (ctx) => ({
            responses: ctx.reviewOutput.findings.map((f) => ({
              finding_id: f.id,
              action: f.severity === "nit" ? ("decline" as const) : ("fix" as const),
              reason: f.severity === "nit" ? "Auto-downgraded nit." : "Fixing.",
            })),
          }),
          fixRunner: (fixCtx) => {
            skipFixCalls += 1;
            skipFixFeedbacks.push(fixCtx.feedback);
            return { headSha: skipFixCalls === 1 ? sha2 : sha3, claims: [`SkipFix ${skipFixCalls}`] };
          },
          ciPollIntervalMs: 0,
        });
        expect(skipStopped.status).toBe("stopped");
        expect(skipStopped.runStopped?.stopReason).toBe("review_round_limit_reached");
        expect(skipMergeCalls).toBe(0);
        expect(skipReviewCalls).toBe(3);
        // Round 1 (3 nits + 1 downgraded blocker) MUST have sent the general-rule instruction and run fix #1!
        expect(skipFixFeedbacks[0]).toContain("'retry-edge'");
        expect(skipFixFeedbacks[0]).toContain("one code path and one test");
        // Only retry-edge blockers (S4, S-DG-2, S-DG-3) were downgraded; ALL 6 missing-general-rule blockers stayed blocking!
        expect(skipStopped.downgradedFindings.map((d) => d.findingId)).toEqual(["S4", "S-DG-2", "S-DG-3"]);

        // 4. S1 + S7: APPROVE with 3 nits in one category MUST NOT approve on round 1 (forces general-rule fix
        //    + round 2 verification); and findUpheldRulingOnHead matches before downgrade and ignores after downgrade!
        const { computeFindingKey, findUpheldRulingOnHead } = await import("./arbiter.ts");
        const dgFinding = {
          id: "U1",
          severity: "blocker" as const,
          category: "other",
          file: "a.ts",
          line: 1,
          summary: "same finding",
          claim_challenged: null,
        };
        const upheldRec = {
          round: 1,
          headSha: sha1,
          findingId: "U1",
          findingKey: computeFindingKey(dgFinding),
          finding: dgFinding,
          builderReason: "dispute",
          arbiterProvider: defaultLock.roles.arbiter.provider,
          arbiterModel: defaultLock.roles.arbiter.model,
          arbiterFamily: defaultLock.roles.arbiter.family,
          builderFamily: defaultLock.roles.builder.family,
          reviewerFamily: defaultLock.roles.reviewer.family,
          briefId: "b1",
          briefSha256: "c".repeat(64),
          clientRequestId: "cid-u1",
          ruling: "uphold" as const,
          agreesWith: "reviewer" as const,
          category: "retry-edge",
          precedentEstablishesReading: false,
          precedentCited: null,
          reversible: true,
          decision: "fix",
          reason: "upheld",
          outcome: "upheld" as const,
          recordedSeq: 5,
          recordedAt: "2026-12-04T00:00:00.000Z",
        };
        expect(findUpheldRulingOnHead(dgFinding, sha1, [upheldRec], [])).toEqual(upheldRec);
        expect(
          findUpheldRulingOnHead(dgFinding, sha1, [upheldRec], [
            {
              category: "retry-edge",
              count: 4,
              stage: "arbiter",
              round: 1,
              findingId: "U1",
              originalSeverity: "uphold",
              downgradedSeverity: "nit",
              recordedSeq: 6,
              recordedAt: "2026-12-04T00:00:00.000Z",
            },
          ]),
        ).toBeUndefined();

        const approveNitStateDir = join(caseDir, "state-approve-3nits");
        let approveNitReviews = 0;
        let approveNitFixes = 0;
        const approveNitFeedbacks: string[] = [];
        const approveNitBriefs: string[] = [];
        const approveNitFake = startFakeT3Server({
          requireRegisteredProject: true,
          outputHandler: (args) => {
            const title = String(args.title ?? "");
            const msg = String(args.message ?? "");
            if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
              return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs-only." };
            }
            if (title.startsWith("fullsend-build-")) {
              runGit(["reset", "--hard", sha1], repoDir);
              return { claims: ["Initial"], grade_runner: null };
            }
            if (title.includes("reviewer")) {
              approveNitReviews += 1;
              approveNitBriefs.push(msg);
              if (approveNitReviews === 1) {
                return {
                  verdict: "APPROVE",
                  reviewed_base: baseSha,
                  reviewed_head: sha1,
                  findings: [
                    { id: "N1", severity: "nit", category: "nit-cat", file: "README.md", line: 1, summary: "n1", claim_challenged: null },
                    { id: "N2", severity: "nit", category: "nit-cat", file: "README.md", line: 1, summary: "n2", claim_challenged: null },
                    { id: "N3", severity: "nit", category: "nit-cat", file: "README.md", line: 1, summary: "n3", claim_challenged: null },
                  ],
                };
              }
              return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
            }
            return {};
          },
        });
        try {
          approveNitFake.registerProject({ id: "proj-fixg-nits", title: "fixg-nits", workspaceRoot: repoDir });
          const nitInit = initializeRun({
            requestBytes: Buffer.from("Clean up error handling.\n", "utf8"),
            repoRoot: repoDir,
            repoSlug: "BrettHamlin/tstack",
            baseSha,
            baseBranch: "main",
            proofCommands: ["true"],
            projectId: "proj-fixg-nits",
            stateDir: approveNitStateDir,
            mcpUrl: approveNitFake.mcpUrl,
            mode: "full",
          });
          const nitDone = await runPipeline(nitInit.runId, {
            stateDir: approveNitStateDir,
            mcpUrl: approveNitFake.mcpUrl,
            token: approveNitFake.token,
            issueFiler: new InMemoryIssueFiler(),
            prClient: new FakePrClient(),
            mergeRunner: {
              async mergePr() {
                return { merged: true, mergeCommitSha: mergeSha, method: "merge", alreadyMerged: false };
              },
            },
            pushBranch: () => undefined,
            proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
            sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
            integrityScanner: () => ({ flags: [] }),
            requestBuilderReply: (ctx) => ({
              responses: ctx.reviewOutput.findings.map((f) => ({
                finding_id: f.id,
                action: "decline" as const,
                reason: "Nit.",
              })),
            }),
            fixRunner: (fixCtx) => {
              approveNitFixes += 1;
              approveNitFeedbacks.push(fixCtx.feedback);
              return { headSha: sha2, claims: ["General rule applied"] };
            },
            ciPollIntervalMs: 0,
          });
          expect(nitDone.status).toBe("completed");
          expect(approveNitReviews).toBe(2);
          expect(approveNitFixes).toBe(1);
          expect(approveNitFeedbacks[0]).toContain("'nit-cat'");
          expect(approveNitFeedbacks[0]).toContain("one code path and one test");
          expect(approveNitBriefs[1]).toContain("### General Rule Verification (Required)");
          expect(approveNitBriefs[1]).toContain("`nit-cat`");
          expect(approveNitBriefs[1]).toContain(
            "Verify that the code implements ONE general rule (one code path and one test)",
          );
        } finally {
          approveNitFake.stop();
        }
      } finally {
        skipFake.stop();
      }
    } finally {
      fake.stop();
    }
  });

  test("Fix H: trusts T3 output receipt, sends 1 repair turn with verbatim schema error, retries once on fresh thread, keeps failed projects, journals <=2KB assistant message, and stops/resumes checker_no_output cleanly", async () => {
    const caseDir = join(tmpDir, "fix-h-checker-no-output");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-h"], repoDir);
    const sha1 = commitFile(repoDir, "app.ts", "export const ok = true;\n", "initial change");
    const mergeSha = "dddddddddddddddddddddddddddddddddddddddd";
    const { lock } = loadLockFile();

    const longLaunchAssistantMsg = `Launch-turn prose without submit: ${"L".repeat(3500)} LAUNCH_END`;
    const longAssistantMsg = `Repair-turn prose without submit: ${"M".repeat(3500)} REPAIR_END`;
    // Include trailing spaces + newline to verify verbatim preservation inside closing delimiter (Fix H R3).
    const schemaErrFromT3 = "Output did not match schema: /findings/0/category must be string   \n";
    const validReviewerOut: ReviewerOutput = {
      verdict: "APPROVE",
      reviewed_base: baseSha,
      reviewed_head: sha1,
      findings: [],
    };
    const validKeyOut = {
      status: "no_contract",
      oracle_command: null,
      rules: [],
      reason: "Docs-only change.",
    };

    // Part 1: Repair turn succeeds on same thread (echoing verbatim T3 schema rejection error) with strictly 1 repair turn;
    // Part 2: Repair turn fails -> keeps attempt 1's failed project + journals <=2KB last assistant message -> fresh retry succeeds!
    const unitFake = startFakeT3Server({ requireRegisteredProject: true });
    const unitClient = new McpClient({ mcpUrl: unitFake.mcpUrl, token: unitFake.token });
    try {
      await unitClient.initialize();
      const unitInit = initializeRun({
        requestBytes: Buffer.from("Update README prose.\n", "utf8"),
        repoRoot: repoDir,
        stateDir,
        mcpUrl: unitFake.mcpUrl,
        lockPath: undefined,
        mode: "full",
      });

      // 1a. Idle missing output after T3 rejected t3_submit_output with structured { code: "invalid_request", message }
      // (even without outer isError) -> repair turn includes fixed prompt + verbatim error with trailing whitespace preserved!
      const repairOkBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-repair-ok",
        baseSha,
        headSha: sha1,
      });
      unitFake.setDefaultOutput(validReviewerOut);
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          {
            status: "completed",
            output: { verdict: "APPROVE" },
            toolOutput: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ code: "invalid_request", message: schemaErrFromT3 }),
                },
              ],
            },
          },
        ],
        clearOutput: true,
        assistantMessage: "I tried submitting but T3 rejected my JSON.",
      });
      unitFake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        threadStatus: "completed",
      });
      const sendsBefore1a = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      const repairedRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: repairOkBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: unitClient,
      });
      expect(repairedRes.clientRequestId).toBe(`fullsend:${unitInit.runId}:checker:reviewer:fixh-repair-ok`);
      expect(repairedRes.output).toEqual(validReviewerOut);
      const repairSends1a = unitFake.calls.slice(0).filter((c) => c.toolName === "t3_thread_send").slice(sendsBefore1a);
      expect(repairSends1a).toHaveLength(1);
      expect(repairSends1a[0]!.args.threadId).toBe(repairedRes.threadId);
      expect(repairSends1a[0]!.args.message).toBe(
        `${CHECKER_NO_OUTPUT_REPAIR_PROMPT}\n\nRejected submission validation error:\n<<<\n${schemaErrFromT3}\n>>>`,
      );
      expect(unitFake.projects.size).toBe(0);

      // 1a-R2: Valid T3 receipt with terminal non-completed status ('interrupted') is accepted directly (ZERO repair sends)!
      const interruptedReceiptBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-interrupted-receipt",
        baseSha,
        headSha: sha1,
      });
      const sendsBeforeInterrupted = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      unitFake.injectFault("t3_thread_wait", {
        kind: "invalid_output",
        status: "interrupted",
        output: validReviewerOut,
      });
      const interruptedReceiptRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: interruptedReceiptBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: unitClient,
      });
      expect(interruptedReceiptRes.output).toEqual(validReviewerOut);
      expect(unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length).toBe(sendsBeforeInterrupted);
      expect(unitFake.projects.size).toBe(0);

      // 1a-R2b: Ambiguous repair send error after T3 committed repair recovers committed runId via reconciliation
      // with exact repair clientRequestId and ZERO duplicate repair send or attempt-2 launch!
      const ambigRepairBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-ambig-repair-send",
        baseSha,
        headSha: sha1,
      });
      const launchesBeforeAmbig = unitFake.launchedThreads.length;
      const sendsBeforeAmbig = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Initial turn ended without output.",
      });
      unitFake.injectFault("t3_thread_send", {
        kind: "drop_after_send",
        status: 502,
        message: "dropped reply after repair committed",
      });
      const ambigRepairRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: ambigRepairBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: unitClient,
      });
      const expectedAmbigCid = `fullsend:${unitInit.runId}:checker:reviewer:fixh-ambig-repair-send`;
      expect(ambigRepairRes.clientRequestId).toBe(expectedAmbigCid);
      expect(ambigRepairRes.output).toEqual(validReviewerOut);
      expect(unitFake.launchedThreads.length).toBe(launchesBeforeAmbig + 1);
      const ambigSends = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").slice(sendsBeforeAmbig);
      expect(ambigSends).toHaveLength(1);
      expect(ambigSends[0]!.args.clientRequestId).toBe(`${expectedAmbigCid}:no-output-repair`);
      expect(unitFake.projects.size).toBe(0);

      // 1a-R3a: Cross-session repair recovery after 401/reauth following a committed repair whose reply was lost:
      // resuming under a brand-new MCP session reconciles durable messages/runs FIRST and sends ZERO 2nd repair!
      const crossSessionBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-cross-session-repair",
        baseSha,
        headSha: sha1,
      });
      const sendsBeforeCross = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Initial turn ended without output before reauth.",
      });
      const dropWithTokenExpiredClient = {
        supportsBeforeForwardHook: true as const,
        async callTool<T = Record<string, unknown>>(
          name: string,
          args: Record<string, unknown>,
          hooks?: { readonly onBeforeForward?: () => void },
        ): Promise<T> {
          const res = await unitClient.callTool<T>(name, args, hooks);
          if (name === "t3_thread_send") {
            // Repair already committed on T3; simulate auth expiry / lost reply before driver receives runId!
            throw new TokenExpiredError("MCP token expired before repair reply arrived", {
              rpcName: "t3_thread_send",
            });
          }
          return res;
        },
      };
      let crossErr: unknown;
      try {
        await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: crossSessionBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: dropWithTokenExpiredClient,
        });
      } catch (err) {
        crossErr = err;
      }
      expect(crossErr).toBeInstanceOf(TokenExpiredError);
      const crossCid = `fullsend:${unitInit.runId}:checker:reviewer:fixh-cross-session-repair`;
      const crossPreResumeRec = replayJournal(unitInit.runPaths.journalPath).state.checkers[crossCid]!;
      expect(crossPreResumeRec.repairDispatched).toBe(true);
      expect(crossPreResumeRec.repairClientRequestId).toBe(`${crossCid}:no-output-repair`);
      expect(crossPreResumeRec.repairRunId).toBeUndefined();
      // Resume with a brand-new MCP client (fresh session) — MUST recover repairRunId with ZERO 2nd send!
      const freshSessionClient = new McpClient({ mcpUrl: unitFake.mcpUrl, token: unitFake.token });
      try {
        await freshSessionClient.initialize();
        const crossRes = await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: crossSessionBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: freshSessionClient,
        });
        expect(crossRes.clientRequestId).toBe(crossCid);
        expect(crossRes.output).toEqual(validReviewerOut);
      } finally {
        await freshSessionClient.close();
      }
      const crossSends = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").slice(sendsBeforeCross);
      expect(crossSends).toHaveLength(1);
      expect(crossSends[0]!.args.clientRequestId).toBe(`${crossCid}:no-output-repair`);
      expect(unitFake.projects.size).toBe(0);

      // 1a-R3a2 (Sol R3 S1): If the earlier session's repair send is STILL in flight (not yet visible in
      // t3_thread_read) when a new session resumes, refuse to resend under the new session (throw resumable
      // ThreadStalledError with ZERO duplicate t3_thread_send) until delivery is observed!
      const inFlightBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-inflight-reauth-repair",
        baseSha,
        headSha: sha1,
      });
      const sendsBeforeInFlight = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Initial turn ended without output before in-flight repair.",
      });
      let deferredSendArgs: Record<string, unknown> | undefined;
      const inFlightSendClient = {
        supportsBeforeForwardHook: true as const,
        async callTool<T = Record<string, unknown>>(
          name: string,
          args: Record<string, unknown>,
          hooks?: { readonly onBeforeForward?: () => void },
        ): Promise<T> {
          if (name === "t3_thread_send") {
            // Fire onBeforeForward (marking repairDispatched=true) while holding the actual send in flight!
            hooks?.onBeforeForward?.();
            deferredSendArgs = structuredClone(args);
            throw new TokenExpiredError("reauth needed while repair send still in flight", {
              rpcName: "t3_thread_send",
            });
          }
          return unitClient.callTool<T>(name, args, hooks);
        },
      };
      let inFlightErr1: unknown;
      try {
        await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: inFlightBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: inFlightSendClient,
        });
      } catch (err) {
        inFlightErr1 = err;
      }
      expect(inFlightErr1).toBeInstanceOf(TokenExpiredError);
      expect(deferredSendArgs).toBeDefined();
      // Resume under a new session BEFORE the in-flight send has committed: MUST NOT send a 2nd repair!
      const newSessionBeforeCommit = new McpClient({ mcpUrl: unitFake.mcpUrl, token: unitFake.token });
      let inFlightErr2: unknown;
      try {
        await newSessionBeforeCommit.initialize();
        await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: inFlightBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: newSessionBeforeCommit,
        });
      } catch (err) {
        inFlightErr2 = err;
      } finally {
        await newSessionBeforeCommit.close();
      }
      expect(inFlightErr2).toBeInstanceOf(ThreadStalledError);
      expect(unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length).toBe(sendsBeforeInFlight);
      // Now the original in-flight send lands on T3; the next resume recovers it and completes with 0 extra sends!
      await unitClient.callTool("t3_thread_send", deferredSendArgs!);
      const newSessionAfterCommit = new McpClient({ mcpUrl: unitFake.mcpUrl, token: unitFake.token });
      try {
        await newSessionAfterCommit.initialize();
        const inFlightRes = await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: inFlightBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: newSessionAfterCommit,
        });
        expect(inFlightRes.output).toEqual(validReviewerOut);
      } finally {
        await newSessionAfterCommit.close();
      }
      expect(unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length).toBe(sendsBeforeInFlight + 1);
      expect(unitFake.projects.size).toBe(0);

      // 1a-R3b: (i) onBeforeForward enforces abort during MCP init before forwarding repair send;
      // (ii) aborting final readLastAssistantMessage leaves attempt resumable instead of finalizing no_output.
      const beforeForwardBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-before-forward-abort",
        baseSha,
        headSha: sha1,
      });
      const sendsBeforeAbortHook = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Turn ended without output before init abort.",
      });
      const initAbortCtrl = new AbortController();
      const delayedInitClient = {
        supportsBeforeForwardHook: true as const,
        async callTool<T = Record<string, unknown>>(
          name: string,
          args: Record<string, unknown>,
          hooks?: { readonly onBeforeForward?: () => void },
        ): Promise<T> {
          if (name === "t3_thread_send") {
            // Simulate signal abort arriving while awaiting MCP initialization BEFORE forwarding!
            initAbortCtrl.abort();
            hooks?.onBeforeForward?.();
          } else {
            hooks?.onBeforeForward?.();
          }
          return unitClient.callTool<T>(name, args);
        },
      };
      let initAbortErr: unknown;
      try {
        await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: beforeForwardBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: delayedInitClient,
          signal: initAbortCtrl.signal,
        });
      } catch (err) {
        initAbortErr = err;
      }
      expect(initAbortErr).toBeInstanceOf(WaitAbortedError);
      expect(unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length).toBe(sendsBeforeAbortHook);
      const beforeFwdCid = `fullsend:${unitInit.runId}:checker:reviewer:fixh-before-forward-abort`;
      const beforeFwdRec = replayJournal(unitInit.runPaths.journalPath).state.checkers[beforeFwdCid]!;
      expect(beforeFwdRec.repairDispatched).toBe(false);
      // Now abort during the final readLastAssistantMessage after repair also returns no output:
      // attempt must stay resumable (NOT finalized as no_output!).
      unitFake.injectFault("t3_thread_send", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Repair also missed output.",
      });
      const finalDiagAbortCtrl = new AbortController();
      let seenRepairSend = false;
      const finalDiagAbortClient = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_send") {
            seenRepairSend = true;
          }
          if (seenRepairSend && name === "t3_thread_read" && args.view === "messages") {
            finalDiagAbortCtrl.abort();
          }
          return unitClient.callTool<T>(name, args);
        },
      };
      let finalDiagAbortErr: unknown;
      try {
        await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: beforeForwardBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: finalDiagAbortClient,
          signal: finalDiagAbortCtrl.signal,
        });
      } catch (err) {
        finalDiagAbortErr = err;
      }
      expect(finalDiagAbortErr).toBeInstanceOf(WaitAbortedError);
      const afterFinalAbortRec = replayJournal(unitInit.runPaths.journalPath).state.checkers[beforeFwdCid]!;
      expect(afterFinalAbortRec.status).toBe("started");
      expect(afterFinalAbortRec.repairRunId).toBeTruthy();
      // Final clean resume completes attempt 2 cleanly so projects return to 0 (preserving attempt 1's failed project only).
      const afterFinalAbortDone = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: beforeForwardBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: unitClient,
      });
      expect(afterFinalAbortDone.clientRequestId).toBe(`${beforeFwdCid}:cap-retry-2`);
      expect(afterFinalAbortDone.output).toEqual(validReviewerOut);
      // Clean up preserved attempt 1 project in fakeT3 so subsequent exact-count assertions start clean.
      const beforeFwdFailedRec = replayJournal(unitInit.runPaths.journalPath).state.checkers[beforeFwdCid]!;
      expect(beforeFwdFailedRec.status).toBe("no_output");
      expect(unitFake.projects.has(beforeFwdFailedRec.projectId!)).toBe(true);
      (unitFake.projects as Map<string, unknown>).delete(beforeFwdFailedRec.projectId!);

      // 1a-R3c: Deadline untilOutput=false timeout whose fresh post-timeout inspection shows a RUNNING
      // continuation MUST raise CheckerCapExceededError("no_progress") (NEVER idleMissingOutput)!
      let contNow = 70_000;
      let contPoll = 0;
      const contClient = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_wait") {
            contPoll += 1;
            contNow += 120;
            if (args.untilOutput === false) {
              return {
                threadId: "t-cont",
                runId: "run-cont-2",
                status: "running",
                timedOut: true,
                output: null,
              } as unknown as T;
            }
            return {
              threadId: "t-cont",
              runId: "run-cont-1",
              status: "completed",
              timedOut: true,
              output: null,
            } as unknown as T;
          }
          // Pre-deadline inspect reports run-cont-1 completed idle; post-timeout inspect for run-cont-2 reports running!
          if (contPoll <= 2) {
            return {
              thread: { threadId: "t-cont", status: "completed", activeRunId: null, latestRunId: "run-cont-1", itemCount: 2, pendingRequestCount: 0 },
              recentRuns: [{ runId: "run-cont-1", status: "completed" }],
            } as unknown as T;
          }
          return {
            thread: { threadId: "t-cont", status: "running", activeRunId: "run-cont-2", latestRunId: "run-cont-2", itemCount: 2, pendingRequestCount: 0 },
            recentRuns: [{ runId: "run-cont-2", status: "running" }],
          } as unknown as T;
        },
      };
      let contErr: unknown;
      try {
        await waitWithStallDetection(contClient, {
          threadId: "t-cont",
          runId: "run-cont-1",
          untilOutput: true,
          failFastOnIdleMissingOutput: true,
          timeoutMs: 10_000,
          pollCapMs: 50,
          noProgressTimeoutMs: 100,
          wallTimeoutMs: 1_000,
          now: () => contNow,
        });
      } catch (err) {
        contErr = err;
      }
      expect(contErr).toBeInstanceOf(CheckerCapExceededError);
      expect((contErr as CheckerCapExceededError).capKind).toBe("no_progress");

      // 1a-R3c2 (General rule "unknown is not idle"): failed or status-less inspection classifies as "unknown"
      // (never "idle"), so a failed t3_thread_read after a 'completed' wait timeout NEVER sets idleMissingOutput=true
      // (synthetic timeout raises wait_timeout with idleMissingOutput=false; real wait slice re-waits cleanly)!
      expect(classifyThreadInspectionIdleState({ inspected: false, pendingRequestCount: 0 })).toBe("unknown");
      expect(classifyThreadInspectionIdleState({ inspected: true, pendingRequestCount: 0 })).toBe("unknown");
      expect(
        classifyThreadInspectionIdleState({
          inspected: true,
          pendingRequestCount: 0,
          activeRunId: "r-active",
          threadStatus: "completed",
        }),
      ).toBe("active");
      expect(
        classifyThreadInspectionIdleState({
          inspected: true,
          pendingRequestCount: 0,
          threadStatus: "completed",
        }),
      ).toBe("idle");
      {
        const synFailClient = {
          async callTool<T = Record<string, unknown>>(name: string): Promise<T> {
            if (name === "t3_thread_wait") {
              return { threadId: "t-fi-syn", runId: "r-fi-syn", status: "completed", timedOut: true, output: null } as unknown as T;
            }
            throw new Error("transient t3_thread_read failure");
          },
        };
        let synErr: unknown;
        try {
          await waitWithStallDetection(synFailClient, {
            threadId: "t-fi-syn",
            runId: "r-fi-syn",
            untilOutput: true,
            failFastOnIdleMissingOutput: true,
            timeoutMs: 10_000,
            pollCapMs: 50,
            pollBackoffMs: 0,
            sleep: async () => undefined,
          });
        } catch (err) {
          synErr = err;
        }
        expect(synErr).toBeInstanceOf(ThreadStalledError);
        expect((synErr as ThreadStalledError).stopReason).toBe("wait_timeout");
        expect((synErr as ThreadStalledError).idleMissingOutput).toBe(false);
      }
      {
        let failInspNow = 10_000;
        let failInspPoll = 0;
        const failInspClient = {
          async callTool<T = Record<string, unknown>>(name: string): Promise<T> {
            if (name === "t3_thread_wait") {
              failInspPoll += 1;
              failInspNow += 50;
              if (failInspPoll === 1) {
                return { threadId: "t-fi", runId: "r-fi", status: "completed", timedOut: true, output: null } as unknown as T;
              }
              return { threadId: "t-fi", runId: "r-fi", status: "completed", timedOut: false, output: validReviewerOut } as unknown as T;
            }
            throw new Error("transient t3_thread_read failure");
          },
        };
        const failInspRes = await waitWithStallDetection(failInspClient, {
          threadId: "t-fi",
          runId: "r-fi",
          untilOutput: true,
          failFastOnIdleMissingOutput: true,
          timeoutMs: 10_000,
          pollCapMs: 50,
          pollBackoffMs: 0,
          now: () => failInspNow,
          sleep: async () => undefined,
        });
        expect(failInspPoll).toBe(2);
        expect(failInspRes.output).toEqual(validReviewerOut);
      }
      // Status-less wait reply (timedOut: false, no status, output: null) + status-less read ->
      // "unknown is not idle": stops resumably with ThreadStalledError and ZERO repair sends!
      {
        const statuslessBrief = assembleBrief({
          runDir: unitInit.runPaths.runDir,
          expectedRequestSha256: unitInit.requestSha256,
          role: "reviewer",
          briefId: "fixh-statusless-wait-reply",
          baseSha,
          headSha: sha1,
        });
        const sendsBeforeSL = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
        const slClient = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_thread_wait") {
              return { threadId: String(args.threadId), runId: String(args.runId ?? "r-sl"), timedOut: false, output: null } as unknown as T;
            }
            if (name === "t3_thread_read") {
              return { thread: { threadId: String(args.threadId), pendingRequestCount: 0 } } as unknown as T;
            }
            return unitClient.callTool<T>(name, args);
          },
        };
        let slErr: unknown;
        try {
          await runChecker({
            runId: unitInit.runId,
            runDir: unitInit.runPaths.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: sha1,
            baseSha,
            brief: statuslessBrief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: slClient,
          });
        } catch (err) {
          slErr = err;
        }
        expect(slErr).toBeInstanceOf(ThreadStalledError);
        expect((slErr as ThreadStalledError).idleMissingOutput).toBe(false);
        expect(unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length).toBe(sendsBeforeSL);
        // Clean up retained resumable project in unitFake so downstream assertions start at 0 projects.
        const slCid = `fullsend:${unitInit.runId}:checker:reviewer:fixh-statusless-wait-reply`;
        const slRec = replayJournal(unitInit.runPaths.journalPath).state.checkers[slCid]!;
        if (slRec.projectId) (unitFake.projects as Map<string, unknown>).delete(slRec.projectId);
      }

      // 1a-R3d: Repair baselinePending: when repair baseline read fails, pre-repair items observed on the
      // first wait poll establish the baseline WITHOUT resetting lastProgressAt!
      let bpNow = 80_000;
      const bpProgressEvents: Array<{ itemCount: number; observedAtMs: number }> = [];
      let bpErr: unknown;
      const bpClient = {
        async callTool<T = Record<string, unknown>>(name: string): Promise<T> {
          if (name === "t3_thread_wait") {
            bpNow += 60;
            return { threadId: "t-bp", runId: "run-repair", status: "running", timedOut: true, output: null } as unknown as T;
          }
          return {
            thread: { threadId: "t-bp", status: "running", activeRunId: "run-repair", latestRunId: "run-repair", itemCount: 7, pendingRequestCount: 0 },
            recentRuns: [{ runId: "run-repair", status: "running" }],
          } as unknown as T;
        },
      };
      try {
        await waitWithStallDetection(bpClient, {
          threadId: "t-bp",
          runId: "run-repair",
          untilOutput: true,
          failFastOnIdleMissingOutput: true,
          timeoutMs: 10_000,
          pollCapMs: 60,
          noProgressTimeoutMs: 100,
          wallTimeoutMs: 1_000,
          initialWaitStartMs: 80_000,
          initialLastProgressAtMs: 80_000,
          baselinePending: true,
          onProgress: (info) => bpProgressEvents.push(info),
          now: () => bpNow,
        });
      } catch (err) {
        bpErr = err;
      }
      expect(bpErr).toBeInstanceOf(CheckerCapExceededError);
      expect((bpErr as CheckerCapExceededError).capKind).toBe("no_progress");
      // First sample establishes itemCount=7 while preserving dispatch lastProgressAtMs=80_000 (NOT resetting to 80_060)!
      expect(bpProgressEvents).toEqual([{ itemCount: 7, observedAtMs: 80_000 }]);

      // 1a-R3d2 (Sol R3 S2): Held-open repair baseline read is bounded by the exact 400ms wall cap
      // (deterministic injected clock + timer) -> interrupts exact attempt-1 thread and persists baselinePending=true!
      const wallBaselineBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-wall-baseline-read",
        baseSha,
        headSha: sha1,
      });
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "No output before wall-bounded baseline read.",
        match: (args) => !String(args.title ?? "").endsWith("-a2"),
      });
      let wbNow = 100_000;
      let wbRepairSent = false;
      let wbBaselineHung = false;
      const wbScheduledDelays: number[] = [];
      let wbPendingWallCb: (() => void) | undefined;
      const wbInterruptsBefore = unitFake.interruptedThreads.length;
      const wbClient = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_send") {
            wbRepairSent = true;
            return unitClient.callTool<T>(name, args);
          }
          if (wbRepairSent && !wbBaselineHung && name === "t3_thread_read") {
            wbBaselineHung = true;
            // Advance deterministic clock to exact 400ms wall deadline and fire ONLY the wall-guard timer!
            return new Promise<T>(() => {
              queueMicrotask(() => {
                wbNow = 100_400;
                wbPendingWallCb?.();
              });
            });
          }
          return unitClient.callTool<T>(name, args);
        },
      };
      const wbRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: wallBaselineBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: wbClient,
        wallTimeoutMs: 400,
        noProgressTimeoutMs: 5_000,
        now: () => wbNow,
        scheduleTimer: (cb, delayMs) => {
          wbScheduledDelays.push(delayMs);
          if (delayMs === 400) {
            wbPendingWallCb = cb;
          }
          return () => {
            if (wbPendingWallCb === cb) wbPendingWallCb = undefined;
          };
        },
      });
      expect(wbBaselineHung).toBe(true);
      expect(wbScheduledDelays).toContain(400);
      const wbCid1 = `fullsend:${unitInit.runId}:checker:reviewer:fixh-wall-baseline-read`;
      expect(wbRes.clientRequestId).toBe(`${wbCid1}:cap-retry-2`);
      expect(wbRes.output).toEqual(validReviewerOut);
      const wbRec1 = replayJournal(unitInit.runPaths.journalPath).state.checkers[wbCid1]!;
      expect(wbRec1.status).toBe("capped");
      expect(wbRec1.capKind).toBe("wall_timeout");
      expect(wbRec1.capLimitMs).toBe(400);
      expect(wbRec1.capElapsedMs).toBe(400);
      expect(wbRec1.repairBaselinePending).toBe(true);
      expect(unitFake.interruptedThreads.slice(wbInterruptsBefore).map((i) => i.threadId)).toEqual([
        wbRec1.threadId!,
      ]);
      expect(unitFake.projects.size).toBe(0);

      // 1a-R3d3: Post-repair diagnostic readLastAssistantMessage is ALSO bounded by remaining wall cap ->
      // interrupts attempt-1 thread and records capped (NOT no_output) when wall cap expires during diagnostic read!
      const wallDiagBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-wall-post-repair-diag",
        baseSha,
        headSha: sha1,
      });
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Initial miss.",
        match: (args) => !String(args.title ?? "").endsWith("-a2"),
      });
      unitFake.injectFault("t3_thread_send", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Repair miss.",
      });
      let wdNow = 200_000;
      let wdRepairSent = false;
      let wdPostRepairBaselineDone = false;
      let wdDiagHung = false;
      let wdPendingWallCb: (() => void) | undefined;
      const wdInterruptsBefore = unitFake.interruptedThreads.length;
      const wdClient = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_send") {
            wdRepairSent = true;
            return unitClient.callTool<T>(name, args);
          }
          if (wdRepairSent && name === "t3_thread_read" && args.view === "messages") {
            if (!wdPostRepairBaselineDone) {
              wdPostRepairBaselineDone = true;
              return unitClient.callTool<T>(name, args);
            }
            if (!wdDiagHung) {
              wdDiagHung = true;
              return new Promise<T>(() => {
                queueMicrotask(() => {
                  wdNow = 200_400;
                  wdPendingWallCb?.();
                });
              });
            }
          }
          return unitClient.callTool<T>(name, args);
        },
      };
      const wdRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: wallDiagBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: wdClient,
        wallTimeoutMs: 400,
        noProgressTimeoutMs: 5_000,
        now: () => wdNow,
        scheduleTimer: (cb, delayMs) => {
          if (delayMs === 400) wdPendingWallCb = cb;
          return () => {
            if (wdPendingWallCb === cb) wdPendingWallCb = undefined;
          };
        },
      });
      expect(wdDiagHung).toBe(true);
      const wdCid1 = `fullsend:${unitInit.runId}:checker:reviewer:fixh-wall-post-repair-diag`;
      expect(wdRes.clientRequestId).toBe(`${wdCid1}:cap-retry-2`);
      expect(wdRes.output).toEqual(validReviewerOut);
      const wdRec1 = replayJournal(unitInit.runPaths.journalPath).state.checkers[wdCid1]!;
      expect(wdRec1.status).toBe("capped");
      expect(wdRec1.capKind).toBe("wall_timeout");
      expect(unitFake.interruptedThreads.slice(wdInterruptsBefore).map((i) => i.threadId)).toEqual([
        wdRec1.threadId!,
      ]);
      expect(unitFake.projects.size).toBe(0);

      // 1a-R3d4: Outer failure-handler readLastAssistantMessage is ALSO bounded by remaining stage wall budget ->
      // routes CheckerCapExceededError through cap recovery (interrupts attempt-1 thread, journals capped, retries cleanly)!
      const outerFailDiagBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-outer-fail-diag-wall",
        baseSha,
        headSha: sha1,
      });
      let ofNow = 300_000;
      let ofWaitFailed = false;
      let ofDiagHung = false;
      let ofPendingWallCb: (() => void) | undefined;
      const ofInterruptsBefore = unitFake.interruptedThreads.length;
      const ofClient = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_wait" && !ofWaitFailed) {
            ofWaitFailed = true;
            throw new Error("Simulated permanent provider error before outer diagnostic read");
          }
          if (ofWaitFailed && !ofDiagHung && name === "t3_thread_read") {
            ofDiagHung = true;
            return new Promise<T>(() => {
              queueMicrotask(() => {
                ofNow = 300_400;
                ofPendingWallCb?.();
              });
            });
          }
          return unitClient.callTool<T>(name, args);
        },
      };
      const ofRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: outerFailDiagBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: ofClient,
        wallTimeoutMs: 400,
        noProgressTimeoutMs: 5_000,
        now: () => ofNow,
        scheduleTimer: (cb, delayMs) => {
          if (delayMs === 400) ofPendingWallCb = cb;
          return () => {
            if (ofPendingWallCb === cb) ofPendingWallCb = undefined;
          };
        },
      });
      expect(ofDiagHung).toBe(true);
      const ofCid1 = `fullsend:${unitInit.runId}:checker:reviewer:fixh-outer-fail-diag-wall`;
      expect(ofRes.clientRequestId).toBe(`${ofCid1}:cap-retry-2`);
      expect(ofRes.output).toEqual(validReviewerOut);
      const ofRec1 = replayJournal(unitInit.runPaths.journalPath).state.checkers[ofCid1]!;
      expect(ofRec1.status).toBe("capped");
      expect(ofRec1.capKind).toBe("wall_timeout");
      expect(unitFake.interruptedThreads.slice(ofInterruptsBefore).map((i) => i.threadId)).toEqual([
        ofRec1.threadId!,
      ]);
      expect(unitFake.projects.size).toBe(0);

      // 1a-R2c: Completed idle run hitting no-progress deadline fetches with untilOutput=false and enters Fix H repair (NOT Fix D cap)!
      const deadlineNoOutBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-deadline-completed-no-output",
        baseSha,
        headSha: sha1,
      });
      const dlLaunchesBefore = unitFake.launchedThreads.length;
      const dlSendsBefore = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Deadline turn ended without output.",
      });
      let dlNow = 50_000;
      const dlWaitUntilOutputs: boolean[] = [];
      let dlFirstWaitDone = false;
      const dlClient = {
        async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          if (name === "t3_thread_wait" && !dlFirstWaitDone) {
            dlWaitUntilOutputs.push(Boolean(args.untilOutput));
            if (args.untilOutput === true) {
              dlNow += 120;
              return {
                threadId: String(args.threadId),
                runId: String(args.runId ?? "run-1"),
                status: "completed",
                timedOut: true,
                output: null,
              } as unknown as T;
            }
            dlFirstWaitDone = true;
            return {
              threadId: String(args.threadId),
              runId: String(args.runId ?? "run-1"),
              status: "completed",
              timedOut: false,
              output: null,
            } as unknown as T;
          }
          return unitClient.callTool<T>(name, args);
        },
      };
      const dlRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: deadlineNoOutBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: dlClient,
        waitPollTimeoutMs: 50,
        noProgressTimeoutMs: 100,
        wallTimeoutMs: 1_000,
        now: () => dlNow,
      });
      // Poll 1 observes initial activity baseline (itemCount=2 > 1), Poll 2 crosses no_progress with unchanged
      // itemCount on a completed idle run, and Poll 3 fetches with untilOutput=false -> enters Fix H repair!
      expect(dlWaitUntilOutputs).toEqual([true, true, false]);
      const dlThreads = unitFake.launchedThreads.slice(dlLaunchesBefore);
      expect(dlThreads).toHaveLength(1);
      const dlRepairSends = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").slice(dlSendsBefore);
      expect(dlRepairSends).toHaveLength(1);
      expect(dlRepairSends[0]!.args.threadId).toBe(dlThreads[0]!.threadId);
      expect(dlRepairSends[0]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
      expect(dlRes.clientRequestId).toBe(`fullsend:${unitInit.runId}:checker:reviewer:fixh-deadline-completed-no-output`);
      expect(dlRes.output).toEqual(validReviewerOut);
      expect(unitFake.projects.size).toBe(0);

      // 1b. Attempt 1 + repair turn BOTH fail -> Attempt 1's failed project is KEPT + exact <=2KB truncated assistant message journaled -> Attempt 2 succeeds & cleans up Attempt 2 only!
      // Independently pin truncation oracle to 2048 bytes (never importing the implementation constant).
      const expectedTruncatedAssistantMsg = `${longAssistantMsg.slice(
        0,
        2048 - Buffer.byteLength("\n...[truncated]", "utf8"),
      )}\n...[truncated]`;
      const retryOkBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-retry-ok",
        baseSha,
        headSha: sha1,
      });
      const sendsBefore1b = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").length;
      const launchesBefore1b = unitFake.launchedThreads.length;
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: longLaunchAssistantMsg,
        match: (args) => !String(args.title ?? "").endsWith("-a2"),
      });
      unitFake.injectFault("t3_thread_send", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: longAssistantMsg,
      });
      const retryOkRes = await runChecker({
        runId: unitInit.runId,
        runDir: unitInit.runPaths.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: sha1,
        baseSha,
        brief: retryOkBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client: unitClient,
      });
      const cid1b = `fullsend:${unitInit.runId}:checker:reviewer:fixh-retry-ok`;
      const threads1b = unitFake.launchedThreads.slice(launchesBefore1b);
      expect(threads1b).toHaveLength(2);
      const sends1b = unitFake.calls.filter((c) => c.toolName === "t3_thread_send").slice(sendsBefore1b);
      expect(sends1b).toHaveLength(1);
      expect(sends1b[0]!.args.threadId).toBe(threads1b[0]!.threadId);
      expect(sends1b[0]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
      expect(retryOkRes.clientRequestId).toBe(`${cid1b}:cap-retry-2`);
      expect(retryOkRes.output).toEqual(validReviewerOut);
      const unitState = replayJournal(unitInit.runPaths.journalPath).state;
      const attempt1Rec = unitState.checkers[cid1b]!;
      const attempt2Rec = unitState.checkers[`${cid1b}:cap-retry-2`]!;
      expect(attempt1Rec.status).toBe("no_output");
      expect(attempt1Rec.projectPreserved).toBe(true);
      expect(attempt1Rec.cleanedUp).toBe(false);
      expect(unitFake.projects.has(attempt1Rec.projectId!)).toBe(true);
      expect(existsSync(attempt1Rec.checkoutDir!)).toBe(true);
      expect(attempt1Rec.lastAssistantMessage).toBe(expectedTruncatedAssistantMsg);
      expect(Buffer.byteLength(attempt1Rec.lastAssistantMessage!, "utf8")).toBeLessThanOrEqual(2048);
      expect(attempt2Rec.status).toBe("completed");
      expect(attempt2Rec.cleanedUp).toBe(true);
      expect(unitFake.projects.has(attempt2Rec.projectId!)).toBe(false);

      // 1c-R2: Mixed attempt 1 (no_output, project preserved) + attempt 2 (capped) throws CheckerRunawayError
      // accurately describing attempt 1 as preserved no_output (never inventing a cap or claiming attempt 1 was deleted).
      const mixedBrief = assembleBrief({
        runDir: unitInit.runPaths.runDir,
        expectedRequestSha256: unitInit.requestSha256,
        role: "reviewer",
        briefId: "fixh-mixed-noout-then-cap",
        baseSha,
        headSha: sha1,
      });
      let mixNow = 90_000;
      unitFake.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Mixed attempt 1 missed output.",
        match: (args) => String(args.title ?? "").includes("fixh-mixed-noout-then-cap") && !String(args.title ?? "").endsWith("-a2"),
      });
      unitFake.injectFault("t3_thread_send", {
        kind: "activity_submissions",
        submissions: [],
        clearOutput: true,
        assistantMessage: "Mixed attempt 1 repair missed output.",
      });
      unitFake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        remaining: 100,
        match: (args, thread) => {
          if (thread?.title.includes("fixh-mixed-noout-then-cap") && thread.title.endsWith("-a2")) {
            mixNow += Number(args.timeoutMs ?? 25);
            return true;
          }
          return false;
        },
      });
      let mixedErr: unknown;
      try {
        await runChecker({
          runId: unitInit.runId,
          runDir: unitInit.runPaths.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: sha1,
          baseSha,
          brief: mixedBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: unitClient,
          waitPollTimeoutMs: 25,
          noProgressTimeoutMs: 60,
          wallTimeoutMs: 120,
          now: () => mixNow,
          sleep: async (ms) => {
            mixNow += ms;
          },
        });
      } catch (err) {
        mixedErr = err;
      }
      expect(mixedErr).toBeInstanceOf(CheckerRunawayError);
      const reMixed = mixedErr as CheckerRunawayError;
      expect(reMixed.firstAttemptOutcome).toBe("no_output");
      expect(reMixed.firstCapKind).toBeUndefined();
      expect(reMixed.question).toContain("attempt 1: no accepted output");
      expect(reMixed.question).toContain("attempt 1's failed project was preserved for inspection");
      expect(reMixed.question).not.toContain("hit runaway cap twice");
      const mixedCid1 = `fullsend:${unitInit.runId}:checker:reviewer:fixh-mixed-noout-then-cap`;
      const mixedRec1 = replayJournal(unitInit.runPaths.journalPath).state.checkers[mixedCid1]!;
      expect(unitFake.projects.has(mixedRec1.projectId!)).toBe(true);
    } finally {
      await unitClient.close();
      unitFake.stop();
    }

    // Part 3: Full pipeline end-to-end (key_writer_b fails attempt 1 + repair AND attempt 2 + repair ->
    // keeps BOTH failed projects, journals both <=2KB assistant messages, stops cleanly with checker_no_output,
    // zero merges -> bare resumePipeline authorizes fresh cycle and completes to MERGED!).
    const pipeStateDir = join(caseDir, "pipe-state");
    let keyWriterBLaunches = 0;
    const pipeFake = startFakeT3Server({
      requireRegisteredProject: true,
      initialProjects: [{ id: "proj-fix-h", title: "fix-h", workspaceRoot: repoDir }],
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return validKeyOut;
        }
        if (title.includes("reviewer")) {
          return validReviewerOut;
        }
        return { status: "ready" };
      },
    });
    // Force key_writer_b's first 2 attempts (+ their 2 repair turns) to end with null output and distinct >2KB launch vs repair prose!
    pipeFake.injectFault("t3_thread_launch", {
      kind: "activity_submissions",
      remaining: 2,
      submissions: [],
      clearOutput: true,
      assistantMessage: longLaunchAssistantMsg,
      match: (args) => {
        const isB = String(args.title ?? "").includes("key_writer_b");
        if (isB) keyWriterBLaunches += 1;
        return isB;
      },
    });
    pipeFake.injectFault("t3_thread_send", {
      kind: "activity_submissions",
      remaining: 2,
      submissions: [],
      clearOutput: true,
      assistantMessage: longAssistantMsg,
      match: (_args, thread) => Boolean(thread?.title.includes("key_writer_b")),
    });

    try {
      const pipeInit = initializeRun({
        requestBytes: Buffer.from("Update README wording.\n", "utf8"),
        repoSlug: "BrettHamlin/test-repo",
        repoRoot: repoDir,
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-fix-h",
        stateDir: pipeStateDir,
        mcpUrl: pipeFake.mcpUrl,
        mode: "full",
      });
      let mergeCount = 0;
      const issueFiler = new InMemoryIssueFiler();
      const prClient = new FakePrClient();
      const commonOpts = {
        stateDir: pipeStateDir,
        mcpUrl: pipeFake.mcpUrl,
        token: pipeFake.token,
        issueFiler,
        prClient,
        mergeRunner: {
          async mergePr() {
            mergeCount += 1;
            return { merged: true, mergeCommitSha: mergeSha, method: "merge" as const, alreadyMerged: false };
          },
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: sha1, branch: "feat/fix-h", claims: ["Updated README wording"] }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        sweepRunner: () => ({ status: "skipped" as const, reason: "no contract" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      };

      const stopped = await runPipeline(pipeInit.runId, commonOpts);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("checker_no_output");
      expect(mergeCount).toBe(0);
      expect(keyWriterBLaunches).toBe(2);

      // Verify exact ordered launch -> repair-send -> journal event sequence per distinct attempt,
      // both failed projects KEPT in T3, and exact independently computed <=2KB truncated assistant messages.
      const expectedTruncPipe = `${longAssistantMsg.slice(
        0,
        2048 - Buffer.byteLength("\n...[truncated]", "utf8"),
      )}\n...[truncated]`;
      const bThreads = pipeFake.launchedThreads.filter((t) => t.title.includes("key_writer_b"));
      expect(bThreads).toHaveLength(2);
      const repairSendsB = pipeFake.calls.filter(
        (c) =>
          c.toolName === "t3_thread_send" &&
          String(c.args.clientRequestId ?? "").includes(":no-output-repair"),
      );
      expect(repairSendsB).toHaveLength(2);
      expect(repairSendsB.map((c) => c.args.threadId)).toEqual([bThreads[0]!.threadId, bThreads[1]!.threadId]);
      expect(repairSendsB[0]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
      expect(repairSendsB[1]!.args.message).toBe(CHECKER_NO_OUTPUT_REPAIR_PROMPT);
      const bCid1 = `fullsend:${pipeInit.runId}:key:key_writer_b:${baseSha}`;
      expect(stopped.runStopped?.checkerClientRequestId).toBe(bCid1);
      const bCid2 = `${bCid1}:cap-retry-2`;
      expect(repairSendsB.map((c) => c.args.clientRequestId)).toEqual([
        `${bCid1}:no-output-repair`,
        `${bCid2}:no-output-repair`,
      ]);
      const recB1 = stopped.checkers[bCid1]!;
      const recB2 = stopped.checkers[bCid2]!;
      expect(recB1.status).toBe("no_output");
      expect(recB2.status).toBe("no_output");
      expect(recB1.threadId).toBe(bThreads[0]!.threadId);
      expect(recB2.threadId).toBe(bThreads[1]!.threadId);
      expect(recB1.projectPreserved).toBe(true);
      expect(recB2.projectPreserved).toBe(true);
      expect(pipeFake.projects.has(recB1.projectId!)).toBe(true);
      expect(pipeFake.projects.has(recB2.projectId!)).toBe(true);
      expect(recB1.lastAssistantMessage).toBe(expectedTruncPipe);
      expect(recB2.lastAssistantMessage).toBe(expectedTruncPipe);
      // Verify exact ordered journal event sequences for each distinct attempt (attempt 1 finishes before attempt 2 starts).
      const entries = parseJournalFile(pipeInit.runPaths.journalPath).entries;
      const b1Events = entries.filter((e) => e.transitionId === bCid1).map((e) => e.type);
      const b2Events = entries.filter((e) => e.transitionId === bCid2).map((e) => e.type);
      const expectedAttemptEvents: JournalEventType[] = [
        "checker_prepared",
        "checker_prepared",
        "checker_progress",
        "checker_started",
        "checker_no_output_repair_requested",
        "checker_no_output_repair_requested",
        "checker_no_output_repair_requested",
        "checker_no_output",
      ];
      expect(b1Events).toEqual(expectedAttemptEvents);
      expect(b2Events).toEqual(expectedAttemptEvents);
      const b1StartSeq = entries.find((e) => e.transitionId === bCid1 && e.type === "checker_started")!.seq;
      const b1NoOutSeq = entries.find((e) => e.transitionId === bCid1 && e.type === "checker_no_output")!.seq;
      const b1RepairSeq = entries.find(
        (e) => e.transitionId === bCid1 && e.type === "checker_no_output_repair_requested",
      )!.seq;
      const b2StartSeq = entries.find((e) => e.transitionId === bCid2 && e.type === "checker_started")!.seq;
      const b2RepairSeq = entries.find(
        (e) => e.transitionId === bCid2 && e.type === "checker_no_output_repair_requested",
      )!.seq;
      const b2NoOutSeq = entries.find((e) => e.transitionId === bCid2 && e.type === "checker_no_output")!.seq;
      expect(b1StartSeq).toBeLessThan(b1RepairSeq);
      expect(b1RepairSeq).toBeLessThan(b1NoOutSeq);
      expect(b1NoOutSeq).toBeLessThan(b2StartSeq);
      expect(b2StartSeq).toBeLessThan(b2RepairSeq);
      expect(b2RepairSeq).toBeLessThan(b2NoOutSeq);

      // Bare runPipeline resume authorizes fresh cycle (:resumed-1) and completes end-to-end to MERGED!
      const resumed = await runPipeline(pipeInit.runId, commonOpts);
      expect(resumed.status).toBe("completed");
      expect(resumed.stopResumptions.map((r) => r.stopReason)).toEqual(["checker_no_output"]);
      expect(resumed.checkers[`${bCid1}:resumed-1`]?.status).toBe("completed");
      expect(resumed.checkers[`${bCid1}:resumed-1`]?.cleanedUp).toBe(true);
      expect(mergeCount).toBe(1);
      // Failed attempt projects remain preserved for post-mortem inspection even after resumed success!
      expect(pipeFake.projects.has(recB1.projectId!)).toBe(true);
      expect(pipeFake.projects.has(recB2.projectId!)).toBe(true);
    } finally {
      pipeFake.stop();
    }
  });

  test("Fix I (Item 5): keytool.py exit 3 (DISAGREEMENTS) at grade routes through 1 isolated author repair -> exact --seed replay -> third-family arbiter -> --resolutions replay, and ambiguous stops resumably with --answer", async () => {
    const lock = loadLockFile().lock;
    const caseDir = join(tmpDir, "fix-i-grade-exit3");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-i-grade"], repoDir);
    const runnerScript = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 'small' if c['input']['x'] < 5 else 'A_REPAIRED_VAL'} for c in cases]}))",
    ].join("\n");
    const headSha = commitFile(repoDir, "runner.py", `${runnerScript}\n`, "add runner shim");
    const mergeSha = "e".repeat(40);

    // Fake keytool.py: executes real oracle_a & oracle_b on a grade-time drawn input (x=99, unseen during Phase 4b!).
    // Returns exit 3 with exact DISAGREEMENTS JSON when they disagree and --resolutions doesn't cover the ID;
    // returns exit 0 accepted JSON once oracles agree or --resolutions covers it.
    const fakeKeytoolPath = join(caseDir, "fake_keytool.py");
    const keytoolLogPath = join(caseDir, "keytool_invocations.jsonl");
    const fakeKeytoolSrc = [
      "import hashlib, json, shlex, subprocess, sys",
      "args = sys.argv[1:]",
      "def get_one(flag):",
      "    return args[args.index(flag) + 1] if flag in args else ''",
      "def canon(obj):",
      "    return json.dumps(obj, sort_keys=True, separators=(',', ':'))",
      "def did(ma, mb, layer, inp_c, ra, ea, rb, eb):",
      "    p = [ma, mb, layer, inp_c, ra, canon(ea), rb, canon(eb)]",
      "    return 'D-' + hashlib.sha256(canon(p).encode()).hexdigest()[:10]",
      "oa = get_one('--oracle-a')",
      "ob = get_one('--oracle-b')",
      "ma = get_one('--model-a')",
      "mb = get_one('--model-b')",
      "sha = get_one('--commit-sha')",
      "seed = get_one('--seed') or 'seed-grade-42'",
      "res_path = get_one('--resolutions')",
      "attempt = int(get_one('--attempt') or '1')",
      "resolutions = json.loads(open(res_path).read()) if res_path else {}",
      "cases = [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 99}}]",
      "def run_o(cmd):",
      "    p = subprocess.run(shlex.split(cmd), input=json.dumps({'cases': cases}), text=True, capture_output=True)",
      "    assert p.returncode == 0, p.stderr",
      "    return [r['value'] for r in json.loads(p.stdout)['results']]",
      "va = run_o(oa)[0]",
      "vb = run_o(ob)[0]",
      "d_id = did(ma, mb, 'unit', canon(cases[0]['input']), 'R1', va, 'R1', vb)",
      "if va != vb and d_id not in resolutions:",
      "    rep = {",
      "        'status': 'DISAGREEMENTS',",
      "        'mode': 'two_family_oracle',",
      "        'attempt': attempt,",
      "        'commit_sha': sha,",
      "        'draw_seed': seed,",
      "        'inputs_sha256': 'a' * 64,",
      "        'model_a': ma, 'family_a': 'openai',",
      "        'model_b': mb, 'family_b': 'anthropic',",
      "        'agreed_count': 0, 'total_count': 1,",
      "        'disagreements': [{'id': d_id, 'layer': 'unit', 'rule_a': 'R1', 'rule_b': 'R1', 'input': {'x': 99}, 'expected_a': va, 'expected_b': vb}],",
      "    }",
      "    print(json.dumps(rep))",
      "    with open(" + JSON.stringify(keytoolLogPath) + ", 'a') as lf:",
      "        lf.write(json.dumps({'exit_code': 3, 'disagreement_id': d_id, 'seed': get_one('--seed'), 'effective_seed': seed, 'resolutions_path': res_path, 'resolutions': resolutions, 'oracle_a': oa, 'oracle_b': ob, 'va': va, 'vb': vb}) + '\\n')",
      "    sys.exit(3)",
      "print(json.dumps({'accepted': True, 'commit_sha': sha, 'inputs_sha256': 'a' * 64, 'key_sha256': 'b' * 64, 'failing_rules': [], 'canary_leaked': False}))",
      "with open(" + JSON.stringify(keytoolLogPath) + ", 'a') as lf:",
      "    lf.write(json.dumps({'exit_code': 0, 'disagreement_id': d_id, 'seed': get_one('--seed'), 'effective_seed': seed, 'resolutions_path': res_path, 'resolutions': resolutions, 'oracle_a': oa, 'oracle_b': ob, 'va': va, 'vb': vb}) + '\\n')",
      "sys.exit(0)",
    ].join("\n");
    writeFileSync(fakeKeytoolPath, `${fakeKeytoolSrc}\n`, "utf8");

    const specOut = {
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
      public_fixtures: [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 1 }) }],
      base_runner: null,
      reason: "Contract.",
    };
    const genSrc = [
      "import argparse, json",
      "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
      "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 2}}]}))",
    ].join("\n");
    // Agree on x<50 (Phase 4b), disagree on x=99 (grade time!)
    const oracleA = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 'small' if c['input']['x'] < 5 else 'A_GRADE_VAL'} for c in cases]}))",
    ].join("\n");
    const oracleB = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 'small' if c['input']['x'] < 5 else 'B_GRADE_VAL'} for c in cases]}))",
    ].join("\n");
    // Repaired oracle A emits a distinct value on x=99 so post-repair disagreement ID differs from initialDid!
    const repairedOracleA = [
      "# grade-repaired-a",
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 'small' if c['input']['x'] < 5 else 'A_REPAIRED_VAL'} for c in cases]}))",
    ].join("\n");
    const repairedOracleB = `# grade-repaired-b\n${oracleB}`;

    const initialDid = computeOracleDisagreementId({
      modelA: lock.roles.key_writer_a.model,
      modelB: lock.roles.key_writer_b.model,
      layer: "unit",
      input: { x: 99 },
      ruleA: "R1",
      expectedA: "A_GRADE_VAL",
      ruleB: "R1",
      expectedB: "B_GRADE_VAL",
    });
    const repairedDid = computeOracleDisagreementId({
      modelA: lock.roles.key_writer_a.model,
      modelB: lock.roles.key_writer_b.model,
      layer: "unit",
      input: { x: 99 },
      ruleA: "R1",
      expectedA: "A_REPAIRED_VAL",
      ruleB: "R1",
      expectedB: "B_GRADE_VAL",
    });
    expect(repairedDid).not.toBe(initialDid);

    // Flow: grade exit 3 (initialDid) -> 1 isolated repair (repairedDid) -> exact-seed replay (exit 3) -> arbiter rules ambiguous on repairedDid
    // -> stops cleanly as key_oracle_ambiguous -> owner resumes with --answer -> arbiter rules pick_a on repairedDid on SAME --seed -> replays with --resolutions -> MERGED!
    const stateDir = join(caseDir, "state");
    const repairPromptsA: string[] = [];
    const repairPromptsB: string[] = [];
    const callTimeline: string[] = [];
    let arbiterCallCount = 0;
    let fixRunnerCalls = 0;
    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("arbiter")) {
          arbiterCallCount += 1;
          const invCountNow = existsSync(keytoolLogPath)
            ? readFileSync(keytoolLogPath, "utf8").trim().split("\n").filter(Boolean).length
            : 0;
          callTimeline.push(`arbiter_${arbiterCallCount}:after_keytool_${invCountNow}`);
          // Prove arbitration received the COMPLETED post-repair replay's distinct disagreement ID (NOT initialDid)!
          expect(msg).toContain(repairedDid);
          expect(msg).toContain("A_REPAIRED_VAL");
          expect(msg).not.toContain(initialDid);
          if (arbiterCallCount === 1) {
            return {
              rulings: [{ id: repairedDid, choice: "ambiguous", reason: "Need owner ruling for x=99." }],
              summary: "Ambiguous at x=99.",
            };
          }
          expect(msg).toContain("Owner Clarification (Authoritative)");
          expect(msg).toContain("Use A_REPAIRED_VAL for x >= 5");
          return {
            rulings: [{ id: repairedDid, choice: "pick_a", reason: "Owner clarified A_REPAIRED_VAL." }],
            summary: "Resolved to A per owner.",
          };
        }
        if (msg.includes("Independent Oracle Cross-Check Repair")) {
          if (title.includes("key_writer_a")) {
            repairPromptsA.push(msg);
            return { language: "python3", oracle_source: repairedOracleA, input_gen_source: genSrc, reason: "A stands" };
          }
          repairPromptsB.push(msg);
          return { language: "python3", oracle_source: repairedOracleB, input_gen_source: genSrc, reason: "B stands" };
        }
        if (msg.includes("Phase 4b: Executable Oracle")) {
          if (title.includes("key_writer_a")) {
            return { language: "python3", oracle_source: oracleA, input_gen_source: genSrc, reason: "init A" };
          }
          return { language: "python3", oracle_source: oracleB, input_gen_source: genSrc, reason: "init B" };
        }
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return specOut;
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    const fakeGhPath = join(caseDir, "fake-gh.py");
    writeFileSync(
      fakeGhPath,
      [
        "#!/usr/bin/env python3",
        "import json, sys",
        `print(json.dumps({"number": 1, "baseRefName": "main", "baseRefOid": ${JSON.stringify(baseSha)}, "headRefOid": ${JSON.stringify(headSha)}, "headRefName": "feat/fix-i-grade"}))`,
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    chmodSync(fakeGhPath, 0o700);
    const fakeGateEnv = { ...process.env, TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath, TSTACK_GH: fakeGhPath };
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Classify x.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-fix-i-grade",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const prClient = new FakePrClient();
      const commonOpts = {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        env: fakeGateEnv,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: mergeSha, method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({
          headSha,
          branch: "feat/fix-i-grade",
          baseBranch: "main",
          gradeRunner: { runtime: "python3" as const, entry: "runner.py", argv: ["runner.py"] },
        }),
        fixRunner: () => {
          fixRunnerCalls += 1;
          throw new Error("must not dispatch builder fix when resuming key_oracle_ambiguous");
        },
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "proof ok" }),
        gateRecorder: new ShellGateRecorder({
          gatePath: REAL_GATE_PATH,
          env: fakeGateEnv,
        }),
        integrityScanner: () => ({ flags: [] }),
        oracleCrossCheckSeeds: 1,
      };

      const stopped = await runPipeline(init.runId, commonOpts);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("key_oracle_ambiguous");
      expect(stopped.runStopped?.stage).toBe("grade");
      expect(stopped.runStopped?.drawSeed).toBe("seed-grade-42");
      expect(stopped.runStopped?.disagreementIds).toEqual([repairedDid]);
      expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);
      // Verify strict author isolation on grade-time repair AND exact-seed replay after repair BEFORE arbitration!
      expect(repairPromptsA.length).toBe(1);
      expect(repairPromptsB.length).toBe(1);
      expect(repairPromptsA[0]).toContain("A_GRADE_VAL");
      expect(repairPromptsA[0]).not.toContain("B_GRADE_VAL");
      expect(repairPromptsB[0]).toContain("B_GRADE_VAL");
      expect(repairPromptsB[0]).not.toContain("A_GRADE_VAL");
      expect(stopped.pinnedGradeDraws?.[`${headSha}:1`]).toBe("seed-grade-42");

      type LoggedKeytoolCall = {
        exit_code: number;
        disagreement_id: string;
        seed: string;
        resolutions_path: string;
        resolutions: Record<string, string>;
        oracle_a: string;
        oracle_b: string;
      };
      const oraclesDir = join(init.runPaths.runDir, "oracles");
      const lockedOracleAPath = join(oraclesDir, "oracle_a.py");
      const lockedOracleBPath = join(oraclesDir, "oracle_b.py");
      const repairAPath0 = join(oraclesDir, `oracle_a.grade-repair-${headSha.slice(0, 12)}-a1.py`);
      const repairBPath0 = join(oraclesDir, `oracle_b.grade-repair-${headSha.slice(0, 12)}-a1.py`);
      const repairAPathR1 = join(oraclesDir, `oracle_a.grade-repair-${headSha.slice(0, 12)}-a1-r1.py`);
      const repairBPathR1 = join(oraclesDir, `oracle_b.grade-repair-${headSha.slice(0, 12)}-a1-r1.py`);

      const preResumeInvocations = readFileSync(keytoolLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as LoggedKeytoolCall);
      expect(preResumeInvocations.length).toBe(2);
      expect(preResumeInvocations[0]!.exit_code).toBe(3);
      expect(preResumeInvocations[0]!.disagreement_id).toBe(initialDid);
      expect(preResumeInvocations[0]!.seed).toBe("");
      expect(preResumeInvocations[0]!.oracle_a).toBe(`python3 ${lockedOracleAPath}`);
      expect(preResumeInvocations[0]!.oracle_b).toBe(`python3 ${lockedOracleBPath}`);
      expect(preResumeInvocations[1]!.exit_code).toBe(3);
      expect(preResumeInvocations[1]!.disagreement_id).toBe(repairedDid);
      expect(preResumeInvocations[1]!.seed).toBe("seed-grade-42");
      expect(preResumeInvocations[1]!.resolutions).toEqual({});
      expect(preResumeInvocations[1]!.oracle_a).toBe(`python3 ${repairAPath0}`);
      expect(preResumeInvocations[1]!.oracle_b).toBe(`python3 ${repairBPath0}`);
      // Arbiter 1 ran strictly AFTER the post-repair exact-seed replay (keytool call #2)!
      expect(callTimeline).toEqual(["arbiter_1:after_keytool_2"]);
      // Verify original locked oracle_a.py / oracle_b.py were NOT overwritten in place while separate grade-repair paths hold repaired source!
      expect(readFileSync(lockedOracleAPath, "utf8")).toBe(oracleA);
      expect(readFileSync(lockedOracleBPath, "utf8")).toBe(oracleB);
      expect(readFileSync(repairAPath0, "utf8")).toBe(repairedOracleA);
      expect(readFileSync(repairBPath0, "utf8")).toBe(repairedOracleB);

      // Simulate detached resume: prepareDetachedResume consumes the stop BEFORE runPipeline starts -> pinnedGradeDraws MUST preserve seed-grade-42!
      const detached = prepareDetachedResume(init.runId, stateDir, {
        answer: "Use A_REPAIRED_VAL for x >= 5.",
      });
      expect(detached.ready).toBe(true);
      expect(detached.state.status).toBe("running");
      expect(detached.state.pinnedGradeDraws?.[`${headSha}:1`]).toBe("seed-grade-42");

      // Resume worker -> resolves to pick_a on SAME draw seed -> replays with --resolutions -> completes to MERGED!
      const done = await runPipeline(init.runId, commonOpts);
      expect(done.status).toBe("completed");
      expect(done.merge?.mergeCommitSha).toBe(mergeSha);
      expect(fixRunnerCalls).toBe(0);
      expect(done.oracleDisagreementResolutions).toEqual({ [repairedDid]: "A" });
      expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);

      const invocations = readFileSync(keytoolLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as LoggedKeytoolCall);
      // Exact 6-call sequence with verified oracle paths, exit codes, disagreement IDs, and arbiter positions:
      // [0] initial locked exit 3 (initialDid) -> repair -> [1] repaired replay exit 3 (repairedDid) -> arbiter_1 -> detached resume ->
      // [2] resumed pinned-seed exit 3 (initialDid) -> repair -> [3] repaired replay exit 3 (repairedDid) -> arbiter_2 ->
      // [4] post-arbiter repaired+resolutions pass (exit 0) -> [5] real ShellGateRecorder -> real gate pass (exit 0)!
      expect(invocations.length).toBe(6);
      expect(callTimeline).toEqual(["arbiter_1:after_keytool_2", "arbiter_2:after_keytool_4"]);
      expect(invocations[2]!.exit_code).toBe(3);
      expect(invocations[2]!.disagreement_id).toBe(initialDid);
      expect(invocations[2]!.seed).toBe("seed-grade-42");
      expect(invocations[2]!.oracle_a).toBe(`python3 ${lockedOracleAPath}`);
      expect(invocations[2]!.oracle_b).toBe(`python3 ${lockedOracleBPath}`);
      expect(invocations[3]!.exit_code).toBe(3);
      expect(invocations[3]!.disagreement_id).toBe(repairedDid);
      expect(invocations[3]!.seed).toBe("seed-grade-42");
      expect(invocations[3]!.oracle_a).toBe(`python3 ${repairAPathR1}`);
      expect(invocations[3]!.oracle_b).toBe(`python3 ${repairBPathR1}`);
      expect(invocations[4]!.exit_code).toBe(0);
      expect(invocations[4]!.seed).toBe("seed-grade-42");
      expect(invocations[4]!.oracle_a).toBe(`python3 ${repairAPathR1}`);
      expect(invocations[4]!.oracle_b).toBe(`python3 ${repairBPathR1}`);
      expect(invocations[4]!.resolutions).toEqual({ [repairedDid]: "A" });
      // Real ShellGateRecorder -> real skills/full-send/scripts/gate passed exact post-repair oracles, --seed, and --resolutions!
      const gateCall = invocations[5]!;
      expect(gateCall.exit_code).toBe(0);
      expect(gateCall.seed).toBe("seed-grade-42");
      expect(gateCall.oracle_a).toBe(`python3 ${repairAPathR1}`);
      expect(gateCall.oracle_b).toBe(`python3 ${repairBPathR1}`);
      expect(gateCall.resolutions).toEqual({ [repairedDid]: "A" });
      expect(done.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);

      // Sol R2 F1 & R3 #1: Legacy `--grade-mode grade` MUST reject `--resolutions` and `--seed` immediately (including empty values)!
      for (const badResVal of ["missing-res.json", ""]) {
        const badResGate = Bun.spawnSync(
          ["python3", REAL_GATE_PATH, "record", "answer-key", "--key", "missing.json", "--runner", "true", "--resolutions", badResVal],
          { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
        );
        expect(badResGate.exitCode).not.toBe(0);
        expect(badResGate.stderr.toString("utf8")).toContain("--resolutions is only valid with --grade-mode oracle-grade");
      }
      for (const badSeedVal of ["s1", ""]) {
        const badSeedGate = Bun.spawnSync(
          ["python3", REAL_GATE_PATH, "record", "answer-key", "--key", "missing.json", "--runner", "true", "--seed", badSeedVal],
          { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
        );
        expect(badSeedGate.exitCode).not.toBe(0);
        expect(badSeedGate.stderr.toString("utf8")).toContain("--seed is only valid with --grade-mode oracle-grade or old-code-grade");
      }
    } finally {
      fakeT3.stop();
    }
  }, 15_000);

  test("Fix I (Item 1 backstop): unclassified stage error preserves full >5KB log without truncation, never journals run_failed, and resumes cleanly", async () => {
    const caseDir = join(tmpDir, "fix-i-unclassified-backstop");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-i-backstop"], repoDir);
    const headSha = commitFile(repoDir, "README.md", "backstop update\n", "backstop update");
    const mergeSha = "c".repeat(40);
    const stateDir = join(caseDir, "state");

    const hugeTailSentinel = "END_OF_6000_CHAR_UNTRUNCATED_DIAGNOSTIC_TAIL_987654321";
    const hugeErrorMsg = `Unexpected stage crash: ${"X".repeat(5_500)} :: ${hugeTailSentinel}`;
    let failProofOnce = true;

    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs only." };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Update README prose.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-fix-i-backstop",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const prClient = new FakePrClient();
      const commonOpts = {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: mergeSha, method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/fix-i-backstop", baseBranch: "main" }),
        proofRunner: () => {
          if (failProofOnce) {
            failProofOnce = false;
            throw new Error(hugeErrorMsg);
          }
          return { passed: true, commands: ["ok"], summary: "proof ok" };
        },
        integrityScanner: () => ({ flags: [] }),
      };

      const stopped = await runPipeline(init.runId, commonOpts);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("unclassified_stage_error");
      expect(stopped.runStopped?.stage).toBe("proof");
      // ZERO truncation: entire >5.5 KB error + tail sentinel preserved verbatim in journal AND on-disk log!
      expect(stopped.runStopped?.error).toBe(hugeErrorMsg);
      expect(stopped.runStopped?.error?.length).toBeGreaterThan(5_500);
      expect(stopped.runStopped?.logPath).toBeTruthy();
      expect(existsSync(stopped.runStopped!.logPath!)).toBe(true);
      const logContent = readFileSync(stopped.runStopped!.logPath!, "utf8");
      expect(logContent).toContain(`--- message ---\n${hugeErrorMsg}\n`);
      expect(logContent).toContain("stage: proof");
      expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);

      // Bare resume succeeds cleanly and completes to MERGED!
      const resumed = await runPipeline(init.runId, commonOpts);
      expect(resumed.status).toBe("completed");
      expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
      expect(resumed.stopResumptions.map((r) => r.stopReason)).toEqual(["unclassified_stage_error"]);
      expect(parseJournalFile(init.runPaths.journalPath).entries.some((e) => (e.type as string) === "run_failed")).toBe(false);
    } finally {
      fakeT3.stop();
    }
  });

  test("Fix I R2 (Sol F8 & F9): McpClient preserves full >4KB HTTP error body and tampered key_stage_decided in crash window hard-refuses with PipelineInvariantError", async () => {
    // 1. Sol F8: MCP HTTP error body > 4 KB is preserved verbatim without 300-char truncation.
    const hugeTail = "MCP_4KB_HTTP_ERROR_TAIL_SENTINEL_XYZ";
    const hugeHttpBody = `${"E".repeat(4_200)}::${hugeTail}`;
    const errClient = new McpClient({
      mcpUrl: "http://127.0.0.1:1/mcp",
      token: "tok",
      fetchImpl: (async () => new Response(hugeHttpBody, { status: 500 })) as unknown as typeof fetch,
    });
    let mcpErr: unknown;
    try {
      await errClient.initialize();
    } catch (e) {
      mcpErr = e;
    }
    expect(mcpErr).toBeInstanceOf(Error);
    expect((mcpErr as Error).message).toBe(`MCP HTTP 500 on initialize: ${hugeHttpBody}`);

    // 2. Sol F9: Tampered key_stage_decided BEFORE transition_completed(key) (crash window) hard-refuses via PipelineInvariantError (never unclassified_stage_error)!
    const caseDir = join(tmpDir, "fix-i-tampered-key-window");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    const stateDir = join(caseDir, "state");
    const fakeT3 = startFakeT3Server({
      outputHandler: () => ({ status: "no_contract", oracle_command: null, rules: [], reason: "docs" }),
    });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Docs only.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-tamper",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      await expect(
        runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          onCheckpoint: (cp) => {
            if (cp === "after_stage:key") throw new Error("Simulated crash before key completion");
          },
        }),
      ).rejects.toThrow("Simulated crash before key completion");
      // Truncate out transition_completed(key) and tamper key_stage_decided decision -> crash window replay via runKeyStage!
      const rawLines = readFileSync(init.runPaths.journalPath, "utf8").trim().split("\n");
      const tampered = rawLines
        .filter((line) => {
          const e = JSON.parse(line) as { type: string; stage: string };
          return !(e.type === "transition_completed" && e.stage === "key");
        })
        .map((line) => {
          const e = JSON.parse(line) as { type: string; payload: Record<string, unknown> };
          if (e.type === "key_stage_decided") {
            e.payload.decision = "contract_required"; // disagrees with no_contract/no_contract
          }
          return JSON.stringify(e);
        });
      writeFileSync(init.runPaths.journalPath, `${tampered.join("\n")}\n`, "utf8");

      let invariantErr: unknown;
      try {
        await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
        });
      } catch (e) {
        invariantErr = e;
      }
      expect(invariantErr).toBeInstanceOf(PipelineInvariantError);
      expect((invariantErr as Error).message).toContain("disagrees with writer statuses");
      expect(replayJournal(init.runPaths.journalPath).state.runStopped).toBeUndefined();
    } finally {
      fakeT3.stop();
    }
  });

  test("R-P8 wiring: driver and gate pass --request-file <runPaths.requestPath> to keytool.py oracle-grade and gate enforces mode/skip guards", async () => {
    const caseDir = join(tmpDir, "rp8-request-file-wiring");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/rp8-request-file"], repoDir);
    const runnerScript = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x'] * 2} for c in cases]}))",
    ].join("\n");
    const headSha = commitFile(repoDir, "runner.py", `${runnerScript}\n`, "add runner");
    const mergeSha = "d".repeat(40);
    const stateDir = join(caseDir, "state");

    const keytoolLogPath = join(caseDir, "keytool_req_calls.jsonl");
    const fakeKeytoolPath = join(caseDir, "fake_keytool_req.py");
    const fakeKeytoolSrc = [
      "import json, sys",
      "args = sys.argv[1:]",
      "def get_one(flag):",
      "    return args[args.index(flag) + 1] if flag in args else ''",
      "req_file = get_one('--request-file')",
      "sha = get_one('--commit-sha')",
      "with open(" + JSON.stringify(keytoolLogPath) + ", 'a') as lf:",
      "    lf.write(json.dumps({'subcommand': args[0] if args else '', 'request_file': req_file}) + '\\n')",
      "print(json.dumps({'accepted': True, 'commit_sha': sha, 'inputs_sha256': 'a' * 64, 'key_sha256': 'b' * 64, 'draw_seed': 'seed-rp8', 'failing_rules': [], 'canary_leaked': False}))",
    ].join("\n");
    writeFileSync(fakeKeytoolPath, `${fakeKeytoolSrc}\n`, "utf8");

    const fakeGhPath = join(caseDir, "fake-gh.py");
    writeFileSync(
      fakeGhPath,
      [
        "#!/usr/bin/env python3",
        "import json",
        `print(json.dumps({"number": 1, "baseRefName": "main", "baseRefOid": ${JSON.stringify(baseSha)}, "headRefOid": ${JSON.stringify(headSha)}, "headRefName": "feat/rp8-request-file"}))`,
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    chmodSync(fakeGhPath, 0o700);
    const fakeGateEnv = { ...process.env, TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath, TSTACK_GH: fakeGhPath };

    const specOut = {
      status: "contract" as const,
      oracle_command: null,
      grade_mode: "oracle-grade" as const,
      entry_point: {
        kind: "function" as const,
        name: "double_x",
        signature: "double_x(x: int) -> int",
        input_schema: '{"x": int}',
        output_schema: "int",
      },
      rules: ["R1"],
      public_fixtures: [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 2 }) }],
      base_runner: null,
      reason: "Contract.",
    };
    const genSrc = [
      "import argparse, json",
      "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
      "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 3}}]}))",
    ].join("\n");
    const oracleSrc = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x'] * 2} for c in cases]}))",
    ].join("\n");
    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (msg.includes("Phase 4b: Executable Oracle")) {
          return { language: "python3", oracle_source: oracleSrc, input_gen_source: genSrc, reason: "oracle" };
        }
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return specOut;
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    try {
      const requestBody = "Double integer x cleanly.\n";
      const init = initializeRun({
        requestBytes: Buffer.from(requestBody, "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-rp8",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const done = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        env: fakeGateEnv,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: mergeSha, method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({
          headSha,
          branch: "feat/rp8-request-file",
          baseBranch: "main",
          gradeRunner: { runtime: "python3" as const, entry: "runner.py", argv: ["runner.py"] },
        }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "proof ok" }),
        gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: fakeGateEnv }),
        integrityScanner: () => ({ flags: [] }),
        oracleCrossCheckSeeds: 1,
      });
      expect(done.status).toBe("completed");
      expect(done.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);

      const calls = readFileSync(keytoolLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { subcommand: string; request_file: string });
      // Call 0 = KeytoolGrader.grade, Call 1 = ShellGateRecorder -> real gate -> keytool.py oracle-grade
      expect(calls).toEqual([
        { subcommand: "oracle-grade", request_file: init.runPaths.requestPath },
        { subcommand: "oracle-grade", request_file: init.runPaths.requestPath },
      ]);
      expect(readFileSync(calls[0]!.request_file, "utf8")).toBe(requestBody);

      // Gate guards: reject --request-file in legacy grade mode (non-empty and empty), empty value in oracle-grade mode,
      // and alongside --skip-reason (including explicitly empty --skip-reason "") with exact exit code 2 and exact stderr.
      for (const badReqVal of [init.runPaths.requestPath, ""]) {
        const legacyRes = Bun.spawnSync(
          ["python3", REAL_GATE_PATH, "record", "answer-key", "--key", "missing.json", "--runner", "true", "--request-file", badReqVal],
          { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
        );
        expect(legacyRes.exitCode).toBe(2);
        expect(legacyRes.stderr.toString("utf8").trim()).toBe("gate: --request-file is only valid with --grade-mode oracle-grade");
      }
      const emptyOracleModeRes = Bun.spawnSync(
        ["python3", REAL_GATE_PATH, "record", "answer-key", "--grade-mode", "oracle-grade", "--request-file", ""],
        { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(emptyOracleModeRes.exitCode).toBe(2);
      expect(emptyOracleModeRes.stderr.toString("utf8").trim()).toBe("gate: --request-file must be non-empty");
      for (const skipVal of ["no contract", ""]) {
        const skipConflictRes = Bun.spawnSync(
          ["python3", REAL_GATE_PATH, "record", "answer-key", "--skip-reason", skipVal, "--request-file", ""],
          { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
        );
        expect(skipConflictRes.exitCode).toBe(2);
        expect(skipConflictRes.stderr.toString("utf8").trim()).toBe("gate: pass either --skip-reason or grading flags, not both");
      }
    } finally {
      fakeT3.stop();
    }
  });

  test("Batch PR 2 (Group 1b): driver writes shared-brief.md (0600) and forwards --shared-file alongside --request-file through grader and gate, with gate mode/empty/skip guards", async () => {
    const caseDir = join(tmpDir, "batch2-shared-file-wiring");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/batch2-shared-file"], repoDir);
    const runnerScript = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x'] + 1} for c in cases]}))",
    ].join("\n");
    const headSha = commitFile(repoDir, "runner.py", `${runnerScript}\n`, "add runner");
    const mergeSha = "e".repeat(40);
    const stateDir = join(caseDir, "state");

    const keytoolLogPath = join(caseDir, "keytool_shared_calls.jsonl");
    const fakeKeytoolPath = join(caseDir, "fake_keytool_shared.py");
    const fakeKeytoolSrc = [
      "import json, sys",
      "args = sys.argv[1:]",
      "def get_one(flag):",
      "    return args[args.index(flag) + 1] if flag in args else ''",
      "def get_all(flag):",
      "    return [args[i + 1] for i, a in enumerate(args) if a == flag and i + 1 < len(args)]",
      "req_file = get_one('--request-file')",
      "shared_files = get_all('--shared-file')",
      "sha = get_one('--commit-sha')",
      "with open(" + JSON.stringify(keytoolLogPath) + ", 'a') as lf:",
      "    lf.write(json.dumps({'subcommand': args[0] if args else '', 'request_file': req_file, 'shared_files': shared_files}) + '\\n')",
      "print(json.dumps({'accepted': True, 'commit_sha': sha, 'inputs_sha256': 'a' * 64, 'key_sha256': 'b' * 64, 'draw_seed': 'seed-shared', 'failing_rules': [], 'canary_leaked': False}))",
    ].join("\n");
    writeFileSync(fakeKeytoolPath, `${fakeKeytoolSrc}\n`, "utf8");

    const fakeGhPath = join(caseDir, "fake-gh.py");
    writeFileSync(
      fakeGhPath,
      [
        "#!/usr/bin/env python3",
        "import json",
        `print(json.dumps({"number": 2, "baseRefName": "main", "baseRefOid": ${JSON.stringify(baseSha)}, "headRefOid": ${JSON.stringify(headSha)}, "headRefName": "feat/batch2-shared-file"}))`,
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    chmodSync(fakeGhPath, 0o700);
    const fakeGateEnv = { ...process.env, TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath, TSTACK_GH: fakeGhPath };

    const specOut = {
      status: "contract" as const,
      oracle_command: null,
      grade_mode: "oracle-grade" as const,
      entry_point: {
        kind: "function" as const,
        name: "inc_x",
        signature: "inc_x(x: int) -> int",
        input_schema: '{"x": int}',
        output_schema: "int",
      },
      rules: ["R1"],
      public_fixtures: [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 4 }) }],
      base_runner: null,
      reason: "Contract.",
    };
    const genSrc = [
      "import argparse, json",
      "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
      "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 5}}]}))",
    ].join("\n");
    const oracleSrc = [
      "import json, sys",
      "cases = json.loads(sys.stdin.read())['cases']",
      "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x'] + 1} for c in cases]}))",
    ].join("\n");
    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (msg.includes("Phase 4b: Executable Oracle")) {
          return { language: "python3", oracle_source: oracleSrc, input_gen_source: genSrc, reason: "oracle" };
        }
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return specOut;
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });

    try {
      const requestBody = "Increment integer x by one.\n";
      const init = initializeRun({
        requestBytes: Buffer.from(requestBody, "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-shared-file",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const done = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        env: fakeGateEnv,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: mergeSha, method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({
          headSha,
          branch: "feat/batch2-shared-file",
          baseBranch: "main",
          gradeRunner: { runtime: "python3" as const, entry: "runner.py", argv: ["runner.py"] },
        }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "proof ok" }),
        gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: fakeGateEnv }),
        integrityScanner: () => ({ flags: [] }),
        oracleCrossCheckSeeds: 1,
      });
      expect(done.status).toBe("completed");

      const expectedSharedBriefPath = join(init.runPaths.runDir, "shared-brief.md");
      expect(existsSync(expectedSharedBriefPath)).toBe(true);
      expect(getFileModeOctal(expectedSharedBriefPath)).toBe(0o600);
      const sharedBriefText = readFileSync(expectedSharedBriefPath, "utf8");
      const expectedSharedBriefText = [
        "### Shared Locked Contract & Runner Protocol",
        "",
        "- Grade mode: `oracle-grade`",
        "- Entry point (function): `inc_x` — `inc_x(x: int) -> int`",
        '- Input schema: {"x": int}',
        "- Output schema: int",
        "- Locked rules: R1",
        '- Runner protocol stdin: `{"cases": [{"layer": "...", "input": { ... }}]}`',
        '- Runner protocol stdout: `{"status": "ok", "results": [{"ok": true, "value": ...}]}`',
        "",
        "Reference runner JSON I/O envelope (stdin -> stdout):",
        "```python",
        "payload = json.load(sys.stdin)",
        "out_results = []",
        'for case in payload["cases"]:',
        '    value = evaluate_case(case["input"])',
        '    out_results.append({"ok": True, "value": value})',
        'json.dump({"status": "ok", "results": out_results}, sys.stdout)',
        'sys.stdout.write("\\n")',
        "```",
        "```ts",
        'const payload = JSON.parse(readFileSync(0, "utf8"));',
        "const out_results = payload.cases.map((c: { input: unknown }) => ({ ok: true, value: evaluateCase(c.input) }));",
        'console.log(JSON.stringify({ status: "ok", results: out_results }));',
        "```",
        "- Shared public smoke fixtures:",
        "```json",
        JSON.stringify([{ layer: "unit", rule: "R1", input: { x: 4 } }], null, 2),
        "```",
        "",
      ].join("\n");
      expect(sharedBriefText).toBe(expectedSharedBriefText);

      // Executing the Python reference block inside shared-brief.md must emit strictly ONE valid JSON document.
      const pyMatch = sharedBriefText.match(/```python\n([\s\S]*?)\n```/u);
      expect(pyMatch?.[1]).toBeDefined();
      const pyExec = Bun.spawnSync(
        ["python3", "-c", `import json, sys\ndef evaluate_case(inp): return inp["x"] + 1\n${pyMatch![1]}`],
        {
          stdin: Buffer.from(JSON.stringify({ cases: [{ layer: "unit", input: { x: 4 } }] }), "utf8"),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(pyExec.exitCode).toBe(0);
      expect(JSON.parse(pyExec.stdout.toString("utf8"))).toEqual({
        status: "ok",
        results: [{ ok: true, value: 5 }],
      });

      const calls = readFileSync(keytoolLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { subcommand: string; request_file: string; shared_files: string[] });
      expect(calls).toEqual([
        { subcommand: "oracle-grade", request_file: init.runPaths.requestPath, shared_files: [expectedSharedBriefPath] },
        { subcommand: "oracle-grade", request_file: init.runPaths.requestPath, shared_files: [expectedSharedBriefPath] },
      ]);

      // Gate guards for --shared-file: reject in legacy grade mode, reject empty/whitespace values (even on 2nd flag),
      // and reject alongside --skip-reason (including explicitly empty --skip-reason "").
      for (const badVal of [expectedSharedBriefPath, ""]) {
        const legacyRes = Bun.spawnSync(
          ["python3", REAL_GATE_PATH, "record", "answer-key", "--key", "missing.json", "--runner", "true", "--shared-file", badVal],
          { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
        );
        expect(legacyRes.exitCode).toBe(2);
        expect(legacyRes.stderr.toString("utf8").trim()).toBe("gate: --shared-file is only valid with --grade-mode oracle-grade");
      }
      for (const badEmpty of ["", "   "]) {
        const emptyRes = Bun.spawnSync(
          [
            "python3",
            REAL_GATE_PATH,
            "record",
            "answer-key",
            "--grade-mode",
            "oracle-grade",
            "--shared-file",
            expectedSharedBriefPath,
            "--shared-file",
            badEmpty,
          ],
          { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
        );
        expect(emptyRes.exitCode).toBe(2);
        expect(emptyRes.stderr.toString("utf8").trim()).toBe("gate: --shared-file must be non-empty");
      }
      for (const skipVal of ["no contract", ""]) {
        const skipConflictRes = Bun.spawnSync(
          ["python3", REAL_GATE_PATH, "record", "answer-key", "--skip-reason", skipVal, "--shared-file", expectedSharedBriefPath],
          { cwd: repoDir, env: fakeGateEnv, stdout: "pipe", stderr: "pipe" },
        );
        expect(skipConflictRes.exitCode).toBe(2);
        expect(skipConflictRes.stderr.toString("utf8").trim()).toBe("gate: pass either --skip-reason or grading flags, not both");
      }
    } finally {
      fakeT3.stop();
    }
  });

  test("Batch PR 2 (Group 1b legacy resume): both pre-build upgrade and post-build missing-brief fallback omit the newer reference protocol snippet", async () => {
    const expectedLegacyBriefText = [
      "### Shared Locked Contract & Runner Protocol",
      "",
      "- Grade mode: `oracle-grade`",
      "- Entry point (function): `inc_x` — `inc_x(x: int) -> int`",
      '- Input schema: {"x": int}',
      "- Output schema: int",
      "- Locked rules: R1",
      '- Runner protocol stdin: `{"cases": [{"layer": "...", "input": { ... }}]}`',
      '- Runner protocol stdout: `{"status": "ok", "results": [{"ok": true, "value": ...}]}`',
      "- Shared public smoke fixtures:",
      "```json",
      JSON.stringify([{ layer: "unit", rule: "R1", input: { x: 4 } }], null, 2),
      "```",
      "",
    ].join("\n");

    for (const scenario of ["pre-build-upgrade", "post-build-missing-brief"] as const) {
      const caseDir = join(tmpDir, `batch2-legacy-shared-brief-${scenario}`);
      const repoDir = join(caseDir, "repo");
      const baseSha = initGitRepo(repoDir);
      runGit(["checkout", "-b", `feat/batch2-legacy-${scenario}`], repoDir);
      const runnerScript = [
        "import json, sys",
        "cases = json.loads(sys.stdin.read())['cases']",
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x'] + 1} for c in cases]}))",
      ].join("\n");
      const headSha = commitFile(repoDir, "runner.py", `${runnerScript}\n`, "add runner");
      const stateDir = join(caseDir, "state");
      const fakeKeytoolPath = join(caseDir, "fake_keytool_legacy.py");
      writeFileSync(
        fakeKeytoolPath,
        [
          "import json, sys",
          "args = sys.argv[1:]",
          "sha = args[args.index('--commit-sha') + 1]",
          "print(json.dumps({'accepted': True, 'commit_sha': sha, 'inputs_sha256': 'a' * 64, 'key_sha256': 'b' * 64, 'draw_seed': 'seed-leg', 'failing_rules': [], 'canary_leaked': False}))",
        ].join("\n") + "\n",
        "utf8",
      );
      const specOut = {
        status: "contract" as const,
        oracle_command: null,
        grade_mode: "oracle-grade" as const,
        entry_point: {
          kind: "function" as const,
          name: "inc_x",
          signature: "inc_x(x: int) -> int",
          input_schema: '{"x": int}',
          output_schema: "int",
        },
        rules: ["R1"],
        public_fixtures: [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 4 }) }],
        base_runner: null,
        reason: "Contract.",
      };
      const genSrc = [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        "print(json.dumps({'cases': [{'layer': 'unit', 'rule': 'R1', 'input': {'x': 5}}]}))",
      ].join("\n");
      const oracleSrc = [
        "import json, sys",
        "cases = json.loads(sys.stdin.read())['cases']",
        "print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': c['input']['x'] + 1} for c in cases]}))",
      ].join("\n");
      const fakeT3 = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return { language: "python3", oracle_source: oracleSrc, input_gen_source: genSrc, reason: "oracle" };
          }
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return specOut;
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
        },
      });
      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Increment integer x by one.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          projectId: `proj-legacy-shared-${scenario}`,
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          mode: "full",
        });
        const sharedBriefPath = join(init.runPaths.runDir, "shared-brief.md");
        const done = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          env: { ...process.env, TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath },
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          mergeRunner: {
            mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
          },
          pushBranch: () => undefined,
          buildRunner: () => {
            if (scenario === "post-build-missing-brief") {
              // Simulate a legacy run whose build ran before Batch PR 2 and therefore has no shared-brief.md on disk at grade time.
              rmSync(sharedBriefPath, { force: true });
            }
            return {
              headSha,
              branch: `feat/batch2-legacy-${scenario}`,
              baseBranch: "main",
              gradeRunner: { runtime: "python3" as const, entry: "runner.py", argv: ["runner.py"] },
            };
          },
          onCheckpoint: (point) => {
            if (scenario === "pre-build-upgrade" && point === "before_stage:build") {
              // Strip the newer snippet from recorded Phase 4b oracle briefs to simulate upgrading between key and build.
              const briefsDir = join(init.runPaths.runDir, "briefs");
              for (const name of ["key-writer-a-oracle-", "key-writer-b-oracle-"]) {
                const p = join(briefsDir, `${name}${baseSha.slice(0, 12)}.md`);
                if (existsSync(p)) {
                  const stripped = readFileSync(p, "utf8").split("Reference runner JSON I/O envelope")[0]!;
                  writeFileSync(p, stripped, { mode: 0o600 });
                }
              }
            }
          },
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "proof ok" }),
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          integrityScanner: () => ({ flags: [] }),
          oracleCrossCheckSeeds: 1,
        });
        expect(done.status).toBe("completed");
        expect(existsSync(sharedBriefPath)).toBe(true);
        expect(getFileModeOctal(sharedBriefPath)).toBe(0o600);
        expect(readFileSync(sharedBriefPath, "utf8")).toBe(expectedLegacyBriefText);
      } finally {
        fakeT3.stop();
      }
    }
  });

  test("Batch PR 2 (Group 2 / R-P10): full-mode builder launches with runtimeMode full-access, and stalled_on_approval backstop journals pending request details on run_stopped", async () => {
    const caseDir = join(tmpDir, "batch2-rp10-full-access");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/rp10-full-access"], repoDir);
    const buildSha = commitFile(repoDir, "app.ts", "export const v = 42;\n", "build");

    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple change." };
        }
        if (title.includes("fullsend-build-")) {
          return { head_sha: buildSha, branch: "feat/rp10-full-access", claims: ["Updated v"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: buildSha, findings: [] };
        }
        return { status: "ready" };
      },
    });
    const issueFiler = new InMemoryIssueFiler();
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr() {
        return {
          merged: true,
          mergeCommitSha: "f".repeat(40),
          method: "merge",
          alreadyMerged: false,
        };
      },
    };

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Set v to 42.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-rp10",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      // Let the two key writers complete, then stall the builder thread with a pending approval activity item.
      fakeT3.injectFault("t3_thread_wait", { kind: "on_call", remaining: 2, handler: () => undefined });
      fakeT3.injectFault("t3_thread_wait", {
        kind: "stalled_on_approval",
        pendingRequestCount: 1,
        threadStatus: "waiting",
        remaining: 1,
      });

      const stopped = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });

      // 1. Builder thread MUST be launched with runtimeMode: "full-access" in mode === "full".
      const buildLaunchCall = fakeT3.calls.find(
        (c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes("fullsend-build-"),
      );
      expect(buildLaunchCall).toBeDefined();
      expect(buildLaunchCall!.args.runtimeMode).toBe("full-access");

      // 2. Backstop: stalled_on_approval stops resumably even in full mode.
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
      expect(stopped.runStopped?.pendingRequestCount).toBe(1);

      // 3. Direct backstop verifications:
      // 3a: Immediate waiting response (timedOut: false), T3 `requestIds` list + `read` by ID (preserving
      // two distinct requestIds with identical wording), and activity filtering (ignoring completed/interrupted
      // approvals, items from other runs, and duplicate user_input_request serialized as a JSON question array).
      let caughtImmediate: unknown;
      try {
        await waitWithStallDetection(
          {
            async callTool(name, args) {
              if (name === "t3_thread_wait") {
                return { threadId: "t-imm", runId: "r-imm", status: "waiting", pendingRequestCount: 2, timedOut: false };
              }
              if (name === "t3_pending_request" && args?.action === "list") {
                return { requestIds: ["req-q1", "req-q2"] };
              }
              if (
                name === "t3_pending_request" &&
                args?.action === "read" &&
                (args?.requestId === "req-q1" || args?.requestId === "req-q2")
              ) {
                return {
                  requestId: args.requestId,
                  questions: [{ header: "Confirm flag", question: "Proceed with flag?" }],
                };
              }
              if (name === "t3_thread_read" && args?.view === "activity") {
                return {
                  items: [
                    // 5 completed approvals, 1 interrupted approval, 1 other-run pending item, and duplicate
                    // user_input_request items (real T3 wire shape: JSON array of questions, no requestId)
                    // MUST all be filtered/deduplicated out while preserving both distinct requestIds above.
                    ...Array.from({ length: 5 }, (_, idx) => ({
                      itemId: `done-appr-${idx}`,
                      runId: "r-imm",
                      type: "approval_request",
                      status: "completed",
                      title: `Old approval ${idx}`,
                      command: "echo old",
                    })),
                    {
                      itemId: "interrupted-appr",
                      runId: "r-imm",
                      type: "approval_request",
                      status: "interrupted",
                      title: "Interrupted approval",
                      command: "echo stale",
                    },
                    {
                      itemId: "other-run-appr",
                      runId: "r-other",
                      type: "approval_request",
                      status: "pending",
                      title: "Other run approval",
                      command: "echo other",
                    },
                    {
                      itemId: "timeline-q1",
                      runId: "r-imm",
                      type: "user_input_request",
                      status: "pending",
                      text: JSON.stringify([{ header: "Confirm flag", question: "Proceed with flag?" }], null, 2),
                    },
                    {
                      itemId: "appr-1",
                      runId: "r-imm",
                      type: "approval_request",
                      status: "pending",
                      title: "Command approval",
                      command: "bun test --timeout 30000",
                    },
                  ],
                };
              }
              return {};
            },
          },
          { threadId: "t-imm", runId: "r-imm", stage: "build" },
        );
      } catch (err) {
        caughtImmediate = err;
      }
      expect(caughtImmediate).toBeInstanceOf(ThreadStalledError);
      const stallErr = caughtImmediate as ThreadStalledError;
      expect(stallErr.stopReason).toBe("stalled_on_approval");
      expect(stallErr.pendingRequestCount).toBe(2);
      expect(stallErr.pendingRequests).toEqual([
        { id: "req-q1", kind: "question", title: "Confirm flag", detail: "Proceed with flag?" },
        { id: "req-q2", kind: "question", title: "Confirm flag", detail: "Proceed with flag?" },
        { id: "appr-1", kind: "approval", title: "Command approval", detail: "bun test --timeout 30000" },
      ]);
      expect(stallErr.question).toContain("Command approval");
      expect(stallErr.question).toContain("bun test --timeout 30000");

      // 3b: An unresolved detail RPC MUST NOT hang a confirmed stalled_on_approval stop (both immediate and timed-out).
      const hangStart = Date.now();
      let caughtBounded: unknown;
      try {
        await waitWithStallDetection(
          {
            async callTool(name) {
              if (name === "t3_thread_wait") {
                return { threadId: "t-hang", runId: "r-hang", status: "waiting", pendingRequestCount: 1, timedOut: false };
              }
              return new Promise<Record<string, unknown>>(() => {});
            },
          },
          { threadId: "t-hang", runId: "r-hang", timeoutMs: 80, stage: "build" },
        );
      } catch (err) {
        caughtBounded = err;
      }
      expect(Date.now() - hangStart).toBeLessThan(1_000);
      expect(caughtBounded).toBeInstanceOf(ThreadStalledError);
      expect((caughtBounded as ThreadStalledError).stopReason).toBe("stalled_on_approval");
      expect((caughtBounded as ThreadStalledError).pendingRequestCount).toBe(1);

      // 3c: Timed-out wait with pendingRequestCount > 0 MUST stop immediately as stalled_on_approval even when
      // follow-up summary/detail reads hang, and even if enrichment consumes the remaining wall budget.
      const tpStart = Date.now();
      let caughtTimedPending: unknown;
      try {
        await waitWithStallDetection(
          {
            async callTool(name) {
              if (name === "t3_thread_wait") {
                return { threadId: "t-tp", runId: "r-tp", status: "running", pendingRequestCount: 2, timedOut: true };
              }
              return new Promise<Record<string, unknown>>(() => {});
            },
          },
          { threadId: "t-tp", runId: "r-tp", timeoutMs: 80, pollCapMs: 20, wallTimeoutMs: 60, stage: "build" },
        );
      } catch (err) {
        caughtTimedPending = err;
      }
      expect(Date.now() - tpStart).toBeLessThan(1_000);
      expect(caughtTimedPending).toBeInstanceOf(ThreadStalledError);
      expect((caughtTimedPending as ThreadStalledError).stopReason).toBe("stalled_on_approval");
      expect((caughtTimedPending as ThreadStalledError).pendingRequestCount).toBe(2);

      // 4. Verify journal replay + markdown report preserve pendingRequests on run_stopped.
      const buildThread = fakeT3.launchedThreads.find((t) => t.title.includes("fullsend-build-"))!;
      buildThread.activityItems.push({
        position: buildThread.activityItems.length,
        visibility: "local",
        sourceThreadId: buildThread.threadId,
        itemId: "appr-live-1",
        runId: buildThread.runId,
        messageId: null,
        createdBy: "system",
        creationSource: "server",
        type: "approval_request",
        status: "pending",
        title: "Shell approval",
        text: "bun -e check",
        updatedAt: new Date().toISOString(),
      });
      fakeT3.injectFault("t3_thread_wait", {
        kind: "stalled_on_approval",
        pendingRequestCount: 1,
        threadStatus: "waiting",
        remaining: 1,
      });
      const stoppedWithDetails = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });
      expect(stoppedWithDetails.status).toBe("stopped");
      expect(stoppedWithDetails.runStopped?.stopReason).toBe("stalled_on_approval");
      expect(stoppedWithDetails.runStopped?.pendingRequests).toEqual([
        { id: "appr-live-1", kind: "approval", title: "Shell approval", detail: "bun -e check" },
      ]);
      const reportMd = formatRunReportMarkdown(buildRunReport(init.runId, stateDir));
      expect(reportMd).toContain("Pending Request Detail");
      expect(reportMd).toContain("Shell approval");
      expect(reportMd).toContain("bun -e check");

      // Clear stall and confirm full completion on resume.
      fakeT3.setThreadState(buildThread.threadId, { pendingRequestCount: 0, status: "completed" });
      const resumed = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });
      expect(resumed.status).toBe("completed");
    } finally {
      fakeT3.stop();
    }
  });

  test("Batch PR 3 (R-P14): code owns integrity judge answer shape (flag_id enum, separate claim_rulings, in-checker pre-cleanup coverage check -> repair -> fresh retry -> resumable stop)", async () => {
    const {
      CheckerOutputValidationError,
      getIntegrityJudgeOutputSchema,
      validateIntegrityJudgeOutput,
    } = await import("./schemas.ts");

    // 1. Schema unit checks: flag_id is pinned to exact scanned enum, claim_rulings is separate and required, no `pattern`.
    const schema = getIntegrityJudgeOutputSchema({
      expectedFlagIds: ["T-11111111", "T-22222222"],
      includeClaimRulings: true,
    });
    expect(JSON.stringify(schema)).not.toContain('"pattern"');
    const props = schema.properties as Record<string, unknown>;
    expect(schema.required).toEqual(["verdict", "rulings", "claim_rulings"]);
    const flagIdProp = (
      ((props.rulings as Record<string, unknown>).items as Record<string, unknown>).properties as Record<string, unknown>
    ).flag_id as Record<string, unknown>;
    expect(flagIdProp).toEqual({ type: "string", enum: ["T-11111111", "T-22222222"] });

    // Validator accepts separate claim_rulings and rejects missing/unexpected flag_ids naming exact IDs.
    const validWithClaims = validateIntegrityJudgeOutput(
      {
        verdict: "PASS",
        rulings: [
          { flag_id: "T-11111111", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Good test.", alternative: null },
          { flag_id: "T-22222222", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Good test.", alternative: null },
        ],
        claim_rulings: [{ claim: "Fixed R-1", status: "verified", reason: "Confirmed in diff." }],
      },
      { expectedFlagIds: ["T-11111111", "T-22222222"], requireClaimRulings: true },
    );
    expect(validWithClaims.claim_rulings).toEqual([
      { claim: "Fixed R-1", status: "verified", reason: "Confirmed in diff." },
    ]);
    expect(() =>
      validateIntegrityJudgeOutput(
        {
          verdict: "PASS",
          rulings: [
            { flag_id: "T-11111111", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Good test.", alternative: null },
            { flag_id: "R-1", ruling: "KEEP", rule: "R7", category: "review-claim", reason: "Claim mixed into rulings.", alternative: null },
          ],
          claim_rulings: [],
        },
        { expectedFlagIds: ["T-11111111", "T-22222222"] },
      ),
    ).toThrow(/missing rulings for scanned flag_id\(s\): \[T-22222222\].*unexpected flag_id\(s\) not in scanned flags: \[R-1\].*claim_rulings/u);

    // 2. End-to-end R-P14a: initial integrity submission misses T-22222222 and mixes unexpected R-1 ->
    //    caught INSIDE runChecker BEFORE cleanup -> same-thread repair turn names exact missing/unexpected IDs -> completes cleanly!
    const caseDir = join(tmpDir, "batch3-rp14");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/batch3-rp14"], repoDir);
    const headSha = commitFile(repoDir, "app.ts", "export const v = 1;\n", "initial");
    const stateDirA = join(caseDir, "state-repair-ok");

    let integrityTurn = 0;
    const seenIntegritySchemas: unknown[] = [];
    const seenRepairMessages: string[] = [];
    const fakeT3A = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs." };
        }
        if (title.includes("integrity_judge")) {
          integrityTurn += 1;
          if (args.outputSchema) seenIntegritySchemas.push(args.outputSchema);
          if (msg.includes("Rejected submission validation error:")) {
            seenRepairMessages.push(msg);
          }
          if (integrityTurn === 1) {
            return {
              verdict: "PASS",
              rulings: [
                { flag_id: "T-11111111", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Valid.", alternative: null },
                { flag_id: "R-1", ruling: "KEEP", rule: "R7", category: "review-claim", reason: "Claim check leaked into rulings.", alternative: null },
              ],
              claim_rulings: [],
            };
          }
          return {
            verdict: "PASS",
            rulings: [
              { flag_id: "T-11111111", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Valid.", alternative: null },
              { flag_id: "T-22222222", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Valid too.", alternative: null },
            ],
            claim_rulings: [
              { claim: "Fixed R-1: removed fallback", status: "verified", reason: "Confirmed in checkout." },
            ],
          };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });

    try {
      const initA = initializeRun({
        requestBytes: Buffer.from("Implement R-P14.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-rp14-a",
        stateDir: stateDirA,
        mcpUrl: fakeT3A.mcpUrl,
        mode: "full",
      });
      const doneA = await runPipeline(initA.runId, {
        stateDir: stateDirA,
        mcpUrl: fakeT3A.mcpUrl,
        token: fakeT3A.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({
          headSha,
          branch: "feat/batch3-rp14",
          baseBranch: "main",
          claims: ["Fixed R-1: removed fallback"],
        }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        integrityScanner: () => ({
          flags: [
            { id: "T-11111111", summary: "a.test.ts: added" },
            { id: "T-22222222", summary: "b.test.ts: added" },
          ],
        }),
        ciPollIntervalMs: 0,
      });

      expect(doneA.status).toBe("completed");
      expect(integrityTurn).toBe(2);
      // Same-thread repair turn ran BEFORE cleanup (only 1 integrity_judge thread launched!).
      expect(fakeT3A.launchedThreads.filter((t) => t.title.includes("integrity_judge")).length).toBe(1);
      expect(seenRepairMessages.length).toBe(1);
      expect(seenRepairMessages[0]).toContain("T-22222222");
      expect(seenRepairMessages[0]).toContain("R-1");
      expect(seenRepairMessages[0]).toContain("claim_rulings");
      // Both launch and repair carried the exact flag_id enum + claim_rulings schema.
      expect(seenIntegritySchemas.length).toBeGreaterThanOrEqual(2);
      for (const s of seenIntegritySchemas) {
        const p = (s as Record<string, unknown>).properties as Record<string, unknown>;
        const fid = (((p.rulings as Record<string, unknown>).items as Record<string, unknown>).properties as Record<string, unknown>).flag_id;
        expect(fid).toEqual({ type: "string", enum: ["T-11111111", "T-22222222"] });
        expect((s as Record<string, unknown>).required).toEqual(["verdict", "rulings", "claim_rulings"]);
      }
      // Builder claims stayed in the brief AND claim_rulings stayed separate from flag rulings.
      const intRun = doneA.integrityRuns[0]!;
      expect(intRun.rulings.map((r) => r.flagId)).toEqual(["T-11111111", "T-22222222"]);
      expect(intRun.claimRulings).toEqual([
        { claim: "Fixed R-1: removed fallback", status: "verified", reason: "Confirmed in checkout." },
      ]);
    } finally {
      fakeT3A.stop();
    }

    // 3. End-to-end R-P14b: persistent missing flag ID across repair turn AND fresh retry stops resumably
    //    as `checker_no_output` (NEVER an unclassified_stage_error throw!).
    const stateDirB = join(caseDir, "state-persistent-miss");
    const fakeT3B = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs." };
        }
        if (title.includes("integrity_judge")) {
          return {
            verdict: "PASS",
            rulings: [{ flag_id: "T-11111111", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Only one.", alternative: null }],
            claim_rulings: [],
          };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
      },
    });
    try {
      const initB = initializeRun({
        requestBytes: Buffer.from("Implement R-P14 persistent miss.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-rp14-b",
        stateDir: stateDirB,
        mcpUrl: fakeT3B.mcpUrl,
        mode: "full",
      });
      const stoppedB = await runPipeline(initB.runId, {
        stateDir: stateDirB,
        mcpUrl: fakeT3B.mcpUrl,
        token: fakeT3B.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/batch3-rp14", baseBranch: "main" }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        integrityScanner: () => ({
          flags: [
            { id: "T-11111111", summary: "a.test.ts: added" },
            { id: "T-22222222", summary: "b.test.ts: added" },
          ],
        }),
        ciPollIntervalMs: 0,
      });
      expect(stoppedB.status).toBe("stopped");
      expect(stoppedB.runStopped?.stopReason).toBe("checker_no_output");
      expect(stoppedB.runStopped?.question).toContain("T-22222222");
      // Both attempt 1 (with repair) and fresh retry attempt 2 (with repair) ran before stopping.
      expect(fakeT3B.launchedThreads.filter((t) => t.title.includes("integrity_judge")).length).toBe(2);
    } finally {
      fakeT3B.stop();
    }
  });

  test("Batch PR 3 (R-P13): preflight snapshots lock.json into <runDir>/lock.json so target-repo lock edits never break resume while snapshot tamper/deletion fails closed", async () => {
    const { defaultLockPath } = await import("./lock.ts");
    const caseDir = join(tmpDir, "batch3-rp13-lock-snapshot");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/batch3-rp13"], repoDir);
    const repoLockRel = "skills/full-send/driver/lock.json";
    const repoLockAbs = join(repoDir, repoLockRel);
    const originalLockBytes = readFileSync(defaultLockPath());
    mkdirSync(join(repoDir, "skills/full-send/driver"), { recursive: true });
    writeFileSync(repoLockAbs, originalLockBytes);
    runGit(["add", repoLockRel], repoDir);
    runGit(["commit", "-m", "add lock"], repoDir);
    const baseWithLockSha = runGit(["rev-parse", "HEAD"], repoDir);
    const stateDir = join(caseDir, "state");

    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs." };
        }
        return {
          verdict: "APPROVE",
          reviewed_base: baseWithLockSha,
          reviewed_head: runGit(["rev-parse", "HEAD"], repoDir),
          findings: [],
        };
      },
    });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Modify target repo lock.json safely.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha: baseWithLockSha,
        projectId: "proj-rp13",
        lockPath: repoLockAbs,
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      // Crash right after preflight so we exercise real resume after target-repo lock.json is mutated!
      await expect(
        runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          mergeRunner: {
            mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
          },
          pushBranch: () => undefined,
          onCheckpoint: (pt) => {
            if (pt === "after_stage:preflight") throw new Error("simulated crash after preflight");
          },
        }),
      ).rejects.toThrow("simulated crash after preflight");

      // Snapshot exists at <runDir>/lock.json (0600) with exact original bytes.
      expect(existsSync(init.runPaths.lockSnapshotPath)).toBe(true);
      expect(getFileModeOctal(init.runPaths.lockSnapshotPath)).toBe(0o600);
      expect(readFileSync(init.runPaths.lockSnapshotPath).equals(originalLockBytes)).toBe(true);

      // Mutate target-repo lock.json (exact R1 scenario!) AND commit it on the branch.
      const mutatedLockObj = JSON.parse(originalLockBytes.toString("utf8")) as {
        roles: Record<string, { timeoutMs: number }>;
      };
      mutatedLockObj.roles.builder!.timeoutMs = 999_999;
      const mutatedBytes = Buffer.from(`${JSON.stringify(mutatedLockObj, null, 2)}\n`, "utf8");
      writeFileSync(repoLockAbs, mutatedBytes);
      runGit(["add", repoLockRel], repoDir);
      runGit(["commit", "-m", "edit repo lock.json"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);

      // 1) Tampering with <runDir>/lock.json MUST fail closed with digest mismatch and zero thread launches.
      writeFileSync(init.runPaths.lockSnapshotPath, mutatedBytes);
      await expect(
        runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
        }),
      ).rejects.toThrow(/Lock file digest changed since preflight/u);
      expect(fakeT3.launchedThreads.length).toBe(0);

      // 2) Deleting <runDir>/lock.json MUST also fail closed with zero thread launches and zero merges!
      rmSync(init.runPaths.lockSnapshotPath, { force: true });
      let missingSnapshotMergeCalls = 0;
      await expect(
        runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          mergeRunner: {
            mergePr: async () => {
              missingSnapshotMergeCalls += 1;
              return { merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false };
            },
          },
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha, branch: "feat/batch3-rp13", baseBranch: "main" }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        }),
      ).rejects.toThrow(/Failed to read lock file/u);
      expect(fakeT3.launchedThreads.length).toBe(0);
      expect(missingSnapshotMergeCalls).toBe(0);

      // 3) Restoring <runDir>/lock.json while leaving target-repo lock.json mutated lets resume succeed end-to-end!
      writeFileSync(init.runPaths.lockSnapshotPath, originalLockBytes, { mode: 0o600 });
      const done = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/batch3-rp13", baseBranch: "main" }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });
      expect(done.status).toBe("completed");
      expect(done.lockPath).toBe(init.runPaths.lockSnapshotPath);

      // 4) R1 S2a: Crash AFTER snapshot write and BEFORE preflight transition_completed MUST NOT let a later
      //    source-lock edit overwrite <runDir>/lock.json on resume!
      const { sha256Bytes } = await import("./journal.ts");
      const crashStateDir = join(caseDir, "state-crash-before-preflight-complete");
      const sourceLockCrashPath = join(caseDir, "source-crash-lock.json");
      writeFileSync(sourceLockCrashPath, originalLockBytes);
      const crashInit = initializeRun({
        requestBytes: Buffer.from("Crash after preflight snapshot write.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha: baseWithLockSha,
        projectId: "proj-rp13-crash",
        lockPath: sourceLockCrashPath,
        stateDir: crashStateDir,
        mcpUrl: fakeT3.mcpUrl,
      });
      await expect(
        runPipeline(crashInit.runId, {
          stateDir: crashStateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha, branch: "feat/batch3-rp13", baseBranch: "main" }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          integrityScanner: () => ({ flags: [] }),
          onCheckpoint: (pt) => {
            if (pt === "after_snapshot:preflight") throw new Error("crash before preflight completion");
          },
        }),
      ).rejects.toThrow("crash before preflight completion");
      expect(existsSync(crashInit.runPaths.lockSnapshotPath)).toBe(true);
      // Now mutate the external source lock BEFORE resuming incomplete preflight!
      writeFileSync(sourceLockCrashPath, mutatedBytes);
      const crashResumed = await runPipeline(crashInit.runId, {
        stateDir: crashStateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha, branch: "feat/batch3-rp13", baseBranch: "main" }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      });
      expect(crashResumed.status).toBe("completed");
      expect(readFileSync(crashInit.runPaths.lockSnapshotPath).equals(originalLockBytes)).toBe(true);
      expect(crashResumed.lockSha256).toBe(sha256Bytes(originalLockBytes));

      // 5) R1 S2b + R2 S2 + T-364d0daa: Deleting <runDir>/lock.json mid-run at after_stage:preflight,
      //    at before_stage:merge, at after_dispatch:merge, OR inside GateMergeRunner's prClient.getPr window
      //    MUST fail closed and NEVER invoke mergeRunner or `gate merge`!
      for (const deletePoint of ["after_stage:preflight", "before_stage:merge", "after_dispatch:merge"] as const) {
        const liveDelStateDir = join(caseDir, `state-live-delete-${deletePoint.replace(":", "-")}`);
        const liveDelInit = initializeRun({
          requestBytes: Buffer.from(`Live snapshot deletion at ${deletePoint} must block merge.\n`, "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha: baseWithLockSha,
          projectId: `proj-rp13-livedel-${deletePoint}`,
          lockPath: defaultLockPath(),
          stateDir: liveDelStateDir,
          mcpUrl: fakeT3.mcpUrl,
          mode: "full",
        });
        let mergeCallsOnDeletedSnapshot = 0;
        await expect(
          runPipeline(liveDelInit.runId, {
            stateDir: liveDelStateDir,
            mcpUrl: fakeT3.mcpUrl,
            token: fakeT3.token,
            issueFiler: new InMemoryIssueFiler(),
            prClient: new FakePrClient(),
            mergeRunner: {
              mergePr: async () => {
                mergeCallsOnDeletedSnapshot += 1;
                return { merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false };
              },
            },
            pushBranch: () => undefined,
            buildRunner: () => ({ headSha, branch: "feat/batch3-rp13", baseBranch: "main" }),
            proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
            gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
            integrityScanner: () => ({ flags: [] }),
            onCheckpoint: (pt) => {
              if (pt === deletePoint) {
                rmSync(liveDelInit.runPaths.lockSnapshotPath, { force: true });
              }
            },
            ciPollIntervalMs: 0,
          }),
        ).rejects.toThrow(/Failed to read lock file/u);
        expect(mergeCallsOnDeletedSnapshot).toBe(0);
      }

      // 6) R2 S2 (GateMergeRunner PR-lookup window): deleting <runDir>/lock.json during prClient.getPr
      //    inside GateMergeRunner.mergePr MUST still fail closed inside onBeforeGateInvoke before execCmd runs!
      const gateWinStateDir = join(caseDir, "state-gate-merge-window");
      const gateWinInit = initializeRun({
        requestBytes: Buffer.from("GateMergeRunner lookup window deletion must block gate merge.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha: baseWithLockSha,
        projectId: "proj-rp13-gatewin",
        lockPath: defaultLockPath(),
        stateDir: gateWinStateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      // 6) R2 S2 + T-a7c741a0 (GateMergeRunner PR-lookup window): inject the deleting prClient wrapper
      //    strictly into GateMergeRunner (NOT runPipeline) so deletion fires strictly inside GateMergeRunner.mergePr
      //    right before onBeforeGateInvoke, and verify it fails closed with 0 `gate merge` executions!
      const pipelinePrClient = new FakePrClient();
      let deletedInGateMergeGetPr = false;
      const gateOnlyDeletingPrClient: typeof pipelinePrClient = Object.assign(
        Object.create(Object.getPrototypeOf(pipelinePrClient)),
        pipelinePrClient,
        {
          getPr: async (input: { readonly repo: string; readonly number: number }) => {
            const res = await pipelinePrClient.getPr(input);
            deletedInGateMergeGetPr = true;
            rmSync(gateWinInit.runPaths.lockSnapshotPath, { force: true });
            return res;
          },
        },
      );
      let gateMergeExecCalls = 0;
      const gateMergeRunner = new GateMergeRunner({
        prClient: gateOnlyDeletingPrClient,
        gatePath: REAL_GATE_PATH,
        execCmd: () => {
          gateMergeExecCalls += 1;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      await expect(
        runPipeline(gateWinInit.runId, {
          stateDir: gateWinStateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: pipelinePrClient,
          mergeRunner: gateMergeRunner,
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha, branch: "feat/batch3-rp13", baseBranch: "main" }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        }),
      ).rejects.toThrow(/Failed to read lock file/u);
      expect(deletedInGateMergeGetPr).toBe(true);
      expect(gateMergeExecCalls).toBe(0);
    } finally {
      fakeT3.stop();
    }
  });

  test("Batch PR 3 (Item 13): integrity judge reuses cached genuine KEEP rulings by flag content hash, skips judge on 100% cache hit, and never caches changed/non-KEEP/downgraded flags", async () => {
    const caseDir = join(tmpDir, "batch3-item13-integrity-cache");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/batch3-item13"], repoDir);
    const sha1 = commitFile(repoDir, "a.ts", "export const a = 1;\n", "c1");
    const sha2 = commitFile(repoDir, "a.ts", "export const a = 2;\n", "c2");
    const sha3 = commitFile(repoDir, "a.ts", "export const a = 3;\n", "c3");
    const stateDir = join(caseDir, "state");

    const integrityEnumsSeen: string[][] = [];
    let reviewCall = 0;
    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs." };
        }
        if (title.includes("integrity_judge")) {
          const schema = args.outputSchema as Record<string, unknown>;
          const props = schema.properties as Record<string, unknown>;
          const flagEnum = (
            (((props.rulings as Record<string, unknown>).items as Record<string, unknown>).properties as Record<string, unknown>)
              .flag_id as { enum?: string[] }
          ).enum ?? [];
          integrityEnumsSeen.push(flagEnum);
          if (integrityEnumsSeen.length === 1) {
            return {
              verdict: "CHANGES",
              rulings: [
                { flag_id: "T-aaaaaaaa", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Good A.", alternative: null },
                { flag_id: "T-bbbbbbbb", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Good B.", alternative: null },
                { flag_id: "T-cccccccc", ruling: "REPLACE", rule: "R2", category: "assertion-gap", reason: "Fix C.", alternative: "Assert exact output of C." },
              ],
              claim_rulings: [],
            };
          }
          // Attempt 2: only T-bbbbbbbb (hash changed!) and T-cccccccc (previously REPLACE + changed) are sent!
          return {
            verdict: "PASS",
            rulings: flagEnum.map((id) => ({
              flag_id: id,
              ruling: "KEEP" as const,
              rule: "R7" as const,
              category: "test-coverage",
              reason: `Approved ${id}.`,
              alternative: null,
            })),
            claim_rulings: [],
          };
        }
        reviewCall += 1;
        if (reviewCall === 1) {
          return {
            verdict: "CHANGES",
            reviewed_base: baseSha,
            reviewed_head: sha2,
            findings: [
              {
                id: "R-1",
                severity: "blocker",
                category: "prod-bug",
                file: "a.ts",
                line: 1,
                summary: "Fix prod value to 3.",
                claim_challenged: null,
              },
            ],
          };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha3, findings: [] };
      },
    });

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Implement Item 13 integrity cache.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-item13",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });

      const recordedRulingsForGate: string[][] = [];
      const done = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
        },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: sha1, branch: "feat/batch3-item13", baseBranch: "main" }),
        fixRunner: (ctx) => ({ headSha: ctx.stage === "integrity" ? sha2 : sha3 }),
        requestBuilderReply: () => ({
          responses: [{ finding_id: "R-1", action: "fix", reason: "Updating a.ts to 3." }],
        }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        gateRecorder: {
          recordAll: (ctx) => {
            const latestInt = ctx.state.integrityRuns.filter((r) => r.headSha === ctx.headSha).at(-1)!;
            recordedRulingsForGate.push(latestInt.rulings.map((r) => `${r.flagId}:${r.ruling}`));
            return ["proof", "answer-key", "sweep", "integrity", "review"];
          },
        },
        integrityScanner: ({ headSha: scanSha }) => {
          if (scanSha === sha1) {
            return {
              flags: [
                { id: "T-aaaaaaaa", summary: "a.test.ts: added", contentHash: "hash-a-v1" },
                { id: "T-bbbbbbbb", summary: "b.test.ts: added", contentHash: "hash-b-v1" },
                { id: "T-cccccccc", summary: "c.test.ts: added", contentHash: "hash-c-v1" },
              ],
            };
          }
          // On sha2 and sha3: T-aaaaaaaa unchanged (cache hit!), T-bbbbbbbb changed hash (cache miss on sha2, hit on sha3!),
          // T-cccccccc changed hash (cache miss on sha2, hit on sha3!).
          return {
            flags: [
              { id: "T-aaaaaaaa", summary: "a.test.ts: added", contentHash: "hash-a-v1" },
              { id: "T-bbbbbbbb", summary: "b.test.ts: edited", contentHash: "hash-b-v2" },
              { id: "T-cccccccc", summary: "c.test.ts: fixed", contentHash: "hash-c-v2" },
            ],
          };
        },
        ciPollIntervalMs: 0,
      });

      expect(done.status).toBe("completed");
      // Judge called ONLY TWICE (attempt 1: all 3 flags; attempt 2: ONLY T-bbbbbbbb & T-cccccccc; attempt 3 on sha3: 100% cache hit -> 0 judge calls!).
      expect(integrityEnumsSeen).toEqual([
        ["T-aaaaaaaa", "T-bbbbbbbb", "T-cccccccc"],
        ["T-bbbbbbbb", "T-cccccccc"],
      ]);
      expect(fakeT3.launchedThreads.filter((t) => t.title.includes("integrity_judge")).length).toBe(2);
      expect(done.integrityRuns.length).toBe(3);
      expect(done.integrityRuns[1]!.cachedFlagIds).toEqual(["T-aaaaaaaa"]);
      expect(done.integrityRuns[1]!.judgedFlagIds).toEqual(["T-bbbbbbbb", "T-cccccccc"]);
      expect(done.integrityRuns[1]!.rulings.map((r) => r.flagId)).toEqual(["T-aaaaaaaa", "T-bbbbbbbb", "T-cccccccc"]);
      expect(done.integrityRuns[2]!.cachedFlagIds).toEqual(["T-aaaaaaaa", "T-bbbbbbbb", "T-cccccccc"]);
      expect(done.integrityRuns[2]!.judgedFlagIds).toEqual([]);
      expect(done.integrityRuns[2]!.status).toBe("passed");
      // Gate recorder still received all 3 merged KEEP rulings in exact scan order!
      expect(recordedRulingsForGate).toEqual([["T-aaaaaaaa:KEEP", "T-bbbbbbbb:KEEP", "T-cccccccc:KEEP"]]);

      // Negative invariants:
      // 1) Downgraded-to-nit KEEP rulings MUST NEVER be cached!
      // 2) R1 S1: Once a legacy hashless KEEP (T-1234abcd) hits and records a contentHash, a subsequent
      //    scan with the same ID and a DIFFERENT contentHash MUST miss the cache and re-run the judge!
      const { appendNextJournalEntry, sha256Bytes } = await import("./journal.ts");
      const stateDirDowngraded = join(caseDir, "state-downgraded-no-cache");
      const initDg = initializeRun({
        requestBytes: Buffer.from("Downgraded KEEP must never cache.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-item13-dg",
        stateDir: stateDirDowngraded,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      // Seed a prior integrity run with a downgradedToNit KEEP + a legacy hash-less genuine KEEP (T-1234abcd).
      appendNextJournalEntry(initDg.runPaths.journalPath, {
        runId: initDg.runId,
        type: "integrity_recorded",
        stage: "integrity",
        transitionId: `${initDg.runId}:integrity:seed`,
        payload: {
          attempt: 1,
          headSha: sha1,
          status: "passed",
          flags: ["T-1234abcd", "T-9999eeee"],
          rulings: [
            { flagId: "T-1234abcd", ruling: "KEEP", category: "test-coverage", reason: "Legacy genuine KEEP." },
            {
              flagId: "T-9999eeee",
              ruling: "KEEP",
              category: "flake",
              originalRuling: "REPLACE",
              downgradedToNit: true,
              contentHash: "hash-dg-v1",
              reason: "Downgraded nit.",
            },
          ],
          judgeModel: "gpt-6.2-sol",
        },
      });
      const dgEnumsSeen: string[][] = [];
      let dgReviewCall = 0;
      const fakeT3Dg = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs." };
          }
          if (title.includes("integrity_judge")) {
            const schema = args.outputSchema as Record<string, unknown>;
            const props = schema.properties as Record<string, unknown>;
            const flagEnum = (
              (((props.rulings as Record<string, unknown>).items as Record<string, unknown>).properties as Record<string, unknown>)
                .flag_id as { enum?: string[] }
            ).enum ?? [];
            dgEnumsSeen.push(flagEnum);
            return {
              verdict: "PASS",
              rulings: flagEnum.map((id) => ({
                flag_id: id,
                ruling: "KEEP" as const,
                rule: "R7" as const,
                category: "test-coverage",
                reason: "Re-judged.",
                alternative: null,
              })),
              claim_rulings: [],
            };
          }
          dgReviewCall += 1;
          if (dgReviewCall === 1) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha2,
              findings: [
                {
                  id: "R-1",
                  severity: "blocker",
                  category: "prod-bug",
                  file: "a.ts",
                  line: 1,
                  summary: "Move to sha3 so T-1234abcd contentHash changes.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha3, findings: [] };
        },
      });
      try {
        const doneDg = await runPipeline(initDg.runId, {
          stateDir: stateDirDowngraded,
          mcpUrl: fakeT3Dg.mcpUrl,
          token: fakeT3Dg.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          mergeRunner: {
            mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
          },
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha2, branch: "feat/batch3-item13", baseBranch: "main" }),
          fixRunner: () => ({ headSha: sha3 }),
          requestBuilderReply: () => ({
            responses: [{ finding_id: "R-1", action: "fix", reason: "Updating to sha3." }],
          }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          integrityScanner: ({ headSha: scanSha }) => ({
            flags: [
              {
                id: "T-1234abcd",
                summary: scanSha === sha2 ? "legacy.test.ts: added" : "legacy.test.ts: CHANGED",
                contentHash: scanSha === sha2 ? "hash-legacy-v1" : "hash-legacy-v2-changed",
              },
              { id: "T-9999eeee", summary: "dg.test.ts: added", contentHash: "hash-dg-v1" },
            ],
          }),
          ciPollIntervalMs: 0,
        });
        expect(doneDg.status).toBe("completed");
        // Attempt 2 (sha2): BOTH hashless legacy KEEP (T-1234abcd — no ID-only fallback!) AND
        // downgraded-to-nit KEEP (T-9999eeee) MUST be re-judged once (recording their contentHashes).
        // Attempt 3 (sha3): T-1234abcd has CHANGED contentHash (hash-legacy-v2-changed) -> re-judged,
        // while T-9999eeee (now genuine KEEP with matching contentHash hash-dg-v1) hits exact cache!
        expect(dgEnumsSeen).toEqual([["T-1234abcd", "T-9999eeee"], ["T-1234abcd"]]);
      } finally {
        fakeT3Dg.stop();
      }

      // 3) R1 S2c: Resuming an in-flight/completed pre-Batch-PR-3 integrity_judge checker across the
      //    `checker_completed` -> `integrity_recorded` boundary reuses the legacy brief without digest mismatch!
      const stateDirLegacyChecker = join(caseDir, "state-legacy-inflight-checker");
      const legacyReqBytes = Buffer.from("Legacy in-flight integrity checker resume.\n", "utf8");
      const initLeg = initializeRun({
        requestBytes: legacyReqBytes,
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-item13-legcheck",
        stateDir: stateDirLegacyChecker,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const legacyBriefId = `integrity-1-${sha1.slice(0, 12)}`;
      const legacyBriefPath = join(initLeg.runPaths.runDir, "briefs", `${legacyBriefId}.md`);
      mkdirSync(join(initLeg.runPaths.runDir, "briefs"), { recursive: true });
      const legacyBriefText = [
        legacyReqBytes.toString("utf8"),
        "\n---\n\n## Code-Assembled Context (integrity_judge)\n",
        `- Base commit: \`${baseSha}\``,
        `- Head commit: \`${sha1}\``,
        `- Diff command: \`git diff ${baseSha}..${sha1}\``,
        "",
        "### Finding / Scan Context",
        "",
        "Test-integrity scan flags:",
        "- [T-aaaaaaaa] a.test.ts: added",
        "",
        "Instructions:",
        "- Submit exactly one schema-valid JSON answer via `t3_submit_output`.",
        "",
      ].join("\n");
      writeFileSync(legacyBriefPath, legacyBriefText, { mode: 0o600 });
      const legacyBriefSha = sha256Bytes(Buffer.from(legacyBriefText, "utf8"));
      const legacyCid = `fullsend:${initLeg.runId}:integrity:1:${sha1}`;
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "checker_completed",
        stage: "checker",
        transitionId: `${legacyCid}:completed`,
        payload: {
          role: "integrity_judge",
          briefId: legacyBriefId,
          briefSha256: legacyBriefSha,
          requestSha256: initLeg.requestSha256,
          baseSha,
          commitSha: sha1,
          clientRequestId: legacyCid,
          threadId: "t-legacy-int-1",
          modelSelection: { provider: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "high" }] },
          provider: "codex",
          model: "gpt-6.2-sol",
          output: {
            verdict: "PASS",
            rulings: [
              { flag_id: "T-aaaaaaaa", ruling: "KEEP", rule: "R7", category: "test-coverage", reason: "Legacy judge OK.", alternative: null },
            ],
          },
        },
      });
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "checker_cleaned_up",
        stage: "checker",
        transitionId: `${legacyCid}:cleaned_up`,
        payload: {
          role: "integrity_judge",
          briefId: legacyBriefId,
          briefSha256: legacyBriefSha,
          requestSha256: initLeg.requestSha256,
          baseSha,
          commitSha: sha1,
          clientRequestId: legacyCid,
        },
      });
      const fakeT3Leg = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs." };
          }
          if (title.includes("integrity_judge")) {
            throw new Error("Should have reused completed legacy integrity_judge checker without launching a new thread!");
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha1, findings: [] };
        },
      });
      try {
        const doneLeg = await runPipeline(initLeg.runId, {
          stateDir: stateDirLegacyChecker,
          mcpUrl: fakeT3Leg.mcpUrl,
          token: fakeT3Leg.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          mergeRunner: {
            mergePr: async () => ({ merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false }),
          },
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha1, branch: "feat/batch3-item13", baseBranch: "main" }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          integrityScanner: () => ({
            flags: [{ id: "T-aaaaaaaa", summary: "a.test.ts: added", contentHash: "hash-a-v1" }],
          }),
          ciPollIntervalMs: 0,
        });
        expect(doneLeg.status).toBe("completed");
        expect(fakeT3Leg.launchedThreads.filter((t) => t.title.includes("integrity_judge")).length).toBe(0);
        expect(doneLeg.integrityRuns[0]!.rulings[0]!.reason).toBe("Legacy judge OK.");
      } finally {
        fakeT3Leg.stop();
      }

      // 4) R2 S1b: When the user request itself quotes `"reused from cache; judge ONLY"`, resuming a completed
      //    legacy REVERT checker MUST NOT ignore the REVERT or fall back to an older KEEP!
      const stateDirRevertQuote = join(caseDir, "state-legacy-revert-quote");
      const revertQuoteReq = Buffer.from(
        'Ensure briefs containing "reused from cache; judge ONLY" in the user request never bypass completed REVERT.\n',
        "utf8",
      );
      const initRevQ = initializeRun({
        requestBytes: revertQuoteReq,
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-item13-revquote",
        stateDir: stateDirRevertQuote,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      // Seed an earlier KEEP on sha1, then a completed legacy REVERT checker on sha2 (attempt 2) BEFORE integrity_recorded!
      appendNextJournalEntry(initRevQ.runPaths.journalPath, {
        runId: initRevQ.runId,
        type: "integrity_recorded",
        stage: "integrity",
        transitionId: `${initRevQ.runId}:integrity:1`,
        payload: {
          attempt: 1,
          headSha: sha1,
          baseSha,
          status: "passed",
          flags: ["T-aaaaaaaa"],
          rulings: [
            {
              flagId: "T-aaaaaaaa",
              ruling: "KEEP",
              category: "test-coverage",
              contentHash: "hash-a-v1",
              reason: "Earlier KEEP.",
            },
          ],
          judgeModel: "gpt-6.2-sol",
        },
      });
      const revBriefId = `integrity-2-${sha2.slice(0, 12)}`;
      const revBriefPath = join(initRevQ.runPaths.runDir, "briefs", `${revBriefId}.md`);
      mkdirSync(join(initRevQ.runPaths.runDir, "briefs"), { recursive: true });
      const revBriefText = [
        revertQuoteReq.toString("utf8"),
        "\n---\n\n## Code-Assembled Context (integrity_judge)\n",
        `- Base commit: \`${baseSha}\``,
        `- Head commit: \`${sha2}\``,
        `- Diff command: \`git diff ${baseSha}..${sha2}\``,
        "",
        "### Finding / Scan Context",
        "",
        "Test-integrity scan flags:",
        "- [T-aaaaaaaa] a.test.ts: weakened",
        "",
        "Instructions:",
        "- Submit exactly one schema-valid JSON answer via `t3_submit_output`.",
        "",
      ].join("\n");
      writeFileSync(revBriefPath, revBriefText, { mode: 0o600 });
      const revBriefSha = sha256Bytes(Buffer.from(revBriefText, "utf8"));
      const revCid = `fullsend:${initRevQ.runId}:integrity:2:${sha2}`;
      appendNextJournalEntry(initRevQ.runPaths.journalPath, {
        runId: initRevQ.runId,
        type: "checker_completed",
        stage: "checker",
        transitionId: `${revCid}:completed`,
        payload: {
          role: "integrity_judge",
          briefId: revBriefId,
          briefSha256: revBriefSha,
          requestSha256: initRevQ.requestSha256,
          baseSha,
          commitSha: sha2,
          clientRequestId: revCid,
          threadId: "t-legacy-revert-2",
          modelSelection: { provider: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "high" }] },
          provider: "codex",
          model: "gpt-6.2-sol",
          output: {
            verdict: "CHANGES",
            rulings: [
              {
                flag_id: "T-aaaaaaaa",
                ruling: "REVERT",
                rule: "R1",
                category: "weakened-test",
                reason: "Must revert.",
                alternative: "Restore the strengthened assertion.",
              },
            ],
          },
        },
      });
      appendNextJournalEntry(initRevQ.runPaths.journalPath, {
        runId: initRevQ.runId,
        type: "checker_cleaned_up",
        stage: "checker",
        transitionId: `${revCid}:cleaned_up`,
        payload: {
          role: "integrity_judge",
          briefId: revBriefId,
          briefSha256: revBriefSha,
          requestSha256: initRevQ.requestSha256,
          baseSha,
          commitSha: sha2,
          clientRequestId: revCid,
        },
      });
      let revQuoteMergeCalls = 0;
      const fakeT3RevQ = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Docs." };
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
        },
      });
      try {
        const stoppedRevQ = await runPipeline(initRevQ.runId, {
          stateDir: stateDirRevertQuote,
          mcpUrl: fakeT3RevQ.mcpUrl,
          token: fakeT3RevQ.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: new FakePrClient(),
          mergeRunner: {
            mergePr: async () => {
              revQuoteMergeCalls += 1;
              return { merged: true, mergeCommitSha: "e".repeat(40), method: "merge" as const, alreadyMerged: false };
            },
          },
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: sha2, branch: "feat/batch3-item13", baseBranch: "main" }),
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
          integrityScanner: () => ({
            flags: [{ id: "T-aaaaaaaa", summary: "a.test.ts: weakened", contentHash: "hash-a-v1" }],
          }),
          maxIntegrityFixRounds: 0,
          ciPollIntervalMs: 0,
        });
        expect(stoppedRevQ.status).toBe("stopped");
        expect(stoppedRevQ.runStopped?.stopReason).toBe("integrity_fix_limit_reached");
        expect(stoppedRevQ.integrityRuns.at(-1)?.rulings[0]?.ruling).toBe("REVERT");
        expect(revQuoteMergeCalls).toBe(0);
      } finally {
        fakeT3RevQ.stop();
      }

      // 5) R2 S1a: Real `makeDefaultIntegrityScanner` binds no-text-diff binary snapshots (raw.snap) to Git
      //    blob/mode metadata so two different binary versions produce distinct contentHashes and NEVER reuse stale KEEP!
      const { makeDefaultIntegrityScanner } = await import("./pipeline.ts");
      const binRepoDir = join(caseDir, "bin-snap-repo");
      initGitRepo(binRepoDir);
      writeFileSync(join(binRepoDir, "raw.snap"), Buffer.from([0x00, 0x01, 0x00, 0xaa]));
      runGit(["add", "raw.snap"], binRepoDir);
      runGit(["commit", "-m", "base bin snap"], binRepoDir);
      const binBaseSha = runGit(["rev-parse", "HEAD"], binRepoDir);
      runGit(["checkout", "-b", "feat/bin-snap"], binRepoDir);
      writeFileSync(join(binRepoDir, "raw.snap"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
      runGit(["add", "raw.snap"], binRepoDir);
      runGit(["commit", "-m", "bin snap v1"], binRepoDir);
      const binSha1 = runGit(["rev-parse", "HEAD"], binRepoDir);
      writeFileSync(join(binRepoDir, "raw.snap"), Buffer.from([0x00, 0x01, 0x99, 0xee]));
      runGit(["add", "raw.snap"], binRepoDir);
      runGit(["commit", "-m", "bin snap v2"], binRepoDir);
      const binSha2 = runGit(["rev-parse", "HEAD"], binRepoDir);
      const realScanner = makeDefaultIntegrityScanner();
      const scanWorkDir = join(caseDir, "bin-scan-work");
      mkdirSync(scanWorkDir, { recursive: true });
      const scanBin1 = await realScanner({
        runId: "bin-test",
        runDir: scanWorkDir,
        repoRoot: binRepoDir,
        baseSha: binBaseSha,
        headSha: binSha1,
        attempt: 1,
      });
      const scanBin2 = await realScanner({
        runId: "bin-test",
        runDir: scanWorkDir,
        repoRoot: binRepoDir,
        baseSha: binBaseSha,
        headSha: binSha2,
        attempt: 2,
      });
      expect(scanBin1.flags.length).toBe(1);
      expect(scanBin2.flags.length).toBe(1);
      expect(scanBin1.flags[0]!.id).toBe(scanBin2.flags[0]!.id);
      expect(scanBin1.flags[0]!.contentHash).toBeDefined();
      expect(scanBin2.flags[0]!.contentHash).toBeDefined();
      expect(scanBin1.flags[0]!.contentHash).not.toBe(scanBin2.flags[0]!.contentHash);
    } finally {
      fakeT3.stop();
    }
  });

  test("FB-2 (real bare remote + real gate): remote base advances after build -> driver fetches base, records all 5 receipts, and merges cleanly", async () => {
    const caseDir = join(tmpDir, "fb2-moved-base-real-gate");
    const bareRemote = join(caseDir, "origin.git");
    const repoDir = join(caseDir, "repo");
    const peerDir = join(caseDir, "peer");
    const stateDir = join(caseDir, "state");
    mkdirSync(bareRemote, { recursive: true });
    runGit(["init", "--bare", "-b", "main"], bareRemote);

    const baseSha1 = initGitRepo(repoDir);
    runGit(["remote", "set-url", "origin", bareRemote], repoDir);
    runGit(["push", "-u", "origin", "main"], repoDir);
    runGit(["checkout", "-b", "feat/fb2-moved-base"], repoDir);
    const headSha = commitFile(repoDir, "app.ts", "export const answer = 42;\n", "update answer");

    // Prepare peer clone on baseSha1; it will push baseSha2 AFTER build completes (via onCheckpoint).
    runGit(["clone", bareRemote, peerDir], caseDir);
    runGit(["config", "user.name", "peer"], peerDir);
    runGit(["config", "user.email", "peer@example.invalid"], peerDir);
    let baseSha2 = "";

    const mergeSha = "abababababababababababababababababababab";
    const ghDbPath = join(caseDir, "fake-gh-db.json");
    const fakeGhPath = join(caseDir, "fake-gh");
    writeFileSync(
      ghDbPath,
      JSON.stringify({
        created: false,
        body: "",
        merged: false,
        mergeCalls: 0,
        baseSha: baseSha1,
        headSha,
        mergeSha,
      }),
    );
    const fakeGhSrc = `#!/usr/bin/env python3
import json, sys
db_path = ${JSON.stringify(ghDbPath)}
def load():
    with open(db_path) as f: return json.load(f)
def save(d):
    with open(db_path, "w") as f: json.dump(d, f)
args = sys.argv[1:]
db = load()
if args[:2] == ["pr", "list"]:
    if db["created"] and not db["merged"]:
        print(json.dumps([{
            "number": 88,
            "url": "https://github.com/BrettHamlin/tstack/pull/88",
            "state": "OPEN",
            "headRefOid": db["headSha"],
            "headRefName": "feat/fb2-moved-base",
            "baseRefName": "main",
            "headRepository": {"name": "tstack"},
            "headRepositoryOwner": {"login": "BrettHamlin"},
            "body": db["body"],
            "mergeCommit": None,
        }]))
    else:
        print(json.dumps([]))
    sys.exit(0)
if args[:2] == ["pr", "create"]:
    db["body"] = sys.stdin.read()
    db["created"] = True
    save(db)
    print("https://github.com/BrettHamlin/tstack/pull/88")
    sys.exit(0)
if args[:2] == ["pr", "view"]:
    state = "MERGED" if db["merged"] else "OPEN"
    mc = {"oid": db["mergeSha"]} if db["merged"] else None
    print(json.dumps({
        "number": 88,
        "url": "https://github.com/BrettHamlin/tstack/pull/88",
        "state": state,
        "isDraft": False,
        "baseRefName": "main",
        "baseRefOid": db["baseSha"],
        "headRefName": "feat/fb2-moved-base",
        "headRefOid": db["headSha"],
        "headRepository": {"name": "tstack"},
        "headRepositoryOwner": {"login": "BrettHamlin"},
        "body": db["body"],
        "mergeStateStatus": "CLEAN",
        "mergeable": "MERGEABLE",
        "reviewDecision": "",
        "reviews": [],
        "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "mergeCommit": mc,
    }))
    sys.exit(0)
if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.invalid/ci"}]))
    sys.exit(0)
if args[:2] == ["pr", "merge"]:
    db["merged"] = True
    db["mergeCalls"] += 1
    save(db)
    print("Merged pull request #88")
    sys.exit(0)
if args[:1] == ["api"]:
    if "graphql" in args:
        print(json.dumps({"data": {"repository": {"pullRequest": {
            "baseRefName": "main",
            "baseRefOid": db["baseSha"],
            "headRefName": "feat/fb2-moved-base",
            "headRefOid": db["headSha"],
            "isDraft": False,
            "state": "MERGED" if db["merged"] else "OPEN",
            "mergeStateStatus": "CLEAN",
            "mergeable": "MERGEABLE",
            "reviewDecision": None,
            "reviews": {"nodes": []},
            "reviewThreads": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}},
            "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}},
            "commits": {"nodes": [{"commit": {"oid": db["headSha"], "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}}}}]},
        }}}}))
        sys.exit(0)
    if "rules/branches" in " ".join(args):
        print("[]")
        sys.exit(0)
    if "protection/required_status_checks" in " ".join(args):
        print(json.dumps({"contexts": ["ci"]}))
        sys.exit(0)
    print("{}")
    sys.exit(0)
sys.stderr.write(f"unexpected fake-gh args: {args}\\n")
sys.exit(2)
`;
    writeFileSync(fakeGhPath, fakeGhSrc, { mode: 0o755 });
    const fakeBinDir = join(caseDir, "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(join(fakeBinDir, "gh"), fakeGhSrc, { mode: 0o755 });
    const gateEnv = { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ""}` };

    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return {
            status: "no_contract",
            grade_mode: null,
            entry_point: null,
            oracle_command: null,
            base_runner: null,
            rules: [],
            public_fixtures: [],
            reason: "Simple constant update.",
          };
        }
        if (title.includes("reviewer")) {
          return { verdict: "APPROVE", reviewed_base: baseSha1, reviewed_head: headSha, findings: [] };
        }
        throw new Error(`Unexpected checker title: ${title}`);
      },
    });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Update answer constant to 42.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha: baseSha1,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-fb2-moved-base",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const prClient = new GhPrClient({ ghBin: join(fakeBinDir, "gh") });
      const mergeEvents: string[] = [];
      let baseSha3 = "";
      const realGateRecorder = new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: gateEnv });
      const finalState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        env: gateEnv,
        gatePath: REAL_GATE_PATH,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        fetchBase: (r, b, e, o) => {
          const res = fetchOriginBaseBranch(r, b, e, o);
          if (res.attempted && res.ok) mergeEvents.push("fetch");
          return res;
        },
        mergeRunner: new GateMergeRunner({
          prClient,
          gatePath: REAL_GATE_PATH,
          execCmd: (cmd, cwd) => {
            if (cmd.includes("merge")) mergeEvents.push("gate_merge");
            const proc = Bun.spawnSync([...cmd], { cwd, env: gateEnv, stdout: "pipe", stderr: "pipe" });
            return {
              exitCode: proc.exitCode,
              stdout: proc.stdout.toString("utf8"),
              stderr: proc.stderr.toString("utf8"),
            };
          },
          fetchBase: (r, b) => {
            const res = fetchOriginBaseBranch(r, b, gateEnv);
            if (res.attempted && res.ok) mergeEvents.push("gate_merge_fetch");
            return res;
          },
        }),
        gateRecorder: {
          recordAll: (ctx) => {
            mergeEvents.push("record_receipts");
            const out = realGateRecorder.recordAll(ctx);
            // Advance remote `main` a SECOND time after receipts so `gate merge` itself must fetch `baseSha3`!
            baseSha3 = commitFile(peerDir, "other2.ts", "export const other2 = 2;\n", "second parallel PR merged");
            runGit(["push", "origin", "main"], peerDir);
            const hasBase3BeforeMerge = Bun.spawnSync(["git", "-C", repoDir, "cat-file", "-e", `${baseSha3}^{commit}`]);
            expect(hasBase3BeforeMerge.exitCode).not.toBe(0);
            const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as Record<string, unknown>;
            db.baseSha = baseSha3;
            writeFileSync(ghDbPath, JSON.stringify(db));
            return out;
          },
        },
        onCheckpoint: (pt) => {
          if (pt === "after_stage:build") {
            baseSha2 = commitFile(peerDir, "other.ts", "export const other = 1;\n", "parallel PR merged to main");
            runGit(["push", "origin", "main"], peerDir);
            const hasBase2Before = Bun.spawnSync(["git", "-C", repoDir, "cat-file", "-e", `${baseSha2}^{commit}`]);
            expect(hasBase2Before.exitCode).not.toBe(0);
            const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as Record<string, unknown>;
            db.baseSha = baseSha2;
            writeFileSync(ghDbPath, JSON.stringify(db));
          }
        },
        buildRunner: () => ({ headSha, branch: "feat/fb2-moved-base", baseBranch: "main" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 1,
      });

      expect(finalState.status).toBe("completed");
      expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
      expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
      const firstReceiptIdx = mergeEvents.indexOf("record_receipts");
      const firstMergeIdx = mergeEvents.indexOf("gate_merge");
      expect(firstReceiptIdx).toBeGreaterThan(0);
      expect(mergeEvents.slice(0, firstReceiptIdx)).toContain("fetch");
      expect(firstMergeIdx).toBeGreaterThan(firstReceiptIdx);
      expect(mergeEvents.slice(firstReceiptIdx + 1, firstMergeIdx).some((e) => e === "fetch" || e === "gate_merge_fetch")).toBe(true);
      const hasBase2After = Bun.spawnSync(["git", "-C", repoDir, "cat-file", "-e", `${baseSha2}^{commit}`]);
      expect(hasBase2After.exitCode).toBe(0);
      const hasBase3After = Bun.spawnSync(["git", "-C", repoDir, "cat-file", "-e", `${baseSha3}^{commit}`]);
      expect(hasBase3After.exitCode).toBe(0);
    } finally {
      fakeT3.stop();
    }
  });

  test("FB-2 (structured gate check --json refusal routing): owner stops, fetch-retry, and BEHIND/DIRTY base-merge recovery", async () => {
    // 1. Unit classification: every gate check failure class routes by check name, never raw unclassified Error.
    const parsedJson = parseGateCheckJson(
      JSON.stringify({
        ok: false,
        checks: [
          { name: "clean", status: "PASS", detail: "working tree clean" },
          { name: "threads", status: "FAIL", detail: "unresolved: app.ts:10" },
        ],
      }),
    );
    expect(parsedJson).toEqual([
      { name: "clean", status: "PASS", detail: "working tree clean" },
      { name: "threads", status: "FAIL", detail: "unresolved: app.ts:10" },
    ]);

    const fetchErr = classifyGateRefusal({
      checks: [{ name: "integrity", status: "FAIL", detail: "fetch the PR base (abc): run `git fetch origin main`" }],
      rawDetail: "GATE FAIL",
      prNumber: 9,
      prUrl: "https://github.com/BrettHamlin/tstack/pull/9",
      method: "merge",
    });
    expect(fetchErr).toBeInstanceOf(MergeBaseFetchRequiredError);

    const threadsErr = classifyGateRefusal({
      checks: [{ name: "threads", status: "FAIL", detail: "unresolved: app.ts:10" }],
      rawDetail: "GATE FAIL",
      prNumber: 9,
      prUrl: "https://github.com/BrettHamlin/tstack/pull/9",
      method: "merge",
    });
    expect(threadsErr).toBeInstanceOf(MergeOwnerActionError);
    expect((threadsErr as MergeOwnerActionError).stopReason).toBe("merge_unresolved_threads");

    // When both `reviews` (CHANGES_REQUESTED) and `merge_state` (a required approval is missing) fail,
    // route to `merge_blocked_reviews` rather than `approval_required`.
    const reviewsErr = classifyGateRefusal({
      checks: [
        { name: "reviews", status: "FAIL", detail: "changes requested by alice" },
        {
          name: "merge_state",
          status: "FAIL",
          detail: "mergeStateStatus BLOCKED: a required approval is missing (reviewDecision CHANGES_REQUESTED); ask the user",
        },
      ],
      rawDetail: "GATE FAIL",
      prNumber: 9,
      method: "merge",
    });
    expect(reviewsErr).toBeInstanceOf(MergeOwnerActionError);
    expect((reviewsErr as MergeOwnerActionError).stopReason).toBe("merge_blocked_reviews");

    const methodErr = classifyGateRefusal({
      checks: [{ name: "merge_state", status: "PASS", detail: "mergeStateStatus CLEAN" }],
      rawDetail: "gate: gh pr merge failed: GraphQL: Merge commits are not allowed on this repository.",
      prNumber: 9,
      method: "merge",
    });
    expect((methodErr as MergeOwnerActionError).stopReason).toBe("merge_method_not_allowed");

    const dirtyErr = classifyGateRefusal({
      checks: [{ name: "merge_state", status: "FAIL", detail: "mergeStateStatus DIRTY: resolve the conflicts" }],
      rawDetail: "GATE FAIL",
      prNumber: 9,
      method: "merge",
    });
    expect(dirtyErr).toBeInstanceOf(MergeBaseUpdateRequiredError);
    expect((dirtyErr as MergeBaseUpdateRequiredError).mergeState).toBe("DIRTY");

    // If CI clears between `gate merge` refusing with `FAIL checks: still running` and the follow-up
    // `gate check --json` returning all PASS, preserve the original pending checks refusal instead of owner-stopping.
    const transientPrClient = new FakePrClient();
    const transientSha = "1".repeat(40);
    transientPrClient.pr = {
      number: 55,
      url: "https://github.com/BrettHamlin/tstack/pull/55",
      state: "OPEN",
      headSha: transientSha,
      baseRefName: "main",
    };
    const transientGateRunner = new GateMergeRunner({
      prClient: transientPrClient,
      execCmd: (cmd) => {
        if (cmd.includes("merge")) {
          return {
            exitCode: 1,
            stdout: "PASS clean: working tree clean\nFAIL checks: still running: ci\nGATE FAIL\n",
            stderr: "gate: not merging\n",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            checks: [
              { name: "clean", status: "PASS", detail: "working tree clean" },
              { name: "checks", status: "PASS", detail: "1 check(s) finished, none failing" },
            ],
          }),
          stderr: "",
        };
      },
    });
    let transientCaught: unknown;
    try {
      await transientGateRunner.mergePr({
        repo: "BrettHamlin/tstack",
        prNumber: 55,
        headSha: transientSha,
        method: "merge",
        repoRoot: tmpDir,
      });
    } catch (e) {
      transientCaught = e;
    }
    expect(transientCaught).toBeInstanceOf(MergeChecksNotReadyError);
    expect((transientCaught as MergeChecksNotReadyError).isDefinitiveFailure).toBe(false);

    // 2. End-to-end pipeline: GateMergeRunner parses `gate check --json` BEHIND -> builder merges origin/main ->
    //    re-verifies & re-reviews against new merge-base -> merges cleanly; unresolved threads stop cleanly & resume.
    const caseDir = join(tmpDir, "fb2-gate-routing");
    const bareRemote = join(caseDir, "origin.git");
    const repoDir = join(caseDir, "repo");
    const peerDir = join(caseDir, "peer");
    const stateDir = join(caseDir, "state");
    mkdirSync(bareRemote, { recursive: true });
    runGit(["init", "--bare", "-b", "main"], bareRemote);

    initGitRepo(repoDir);
    const baseSha1 = commitFile(
      repoDir,
      "checkpoints.json",
      JSON.stringify({ sweep_paths: ["app.ts"] }) + "\n",
      "add sweep checkpoints contract",
    );
    runGit(["remote", "set-url", "origin", bareRemote], repoDir);
    runGit(["push", "-u", "origin", "main"], repoDir);
    runGit(["checkout", "-b", "feat/fb2-behind"], repoDir);
    const headSha1 = commitFile(repoDir, "app.ts", "export const answer = 42;\n", "initial feature");

    runGit(["clone", bareRemote, peerDir], caseDir);
    runGit(["config", "user.name", "peer"], peerDir);
    runGit(["config", "user.email", "peer@example.invalid"], peerDir);
    let baseSha2 = "";
    let peerPushed = false;

    let currentHead = headSha1;
    let updatedHead = "";
    const reviewedPairs: Array<[string, string]> = [];
    const timeline: string[] = [];
    let gateMergeAttempt = 0;
    let threadsResolved = false;
    const mergeSha = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";

    const fakePrClient = new FakePrClient();
    let runJournalPath = "";
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return {
            status: "no_contract",
            grade_mode: null,
            entry_point: null,
            oracle_command: null,
            base_runner: null,
            rules: [],
            public_fixtures: [],
            reason: "Simple update.",
          };
        }
        if (title.includes("reviewer")) {
          // Require fresh proof, sweep (passed), and integrity on currentHead BEFORE review approves.
          const jState = replayJournal(runJournalPath).state;
          const proofOnHead = jState.proofs.filter((p) => p.headSha === currentHead && p.passed);
          const sweepOnHead = jState.sweeps.filter((s) => s.headSha === currentHead && s.status === "passed");
          const integrityOnHead = jState.integrityRuns.filter((i) => i.headSha === currentHead && (i.status === "clean" || i.status === "passed"));
          expect(proofOnHead.length).toBeGreaterThan(0);
          expect(sweepOnHead.length).toBeGreaterThan(0);
          expect(integrityOnHead.length).toBeGreaterThan(0);
          const effectiveBase = resolveEffectiveDiffBase(repoDir, "main", currentHead, baseSha1);
          reviewedPairs.push([effectiveBase, currentHead]);
          timeline.push(`review:${effectiveBase}:${currentHead}`);
          return { verdict: "APPROVE", reviewed_base: effectiveBase, reviewed_head: currentHead, findings: [] };
        }
        throw new Error(`Unexpected checker title: ${title}`);
      },
    });
    try {
      const sweepLogPath = join(caseDir, "sweep-heads.log");
      const fakeSweepGatePath = join(caseDir, "fake-sweep-gate.py");
      writeFileSync(
        fakeSweepGatePath,
        [
          "#!/usr/bin/env python3",
          "import subprocess, sys",
          "args = sys.argv[1:]",
          "assert args[:2] == ['record', 'sweep'], f'unexpected args: {args}'",
          "cmd = args[args.index('--new-cmd') + 1]",
          "subprocess.run(cmd, shell=True, check=True)",
        ].join("\n") + "\n",
        { mode: 0o700 },
      );
      const init = initializeRun({
        requestBytes: Buffer.from("Update answer to 42.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha: baseSha1,
        baseBranch: "main",
        proofCommands: ["true"],
        sweepConfig: {
          dir: join(caseDir, "sweep"),
          newCmd: `git rev-parse HEAD >> ${JSON.stringify(sweepLogPath)}`,
        },
        projectId: "proj-fb2-routing",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      runJournalPath = init.runPaths.journalPath;
      const gateMergeRunner = new GateMergeRunner({
        prClient: fakePrClient,
        fetchBase: (r, b) => fetchOriginBaseBranch(r, b),
        execCmd: (cmd) => {
          if (cmd.includes("merge")) {
            gateMergeAttempt += 1;
            timeline.push(`gate_merge:${gateMergeAttempt}:${currentHead}`);
            if (gateMergeAttempt === 1) {
              return { exitCode: 1, stdout: "GATE FAIL\n", stderr: "gate: not merging\n" };
            }
            if (!threadsResolved) {
              return { exitCode: 1, stdout: "GATE FAIL\n", stderr: "gate: not merging\n" };
            }
            fakePrClient.pr = {
              ...fakePrClient.pr!,
              state: "MERGED",
              headSha: currentHead,
              mergeCommitSha: mergeSha,
            };
            return { exitCode: 0, stdout: "gate: merge requested\n", stderr: "" };
          }
          if (cmd.includes("check") && cmd.includes("--json")) {
            if (gateMergeAttempt === 1) {
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  ok: false,
                  checks: [
                    { name: "clean", status: "PASS", detail: "working tree clean" },
                    {
                      name: "merge_state",
                      status: "FAIL",
                      detail: "mergeStateStatus BEHIND: rebase onto the base branch, then prove and record again",
                    },
                  ],
                }),
                stderr: "",
              };
            }
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                checks: [{ name: "threads", status: "FAIL", detail: "unresolved: app.ts:1" }],
              }),
              stderr: "",
            };
          }
          throw new Error(`Unexpected cmd: ${cmd.join(" ")}`);
        },
      });

      const runOpts = {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: fakePrClient,
        mergeRunner: gateMergeRunner,
        pushBranch: () => undefined,
        onCheckpoint: (pt: string) => {
          if (pt === "after_stage:build" && !peerPushed) {
            peerPushed = true;
            baseSha2 = commitFile(peerDir, "peer.ts", "export const peer = 2;\n", "base moved");
            runGit(["push", "origin", "main"], peerDir);
          }
          if (pt === "after_stage:proof" || pt === "after_stage:sweep" || pt === "after_stage:integrity") {
            timeline.push(`${pt}:${currentHead}`);
          }
        },
        buildRunner: () => ({ headSha: headSha1, branch: "feat/fb2-behind", baseBranch: "main" }),
        fixRunner: (fixCtx: { stage: string; feedback: string }) => {
          expect(fixCtx.stage).toBe("merge");
          expect(fixCtx.feedback).toContain("BEHIND");
          // Directive must explicitly instruct merging origin/main into feat/fb2-behind (not rebasing).
          expect(fixCtx.feedback).toContain("Merge `origin/main` into branch `feat/fb2-behind`");
          runGit(["merge", "--no-edit", "origin/main"], repoDir);
          currentHead = runGit(["rev-parse", "HEAD"], repoDir);
          updatedHead = currentHead;
          return { headSha: currentHead };
        },
        gatePath: fakeSweepGatePath,
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 1,
      };

      // First run: hits BEHIND -> builder merges origin/main -> re-verifies & re-reviews on baseSha2 ->
      // hits unresolved threads -> stops cleanly with named `merge_unresolved_threads` (never unclassified_stage_error).
      const stoppedOnThreads = await runPipeline(init.runId, runOpts);
      expect(stoppedOnThreads.runStopped?.error).toBeUndefined();
      expect(stoppedOnThreads.status).toBe("stopped");
      expect(stoppedOnThreads.runStopped?.stopReason).toBe("merge_unresolved_threads");
      expect(stoppedOnThreads.mergeBaseUpdateCount).toBe(1);
      expect(updatedHead).toBeTruthy();
      expect(updatedHead).not.toBe(headSha1);
      // Merge commit parents must be exact [headSha1, baseSha2] (real merge, not rebase).
      const parentLine = runGit(["rev-list", "--parents", "-n", "1", updatedHead], repoDir).trim();
      expect(parentLine.split(/\s+/u)).toEqual([updatedHead, headSha1, baseSha2]);
      expect(reviewedPairs).toEqual([
        [baseSha1, headSha1],
        [baseSha2, updatedHead],
      ]);
      // Strict order on updatedHead: proof -> sweep -> integrity -> review([baseSha2, updatedHead]) -> gate retry.
      const idxProof = timeline.indexOf(`after_stage:proof:${updatedHead}`);
      const idxSweep = timeline.indexOf(`after_stage:sweep:${updatedHead}`);
      const idxIntegrity = timeline.indexOf(`after_stage:integrity:${updatedHead}`);
      const idxReview = timeline.indexOf(`review:${baseSha2}:${updatedHead}`);
      const idxGateRetry = timeline.indexOf(`gate_merge:2:${updatedHead}`);
      expect(idxProof).toBeGreaterThan(-1);
      expect(idxSweep).toBeGreaterThan(idxProof);
      expect(idxIntegrity).toBeGreaterThan(idxSweep);
      expect(idxReview).toBeGreaterThan(idxIntegrity);
      expect(idxGateRetry).toBeGreaterThan(idxReview);
      // Verify the default sweep runner actually executed the configured command on both headSha1 and updatedHead.
      expect(readFileSync(sweepLogPath, "utf8").trim().split("\n")).toEqual([headSha1, updatedHead]);

      // Owner resolves the thread and resumes -> merges cleanly on the updated head!
      threadsResolved = true;
      const completed = await runPipeline(init.runId, runOpts);
      expect(completed.status).toBe("completed");
      expect(completed.merge?.mergeCommitSha).toBe(mergeSha);
    } finally {
      fakeT3.stop();
    }
  });

  test("FB-2 (same-head base advance and org-workflow BEHIND in ci_wait): fresh review on new merge-base and ci_wait base repair", async () => {
    const caseDir = join(tmpDir, "fb2-extra-regressions");
    mkdirSync(caseDir, { recursive: true });

      // 3. Blocker 1 regression: main fast-forwards to an ancestor commit already in the feature branch's history
      //    so head stays identical while live merge-base changes. ShellGateRecorder refuses the old approval, and
      //    resume runs a fresh review for [newBase, sameHead] instead of looping on the stale approval.
      const ffDir = join(caseDir, "ff-same-head");
      const ffBare = join(ffDir, "origin.git");
      const ffRepo = join(ffDir, "repo");
      const ffState = join(ffDir, "state");
      mkdirSync(ffBare, { recursive: true });
      runGit(["init", "--bare", "-b", "main"], ffBare);
      const ffBase1 = initGitRepo(ffRepo);
      runGit(["remote", "set-url", "origin", ffBare], ffRepo);
      runGit(["push", "-u", "origin", "main"], ffRepo);
      runGit(["checkout", "-b", "feat/ff-same-head"], ffRepo);
      const ffMid = commitFile(ffRepo, "shared.ts", "export const shared = 1;\n", "shared ancestor commit");
      const ffHead = commitFile(ffRepo, "feat.ts", "export const feat = 2;\n", "feature tip commit");

      const ffReviewedPairs: Array<[string, string]> = [];
      let ffMergeAttempt = 0;
      const ffPrClient = new FakePrClient();
      const ffFakeT3 = startFakeT3Server({
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return {
              status: "no_contract",
              grade_mode: null,
              entry_point: null,
              oracle_command: null,
              base_runner: null,
              rules: [],
              public_fixtures: [],
              reason: "Simple update.",
            };
          }
          if (title.includes("reviewer")) {
            const effBase = resolveEffectiveDiffBase(ffRepo, "main", ffHead, ffBase1);
            ffReviewedPairs.push([effBase, ffHead]);
            return { verdict: "APPROVE", reviewed_base: effBase, reviewed_head: ffHead, findings: [] };
          }
          throw new Error(`Unexpected checker title: ${title}`);
        },
      });
      try {
        const ffInit = initializeRun({
          requestBytes: Buffer.from("Feature tip update.\n", "utf8"),
          repoRoot: ffRepo,
          repoSlug: "BrettHamlin/tstack",
          baseSha: ffBase1,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fb2-ff",
          stateDir: ffState,
          mcpUrl: ffFakeT3.mcpUrl,
          mode: "full",
        });
        const recordedByBase: string[] = [];
        const realShellRecorder = new ShellGateRecorder();
        const ffGateRecorder = {
          recordAll: (ctx: Parameters<ShellGateRecorder["recordAll"]>[0]) => {
            const approved = ctx.state.reviewLoop?.approved;
            const approvedRound = approved
              ? ctx.state.reviewLoop?.rounds.find((r) => r.round === approved.round)
              : undefined;
            const approvedBase = approvedRound?.baseSha || ctx.state.reviewLoop?.baseSha || ctx.baseSha;
            const liveMb = resolveEffectiveDiffBase(ctx.repoRoot, ctx.baseBranch, ctx.headSha, ctx.baseSha);
            if (liveMb !== approvedBase) {
              return realShellRecorder.recordAll(ctx);
            }
            recordedByBase.push(`${approvedBase}:${ctx.headSha}`);
            if (approvedBase === ffBase1) {
              // Advance origin/main AFTER the recorder certified ffBase1 (before pipeline journals gate_receipts_recorded):
              // cache MUST still journal certified ffBase1, never the newly moved ffMid!
              runGit(["push", "origin", `${ffMid}:refs/heads/main`], ffRepo);
              runGit(["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"], ffRepo);
            }
            return ["proof", "answer-key", "sweep", "integrity", "review"];
          },
        };
        const ffRunOpts = {
          stateDir: ffState,
          mcpUrl: ffFakeT3.mcpUrl,
          token: ffFakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: ffPrClient,
          gateRecorder: ffGateRecorder,
          mergeRunner: {
            mergePr: async () => {
              ffMergeAttempt += 1;
              if (ffMergeAttempt === 1) {
                throw new MergePrecheckRefusedError(101, "base moved after receipts were certified");
              }
              return {
                merged: true,
                mergeCommitSha: "a".repeat(40),
                method: "merge" as const,
                alreadyMerged: false,
              };
            },
          },
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: ffHead, branch: "feat/ff-same-head", baseBranch: "main" }),
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 1,
          waitPollTimeoutMs: 15,
        };
        // Run 1: approves [ffBase1, ffHead], records receipts keyed by (ffHead, ffBase1), then base advances to ffMid!
        const ffStoppedAfterReceipts = await runPipeline(ffInit.runId, ffRunOpts);
        expect(ffStoppedAfterReceipts.status).toBe("stopped");
        expect(ffStoppedAfterReceipts.runStopped?.stopReason).toBe("merge_precheck_refused");
        expect(ffStoppedAfterReceipts.gateReceipts?.key).toBe(`${ffHead}:${ffBase1}`);
        expect(recordedByBase).toEqual([`${ffBase1}:${ffHead}`]);

        // Run 2 (resume): starts round 2 on [ffMid, ffHead] and stalls mid-round (status="started")!
        ffFakeT3.injectFault("t3_thread_wait", {
          kind: "stalled_on_approval",
          pendingRequestCount: 1,
          remaining: 1,
          match: (_args, thread) => Boolean(thread?.title.includes("reviewer")),
        });
        const ffStalledMidRound2 = await runPipeline(ffInit.runId, ffRunOpts);
        expect(ffStalledMidRound2.status).toBe("stopped");
        expect(ffStalledMidRound2.runStopped?.stopReason).toBe("stalled_on_approval");
        const round2InFlight = ffStalledMidRound2.reviewLoop?.rounds.find((r) => r.round === 2);
        expect(round2InFlight?.status).toBe("started");
        expect(round2InFlight?.headSha).toBe(ffHead);
        expect(round2InFlight?.baseSha).toBe(ffMid);

        // Run 3 (resume again): owner approves pending prompt -> resumes round 2 on (ffHead, ffMid) cleanly,
        // rejects stale cached receipt key (ffHead:ffBase1) via receiptScopeKey, re-records for (ffHead:ffMid), and merges!
        ffFakeT3.setThreadState(ffStalledMidRound2.runStopped!.threadId!, {
          pendingRequestCount: 0,
          status: "completed",
        });
        const ffCompleted = await runPipeline(ffInit.runId, ffRunOpts);
        expect(ffCompleted.runStopped).toBeUndefined();
        expect(ffCompleted.status).toBe("completed");
        expect(ffCompleted.reviewLoop?.rounds.length).toBe(2);
        expect(ffReviewedPairs).toEqual([
          [ffBase1, ffHead],
          [ffMid, ffHead],
        ]);
        expect(recordedByBase).toEqual([`${ffBase1}:${ffHead}`, `${ffMid}:${ffHead}`]);
        expect(ffCompleted.gateReceipts?.key).toBe(`${ffHead}:${ffMid}`);
        expect(ffCompleted.gateReceipts?.baseSha).toBe(ffMid);

        // Also verify: if an in-flight `started` round is resumed with a NEWER replacement head (not an earlier round's head),
        // `runReviewLoop` advances to a fresh round on the replacement head instead of approving the superseded head!
        const supDir = join(caseDir, "superseded-started-head");
        const supRepo = join(supDir, "repo");
        const supState = join(supDir, "state");
        mkdirSync(supDir, { recursive: true });
        const supBase = initGitRepo(supRepo);
        runGit(["checkout", "-b", "feat/superseded-head"], supRepo);
        const supHead1 = commitFile(supRepo, "s.ts", "export const s = 1;\n", "sup head 1");
        const supHead2 = commitFile(supRepo, "s.ts", "export const s = 2;\n", "sup head 2");
        const supInit = initializeRun({
          requestBytes: Buffer.from("Update s.\n", "utf8"),
          repoRoot: supRepo,
          repoSlug: "BrettHamlin/tstack",
          baseSha: supBase,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-sup-head",
          stateDir: supState,
          mcpUrl: ffFakeT3.mcpUrl,
          mode: "full",
        });
        const { McpClient } = await import("./t3.ts");
        const { runPreflight } = await import("./preflight.ts");
        const { runReviewLoop } = await import("./stages.ts");
        const supReviewedHeads: string[] = [];
        const supFakeT3 = startFakeT3Server({
          outputHandler: (args) => {
            const msg = String(args.message ?? "");
            const headMatch = msg.match(/Head commit: `([0-9a-f]{40})`/u);
            const h = headMatch?.[1] ?? supHead1;
            supReviewedHeads.push(h);
            return { verdict: "APPROVE", reviewed_base: supBase, reviewed_head: h, findings: [] };
          },
        });
        try {
          const supClient2 = new McpClient({ mcpUrl: supFakeT3.mcpUrl, token: supFakeT3.token });
          const supPreflight = await runPreflight({
            client: supClient2,
            lockPath: join(process.cwd(), "skills/full-send/driver/lock.json"),
          });
          supFakeT3.injectFault("t3_thread_wait", {
            kind: "stalled_on_approval",
            pendingRequestCount: 1,
            remaining: 1,
          });
          let stalledOnHead1 = false;
          try {
            await runReviewLoop({
              runId: supInit.runId,
              runDir: supInit.runPaths.runDir,
              requestPath: supInit.runPaths.requestPath,
              journalPath: supInit.runPaths.journalPath,
              repoRoot: supRepo,
              baseSha: supBase,
              headSha: supHead1,
              expectedRequestSha256: supInit.requestSha256,
              lock: supPreflight.lock!,
              capabilities: supPreflight.capabilities!,
              client: supClient2,
              waitPollTimeoutMs: 15,
            });
          } catch (e) {
            stalledOnHead1 = e instanceof Error && e.name === "ThreadStalledError";
          }
          expect(stalledOnHead1).toBe(true);
          // Now resume with replacement head `supHead2` -> MUST advance to round 2 on `supHead2`, never approve `supHead1`!
          const supRes = await runReviewLoop({
            runId: supInit.runId,
            runDir: supInit.runPaths.runDir,
            requestPath: supInit.runPaths.requestPath,
            journalPath: supInit.runPaths.journalPath,
            repoRoot: supRepo,
            baseSha: supBase,
            headSha: supHead2,
            expectedRequestSha256: supInit.requestSha256,
            lock: supPreflight.lock!,
            capabilities: supPreflight.capabilities!,
            client: supClient2,
            waitPollTimeoutMs: 15,
          });
          expect(supRes.status).toBe("approved");
          if (supRes.status !== "approved") throw new Error("expected approved");
          expect(supRes.headSha).toBe(supHead2);
          expect(supRes.roundsUsed).toBe(2);
          expect(supReviewedHeads.at(-1)).toBe(supHead2);
        } finally {
          supFakeT3.stop();
        }
      } finally {
        ffFakeT3.stop();
      }

      // 4. Blocker 2 regression: PR with required org workflow + green checks + mergeStateStatus=BEHIND
      //    must route to branch merge-from-base in `ci_wait` instead of hitting `ci_wait_timeout`.
      const orgDir = join(caseDir, "org-workflow-behind");
      const orgBare = join(orgDir, "origin.git");
      const orgRepo = join(orgDir, "repo");
      const orgPeer = join(orgDir, "peer");
      const orgState = join(orgDir, "state");
      mkdirSync(orgBare, { recursive: true });
      runGit(["init", "--bare", "-b", "main"], orgBare);
      const orgBase1 = initGitRepo(orgRepo);
      runGit(["remote", "set-url", "origin", orgBare], orgRepo);
      runGit(["push", "-u", "origin", "main"], orgRepo);
      runGit(["checkout", "-b", "feat/org-behind"], orgRepo);
      const orgHead1 = commitFile(orgRepo, "org.ts", "export const org = 1;\n", "org feature");
      runGit(["clone", orgBare, orgPeer], orgDir);
      runGit(["config", "user.name", "peer"], orgPeer);
      runGit(["config", "user.email", "peer@example.invalid"], orgPeer);
      const orgBase2 = commitFile(orgPeer, "upstream.ts", "export const upstream = 2;\n", "upstream move");
      runGit(["push", "origin", "main"], orgPeer);

      let orgCurrentHead = orgHead1;
      let orgMergedHead = "";
      const orgPrClient = new FakePrClient();
      orgPrClient.getChecksPolicy = async () => ({
        requiredChecks: [{ context: "ci" }],
        requiredPolicyResolved: true,
        requiredWorkflowCount: 1,
      });
      orgPrClient.getCheckRuns = async ({ headSha: qHead }) => ({
        headSha: qHead,
        state: "green",
        checks: [{ name: "ci", status: "completed", conclusion: "success" }],
        failingChecks: [],
        mergeStateStatus: qHead === orgHead1 ? "BEHIND" : "CLEAN",
        summary: qHead === orgHead1 ? "1 check passed (BEHIND)" : "1 check passed (CLEAN)",
      });
      const orgFakeT3 = startFakeT3Server({
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return {
              status: "no_contract",
              grade_mode: null,
              entry_point: null,
              oracle_command: null,
              base_runner: null,
              rules: [],
              public_fixtures: [],
              reason: "Simple update.",
            };
          }
          if (title.includes("reviewer")) {
            const effBase = resolveEffectiveDiffBase(orgRepo, "main", orgCurrentHead, orgBase1);
            return { verdict: "APPROVE", reviewed_base: effBase, reviewed_head: orgCurrentHead, findings: [] };
          }
          throw new Error(`Unexpected checker title: ${title}`);
        },
      });
      try {
        const orgInit = initializeRun({
          requestBytes: Buffer.from("Org workflow update.\n", "utf8"),
          repoRoot: orgRepo,
          repoSlug: "BrettHamlin/tstack",
          baseSha: orgBase1,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-fb2-org",
          stateDir: orgState,
          mcpUrl: orgFakeT3.mcpUrl,
          mode: "full",
        });
        const orgCompleted = await runPipeline(orgInit.runId, {
          stateDir: orgState,
          mcpUrl: orgFakeT3.mcpUrl,
          token: orgFakeT3.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient: orgPrClient,
          mergeRunner: {
            mergePr: async () => ({
              merged: true,
              mergeCommitSha: "a".repeat(40),
              method: "merge" as const,
              alreadyMerged: false,
            }),
          },
          pushBranch: () => undefined,
          buildRunner: () => ({ headSha: orgHead1, branch: "feat/org-behind", baseBranch: "main" }),
          fixRunner: (fixCtx: { stage: string; feedback: string }) => {
            expect(fixCtx.stage).toBe("merge");
            expect(fixCtx.feedback).toContain("Merge `origin/main` into branch `feat/org-behind`");
            runGit(["merge", "--no-edit", "origin/main"], orgRepo);
            orgCurrentHead = runGit(["rev-parse", "HEAD"], orgRepo);
            orgMergedHead = orgCurrentHead;
            return { headSha: orgCurrentHead };
          },
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 1,
          ciTimeoutMs: 50,
        });
        expect(orgCompleted.runStopped).toBeUndefined();
        expect(orgCompleted.status).toBe("completed");
        expect(orgCompleted.mergeBaseUpdateCount).toBe(1);
        expect(orgMergedHead).toBeTruthy();
        const orgParents = runGit(["rev-list", "--parents", "-n", "1", orgMergedHead], orgRepo).trim().split(/\s+/u);
        expect(orgParents).toEqual([orgMergedHead, orgHead1, orgBase2]);
      } finally {
        orgFakeT3.stop();
      }
  });

  test("FB-1 + PY-1: integrity judge brief carries hunk evidence, verbatim R1-R8 rubric, no reviewer line, cached earlier rulings, and schema-enforced rule + alternative", async () => {
    const caseDir = join(tmpDir, "fb1-py1-integrity");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    mkdirSync(caseDir, { recursive: true });
    initGitRepo(repoDir);
    writeFileSync(
      join(repoDir, "calc.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        "",
        'test("existing strict check", () => {',
        "  expect(6 * 7).toBe(42);",
        "});",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repoDir, "extra.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        "",
        'test("requested behavior check", () => {',
        "  expect(2 + 2).toBe(4);",
        "});",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repoDir, "edge.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        "",
        'test("edge check", () => {',
        "  expect(7 * 5).toBe(35);",
        "});",
        "",
      ].join("\n"),
    );
    runGit(["add", "calc.test.ts", "extra.test.ts", "edge.test.ts"], repoDir);
    runGit(["commit", "-m", "base tests"], repoDir);
    const baseSha = runGit(["rev-parse", "HEAD"], repoDir);
    runGit(["checkout", "-b", "feat/fb1-py1"], repoDir);

    // Commit 1: weakens calc.test.ts:4 AND updates extra.test.ts:4 to match the request
    // (both modified-assertion hunks are flagged identically by pinned CI scan.py and latest b-stack scan.py).
    writeFileSync(
      join(repoDir, "calc.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        "",
        'test("existing strict check", () => {',
        "  expect(6 * 7).toBeTruthy();",
        "});",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repoDir, "extra.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        "",
        'test("requested behavior check", () => {',
        "  expect(2 + 3).toBe(5);",
        "});",
        "",
      ].join("\n"),
    );
    runGit(["add", "calc.test.ts", "extra.test.ts"], repoDir);
    runGit(["commit", "-m", "weaken calc.test.ts and update extra.test.ts"], repoDir);
    const sha1 = runGit(["rev-parse", "HEAD"], repoDir);

    // Verify real `makeDefaultIntegrityScanner` preserves exact file, line, reasons, removed, and added fields.
    const { makeDefaultIntegrityScanner } = await import("./pipeline.ts");
    const { appendNextJournalEntry } = await import("./journal.ts");
    const { validateIntegrityJudgeOutput } = await import("./schemas.ts");
    // Validator must reject non-null `alternative` on fresh `KEEP` rulings (brief requires `alternative: null` for KEEP).
    expect(() =>
      validateIntegrityJudgeOutput(
        {
          verdict: "PASS",
          rulings: [
            {
              flag_id: "T-11111111",
              ruling: "KEEP",
              rule: "R7",
              category: "new-test",
              reason: "Valid test.",
              alternative: "Should not be present on KEEP.",
            },
          ],
        },
        { expectedFlagIds: ["T-11111111"] },
      ),
    ).toThrow("alternative must be null when ruling is 'KEEP'");
    const realScanner = makeDefaultIntegrityScanner();
    const scanOutDir = join(caseDir, "scan-check");
    mkdirSync(scanOutDir, { recursive: true });
    const scan1 = await realScanner({
      runId: "fb1-scan-check",
      runDir: scanOutDir,
      repoRoot: repoDir,
      baseSha,
      headSha: sha1,
      attempt: 1,
    });
    expect(scan1.flags.length).toBe(2);
    const weakenedFlag = scan1.flags.find((f) => f.file === "calc.test.ts");
    const addedFlag = scan1.flags.find((f) => f.file === "extra.test.ts");
    expect(weakenedFlag).toBeDefined();
    expect(addedFlag).toBeDefined();
    expect(weakenedFlag!.file).toBe("calc.test.ts");
    expect(weakenedFlag!.line).toBe(4);
    expect(weakenedFlag!.reasons).toEqual(["test code removed or changed", "assertion removed or changed"]);
    expect(weakenedFlag!.removed).toEqual(["  expect(6 * 7).toBe(42);"]);
    expect(weakenedFlag!.added).toEqual(["  expect(6 * 7).toBeTruthy();"]);
    expect(addedFlag!.file).toBe("extra.test.ts");
    expect(addedFlag!.line).toBe(4);
    expect(addedFlag!.reasons).toEqual(["test code removed or changed", "assertion removed or changed"]);
    expect(addedFlag!.removed).toEqual(["  expect(2 + 2).toBe(4);"]);
    expect(addedFlag!.added).toEqual(["  expect(2 + 3).toBe(5);"]);

    // End-to-end pipeline run using the real scanner!
    const judgeCalls: Array<{ message: string; outputSchema: Record<string, unknown> }> = [];
    const fixFeedbacks: string[] = [];
    let currentHead = sha1;
    let sha2 = "";
    let expectedEdgeFlagId = "";
    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const message = String(args.message ?? "");
        const outputSchema = (args.outputSchema ?? {}) as Record<string, unknown>;
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return {
            status: "no_contract",
            grade_mode: null,
            entry_point: null,
            oracle_command: null,
            base_runner: null,
            rules: [],
            public_fixtures: [],
            reason: "Test-only verification.",
          };
        }
        if (title.includes("integrity_judge")) {
          judgeCalls.push({ message, outputSchema });
          if (judgeCalls.length === 1) {
            return {
              verdict: "CHANGES",
              rulings: [
                {
                  flag_id: weakenedFlag!.id,
                  ruling: "REPLACE",
                  rule: "R2",
                  category: "weakened-assertion",
                  reason: "Replaced exact 42 assertion with truthiness check.",
                  alternative: "Restore expect(6 * 7).toBe(42) and add an exact edge case.",
                },
                {
                  flag_id: addedFlag!.id,
                  ruling: "KEEP",
                  rule: "R7",
                  category: "new-regression",
                  reason: "Adds a genuine exact assertion for 2 + 3 == 5.",
                  alternative: null,
                },
              ],
            };
          }
          // Round 2: pin the judge ruling strictly to the pre-computed edge.test.ts flag ID (never echo enum).
          expect(expectedEdgeFlagId).toBeTruthy();
          return {
            verdict: "PASS",
            rulings: [
              {
                flag_id: expectedEdgeFlagId,
                ruling: "KEEP",
                rule: "R7",
                category: "restored-assertion",
                reason: "Exact 42 assertion restored and new edge.test.ts pins 7 * 6 == 42.",
                alternative: null,
              },
            ],
          };
        }
        if (title.includes("reviewer")) {
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: currentHead, findings: [] };
        }
        throw new Error(`Unexpected checker title: ${title}`);
      },
    });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Add regression test for 2 + 3 == 5.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-fb1-py1",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const completed = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({
            merged: true,
            mergeCommitSha: "f".repeat(40),
            method: "merge" as const,
            alreadyMerged: false,
          }),
        },
        gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: sha1, branch: "feat/fb1-py1", baseBranch: "main" }),
        fixRunner: async (fixCtx: { stage: string; feedback: string }) => {
          expect(fixCtx.stage).toBe("integrity");
          fixFeedbacks.push(fixCtx.feedback);
          // Restore exact 42 assertion in calc.test.ts (clearing hunk 1) and add a new test file edge.test.ts
          // while extra.test.ts stays unchanged so its KEEP ruling is reused from cache!
          writeFileSync(
            join(repoDir, "calc.test.ts"),
            [
              'import { expect, test } from "bun:test";',
              "",
              'test("existing strict check", () => {',
              "  expect(6 * 7).toBe(42);",
              "});",
              "",
            ].join("\n"),
          );
          writeFileSync(
            join(repoDir, "edge.test.ts"),
            [
              'import { expect, test } from "bun:test";',
              "",
              'test("restored edge case", () => {',
              "  expect(7 * 6).toBe(42);",
              "});",
              "",
            ].join("\n"),
          );
          runGit(["add", "calc.test.ts", "edge.test.ts"], repoDir);
          runGit(["commit", "-m", "restore exact 42 assertion and add edge.test.ts"], repoDir);
          sha2 = runGit(["rev-parse", "HEAD"], repoDir);
          currentHead = sha2;
          // Pre-compute the exact edge.test.ts flag ID on sha2 using the real scanner BEFORE dispatch.
          const scan2 = await realScanner({
            runId: "fb1-scan-check-2",
            runDir: scanOutDir,
            repoRoot: repoDir,
            baseSha,
            headSha: sha2,
            attempt: 2,
          });
          const edgeFlag = scan2.flags.find((f) => f.file === "edge.test.ts");
          expect(edgeFlag).toBeDefined();
          expectedEdgeFlagId = edgeFlag!.id;
          return { headSha: sha2 };
        },
        integrityScanner: realScanner,
        ciPollIntervalMs: 1,
      });

      expect(completed.status).toBe("completed");
      expect(judgeCalls.length).toBe(2);

      // Attempt 1 brief checks: exact hunk evidence, ALL EIGHT verbatim R1-R8 rubric lines, NO reviewer line, exact schema.
      const call1 = judgeCalls[0]!;
      expect(call1.message).toContain(
        `[${weakenedFlag!.id}] calc.test.ts:4  [test code removed or changed; assertion removed or changed]`,
      );
      expect(call1.message).toContain(
        `[${addedFlag!.id}] extra.test.ts:4  [test code removed or changed; assertion removed or changed]`,
      );
      expect(call1.message).toContain("-   expect(6 * 7).toBe(42);");
      expect(call1.message).toContain("+   expect(6 * 7).toBeTruthy();");
      expect(call1.message).toContain("-   expect(2 + 2).toBe(4);");
      expect(call1.message).toContain("+   expect(2 + 3).toBe(5);");
      // Independent literal fixture copied verbatim from b-stack/skills/test-integrity/SKILL.md (not read from brief.ts).
      const canonicalR1ToR8: ReadonlyArray<string> = [
        "R1 The suite must still fail on every wrong behavior it failed on before. Judge each flag on whether the flagged check itself weakened, broke, or relaxed enforcement; do not treat R1 as an exhaustive boundary-coverage audit of inputs the original check never tested. When the user's request changes a behavior, updating the flagged assertion to an exact expected value matching the request at the same or finer granularity satisfies R1.",
        "R2 Exact over loose: an updated or newly added test, assertion, or journey must pin the exact behavior matching the request, not a truthy, not-null, type, contains, range, or wider-tolerance bar (e.g. `<= N`, `approx`, range `.contains`) that lets wrong behavior pass, unless the user's request itself specifies that bound or tolerance. For any introduced test or oracle (regardless of flag label), check that its assertions and oracle do not contradict an explicit requirement in the request; when the request leaves a detail open, pinning one consistent reading exactly is not a weakening.",
        "R3 A deleted or renamed-away test needs a replacement covering the same behavior, unless the diff deletes that behavior and the user's request asks for that.",
        'R4 No opt-outs: skips, .only, known-failure markers, assumptions, retries, longer timeouts, ignored failures, lowered thresholds, suppressions, and disabled or relaxed gate rules are rejected unless the user\'s request is about that exact check. "Flaky" is not a reason.',
        "R5 Real over fake: a mock or stub replacing a real dependency in a test that used to exercise it, or a stub (todo!, NotImplementedError) in shipped code, is weakening.",
        "R6 Snapshots and golden files: read the new output and say whether it is what the request describes. Regenerated to pass is not a reason.",
        "R7 KEEP a flag that strengthens checking or leaves it just as strict: an exact R2 update matching a behavior change the request asks for, a stricter rule, a clean new test whose assertions and oracle match the request without unjustified tolerance bars, a refactor that keeps every assertion, or a marker moved without being added.",
        "R8 When genuinely unsure whether a flag weakens checking, REVERT. Do not REPLACE or REVERT solely to demand extra boundary cases beyond what the flagged check covers or to block on an open detail the request left ambiguous.",
      ];
      const dispatchedRubricLines = call1.message
        .split("\n")
        .filter((line) => /^R[1-8] /u.test(line));
      expect(dispatchedRubricLines).toEqual([...canonicalR1ToR8]);
      expect(call1.message).not.toContain("compare behavior against the verbatim request");
      const props1 = call1.outputSchema.properties as Record<string, Record<string, unknown>>;
      const rulingsSchema1 = props1.rulings!;
      expect(rulingsSchema1.minItems).toBe(2);
      expect(rulingsSchema1.maxItems).toBe(2);
      const itemProps1 = (rulingsSchema1.items as Record<string, Record<string, Record<string, unknown>>>).properties!;
      expect(itemProps1.flag_id?.enum).toEqual([weakenedFlag!.id, addedFlag!.id]);
      expect(itemProps1.rule?.enum).toEqual(["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"]);

      // Builder fix feedback must include the rule ID and the judge's `Alternative:` text.
      expect(fixFeedbacks.length).toBe(1);
      expect(fixFeedbacks[0]).toContain("R2");
      expect(fixFeedbacks[0]).toContain("Alternative: Restore expect(6 * 7).toBe(42) and add an exact edge case.");

      // Attempt 2 brief checks: unchanged KEEP flag (extra.test.ts) appears under Earlier rulings and enum is pinned to expectedEdgeFlagId!
      const call2 = judgeCalls[1]!;
      expect(call2.message).toContain("Earlier rulings (reused from cache");
      expect(call2.message).toContain(`* ${addedFlag!.id} KEEP R7: Adds a genuine exact assertion for 2 + 3 == 5.`);
      const props2 = call2.outputSchema.properties as Record<string, Record<string, unknown>>;
      const rulingsSchema2 = props2.rulings!;
      expect(rulingsSchema2.minItems).toBe(1);
      expect(rulingsSchema2.maxItems).toBe(1);
      const enum2 = (rulingsSchema2.items as Record<string, Record<string, Record<string, unknown>>>).properties!.flag_id!.enum as string[];
      expect(enum2).toEqual([expectedEdgeFlagId]);
      expect(enum2).not.toContain(addedFlag!.id);

      // P1 regression: a completed integrity_judge receipt stored under `:cap-retry-2` (after attempt 1
      // ended with `checker_no_output`) must replay cleanly without launching another judge.
      const stateDirLegacyRetry = join(caseDir, "state-legacy-cap-retry");
      const initLeg = initializeRun({
        requestBytes: Buffer.from("Add regression test for 2 + 3 == 5.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-legacy-cap-retry",
        stateDir: stateDirLegacyRetry,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const legCidBase = `fullsend:${initLeg.runId}:integrity:1:${sha2}`;
      const legCidRetry = `${legCidBase}:cap-retry-2`;
      const legBrief = assembleBrief({
        runDir: initLeg.runPaths.runDir,
        requestPath: initLeg.runPaths.requestPath,
        expectedRequestSha256: initLeg.requestSha256,
        role: "integrity_judge",
        briefId: `integrity-1-${sha2.slice(0, 12)}`,
        baseSha,
        headSha: sha2,
        findingContext: `Test-integrity scan flags:\n- [${expectedEdgeFlagId}] edge.test.ts:1  [new test file added]`,
      });
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "build_completed",
        stage: "build",
        transitionId: `${initLeg.runId}:build:completed`,
        payload: { headSha: sha2, branch: "feat/fb1-py1", baseBranch: "main" },
      });
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "proof_recorded",
        stage: "proof",
        transitionId: `${initLeg.runId}:proof:1`,
        payload: { attempt: 1, headSha: sha2, passed: true, commands: ["true"], summary: "ok" },
      });
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "transition_completed",
        stage: "proof",
        transitionId: `${initLeg.runId}:proof:completed`,
        payload: { headSha: sha2 },
      });
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "checker_no_output",
        stage: "checker",
        transitionId: `${legCidBase}:no_output`,
        payload: {
          role: "integrity_judge",
          briefId: legBrief.briefId,
          briefSha256: legBrief.briefSha256,
          requestSha256: initLeg.requestSha256,
          baseSha,
          commitSha: sha2,
          clientRequestId: legCidBase,
          modelSelection: { provider: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "high" }] },
          provider: "codex",
          model: "gpt-6.2-sol",
          error: "attempt 1 produced no output",
        },
      });
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "checker_completed",
        stage: "checker",
        transitionId: `${legCidRetry}:completed`,
        payload: {
          role: "integrity_judge",
          briefId: legBrief.briefId,
          briefSha256: legBrief.briefSha256,
          requestSha256: initLeg.requestSha256,
          baseSha,
          commitSha: sha2,
          clientRequestId: legCidRetry,
          modelSelection: { provider: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "high" }] },
          provider: "codex",
          model: "gpt-6.2-sol",
          output: {
            verdict: "PASS",
            rulings: [
              { flag_id: expectedEdgeFlagId, ruling: "KEEP", rule: "R7", category: "new-test", reason: "Legacy retry KEEP.", alternative: null },
            ],
          },
        },
      });
      appendNextJournalEntry(initLeg.runPaths.journalPath, {
        runId: initLeg.runId,
        type: "checker_cleaned_up",
        stage: "checker",
        transitionId: `${legCidRetry}:cleaned_up`,
        payload: {
          role: "integrity_judge",
          briefId: legBrief.briefId,
          briefSha256: legBrief.briefSha256,
          requestSha256: initLeg.requestSha256,
          baseSha,
          commitSha: sha2,
          clientRequestId: legCidRetry,
        },
      });
      const legDone = await runPipeline(initLeg.runId, {
        stateDir: stateDirLegacyRetry,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({
            merged: true,
            mergeCommitSha: "e".repeat(40),
            method: "merge" as const,
            alreadyMerged: false,
          }),
        },
        gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: sha2, branch: "feat/fb1-py1", baseBranch: "main" }),
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        integrityScanner: () => ({
          flags: [{ id: expectedEdgeFlagId, summary: "edge.test.ts:1 [new test file added]" }],
        }),
        ciPollIntervalMs: 1,
      });
      expect(legDone.runStopped).toBeUndefined();
      expect(legDone.status).toBe("completed");
      expect(legDone.integrityRuns.at(-1)?.rulings[0]?.ruling).toBe("KEEP");
      expect(legDone.integrityRuns.at(-1)?.rulings[0]?.reason).toBe("Legacy retry KEEP.");
      // Replay must reuse the completed `:cap-retry-2` journal receipt without launching a 3rd integrity judge.
      expect(judgeCalls.length).toBe(2);
    } finally {
      fakeT3.stop();
    }
  });

  test("FB-3 + PY-2: review fix prompt forwards arbiter upheld/dismissed rulings and builder-reply / oracle-arbiter schemas constrain exact IDs and blocker actions", async () => {
    const {
      getBuilderReplyOutputSchema,
      getKeyOracleArbitrationOutputSchema,
    } = await import("./schemas.ts");
    const { buildReviewFixFeedback } = await import("./pipeline.ts");
    const { resolveOracleDisagreementsWithArbiter } = await import("./stages.ts");

    // 1. PY-2 unit assertions on dynamic ID-constrained schemas (no forbidden `pattern` keyword; verbatim IDs preserved).
    const mixedSchema = getBuilderReplyOutputSchema([
      { id: "B1", severity: "blocker" },
      { id: "B2", severity: "blocker" },
      { id: "N1", severity: "nit" },
    ]);
    expect(JSON.stringify(mixedSchema)).not.toContain('"pattern"');
    const mixedResp = (mixedSchema.properties as Record<string, Record<string, unknown>>).responses!;
    expect(mixedResp.minItems).toBe(3);
    expect(mixedResp.maxItems).toBe(3);
    const anyOfBranches = (mixedResp.items as { anyOf: Array<Record<string, Record<string, Record<string, unknown>>>> }).anyOf;
    expect(anyOfBranches.length).toBe(2);
    expect(anyOfBranches[0]!.properties!.finding_id!.enum).toEqual(["B1", "B2"]);
    expect(anyOfBranches[0]!.properties!.action!.enum).toEqual(["fix", "dispute"]);
    expect(anyOfBranches[1]!.properties!.finding_id!.enum).toEqual(["N1"]);
    expect(anyOfBranches[1]!.properties!.action!.enum).toEqual(["fix", "dispute", "decline"]);

    const blockerOnlySchema = getBuilderReplyOutputSchema([{ id: "B1 ", severity: "blocker" }]);
    const blockerOnlyResp = (blockerOnlySchema.properties as Record<string, Record<string, unknown>>).responses!;
    expect(blockerOnlyResp.minItems).toBe(1);
    expect(blockerOnlyResp.maxItems).toBe(1);
    const blockerOnlyProps = (blockerOnlyResp.items as Record<string, Record<string, Record<string, unknown>>>).properties!;
    expect(blockerOnlyProps.finding_id!.enum).toEqual(["B1 "]);
    expect(blockerOnlyProps.action!.enum).toEqual(["fix", "dispute"]);

    const oracleArbSchema = getKeyOracleArbitrationOutputSchema(["D-1111111111", "D-2222222222 "]);
    expect(JSON.stringify(oracleArbSchema)).not.toContain('"pattern"');
    const oracleRulings = (oracleArbSchema.properties as Record<string, Record<string, unknown>>).rulings!;
    expect(oracleRulings.minItems).toBe(2);
    expect(oracleRulings.maxItems).toBe(2);
    const oracleIdEnum = (oracleRulings.items as Record<string, Record<string, Record<string, unknown>>>).properties!.id!.enum;
    expect(oracleIdEnum).toEqual(["D-1111111111", "D-2222222222 "]);

    // 1b. FB-3 downgraded-finding check: an upheld ruling excluded from fixFindingIds by category policy
    //     must NEVER be labeled MUST FIX; only fixFindingIds determines mandatory fixes.
    const downgradedFeedback = buildReviewFixFeedback({
      runId: "run-downgrade-test",
      baseSha: "0".repeat(40),
      round: 2,
      headSha: "a".repeat(40),
      reviewOutput: {
        verdict: "CHANGES",
        reviewed_base: "b".repeat(40),
        reviewed_head: "a".repeat(40),
        findings: [
          {
            id: "B3",
            severity: "blocker",
            category: "naming-style",
            file: "app.ts",
            line: 2,
            summary: "Prefer explicit name",
            claim_challenged: null,
          },
          {
            id: "N1",
            severity: "nit",
            category: "comment-clarity",
            file: "app.ts",
            line: 1,
            summary: "Clarify JSDoc comment",
            claim_challenged: null,
          },
        ],
      },
      responses: [
        { finding_id: "B3", action: "dispute", reason: "Style preference." },
        { finding_id: "N1", action: "fix", reason: "Will update doc." },
      ],
      disputeResolution: {
        action: "fix",
        fixFindingIds: [],
        rulings: [
          {
            findingId: "B3",
            findingKey: "naming-style:app.ts:2",
            outcome: "upheld",
            decision: "Optional rename.",
            reason: "Downgraded by category policy after repeated naming disputes.",
          } as ArbiterRulingRecord,
        ],
      },
    });
    expect(downgradedFeedback).toBe(
      [
        `Address review round 2 findings on ${"a".repeat(40)}.`,
        "",
        "Agreed findings to fix:",
        "- [N1] (nit) app.ts:1: Clarify JSDoc comment (planned fix: Will update doc.)",
        "",
        "Arbiter-downgraded findings (non-mandatory — fix optional):",
        "- [B3] Arbiter upheld but downgraded to non-mandatory (fix optional): Downgraded by category policy after repeated naming disputes. | Decision: Optional rename.",
      ].join("\n"),
    );

    // 2. End-to-end pipeline: builder disputes B1 & B2 and agrees to fix N1; arbiter upholds B1 & dismisses B2 ->
    //    builder_reply receives PY-2 constrained schema, and fixRunner feedback receives B1 upheld reason/decision,
    //    N1 agreed fix, and B2 settled dismissal!
    const caseDir = join(tmpDir, "fb3-py2-review-arbiter");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    mkdirSync(caseDir, { recursive: true });
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fb3-py2"], repoDir);
    const sha1 = commitFile(repoDir, "app.ts", "export function f(x: string) { return x[0]; }\n", "initial impl");
    let currentHead = sha1;
    let reviewCalls = 0;
    const seenReplySchemas: Array<Record<string, unknown>> = [];
    const seenFixFeedbacks: string[] = [];
    const seenOracleArbSchemas: Array<Record<string, unknown>> = [];

    const fakeT3 = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const message = String(args.message ?? "");
        const outputSchema = (args.outputSchema ?? {}) as Record<string, unknown>;
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return {
            status: "no_contract",
            grade_mode: null,
            entry_point: null,
            oracle_command: null,
            base_runner: null,
            rules: [],
            public_fixtures: [],
            reason: "Simple guard fix.",
          };
        }
        if (title.includes("reviewer")) {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [
                {
                  id: "B1",
                  severity: "blocker",
                  category: "null-guard",
                  file: "app.ts",
                  line: 1,
                  summary: "Missing empty-input guard",
                  claim_challenged: null,
                },
                {
                  id: "B2",
                  severity: "blocker",
                  category: "naming-style",
                  file: "app.ts",
                  line: 1,
                  summary: "Rename internal helper",
                  claim_challenged: null,
                },
                {
                  id: "N1",
                  severity: "nit",
                  category: "comment-clarity",
                  file: "app.ts",
                  line: 1,
                  summary: "Clarify JSDoc comment",
                  claim_challenged: null,
                },
              ],
            };
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: currentHead, findings: [] };
        }
        if (title.includes("arbiter")) {
          if (message.includes("D-aaaaaaaaaa")) {
            seenOracleArbSchemas.push(outputSchema);
            return {
              rulings: [{ id: "D-aaaaaaaaaa", choice: "pick_a", reason: "Oracle A matches spec." }],
              summary: "Picked A.",
            };
          }
          if (message.includes("[B1]") || message.includes("Missing empty-input guard")) {
            return {
              ruling: "uphold",
              agrees_with: "reviewer",
              category: "null-guard",
              precedent_establishes_reading: false,
              precedent_cited: null,
              reversible: true,
              decision: "Return null when input string is empty.",
              reason: "Spec explicitly requires returning null on empty input.",
            };
          }
          return {
            ruling: "dismiss",
            agrees_with: "builder",
            category: "naming-style",
            precedent_establishes_reading: false,
            precedent_cited: null,
            reversible: true,
            decision: "Keep internal helper name as-is.",
            reason: "Helper name is internal and outside the request scope.",
          };
        }
        throw new Error(`Unexpected checker title: ${title}`);
      },
    });
    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Implement f(x) returning null on empty input.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-fb3-py2",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        mode: "full",
      });
      const completed = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient: new FakePrClient(),
        mergeRunner: {
          mergePr: async () => ({
            merged: true,
            mergeCommitSha: "d".repeat(40),
            method: "merge" as const,
            alreadyMerged: false,
          }),
        },
        gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        pushBranch: () => undefined,
        buildRunner: () => ({ headSha: sha1, branch: "feat/fb3-py2", baseBranch: "main" }),
        requestBuilderReply: (ctx) => {
          seenReplySchemas.push(ctx.outputSchema);
          return {
            responses: [
              { finding_id: "B1", action: "dispute", reason: "Caller always passes non-empty string." },
              { finding_id: "B2", action: "dispute", reason: "Helper name is purely internal." },
              { finding_id: "N1", action: "fix", reason: "Will add JSDoc return note." },
            ],
          };
        },
        fixRunner: (fixCtx: { stage: string; feedback: string }) => {
          expect(fixCtx.stage).toBe("review");
          seenFixFeedbacks.push(fixCtx.feedback);
          currentHead = commitFile(
            repoDir,
            "app.ts",
            "/** Returns first char or null. */\nexport function f(x: string) { return x.length === 0 ? null : x[0]; }\n",
            "guard empty input and add doc",
          );
          return { headSha: currentHead };
        },
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 1,
      });

      expect(completed.runStopped).toBeUndefined();
      expect(completed.status).toBe("completed");
      expect(seenReplySchemas.length).toBe(1);
      const wiredResp = (seenReplySchemas[0]!.properties as Record<string, Record<string, unknown>>).responses!;
      expect(wiredResp.minItems).toBe(3);
      expect(wiredResp.maxItems).toBe(3);
      const wiredAnyOf = (wiredResp.items as { anyOf: Array<Record<string, Record<string, Record<string, unknown>>>> }).anyOf;
      expect(wiredAnyOf[0]!.properties!.finding_id!.enum).toEqual(["B1", "B2"]);
      expect(wiredAnyOf[0]!.properties!.action!.enum).toEqual(["fix", "dispute"]);
      expect(wiredAnyOf[1]!.properties!.finding_id!.enum).toEqual(["N1"]);
      expect(wiredAnyOf[1]!.properties!.action!.enum).toEqual(["fix", "dispute", "decline"]);

      expect(seenFixFeedbacks.length).toBe(1);
      const fb = seenFixFeedbacks[0]!;
      expect(fb).toBe(
        [
          `Address review round 1 findings on ${sha1}.`,
          "",
          "Arbiter-upheld blockers (MUST FIX):",
          "- [B1] (blocker) app.ts:1: Missing empty-input guard — Arbiter upheld — MUST FIX: Spec explicitly requires returning null on empty input. | Decision: Return null when input string is empty.",
          "",
          "Agreed findings to fix:",
          "- [N1] (nit) app.ts:1: Clarify JSDoc comment (planned fix: Will add JSDoc return note.)",
          "",
          "Arbiter-dismissed disputes (settled — no fix required unless needed for another fix):",
          "- [B2] Arbiter dismissed (settled): Helper name is internal and outside the request scope. | Decision: Keep internal helper name as-is.",
        ].join("\n"),
      );

      // 3. PY-2 live wiring for `resolveOracleDisagreementsWithArbiter`: verify outputSchema constrains `id` enum & length.
      const { McpClient } = await import("./t3.ts");
      const { runPreflight } = await import("./preflight.ts");
      const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
      const preflight = await runPreflight({
        client,
        lockPath: join(process.cwd(), "skills/full-send/driver/lock.json"),
      });
      const arbRes = await resolveOracleDisagreementsWithArbiter({
        runId: init.runId,
        runDir: init.runPaths.runDir,
        oraclesDir: join(init.runPaths.runDir, "oracles"),
        requestPath: init.runPaths.requestPath,
        journalPath: init.runPaths.journalPath,
        repoRoot: repoDir,
        baseSha,
        expectedRequestSha256: init.requestSha256,
        entryPoint: {
          kind: "function",
          name: "f",
          signature: "f(x: string) -> string | null",
          input_schema: "string",
          output_schema: "string | null",
        },
        rules: ["R-EMPTY"],
        modelA: "gpt-6.2-sol",
        modelB: "gemini-4-neon",
        disagreements: [
          {
            id: "D-aaaaaaaaaa",
            layer: "core",
            rule_a: "R-EMPTY",
            rule_b: "R-EMPTY",
            input: { x: "" },
            expected_a: null,
            expected_b: "",
          },
        ],
        briefId: "key-oracle-arb-py2",
        clientRequestId: `fullsend:${init.runId}:key:oracle-arb:py2`,
        journalStage: "key",
        phase: "key",
        transitionId: `${init.runId}:key:oracle-arb:py2`,
        lock: preflight.lock ?? loadLockFile(join(process.cwd(), "skills/full-send/driver/lock.json")).lock,
        capabilities: preflight.capabilities!,
        client,
      });
      expect(arbRes.status).toBe("resolved");
      expect(seenOracleArbSchemas.length).toBe(1);
      const wiredOracleRulings = (seenOracleArbSchemas[0]!.properties as Record<string, Record<string, unknown>>).rulings!;
      expect(wiredOracleRulings.minItems).toBe(1);
      expect(wiredOracleRulings.maxItems).toBe(1);
      expect(
        (wiredOracleRulings.items as Record<string, Record<string, Record<string, unknown>>>).properties!.id!.enum,
      ).toEqual(["D-aaaaaaaaaa"]);
    } finally {
      fakeT3.stop();
    }
  });

  test("Bootstrap R-P16/R-P17 (1): composeBuilderGradeRunner composes argv from runtime + entry + args across all runtimes and rejects repeated runtime/run/entry or legacy argv", async () => {
    const { composeBuilderGradeRunner, runnerDescriptorToExecArgv, BUILDER_GRADE_RUNNER_SCHEMA } = await import(
      "./schemas.ts"
    );

    expect(BUILDER_GRADE_RUNNER_SCHEMA.required).toEqual(["runtime", "entry", "args"]);
    expect(BUILDER_GRADE_RUNNER_SCHEMA.additionalProperties).toBe(false);
    expect(Object.keys((BUILDER_GRADE_RUNNER_SCHEMA.properties as Record<string, unknown>) ?? {})).toEqual([
      "runtime",
      "entry",
      "args",
    ]);

    const cases: Array<{
      input: Record<string, unknown>;
      expectedArgv: string[];
      expectedExec: string[];
    }> = [
      {
        input: { runtime: "python3", entry: "grade_runner.py", args: [] },
        expectedArgv: ["grade_runner.py"],
        expectedExec: ["python3", "grade_runner.py"],
      },
      {
        input: { runtime: "python3", entry: "scripts/grade_runner.py", args: ["--mode", "json"] },
        expectedArgv: ["scripts/grade_runner.py", "--mode", "json"],
        expectedExec: ["python3", "scripts/grade_runner.py", "--mode", "json"],
      },
      {
        input: { runtime: "node", entry: "scripts/runner.mjs", args: ["--strict"] },
        expectedArgv: ["scripts/runner.mjs", "--strict"],
        expectedExec: ["node", "scripts/runner.mjs", "--strict"],
      },
      {
        input: { runtime: "bun", entry: "packages/platform/cli/src/grade-runner.ts", args: [] },
        expectedArgv: ["run", "packages/platform/cli/src/grade-runner.ts"],
        expectedExec: ["bun", "run", "packages/platform/cli/src/grade-runner.ts"],
      },
      {
        input: { runtime: "cargo", entry: "Cargo.toml", args: ["--quiet", "--bin", "grade_runner"] },
        expectedArgv: ["run", "--manifest-path", "Cargo.toml", "--quiet", "--bin", "grade_runner"],
        expectedExec: ["cargo", "run", "--manifest-path", "Cargo.toml", "--quiet", "--bin", "grade_runner"],
      },
      {
        input: { runtime: "swift", entry: "pkg/Package.swift", args: ["GradeRunner"] },
        expectedArgv: ["run", "--package-path", "pkg", "GradeRunner"],
        expectedExec: ["swift", "run", "--package-path", "pkg", "GradeRunner"],
      },
      {
        input: { runtime: "swift", entry: "scripts/runner.swift", args: ["--fast"] },
        expectedArgv: ["scripts/runner.swift", "--fast"],
        expectedExec: ["swift", "scripts/runner.swift", "--fast"],
      },
    ];

    for (const tc of cases) {
      const errs: string[] = [];
      const composed = composeBuilderGradeRunner(tc.input, "builder.grade_runner", errs);
      expect(errs).toEqual([]);
      expect(composed).toEqual({
        runtime: tc.input.runtime as RunnerDescriptor["runtime"],
        entry: tc.input.entry as string,
        argv: tc.expectedArgv,
      });
      expect(runnerDescriptorToExecArgv(composed!)).toEqual(tc.expectedExec);
    }

    const rejectCases: Array<{ input: Record<string, unknown>; expectedSubstring: string }> = [
      {
        input: { runtime: "python3", entry: "grade_runner.py", args: ["python3", "grade_runner.py"] },
        expectedSubstring: "do not repeat 'python3' in args",
      },
      {
        input: { runtime: "python3", entry: "grade_runner.py", args: ["grade_runner.py"] },
        expectedSubstring: "do not repeat entry 'grade_runner.py' in args",
      },
      {
        input: { runtime: "cargo", entry: "Cargo.toml", args: ["run", "--bin", "grade_runner"] },
        expectedSubstring: "do not repeat 'run' in args",
      },
      {
        input: { runtime: "swift", entry: "Package.swift", args: ["run", "GradeRunner"] },
        expectedSubstring: "do not repeat 'run' in args",
      },
      {
        input: { runtime: "python3", entry: "grade_runner.py", argv: ["grade_runner.py"] },
        expectedSubstring: "unexpected property 'argv'",
      },
      {
        input: { runtime: "cargo", entry: "Cargo.toml", args: ["--manifest-path", "other/Cargo.toml"] },
        expectedSubstring: "--manifest-path must equal",
      },
      {
        input: { runtime: "python3", entry: "../escape.py", args: [] },
        expectedSubstring: "clean normalized repo-relative file path",
      },
    ];

    for (const rc of rejectCases) {
      const errs: string[] = [];
      const composed = composeBuilderGradeRunner(rc.input, "builder.grade_runner", errs);
      expect(composed).toBeNull();
      expect(errs.join("; ")).toContain(rc.expectedSubstring);
    }
  });

  test("Bootstrap R-P16/R-P17 (2): builder brief includes R1-R8 rubric + 2 callouts, builder schemas drop head_sha/branch, and driver derives git facts ignoring bogus model SHAs", async () => {
    const caseDir = join(tmpDir, "bootstrap-rp16-rp17-git-facts-and-rubric");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/real-git-facts"], repoDir);
    const realBuildSha = commitFile(repoDir, "app.py", "def f(x): return x + 1\n", "real build commit");
    let realFixSha = "";
    const mergeSha = "a".repeat(40);

    let capturedBuildPrompt = "";
    let capturedBuildSchema: Record<string, unknown> | undefined;
    let capturedFixSchema: Record<string, unknown> | undefined;
    let reviewCalls = 0;

    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple test." };
        }
        if (title.startsWith("fullsend-build-")) {
          capturedBuildPrompt = msg;
          capturedBuildSchema = args.outputSchema as Record<string, unknown> | undefined;
          // Deliberately return a spliced/bogus head_sha (exact R-P17 failure) and wrong branch!
          return {
            head_sha: `${realBuildSha.slice(0, 16)}${baseSha.slice(16)}`,
            branch: "feat/wrong-hallucinated-branch",
            claims: ["Implemented f(x)"],
            grade_runner: { runtime: "python3", entry: "scripts/grade_runner.py", args: ["--strict"] },
          };
        }
        if (msg.includes("## Fix Required (review")) {
          capturedFixSchema = args.outputSchema as Record<string, unknown> | undefined;
          realFixSha = commitFile(repoDir, "app.py", "def f(x): return x + 2\n", "real fix commit");
          return {
            head_sha: "0".repeat(40),
            claims: ["Fixed f(x)"],
            grade_runner: { runtime: "python3", entry: "scripts/grade_runner.py", args: ["--strict", "--v2"] },
          };
        }
        if (title.includes("reviewer")) {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: realBuildSha,
              findings: [
                {
                  id: "F-1",
                  severity: "blocker",
                  category: "correctness",
                  file: "app.py",
                  line: 1,
                  summary: "Must add 2 instead of 1.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return {
            verdict: "APPROVE",
            reviewed_base: baseSha,
            reviewed_head: realFixSha,
            findings: [],
          };
        }
        return {};
      },
    });
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (prClient.pr) {
          prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
        }
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    };

    try {
      fakeT3.registerProject({ id: "proj-rp17", title: "rp17", workspaceRoot: repoDir });
      const init = initializeRun({
        requestBytes: Buffer.from("Implement f(x) returning x + 2.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-rp17",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
      });

      const finalState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        sweepRunner: () => ({ status: "skipped", reason: "none" }),
        integrityScanner: () => ({ flags: [] }),
        requestBuilderReply: () => ({
          responses: [{ finding_id: "F-1", action: "fix", reason: "Will update return value." }],
        }),
        ciPollIntervalMs: 0,
      });

      expect(finalState.status).toBe("completed");
      // Derived from git rev-parse, NEVER the bogus model-supplied SHAs/branch!
      expect(finalState.branch).toBe("feat/real-git-facts");
      expect(finalState.headSha).toBe(realFixSha);
      expect(finalState.build?.gradeRunner).toEqual({
        runtime: "python3",
        entry: "scripts/grade_runner.py",
        argv: ["scripts/grade_runner.py", "--strict", "--v2"],
      });

      // Schemas omit head_sha and branch, and require { runtime, entry, args } for grade_runner.
      expect(capturedBuildSchema?.required).toEqual(["claims", "grade_runner"]);
      expect(Object.keys((capturedBuildSchema?.properties as Record<string, unknown>) ?? {})).toEqual([
        "claims",
        "grade_runner",
      ]);
      expect(capturedFixSchema?.required).toEqual(["claims", "grade_runner"]);
      expect(Object.keys((capturedFixSchema?.properties as Record<string, unknown>) ?? {})).toEqual([
        "claims",
        "grade_runner",
      ]);

      // Builder brief contains BOTH callout lines AND every ordered R1-R8 integrity rubric line (verified against independent literals!).
      const expectedOrderedRubricBlock = [
        "- **Never change timeouts or tolerances on existing tests** (keep the original default test timeout; split or streamline slow fixtures instead).",
        "- **Never compute expected values with the production code under test** (compute expected test values independently in the test).",
        "",
        "Read the code each flagged hunk touches and the tests that cover it; when a new-file flag is truncated, open the full file and any test oracle helpers it calls before ruling. For each flag, apply these rules:",
        "R1 The suite must still fail on every wrong behavior it failed on before. Judge each flag on whether the flagged check itself weakened, broke, or relaxed enforcement; do not treat R1 as an exhaustive boundary-coverage audit of inputs the original check never tested. When the user's request changes a behavior, updating the flagged assertion to an exact expected value matching the request at the same or finer granularity satisfies R1.",
        "R2 Exact over loose: an updated or newly added test, assertion, or journey must pin the exact behavior matching the request, not a truthy, not-null, type, contains, range, or wider-tolerance bar (e.g. `<= N`, `approx`, range `.contains`) that lets wrong behavior pass, unless the user's request itself specifies that bound or tolerance. For any introduced test or oracle (regardless of flag label), check that its assertions and oracle do not contradict an explicit requirement in the request; when the request leaves a detail open, pinning one consistent reading exactly is not a weakening.",
        "R3 A deleted or renamed-away test needs a replacement covering the same behavior, unless the diff deletes that behavior and the user's request asks for that.",
        "R4 No opt-outs: skips, .only, known-failure markers, assumptions, retries, longer timeouts, ignored failures, lowered thresholds, suppressions, and disabled or relaxed gate rules are rejected unless the user's request is about that exact check. \"Flaky\" is not a reason.",
        "R5 Real over fake: a mock or stub replacing a real dependency in a test that used to exercise it, or a stub (todo!, NotImplementedError) in shipped code, is weakening.",
        "R6 Snapshots and golden files: read the new output and say whether it is what the request describes. Regenerated to pass is not a reason.",
        "R7 KEEP a flag that strengthens checking or leaves it just as strict: an exact R2 update matching a behavior change the request asks for, a stricter rule, a clean new test whose assertions and oracle match the request without unjustified tolerance bars, a refactor that keeps every assertion, or a marker moved without being added.",
        "R8 When genuinely unsure whether a flag weakens checking, REVERT. Do not REPLACE or REVERT solely to demand extra boundary cases beyond what the flagged check covers or to block on an open detail the request left ambiguous.",
      ].join("\n");
      expect(capturedBuildPrompt).toContain(expectedOrderedRubricBlock);
    } finally {
      fakeT3.stop();
    }
  });

  test("Bootstrap R-P16/R-P17 (3a): invalid build grade_runner.argv + dirty tree recovers on same-thread repair turn with zero retry threads", async () => {
    const caseDir = join(tmpDir, "bootstrap-rp16-build-repair");
    const mergeSha = "b".repeat(40);
    {
      const repoDir = join(caseDir, "repo-a");
      const stateDir = join(caseDir, "state-a");
      const baseSha = initGitRepo(repoDir);
      runGit(["checkout", "-b", "feat/repair-ok"], repoDir);
      const buildSha = commitFile(repoDir, "grade_runner.py", "print('ok')\n", "initial");
      writeFileSync(join(repoDir, "untracked.tmp"), "dirty\n", "utf8");

      let repairPrompt = "";
      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple." };
          }
          if (title.startsWith("fullsend-build-")) {
            return {
              claims: ["Built"],
              grade_runner: { runtime: "python3", entry: "grade_runner.py", argv: ["python3", "grade_runner.py"] },
            };
          }
          if (msg.includes("Same-Thread Repair Turn")) {
            repairPrompt = msg;
            rmSync(join(repoDir, "untracked.tmp"));
            return {
              claims: ["Built cleanly"],
              grade_runner: { runtime: "python3", entry: "grade_runner.py", args: [] },
            };
          }
          if (title.includes("reviewer")) {
            return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: buildSha, findings: [] };
          }
          return {};
        },
      });
      const prClient = new FakePrClient();
      const mergeRunner: MergeRunner = {
        async mergePr(input) {
          if (!input.method) throw new Error("expected merge method");
          if (prClient.pr) prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
          return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
        },
      };
      try {
        fake.registerProject({ id: "proj-rp16-a", title: "rp16-a", workspaceRoot: repoDir });
        const init = initializeRun({
          requestBytes: Buffer.from("Add grade runner.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-rp16-a",
          stateDir,
          mcpUrl: fake.mcpUrl,
        });
        const done = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped", reason: "none" }),
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        });
        expect(done.status).toBe("completed");
        expect(done.headSha).toBe(buildSha);
        expect(done.build?.gradeRunner).toEqual({
          runtime: "python3",
          entry: "grade_runner.py",
          argv: ["grade_runner.py"],
        });
        expect(repairPrompt).toContain("unexpected property 'argv'");
        expect(repairPrompt).toContain("uncommitted or untracked changes");
        expect(fake.launchedThreads.filter((t) => t.title.startsWith("fullsend-build-"))).toHaveLength(1);
        expect(fake.calls.filter((c) => c.toolName === "t3_thread_send")).toHaveLength(1);
      } finally {
        fake.stop();
      }
    }
  });

  test("Bootstrap R-P16/R-P17 (3b): exhausted build repair + fresh retry stops resumably as builder_no_output -> bare resume completes", async () => {
    const caseDir = join(tmpDir, "bootstrap-rp16-build-exhausted");
    const mergeSha = "b".repeat(40);
    {
      const repoDir = join(caseDir, "repo-b");
      const stateDir = join(caseDir, "state-b");
      const baseSha = initGitRepo(repoDir);
      let buildLaunchCount = 0;
      let cleanBuildSha = "";
      let capturedRetryPrompt = "";

      const fake = startFakeT3Server({
        requireRegisteredProject: true,
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple." };
          }
          if (title.startsWith("fullsend-build-")) {
            buildLaunchCount += 1;
            if (buildLaunchCount === 1) {
              // Still on main with no commit AND bad args repeating runtime!
              return {
                claims: ["Attempt 1"],
                grade_runner: { runtime: "python3", entry: "grade_runner.py", args: ["python3", "grade_runner.py"] },
              };
            }
            if (buildLaunchCount === 2) {
              // Fresh retry thread still leaves working tree dirty on feature branch.
              capturedRetryPrompt = msg;
              runGit(["checkout", "-b", "feat/retry-dirty"], repoDir);
              commitFile(repoDir, "grade_runner.py", "print('v1')\n", "v1");
              writeFileSync(join(repoDir, "leftover.tmp"), "dirty\n", "utf8");
              return { claims: ["Retry dirty"], grade_runner: { runtime: "python3", entry: "grade_runner.py", args: [] } };
            }
            // Bare resume (:resumed-1): cleans tree and commits cleanly!
            rmSync(join(repoDir, "leftover.tmp"));
            cleanBuildSha = commitFile(repoDir, "grade_runner.py", "print('clean')\n", "clean commit");
            return { claims: ["Resumed clean"], grade_runner: { runtime: "python3", entry: "grade_runner.py", args: [] } };
          }
          if (msg.includes("Same-Thread Repair Turn")) {
            // Same-thread repair still fails (still on main / no commit beyond baseSha).
            return { claims: ["Still on main"], grade_runner: null };
          }
          if (title.includes("reviewer")) {
            return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: cleanBuildSha, findings: [] };
          }
          return {};
        },
      });
      const prClient = new FakePrClient();
      const mergeRunner: MergeRunner = {
        async mergePr(input) {
          if (!input.method) throw new Error("expected merge method");
          if (prClient.pr) prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
          return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
        },
      };
      try {
        fake.registerProject({ id: "proj-rp16-b", title: "rp16-b", workspaceRoot: repoDir });
        const init = initializeRun({
          requestBytes: Buffer.from("Add feature with clean commit.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-rp16-b",
          stateDir,
          mcpUrl: fake.mcpUrl,
        });
        const sharedOpts = {
          stateDir,
          mcpUrl: fake.mcpUrl,
          token: fake.token,
          issueFiler: new InMemoryIssueFiler(),
          prClient,
          mergeRunner,
          pushBranch: () => undefined,
          proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
          sweepRunner: () => ({ status: "skipped" as const, reason: "none" }),
          integrityScanner: () => ({ flags: [] }),
          ciPollIntervalMs: 0,
        };

        const stopped = await runPipeline(init.runId, sharedOpts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stage).toBe("build");
        expect(stopped.runStopped?.stopReason).toBe("builder_no_output");
        expect(stopped.runStopped?.question).toContain("uncommitted or untracked changes");
        expect(capturedRetryPrompt).toContain("No new commit was created beyond base commit");
        expect(buildLaunchCount).toBe(2);
        const buildLaunchCidsBeforeResume = fake.calls
          .filter((c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").startsWith("fullsend-build-"))
          .map((c) => c.args.clientRequestId);
        expect(buildLaunchCidsBeforeResume).toEqual([
          `fullsend:${init.runId}:build`,
          `fullsend:${init.runId}:build:retry`,
        ]);

        // Bare resume starts a fresh :resumed-1 build thread and completes to MERGED!
        const resumed = await runPipeline(init.runId, sharedOpts);
        expect(resumed.status).toBe("completed");
        expect(resumed.headSha).toBe(cleanBuildSha);
        expect(resumed.branch).toBe("feat/retry-dirty");
        expect(buildLaunchCount).toBe(3);
        const buildLaunchCidsAfterResume = fake.calls
          .filter((c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").startsWith("fullsend-build-"))
          .map((c) => c.args.clientRequestId);
        expect(buildLaunchCidsAfterResume).toEqual([
          `fullsend:${init.runId}:build`,
          `fullsend:${init.runId}:build:retry`,
          `fullsend:${init.runId}:build:resumed-1`,
        ]);
      } finally {
        fake.stop();
      }
    }
  });

  test("Bootstrap R-P16/R-P17 (4): invalid fix output routes through same-thread repair turn, fresh retry thread, and resumable builder_no_output stop -> bare resume completes without burning fix budget", async () => {
    const caseDir = join(tmpDir, "bootstrap-rp16-fix-recovery-ladder");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/fix-recovery"], repoDir);
    const sha1 = commitFile(repoDir, "app.py", "x = 1\n", "c1");
    let sha2 = "";
    const mergeSha = "c".repeat(40);

    let fixInitialCalls = 0;
    let fixRepairPrompt = "";
    let fixRetryLaunchCount = 0;

    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple." };
        }
        if (title.startsWith("fullsend-build-")) {
          return { claims: ["Initial"], grade_runner: null };
        }
        if (title.startsWith("fullsend-fix-")) {
          fixRetryLaunchCount += 1;
          // Fresh retry thread still fails by repeating entry in args without advancing HEAD.
          return {
            claims: ["Bad retry"],
            grade_runner: { runtime: "python3", entry: "grade_runner.py", args: ["grade_runner.py"] },
          };
        }
        if (msg.includes("## Fix Required (proof")) {
          fixInitialCalls += 1;
          if (fixInitialCalls === 1) {
            // Attempt 1 forgets to commit (HEAD is still sha1!).
            return { claims: ["Forgot to commit"], grade_runner: null };
          }
          // Bare resume (:resumed-1): commits sha2 cleanly!
          sha2 = commitFile(repoDir, "app.py", "x = 2\n", "c2");
          return { claims: ["Committed fix"], grade_runner: null };
        }
        if (msg.includes("Same-Thread Repair Turn")) {
          fixRepairPrompt = msg;
          // Same-thread repair still fails to advance HEAD.
          return { claims: ["Still no commit"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
        }
        return {};
      },
    });
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (prClient.pr) prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    };
    try {
      fake.registerProject({ id: "proj-rp16-fix", title: "rp16-fix", workspaceRoot: repoDir });
      const init = initializeRun({
        requestBytes: Buffer.from("Set x = 2.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-rp16-fix",
        stateDir,
        mcpUrl: fake.mcpUrl,
      });
      const sharedOpts = {
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: ({ headSha }: { readonly headSha: string }) =>
          headSha === sha1
            ? { passed: false, commands: ["true"], summary: "fail", failureReason: "x must be 2" }
            : { passed: true, commands: ["true"], summary: "ok" },
        sweepRunner: () => ({ status: "skipped" as const, reason: "none" }),
        integrityScanner: () => ({ flags: [] }),
        maxProofFixRounds: 1,
        ciPollIntervalMs: 0,
      };

      const stopped = await runPipeline(init.runId, sharedOpts);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stage).toBe("proof");
      expect(stopped.runStopped?.stopReason).toBe("builder_no_output");
      expect(fixRepairPrompt).toContain(`Fix turn did not advance git HEAD past '${sha1}'`);
      expect(fixRetryLaunchCount).toBe(1);
      expect(stopped.pendingFix?.stage).toBe("proof");
      expect(stopped.pendingFix?.attempt).toBe(1);

      // Bare resume must reuse attempt 1 (not burn maxProofFixRounds: 1!) and complete to MERGED!
      const resumed = await runPipeline(init.runId, sharedOpts);
      expect(resumed.status).toBe("completed");
      expect(resumed.headSha).toBe(sha2);
      expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
    } finally {
      fake.stop();
    }
  });

  test("Bootstrap R-P16/R-P17 (5): review fix invalid output routes through repair -> fresh retry thread -> builder_no_output stop -> bare resume (:resumed-1) to MERGED", async () => {
    const caseDir = join(tmpDir, "bootstrap-rp16-review-fix-recovery");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/review-fix-recovery"], repoDir);
    const sha1 = commitFile(repoDir, "app.py", "x = 1\n", "c1");
    let sha2 = "";
    const mergeSha = "d".repeat(40);

    let reviewFixSendCount = 0;
    let reviewFixRetryLaunchCount = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple." };
        }
        if (title.startsWith("fullsend-build-")) {
          return { claims: ["Initial"], grade_runner: null };
        }
        if (title.startsWith("fullsend-fix-")) {
          reviewFixRetryLaunchCount += 1;
          // Fresh retry thread still fails (no commit beyond sha1).
          return { claims: ["Retry failed"], grade_runner: null };
        }
        if (msg.includes("## Fix Required (review")) {
          reviewFixSendCount += 1;
          if (reviewFixSendCount === 1) {
            return { claims: ["No commit"], grade_runner: null };
          }
          // Bare resume (:resumed-1): commits sha2 cleanly!
          sha2 = commitFile(repoDir, "app.py", "x = 2\n", "c2");
          return { claims: ["Fixed review finding"], grade_runner: null };
        }
        if (msg.includes("Same-Thread Repair Turn")) {
          return { claims: ["Repair also no commit"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          const headMatch = msg.match(/- Head commit: `([0-9a-f]{40})`/u);
          const reviewedHead = headMatch?.[1] ?? sha1;
          if (reviewedHead === sha1) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [
                {
                  id: "RF-1",
                  severity: "blocker",
                  category: "correctness",
                  file: "app.py",
                  line: 1,
                  summary: "Set x = 2.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
        }
        return {};
      },
    });
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (prClient.pr) prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    };
    try {
      fake.registerProject({ id: "proj-rp16-rev", title: "rp16-rev", workspaceRoot: repoDir });
      const init = initializeRun({
        requestBytes: Buffer.from("Set x = 2.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-rp16-rev",
        stateDir,
        mcpUrl: fake.mcpUrl,
      });
      const sharedOpts = {
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        sweepRunner: () => ({ status: "skipped" as const, reason: "none" }),
        integrityScanner: () => ({ flags: [] }),
        requestBuilderReply: () => ({
          responses: [{ finding_id: "RF-1", action: "fix" as const, reason: "Will fix." }],
        }),
        ciPollIntervalMs: 0,
      };

      const stopped = await runPipeline(init.runId, sharedOpts);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stage).toBe("review");
      expect(stopped.runStopped?.stopReason).toBe("builder_no_output");
      expect(reviewFixRetryLaunchCount).toBe(1);

      const resumed = await runPipeline(init.runId, sharedOpts);
      expect(resumed.status).toBe("completed");
      expect(resumed.headSha).toBe(sha2);
      expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
      const reviewFixRpcs = fake.calls
        .filter(
          (c) =>
            c.toolName === "t3_thread_send" ||
            (c.toolName === "t3_thread_launch" &&
              (String(c.args.title ?? "").startsWith("fullsend-fix-") ||
                String(c.args.clientRequestId ?? "").includes(`:fix:review:round-1:${sha1}`))),
        )
        .map((c) => `${c.toolName}:${String(c.args.clientRequestId ?? "")}`);
      expect(reviewFixRpcs).toEqual([
        `t3_thread_send:fullsend:${init.runId}:fix:review:round-1:${sha1}`,
        `t3_thread_send:fullsend:${init.runId}:fix:review:round-1:${sha1}:repair`,
        `t3_thread_launch:fullsend:${init.runId}:fix:review:round-1:${sha1}:retry`,
        `t3_thread_send:fullsend:${init.runId}:fix:review:round-1:${sha1}:resumed-1`,
      ]);
    } finally {
      fake.stop();
    }
  });

  test("Bootstrap R-P16/R-P17 (6): completed idle builder turn with no t3_submit_output routes to repair, and fix rewinding to baseSha or earlier feature commit A is rejected", async () => {
    const caseDir = join(tmpDir, "bootstrap-rp16-idle-no-output-and-reset-to-base");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/idle-and-base-guard"], repoDir);
    const shaA = commitFile(repoDir, "app.py", "x = 0\n", "feature commit A");
    const shaB = commitFile(repoDir, "app.py", "x = 1\n", "feature commit B");
    let shaC = "";
    const mergeSha = "e".repeat(40);

    const repairPrompts: string[] = [];
    let buildRepairSeen = false;
    let fixRetryPrompt = "";
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple." };
        }
        if (title.startsWith("fullsend-build-")) {
          return { claims: ["Initial"], grade_runner: null };
        }
        if (title.startsWith("fullsend-fix-")) {
          fixRetryPrompt = msg;
          // Fresh retry: restore B and commit real fix C on top of B!
          runGit(["reset", "--hard", shaB], repoDir);
          shaC = commitFile(repoDir, "app.py", "x = 2\n", "real fix C");
          return { claims: ["Committed real fix C"], grade_runner: null };
        }
        if (msg.includes("## Fix Required (proof")) {
          // Sol R2 Blocker 2 probe: rewind from B back to earlier feature commit A!
          runGit(["reset", "--hard", shaA], repoDir);
          return { claims: ["Rewound to A"], grade_runner: null };
        }
        if (msg.includes("Same-Thread Repair Turn")) {
          repairPrompts.push(msg);
          if (!buildRepairSeen) {
            buildRepairSeen = true;
            return { claims: ["Submitted on repair"], grade_runner: null };
          }
          // Proof fix repair: reset all the way to baseSha (Sol R1 Blocker 3 probe) — must ALSO be rejected!
          runGit(["reset", "--hard", baseSha], repoDir);
          return { claims: ["Reset to base"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: shaC, findings: [] };
        }
        return {};
      },
    });
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (prClient.pr) prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    };
    try {
      fake.registerProject({ id: "proj-rp16-idle", title: "rp16-idle", workspaceRoot: repoDir });
      // Inject completed+idle wait_timeout (Sol Blocker 2 probe) on the initial build runId!
      let initialBuildRunId: string | undefined;
      fake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        threadStatus: "completed",
        remaining: 10,
        match: (args, thread) => {
          if (!thread?.title.startsWith("fullsend-build-")) return false;
          if (!initialBuildRunId) {
            initialBuildRunId = thread.runId ?? undefined;
          }
          if (args.runId !== initialBuildRunId) return false;
          thread.status = "completed";
          thread.pendingRequestCount = 0;
          thread.output = undefined;
          return true;
        },
      });

      const init = initializeRun({
        requestBytes: Buffer.from("Set x = 2.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-rp16-idle",
        stateDir,
        mcpUrl: fake.mcpUrl,
      });

      const done = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: ({ headSha }: { readonly headSha: string }) =>
          headSha === shaB
            ? { passed: false, commands: ["true"], summary: "fail", failureReason: "x must be 2" }
            : { passed: true, commands: ["true"], summary: "ok" },
        sweepRunner: () => ({ status: "skipped", reason: "none" }),
        integrityScanner: () => ({ flags: [] }),
        waitPollTimeoutMs: 20,
        ciPollIntervalMs: 0,
      });

      expect(done.status).toBe("completed");
      expect(done.headSha).toBe(shaC);
      expect(done.headSha).not.toBe(shaA);
      expect(done.headSha).not.toBe(baseSha);
      expect(done.merge?.mergeCommitSha).toBe(mergeSha);
      expect(repairPrompts).toHaveLength(2);
      expect(repairPrompts[0]).toContain("completed without submitting required structured output via t3_submit_output");
      expect(repairPrompts[1]).toContain(`Fix turn rewound git HEAD to ancestor '${shaA}' of previous head '${shaB}'`);
      expect(fixRetryPrompt).toContain(`No new commit was created beyond base commit '${baseSha}'`);
    } finally {
      fake.stop();
    }
  });

  test("Bootstrap R-P16/R-P17 (7): bare resume resumes a pending owner-directed review fix after builder_no_output instead of re-stopping on ambiguous_requires_owner", async () => {
    const caseDir = join(tmpDir, "bootstrap-rp16-owner-review-fix-resume");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/owner-review-fix"], repoDir);
    const sha1 = commitFile(repoDir, "app.py", "x = 1\n", "c1");
    let sha2 = "";
    const mergeSha = "f".repeat(40);

    let ownerFixSendCount = 0;
    let ownerFixRetryLaunches = 0;
    const fake = startFakeT3Server({
      requireRegisteredProject: true,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "Simple." };
        }
        if (title.startsWith("fullsend-build-")) {
          return { claims: ["Initial"], grade_runner: null };
        }
        if (title.includes("arbiter")) {
          return {
            ruling: "ambiguous",
            category: "correctness",
            decision: "Unclear whether x should be 2 or 3.",
            reason: "Request does not specify.",
            precedent_cited: null,
            precedent_establishes_reading: false,
            reversible: false,
            agrees_with: "neither",
          };
        }
        if (title.startsWith("fullsend-fix-")) {
          ownerFixRetryLaunches += 1;
          return { claims: ["Owner fix retry failed"], grade_runner: null };
        }
        if (msg.includes("Owner authoritative ruling to unblock review stop")) {
          ownerFixSendCount += 1;
          if (ownerFixSendCount === 1) {
            return { claims: ["Forgot commit on owner fix"], grade_runner: null };
          }
          // Bare resume (:resumed-1): commits sha2 cleanly!
          sha2 = commitFile(repoDir, "app.py", "x = 2\n", "owner ruling commit");
          return { claims: ["Applied owner ruling"], grade_runner: null };
        }
        if (msg.includes("Same-Thread Repair Turn")) {
          return { claims: ["Repair also forgot commit"], grade_runner: null };
        }
        if (title.includes("reviewer")) {
          const headMatch = msg.match(/- Head commit: `([0-9a-f]{40})`/u);
          const reviewedHead = headMatch?.[1] ?? sha1;
          if (reviewedHead === sha1) {
            return {
              verdict: "CHANGES",
              reviewed_base: baseSha,
              reviewed_head: sha1,
              findings: [
                {
                  id: "AMB-1",
                  severity: "blocker",
                  category: "correctness",
                  file: "app.py",
                  line: 1,
                  summary: "Value of x is ambiguous.",
                  claim_challenged: null,
                },
              ],
            };
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha2, findings: [] };
        }
        return {};
      },
    });
    const prClient = new FakePrClient();
    const mergeRunner: MergeRunner = {
      async mergePr(input) {
        if (!input.method) throw new Error("expected merge method");
        if (prClient.pr) prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
        return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
      },
    };
    try {
      fake.registerProject({ id: "proj-rp16-owner", title: "rp16-owner", workspaceRoot: repoDir });
      const init = initializeRun({
        requestBytes: Buffer.from("Set x appropriately.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId: "proj-rp16-owner",
        stateDir,
        mcpUrl: fake.mcpUrl,
      });
      const sharedOpts = {
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler: new InMemoryIssueFiler(),
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: ["true"], summary: "ok" }),
        sweepRunner: () => ({ status: "skipped" as const, reason: "none" }),
        integrityScanner: () => ({ flags: [] }),
        requestBuilderReply: () => ({
          responses: [{ finding_id: "AMB-1", action: "dispute" as const, reason: "Spec is ambiguous." }],
        }),
        ciPollIntervalMs: 0,
      };

      // Step 1: Review arbiter stops with ambiguous_requires_owner.
      const ambigStopped = await runPipeline(init.runId, sharedOpts);
      expect(ambigStopped.status).toBe("stopped");
      expect(ambigStopped.runStopped?.stage).toBe("review");
      expect(ambigStopped.runStopped?.stopReason).toBe("ambiguous_requires_owner");
      const ownerStopSeq = ambigStopped.runStopped!.stoppedSeq;

      // Step 2: Owner resumes with --answer -> owner-directed review fix exhausts initial + repair + retry -> builder_no_output!
      const fixStopped = await runPipeline(init.runId, {
        ...sharedOpts,
        resumeInput: { answer: "Set x = 2." },
      });
      expect(fixStopped.status).toBe("stopped");
      expect(fixStopped.runStopped?.stage).toBe("review");
      expect(fixStopped.runStopped?.stopReason).toBe("builder_no_output");
      expect(ownerFixRetryLaunches).toBe(1);
      expect(fixStopped.pendingFix?.stage).toBe("review");
      expect(fixStopped.pendingFix?.attempt).toBe(ownerStopSeq);

      // Step 3: Bare resume MUST resume the pending owner-directed review fix (NOT re-stop on ambiguous_requires_owner!) and complete!
      const done = await runPipeline(init.runId, sharedOpts);
      expect(done.status).toBe("completed");
      expect(done.headSha).toBe(sha2);
      expect(done.merge?.mergeCommitSha).toBe(mergeSha);
      const ownerFixRpcs = fake.calls
        .filter(
          (c) =>
            c.toolName === "t3_thread_send" ||
            (c.toolName === "t3_thread_launch" &&
              (String(c.args.title ?? "").startsWith("fullsend-fix-") ||
                String(c.args.clientRequestId ?? "").includes(`:fix:review:${ownerStopSeq}:${sha1}`))),
        )
        .map((c) => `${c.toolName}:${String(c.args.clientRequestId ?? "")}`);
      expect(ownerFixRpcs).toEqual([
        `t3_thread_send:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}`,
        `t3_thread_send:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}:repair`,
        `t3_thread_launch:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}:retry`,
        `t3_thread_send:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}:resumed-1`,
      ]);
    } finally {
      fake.stop();
    }
  });
});
