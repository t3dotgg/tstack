import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeT3Server } from "./fake_t3.ts";
import { runCli } from "./fullsend.ts";
import { replayJournal } from "./journal.ts";
import type { PipelineOptions } from "./pipeline.ts";
import {
  BUILDER_GRADE_RUNNER_SCHEMA,
  composeBuilderGradeRunner,
  runnerDescriptorToExecArgv,
  type ReviewerOutput,
  type RunnerDescriptor,
} from "./schemas.ts";
import {
  approveReviewOut,
  cleanIntegrityScanner,
  commitFile,
  noContractKeyOut,
  passingProofRunner,
  runGit,
  skippedSweepRunner,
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

const CLARIFICATION_HEADING = "### Owner Clarification (Authoritative)";
const MERGE_SHA = "9".repeat(40);
const isKeyWriter = (title: string): boolean => title.includes("key_writer_a") || title.includes("key_writer_b");

const expectedClarificationBlock = (answer: string): string =>
  [
    CLARIFICATION_HEADING,
    "",
    "The owner provided the following authoritative clarification(s) to resolve earlier stops/ambiguity. Treat these as binding requirements alongside the verbatim user request above:",
    `1. ${answer}`,
  ].join("\n");

function extractClarificationSection(text: string): { sepIdx: number; headingIdx: number; section: string } {
  const sepIdx = text.indexOf("\n---\n");
  if (sepIdx === -1) return { sepIdx, headingIdx: -1, section: "" };
  const afterSep = text.slice(sepIdx + 5);
  const headingIdx = afterSep.indexOf(CLARIFICATION_HEADING);
  if (headingIdx === -1) return { sepIdx, headingIdx, section: "" };
  const rest = afterSep.slice(headingIdx);
  const nextMatch = rest.slice(1).match(/\n##+ /u);
  const section = (nextMatch?.index !== undefined ? rest.slice(0, nextMatch.index + 1) : rest).trim();
  return { sepIdx, headingIdx, section };
}

const builderOut = (claim: string, grade_runner: unknown = null) => ({ claims: [claim], grade_runner });
const pyRunner = (entry: string, args: ReadonlyArray<string> = []) => ({ runtime: "python3", entry, args: [...args] });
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

const keyArbiterOut = (ruling: "ambiguous" | "no_contract", reason: string) => ({
  ruling,
  grade_mode: null,
  entry_point: null,
  rules: [],
  public_fixtures: [],
  base_runner: null,
  reason,
});

const extractReviewedHead = (msg: string, fallback: string): string =>
  msg.match(/- Head commit: `([0-9a-f]{40})`/u)?.[1] ?? fallback;

const pipelineOpts = (s: PipelineScenario, overrides: Partial<PipelineOptions> = {}): PipelineOptions => ({
  stateDir: s.stateDir,
  mcpUrl: s.fake.mcpUrl,
  token: s.fake.token,
  issueFiler: s.issueFiler,
  prClient: s.prClient,
  mergeRunner: s.mergeRunner,
  pushBranch: () => undefined,
  proofRunner: passingProofRunner(),
  sweepRunner: skippedSweepRunner("no contract"),
  integrityScanner: cleanIntegrityScanner(),
  ciPollIntervalMs: 0,
  ...overrides,
});

const initReq = (s: PipelineScenario, text: string, extra?: Partial<Parameters<PipelineScenario["initRun"]>[0]>) =>
  s.initRun({ requestBytes: Buffer.from(text, "utf8"), ...extra });

const replayed = (init: ReturnType<PipelineScenario["initRun"]>) => replayJournal(init.runPaths.journalPath).state;

const cliResume = (s: PipelineScenario, extraArgs: ReadonlyArray<string>, opts?: Partial<PipelineOptions>) =>
  runCli(["resume", s.runId, ...extraArgs, "--state-dir", s.stateDir, "--mcp-url", s.fake.mcpUrl], {
    pipeline: pipelineOpts(s, opts),
  });

const collectBuildLaunchCids = (fake: FakeT3Server) =>
  fake.calls
    .filter((c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").startsWith("fullsend-build-"))
    .map((c) => c.args.clientRequestId);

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

function writeReviewerMaxRoundsLock(caseDir: string, maxRounds: number): string {
  const lockPath = join(caseDir, `lock-${maxRounds}-round.json`);
  const base = JSON.parse(readFileSync(join(import.meta.dir, "lock.json"), "utf8")) as Record<string, unknown>;
  const roles = { ...(base.roles as Record<string, Record<string, unknown>>) };
  roles.reviewer = { ...roles.reviewer, maxRounds };
  writeFileSync(lockPath, JSON.stringify({ ...base, roles }, null, 2), "utf8");
  return lockPath;
}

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
  test("key_spec_ambiguous: bare/detach resume stays stopped, CLI validates flags, and --answer-file forwards clarification to key writers and default builder (S4)", async () => {
    const seenResumedKeyMessages: Record<string, string> = {};
    let seenBuilderPrompt = "";

    await withScenario(
      "cli-resume-key-ambig",
      {
        branch: "feat/fixb",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: {
          keyWriter: ({ title, msg }) => {
            if (msg.includes("Owner Clarification (Authoritative)")) {
              seenResumedKeyMessages[title.includes("key_writer_a") ? "key_writer_a" : "key_writer_b"] = msg;
              return noContractKeyOut("Owner confirmed docs-only edit with no behavioral contract.");
            }
            if (title.includes("key_writer_a")) return noContractKeyOut("Looks like docs.");
            return {
              status: "contract",
              oracle_command: null,
              rules: ["R1"],
              reason: "Looks like behavior.",
              grade_mode: "oracle-grade",
              entry_point: { kind: "command", name: "help", signature: "cli --help", input_schema: "{ args: string[] }", output_schema: "string" },
              base_runner: null,
              public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"args": ["--help"]}' }],
            };
          },
          arbiter: () => keyArbiterOut("ambiguous", "Request does not clarify whether docs-only or behavioral change."),
          build: ({ msg }) => {
            seenBuilderPrompt = msg;
            return builderOut("Updated README example only");
          },
          reviewer: ({ s }) => approveReviewOut(s.baseSha, s.headSha),
        },
      },
      async (s) => {
        const init = initReq(s, "Update CLI help text.\n", { mode: "full" });
        // Default T3 buildRunner is intentionally used so S4 is verified on the real builder prompt.
        const stopped = await s.run({ sweepRunner: skippedSweepRunner("no contract") });
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("key_spec_ambiguous");
        expect(stopped.runStopped?.question).toBe(
          `Independent cross-family key writers disagreed on the entry point or contract rules, and the third-family arbiter ruled the specification ambiguous: Request does not clarify whether docs-only or behavioral change.. Resume with \`fullsend resume ${init.runId} --answer "<clarification>"\`.`,
        );

        // Bare CLI resume without --answer stays stopped (exit 2) with zero extra checker launches and identical stop record.
        const launchesAtStop = s.fake.launchedThreads.length;
        expect(await cliResume(s, [])).toBe(2);
        expect(s.fake.launchedThreads).toHaveLength(launchesAtStop);
        expect(replayed(init).runStopped).toEqual(stopped.runStopped);

        // CLI --detach without required --answer exits 2 without spawning a worker.
        expect(await runCli(["resume", init.runId, "--detach", "--state-dir", s.stateDir])).toBe(2);
        expect(s.fake.launchedThreads).toHaveLength(launchesAtStop);

        // CLI validation checks: mutually exclusive --answer/--answer-file and invalid --extend-limit 0.
        const answerFilePath = join(s.caseDir, "owner-answer.txt");
        writeFileSync(answerFilePath, "This is strictly a docs-only edit; no behavioral contract.\n", "utf8");
        await expect(
          runCli(["resume", init.runId, "--answer", "hi", "--answer-file", answerFilePath, "--state-dir", s.stateDir]),
        ).rejects.toThrow(/either --answer or --answer-file/u);
        await expect(runCli(["resume", init.runId, "--extend-limit", "0", "--state-dir", s.stateDir])).rejects.toThrow(
          /Invalid --extend-limit/u,
        );

        // Real CLI `resume --answer-file` persists stop_resumed, re-runs key, forwards clarification to default builder (S4), and completes.
        expect(await cliResume(s, ["--answer-file", answerFilePath])).toBe(0);
        const completed = replayed(init);
        expect(completed.status).toBe("completed");
        expect(completed.merge?.mergeCommitSha).toBe(MERGE_SHA);
        expect(completed.stopResumptions).toHaveLength(1);
        expect(completed.stopResumptions[0]?.stopReason).toBe("key_spec_ambiguous");
        expect(completed.stopResumptions[0]?.answer).toBe("This is strictly a docs-only edit; no behavioral contract.");
        expect(completed.keyStage?.decision).toBe("skipped_no_contract");
        expect(completed.grades[0]?.reason).toBe(
          "Both independent cross-family key writers returned no_contract: Owner confirmed docs-only edit with no behavioral contract.",
        );

        const expectedAnswerSection = expectedClarificationBlock("This is strictly a docs-only edit; no behavioral contract.");
        for (const text of [seenResumedKeyMessages.key_writer_a, seenResumedKeyMessages.key_writer_b, seenBuilderPrompt]) {
          expect(typeof text).toBe("string");
          const parsed = extractClarificationSection(text!);
          expect(parsed.sepIdx).toBeGreaterThan(-1);
          expect(parsed.headingIdx).toBeGreaterThan(-1);
          expect(parsed.section).toBe(expectedAnswerSection);
        }
        expect(readFileSync(init.runPaths.requestPath, "utf8")).toBe("Update CLI help text.\n");

        // Completed run rejects extra CLI resume flags.
        await expect(cliResume(s, ["--answer", "too late"])).rejects.toThrow(/already 'completed'/u);
      },
    );
  });

  test("ambiguous_requires_owner in review: CLI --answer drives builder fix, re-verifies, forwards ruling to reviewer, and merges", async () => {
    const fixFeedbacks: string[] = [];
    let sha1 = "";
    let sha2 = "";
    let reviewerMsgOnSha2 = "";

    await withScenario(
      "cli-resume-review-owner",
      {
        branch: "feat/fixb",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: {
          arbiter: () =>
            ambiguousArbiterOut(
              "Should errors print JSON or plain text?",
              "Both interpretations of the error format are plausible without owner decision.",
            ),
          reviewer: ({ msg, s }) => {
            if (msg.includes(sha2)) {
              reviewerMsgOnSha2 = msg;
              return approveReviewOut(s.baseSha, sha2);
            }
            return changesReviewOut(s.baseSha, sha1, { id: "F1", file: "feature.txt", line: 1, summary: "Error format unclear." });
          },
        },
      },
      async (s) => {
        sha1 = s.headSha;
        sha2 = s.commit("feature.txt", "v2\n", "commit 2");
        const init = initReq(s, "Format CLI error output.\n", { mode: "full" });
        const overrides: Partial<PipelineOptions> = {
          buildRunner: () => ({ headSha: sha1, branch: "feat/fixb-review-ans", baseBranch: "main" }),
          fixRunner: (ctx) => {
            fixFeedbacks.push(ctx.feedback);
            return { headSha: sha2 };
          },
          requestBuilderReply: replyOne("F1", "dispute", "Plain text matches CLI style."),
        };

        const stopped = await s.run(overrides);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("ambiguous_requires_owner");
        expect(stopped.runStopped?.question).toBe(
          'Owner decision required for ambiguous blocker [F1] at feature.txt:1 ("Error format unclear."): cannot auto-decide (no_precedent_cited, irreversible, no_two_family_agreement). Arbiter (claude-fable-5-2): Both interpretations of the error format are plausible without owner decision.',
        );

        expect(await cliResume(s, [], overrides)).toBe(2);
        expect(await cliResume(s, ["--answer", "Always print plain text errors."], overrides)).toBe(0);

        const completed = replayed(init);
        expect(completed.status).toBe("completed");
        expect(completed.headSha).toBe(sha2);
        expect(completed.merge?.mergeCommitSha).toBe(MERGE_SHA);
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

        const revParsed = extractClarificationSection(reviewerMsgOnSha2);
        expect(revParsed.sepIdx).toBeGreaterThan(-1);
        expect(revParsed.headingIdx).toBeGreaterThan(-1);
        expect(revParsed.section).toBe(expectedClarificationBlock("Always print plain text errors."));
      },
    );
  });

  test("review_round_limit_reached: CLI --extend-limit 1 extends review budget and merges", async () => {
    let sha1 = "";
    let sha2 = "";

    await withScenario(
      "cli-resume-review-limit",
      {
        branch: "feat/fixb",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: {
          reviewer: ({ msg, s }) =>
            msg.includes(sha2)
              ? approveReviewOut(s.baseSha, sha2)
              : changesReviewOut(s.baseSha, sha1, { id: "F1", file: "feature.txt", line: 1, summary: "Fix typo." }),
        },
      },
      async (s) => {
        sha1 = s.headSha;
        sha2 = s.commit("feature.txt", "v2\n", "commit 2");
        const customLockPath = writeReviewerMaxRoundsLock(s.caseDir, 1);
        const init = initReq(s, "Fix typo.\n", { lockPath: customLockPath, mode: "full" });
        const overrides: Partial<PipelineOptions> = {
          lockPath: customLockPath,
          buildRunner: () => ({ headSha: sha1, branch: "feat/fixb-rev-lim", baseBranch: "main" }),
          fixRunner: () => ({ headSha: sha2 }),
          requestBuilderReply: replyOne("F1", "fix", "Fixing typo."),
        };

        const stopped = await s.run(overrides);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("review_round_limit_reached");
        expect(await cliResume(s, ["--lock", customLockPath], overrides)).toBe(2);

        expect(await cliResume(s, ["--extend-limit", "1", "--lock", customLockPath], overrides)).toBe(0);
        const completed = replayed(init);
        expect(completed.status).toBe("completed");
        expect(completed.headSha).toBe(sha2);
        expect(completed.stopResumptions[0]?.extraRounds).toBe(1);
        expect(completed.reviewLoop?.maxRounds).toBe(2);
        expect(completed.reviewLoop?.approved?.round).toBe(2);
      },
    );
  });

  test("config, limit, and transient stops via CLI recover across proof, real KeytoolGrader, sweep, and CI timeout without double-counting", async () => {
    const deterministicPy = [
      "import json, sys",
      "data = json.load(sys.stdin)",
      "out = [{'ok': True, 'value': c['input']['n'] * 2} for c in data['cases']]",
      "print(json.dumps({'status': 'ok', 'results': out}))",
    ].join("\n");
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
    let r4Sha1 = "";
    let r4Sha2 = "";

    await withScenario(
      "cli-resume-multi-stop",
      {
        branch: "feat/fixb-multi-stop",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: {
          keyWriter: ({ msg }) =>
            msg.includes("Phase 4b: Executable Oracle")
              ? {
                  language: "python3",
                  oracle_source: `${doublingOraclePy}\n`,
                  input_gen_source: `${doublingGenPy}\n`,
                  reason: "phase 4b oracle & generator",
                }
              : {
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
                },
          reviewer: ({ s }) => approveReviewOut(s.baseSha, r4Sha2),
        },
      },
      async (s) => {
        r4Sha1 = s.headSha;
        r4Sha2 = s.commit("runner.py", `${deterministicPy}\n`, "add deterministic runner");
        const sweepDirPath = join(s.caseDir, "sweep-work");
        mkdirSync(sweepDirPath, { recursive: true });

        const proofHeadsSeen: string[] = [];
        const proofCommandsSeen: Array<ReadonlyArray<string>> = [];
        const seenSweepConfigs: Array<{ dir: string; newCmd: string } | undefined> = [];
        let ciTimeoutOnce = true;
        const origGetCheckRuns = s.prClient.getCheckRuns.bind(s.prClient);
        s.prClient.getCheckRuns = async (params) => {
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

        const init = initReq(s, "Double input integer n via runner.py.\n", { proofCommands: undefined, mode: "full" });
        // No fake grader override: real KeytoolGrader executes keytool.py with the builder's runner and the locked input generator!
        const makeOverrides = (ciTimeoutMs: number): Partial<PipelineOptions> => ({
          buildRunner: () => ({ headSha: r4Sha1, branch: "feat/fixb-multi-stop", baseBranch: "main" }),
          fixRunner: () => ({
            headSha: r4Sha2,
            gradeRunner: { runtime: "python3" as const, entry: "runner.py", argv: ["runner.py"] },
          }),
          proofRunner: (ctx) => {
            if (ctx.commands.length === 0) {
              return { passed: false, needsConfig: true, commands: [], summary: "missing proof cmd", failureReason: "missing proof cmd" };
            }
            proofHeadsSeen.push(ctx.headSha);
            proofCommandsSeen.push([...ctx.commands]);
            return ctx.headSha === r4Sha1
              ? { passed: false, commands: ctx.commands, summary: "fail on sha1", failureReason: "fail on sha1" }
              : { passed: true, commands: ctx.commands, summary: "pass on sha2" };
          },
          sweepRunner: (ctx) => {
            seenSweepConfigs.push(ctx.sweepConfig);
            return ctx.sweepConfig
              ? { status: "passed", reason: "sweep green", groups: ["core"], unexplainedGroups: [] }
              : { status: "failed", needsAdapter: true, reason: "sweep required", contractPath: "checkpoints.json", unexplainedGroups: ["sweep-required:checkpoints.json"] };
          },
          maxProofFixRounds: 0,
          ciTimeoutMs,
        });

        // Step A: stops on proof_command_required.
        const stopA = await s.run(makeOverrides(0));
        expect(stopA.status).toBe("stopped");
        expect(stopA.runStopped?.stopReason).toBe("proof_command_required");

        // Step B: CLI `resume --proof-cmd` -> runs proof on r4Sha1 -> fails -> proof_fix_limit_reached.
        expect(await cliResume(s, ["--proof-cmd", "bun test"], makeOverrides(0))).toBe(2);
        const stopB = replayed(init);
        expect(stopB.runStopped?.stopReason).toBe("proof_fix_limit_reached");
        expect(stopB.proofCommands).toEqual(["bun test"]);
        expect(proofHeadsSeen).toEqual([r4Sha1]);
        expect(proofCommandsSeen).toEqual([["bun test"]]);

        // Step C: CLI `resume --extend-limit 1` -> fixes r4Sha1->r4Sha2 WITHOUT re-running r4Sha1 -> proof passes ->
        // REAL KeytoolGrader grades r4Sha2 on the locked spec -> passes -> hits sweep_adapter_required!
        expect(await cliResume(s, ["--extend-limit", "1"], makeOverrides(0))).toBe(2);
        const stopD = replayed(init);
        expect(stopD.runStopped?.stopReason).toBe("sweep_adapter_required");
        expect(proofHeadsSeen).toEqual([r4Sha1, r4Sha2]);
        expect(proofCommandsSeen).toEqual([["bun test"], ["bun test"]]);
        const realGradeRec = stopD.grades.find((g) => g.headSha === r4Sha2 && g.status === "passed");
        expect(realGradeRec?.backend).toBe("local");
        expect(typeof realGradeRec?.receiptPath).toBe("string");
        const expectedInputsSha = createHash("sha256")
          .update(JSON.stringify([["core", "R1", '{"n":3}'], ["core", "R1", '{"n":7}']]), "utf8")
          .digest("hex");
        const realReceipt = JSON.parse(readFileSync(realGradeRec!.receiptPath!, "utf8")) as {
          accepted: boolean;
          commit_sha: string;
          inputs_sha256: string;
        };
        expect(realReceipt.accepted).toBe(true);
        expect(realReceipt.commit_sha).toBe(r4Sha2);
        expect(realReceipt.inputs_sha256).toBe(expectedInputsSha);

        // Step E: CLI `resume --sweep-dir ... --sweep-new-cmd ...` -> sweep passes -> review approves -> ci_wait_timeout.
        expect(await cliResume(s, ["--sweep-dir", sweepDirPath, "--sweep-new-cmd", "python3 capture.py"], makeOverrides(0))).toBe(2);
        const stopE = replayed(init);
        expect(stopE.runStopped?.stopReason).toBe("ci_wait_timeout");
        expect(stopE.sweepConfig).toEqual({ dir: sweepDirPath, newCmd: "python3 capture.py" });
        expect(seenSweepConfigs.at(-1)).toEqual({ dir: sweepDirPath, newCmd: "python3 capture.py" });

        // Step F: bare CLI `resume` on ci_wait_timeout retries CI polling -> green -> merges -> completed.
        expect(await cliResume(s, [], makeOverrides(5_000))).toBe(0);
        const done = replayed(init);
        expect(done.status).toBe("completed");
        expect(done.headSha).toBe(r4Sha2);
        expect(done.merge?.mergeCommitSha).toBe(MERGE_SHA);
        expect(done.stopResumptions.map((r) => r.stopReason)).toEqual([
          "proof_command_required",
          "proof_fix_limit_reached",
          "sweep_adapter_required",
          "ci_wait_timeout",
        ]);
      },
    );
  });

  test("S1: tampered completed keyStage (stripped arbitrated or keyWriterB) is refused before build", async () => {
    await withScenario(
      "cli-resume-s1-tamper",
      {
        branch: "feat/fixb",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: {
          keyWriter: ({ title }) =>
            title.includes("key_writer_a")
              ? noContractKeyOut("Docs only.")
              : {
                  status: "contract",
                  oracle_command: null,
                  rules: ["R1"],
                  reason: "Contract.",
                  grade_mode: "oracle-grade",
                  entry_point: { kind: "function", name: "f", signature: "f(n)", input_schema: "{ n: int }", output_schema: "int" },
                  base_runner: null,
                  public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"n": 1}' }],
                },
          arbiter: () => keyArbiterOut("no_contract", "Docs-only change."),
        },
      },
      async (s) => {
        const init = initReq(s, "Update README only.\n", { mode: "full" });
        await expect(
          s.run({ onCheckpoint: (pt) => { if (pt === "after_stage:key") throw new Error("Simulated crash after completed key stage"); } }),
        ).rejects.toThrow(/Simulated crash after completed key stage/u);

        // Tamper with journal.jsonl: strip arbitrated:true from the completed key_stage_decided entry.
        const rawJournal = readFileSync(init.runPaths.journalPath, "utf8");
        const tampered = rawJournal.replace('"arbitrated":true,', "").replace(',"arbitrated":true', "");
        expect(tampered).not.toBe(rawJournal);
        writeFileSync(init.runPaths.journalPath, tampered, "utf8");

        let buildCalled = false;
        const guardBuild = () => {
          buildCalled = true;
          return { headSha: s.headSha, branch: "feat/s1", baseBranch: "main" };
        };
        await expect(s.run({ buildRunner: guardBuild })).rejects.toThrow(/disagrees with writer statuses/u);
        expect(buildCalled).toBe(false);

        // S1b: stripping keyWriterB completely MUST also refuse before build.
        const strippedB =
          rawJournal
            .trim()
            .split("\n")
            .map((line) => {
              const obj = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
              if (obj.type === "key_stage_decided" && obj.payload) delete obj.payload.keyWriterB;
              return JSON.stringify(obj);
            })
            .join("\n") + "\n";
        writeFileSync(init.runPaths.journalPath, strippedB, "utf8");

        await expect(s.run({ buildRunner: guardBuild })).rejects.toThrow(/missing a valid journaled key_stage_decided record/u);
        expect(buildCalled).toBe(false);
      },
    );
  });

  test("S2: transient key-stage stall resumes via bare CLI without duplicating key-writer launches", async () => {
    await withScenario(
      "cli-resume-s2-key-stall",
      {
        branch: "feat/fixb",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: { reviewer: ({ s }) => approveReviewOut(s.baseSha, s.headSha) },
      },
      async (s) => {
        s.fake.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });
        const init = initReq(s, "Docs edit with transient stall.\n", { mode: "full" });
        const overrides: Partial<PipelineOptions> = {
          buildRunner: () => ({ headSha: s.headSha, branch: "feat/s2-stall", baseBranch: "main" }),
        };

        const stalled = await s.run(overrides);
        expect(stalled.status).toBe("stopped");
        expect(stalled.runStopped?.stage).toBe("key");
        expect(stalled.runStopped?.stopReason).toBe("stalled_on_approval");
        expect(s.fake.launchedThreads).toHaveLength(2);

        // Approve the stalled thread and resume bare via CLI -> exact 2 key launches total.
        s.fake.setThreadState(stalled.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });
        expect(await cliResume(s, [], overrides)).toBe(0);
        expect(s.fake.launchedThreads.filter((t) => isKeyWriter(String(t.title ?? "")))).toHaveLength(2);
        const s2Done = replayed(init);
        expect(s2Done.status).toBe("completed");
        expect(s2Done.stopResumptions[0]?.stopReason).toBe("stalled_on_approval");
      },
    );
  });

  test("S3: proof_fix_limit_reached inside review onFix preserves stage='proof', extends proof limit without double-counting, and approves review", async () => {
    let sha1 = "";
    let sha2 = "";
    let sha3 = "";
    const s3ProofHeads: string[] = [];

    await withScenario(
      "cli-resume-s3-review-proof-limit",
      {
        branch: "feat/fixb",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: {
          reviewer: ({ msg, s }) =>
            msg.includes(sha3)
              ? approveReviewOut(s.baseSha, sha3)
              : changesReviewOut(s.baseSha, sha1, { id: "F1", file: "feature.txt", line: 1, summary: "Fix edge case." }),
        },
      },
      async (s) => {
        sha1 = s.headSha;
        sha2 = s.commit("feature.txt", "v2\n", "commit 2");
        sha3 = s.commit("feature.txt", "v3\n", "commit 3");
        const init = initReq(s, "Review fix hits proof limit.\n", { mode: "full" });
        const overrides: Partial<PipelineOptions> = {
          buildRunner: () => ({ headSha: sha1, branch: "feat/s3-proof-in-rev", baseBranch: "main" }),
          fixRunner: (ctx) => ({ headSha: ctx.headSha === sha1 ? sha2 : sha3 }),
          requestBuilderReply: replyOne("F1", "fix", "Fixing edge case."),
          proofRunner: (ctx) => {
            s3ProofHeads.push(ctx.headSha);
            return ctx.headSha === sha2
              ? { passed: false, commands: ctx.commands, summary: "sha2 proof fail", failureReason: "sha2 proof fail" }
              : { passed: true, commands: ctx.commands, summary: "ok" };
          },
          maxProofFixRounds: 0,
        };

        const s3Stopped = await s.run(overrides);
        expect(s3Stopped.status).toBe("stopped");
        expect(s3Stopped.runStopped?.stage).toBe("proof");
        expect(s3Stopped.runStopped?.stopReason).toBe("proof_fix_limit_reached");
        expect(s3ProofHeads).toEqual([sha1, sha2]);

        expect(await cliResume(s, ["--extend-limit", "1"], overrides)).toBe(0);
        const s3Done = replayed(init);
        expect(s3Done.status).toBe("completed");
        expect(s3Done.headSha).toBe(sha3);
        expect(s3Done.extraLimits.proof).toBe(1);
        expect(s3Done.extraLimits.review ?? 0).toBe(0);
        expect(s3ProofHeads).toEqual([sha1, sha2, sha3]);
        expect(s3Done.reviewLoop?.approved?.headSha).toBe(sha3);
      },
    );
  });

  test("S3b: transient stall inside integrity judge during review onFix records stage='integrity' and resumes cleanly", async () => {
    let sha1 = "";
    let sha2 = "";
    let injectIntegrityStall = true;

    await withScenario(
      "cli-resume-s3b-integrity-stall",
      {
        branch: "feat/fixb",
        commit: ["feature.txt", "v1\n", "commit 1"],
        handlers: {
          integrity: () => ({
            verdict: "PASS",
            rulings: [{ flag_id: "T-11111111", ruling: "KEEP", rule: "R7", category: "test-integrity", reason: "Legitimate test addition.", alternative: null }],
          }),
          reviewer: ({ msg, s }) =>
            msg.includes(sha2)
              ? approveReviewOut(s.baseSha, sha2)
              : changesReviewOut(s.baseSha, sha1, { id: "F1", file: "feature.txt", line: 1, summary: "Fix edge case." }),
        },
      },
      async (s) => {
        sha1 = s.headSha;
        sha2 = s.commit("feature.txt", "v2\n", "commit 2");
        const init = initReq(s, "Review fix stalls inside integrity judge.\n", { mode: "full" });
        const overrides: Partial<PipelineOptions> = {
          buildRunner: () => ({ headSha: sha1, branch: "feat/s3b-int-stall", baseBranch: "main" }),
          fixRunner: () => ({ headSha: sha2 }),
          requestBuilderReply: replyOne("F1", "fix", "Fixing."),
          integrityScanner: (ctx) => {
            if (ctx.headSha !== sha2) return { flags: [] };
            if (injectIntegrityStall) {
              injectIntegrityStall = false;
              s.fake.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });
            }
            return { flags: [{ id: "T-11111111", summary: "new test" }] };
          },
        };

        const s3bStopped = await s.run(overrides);
        expect(s3bStopped.status).toBe("stopped");
        expect(s3bStopped.runStopped?.stage).toBe("integrity");
        expect(s3bStopped.runStopped?.stopReason).toBe("stalled_on_approval");
        s.fake.setThreadState(s3bStopped.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });

        expect(await cliResume(s, [], overrides)).toBe(0);
        const s3bDone = replayed(init);
        expect(s3bDone.status).toBe("completed");
        expect(s3bDone.headSha).toBe(sha2);
        expect(s3bDone.stopResumptions[0]?.stage).toBe("integrity");
      },
    );
  });
});

