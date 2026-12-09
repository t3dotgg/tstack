import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AllowedRow, checkHarnessOnHead, type HarnessVariantRuling, type HarnessVariantToRule } from "./harness.ts";
import * as harness from "./harness.ts";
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
  const arbiterSetIds: string[] = [];
  const check = (repo: string, baseSha: string, headSha: string, rule: (v: HarnessVariantToRule) => Omit<HarnessVariantRuling, "id">) =>
    checkHarnessOnHead({
      runId: "r", runDir, journalPath, repoRoot: repo, baseSha, headSha,
      state: { stopResumptions: [] } as unknown as ReplayedRunState,
      append: (p) => appendNextJournalEntry(journalPath, { runId: "r", type: "harness_recorded", stage: "harness", transitionId: `r:harness:${p.attempt}`, payload: p }),
      requestText: request,
      ruleVariants: async (variants, setId) => {
        arbiterCalls.push([...variants]);
        arbiterSetIds.push(setId);
        return variants.map((v) => ({ id: v.id, ...rule(v) }));
      },
      appendRuling: (p) => appendNextJournalEntry(journalPath, { runId: "r", type: "harness_variants_ruled", stage: "harness", transitionId: `r:harness:ruled:${p.headSha}`, payload: p }),
    });
  return { check, arbiterCalls, arbiterSetIds };
}

// `add` with no name prints USAGE; `add -` prints its own copy, USAGE2, so a head can change it separately.
const APP = (usage: string, usage2: string, added = "added") =>
  `#!/bin/sh\nUSAGE="${usage}"\nUSAGE2="${usage2}"\ncase "$1" in\n  usage) echo "$USAGE" >&2; exit 2;;\n  add) if [ -z "$2" ]; then echo "error: bad name; $USAGE" >&2; exit 2; fi; if [ "$2" = "-" ]; then echo "error: bad name; $USAGE2" >&2; exit 2; fi; echo "${added} $2";;\nesac\n`;
const HARNESS = [
  "for seed in 1 2 3; do",
  `  printf '{"seed":%d,"step":0,"op":"usage","obs":{"usage_suffix":"%s"}}\\n' "$seed" "$(sh app.sh usage 2>&1)"`,
  `  printf '{"seed":%d,"step":1,"op":"add","obs":{"stderr":"%s"}}\\n' "$seed" "$(sh app.sh add 2>&1)"`,
  `  printf '{"seed":%d,"step":2,"op":"add","obs":{"stdout":"%s"}}\\n' "$seed" "$(sh app.sh add n 2>/dev/null)"`,
  `  printf '{"seed":%d,"step":3,"op":"add","obs":{"stderr":"%s"}}\\n' "$seed" "$(sh app.sh add - 2>&1)"`,
  "done",
].join("\n");
const REQUEST = "Add an `avg` command. Append ` | app avg` to the usage line.\n";
// Longer than 600 characters, so a ruling has to see the full values.
const OLD_USAGE = `usage: app ${"add|has|remove|rename|reset|".repeat(25)}`;
const NEW_USAGE = `${OLD_USAGE} | app avg`;

