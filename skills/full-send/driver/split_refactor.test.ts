import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outOfScopeFiles } from "./harness.ts";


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
