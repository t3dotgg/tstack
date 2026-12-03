import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRunStatus, initializeRun, runDriver } from "./driver.ts";
import { makeFakeBearerToken, startFakeT3Server } from "./fake_t3.ts";
import { KeytoolGrader } from "./grader.ts";
import type { FiledIssue, IssueFiler } from "./issue.ts";
import { replayJournal } from "./journal.ts";
import { runPipeline } from "./pipeline.ts";
import {
  evaluateStatusCheckRollup,
  GateMergeRunner,
  GhPrClient,
  OWNER_DECISION_SCOPE_NOTE,
  type MergePrInput,
  type MergePrResult,
  type MergeRunner,
  type PrChecksSnapshot,
  type PrClient,
  type PullRequestInfo,
} from "./pr.ts";
import { buildRunReport, formatRunReportMarkdown } from "./report.ts";
import { CHECKER_ROLES, getCheckerOutputSchema } from "./schemas.ts";
import { assembleBrief } from "./brief.ts";
import { runChecker } from "./checker.ts";
import { DEFAULT_FAKE_CAPABILITIES } from "./fake_t3.ts";
import { loadLockFile } from "./lock.ts";
import { McpClient } from "./t3.ts";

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
  pr: PullRequestInfo | null = null;
  checkResponder: (query: { repo: string; number: number; headSha: string }) => PrChecksSnapshot = ({ headSha }) => ({
    headSha,
    state: "green",
    checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
    failingChecks: [],
    summary: "All 1 check(s) green.",
  });

  async findExistingPr(): Promise<PullRequestInfo | null> {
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
    const num = 100 + this.createCalls;
    this.pr = {
      number: num,
      url: `https://github.com/${input.repo}/pull/${num}`,
      state: "OPEN",
      headSha: "0".repeat(40),
    };
    return this.pr;
  }

  async updatePr(input: { readonly number: number; readonly body: string }): Promise<PullRequestInfo> {
    this.updateCalls += 1;
    this.lastUpdatedBody = input.body;
    if (!this.pr || this.pr.number !== input.number) {
      throw new Error(`Unknown PR #${input.number}`);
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

    // Near-expiry token (24h left, inside 5-day warn window)
    const nowMs = Date.UTC(2026, 11, 3, 18, 0, 0);
    const nearExpiryToken = makeFakeBearerToken("sid-warn-e2e", nowMs + 24 * 3_600_000);

    let reviewCalls = 0;
    let gradeAttempts = 0;
    let gradeFixFeedbackSeen = "";
    let ciPollCount = 0;
    let pushedBranches: string[] = [];

    const fakeT3 = startFakeT3Server({
      token: nearExpiryToken,
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return {
            status: "contract",
            oracle_command: "python3 oracle.py",
            rules: ["R-01", "R-02"],
            reason: "Deterministic output contract.",
          };
        }
        if (title.includes("integrity_judge")) {
          return {
            verdict: "PASS",
            rulings: [{ flag_id: "T-11112222", ruling: "KEEP", reason: "Strengthened assertion." }],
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
                  severity: "blocker",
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

    const grader = new KeytoolGrader({
      keytoolPath: "/fake/keytool.py",
      runCommand: (cmd) => {
        gradeAttempts += 1;
        expect(cmd).toContain("oracle-grade");
        expect(cmd).toContain("--json");
        if (gradeAttempts === 1) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              accepted: false,
              commit_sha: buildSha,
              key_sha256: "1".repeat(64),
              cases_sha256: "2".repeat(64),
              failed_rule_ids: ["R-02"],
              secret_oracle_output: "DO_NOT_LEAK_THIS",
              canary_leaked: false,
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            accepted: true,
            commit_sha: gradeFixSha,
            key_sha256: "1".repeat(64),
            cases_sha256: "3".repeat(64),
            failed_rule_ids: [],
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

      // PR body is journal-built and contains verbatim request issue, SHA-256, token warning, scope note, and Decisions made for you.
      expect(prClient.createCalls).toBe(1);
      expect(prClient.lastCreatedBody).toContain(finalState.issue!.url);
      expect(prClient.lastCreatedBody).toContain(init.requestSha256);
      expect(prClient.lastCreatedBody).toContain("## Decisions made for you");
      expect(prClient.lastCreatedBody).toContain("Keep exported identifier name `answer`.");
      expect(prClient.lastCreatedBody).toContain("expires in 24h");
      expect(prClient.lastCreatedBody).toContain(OWNER_DECISION_SCOPE_NOTE);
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

      // Status & journal-built report expose PR URL, merge SHA, token-expiry warning, and decisions.
      const status = getRunStatus(init.runId, stateDir);
      expect(status.status).toBe("completed");
      expect(status.prUrl).toBe("https://github.com/BrettHamlin/tstack/pull/101");
      expect(status.mergeSha).toBe(mergeCommitSha);
      expect(status.warnings.some((w) => w.includes("expires in 24h"))).toBe(true);

      const report = buildRunReport(init.runId, stateDir);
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

      // Inject stalled_on_approval on the 3rd wait call (after key_writer_a and key_writer_b -> hits builder thread!).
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
        proofRunner: () => ({ passed: true, commands: [], summary: "ok" }),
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

      // Status and report both surface the stall cleanly.
      const status = getRunStatus(init.runId, stateDir);
      expect(status.status).toBe("stopped");
      expect(status.stopReason).toBe("stalled_on_approval");
      expect(status.stopQuestion).toContain("2 pending request(s)");

      const reportMd = formatRunReportMarkdown(buildRunReport(init.runId, stateDir));
      expect(reportMd).toContain("## Stopped — Owner Action Required");
      expect(reportMd).toContain("stalled_on_approval");
      expect(reportMd).toContain(stalledThreadId!);

      // Simulate owner approving the prompt in T3, then resume -> reuses the exact stalled thread (no duplicate build launch!).
      fakeT3.setThreadState(stalledThreadId!, { pendingRequestCount: 0, status: "completed" });
      const launchesBeforeResume = fakeT3.launchedThreads.filter((t) => t.title.includes("fullsend-build-")).length;
      expect(launchesBeforeResume).toBe(1);

      const resumedState = await runPipeline(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        proofRunner: () => ({ passed: true, commands: [], summary: "ok" }),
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

  test("stall detection also stops cleanly in skeleton runDriver when ready thread stalls on approval", async () => {
    const caseDir = join(tmpDir, "skeleton-stall");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    const fakeT3 = startFakeT3Server({ defaultOutput: { status: "ready" } });
    fakeT3.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      threadStatus: "waiting",
      remaining: 1,
    });
    const issueFiler = new InMemoryIssueFiler();

    try {
      const init = initializeRun({
        requestBytes: Buffer.from("Skeleton stall check.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-skel-stall",
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
      });
      const stopped = await runDriver(init.runId, {
        stateDir,
        mcpUrl: fakeT3.mcpUrl,
        token: fakeT3.token,
        issueFiler,
      });
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
      expect(stopped.runStopped?.pendingRequestCount).toBe(1);
    } finally {
      fakeT3.stop();
    }
  });

  test("expired token is refused before launching threads, and long-running resume records newly triggered token-expiry warning", async () => {
    const caseDir = join(tmpDir, "token-expiry");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    const nowMs = Date.UTC(2026, 11, 3, 18, 0, 0);

    // Part 1: Expired token refused cleanly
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
      await expect(
        runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3Expired.mcpUrl,
          token: expiredToken,
          nowMs,
          issueFiler: new InMemoryIssueFiler(),
        }),
      ).rejects.toThrow(/expired/iu);
      expect(fakeT3Expired.launchedThreads.length).toBe(0);
    } finally {
      fakeT3Expired.stop();
    }

    // Part 2: Token starts healthy during preflight, then enters warning window on resume
    const stateDir2 = join(caseDir, "state-resume-warn");
    const tokenExpMs = nowMs + 10 * 24 * 3_600_000; // 10 days from initial nowMs -> healthy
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

      // Crash right after preflight while token is still healthy (0 warnings)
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

      // Resume 8 days later (now only 48h remaining -> inside 5-day warn window!)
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
        proofRunner: () => ({ passed: true, commands: [], summary: "ok" }),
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

  test("CI failure -> fix -> proof -> green CI -> merge, and CI failure at limit -> Stop leaving PR open (0 merge calls)", async () => {
    const caseDir = join(tmpDir, "ci-retry-and-limit");
    const repoDir = join(caseDir, "repo");
    const baseSha = initGitRepo(repoDir);
    runGit(["checkout", "-b", "feat/ci-test"], repoDir);
    const sha1 = commitFile(repoDir, "app.ts", "export const answer = 1;\n", "c1");
    const sha2 = commitFile(repoDir, "app.ts", "export const answer = 2;\n", "c2");

    // Case A: CI fails on sha1 -> fix to sha2 -> proof -> green -> merge
    const stateA = join(caseDir, "state-a");
    const fakeT3A = startFakeT3Server({
      outputHandler: (args) => {
        const title = String(args.title ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha1, findings: [] };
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
        requestBytes: Buffer.from("CI retry happy path.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        projectId: "proj-ci-a",
        stateDir: stateA,
        mcpUrl: fakeT3A.mcpUrl,
        mode: "full",
      });
      const resA = await runPipeline(initA.runId, {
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
        buildRunner: () => ({ headSha: sha1, branch: "feat/ci-test", baseBranch: "main" }),
        proofRunner: ({ headSha }) => {
          proofShasA.push(headSha);
          return { passed: true, commands: ["bun test"], summary: "ok" };
        },
        fixRunner: (ctx) => {
          expect(ctx.stage).toBe("ci_wait");
          expect(ctx.failingChecks).toEqual(["unit (FAILURE)"]);
          return { headSha: sha2 };
        },
        integrityScanner: () => ({ flags: [] }),
        maxCiFixRounds: 1,
        ciPollIntervalMs: 0,
      });

      expect(resA.status).toBe("completed");
      expect(proofShasA).toEqual([sha1, sha2]);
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
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          return { status: "no_contract", oracle_command: null, rules: [], reason: "no contract" };
        }
        return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: sha1, findings: [] };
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
        proofRunner: () => ({ passed: true, commands: [], summary: "ok" }),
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
        prClient.pr = { ...prClient.pr!, state: "MERGED", mergeCommitSha: mergeSha };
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
        proofRunner: () => ({ passed: true, commands: [], summary: "ok" }),
        integrityScanner: () => ({ flags: [] }),
        ciPollIntervalMs: 0,
      };

      // Crash #1: right after PR created (before pr_recorded)
      await expect(
        runPipeline(init.runId, {
          ...sharedOpts,
          onCheckpoint: (pt) => {
            if (pt === "after_created:pr") throw new Error("crash after PR created");
          },
        }),
      ).rejects.toThrow("crash after PR created");
      expect(prClient.createCalls).toBe(1);

      // Crash #2: resume adopts existing PR (no duplicate createPr!), passes CI, crashes right after merge side effect before merge_recorded!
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

      // Resume #3: sees PR already MERGED on GitHub -> adopts mergeCommitSha WITHOUT calling mergeRunner again!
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

  test("GhPrClient, evaluateStatusCheckRollup, KeytoolGrader, and GateMergeRunner enforce exact rules", async () => {
    const head = "1".repeat(40);
    expect(evaluateStatusCheckRollup([], head, "2".repeat(40)).state).toBe("pending");
    expect(
      evaluateStatusCheckRollup([{ name: "ci", status: "IN_PROGRESS", conclusion: null }], head, head).state,
    ).toBe("pending");
    expect(
      evaluateStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }], head, head).state,
    ).toBe("failed");
    expect(
      evaluateStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], head, head).state,
    ).toBe("green");

    const ghCalls: Array<ReadonlyArray<string>> = [];
    const ghPrClient = new GhPrClient({
      runGh: (args, stdin) => {
        ghCalls.push(args);
        if (args[0] === "pr" && args[1] === "create") {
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
    const created = await ghPrClient.createPr({
      repo: "BrettHamlin/tstack",
      branch: "feat/x",
      baseBranch: "main",
      title: "Test PR",
      body: "body text",
    });
    expect(created.number).toBe(55);
    expect(ghCalls.every((args) => args.includes("--repo") && args.includes("BrettHamlin/tstack"))).toBe(true);

    // KeytoolGrader rejects same-family oracles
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

  test("live T3 wire compatibility: checker schemas omit forbidden JSON Schema 'pattern' and accept outputless Antigravity dynamic_tool items strictly once", async () => {
    // 1. None of the checker schemas may include JSON Schema 'pattern' (rejected by live T3).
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

    // 2. Antigravity ACP outputless dynamic_tool activity items: 1 invalid + 1 valid passes; 2 valid fails.
    const caseDir = join(tmpDir, "agy-outputless-submit");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    const { lock } = loadLockFile();
    const validKeyOut = { status: "no_contract", oracle_command: null, rules: [], reason: "prose only" };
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

      const briefTwo = assembleBrief({
        runDir: init.runPaths.runDir,
        expectedRequestSha256: init.requestSha256,
        role: "key_writer_b",
        briefId: "agy-two-valid",
        baseSha,
      });
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          { status: "completed", output: validKeyOut, omitToolOutput: true },
          { status: "completed", output: validKeyOut, omitToolOutput: true },
        ],
      });
      await expect(
        runChecker({
          runId: init.runId,
          runDir: init.runPaths.runDir,
          repoRoot: repoDir,
          role: "key_writer_b",
          commitSha: baseSha,
          brief: briefTwo,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Expected exactly 1 accepted t3_submit_output submission.*observed 2/u);
    } finally {
      await client.close();
      fakeT3.stop();
    }
  });
});
