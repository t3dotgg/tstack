import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJournalFile, replayJournal, resolveRunPaths } from "./journal.ts";
import { defaultLockPath } from "./lock.ts";
import type { BuildContext } from "./pipeline.ts";
import { fetchOriginBaseBranch, type MergeRunner } from "./pr.ts";
import {
  approveReviewOut, noContractKeyOut, REAL_GATE_PATH, runGit, withPipelineScenario, type PipelineScenario,
} from "./test_helpers/pipeline_scenario.ts";

let tmpDir = "";
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "fullsend-split-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

const ORIGINAL_REQUEST = "Add an add() helper and a sub() helper to app.ts.\n";

const shaAfter = (label: string, message: string): string => {
  const m = message.match(new RegExp(`${label}:? \`([0-9a-f]{40})\``, "u"));
  if (!m) throw new Error(`No ${label} in checker message`);
  return m[1]!;
};

/** Writer A proposes two parts with one open decision, writer B one part; the arbiter lists the parts out of order. */
const splitHandler = (args: Record<string, unknown>): unknown => {
  const title = String(args.title ?? "");
  if (title.includes("key_writer_a")) {
    return {
      parts: [
        { id: "P1", title: "add helper", request: "Add export function add(a, b) to app.ts.", depends_on: [] },
        { id: "P2", title: "sub helper", request: "Add export function sub(a, b) to app.ts.", depends_on: ["P1"] },
      ],
      decisions: [{ id: "D1", question: "Should sub reject non-integers?", options: ["yes", "no"] }],
    };
  }
  if (title.includes("key_writer_b")) {
    return { parts: [{ id: "P1", title: "both helpers", request: "Add add() and sub() to app.ts.", depends_on: [] }], decisions: [] };
  }
  return {
    parts: [
      { id: "P2", title: "sub helper", request: "Add export function sub(a, b) to app.ts.", depends_on: ["P1"] },
      { id: "P1", title: "add helper", request: "Add export function add(a, b) to app.ts.", depends_on: [] },
    ],
    decisions: [{
      id: "D1", question: "Should sub reject non-integers?", answer: "sub throws a TypeError on non-integers.",
      rationale: "Matches add's contract.", parts: ["P2"], covers: ["A-D1"],
    }],
    summary: "Two parts: add first, then sub.",
  };
};

const checkerHandler = (args: Record<string, unknown>): unknown => {
  const title = String(args.title ?? "");
  if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut();
  const message = String(args.message ?? "");
  return approveReviewOut(shaAfter("Base commit", message), shaAfter("Head commit", message));
};

/** Each part's builder branches from its own base, commits one file, and the merge fast-forwards origin/main. */
function partRunners(s: PipelineScenario, failFirstMergeOf?: string) {
  const builds: string[] = [];
  const heads = new Map<string, string>();
  let failedOnce = false;
  const buildRunner = (ctx: BuildContext) => {
    const part = ctx.runId.slice(ctx.runId.lastIndexOf("-") + 1);
    builds.push(part);
    runGit(["checkout", "-B", `feat/${part}`, ctx.baseSha], s.repoDir);
    writeFileSync(join(s.repoDir, `${part}.ts`), `export const ${part} = true;\n`);
    runGit(["add", `${part}.ts`], s.repoDir);
    runGit(["commit", "-m", part], s.repoDir);
    const headSha = runGit(["rev-parse", "HEAD"], s.repoDir);
    heads.set(part, headSha);
    return { headSha, branch: `feat/${part}`, baseBranch: "main" };
  };
  const mergeRunner: MergeRunner = {
    async mergePr(input) {
      if (failFirstMergeOf && input.headSha === heads.get(failFirstMergeOf) && !failedOnce) {
        failedOnce = true;
        throw new Error("simulated merge outage");
      }
      runGit(["push", "origin", `${input.headSha}:refs/heads/main`], s.repoDir);
      if (s.prClient.pr) s.prClient.pr = { ...s.prClient.pr, state: "MERGED", mergeCommitSha: input.headSha };
      return { merged: true, mergeCommitSha: input.headSha, method: "merge", alreadyMerged: false };
    },
  };
  return { builds, buildRunner, mergeRunner };
}

