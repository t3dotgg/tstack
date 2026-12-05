import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {  mkdtempSync,  rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeT3Server } from "./fake_t3.ts";
import type { PipelineOptions } from "./pipeline.ts";
import {
  
  
  
  type ReviewerOutput,
  
} from "./schemas.ts";
import {
  approveReviewOut,
  
  commitFile,
  noContractKeyOut,
  
  runGit,
  
  withPipelineScenario,
  type PipelineScenario,
  type PipelineScenarioOptions,
} from "./test_helpers/pipeline_scenario.ts";

type OutputArgs = Parameters<NonNullable<NonNullable<PipelineScenarioOptions["fakeT3"]>["outputHandler"]>>[0];
type OutputCtx = { readonly title: string; readonly msg: string; readonly args: OutputArgs; readonly s: PipelineScenario };
type RoleHandler = (ctx: OutputCtx) => unknown;
type RoleHandlers = {
  readonly keyWriter?: RoleHandler;
  readonly arbiter?: RoleHandler;
  readonly integrity?: RoleHandler;
  readonly reviewer?: RoleHandler;
  readonly build?: RoleHandler;
  readonly fixThread?: RoleHandler;
  readonly repair?: RoleHandler;
  readonly fixSend?: RoleHandler;
};
type FindingSpec = {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly summary: string;
  readonly category?: ReviewerOutput["findings"][number]["category"];
};
const MERGE_SHA = "9".repeat(40);
const isKeyWriter = (title: string): boolean => title.includes("key_writer_a") || title.includes("key_writer_b");

const builderOut = (claim: string, grade_runner: unknown = null) => ({ claims: [claim], grade_runner });
const replyOne = (finding_id: string, action: "fix" | "dispute", reason: string) => () => ({
  responses: [{ finding_id, action, reason }],
});

const changesReviewOut = (base: string, head: string, f: FindingSpec): ReviewerOutput => ({
  verdict: "CHANGES",
  reviewed_base: base,
  reviewed_head: head,
  findings: [{ id: f.id, severity: "blocker", category: f.category ?? "general", file: f.file, line: f.line, summary: f.summary, claim_challenged: null }],
});

const ambiguousArbiterOut = (decision: string, reason: string, category = "general") => ({
  ruling: "ambiguous",
  category,
  decision,
  reason,
  precedent_cited: null,
  precedent_establishes_reading: false,
  reversible: false,
  agrees_with: "neither",
});

const extractReviewedHead = (msg: string, fallback: string): string =>
  msg.match(/- Head commit: `([0-9a-f]{40})`/u)?.[1] ?? fallback;

const initReq = (s: PipelineScenario, text: string, extra?: Partial<Parameters<PipelineScenario["initRun"]>[0]>) =>
  s.initRun({ requestBytes: Buffer.from(text, "utf8"), ...extra });

const collectFixRpcs = (fake: FakeT3Server, fixKeyFragment: string) =>
  fake.calls
    .filter(
      (c) =>
        c.toolName === "t3_thread_send" ||
        (c.toolName === "t3_thread_launch" &&
          (String(c.args.title ?? "").startsWith("fullsend-fix-") ||
            String(c.args.clientRequestId ?? "").includes(fixKeyFragment))),
    )
    .map((c) => `${c.toolName}:${String(c.args.clientRequestId ?? "")}`);

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "tstack-pipeline-resume-builder-"));
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

async function withScenario(
  name: string,
  opts: Omit<PipelineScenarioOptions, "fakeT3" | "initialCommit"> & {
    readonly commit?: readonly [string, string, string];
    readonly handlers: RoleHandlers;
  },
  fn: (s: PipelineScenario) => Promise<void>,
): Promise<void> {
  let ref!: PipelineScenario;
  const { commit, handlers, ...rest } = opts;
  await withPipelineScenario(
    tmpDir,
    name,
    {
      mergeSha: MERGE_SHA,
      ...rest,
      ...(commit ? { initialCommit: { file: commit[0], content: commit[1], message: commit[2] } } : {}),
      fakeT3: {
        outputHandler: (args) => {
          const ctx: OutputCtx = { title: String(args.title ?? ""), msg: String(args.message ?? ""), args, s: ref };
          if (isKeyWriter(ctx.title)) return handlers.keyWriter ? handlers.keyWriter(ctx) : noContractKeyOut("Simple.");
          if (ctx.title.includes("arbiter") && handlers.arbiter) return handlers.arbiter(ctx);
          if (ctx.title.includes("integrity_judge") && handlers.integrity) return handlers.integrity(ctx);
          if (ctx.title.includes("reviewer") && handlers.reviewer) return handlers.reviewer(ctx);
          if (ctx.title.startsWith("fullsend-build-") && handlers.build) return handlers.build(ctx);
          if (ctx.title.startsWith("fullsend-fix-") && handlers.fixThread) return handlers.fixThread(ctx);
          if (ctx.msg.includes("Same-Thread Repair Turn") && handlers.repair) return handlers.repair(ctx);
          if ((ctx.msg.includes("## Fix Required (") || ctx.msg.includes("Owner authoritative ruling to unblock review stop")) && handlers.fixSend) {
            return handlers.fixSend(ctx);
          }
          return {};
        },
      },
    },
    async (s) => {
      ref = s;
      await fn(s);
    },
  );
}

