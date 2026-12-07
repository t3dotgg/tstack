import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outOfScopeFiles } from "./harness.ts";
import { validateSplitProposalOutput } from "./schemas.ts";

const part = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, request: `build ${id}`, depends_on: [], ...extra });

test("split plan accepts a first refactor part with a scope and rejects a misplaced or scope-less one", () => {
  const ok = validateSplitProposalOutput("key_writer_a", {
    parts: [part("P1", { kind: "refactor", scope: { files: ["src/form.ts"] } }), part("P2", { depends_on: ["P1"] })],
    decisions: [],
  });
  expect(ok.parts[0]!.kind).toBe("refactor");
  expect(() =>
    validateSplitProposalOutput("key_writer_a", {
      parts: [part("P1"), part("P2", { kind: "refactor", scope: { files: ["src/form.ts"] } })],
      decisions: [],
    }),
  ).toThrow(/refactor part 'P2' must come first/);
  expect(() =>
    validateSplitProposalOutput("key_writer_a", { parts: [part("P1", { kind: "refactor", scope: { files: [] } }), part("P2")], decisions: [] }),
  ).toThrow(/refactor part 'P1' must name a non-empty scope.files/);
  expect(() =>
    validateSplitProposalOutput("key_writer_a", {
      parts: [part("P1", { kind: "refactor", scope: { files: ["src/form.ts"] }, depends_on: ["P2"] }), part("P2")],
      decisions: [],
    }),
  ).toThrow(/refactor part 'P1' must not depend on other parts/);
});

test("refactor scope check refuses a file outside the scope", () => {
  const repo = mkdtempSync(join(tmpdir(), "scope-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "a.ts"), "1\n");
  writeFileSync(join(repo, "b.ts"), "1\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "a.ts"), "2\n");
  writeFileSync(join(repo, "b.ts"), "2\n");
  git("commit", "-qam", "head");
  const head = git("rev-parse", "HEAD");
  expect(outOfScopeFiles(repo, base, head, ["a.ts"])).toEqual(["b.ts"]);
  expect(outOfScopeFiles(repo, base, head, ["a.ts", "./b.ts"])).toEqual([]);
  git("mv", "b.ts", "a2.ts");
  git("commit", "-qm", "rename");
  expect(outOfScopeFiles(repo, head, git("rev-parse", "HEAD"), ["a2.ts"])).toEqual(["b.ts"]);
});
