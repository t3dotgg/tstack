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
