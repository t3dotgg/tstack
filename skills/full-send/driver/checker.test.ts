import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKER_NO_OUTPUT_REPAIR_PROMPT, CheckerNoOutputError, createIsolatedCheckout } from "./checker.ts";
import { type CheckerRunRecord, } from "./journal.ts";
import {
  CheckerOutputValidationError,
  type CheckerRole,
  
  type ReviewerOutput,
  validateCheckerOutput,
} from "./schemas.ts";
import {  ThreadStalledError } from "./t3.ts";
import {
  catchError,
  
  
  
  runGit,
  
  snapshotGitGuards,
  
  
  withCheckerScenario,
  wrapClient,
} from "./test_helpers/checker_scenario.ts";

describe("brief integrity and builder claims isolation", () => {
});

describe("strict checker output schema validation", () => {
  test("rejects free text, missing/extra fields, APPROVE with blocker, PASS with REVERT/REPLACE, and invalid role invariants; accepts valid outputs for all 5 roles", () => {
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const blocker = {
      id: "S1", severity: "blocker", category: "general", file: "src/import.ts", line: 3,
      summary: "Multiline quoted CSV note breaks import", claim_challenged: "D1",
    };

    const invalidCases: ReadonlyArray<readonly [CheckerRole, unknown, RegExp | typeof CheckerOutputValidationError]> = [
      ["reviewer", "VERDICT: APPROVE\nLooks good!", CheckerOutputValidationError],
      ["reviewer", { verdict: "APPROVE", reviewed_base: baseSha, findings: [] }, /missing required property 'reviewed_head'/u],
      ["reviewer", { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [], extra_field: true }, /unexpected property 'extra_field'/u],
      ["reviewer", { verdict: "CHANGES", reviewed_base: baseSha, reviewed_head: headSha, findings: [{ ...blocker, extra: 123 }] }, /unexpected property 'extra'/u],
      ["reviewer", { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [blocker] }, /verdict must be 'CHANGES' when any finding has severity 'blocker'/u],
      ["reviewer", { verdict: "CHANGES", reviewed_base: baseSha, reviewed_head: headSha, findings: [] }, /verdict 'CHANGES' requires at least one finding/u],
      ["integrity_judge", { verdict: "PASS", rulings: [{ flag_id: "T-001", ruling: "REVERT", rule: "R4", category: "test-integrity", reason: "Loosened threshold", alternative: "Restore original strict threshold." }] }, /verdict must be 'CHANGES' when any ruling is 'REPLACE' or 'REVERT'/u],
      ["integrity_judge", { verdict: "PASS", rulings: [{ flag_id: "T-002", ruling: "REPLACE", rule: "R1", category: "test-integrity", reason: "Assertion deleted", alternative: "Restore exact assertion matching the request." }] }, /verdict must be 'CHANGES'/u],
      ["integrity_judge", { verdict: "CHANGES", rulings: [{ flag_id: "T-003", ruling: "REPLACE", rule: "R2", category: "test-integrity", reason: "Too loose", alternative: null }] }, /alternative must be a non-empty string when ruling is 'REPLACE'/u],
      ["integrity_judge", { verdict: "PASS", rulings: [{ flag_id: "T-004", ruling: "KEEP", category: "test-integrity", reason: "Missing rule field", alternative: null }] }, /rulings\[0\]\.rule/u],
      ["key_writer_a", { status: "contract", oracle_command: null, rules: [], reason: "CSV contract" }, /entry_point must be provided when status is 'contract'/u],
      ["key_writer_b", { status: "no_contract", oracle_command: "node oracle.js", rules: [], reason: "Docs only" }, /oracle_command must be null/u],
      ["arbiter", { ruling: "maybe", precedent_cited: null, reversible: "yes", decision: "", reason: "unclear" }, CheckerOutputValidationError],
    ];
    for (const [role, payload, expectedErr] of invalidCases) {
      expect(() => validateCheckerOutput(role, payload)).toThrow(expectedErr);
    }

    expect(
      validateCheckerOutput("key_writer_a", {
        status: "contract",
        oracle_command: null,
        rules: ["R4: RFC 4180 quoted fields may span lines"],
        reason: "Deterministic CSV import contract",
        grade_mode: "oracle-grade",
        entry_point: {
          kind: "function",
          name: "parseCsv",
          signature: "parseCsv(text: string) -> string[][]",
          input_schema: "JSON object with string text",
          output_schema: "array of rows of string cells",
        },
        base_runner: null,
        public_fixtures: [{ layer: "core", rule: "R4", input_json: '{"text": "a,b"}' }],
      }).status,
    ).toBe("contract");
    expect(
      validateCheckerOutput("key_writer_b", { status: "no_contract", oracle_command: null, rules: [], reason: "Pure documentation refactor" }).status,
    ).toBe("no_contract");
    expect(
      validateCheckerOutput("integrity_judge", {
        verdict: "PASS",
        rulings: [{ flag_id: "T-001", ruling: "KEEP", rule: "R7", category: "test-integrity", reason: "Valid new test", alternative: null }],
      }).verdict,
    ).toBe("PASS");
    expect(
      validateCheckerOutput("arbiter", {
        ruling: "uphold", agrees_with: "reviewer", category: "general", precedent_establishes_reading: true,
        precedent_cited: { kind: "standard", reference: "RFC 4180 §2.6", behavior: "Double-quoted fields may contain line breaks." },
        reversible: true, decision: "Keep blocker; support multiline quoted fields", reason: "Standard CSV allows line breaks inside double quotes.",
      }).ruling,
    ).toBe("uphold");
  });
});

