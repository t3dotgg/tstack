import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareHarnessRuns, runHarnessOnCommit } from "./harness.ts";
import { parseJournalFile } from "./journal.ts";
import {
  approveReviewOut,
  initGitRepo,
  noContractKeyOut,
  type PipelineScenario,
  withPipelineScenario,
} from "./test_helpers/pipeline_scenario.ts";

// The product: two files read by a public "interface". `v` may change on op `set`; `w` may not.
const HARNESS_SCRIPT = [
  'v=$(cat value.txt 2>/dev/null || echo none); w=$(cat other.txt 2>/dev/null || echo none)',
  "for seed in 1 2 3; do",
  '  printf \'{"seed":%s,"step":0,"op":"mount","obs":{"w":"%s"}}\\n\' "$seed" "$w"',
  '  printf \'{"seed":%s,"step":1,"op":"set","obs":{"v":"%s","w":"%s"}}\\n\' "$seed" "$v" "$w"',
  "done",
].join("\n");

const BRANCH = "feat/harness";

function makeHandler(s: () => PipelineScenario, arbiterBriefs: string[]) {
  return (args: Record<string, unknown>) => {
    const title = String(args.title ?? "");
    if (title.includes("harness-write")) {
      return {
        harness: "provided",
        command: 'sh "$HARNESS_DIR/run.sh"',
        files: [{ path: "run.sh", content: HARNESS_SCRIPT }],
        allowed: [{ obs: "v", when_op: ["set"] }, { obs: "z", when_op: ["always"] }],
        reason: "Drives the two files through the public reader.",
      };
    }
    if (title.includes("harness-review")) return { allowed: [{ obs: "v", when_op: ["set"] }], reason: "Only v is requested." };
    if (title.includes("harness-allowed-arbiter")) {
      arbiterBriefs.push(String(args.message ?? args.prompt ?? JSON.stringify(args)));
      return { rows: [{ obs: "z", allow: false, when_op: [] }], reason: "The request never mentions z." };
    }
    if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut();
    if (title.includes("reviewer")) return approveReviewOut(s().baseSha, s().headSha);
    throw new Error(`Unexpected checker title: ${title}`);
  };
}

function harnessEvents(journalPath: string) {
  return parseJournalFile(journalPath).entries.filter((e) => e.type.startsWith("harness_") || e.type === "review_round_started" || e.type === "pending_fix_started");
}

describe("blind differential harness against base", () => {
  let tmpDir: string;
  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-harness-"));
  });
  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("key writers settle the allowed list (arbiter decides only the disagreeing row), and an unallowed difference becomes a builder fix turn before the first review round", async () => {
    let ref!: PipelineScenario;
    const arbiterBriefs: string[] = [];
    await withPipelineScenario(tmpDir, "harness-e2e", { branch: BRANCH, fakeT3: { outputHandler: makeHandler(() => ref, arbiterBriefs) } }, async (s) => {
      ref = s;
      const fixStages: string[] = [];
      const fixFeedback: string[] = [];
      const init = s.initRun({ requestBytes: Buffer.from("Let set change v.\n", "utf8") });
      const state = await s.run({
        differentialHarness: true,
        buildRunner: () => {
          s.commit("value.txt", "new\n", "set v");
          s.commit("other.txt", "broken\n", "also changes w");
          return { headSha: s.headSha, branch: BRANCH, baseBranch: "main" };
        },
        fixRunner: (ctx) => {
          fixStages.push(ctx.stage);
          fixFeedback.push(ctx.feedback);
          return { headSha: s.commit("other.txt", "none\n", "restore w") };
        },
      });

      const events = harnessEvents(init.runPaths.journalPath);
      const decided = events.find((e) => e.type === "harness_decided")!.payload as unknown as Record<string, unknown>;
      expect(decided.status).toBe("provided");
      expect(decided.allowed).toEqual([{ obs: "v", when_op: ["set"] }]);
      expect(decided.arbitratedObs).toEqual(["z"]);
      expect(arbiterBriefs).toHaveLength(1);

      expect(fixStages).toEqual(["harness"]);
      expect(fixFeedback[0]).toContain("mount -> w");
      expect(fixFeedback[0]).toContain("set -> w");
      expect(fixFeedback[0]).not.toContain("-> v");
      expect(fixFeedback[0]).toMatch(/example seed 1, step 0/u);

      const order = events.map((e) => (e.type === "harness_recorded" ? `harness:${(e.payload as { status: string }).status}` : e.type));
      expect(order.filter((t) => t !== "harness_decided")).toEqual([
        "harness:differences",
        "pending_fix_started",
        "harness:passed",
        "review_round_started",
      ]);
      expect(state.reviewLoop?.rounds).toHaveLength(1);
    });
  }, 60_000);

  test("after 3 harness fix attempts the run stops resumable with harness_regressions_unresolved, and --extend-limit grants another fix turn", async () => {
    let ref!: PipelineScenario;
    await withPipelineScenario(tmpDir, "harness-limit", { branch: BRANCH, fakeT3: { outputHandler: makeHandler(() => ref, []) } }, async (s) => {
      ref = s;
      let fixes = 0;
      let fixWorks = false;
      const overrides = {
        differentialHarness: true,
        buildRunner: () => ({ headSha: s.commit("other.txt", "broken\n", "breaks w"), branch: BRANCH, baseBranch: "main" }),
        fixRunner: () => {
          fixes++;
          return { headSha: s.commit("other.txt", fixWorks ? "none\n" : `still-broken-${fixes}\n`, `fix ${fixes}`) };
        },
      };
      s.initRun({ requestBytes: Buffer.from("Let set change v.\n", "utf8") });
      const stopped = await s.run(overrides);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stopReason).toBe("harness_regressions_unresolved");
      expect(stopped.runStopped?.stage).toBe("harness");
      expect(fixes).toBe(3);
      expect(stopped.reviewLoop?.rounds ?? []).toHaveLength(0);

      fixWorks = true;
      const resumed = await s.run({ ...overrides, resumeInput: { extraRounds: 1 } });
      expect(fixes).toBe(4);
      expect(resumed.reviewLoop?.rounds).toHaveLength(1);
    });
  }, 60_000);
  test("every harness run starts from a fresh checkout, and a changed op is a difference that no allow entry masks", () => {
    const repo = join(tmpDir, "fresh-checkout-repo");
    const sha = initGitRepo(repo);
    const runDir = join(tmpDir, "fresh-checkout-run");
    const command = 'if [ -f state.db ]; then s=reused; else s=fresh; fi; touch state.db; printf \'{"seed":1,"step":0,"op":"open","obs":{"s":"%s"}}\\n\' "$s"';
    const first = runHarnessOnCommit({ runDir, repoRoot: repo, sha, command, label: "base" });
    const second = runHarnessOnCommit({ runDir, repoRoot: repo, sha, command, label: "base" });
    expect(first.lines?.[0]?.obs).toEqual({ s: "fresh" });
    expect(second.lines?.[0]?.obs).toEqual({ s: "fresh" });

    const cmp = compareHarnessRuns(
      [{ seed: 1, step: 0, op: "reset", obs: { v: 1 } }],
      [{ seed: 1, step: 0, op: "delete", obs: { v: 2 } }],
      [{ obs: "v", when_op: ["reset", "delete"] }],
    );
    expect(cmp.diffCount).toBe(1);
    expect(cmp.signatures.map((x) => x.signature)).toEqual(["reset -> <op>"]);
  });
});
