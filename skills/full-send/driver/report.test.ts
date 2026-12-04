import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeRun } from "./driver.ts";
import { appendNextJournalEntry } from "./journal.ts";
import { OWNER_DECISION_SCOPE_NOTE } from "./pr.ts";
import { buildRunReport, formatRunReportMarkdown, type JournalRunReport } from "./report.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const FULLSEND_BIN = join(SCRIPT_DIR, "..", "scripts", "fullsend");

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const runGit = (args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  };
  runGit(["init", "-b", "main"]);
  runGit(["config", "user.name", "tstack-test"]);
  runGit(["config", "user.email", "test@example.invalid"]);
  runGit(["remote", "add", "origin", "https://github.com/BrettHamlin/tstack.git"]);
  writeFileSync(join(dir, "README.md"), "# report test\n");
  runGit(["add", "README.md"]);
  runGit(["commit", "-m", "init"]);
  return runGit(["rev-parse", "HEAD"]);
}

async function runCli(args: ReadonlyArray<string>, env: Record<string, string | undefined>) {
  const proc = Bun.spawn([FULLSEND_BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("PR 9: journal-built report and strict CLI fullsend report", () => {
  let tmpDir: string;
  let repoDir: string;
  let baseSha: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-pr9-report-"));
    repoDir = join(tmpDir, "repo");
    baseSha = initGitRepo(repoDir);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("report is reconstructed 100% from journal (never builder prose) and surfaces warnings, decisions, PR, and merge SHA", async () => {
    const stateDir = join(tmpDir, "state-completed");
    const headSha = "9".repeat(40);
    const mergeSha = "8".repeat(40);
    const init = initializeRun({
      runId: "fs-report-demo-1",
      requestBytes: Buffer.from("Add journal-built report.\n", "utf8"),
      repoRoot: repoDir,
      repoSlug: "BrettHamlin/tstack",
      baseSha,
      baseBranch: "main",
      projectId: "proj-rep",
      stateDir,
      mode: "full",
    });

    const jp = init.runPaths.journalPath;
    appendNextJournalEntry(jp, {
      runId: init.runId,
      type: "transition_completed",
      stage: "issue",
      transitionId: `${init.runId}:issue:1`,
      payload: {
        issue: {
          number: 99,
          url: "https://github.com/BrettHamlin/tstack/issues/99",
          createdAt: "2026-12-03T18:00:00Z",
          repo: "BrettHamlin/tstack",
          bodySha256: init.requestSha256,
        },
      },
    });
    appendNextJournalEntry(jp, {
      runId: init.runId,
      type: "transition_completed",
      stage: "preflight",
      transitionId: `${init.runId}:preflight:1`,
      payload: {
        bunPath: "/usr/local/bin/bun",
        lockPath: init.lockPath,
        lockSha256: "7".repeat(64),
        tokenSid: "sid-report",
        tokenExpiresAt: "2026-12-05T18:00:00.000Z",
        warnings: ["T3 bearer token (sid=sid-report) expires in 48h (at 2026-12-05T18:00:00.000Z); re-authenticate soon."],
      },
    });
    appendNextJournalEntry(jp, {
      runId: init.runId,
      type: "build_completed",
      stage: "build",
      transitionId: `${init.runId}:build:1`,
      payload: {
        headSha,
        branch: "feat/report",
        baseBranch: "main",
        claims: ["BUILDER_PROSE_DECISION: Do not trust this unverified builder claim in Decisions made for you."],
      },
    });
    appendNextJournalEntry(jp, {
      runId: init.runId,
      type: "decision_recorded",
      stage: "arbiter",
      transitionId: `${init.runId}:arbiter:r1:dec`,
      payload: {
        round: 1,
        headSha,
        findingId: "F-9",
        findingKey: "fk-0123456789abcdef",
        decision: "Use ISO-8601 UTC timestamps in report output.",
        precedentCited: {
          kind: "codebase",
          reference: "journal.ts:338",
          behavior: "Journal entries record ISO-8601 UTC timestamps.",
        },
        reversible: true,
        agreesWith: "builder",
        agreeingFamilies: ["anthropic", "google"],
        arbiterModel: "claude-fable-5-2",
        reason: "Matches existing journal timestamp convention.",
      },
    });
    appendNextJournalEntry(jp, {
      runId: init.runId,
      type: "pr_recorded",
      stage: "pr",
      transitionId: `${init.runId}:pr:1`,
      payload: {
        number: 202,
        url: "https://github.com/BrettHamlin/tstack/pull/202",
        headSha,
        branch: "feat/report",
        baseBranch: "main",
        title: "Add journal-built report.",
        decisionsCount: 1,
      },
    });
    appendNextJournalEntry(jp, {
      runId: init.runId,
      type: "merge_recorded",
      stage: "merge",
      transitionId: `${init.runId}:merge:1`,
      payload: {
        prNumber: 202,
        prUrl: "https://github.com/BrettHamlin/tstack/pull/202",
        headSha,
        mergeCommitSha: mergeSha,
        method: "merge",
        alreadyMerged: false,
      },
    });
    appendNextJournalEntry(jp, {
      runId: init.runId,
      type: "run_completed",
      stage: "report",
      transitionId: `${init.runId}:complete`,
      payload: {},
    });

    const report = buildRunReport(init.runId, stateDir);
    expect(report.status).toBe("completed");
    expect(report.request.issueUrl).toBe("https://github.com/BrettHamlin/tstack/issues/99");
    expect(report.request.sha256).toBe(init.requestSha256);
    expect(report.stages.pr?.url).toBe("https://github.com/BrettHamlin/tstack/pull/202");
    expect(report.stages.merge?.mergeCommitSha).toBe(mergeSha);
    expect(report.warnings.length).toBe(1);
    expect(report.decisionsMadeForYou.length).toBe(1);
    expect(report.decisionsMadeForYou[0]!.decision).toBe("Use ISO-8601 UTC timestamps in report output.");

    const md = formatRunReportMarkdown(report);
    expect(md).toContain("## Warnings");
    expect(md).toContain("expires in 48h");
    expect(md).toContain("## Decisions made for you");
    expect(md).toContain("Use ISO-8601 UTC timestamps in report output.");
    expect(md).not.toContain("BUILDER_PROSE_DECISION");
    expect(md).toContain(OWNER_DECISION_SCOPE_NOTE);

    // CLI fullsend report (Markdown and --json) + fullsend status text output
    const cliEnv = { ...process.env, FULLSEND_STATE_DIR: stateDir };
    const reportJsonRes = await runCli(["report", init.runId, "--json"], cliEnv);
    expect(reportJsonRes.exitCode).toBe(0);
    const parsedJson = JSON.parse(reportJsonRes.stdout) as JournalRunReport;
    expect(parsedJson.runId).toBe(init.runId);
    expect(parsedJson.stages.merge?.mergeCommitSha).toBe(mergeSha);

    const reportMdRes = await runCli(["report", init.runId], cliEnv);
    expect(reportMdRes.exitCode).toBe(0);
    expect(reportMdRes.stdout).toBe(md);

    const statusTextRes = await runCli(["status", init.runId], cliEnv);
    expect(statusTextRes.exitCode).toBe(0);
    expect(statusTextRes.stdout).toContain("pr_url: https://github.com/BrettHamlin/tstack/pull/202");
    expect(statusTextRes.stdout).toContain(`merge_sha: ${mergeSha}`);
    expect(statusTextRes.stdout).toContain("warning: T3 bearer token");
  });

  test("strict parseArgs on fullsend report rejects unknown flags, extra positionals, empty --state-dir=, boolean values, and unknown run IDs", async () => {
    const stateDir = join(tmpDir, "state-cli-strict");
    const cliEnv = { ...process.env, FULLSEND_STATE_DIR: stateDir };

    const unknownFlag = await runCli(["report", "fs-x", "--bogus"], cliEnv);
    expect(unknownFlag.exitCode).toBe(1);
    expect(unknownFlag.stderr).toMatch(/Unknown option '--bogus'/u);

    const extraPositional = await runCli(["report", "fs-x", "extra-arg"], cliEnv);
    expect(extraPositional.exitCode).toBe(1);
    expect(extraPositional.stderr).toContain("report takes exactly one <run-id> argument");

    const missingRunId = await runCli(["report"], cliEnv);
    expect(missingRunId.exitCode).toBe(1);
    expect(missingRunId.stderr).toContain("report requires <run-id>");

    const emptyStateDir = await runCli(["report", "fs-x", "--state-dir="], cliEnv);
    expect(emptyStateDir.exitCode).toBe(1);
    expect(emptyStateDir.stderr).toContain("Option '--state-dir' requires a non-empty value.");

    const boolValue = await runCli(["report", "--json", "true", "fs-x"], cliEnv);
    expect(boolValue.exitCode).toBe(1);
    expect(boolValue.stderr).toContain("Boolean option '--json' does not take a value");

    const missingRun = await runCli(["report", "fs-does-not-exist"], cliEnv);
    expect(missingRun.exitCode).toBe(1);
    expect(missingRun.stderr).toContain("Run 'fs-does-not-exist' does not exist");
    expect(existsSync(join(stateDir, "runs", "fs-does-not-exist"))).toBe(false);

    const badMode = await runCli(["start", "hello", "--mode", "bogus", "--repo-root", repoDir], cliEnv);
    expect(badMode.exitCode).toBe(1);
    expect(badMode.stderr).toContain("Invalid --mode 'bogus'");

    const dupMode = await runCli(
      ["start", "hello", "--mode", "skeleton", "--mode", "full", "--repo-root", repoDir],
      cliEnv,
    );
    expect(dupMode.exitCode).toBe(1);
    expect(dupMode.stderr).toContain("Option '--mode' may only be specified once.");
  });
});