test("journey: a shared-output change the request asks for is ruled once by the arbiter; a real regression still goes to the builder", async () => {
  const { repo, shas: [base, headA, headB, headC] } = repoWithCommits([
    { "app.sh": APP(OLD_USAGE, OLD_USAGE) },
    { "app.sh": APP(NEW_USAGE, OLD_USAGE) },
    { "app.sh": APP(NEW_USAGE, OLD_USAGE, "Added") }, // the allowed variant again, plus a stdout regression
    { "app.sh": APP(NEW_USAGE, NEW_USAGE) }, // the allowed variant at new steps (`add -`)
  ]);
  expect(OLD_USAGE.length).toBeGreaterThan(600);
  const { check, arbiterCalls } = harnessRun(HARNESS, [{ obs: "usage_suffix", when_op: ["usage"] }], REQUEST);
  // The fake arbiter allows a change that only appends the requested suffix, quoting the request verbatim.
  const rule = (v: HarnessVariantToRule) =>
    v.base.present && v.candidate.present && v.candidate.value === `${String(v.base.value)} | app avg`
      ? { allow: true, request_quote: "Append ` | app avg` to the usage line.", reason: "requested usage suffix" }
      : { allow: false, request_quote: "", reason: "not requested" };
  const usageVariant = {
    id: "v1", signature: "add -> stderr", op: "add", obs: "stderr",
    base: { present: true, value: `error: bad name; ${OLD_USAGE}` },
    candidate: { present: true, value: `error: bad name; ${NEW_USAGE}` },
  };

  const a = await check(repo, base!, headA!, rule);
  expect(a.kind).toBe("passed");
  expect(arbiterCalls.length).toBe(1);
  expect(arbiterCalls[0]).toEqual([usageVariant]);

  // Head B: the allowed variant stays masked at its ruled steps; only the new regression goes to the arbiter.
  const b = await check(repo, base!, headB!, rule);
  expect(arbiterCalls.length).toBe(2);
  expect(arbiterCalls[1]).toEqual([{
    id: "v1", signature: "add -> stdout", op: "add", obs: "stdout",
    base: { present: true, value: "added n" }, candidate: { present: true, value: "Added n" },
  }]);
  expect(b.kind).toBe("fix");
  const bFeedback = b.kind === "fix" ? b.feedback : "";
  expect(bFeedback).toContain("add -> stdout");
  expect(bFeedback).not.toContain("add -> stderr");

  // Head C: the same variant at steps it was never ruled on is ruled again; a deny goes to the builder.
  const c = await check(repo, base!, headC!, () => ({ allow: false, request_quote: "", reason: "not at these steps" }));
  expect(arbiterCalls.length).toBe(3);
  expect(arbiterCalls[2]).toEqual([usageVariant]);
  expect(c.kind).toBe("fix");
  expect(c.kind === "fix" ? c.feedback : "").toContain("add -> stderr");
});

test("an allow whose quote is not in the request is a deny", async () => {
  const { repo, shas: [base, headA] } = repoWithCommits([
    { "app.sh": APP(OLD_USAGE, OLD_USAGE) },
    { "app.sh": APP(NEW_USAGE, OLD_USAGE) },
  ]);
  const { check } = harnessRun(HARNESS, [{ obs: "usage_suffix", when_op: ["usage"] }], REQUEST);
  const out = await check(repo, base!, headA!, () => ({ allow: true, request_quote: "the request says every op may change stderr", reason: "made up" }));
  expect(out.kind).toBe("fix");
  expect(out.kind === "fix" ? out.feedback : "").toContain("add -> stderr");
  // A verbatim fragment that is not a whole sentence is no proof either.
  expect(harness.isWholeRequestQuote(REQUEST, ".")).toBe(false);
  expect(harness.isWholeRequestQuote('Preserve the exact text "Error. Retry now. Contact support."\n', "Retry now.")).toBe(false);
});

