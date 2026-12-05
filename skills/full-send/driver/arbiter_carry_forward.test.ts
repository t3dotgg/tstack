import { describe, expect, test } from "bun:test";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { filterSettledDismissals, matchesSettledDismissal } from "./arbiter.ts";
import { replayJournal } from "./journal.ts";
import {
  type CarryForwardInvalidationSpec,
  makeArbiterOutput,
  makeFinding,
  makeReviewerOutput,
  runCarryForwardInvalidationScenario,
  runGit,
  withArbiterHarness,
} from "./test_helpers/arbiter_scenario.ts";

describe("settled dismissal carry-forward: exact file-blob identity (S1)", () => {
  test("duplicate summaries on distinct lines never collide or cross-clear; edits, mode changes, deletions, and symlinks invalidate carry-forward", async () => {
    const b1Null = makeFinding({ id: "B1", file: "src/nulls.ts", line: 2, summary: "Missing null check." });
    const b2Null = makeFinding({ id: "B2", file: "src/nulls.ts", line: 6, summary: "Missing null check." });
    const nullsSource = (orderReturn: string) =>
      `export function getUserName(user: { name: string } | null): string {\n  return user.name;\n}\n\nexport function getOrderTotal(order: { total: number } | null): number {\n  ${orderReturn}\n}\n`;
    let head1 = "";
    let head2 = "";
    let head3 = "";
    const builderSeenRounds: Array<{ readonly round: number; readonly ids: ReadonlyArray<string> }> = [];

    await withArbiterHarness(
      {
        runId: "s1-duplicate-summary-distinct-anchors",
        onArbiter: ({ message }) =>
          message.includes("Finding ID: `B1`")
            ? makeArbiterOutput({
                precedent_cited: {
                  kind: "codebase",
                  reference: "src/nulls.ts:1-3",
                  behavior: "getUserName callers guarantee non-null user",
                },
                decision: "Allow non-null user dereference at line 2",
                reason: "Line 2 caller contract guarantees user is non-null.",
              })
            : makeArbiterOutput({
                ruling: "uphold",
                agrees_with: "reviewer",
                precedent_establishes_reading: false,
                precedent_cited: null,
                decision: "Guard null order at line 6",
                reason: "Order may be null at line 6.",
              }),
        onReviewer: ({ call, env }) => {
          if (call === 1) return makeReviewerOutput(env.repo.baseSha, head1, [b1Null, b2Null]);
          if (call === 2) {
            return makeReviewerOutput(env.repo.baseSha, head2, [
              { ...b1Null, id: "R2-B1" },
              { ...b2Null, id: "R2-B2" },
            ]);
          }
          return makeReviewerOutput(env.repo.baseSha, head3);
        },
      },
      async (h) => {
        head1 = h.env.repo.commitChange("src/nulls.ts", nullsSource("return order.total;"), "add two functions with distinct lines");
        head2 = h.env.repo.commitChange("src/nulls.ts", nullsSource("return order ? order.total : 0;"), "fix second blocker");
        head3 = h.env.repo.commitChange("src/nulls.ts", nullsSource("return order?.total ?? 0;"), "fix round 2 line 6 blocker");

        const res = await h.runLoop({
          headSha: head1,
          requestBuilderReply: (ctx) => {
            builderSeenRounds.push({ round: ctx.round, ids: ctx.reviewOutput.findings.map((f) => f.id) });
            return ctx.round === 1
              ? {
                  responses: [
                    { finding_id: "B1", action: "dispute", reason: "user is never null" },
                    { finding_id: "B2", action: "dispute", reason: "order is never null" },
                  ],
                }
              : {
                  responses: [
                    { finding_id: "R2-B1", action: "fix", reason: "" },
                    { finding_id: "R2-B2", action: "fix", reason: "" },
                  ],
                };
          },
          onFix: (ctx) => ({ proofPassed: true, headSha: ctx.round === 1 ? head2 : head3 }),
        });

        expect(res.status).toBe("approved");
        // Round 1 ran 2 distinct arbiters (B1 and B2) without colliding; head2 edited src/nulls.ts so both stay active.
        expect(h.counts.arbiter).toBe(2);
        expect(builderSeenRounds).toEqual([
          { round: 1, ids: ["B1", "B2"] },
          { round: 2, ids: ["R2-B1", "R2-B2"] },
        ]);

        // On UNCHANGED head1, B1's dismissal filters ONLY line 2 and NEVER cross-clears line 6.
        const replayed = replayJournal(h.env.runPaths.journalPath).state;
        const dismissal = replayed.settledDismissals[0]!;
        const sameHeadFiltered = filterSettledDismissals(
          [{ ...b1Null, id: "CHECK-B1" }, { ...b2Null, id: "CHECK-B2" }],
          replayed.settledDismissals,
          h.lock,
          replayed.checkers,
          { repoRoot: h.env.repoDir, headSha: head1 },
        );
        expect(sameHeadFiltered.settledFindings.map((s) => s.finding.id)).toEqual(["CHECK-B1"]);
        expect(sameHeadFiltered.activeFindings.map((f) => f.id)).toEqual(["CHECK-B2"]);

        const matchesAt = (id: string, headSha: string) =>
          matchesSettledDismissal({ ...b1Null, id }, dismissal, h.lock, replayed.checkers, {
            repoRoot: h.env.repoDir,
            headSha,
          });

        // Unrelated file change with identical src/nulls.ts blob carries forward.
        runGit(["checkout", head1, "--", "src/nulls.ts"], h.env.repoDir);
        writeFileSync(join(h.env.repoDir, "README.md"), "# nulls docs\n");
        runGit(["add", "README.md", "src/nulls.ts"], h.env.repoDir);
        runGit(["commit", "-m", "edit unrelated file with identical src/nulls.ts blob"], h.env.repoDir);
        const unrelatedHead = runGit(["rev-parse", "HEAD"], h.env.repoDir);
        expect(unrelatedHead).not.toBe(head1);
        expect(matchesAt("CHECK-UNRELATED", unrelatedHead)).toBe(true);

        // Flip executable mode bit (100644 -> 100755) on identical bytes: MUST invalidate.
        runGit(["update-index", "--chmod=+x", "src/nulls.ts"], h.env.repoDir);
        runGit(["commit", "-m", "chmod +x src/nulls.ts"], h.env.repoDir);
        expect(matchesAt("CHECK-CHMOD", runGit(["rev-parse", "HEAD"], h.env.repoDir))).toBe(false);

        // Delete src/nulls.ts: MUST invalidate.
        runGit(["rm", "-f", "src/nulls.ts"], h.env.repoDir);
        runGit(["commit", "-m", "delete src/nulls.ts"], h.env.repoDir);
        expect(matchesAt("CHECK-DELETED", runGit(["rev-parse", "HEAD"], h.env.repoDir))).toBe(false);

        // Replace src/nulls.ts with a symlink (mode 120000): MUST invalidate.
        symlinkSync("../README.md", join(h.env.repoDir, "src", "nulls.ts"));
        runGit(["add", "src/nulls.ts"], h.env.repoDir);
        runGit(["commit", "-m", "replace src/nulls.ts with symlink"], h.env.repoDir);
        expect(matchesAt("CHECK-SYMLINK", runGit(["rev-parse", "HEAD"], h.env.repoDir))).toBe(false);
      },
    );
  });

  const scopeChangeCases: ReadonlyArray<CarryForwardInvalidationSpec> = [
    {
      name: "invalidates carry-forward when guarded line in fnA is replaced by identical unguarded line in fnB",
      runId: "s1-replaced-line-new-fn",
      file: "src/values.ts",
      revisions: [
        "export function fnA(value: { name: string } | null): string {\n  return value.name;\n}\n\nexport function fnB(value: { name: string } | null): string {\n  return value ? value.name : '';\n}\n",
        "export function fnA(value: { name: string } | null): string {\n  return value ? value.name : '';\n}\n\nexport function fnB(value: { name: string } | null): string {\n  return value.name;\n}\n",
        "export function fnA(value: { name: string } | null): string {\n  return value ? value.name : '';\n}\n\nexport function fnB(value: { name: string } | null): string {\n  return value?.name ?? '';\n}\n",
      ],
      commitMessages: ["fnA has unguarded return value.name", "fnA guarded, fnB introduces exact line return value.name", "guard fnB too"],
      round1BlockerLine: 2,
      round1Should: { line: 6, summary: "Refactor fnA/fnB" },
      round2BlockerLine: 6,
      arbiterPrecedent: { kind: "codebase", reference: "src/values.ts:1-3", behavior: "fnA callers guarantee non-null value" },
      arbiterDecision: "Allow unguarded value.name in fnA",
      arbiterReason: "fnA caller guarantees non-null value.",
      disputeReason: "fnA caller guarantees non-null",
    },
    {
      name: "invalidates carry-forward when a null guard above the flagged line is removed",
      runId: "s1-removed-guard-in-scope",
      file: "src/guarded.ts",
      revisions: [
        "export function formatUser(user: { name: string } | null): string {\n  if (!user) return '';\n  const prefix = 'hi ';\n  return prefix + user.name;\n}\n",
        "export function formatUser(user: { name: string } | null): string {\n  const prefix = 'hi ';\n  return prefix + user.name;\n}\n",
        "export function formatUser(user: { name: string } | null): string {\n  if (!user) return '';\n  const prefix = 'hi ';\n  return prefix + user.name;\n}\n",
      ],
      commitMessages: [
        "guarded user dereference with intervening statement",
        "remove null guard while leaving intervening statement and dereference unchanged",
        "restore null guard",
      ],
      round1BlockerLine: 4,
      round1Should: { line: 1, summary: "Simplify formatUser" },
      round2BlockerLine: 3,
      arbiterPrecedent: { kind: "codebase", reference: "src/guarded.ts:2", behavior: "Null guard returns early before user dereference" },
      arbiterDecision: "Guard at line 2 already protects line 4",
      arbiterReason: "Null guard at line 2 prevents null dereference at line 4.",
      disputeReason: "Line 2 already guards user",
    },
    {
      name: "invalidates carry-forward when a class private field initializer changes inside enclosing scope",
      runId: "s1-private-field-in-scope",
      file: "src/user_box.ts",
      revisions: [
        'export class UserBox {\n  #user: { name: string } | null = { name: "Ada" };\n  getName(): string {\n    return this.#user.name;\n  }\n}\n',
        "export class UserBox {\n  #user: { name: string } | null = null;\n  getName(): string {\n    return this.#user.name;\n  }\n}\n",
        'export class UserBox {\n  #user: { name: string } | null = null;\n  getName(): string {\n    return this.#user?.name ?? "";\n  }\n}\n',
      ],
      commitMessages: ["initial UserBox with non-null private field", "change private field initializer to null", "guard private field access"],
      round1BlockerLine: 4,
      round1Should: { line: 2, summary: "Adjust default user state" },
      round2BlockerLine: 4,
      arbiterPrecedent: { kind: "codebase", reference: "src/user_box.ts:2", behavior: "Private #user field is always initialized to a non-null object" },
      arbiterDecision: "Allow unguarded this.#user.name while #user is non-null",
      arbiterReason: "Line 2 initializes #user to a non-null object.",
      disputeReason: "#user is initialized non-null",
    },
  ];

  for (const spec of scopeChangeCases) {
    test(spec.name, async () => {
      const { result, builderSeenRounds } = await runCarryForwardInvalidationScenario(spec);
      expect(result.status).toBe("approved");
      if (result.status !== "approved") throw new Error("expected approved");
      expect(result.roundsUsed).toBe(3);
      expect(builderSeenRounds).toEqual([
        { round: 1, ids: ["B1", "S1"] },
        { round: 2, ids: ["R2-B1"] },
      ]);
    });
  }
});