describe("builder grade_runner schema, rubric, and git-derived facts (R-P16/R-P17)", () => {
  test("composeBuilderGradeRunner composes argv from runtime + entry + args across all runtimes and rejects repeated runtime/run/entry or legacy argv", () => {
    expect(BUILDER_GRADE_RUNNER_SCHEMA.required).toEqual(["runtime", "entry", "args"]);
    expect(BUILDER_GRADE_RUNNER_SCHEMA.additionalProperties).toBe(false);
    expect(Object.keys((BUILDER_GRADE_RUNNER_SCHEMA.properties as Record<string, unknown>) ?? {})).toEqual([
      "runtime",
      "entry",
      "args",
    ]);

    const cases: ReadonlyArray<readonly [Record<string, unknown>, string[], string[]]> = [
      [{ runtime: "python3", entry: "grade_runner.py", args: [] }, ["grade_runner.py"], ["python3", "grade_runner.py"]],
      [{ runtime: "python3", entry: "scripts/grade_runner.py", args: ["--mode", "json"] }, ["scripts/grade_runner.py", "--mode", "json"], ["python3", "scripts/grade_runner.py", "--mode", "json"]],
      [{ runtime: "node", entry: "scripts/runner.mjs", args: ["--strict"] }, ["scripts/runner.mjs", "--strict"], ["node", "scripts/runner.mjs", "--strict"]],
      [{ runtime: "bun", entry: "packages/platform/cli/src/grade-runner.ts", args: [] }, ["run", "packages/platform/cli/src/grade-runner.ts"], ["bun", "run", "packages/platform/cli/src/grade-runner.ts"]],
      [{ runtime: "cargo", entry: "Cargo.toml", args: ["--quiet", "--bin", "grade_runner"] }, ["run", "--manifest-path", "Cargo.toml", "--quiet", "--bin", "grade_runner"], ["cargo", "run", "--manifest-path", "Cargo.toml", "--quiet", "--bin", "grade_runner"]],
      [{ runtime: "swift", entry: "pkg/Package.swift", args: ["GradeRunner"] }, ["run", "--package-path", "pkg", "GradeRunner"], ["swift", "run", "--package-path", "pkg", "GradeRunner"]],
      [{ runtime: "swift", entry: "scripts/runner.swift", args: ["--fast"] }, ["scripts/runner.swift", "--fast"], ["swift", "scripts/runner.swift", "--fast"]],
    ];

    for (const [input, expectedArgv, expectedExec] of cases) {
      const errs: string[] = [];
      const composed = composeBuilderGradeRunner(input, "builder.grade_runner", errs);
      expect(errs).toEqual([]);
      expect(composed).toEqual({ runtime: input.runtime as RunnerDescriptor["runtime"], entry: input.entry as string, argv: expectedArgv });
      expect(runnerDescriptorToExecArgv(composed!)).toEqual(expectedExec);
    }

    const rejectCases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ runtime: "python3", entry: "grade_runner.py", args: ["python3", "grade_runner.py"] }, "do not repeat 'python3' in args"],
      [{ runtime: "python3", entry: "grade_runner.py", args: ["grade_runner.py"] }, "do not repeat entry 'grade_runner.py' in args"],
      [{ runtime: "cargo", entry: "Cargo.toml", args: ["run", "--bin", "grade_runner"] }, "do not repeat 'run' in args"],
      [{ runtime: "swift", entry: "Package.swift", args: ["run", "GradeRunner"] }, "do not repeat 'run' in args"],
      [{ runtime: "python3", entry: "grade_runner.py", argv: ["grade_runner.py"] }, "unexpected property 'argv'"],
      [{ runtime: "cargo", entry: "Cargo.toml", args: ["--manifest-path", "other/Cargo.toml"] }, "--manifest-path must equal"],
      [{ runtime: "python3", entry: "../escape.py", args: [] }, "clean normalized repo-relative file path"],
    ];

    for (const [input, expectedSubstring] of rejectCases) {
      const errs: string[] = [];
      const composed = composeBuilderGradeRunner(input, "builder.grade_runner", errs);
      expect(composed).toBeNull();
      expect(errs.join("; ")).toContain(expectedSubstring);
    }
  });

  test("builder brief includes R1-R8 rubric + 2 callouts, builder schemas drop head_sha/branch, and driver derives git facts ignoring bogus model SHAs", async () => {
    let realFixSha = "";
    let capturedBuildPrompt = "";
    let capturedBuildSchema: Record<string, unknown> | undefined;
    let capturedFixSchema: Record<string, unknown> | undefined;
    let reviewCalls = 0;

    await withScenario(
      "bootstrap-rp16-rp17-git-facts-and-rubric",
      {
        branch: "feat/real-git-facts",
        commit: ["app.py", "def f(x): return x + 1\n", "real build commit"],
        mergeSha: "a".repeat(40),
        handlers: {
          build: ({ args, msg, s }) => {
            capturedBuildPrompt = msg;
            capturedBuildSchema = args.outputSchema as Record<string, unknown> | undefined;
            // Deliberately return a spliced/bogus head_sha (exact R-P17 failure) and wrong branch.
            return {
              head_sha: `${s.headSha.slice(0, 16)}${s.baseSha.slice(16)}`,
              branch: "feat/wrong-hallucinated-branch",
              ...builderOut("Implemented f(x)", pyRunner("scripts/grade_runner.py", ["--strict"])),
            };
          },
          fixSend: ({ args, s }) => {
            capturedFixSchema = args.outputSchema as Record<string, unknown> | undefined;
            realFixSha = commitFile(s.repoDir, "app.py", "def f(x): return x + 2\n", "real fix commit");
            return {
              head_sha: "0".repeat(40),
              ...builderOut("Fixed f(x)", pyRunner("scripts/grade_runner.py", ["--strict", "--v2"])),
            };
          },
          reviewer: ({ s }) => {
            reviewCalls += 1;
            return reviewCalls === 1
              ? changesReviewOut(s.baseSha, s.headSha, { id: "F-1", category: "correctness", file: "app.py", line: 1, summary: "Must add 2 instead of 1." })
              : approveReviewOut(s.baseSha, realFixSha);
          },
        },
      },
      async (s) => {
        initReq(s, "Implement f(x) returning x + 2.\n");
        const finalState = await s.run({ requestBuilderReply: replyOne("F-1", "fix", "Will update return value.") });

        expect(finalState.status).toBe("completed");
        expect(finalState.branch).toBe("feat/real-git-facts");
        expect(finalState.headSha).toBe(realFixSha);
        expect(finalState.build?.gradeRunner).toEqual({
          runtime: "python3",
          entry: "scripts/grade_runner.py",
          argv: ["scripts/grade_runner.py", "--strict", "--v2"],
        });

        expect(capturedBuildSchema?.required).toEqual(["claims", "grade_runner"]);
        expect(Object.keys((capturedBuildSchema?.properties as Record<string, unknown>) ?? {})).toEqual(["claims", "grade_runner"]);
        expect(capturedFixSchema?.required).toEqual(["claims", "grade_runner"]);
        expect(Object.keys((capturedFixSchema?.properties as Record<string, unknown>) ?? {})).toEqual(["claims", "grade_runner"]);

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
      },
    );
  });
});