describe("CLI resume (--answer, --extend-limit, config overrides, and S1-S4 regressions)", () => {
});

describe("builder grade_runner schema, rubric, and git-derived facts (R-P16/R-P17)", () => {
});

describe("builder output validation, same-thread repair, fresh retry, and builder_no_output resume (R-P16/R-P17)", () => {

  test("invalid review fix output routes through repair -> fresh retry -> builder_no_output and bare resume (:resumed-1) merges", async () => {
    const mergeSha = "d".repeat(40);
    let sha2 = "";
    let reviewFixSendCount = 0;
    let reviewFixRetryLaunchCount = 0;

    await withScenario(
      "bootstrap-rp16-review-fix-recovery",
      {
        branch: "feat/review-fix-recovery",
        commit: ["app.py", "x = 1\n", "c1"],
        mergeSha,
        handlers: {
          build: () => builderOut("Initial"),
          fixThread: () => {
            reviewFixRetryLaunchCount += 1;
            return builderOut("Retry failed");
          },
          fixSend: ({ s }) => {
            reviewFixSendCount += 1;
            if (reviewFixSendCount === 1) return builderOut("No commit");
            sha2 = commitFile(s.repoDir, "app.py", "x = 2\n", "c2");
            return builderOut("Fixed review finding");
          },
          repair: () => builderOut("Repair also no commit"),
          reviewer: ({ msg, s }) =>
            extractReviewedHead(msg, s.headSha) === s.headSha
              ? changesReviewOut(s.baseSha, s.headSha, { id: "RF-1", category: "correctness", file: "app.py", line: 1, summary: "Set x = 2." })
              : approveReviewOut(s.baseSha, sha2),
        },
      },
      async (s) => {
        const sha1 = s.headSha;
        const init = initReq(s, "Set x = 2.\n");
        const overrides: Partial<PipelineOptions> = { requestBuilderReply: replyOne("RF-1", "fix", "Will fix.") };

        const stopped = await s.run(overrides);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stage).toBe("review");
        expect(stopped.runStopped?.stopReason).toBe("builder_no_output");
        expect(reviewFixRetryLaunchCount).toBe(1);

        const resumed = await s.run(overrides);
        expect(resumed.status).toBe("completed");
        expect(resumed.headSha).toBe(sha2);
        expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
        expect(collectFixRpcs(s.fake, `:fix:review:round-1:${sha1}`)).toEqual([
          `t3_thread_send:fullsend:${init.runId}:fix:review:round-1:${sha1}`,
          `t3_thread_send:fullsend:${init.runId}:fix:review:round-1:${sha1}:repair`,
          `t3_thread_launch:fullsend:${init.runId}:fix:review:round-1:${sha1}:retry`,
          `t3_thread_send:fullsend:${init.runId}:fix:review:round-1:${sha1}:resumed-1`,
        ]);
      },
    );
  });

  test("completed idle builder turn with no t3_submit_output routes to repair, and fix rewinding to baseSha or earlier feature commit is rejected", async () => {
    const mergeSha = "e".repeat(40);
    let shaA = "";
    let shaB = "";
    let shaC = "";
    const repairPrompts: string[] = [];
    let buildRepairSeen = false;
    let fixRetryPrompt = "";

    await withScenario(
      "bootstrap-rp16-idle-no-output-and-reset-to-base",
      {
        branch: "feat/idle-and-base-guard",
        commit: ["app.py", "x = 0\n", "feature commit A"],
        mergeSha,
        handlers: {
          build: () => builderOut("Initial"),
          fixThread: ({ msg, s }) => {
            fixRetryPrompt = msg;
            runGit(["reset", "--hard", shaB], s.repoDir);
            shaC = commitFile(s.repoDir, "app.py", "x = 2\n", "real fix C");
            return builderOut("Committed real fix C");
          },
          fixSend: ({ s }) => {
            runGit(["reset", "--hard", shaA], s.repoDir);
            return builderOut("Rewound to A");
          },
          repair: ({ msg, s }) => {
            repairPrompts.push(msg);
            if (!buildRepairSeen) {
              buildRepairSeen = true;
              return builderOut("Submitted on repair");
            }
            runGit(["reset", "--hard", s.baseSha], s.repoDir);
            return builderOut("Reset to base");
          },
          reviewer: ({ s }) => approveReviewOut(s.baseSha, shaC),
        },
      },
      async (s) => {
        shaA = s.headSha;
        shaB = s.commit("app.py", "x = 1\n", "feature commit B");

        let initialBuildRunId: string | undefined;
        s.fake.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          threadStatus: "completed",
          remaining: 10,
          match: (args, thread) => {
            if (!thread?.title.startsWith("fullsend-build-")) return false;
            if (!initialBuildRunId) initialBuildRunId = thread.runId ?? undefined;
            if (args.runId !== initialBuildRunId) return false;
            thread.status = "completed";
            thread.pendingRequestCount = 0;
            thread.output = undefined;
            return true;
          },
        });

        initReq(s, "Set x = 2.\n");
        const done = await s.run({
          proofRunner: ({ headSha }) =>
            headSha === shaB
              ? { passed: false, commands: ["true"], summary: "fail", failureReason: "x must be 2" }
              : { passed: true, commands: ["true"], summary: "ok" },
          waitPollTimeoutMs: 20,
        });

        expect(done.status).toBe("completed");
        expect(done.headSha).toBe(shaC);
        expect(done.headSha).not.toBe(shaA);
        expect(done.headSha).not.toBe(s.baseSha);
        expect(done.merge?.mergeCommitSha).toBe(mergeSha);
        expect(repairPrompts).toHaveLength(2);
        expect(repairPrompts[0]).toContain("completed without submitting required structured output via t3_submit_output");
        expect(repairPrompts[1]).toContain(`Fix turn rewound git HEAD to ancestor '${shaA}' of previous head '${shaB}'`);
        expect(fixRetryPrompt).toContain(`No new commit was created beyond base commit '${s.baseSha}'`);
      },
    );
  });

  test("bare resume resumes a pending owner-directed review fix after builder_no_output instead of re-stopping on ambiguous_requires_owner", async () => {
    const mergeSha = "f".repeat(40);
    let sha2 = "";
    let ownerFixSendCount = 0;
    let ownerFixRetryLaunches = 0;

    await withScenario(
      "bootstrap-rp16-owner-review-fix-resume",
      {
        branch: "feat/owner-review-fix",
        commit: ["app.py", "x = 1\n", "c1"],
        mergeSha,
        handlers: {
          build: () => builderOut("Initial"),
          arbiter: () => ambiguousArbiterOut("Unclear whether x should be 2 or 3.", "Request does not specify.", "correctness"),
          fixThread: () => {
            ownerFixRetryLaunches += 1;
            return builderOut("Owner fix retry failed");
          },
          fixSend: ({ s }) => {
            ownerFixSendCount += 1;
            if (ownerFixSendCount === 1) return builderOut("Forgot commit on owner fix");
            sha2 = commitFile(s.repoDir, "app.py", "x = 2\n", "owner ruling commit");
            return builderOut("Applied owner ruling");
          },
          repair: () => builderOut("Repair also forgot commit"),
          reviewer: ({ msg, s }) =>
            extractReviewedHead(msg, s.headSha) === s.headSha
              ? changesReviewOut(s.baseSha, s.headSha, { id: "AMB-1", category: "correctness", file: "app.py", line: 1, summary: "Value of x is ambiguous." })
              : approveReviewOut(s.baseSha, sha2),
        },
      },
      async (s) => {
        const sha1 = s.headSha;
        const init = initReq(s, "Set x appropriately.\n");
        const overrides: Partial<PipelineOptions> = { requestBuilderReply: replyOne("AMB-1", "dispute", "Spec is ambiguous.") };

        // Step 1: Review arbiter stops with ambiguous_requires_owner.
        const ambigStopped = await s.run(overrides);
        expect(ambigStopped.status).toBe("stopped");
        expect(ambigStopped.runStopped?.stage).toBe("review");
        expect(ambigStopped.runStopped?.stopReason).toBe("ambiguous_requires_owner");
        const ownerStopSeq = ambigStopped.runStopped!.stoppedSeq;

        // Step 2: Owner resumes with --answer -> owner-directed review fix exhausts initial + repair + retry -> builder_no_output.
        const fixStopped = await s.run({ ...overrides, resumeInput: { answer: "Set x = 2." } });
        expect(fixStopped.status).toBe("stopped");
        expect(fixStopped.runStopped?.stage).toBe("review");
        expect(fixStopped.runStopped?.stopReason).toBe("builder_no_output");
        expect(ownerFixRetryLaunches).toBe(1);
        expect(fixStopped.pendingFix?.stage).toBe("review");
        expect(fixStopped.pendingFix?.attempt).toBe(ownerStopSeq);

        // Step 3: Bare resume resumes pending owner-directed review fix (not re-stopping on ambiguous_requires_owner) and completes.
        const done = await s.run(overrides);
        expect(done.status).toBe("completed");
        expect(done.headSha).toBe(sha2);
        expect(done.merge?.mergeCommitSha).toBe(mergeSha);
        expect(collectFixRpcs(s.fake, `:fix:review:${ownerStopSeq}:${sha1}`)).toEqual([
          `t3_thread_send:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}`,
          `t3_thread_send:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}:repair`,
          `t3_thread_launch:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}:retry`,
          `t3_thread_send:fullsend:${init.runId}:fix:review:${ownerStopSeq}:${sha1}:resumed-1`,
        ]);
      },
    );
  });
});
