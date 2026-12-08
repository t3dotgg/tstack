import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHarnessOnHead } from "./harness.ts";
import type { ReplayedRunState } from "./journal.ts";

test("after a base-drift merge the harness compares against the updated base, not the run's original one", async () => {
  const repo = mkdtempSync(join(tmpdir(), "drift-repo-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "value"), "1\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "value"), "2\n"); // an upstream change, merged into the branch by base-drift recovery
  git("commit", "-qam", "upstream");
  const updatedBase = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "notes"), "builder change\n"); // the builder's own change; observations match the updated base
  git("add", ".");
  git("commit", "-qm", "candidate");
  const head = git("rev-parse", "HEAD");

  const runDir = mkdtempSync(join(tmpdir(), "drift-run-"));
  mkdirSync(join(runDir, "harness", "files"), { recursive: true });
  const journalPath = join(runDir, "journal.jsonl");
  const command = `printf '{"seed":1,"step":0,"op":"read","obs":{"v":"%s"}}\\n' "$(cat value)"`;
  writeFileSync(journalPath, `${JSON.stringify({
    seq: 1, ts: new Date().toISOString(), runId: "r", type: "harness_decided", stage: "key", transitionId: "r:harness:decided",
    payload: { status: "provided", command, allowed: [], reason: "test" },
  })}\n`);
  const recorded: Array<{ status: string; diffCount: number; baseSha: string }> = [];
  let seq = 1;
  const outcome = await checkHarnessOnHead({
    runId: "r", runDir, journalPath, repoRoot: repo, baseSha: base, headSha: head, compareBaseSha: updatedBase,
    state: { stopResumptions: [], checkers: {} } as unknown as ReplayedRunState,
    append: (p) => {
      recorded.push(p as unknown as { status: string; diffCount: number; baseSha: string });
      seq += 1;
      appendFileSync(journalPath, `${JSON.stringify({ seq, ts: new Date().toISOString(), runId: "r", type: "harness_recorded", stage: "harness", transitionId: `r:harness:${seq}`, payload: p })}\n`);
    },
  });
  expect(outcome.kind).toBe("passed");
  expect(recorded.at(-1)?.diffCount).toBe(0);
  expect(recorded.at(-1)?.baseSha).toBe(updatedBase);
});
