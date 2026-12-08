import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AllowedRow, checkHarnessOnHead, type HarnessVariantRuling, type HarnessVariantToRule } from "./harness.ts";
import { appendNextJournalEntry, type ReplayedRunState } from "./journal.ts";

/** One commit per entry, each writing its files on top of the previous one. */
function repoWithCommits(commits: ReadonlyArray<Record<string, string>>): { repo: string; shas: string[] } {
  const repo = mkdtempSync(join(tmpdir(), "rulings-repo-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  const shas = commits.map((files, i) => {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(repo, path), content);
    git("add", ".");
    git("commit", "-qm", `c${i}`);
    return git("rev-parse", "HEAD");
  });
  return { repo, shas };
}

function harnessRun(command: string, allowed: ReadonlyArray<AllowedRow>, request: string) {
  const runDir = mkdtempSync(join(tmpdir(), "rulings-run-"));
  mkdirSync(join(runDir, "harness", "files"), { recursive: true });
  const journalPath = join(runDir, "journal.jsonl");
  appendNextJournalEntry(journalPath, {
    runId: "r", type: "harness_decided", stage: "key", transitionId: "r:harness:decided",
    payload: { status: "provided", command, allowed, reason: "test" },
  });
  const arbiterCalls: HarnessVariantToRule[][] = [];
  const check = (repo: string, baseSha: string, headSha: string, rule: (v: HarnessVariantToRule) => Omit<HarnessVariantRuling, "id">) =>
    checkHarnessOnHead({
      runId: "r", runDir, journalPath, repoRoot: repo, baseSha, headSha,
      state: { stopResumptions: [] } as unknown as ReplayedRunState,
      append: (p) => appendNextJournalEntry(journalPath, { runId: "r", type: "harness_recorded", stage: "harness", transitionId: `r:harness:${p.attempt}`, payload: p }),
      requestText: request,
      ruleVariants: async (variants) => {
        arbiterCalls.push([...variants]);
        return variants.map((v) => ({ id: v.id, ...rule(v) }));
      },
      appendRuling: (p) => appendNextJournalEntry(journalPath, { runId: "r", type: "harness_variants_ruled", stage: "harness", transitionId: `r:harness:ruled:${p.headSha}`, payload: p }),
    });
  return { check, arbiterCalls };
}

const APP = (usage: string, addError: string) =>
  `#!/bin/sh\nUSAGE="${usage}"\ncase "$1" in\n  usage) echo "$USAGE" >&2; exit 2;;\n  add) if [ -z "$2" ]; then echo "${addError}; $USAGE" >&2; exit 2; fi; echo "added $2";;\nesac\n`;
const HARNESS = [
  "for seed in 1 2 3; do",
  `  printf '{"seed":%d,"step":0,"op":"usage","obs":{"usage_suffix":"%s"}}\\n' "$seed" "$(sh app.sh usage 2>&1)"`,
  `  printf '{"seed":%d,"step":1,"op":"add","obs":{"stderr":"%s"}}\\n' "$seed" "$(sh app.sh add 2>&1)"`,
  `  printf '{"seed":%d,"step":2,"op":"add","obs":{"stdout":"%s"}}\\n' "$seed" "$(sh app.sh add "n$seed" 2>/dev/null)"`,
  "done",
].join("\n");
const REQUEST = "Add an `avg` command. Append ` | app avg` to the usage line.\n";

test("journey: a shared-output change the request asks for is ruled once by the arbiter; a real regression still goes to the builder", async () => {
  const { repo, shas: [base, headA, headB] } = repoWithCommits([
    { "app.sh": APP("usage: app add|has", "error: bad name") },
    { "app.sh": APP("usage: app add|has | app avg", "error: bad name") },
    { "app.sh": APP("usage: app add|has | app avg", "error: invalid name") },
  ]);
  const { check, arbiterCalls } = harnessRun(HARNESS, [{ obs: "usage_suffix", when_op: ["usage"] }], REQUEST);
  // The fake arbiter allows a change that only appends the requested suffix, quoting the request verbatim.
  const rule = (v: HarnessVariantToRule) =>
    String(v.candidate) === `${String(v.base)} | app avg`
      ? { allow: true, request_quote: "Append ` | app avg` to the usage line.", reason: "requested usage suffix" }
      : { allow: false, request_quote: "", reason: "not requested" };

  const a = await check(repo, base!, headA!, rule);
  expect(a.kind).toBe("passed");
  expect(arbiterCalls.map((c) => c.map((v) => v.signature))).toEqual([["add -> stderr"]]);

  const b = await check(repo, base!, headB!, rule);
  expect(b.kind).toBe("fix");
  expect(b.kind === "fix" ? b.feedback : "").toContain("add -> stderr");
  expect(arbiterCalls.length).toBe(2); // only head B's new variant was sent; head A's ruling stays recorded
});

test("an allow whose quote is not in the request is a deny", async () => {
  const { repo, shas: [base, headA] } = repoWithCommits([
    { "app.sh": APP("usage: app add|has", "error: bad name") },
    { "app.sh": APP("usage: app add|has | app avg", "error: bad name") },
  ]);
  const { check } = harnessRun(HARNESS, [{ obs: "usage_suffix", when_op: ["usage"] }], REQUEST);
  const out = await check(repo, base!, headA!, () => ({ allow: true, request_quote: "the request says every op may change stderr", reason: "made up" }));
  expect(out.kind).toBe("fix");
  expect(out.kind === "fix" ? out.feedback : "").toContain("add -> stderr");
});

test("structural and over-cap signatures are never sent to the arbiter", async () => {
  const line = (seed: number, op: string, obs: Record<string, unknown>) => JSON.stringify({ seed, step: 0, op, obs });
  const lines = (list: string[], gone: boolean, v: number) =>
    [...[1, 2, 3, 4, 5, 6].map((s) => line(s, "list", { out: list[s - 1] })), ...(gone ? [] : [line(7, "drop", { v: 1 })]), line(8, "set", { v })].join("\n");
  const { repo, shas: [base, head] } = repoWithCommits([
    { "out.jsonl": `${lines(["a", "a", "a", "a", "a", "a"], false, 1)}\n` },
    { "out.jsonl": `${lines(["b1", "b2", "b3", "b4", "b5", "b6"], true, 2)}\n` }, // 6 variants of list -> out; seed 7's step is gone
  ]);
  const { check, arbiterCalls } = harnessRun("cat out.jsonl", [], "Make set store 2.\n");
  const out = await check(repo, base!, head!, () => ({ allow: true, request_quote: "Make set store 2.", reason: "requested" }));
  expect(arbiterCalls.map((c) => c.map((v) => v.signature))).toEqual([["set -> v"]]);
  expect(out.kind).toBe("fix");
  const feedback = out.kind === "fix" ? out.feedback : "";
  expect(feedback).toContain("list -> out");
  expect(feedback).toContain("drop -> <step>");
  expect(feedback).not.toContain("set -> v");
});
