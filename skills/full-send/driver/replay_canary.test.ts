import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { startFakeT3Server } from "./fake_t3.ts";
import { initializeRun } from "./driver.ts";
import { runPipeline, ShellGateRecorder } from "./pipeline.ts";
import { GateMergeRunner, GhPrClient } from "./pr.ts";
import { resolveCanaryToolPaths, runAllCanaryVariants } from "./replay_canary.ts";

const DRIVER_DIR = resolve(dirname(import.meta.path));
const REAL_GATE_PATH = resolve(DRIVER_DIR, "..", "scripts", "gate");

function runGit(args: ReadonlyArray<string>, cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "canary-test",
      GIT_AUTHOR_EMAIL: "canary-test@example.invalid",
      GIT_COMMITTER_NAME: "canary-test",
      GIT_COMMITTER_EMAIL: "canary-test@example.invalid",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

describe("Tier 1 deterministic replay canary", () => {
  test("resolveCanaryToolPaths locates keytool.py and scan.py in a Codex-only ~/.codex/skills layout without env overrides", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "canary-codex-home-"));
    try {
      const ktDir = join(fakeHome, ".codex", "skills", "answer-key");
      const scDir = join(fakeHome, ".codex", "skills", "test-integrity");
      mkdirSync(ktDir, { recursive: true });
      mkdirSync(scDir, { recursive: true });
      const kt = join(ktDir, "keytool.py");
      const sc = join(scDir, "scan.py");
      writeFileSync(kt, "# codex keytool\n", "utf8");
      writeFileSync(sc, "# codex scan\n", "utf8");

      const resolved = resolveCanaryToolPaths({ HOME: fakeHome });
      expect(resolved.keytoolPath).toBe(kt);
      expect(resolved.scanPath).toBe(sc);

      // Distinct override files passed as relative env overrides must resolve to their exact absolute paths.
      const overrideDir = join(fakeHome, "custom-overrides");
      mkdirSync(overrideDir, { recursive: true });
      const overrideKt = join(overrideDir, "keytool.py");
      const overrideSc = join(overrideDir, "scan.py");
      writeFileSync(overrideKt, "# override keytool\n", "utf8");
      writeFileSync(overrideSc, "# override scan\n", "utf8");
      const relKt = relative(process.cwd(), overrideKt);
      const relSc = relative(process.cwd(), overrideSc);
      const resolvedRel = resolveCanaryToolPaths({
        HOME: fakeHome,
        TSTACK_ANSWER_KEY_TOOL: relKt,
        TSTACK_TEST_INTEGRITY_SCAN: relSc,
      });
      expect(isAbsolute(resolvedRel.keytoolPath)).toBe(true);
      expect(isAbsolute(resolvedRel.scanPath)).toBe(true);
      expect(resolvedRel.keytoolPath).toBe(overrideKt);
      expect(resolvedRel.scanPath).toBe(overrideSc);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test(
    "runs real fullsend + keytool.py + scan.py + scripts/gate across standard and moving_base variants to merge_recorded",
    async () => {
      const report = await runAllCanaryVariants(["standard", "moving_base"]);
      expect(report.ok).toBe(true);
      expect(report.variants.map((v) => v.variant)).toEqual(["standard", "moving_base"]);
      for (const v of report.variants) {
        expect(v.runId.length).toBeGreaterThan(0);
        expect(v.baseSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(v.headSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(v.mergeCommitSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(v.mergeCommitSha).not.toBe(v.baseSha);
        expect(v.scannedFlagCount).toBeGreaterThanOrEqual(1);
        expect(v.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
        if (v.variant === "moving_base") {
          expect(v.movedBaseSha).toMatch(/^[0-9a-f]{40}$/u);
          expect(v.movedBaseSha).not.toBe(v.baseSha);
        } else {
          expect(v.movedBaseSha).toBeNull();
        }
      }
    },
    60_000,
  );

  test(
    "driven full-mode pipeline automatically records canary receipt via ShellGateRecorder and merges a driver-scoped PR through real gate",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "canary-driven-merge-"));
      const bareRemote = join(root, "origin.git");
      const repoDir = join(root, "repo");
      const stateDir = join(root, "state");
      mkdirSync(bareRemote, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });

      runGit(["init", "--bare", "-b", "main"], bareRemote);
      runGit(["init", "-b", "main"], repoDir);
      mkdirSync(join(repoDir, "skills", "full-send", "driver"), { recursive: true });
      writeFileSync(join(repoDir, "skills", "full-send", "driver", "driver.ts"), "export const v = 0;\n", "utf8");
      runGit(["add", "skills"], repoDir);
      runGit(["commit", "-m", "initial driver"], repoDir);
      const baseSha = runGit(["rev-parse", "HEAD"], repoDir);
      runGit(["remote", "add", "origin", bareRemote], repoDir);
      runGit(["push", "-u", "origin", "main"], repoDir);

      runGit(["checkout", "-b", "feat/driven-driver-edit"], repoDir);
      writeFileSync(join(repoDir, "skills", "full-send", "driver", "driver.ts"), "export const v = 1;\n", "utf8");
      runGit(["add", "skills"], repoDir);
      runGit(["commit", "-m", "update driver"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);
      const mergeSha = "cccccccccccccccccccccccccccccccccccccccc";

      const fakeCanaryPath = join(root, "fake-canary.py");
      const canaryCallsPath = join(root, "canary-calls.txt");
      writeFileSync(
        fakeCanaryPath,
        `#!/usr/bin/env python3
import json, sys
with open(${JSON.stringify(canaryCallsPath)}, "a") as f:
    f.write("called\\n")
print(json.dumps({
    "ok": True,
    "variants": [
        {"variant": "standard", "runId": "fs-std", "baseSha": "${"1".repeat(40)}", "movedBaseSha": None, "headSha": "${"2".repeat(40)}", "mergeCommitSha": "${"3".repeat(40)}", "scannedFlagCount": 1, "receipts": ["proof", "answer-key", "sweep", "integrity", "review"]},
        {"variant": "moving_base", "runId": "fs-mb", "baseSha": "${"1".repeat(40)}", "movedBaseSha": "${"4".repeat(40)}", "headSha": "${"2".repeat(40)}", "mergeCommitSha": "${"5".repeat(40)}", "scannedFlagCount": 1, "receipts": ["proof", "answer-key", "sweep", "integrity", "review"]},
    ],
}))
`,
        { mode: 0o755 },
      );
      chmodSync(fakeCanaryPath, 0o755);

      const ghDbPath = join(root, "gh-db.json");
      const fakeGhPath = join(root, "fake-gh.py");
      writeFileSync(ghDbPath, JSON.stringify({ created: false, merged: false, mergeCalls: 0, body: "" }), "utf8");
      writeFileSync(
        fakeGhPath,
        `#!/usr/bin/env python3
import json, sys
db_path = ${JSON.stringify(ghDbPath)}
def load():
    with open(db_path) as f: return json.load(f)
def save(d):
    with open(db_path, "w") as f: json.dump(d, f)
args = sys.argv[1:]
db = load()
if args[:2] == ["pr", "list"]:
    if db["created"] and not db["merged"]:
        print(json.dumps([{"number": 42, "url": "https://github.com/BrettHamlin/tstack/pull/42", "state": "OPEN", "headRefOid": ${JSON.stringify(headSha)}, "headRefName": "feat/driven-driver-edit", "baseRefName": "main", "headRepository": {"name": "tstack"}, "headRepositoryOwner": {"login": "BrettHamlin"}, "body": db["body"], "mergeCommit": None}]))
    else:
        print("[]")
    sys.exit(0)
if args[:2] == ["pr", "create"]:
    db["body"] = sys.stdin.read()
    db["created"] = True
    save(db)
    print("https://github.com/BrettHamlin/tstack/pull/42")
    sys.exit(0)
if args[:2] == ["pr", "view"]:
    print(json.dumps({"number": 42, "url": "https://github.com/BrettHamlin/tstack/pull/42", "state": "MERGED" if db["merged"] else "OPEN", "isDraft": False, "baseRefName": "main", "baseRefOid": ${JSON.stringify(baseSha)}, "headRefName": "feat/driven-driver-edit", "headRefOid": ${JSON.stringify(headSha)}, "headRepository": {"name": "tstack"}, "headRepositoryOwner": {"login": "BrettHamlin"}, "body": db["body"], "mergeStateStatus": "CLEAN", "mergeable": "MERGEABLE", "reviewDecision": "", "reviews": [], "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}], "mergeCommit": {"oid": ${JSON.stringify(mergeSha)}} if db["merged"] else None}))
    sys.exit(0)
if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.invalid/ci"}]))
    sys.exit(0)
if args[:2] == ["pr", "merge"]:
    db["merged"] = True
    db["mergeCalls"] += 1
    save(db)
    print("Merged #42")
    sys.exit(0)
if args[:1] == ["api"]:
    if "graphql" in args:
        print(json.dumps({"data": {"repository": {"pullRequest": {"baseRefName": "main", "baseRefOid": ${JSON.stringify(baseSha)}, "headRefName": "feat/driven-driver-edit", "headRefOid": ${JSON.stringify(headSha)}, "isDraft": False, "state": "MERGED" if db["merged"] else "OPEN", "mergeStateStatus": "CLEAN", "mergeable": "MERGEABLE", "reviewDecision": None, "reviews": {"nodes": []}, "reviewThreads": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}}, "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}}, "commits": {"nodes": [{"commit": {"oid": ${JSON.stringify(headSha)}, "statusCheckRollup": {"contexts": {"nodes": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}], "pageInfo": {"hasNextPage": False, "endCursor": None}}}}}]}, }}}}))
        sys.exit(0)
    if "rules/branches" in " ".join(args):
        print("[]")
        sys.exit(0)
    if "protection/required_status_checks" in " ".join(args):
        print(json.dumps({"contexts": ["ci"]}))
        sys.exit(0)
    print("{}")
    sys.exit(0)
sys.exit(2)
`,
        { mode: 0o755 },
      );
      chmodSync(fakeGhPath, 0o755);

      const fakeT3 = startFakeT3Server({
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
            return { status: "no_contract", oracle_command: null, rules: [], reason: "simple constant edit" };
          }
          return { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
        },
      });
      const fakeEnv: Record<string, string | undefined> = {
        ...process.env,
        T3CODE_THREAD_ID: "",
        TSTACK_GH: fakeGhPath,
        TSTACK_CANARY_CMD: `python3 ${fakeCanaryPath}`,
      };
      const prClient = new GhPrClient({ ghBin: fakeGhPath });

      try {
        const init = initializeRun({
          requestBytes: Buffer.from("Bump driver version constant.\n", "utf8"),
          repoRoot: repoDir,
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["true"],
          projectId: "proj-driven-canary",
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          env: fakeEnv,
          mode: "full",
        });

        const finalState = await runPipeline(init.runId, {
          stateDir,
          mcpUrl: fakeT3.mcpUrl,
          token: fakeT3.token,
          env: fakeEnv,
          gatePath: REAL_GATE_PATH,
          issueFiler: {
            fileRequestIssue: async (input) => ({
              repo: input.repo,
              number: 1,
              url: "https://github.com/BrettHamlin/tstack/issues/1",
              bodySha256: input.requestSha256,
              createdAt: "2026-01-01T00:00:00Z",
            }),
            findExistingIssue: async () => null,
            createRequestIssue: async () => ({ number: 1, url: "https://github.com/BrettHamlin/tstack/issues/1" }),
            verifyRequestIssue: async (q) => ({
              repo: q.repo,
              number: q.number,
              url: `https://github.com/BrettHamlin/tstack/issues/${q.number}`,
              bodySha256: q.requestSha256,
              createdAt: "2026-01-01T00:00:00Z",
            }),
          },
          prClient,
          gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env: fakeEnv }),
          mergeRunner: new GateMergeRunner({
            prClient,
            gatePath: REAL_GATE_PATH,
            execCmd: (cmd, cwd) => {
              const proc = Bun.spawnSync([...cmd], { cwd, env: fakeEnv, stdout: "pipe", stderr: "pipe" });
              return {
                exitCode: proc.exitCode,
                stdout: proc.stdout.toString("utf8"),
                stderr: proc.stderr.toString("utf8"),
              };
            },
          }),
          buildRunner: () => ({ headSha, branch: "feat/driven-driver-edit", baseBranch: "main" }),
          ciPollIntervalMs: 0,
        });

        if (finalState.status !== "completed") {
          throw new Error(`Expected completed, got: ${JSON.stringify(finalState)}`);
        }
        expect(finalState.status).toBe("completed");
        expect(finalState.gateReceipts?.receipts).toEqual([
          "proof",
          "answer-key",
          "sweep",
          "integrity",
          "review",
          "canary",
        ]);
        expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
        expect(readFileSync(canaryCallsPath, "utf8").trim()).toBe("called");
        const db = JSON.parse(readFileSync(ghDbPath, "utf8")) as { merged: boolean; mergeCalls: number };
        expect(db.merged).toBe(true);
        expect(db.mergeCalls).toBe(1);
      } finally {
        fakeT3.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