describe("settled dismissal carry-forward: in-file insertions and EOF continuations (S1)", () => {
  const insertionCases: ReadonlyArray<CarryForwardInvalidationSpec> = [
    {
      name: "invalidates carry-forward on pure comment insertion inside the enclosing scope",
      runId: "s1-pure-insertion-in-scope",
      file: "src/insert_scope.ts",
      revisions: [
        "export function render(user: { name: string } | null): string {\n  const prefix = 'hi ';\n  return prefix + user.name;\n}\n",
        "export function render(user: { name: string } | null): string {\n  const prefix = 'hi ';\n  // pure insertion inside scope must still invalidate\n  return prefix + user.name;\n}\n",
        "export function render(user: { name: string } | null): string {\n  const prefix = 'hi ';\n  // pure insertion inside scope must still invalidate\n  return prefix + (user?.name ?? '');\n}\n",
      ],
      commitMessages: ["initial render function", "insert line inside enclosing scope", "fix dereference after in-scope insertion"],
      round1BlockerLine: 3,
      round1Should: { line: 2, summary: "Document prefix" },
      round2BlockerLine: 4,
      arbiterPrecedent: { kind: "codebase", reference: "src/insert_scope.ts:1-4", behavior: "render callers validate user before calling" },
      arbiterDecision: "Allow unguarded user.name in render",
      arbiterReason: "Caller validates user before calling render.",
      disputeReason: "Callers validate user",
    },
    {
      name: "invalidates carry-forward on comment lines inserted strictly above the finding",
      runId: "s1-edit-above-in-file",
      file: "src/above.ts",
      revisions: [
        "export function readName(user: { name: string } | null): string { return user.name; }\n",
        "// header comment line 1\n// header comment line 2\nexport function readName(user: { name: string } | null): string { return user.name; }\n",
        "// header comment line 1\n// header comment line 2\nexport function readName(user: { name: string } | null): string { return user?.name ?? ''; }\n",
      ],
      commitMessages: ["initial readName on line 1", "insert comment lines strictly above readName", "fix readName after fresh evaluation"],
      round1BlockerLine: 1,
      round1Should: { line: 1, summary: "Add header comment" },
      round2BlockerLine: 3,
      arbiterPrecedent: { kind: "codebase", reference: "src/above.ts:1", behavior: "readName callers validate user" },
      arbiterDecision: "Allow unguarded user.name in readName",
      arbiterReason: "Caller validates user.",
      disputeReason: "Callers validate user",
    },
    {
      name: "invalidates carry-forward on EOF property-access continuation appended after declaration",
      runId: "s1-eof-continuation",
      file: "src/eof.ts",
      revisions: [
        "export const render = (user: { name: string } | null) => user\n",
        "export const render = (user: { name: string } | null) => user\n  .name\n",
        "export const render = (user: { name: string } | null) => user\n  ?.name ?? ''\n",
      ],
      commitMessages: ["single-line render returning user", "append EOF property access continuing declaration", "guard EOF property access"],
      round1BlockerLine: 1,
      round1Should: { line: 1, summary: "Return user name" },
      round2BlockerLine: 1,
      arbiterPrecedent: { kind: "codebase", reference: "src/eof.ts:1", behavior: "render returns null safely without dereferencing user" },
      arbiterDecision: "Allow returning nullable user on line 1",
      arbiterReason: "Line 1 does not dereference user.",
      disputeReason: "Line 1 returns user without dereference",
    },
  ];

  for (const spec of insertionCases) {
    test(spec.name, async () => {
      const { result, builderSeenRounds } = await runCarryForwardInvalidationScenario(spec);
      expect(result.status).toBe("approved");
      if (result.status !== "approved") throw new Error("expected approved");
      expect(result.roundsUsed).toBe(3);
      expect(builderSeenRounds).toEqual([
        { round: 1, ids: ["B1", "S1"] },
        { round: 2, ids: ["R2-B1"] },
      ]);
    });
  }
});