describe("builder output validation, same-thread repair, fresh retry, and builder_no_output resume (R-P16/R-P17)", () => {
  test("invalid build grade_runner.argv + dirty tree recovers on same-thread repair turn with zero retry threads", async () => {
    let repairPrompt = "";

    await withScenario(
      "bootstrap-rp16-build-repair",
      {
        branch: "feat/repair-ok",
        commit: ["grade_runner.py", "print('ok')\n", "initial"],
        mergeSha: "b".repeat(40),
        handlers: {
          build: () => builderOut("Built", { runtime: "python3", entry: "grade_runner.py", argv: ["python3", "grade_runner.py"] }),
          repair: ({ msg, s }) => {
            repairPrompt = msg;
            rmSync(join(s.repoDir, "untracked.tmp"));
            return builderOut("Built cleanly", pyRunner("grade_runner.py"));
          },
          reviewer: ({ s }) => approveReviewOut(s.baseSha, s.headSha),
        },
      },
      async (s) => {
        writeFileSync(join(s.repoDir, "untracked.tmp"), "dirty\n", "utf8");
        initReq(s, "Add grade runner.\n");

        const done = await s.run();
        expect(done.status).toBe("completed");
        expect(done.headSha).toBe(s.headSha);
        expect(done.build?.gradeRunner).toEqual({ runtime: "python3", entry: "grade_runner.py", argv: ["grade_runner.py"] });
        expect(repairPrompt).toContain("unexpected property 'argv'");
        expect(repairPrompt).toContain("uncommitted or untracked changes");
        expect(s.fake.launchedThreads.filter((t) => t.title.startsWith("fullsend-build-"))).toHaveLength(1);
        expect(s.fake.calls.filter((c) => c.toolName === "t3_thread_send")).toHaveLength(1);
      },
    );
  });

  test("exhausted build repair + fresh retry stops resumably as builder_no_output and bare resume completes", async () => {
    let buildLaunchCount = 0;
    let cleanBuildSha = "";
    let capturedRetryPrompt = "";

    await withScenario(
      "bootstrap-rp16-build-exhausted",
      {
        mergeSha: "b".repeat(40),
        handlers: {
          build: ({ msg, s }) => {
            buildLaunchCount += 1;
            if (buildLaunchCount === 1) return builderOut("Attempt 1", pyRunner("grade_runner.py", ["python3", "grade_runner.py"]));
            if (buildLaunchCount === 2) {
              capturedRetryPrompt = msg;
              runGit(["checkout", "-b", "feat/retry-dirty"], s.repoDir);
              commitFile(s.repoDir, "grade_runner.py", "print('v1')\n", "v1");
              writeFileSync(join(s.repoDir, "leftover.tmp"), "dirty\n", "utf8");
              return builderOut("Retry dirty", pyRunner("grade_runner.py"));
            }
            rmSync(join(s.repoDir, "leftover.tmp"));
            cleanBuildSha = commitFile(s.repoDir, "grade_runner.py", "print('clean')\n", "clean commit");
            return builderOut("Resumed clean", pyRunner("grade_runner.py"));
          },
          repair: () => builderOut("Still on main"),
          reviewer: ({ s }) => approveReviewOut(s.baseSha, cleanBuildSha),
        },
      },
      async (s) => {
        const init = initReq(s, "Add feature with clean commit.\n");

        const stopped = await s.run();
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stage).toBe("build");
        expect(stopped.runStopped?.stopReason).toBe("builder_no_output");
        expect(stopped.runStopped?.question).toContain("uncommitted or untracked changes");
        expect(capturedRetryPrompt).toContain("No new commit was created beyond base commit");
        expect(buildLaunchCount).toBe(2);
        expect(collectBuildLaunchCids(s.fake)).toEqual([`fullsend:${init.runId}:build`, `fullsend:${init.runId}:build:retry`]);

        // Bare resume starts a fresh :resumed-1 build thread and completes to MERGED.
        const resumed = await s.run();
        expect(resumed.status).toBe("completed");
        expect(resumed.headSha).toBe(cleanBuildSha);
        expect(resumed.branch).toBe("feat/retry-dirty");
        expect(buildLaunchCount).toBe(3);
        expect(collectBuildLaunchCids(s.fake)).toEqual([
          `fullsend:${init.runId}:build`,
          `fullsend:${init.runId}:build:retry`,
          `fullsend:${init.runId}:build:resumed-1`,
        ]);
      },
    );
  });

  test("invalid proof fix output routes through repair -> fresh retry -> builder_no_output and bare resume completes without burning fix budget", async () => {
    const mergeSha = "c".repeat(40);
    let sha2 = "";
    let fixInitialCalls = 0;
    let fixRepairPrompt = "";
    let fixRetryLaunchCount = 0;

    await withScenario(
      "bootstrap-rp16-fix-recovery-ladder",
      {
        branch: "feat/fix-recovery",
        commit: ["app.py", "x = 1\n", "c1"],
        mergeSha,
        handlers: {
          build: () => builderOut("Initial"),
          fixThread: () => {
            fixRetryLaunchCount += 1;
            return builderOut("Bad retry", pyRunner("grade_runner.py", ["grade_runner.py"]));
          },
          fixSend: ({ s }) => {
            fixInitialCalls += 1;
            if (fixInitialCalls === 1) return builderOut("Forgot to commit");
            sha2 = commitFile(s.repoDir, "app.py", "x = 2\n", "c2");
            return builderOut("Committed fix");
          },
          repair: ({ msg }) => {
            fixRepairPrompt = msg;
            return builderOut("Still no commit");
          },
          reviewer: ({ s }) => approveReviewOut(s.baseSha, sha2),
        },
      },
      async (s) => {
        const sha1 = s.headSha;
        initReq(s, "Set x = 2.\n");
        const overrides: Partial<PipelineOptions> = {
          proofRunner: ({ headSha }) =>
            headSha === sha1
              ? { passed: false, commands: ["true"], summary: "fail", failureReason: "x must be 2" }
              : { passed: true, commands: ["true"], summary: "ok" },
          maxProofFixRounds: 1,
        };

        const stopped = await s.run(overrides);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stage).toBe("proof");
        expect(stopped.runStopped?.stopReason).toBe("builder_no_output");
        expect(fixRepairPrompt).toContain(`Fix turn did not advance git HEAD past '${sha1}'`);
        expect(fixRetryLaunchCount).toBe(1);
        expect(stopped.pendingFix?.stage).toBe("proof");
        expect(stopped.pendingFix?.attempt).toBe(1);

        // Bare resume reuses attempt 1 (not burning maxProofFixRounds: 1) and completes to MERGED.
        const resumed = await s.run(overrides);
        expect(resumed.status).toBe("completed");
        expect(resumed.headSha).toBe(sha2);
        expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
      },
    );
  });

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