describe("isolated fresh-clone checkout and cleanup lifecycle", () => {

  test("preserves failed invalid-output projects across subsequent stall-and-reattach cleanup lifecycle (Fix H)", async () => {
    await withCheckerScenario({ prefix: "tstack-pr2-invalid-and-resume-", repoName: "builder-repo", defaultApprove: true }, async (s) => {
      const beforeGuards = snapshotGitGuards(s.repoDir);
      const invalidBrief = s.brief("rev-invalid-1");
      const invalidCheckoutDirs: string[] = [];
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "on_call",
        remaining: 2,
        handler(args) {
          const root = s.fakeT3.projects.get(String(args.projectId))?.workspaceRoot;
          if (root) invalidCheckoutDirs.push(root);
        },
      });
      s.fakeT3.injectFault("t3_thread_wait", {
        kind: "invalid_output",
        remaining: 4,
        output: {
          verdict: "APPROVE", reviewed_base: s.baseSha, reviewed_head: s.headSha,
          findings: [{ id: "B1", severity: "blocker", category: "general", file: "x.ts", line: 1, summary: "bad", claim_challenged: null }],
        },
      });

      const invalidErr = await catchError<CheckerNoOutputError>(() => s.runChecker(invalidBrief));
      expect(invalidErr).toBeInstanceOf(CheckerNoOutputError);
      expect(invalidErr!.message).toMatch(/verdict must be 'CHANGES' when any finding has severity 'blocker'/u);
      expect(s.fakeT3.launchedThreads).toHaveLength(2);
      const repairSends = s.calls("t3_thread_send");
      expect(repairSends).toHaveLength(2);
      expect(repairSends.map((c) => c.args.threadId)).toEqual(s.fakeT3.launchedThreads.map((t) => t.threadId));
      const expectedRepairMsg =
        `${CHECKER_NO_OUTPUT_REPAIR_PROMPT}\n\nRejected submission validation error:\n<<<\n` +
        `Invalid reviewer output: verdict must be 'CHANGES' when any finding has severity 'blocker'\n>>>`;
      for (const sendCall of repairSends) expect(sendCall.args.message).toBe(expectedRepairMsg);

      expect(s.fakeT3.projects.size).toBe(2);
      const retainedInvalidIds = [...s.fakeT3.projects.keys()].sort();
      expect(invalidCheckoutDirs).toHaveLength(2);
      for (const dir of invalidCheckoutDirs) expect(existsSync(dir)).toBe(true);
      const cid1 = s.cid("rev-invalid-1");
      const rec1 = s.checkerRecord(cid1);
      const rec2 = s.checkerRecord(`${cid1}:cap-retry-2`);
      expect(rec1?.status).toBe("no_output");
      expect(rec1?.projectPreserved).toBe(true);
      expect(rec1?.cleanedUp).toBe(false);
      expect(rec2?.status).toBe("no_output");
      expect(rec2?.projectPreserved).toBe(true);
      expect(rec2?.cleanedUp).toBe(false);
      expect(snapshotGitGuards(s.repoDir)).toEqual(beforeGuards);

      // Run stall-and-reattach on the SAME server & journal while the 2 failed invalid-output projects remain retained.
      const launchesBeforeResume = s.fakeT3.launchedThreads.length;
      const createsBeforeResume = s.fakeT3.createdProjects.length;
      const resumeBrief = s.brief("rev-resume-1");
      s.fakeT3.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });

      const firstWaitErr = await catchError<ThreadStalledError>(() => s.runChecker(resumeBrief, { timeoutMs: 5_000 }));
      expect(firstWaitErr).toBeInstanceOf(ThreadStalledError);
      expect(firstWaitErr!.stopReason).toBe("stalled_on_approval");
      expect(s.fakeT3.projects.size).toBe(3);
      const retainedProj = s.fakeT3.createdProjects.at(-1)!;
      expect([...s.fakeT3.projects.keys()].sort()).toEqual([...retainedInvalidIds, retainedProj.id].sort());
      expect(s.fakeT3.projects.has(retainedProj.id)).toBe(true);
      expect(existsSync(retainedProj.workspaceRoot!)).toBe(true);

      s.fakeT3.setThreadState(s.fakeT3.launchedThreads.at(-1)!.threadId, { status: "completed", pendingRequestCount: 0 });
      const resumed = await s.runChecker(resumeBrief, { timeoutMs: 5_000 });
      expect(resumed.reattached).toBe(true);
      expect(resumed.output).toEqual(s.approveOut);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBeforeResume + 1);
      expect(s.fakeT3.createdProjects.length).toBe(createsBeforeResume + 1);
      expect(s.fakeT3.projects.size).toBe(2);
      expect([...s.fakeT3.projects.keys()].sort()).toEqual(retainedInvalidIds);
      expect(s.fakeT3.projects.has(retainedProj.id)).toBe(false);
      expect(existsSync(retainedProj.workspaceRoot!)).toBe(false);
      for (const dir of invalidCheckoutDirs) expect(existsSync(dir)).toBe(true);
      expect(snapshotGitGuards(s.repoDir)).toEqual(beforeGuards);
    });
  });

  test("Batch PR 2 (R-P11): createIsolatedCheckout clones via pack protocol, ignores transient tmp_objdir-* entries, and checks out unreferenced commits", () => {
    const tmp = mkdtempSync(join(tmpdir(), "fullsend-rp11-"));
    try {
      const repoDir = join(tmp, "repo with space");
      const workRoot = join(tmp, "work");
      mkdirSync(repoDir, { recursive: true });
      runGit(["init", "-b", "main"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      writeFileSync(join(repoDir, "file.txt"), "base-v1\n", "utf8");
      runGit(["add", "file.txt"], repoDir);
      runGit(["commit", "-m", "c1"], repoDir);
      const c1 = runGit(["rev-parse", "HEAD"], repoDir);

      writeFileSync(join(repoDir, "file.txt"), "orphan-v2\n", "utf8");
      runGit(["add", "file.txt"], repoDir);
      runGit(["commit", "-m", "c2-orphan"], repoDir);
      const c2 = runGit(["rev-parse", "HEAD"], repoDir);
      runGit(["reset", "--hard", c1], repoDir);

      const transientObjDir = join(repoDir, ".git", "objects", "tmp_objdir-t3-checkpoint-race");
      mkdirSync(transientObjDir, { recursive: true });
      symlinkSync(join(tmp, "vanished-pack-file"), join(transientObjDir, "pack-vanished.tmp"));

      for (const [sha, expectedContent] of [[c1, "base-v1\n"], [c2, "orphan-v2\n"]] as const) {
        const out = createIsolatedCheckout(repoDir, sha, workRoot);
        expect(out.commitSha).toBe(sha);
        expect(runGit(["rev-parse", "HEAD"], out.checkoutDir)).toBe(sha);
        expect(runGit(["remote"], out.checkoutDir)).toBe("");
        expect(runGit(["status", "--porcelain"], out.checkoutDir)).toBe("");
        expect(readFileSync(join(out.checkoutDir, "file.txt"), "utf8")).toBe(expectedContent);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("V1 T2 regression: CSV multiline quote S1 escape (V1-P13)", () => {
});

describe("S1/S2: submission receipt trust and brief-bound SHA verification", () => {
  const pagedOpts = {
    prefix: "tstack-pr2-s1-s2-", runId: "fs-s1-s2",
    fakeT3: { activityPageSize: 2, activityMaxCharsPerItem: 120 },
  };

  test("trusts T3 output receipt across truncated/input-first activity items without repair sends", async () => {
    await withCheckerScenario(pagedOpts, async (s) => {
      const hugeBlockerOut: ReviewerOutput = {
        verdict: "CHANGES", reviewed_base: s.baseSha, reviewed_head: s.headSha,
        findings: [{
          id: "S1", severity: "blocker", category: "general", file: "src/import.ts", line: 3,
          summary: `{"name":"not_submit","toolName":"also_not_submit"} ${"x".repeat(600)}`, claim_challenged: "D1",
        }],
      };
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [{ status: "completed", output: hugeBlockerOut, omitToolOutput: true, inputFirst: true }],
      });

      const res = await s.runChecker(s.brief("s1-trust-t3-receipt"), { baseSha: undefined });
      expect(res.output).toEqual(hugeBlockerOut);
      expect(s.fakeT3.launchedThreads.length).toBe(1);
      expect(s.calls("t3_thread_send").length).toBe(0);
      expect(s.fakeT3.projects.size).toBe(0);
    });
  });

  test("preserves failed missing-output projects while enforcing brief-bound baseSha and commitSha on fresh runs, pre-launch validation, and cached replay", async () => {
    await withCheckerScenario(pagedOpts, async (s) => {
      s.fakeT3.setDefaultOutput(null);
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: "Did not call submit tool.",
      });
      s.fakeT3.injectFault("t3_thread_send", {
        kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: "Still did not call submit tool.",
      });

      const zeroErr = await catchError<CheckerNoOutputError>(() => s.runChecker(s.brief("s1-zero"), { baseSha: undefined }));
      expect(zeroErr).toBeInstanceOf(CheckerNoOutputError);
      expect(zeroErr!.message).toMatch(/completed with no structured output/u);
      expect(s.fakeT3.projects.size).toBe(2);
      const s1RetainedIds = [...s.fakeT3.projects.keys()].sort();
      const rec1 = s.checkerRecord(s.cid("s1-zero"));
      expect(rec1?.status).toBe("no_output");
      expect(rec1?.projectPreserved).toBe(true);
      expect(rec1?.lastAssistantMessage).toBe("Still did not call submit tool.");

      // S2a: On the SAME server & journal, omitting baseSha rejects wrong reviewed_base while preserving both earlier S1 projects AND both new S2 failed projects.
      const wrongBaseSha = "9".repeat(40);
      const wrongBaseOut: ReviewerOutput = { verdict: "APPROVE", reviewed_base: wrongBaseSha, reviewed_head: s.headSha, findings: [] };
      const wrongBaseBrief = s.brief("s2-wrong-base");
      s.fakeT3.setDefaultOutput(wrongBaseOut);

      await expect(s.runChecker(wrongBaseBrief, { baseSha: undefined })).rejects.toThrow(/expected brief-bound baseSha/u);
      expect(s.fakeT3.projects.size).toBe(4);
      const allProjectIds = [...s.fakeT3.projects.keys()];
      for (const id of s1RetainedIds) expect(allProjectIds).toContain(id);
      const s2NewIds = allProjectIds.filter((id) => !s1RetainedIds.includes(id));
      expect(s2NewIds).toHaveLength(2);

      // S2b: Caller passing wrong commitSha vs brief-bound headSha fails before any MCP call.
      const callsBefore = s.fakeT3.calls.length;
      await expect(s.runChecker(wrongBaseBrief, { commitSha: s.baseSha, baseSha: undefined })).rejects.toThrow(
        /disagrees with verified brief commit/u,
      );
      expect(s.fakeT3.calls.length).toBe(callsBefore);

      // S2c: Cached completed journal entry with wrong reviewed_base is rejected on replay.
      const cachedWrongBrief = s.brief("s2-cached-wrong-base");
      s.appendSeededCompletedReviewer(cachedWrongBrief, wrongBaseOut);
      await expect(s.runChecker(cachedWrongBrief)).rejects.toThrow(/expected brief-bound baseSha/u);
    });
  });
});

describe("S3/S4/S5/S6: pre-journaling, lock-drift refusal, and create/delete reconciliation", () => {
  const durabilityOpts = {
    prefix: "tstack-pr2-s3-s4-s5-", runId: "fs-s3-s4-s5", defaultApprove: true,
    fakeT3: { projectListPageSize: 1 },
  };

  test("S3: pre-journals project & checkout before launch, rejects cross-project replay, and deduplicates dropped or empty launch retries", async () => {
    await withCheckerScenario(durabilityOpts, async (s) => {
      // S3a: drop_after_launch (502)
      const s3Brief = s.brief("s3-drop-launch");
      const s3Key = s.cid("s3-drop-launch");
      let preparedBeforeLaunch: CheckerRunRecord | undefined;
      const spyClient = wrapClient(s.client, (name, _args, next) => {
        if (name === "t3_thread_launch" && preparedBeforeLaunch === undefined) preparedBeforeLaunch = s.checkerRecord(s3Key);
        return next();
      });
      s.fakeT3.injectFault("t3_thread_launch", { kind: "drop_after_launch", status: 502 });
      await expect(s.runChecker(s3Brief, { client: spyClient })).rejects.toThrow(/502/u);

      expect(s.fakeT3.createdProjects.length).toBe(1);
      expect(s.fakeT3.projects.size).toBe(1);
      const preparedProject = s.fakeT3.createdProjects[0]!;
      expect(preparedBeforeLaunch?.status).toBe("prepared");
      expect(preparedBeforeLaunch?.projectId).toBe(preparedProject.id);
      expect(preparedBeforeLaunch?.checkoutDir).toBe(preparedProject.workspaceRoot);
      expect(existsSync(preparedProject.workspaceRoot!)).toBe(true);

      const decoyProj = await s.client.callTool<{ id: string }>("t3_project_create", {
        title: "decoy-cross-project", workspaceRoot: join(s.tmp, "decoy"),
      });
      await expect(
        s.client.callTool("t3_thread_launch", { projectId: decoyProj.id, title: "cross-project-replay", clientRequestId: s3Key, message: "should fail" }),
      ).rejects.toThrow(/already bound to project/u);
      await s.client.callTool("t3_project_delete", { projectId: decoyProj.id, force: true });

      const projectsBeforeRetry = s.fakeT3.createdProjects.length;
      const threadsBeforeRetry = s.fakeT3.launchedThreads.length;
      const s3Res = await s.runChecker(s3Brief);
      expect(s3Res.reattached).toBe(true);
      expect(s3Res.projectId).toBe(preparedProject.id);
      expect(s.fakeT3.createdProjects.length).toBe(projectsBeforeRetry);
      expect(s.fakeT3.launchedThreads.length).toBe(threadsBeforeRetry);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(existsSync(preparedProject.workspaceRoot!)).toBe(false);
      expect(s.checkerRecord(s3Key)?.cleanedUp).toBe(true);

      // S3b: empty_launch_reply ({}) preserves project & checkout for deduplicated retry.
      const s3EmptyBrief = s.brief("s3-empty-launch");
      const projectsBeforeEmpty = s.fakeT3.createdProjects.length;
      s.fakeT3.injectFault("t3_thread_launch", { kind: "empty_launch_reply" });
      await expect(s.runChecker(s3EmptyBrief)).rejects.toThrow(/returned no threadId/u);
      expect(s.fakeT3.projects.size).toBe(1);
      const emptyLaunchProj = s.fakeT3.createdProjects[projectsBeforeEmpty]!;
      expect(existsSync(emptyLaunchProj.workspaceRoot!)).toBe(true);

      const s3EmptyRetry = await s.runChecker(s3EmptyBrief);
      expect(s3EmptyRetry.reattached).toBe(true);
      expect(s3EmptyRetry.projectId).toBe(emptyLaunchProj.id);
      expect(s.fakeT3.createdProjects.length).toBe(projectsBeforeEmpty + 1);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(existsSync(emptyLaunchProj.workspaceRoot!)).toBe(false);
    });
  });

  test("S6: pre-journals checkout before project create and reconciles dropped create via paginated t3_project_list", async () => {
    await withCheckerScenario(durabilityOpts, async (s) => {
      const s6Brief = s.brief("s6-drop-create");
      const s6Key = s.cid("s6-drop-create");
      let preparedBeforeCreate: CheckerRunRecord | undefined;
      const spyClient = wrapClient(s.client, (name, _args, next) => {
        if (name === "t3_project_create" && preparedBeforeCreate === undefined) preparedBeforeCreate = s.checkerRecord(s6Key);
        return next();
      });
      s.fakeT3.injectFault("t3_project_create", { kind: "drop_after_create", status: 502 });
      await expect(s.runChecker(s6Brief, { client: spyClient })).rejects.toThrow(/502/u);

      expect(s.fakeT3.createdProjects.length).toBe(1);
      const createdProj = s.fakeT3.createdProjects[0]!;
      expect(preparedBeforeCreate?.status).toBe("prepared");
      expect(preparedBeforeCreate?.checkoutDir).toBe(createdProj.workspaceRoot);
      expect(preparedBeforeCreate?.projectId).toBeUndefined();
      expect(existsSync(createdProj.workspaceRoot!)).toBe(true);

      const s6Res = await s.runChecker(s6Brief);
      expect(s6Res.projectId).toBe(createdProj.id);
      expect(s.fakeT3.createdProjects.length).toBe(1);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(existsSync(createdProj.workspaceRoot!)).toBe(false);
    });
  });
});
