import { describe, expect, test } from "bun:test";
import { existsSync,      } from "node:fs";
import { join } from "node:path";
import {  CheckerNoOutputError, } from "./checker.ts";
import { type CheckerRunRecord, } from "./journal.ts";
import {
  
  
  
  type ReviewerOutput,
  
} from "./schemas.ts";
import {
  catchError,
  
  
  
  
  
  
  
  
  withCheckerScenario,
  wrapClient,
} from "./test_helpers/checker_scenario.ts";

describe("brief integrity and builder claims isolation", () => {
});

describe("strict checker output schema validation", () => {
});

describe("isolated fresh-clone checkout and cleanup lifecycle", () => {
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
