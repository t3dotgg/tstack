import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleBrief, buildSharedContractBriefText } from "./brief.ts";
import { DEFAULT_FAKE_CAPABILITIES } from "./fake_t3.ts";
import { sha256Bytes } from "./journal.ts";
import { defaultLockPath, loadLockFile } from "./lock.ts";
import { runDefaultT3Build } from "./pipeline.ts";
import type { McpToolCaller } from "./t3.ts";
import { commitFile, initGitRepo, runGit } from "./test_helpers/pipeline_scenario.ts";

test("computeTestBudget and builder brief state exact S/M/L budgets and instruct picking the most important tests", async () => {
  const briefMod = (await import("./brief.ts")) as Record<string, unknown>;
  expect(typeof briefMod.computeTestBudget).toBe("function");
  expect(typeof briefMod.buildTestBudgetBuilderSection).toBe("function");
  const computeTestBudget = briefMod.computeTestBudget as (n: number) => unknown;
  const buildTestBudgetBuilderSection = briefMod.buildTestBudgetBuilderSection as (rules: ReadonlyArray<string>) => string | undefined;

  expect(computeTestBudget(1)).toEqual({ tier: "S", ruleCount: 1, maxJourneys: 1, maxTests: 1 });
  expect(computeTestBudget(3)).toEqual({ tier: "S", ruleCount: 3, maxJourneys: 1, maxTests: 1 });
  expect(computeTestBudget(4)).toEqual({ tier: "M", ruleCount: 4, maxJourneys: 1, maxTests: 2 });
  expect(computeTestBudget(7)).toEqual({ tier: "M", ruleCount: 7, maxJourneys: 1, maxTests: 2 });
  expect(computeTestBudget(8)).toEqual({ tier: "L", ruleCount: 8, maxJourneys: 1, maxTests: 4 });
  expect(computeTestBudget(15)).toEqual({ tier: "L", ruleCount: 15, maxJourneys: 1, maxTests: 4 });
  expect(() => computeTestBudget(0)).toThrow();

  const medium = buildTestBudgetBuilderSection(["R1", "R2", "R3", "R4", "R2"]);
  expect(medium).toBeDefined();
  expect(medium).toContain("- **Tier:** `M` (4 locked answer-key rule(s))");
  expect(medium).toContain("- **Allowance:** at most **1 added journey** + **2 added tests** across the PR diff.");
  expect(medium).toContain("Pick the most important tests");
  expect(medium).toContain("gate record bugfix-test");
  expect(medium).toContain("the one receipt a builder may record directly");

  // Verify runDefaultT3Build injects the budget into the builder prompt and NOT into shared-brief.md.
  const tmp = mkdtempSync(join(tmpdir(), "tstack-budget-brief-"));
  try {
    const repo = join(tmp, "repo");
    const runDir = join(tmp, "run");
    const requestPath = join(tmp, "request.txt");
    const requestText = "Add a feature with 9 locked rules.\n";
    writeFileSync(requestPath, requestText, "utf8");
    const baseSha = initGitRepo(repo);
    runGit(["checkout", "-b", "feat/budget-test"], repo);
    const headSha = commitFile(repo, "app.py", "def f():\n    return 2\n", "impl");

    const rules = Array.from({ length: 9 }, (_, i) => `R-${i + 1}`);
    const entryPoint = {
      kind: "function" as const,
      name: "f",
      signature: "f() -> int",
      input_schema: "{}",
      output_schema: "int",
    };
    const sharedText = buildSharedContractBriefText({
      gradeMode: "oracle-grade",
      entryPoint,
      rules,
      publicFixtures: [],
    });
    expect(sharedText).not.toContain("Test Budget");

    let capturedBuilderMessage = "";
    const client: McpToolCaller = {
      async callTool(name, args) {
        if (name === "t3_thread_launch") {
          capturedBuilderMessage = String(args?.message ?? "");
          return { threadId: "thread-b1", runId: "run-b1" };
        }
        if (name === "t3_thread_wait") {
          return {
            threadId: "thread-b1",
            runId: "run-b1",
            status: "completed",
            output: { claims: ["implemented"], grade_runner: null },
          };
        }
        return {};
      },
    };
    const { lock } = loadLockFile(defaultLockPath());
    const out = await runDefaultT3Build({
      runId: "fs-budget-1",
      runDir,
      repoRoot: repo,
      baseSha,
      baseBranch: "main",
      requestPath,
      requestSha256: sha256Bytes(Buffer.from(requestText, "utf8")),
      projectId: "proj-1",
      lock,
      capabilities: DEFAULT_FAKE_CAPABILITIES,
      client,
      lockedKeySpec: {
        gradeMode: "oracle-grade",
        entryPoint,
        rules,
        publicFixtures: [],
      },
    });
    expect(out.headSha).toBe(headSha);
    expect(capturedBuilderMessage).toContain("### Test Budget (Enforced by Merge Gate)");
    expect(capturedBuilderMessage).toContain("- **Tier:** `L` (9 locked answer-key rule(s))");
    expect(capturedBuilderMessage).toContain("- **Allowance:** at most **1 added journey** + **4 added tests** across the PR diff.");
    expect(capturedBuilderMessage).toContain("Pick the most important tests");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("reviewer and integrity_judge briefs forbid requesting more tests", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tstack-checker-budget-"));
  try {
    const requestPath = join(tmp, "request.txt");
    const requestBytes = Buffer.from("Add get command.\n", "utf8");
    writeFileSync(requestPath, requestBytes);
    const requestSha = sha256Bytes(requestBytes);
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);

    const reviewerBrief = assembleBrief({
      runDir: tmp,
      requestPath,
      expectedRequestSha256: requestSha,
      role: "reviewer",
      briefId: "reviewer-budget-check",
      baseSha,
      headSha,
    });
    expect(reviewerBrief.content).toContain("Test budget: do NOT request adding more tests.");

    const judgeBrief = assembleBrief({
      runDir: tmp,
      requestPath,
      expectedRequestSha256: requestSha,
      role: "integrity_judge",
      briefId: "judge-budget-check",
      baseSha,
      headSha,
      findingContext: "- [T-12345678] test_app.py:1 [new test]",
    });
    expect(judgeBrief.content).toContain("Test budget: do NOT request adding more tests.");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