const childState = (s: PipelineScenario, childRunId: string) =>
  replayJournal(resolveRunPaths(s.stateDir, childRunId).journalPath).state;

describe("split stage", () => {
  test("a two-part split settles decisions through the arbiter and runs each part as a child run on the previous part's merged base", async () => {
    await withPipelineScenario(
      tmpDir, "split-two-parts",
      { bareRemote: true, fakeT3: { outputHandler: checkerHandler, splitOutputHandler: splitHandler } },
      async (s) => {
        const init = s.initRun({ requestBytes: Buffer.from(ORIGINAL_REQUEST, "utf8") });
        const { builds, buildRunner, mergeRunner } = partRunners(s);
        const final = await s.run({ buildRunner, mergeRunner });

        expect(final.status).toBe("completed");
        const parentTypes = parseJournalFile(init.runPaths.journalPath).entries.map((e) => e.type)
          .filter((t) => t.startsWith("split_") || t.startsWith("part_"));
        expect(parentTypes).toEqual(["split_proposed", "split_decided", "part_started", "part_completed", "part_started", "part_completed"]);
        expect(final.split?.decided?.parts.map((p) => p.id)).toEqual(["P1", "P2"]);
        expect(builds).toEqual(["p1", "p2"]);

        const p1 = childState(s, `${init.runId}-p1`);
        const p2 = childState(s, `${init.runId}-p2`);
        expect(p1.status).toBe("completed");
        expect(p2.status).toBe("completed");
        expect(p1.splitParent).toEqual({ runId: init.runId, partId: "P1" });
        expect(p1.baseSha).toBe(s.baseSha);
        expect(p2.baseSha).toBe(p1.merge!.mergeCommitSha);

        const p1Request = readFileSync(resolveRunPaths(s.stateDir, `${init.runId}-p1`).requestPath, "utf8");
        expect(p1Request).toBe([
          "Add export function add(a, b) to app.ts.",
          "",
          "---",
          "",
          "## Split Context (part P1, 1 of 2)",
          "",
          'This request is one part ("add helper") of a larger request that the full-send driver split into 2 parts, built and merged one after another. Build only this part.',
          "- No other part has merged yet; this is the first.",
          '- Still to come after this part (do not build them): P2 ("sub helper").',
          "",
          "### Original Request (context only)",
          "",
          "Add an add() helper and a sub() helper to app.ts.",
          "",
        ].join("\n"));
        const p2Request = readFileSync(resolveRunPaths(s.stateDir, `${init.runId}-p2`).requestPath, "utf8");
        expect(p2Request).toBe([
          "Add export function sub(a, b) to app.ts.",
          "",
          "Settled decisions (binding; decided by the split arbiter):",
          "- D1: Should sub reject non-integers? Answer: sub throws a TypeError on non-integers. (Matches add's contract.)",
          "",
          "---",
          "",
          "## Split Context (part P2, 2 of 2)",
          "",
          'This request is one part ("sub helper") of a larger request that the full-send driver split into 2 parts, built and merged one after another. Build only this part.',
          '- Already merged on the base branch: P1 ("add helper").',
          "- This is the last part.",
          "",
          "### Original Request (context only)",
          "",
          "Add an add() helper and a sub() helper to app.ts.",
          "",
        ].join("\n"));

        const splitThreads = s.fake.launchedThreads.filter((t) => t.title.includes("-split-"));
        expect(splitThreads.map((t) => t.title.split("-split-")[0]).sort()).toEqual([
          "fullsend-arbiter-arbiter", "fullsend-key_writer_a-key-writer-a", "fullsend-key_writer_b-key-writer-b",
        ]);
      },
    );
  });

  test("split parts carry the parent's driverCommitSha and driverTreeSha into run_created even after the frozen driver checkout moves (#89)", async () => {
    const t1Sec = Math.floor(Date.now() / 1000) - 60;
    const t2Sec = Math.floor(Date.now() / 1000) - 30;
    const gitWithDate = (args: string[], cwd: string, epochSec: number): string => {
      const iso = new Date(epochSec * 1000).toISOString();
      const res = Bun.spawnSync(["git", ...args], {
        cwd,
        env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
      }
      return res.stdout.toString("utf8").trim();
    };

    const driverCaseDir = mkdtempSync(join(tmpDir, "driver-rev-89-"));
    const prDriverRepo = join(driverCaseDir, "pr-driver-repo");
    mkdirSync(join(prDriverRepo, "skills", "full-send", "driver"), { recursive: true });
    copyFileSync(defaultLockPath(), join(prDriverRepo, "skills", "full-send", "driver", "lock.json"));
    writeFileSync(join(prDriverRepo, "skills", "full-send", "driver", "driver.ts"), "export const v = 1;\n");
    gitWithDate(["init", "-b", "issue-89-c2"], prDriverRepo, t1Sec);
    gitWithDate(["config", "user.name", "Test User"], prDriverRepo, t1Sec);
    gitWithDate(["config", "user.email", "test@example.com"], prDriverRepo, t1Sec);
    gitWithDate(["add", "skills/full-send/driver/lock.json", "skills/full-send/driver/driver.ts"], prDriverRepo, t1Sec);
    gitWithDate(["commit", "-m", "driver v1"], prDriverRepo, t1Sec);
    const commit1 = gitWithDate(["rev-parse", "HEAD"], prDriverRepo, t1Sec);
    const tree1 = gitWithDate(["rev-parse", "HEAD:skills/full-send"], prDriverRepo, t1Sec);

    // Second revision changes driver code while keeping lock.json byte-for-byte identical.
    writeFileSync(join(prDriverRepo, "skills", "full-send", "driver", "driver.ts"), "export const v = 2;\n");
    gitWithDate(["add", "skills/full-send/driver/driver.ts"], prDriverRepo, t2Sec);
    gitWithDate(["commit", "-m", "driver v2 (unchanged lock.json)"], prDriverRepo, t2Sec);
    const commit2 = gitWithDate(["rev-parse", "HEAD"], prDriverRepo, t2Sec);
    const tree2 = gitWithDate(["rev-parse", "HEAD:skills/full-send"], prDriverRepo, t2Sec);
    expect(commit2).not.toBe(commit1);
    expect(tree2).not.toBe(tree1);

    const frozenDriverRepo = join(driverCaseDir, "frozen-driver-repo");
    gitWithDate(["clone", "-q", prDriverRepo, frozenDriverRepo], driverCaseDir, t1Sec);
    gitWithDate(["checkout", "-q", "--detach", commit1], frozenDriverRepo, t1Sec);
    utimesSync(join(frozenDriverRepo, ".git", "HEAD"), t1Sec, t1Sec);
    const frozenLockPath = join(frozenDriverRepo, "skills", "full-send", "driver", "lock.json");

    let movedFrozenCheckout = false;
    const movingSplitHandler = (args: Record<string, unknown>): unknown => {
      const result = splitHandler(args);
      const title = String(args.title ?? "");
      if (!movedFrozenCheckout && !title.includes("key_writer_a") && !title.includes("key_writer_b")) {
        // Retarget the detached frozen checkout to commit2 AFTER parent run_created and BEFORE part creation.
        gitWithDate(["checkout", "-q", "--detach", commit2], frozenDriverRepo, t2Sec);
        utimesSync(join(frozenDriverRepo, ".git", "HEAD"), t2Sec, t2Sec);
        movedFrozenCheckout = true;
      }
      return result;
    };

    await withPipelineScenario(
      tmpDir,
      "split-driver-revision-89",
      { bareRemote: true, fakeT3: { outputHandler: checkerHandler, splitOutputHandler: movingSplitHandler } },
      async (s) => {
        const init = s.initRun({
          requestBytes: Buffer.from(ORIGINAL_REQUEST, "utf8"),
          lockPath: frozenLockPath,
          mode: "full",
        });
        const { buildRunner, mergeRunner } = partRunners(s);
        const final = await s.run({
          buildRunner,
          mergeRunner,
          gateRecorder: { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] },
        });
        expect(final.status).toBe("completed");
        expect(movedFrozenCheckout).toBe(true);

        const createdPayload = (journalPath: string): Record<string, unknown> => {
          const first = parseJournalFile(journalPath).entries[0];
          expect(first?.type).toBe("run_created");
          return first!.payload as Record<string, unknown>;
        };

        const p1Paths = resolveRunPaths(s.stateDir, `${init.runId}-p1`);
        const p2Paths = resolveRunPaths(s.stateDir, `${init.runId}-p2`);

        const parentCreated = createdPayload(init.runPaths.journalPath);
        const p1Created = createdPayload(p1Paths.journalPath);
        const p2Created = createdPayload(p2Paths.journalPath);

        expect(parentCreated.driverCommitSha).toBe(commit1);
        expect(parentCreated.driverTreeSha).toBe(tree1);
        expect(parentCreated.driverDirty).toBeUndefined();

        expect(p1Created.driverCommitSha).toBe(commit1);
        expect(p1Created.driverTreeSha).toBe(tree1);
        expect(p1Created.driverDirty).toBeUndefined();
        expect(p1Created.lockPath).toBe(frozenLockPath);

        expect(p2Created.driverCommitSha).toBe(commit1);
        expect(p2Created.driverTreeSha).toBe(tree1);
        expect(p2Created.driverDirty).toBeUndefined();
        expect(p2Created.lockPath).toBe(frozenLockPath);

        // On prDriverRepo at commit2 (where the frozen checkout moved before part creation),
        // gate record e2e must refuse P1 as stale rather than attributing it to commit2.
        const e2eAtC2 = Bun.spawnSync(
          ["python3", REAL_GATE_PATH, "record", "e2e", "--run-dir", p1Paths.runDir],
          { cwd: prDriverRepo, stdout: "pipe", stderr: "pipe" },
        );
        expect(e2eAtC2.exitCode).toBe(1);
        expect(e2eAtC2.stderr.toString("utf8")).toContain(`e2e run frozen at ${commit1.slice(0, 12)} is stale`);

        // On prDriverRepo at commit1 (the parent's launch revision), gate record e2e accepts both parts
        // via journal metadata and attributes them to commit1/tree1.
        gitWithDate(["checkout", "-q", "-B", "issue-89-c1", commit1], prDriverRepo, t1Sec);
        for (const childPaths of [p1Paths, p2Paths]) {
          const e2eAtC1 = Bun.spawnSync(
            ["python3", REAL_GATE_PATH, "record", "e2e", "--run-dir", childPaths.runDir],
            { cwd: prDriverRepo, stdout: "pipe", stderr: "pipe" },
          );
          expect(e2eAtC1.stderr.toString("utf8")).toBe("");
          expect(e2eAtC1.exitCode).toBe(0);
        }
        const receipts = readFileSync(join(prDriverRepo, ".git", "tstack-gate", "issue-89-c1", "receipts.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(receipts.length).toBe(2);
        for (const r of receipts) {
          expect(r.kind).toBe("e2e");
          expect(r.driver_source).toBe("journal");
          expect(r.driver_commit_sha).toBe(commit1);
          expect(r.driver_tree_sha).toBe(tree1);
          expect(r.match_mode).toBe("exact_tree");
        }

        // Untracked driver files must mark driverDirty even when git config status.showUntrackedFiles=no.
        gitWithDate(["config", "status.showUntrackedFiles", "no"], frozenDriverRepo, t2Sec);
        writeFileSync(join(frozenDriverRepo, "skills", "full-send", "driver", "untracked-probe.ts"), "export const x = 1;\n");
        const dirtyInit = s.initRun({
          requestBytes: Buffer.from("Check untracked driver file detection.\n", "utf8"),
          lockPath: frozenLockPath,
          mode: "full",
        });
        expect(createdPayload(dirtyInit.runPaths.journalPath).driverDirty).toBe(true);
        expect(replayJournal(dirtyInit.runPaths.journalPath).state.driverDirty).toBe(true);
      },
    );
  });
});