test("differences with the same output but different step inputs are ruled per input, while legacy lines without input still work", async () => {
  const RENAME_APP = (selfExit: number, missingExit: number) =>
    `#!/bin/sh\nif [ "$1" = "rename" ] && [ "$2" = "a" ] && [ "$3" = "a" ]; then exit ${selfExit}; fi\nif [ "$1" = "rename" ] && [ "$2" = "missing" ] && [ "$3" = "b" ]; then exit ${missingExit}; fi\nexit 2\n`;
  const RENAME_HARNESS = [
    "for seed in 1 2; do",
    `  sh app.sh rename a a; printf '{"seed":%d,"step":0,"op":"rename","input":["rename","a","a"],"obs":{"exit":%d}}\n' "$seed" "$?"`,
    `  sh app.sh rename missing b; printf '{"seed":%d,"step":1,"op":"rename","input":["rename","missing","b"],"obs":{"exit":%d}}\n' "$seed" "$?"`,
    "done",
  ].join("\n");
  const RENAME_REQUEST = "Allow self-rename: renaming a key to itself exits 0 as a no-op.\n";

  const { repo, shas: [base, headA, headB] } = repoWithCommits([
    { "app.sh": RENAME_APP(2, 2) },
    { "app.sh": RENAME_APP(0, 0) }, // self-rename (requested) + missing source (regression), same exit 2 -> 0
    { "app.sh": RENAME_APP(0, 2) }, // missing source fixed; self-rename stays allowed
  ]);
  const { check, arbiterCalls } = harnessRun(RENAME_HARNESS, [], RENAME_REQUEST);
  const rule = (v: HarnessVariantToRule) =>
    JSON.stringify(v.input) === JSON.stringify(["rename", "a", "a"])
      ? { allow: true, request_quote: "Allow self-rename: renaming a key to itself exits 0 as a no-op.", reason: "requested self-rename" }
      : { allow: false, request_quote: "", reason: "missing source must still fail" };

  const a = await check(repo, base!, headA!, rule);
  expect(arbiterCalls.length).toBe(1);
  expect(arbiterCalls[0]).toEqual([
    {
      id: "v1", signature: "rename -> exit", op: "rename", obs: "exit",
      input: ["rename", "a", "a"],
      base: { present: true, value: 2 }, candidate: { present: true, value: 0 },
    },
    {
      id: "v2", signature: "rename -> exit", op: "rename", obs: "exit",
      input: ["rename", "missing", "b"],
      base: { present: true, value: 2 }, candidate: { present: true, value: 0 },
    },
  ]);
  expect(a.kind).toBe("fix");
  const feedback = a.kind === "fix" ? a.feedback : "";
  expect(feedback).toContain("rename -> exit (2 step(s))");
  expect(feedback).toContain('["rename","missing","b"]');
  expect(feedback).not.toContain('["rename","a","a"]');

  // Once the missing-source regression is fixed, the approved self-rename stays masked and no new ruling is needed.
  const b = await check(repo, base!, headB!, rule);
  expect(b.kind).toBe("passed");
  expect(arbiterCalls.length).toBe(1);

  // Arbiter prompt includes each variant's input (with apostrophes escaped).
  const prompt = harness.formatHarnessVariantArbiterInstructions([
    ...arbiterCalls[0]!,
    {
      id: "v3", signature: "rename -> exit", op: "rename", obs: "exit",
      input: "rename it's b",
      base: { present: true, value: 2 }, candidate: { present: true, value: 0 },
    },
  ]);
  expect(prompt).toContain('  input: ["rename","a","a"]');
  expect(prompt).toContain('  input: ["rename","missing","b"]');
  expect(prompt).toContain('  input: "rename it\\u0027s b"');

  // Legacy harness lines without `input` still parse and compare without crashing, while requireInput rejects them.
  const legacyBase = '{"seed":1,"step":0,"op":"rename","obs":{"exit":2}}\n';
  const legacyCand = '{"seed":1,"step":0,"op":"rename","obs":{"exit":0}}\n';
  const legacyCmp = harness.compareHarnessRuns(harness.parseHarnessOutput(legacyBase), harness.parseHarnessOutput(legacyCand), []);
  expect(legacyCmp.diffCount).toBe(1);
  expect(legacyCmp.signatures[0]!.variants[0]).not.toHaveProperty("input");
  expect(() => harness.parseHarnessOutput(legacyBase, { requireInput: true })).toThrow(/input/i);

  // Finding 1: 6+ (here 22) distinct inputs sharing the same output transition (exit 2 -> 0) stay within
  // HARNESS_MAX_RULED_VARIANTS (outputVariantCount = 1 <= 5) and are ruled in bounded batches of HARNESS_ARBITER_BATCH_SIZE.
  const MANY_APP = (selfExit: number, missingExit: number) =>
    `SELF_EXIT=${selfExit}\nMISSING_EXIT=${missingExit}\n`;
  const MANY_HARNESS = [
    ". ./app.sh",
    "step=0",
    "for i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do",
    `  printf '{"seed":1,"step":%d,"op":"rename","input":["rename","k%d","k%d"],"obs":{"exit":%d}}\n' "$step" "$i" "$i" "$SELF_EXIT"`,
    "  step=$((step + 1))",
    "done",
    `printf '{"seed":1,"step":%d,"op":"rename","input":["rename","missing","b"],"obs":{"exit":%d}}\n' "$step" "$MISSING_EXIT"`,
  ].join("\n");
  const manyRepo = repoWithCommits([
    { "app.sh": MANY_APP(2, 2) },
    { "app.sh": MANY_APP(0, 0) },
    { "app.sh": MANY_APP(0, 2) },
  ]);
  const manyRun = harnessRun(MANY_HARNESS, [], RENAME_REQUEST);
  const manyRule = (v: HarnessVariantToRule) => {
    const inp = v.input as string[];
    return Array.isArray(inp) && inp[1] === inp[2]
      ? { allow: true, request_quote: "Allow self-rename: renaming a key to itself exits 0 as a no-op.", reason: "requested self-rename" }
      : { allow: false, request_quote: "", reason: "missing source must still fail" };
  };
  const manyA = await manyRun.check(manyRepo.repo, manyRepo.shas[0]!, manyRepo.shas[1]!, manyRule);
  expect(manyRun.arbiterCalls.length).toBe(2);
  expect(manyRun.arbiterCalls[0]!.length).toBe(harness.HARNESS_ARBITER_BATCH_SIZE);
  expect(manyRun.arbiterCalls[1]!.length).toBe(2);
  expect(manyRun.arbiterCalls[0]![0]!.id).toBe("v1");
  expect(manyRun.arbiterCalls[0]![harness.HARNESS_ARBITER_BATCH_SIZE - 1]!.id).toBe(`v${harness.HARNESS_ARBITER_BATCH_SIZE}`);
  expect(manyRun.arbiterCalls[1]![0]!.id).toBe("v1");
  expect(manyRun.arbiterCalls[1]![1]!.id).toBe("v2");
  expect(new Set(manyRun.arbiterSetIds).size).toBe(2);
  expect(manyA.kind).toBe("fix");
  const manyFeedback = manyA.kind === "fix" ? manyA.feedback : "";
  expect(manyFeedback).toContain("rename -> exit (1 step(s))");
  expect(manyFeedback).toContain('["rename","missing","b"]');
  expect(manyFeedback).not.toContain('["rename","k0","k0"]');
  const manyB = await manyRun.check(manyRepo.repo, manyRepo.shas[0]!, manyRepo.shas[2]!, manyRule);
  expect(manyB.kind).toBe("passed");
  expect(manyRun.arbiterCalls.length).toBe(2);

  // Six distinct output transitions still exceed HARNESS_MAX_RULED_VARIANTS and skip arbitration end-to-end.
  const sixOutBase = Array.from({ length: 6 }, (_, i) => ({ seed: 1, step: i, op: "rename", input: ["rename", `k${i}`, `k${i}`], obs: { exit: 2 } }));
  const sixOutCand = Array.from({ length: 6 }, (_, i) => ({ seed: 1, step: i, op: "rename", input: ["rename", `k${i}`, `k${i}`], obs: { exit: i + 10 } }));
  const sixOutCmp = harness.compareHarnessRuns(sixOutBase, sixOutCand, []);
  expect(sixOutCmp.signatures[0]!.outputVariantCount).toBe(6);
  expect(sixOutCmp.signatures[0]!.variantCount).toBe(6);
  const SIX_OUT_HARNESS = [
    ". ./app.sh",
    `for i in 0 1 2 3 4 5; do`,
    `  if [ "$MODE" = "base" ]; then code=2; else code=$((i + 10)); fi`,
    `  printf '{"seed":1,"step":%d,"op":"rename","input":["rename","k%d","k%d"],"obs":{"exit":%d}}\n' "$i" "$i" "$i" "$code"`,
    `done`,
  ].join("\n");
  const sixOutRepo = repoWithCommits([{ "app.sh": 'MODE="base"\n' }, { "app.sh": 'MODE="cand"\n' }]);
  const sixOutRun = harnessRun(SIX_OUT_HARNESS, [], RENAME_REQUEST);
  const sixOutRes = await sixOutRun.check(sixOutRepo.repo, sixOutRepo.shas[0]!, sixOutRepo.shas[1]!, () => ({
    allow: true,
    request_quote: "Allow self-rename: renaming a key to itself exits 0 as a no-op.",
    reason: "should never be called",
  }));
  expect(sixOutRes.kind).toBe("fix");
  expect(sixOutRun.arbiterCalls.length).toBe(0);

  // Finding 2: unsafe precision-losing integers in `input` are rejected; safe integers, normal floats, and string-encoded big ints pass.
  expect(() => harness.parseHarnessOutput('{"seed":1,"step":0,"op":"rename","input":9007199254740992,"obs":{"exit":0}}\n')).toThrow(/precision/i);
  expect(() => harness.parseHarnessOutput('{"seed":1,"step":0,"op":"rename","input":[9007199254740993],"obs":{"exit":0}}\n')).toThrow(/precision/i);
  expect(() => harness.parseHarnessOutput('{"seed":1,"step":0,"op":"rename","input":{"id":-9007199254740993},"obs":{"exit":0}}\n')).toThrow(/precision/i);
  expect(() => harness.parseHarnessOutput('{"seed":1,"step":0,"op":"rename","input":1.0000000000000000001,"obs":{"exit":0}}\n')).toThrow(/precision/i);
  expect(() => harness.parseHarnessOutput('{"seed":1,"step":0,"op":"rename","input":-0,"obs":{"exit":0}}\n')).toThrow(/signed zero/i);
  expect(() => harness.parseHarnessOutput('{"seed":1,"step":0,"op":"rename","input":[-0.0],"obs":{"exit":0}}\n')).toThrow(/signed zero/i);
  const safeParsed = harness.parseHarnessOutput(
    '{"seed":1,"step":0,"op":"rename","input":[0,-42,9007199254740991,-9007199254740991,1.5,"9007199254740993"],"obs":{"exit":0}}\n',
  );
  expect(safeParsed.length).toBe(1);

  // Finding 3: an ordinary observation literally named "<input>" is not marked structural when step inputs match and is eligible for arbitration,
  // and does not collide with a structural step-input mismatch on the same op.
  const obsInputCmp = harness.compareHarnessRuns(
    [
      { seed: 1, step: 0, op: "rename", input: ["rename", "a", "a"], obs: { "<input>": "old" } },
      { seed: 1, step: 1, op: "rename", input: ["rename", "x", "y"], obs: { "<input>": "same" } },
    ],
    [
      { seed: 1, step: 0, op: "rename", input: ["rename", "a", "a"], obs: { "<input>": "new" } },
      { seed: 1, step: 1, op: "rename", input: ["rename", "x", "z"], obs: { "<input>": "same" } },
    ],
    [],
  );
  expect(obsInputCmp.signatures.length).toBe(2);
  expect(obsInputCmp.signatures.map((s) => ({ obs: s.obs, structural: s.structural }))).toEqual([
    { obs: "<input>", structural: false },
    { obs: "<input>", structural: true },
  ]);

  const OBS_INPUT_HARNESS = [
    ". ./app.sh",
    `printf '{"seed":1,"step":0,"op":"rename","input":["rename","a","a"],"obs":{"<input>":"%s"}}\n' "$OBS_VAL"`,
  ].join("\n");
  const obsInputRepo = repoWithCommits([
    { "app.sh": 'OBS_VAL="old"\n' },
    { "app.sh": 'OBS_VAL="new"\n' },
  ]);
  const obsInputRun = harnessRun(OBS_INPUT_HARNESS, [], RENAME_REQUEST);
  const obsInputRes = await obsInputRun.check(obsInputRepo.repo, obsInputRepo.shas[0]!, obsInputRepo.shas[1]!, () => ({
    allow: true,
    request_quote: "Allow self-rename: renaming a key to itself exits 0 as a no-op.",
    reason: "ordinary <input> observation allowed",
  }));
  expect(obsInputRun.arbiterCalls.length).toBe(1);
  expect(obsInputRun.arbiterCalls[0]![0]!.obs).toBe("<input>");
  expect(obsInputRes.kind).toBe("passed");
});
