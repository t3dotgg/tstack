import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJournalFile, replayJournal, resolveRunPaths } from "./journal.ts";
import type { BuildContext } from "./pipeline.ts";
import { fetchOriginBaseBranch, type MergeRunner } from "./pr.ts";
import {
  approveReviewOut, noContractKeyOut, runGit, withPipelineScenario, type PipelineScenario,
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

        const p2Request = readFileSync(resolveRunPaths(s.stateDir, `${init.runId}-p2`).requestPath, "utf8");
        expect(p2Request).toContain("Add export function sub(a, b) to app.ts.");
        expect(p2Request).toContain("sub throws a TypeError on non-integers.");
        expect(p2Request).toContain('Already merged on the base branch: P1 ("add helper")');
        expect(p2Request).toContain(ORIGINAL_REQUEST.trim());
        const p1Request = readFileSync(resolveRunPaths(s.stateDir, `${init.runId}-p1`).requestPath, "utf8");
        expect(p1Request).not.toContain("sub throws a TypeError");

        const splitThreads = s.fake.launchedThreads.filter((t) => t.title.includes("-split-"));
        expect(splitThreads.map((t) => t.title.split("-split-")[0]).sort()).toEqual([
          "fullsend-arbiter-arbiter", "fullsend-key_writer_a-key-writer-a", "fullsend-key_writer_b-key-writer-b",
        ]);
      },
    );
  });

  test("a stopped part stops the parent resumably, naming the child, and resume continues at the first unfinished part", async () => {
    await withPipelineScenario(
      tmpDir, "split-resume",
      { bareRemote: true, fakeT3: { outputHandler: checkerHandler, splitOutputHandler: splitHandler } },
      async (s) => {
        const init = s.initRun({ requestBytes: Buffer.from(ORIGINAL_REQUEST, "utf8") });
        const { builds, buildRunner, mergeRunner } = partRunners(s, "p2");

        const stopped = await s.run({ buildRunner, mergeRunner });
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stage).toBe("split");
        expect(stopped.runStopped?.question).toContain(`${init.runId}-p2`);
        expect(stopped.runStopped?.stopReason).toBe(childState(s, `${init.runId}-p2`).runStopped!.stopReason);
        expect(childState(s, `${init.runId}-p1`).status).toBe("completed");

        const resumed = await s.run({ buildRunner, mergeRunner });
        expect(resumed.status).toBe("completed");
        expect(builds).toEqual(["p1", "p2"]);
        expect(childState(s, `${init.runId}-p2`).status).toBe("completed");
        const partStarts = parseJournalFile(init.runPaths.journalPath).entries.filter((e) => e.type === "part_started");
        expect(partStarts.length).toBe(2);
      },
    );
  });

  test("the next part never starts from a stale base, and an interrupted child creation does not block resume", async () => {
    await withPipelineScenario(
      tmpDir, "split-stale-base",
      { bareRemote: true, fakeT3: { outputHandler: checkerHandler, splitOutputHandler: splitHandler } },
      async (s) => {
        const init = s.initRun({ requestBytes: Buffer.from(ORIGINAL_REQUEST, "utf8") });
        const { buildRunner } = partRunners(s);
        // The host merges each part with a merge commit the local checkout has never seen, as GitHub does.
        const peerDir = join(s.caseDir, "peer");
        runGit(["clone", "-q", s.bareRemoteDir!, peerDir], s.caseDir);
        runGit(["config", "user.name", "host"], peerDir);
        runGit(["config", "user.email", "host@example.invalid"], peerDir);
        let fetchBroken = false;
        const mergeRunner: MergeRunner = {
          async mergePr(input) {
            runGit(["pull", "-q", "--ff-only", "origin", "main"], peerDir);
            runGit(["fetch", "-q", s.repoDir, input.headSha], peerDir);
            runGit(["merge", "-q", "--no-ff", "-m", "merge part", input.headSha], peerDir);
            runGit(["push", "-q", "origin", "HEAD:main"], peerDir);
            const mergeCommitSha = runGit(["rev-parse", "HEAD"], peerDir);
            fetchBroken = true;
            if (s.prClient.pr) s.prClient.pr = { ...s.prClient.pr, state: "MERGED", mergeCommitSha };
            return { merged: true, mergeCommitSha, method: "merge", alreadyMerged: false };
          },
        };
        const opts = {
          buildRunner, mergeRunner, sleepMsFn: async () => undefined,
          fetchBase: ((repoRoot, baseBranch, env, o) =>
            fetchBroken && o?.force
              ? { attempted: true, ok: false, detail: "simulated fetch failure" }
              : fetchOriginBaseBranch(repoRoot, baseBranch, env, o)) as typeof fetchOriginBaseBranch,
        };

        const stopped = await s.run(opts);
        const p1 = childState(s, `${init.runId}-p1`);
        expect(p1.status).toBe("completed");
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("split_base_not_merged");
        expect(stopped.split?.partRuns.P2).toBeUndefined();

        // A crash inside the child's creation: directory reserved, request written, no run_created.
        const p2Paths = resolveRunPaths(s.stateDir, `${init.runId}-p2`);
        mkdirSync(p2Paths.runDir, { recursive: true });
        writeFileSync(p2Paths.requestPath, "partial\n");

        fetchBroken = false;
        const resumed = await s.run(opts);
        expect(resumed.status).toBe("completed");
        const p2 = childState(s, `${init.runId}-p2`);
        expect(p2.status).toBe("completed");
        expect(p2.baseSha).toBe(p1.merge!.mergeCommitSha);
      },
    );
  });
});
