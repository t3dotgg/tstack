import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DriverConfigError, isRepoLocked, loadDriverConfig } from "./config.ts";
import { DriverGitHubAppTokenProvider, GitHubAppAuthError } from "./github_app.ts";
import {
  GateMergeRunner,
  GhPrClient,
  isPrMergeStateReady,
  MergeBaseUpdateRequiredError,
  MergeOwnerActionError,
  type PrChecksSnapshot,
  type PrClient,
  type PullRequestInfo,
} from "./pr.ts";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const MERGE_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const GATE_SCRIPT = join(import.meta.dir, "..", "scripts", "gate");

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "fullsend-l2-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("L2 locked merge path", () => {
  test("driver config loading, key-file mode/location refusals, and App token minting + caching", async () => {
    await withTempDir(async (dir) => {
      const missingPath = join(dir, "missing.json");
      const emptyCfg = loadDriverConfig({ FULLSEND_CONFIG_PATH: missingPath });
      expect(emptyCfg.lockedRepos).toEqual([]);
      expect(emptyCfg.githubApp).toBeUndefined();
      expect(isRepoLocked(emptyCfg, "Owner/Repo")).toBe(false);

      const badJsonPath = join(dir, "bad.json");
      writeFileSync(badJsonPath, "{not-json", "utf8");
      expect(() => loadDriverConfig({ FULLSEND_CONFIG_PATH: badJsonPath })).toThrow(DriverConfigError);

      const badShapePath = join(dir, "bad-shape.json");
      writeFileSync(badShapePath, JSON.stringify({ lockedRepos: "Owner/Repo" }), "utf8");
      expect(() => loadDriverConfig({ FULLSEND_CONFIG_PATH: badShapePath })).toThrow(DriverConfigError);

      const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
      const keyPath = join(dir, "app.pem");
      writeFileSync(keyPath, pem, "utf8");
      chmodSync(keyPath, 0o600);

      const cfgPath = join(dir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          lockedRepos: ["Owner/LockedRepo"],
          githubApp: { appId: "101", installationId: "202", privateKeyPath: keyPath },
        }),
        "utf8",
      );
      const loaded = loadDriverConfig({
        FULLSEND_CONFIG_PATH: cfgPath,
        FULLSEND_GITHUB_APP_ID: "999",
      });
      expect(isRepoLocked(loaded, "owner/lockedrepo")).toBe(true);
      expect(isRepoLocked(loaded, "owner/other")).toBe(false);
      expect(loaded.githubApp).toEqual({ appId: "999", installationId: "202", privateKeyPath: keyPath });

      // Default privateKeyPath when only appId is configured; env override still wins.
      const appOnlyPath = join(dir, "app-only.json");
      writeFileSync(appOnlyPath, JSON.stringify({ githubApp: { appId: "6129911" } }), "utf8");
      expect(loadDriverConfig({ FULLSEND_CONFIG_PATH: appOnlyPath, HOME: "/home/someone" }).githubApp).toEqual({
        appId: "6129911",
        privateKeyPath: "/home/someone/.config/fullsend/fullsend-gate.private-key.pem",
      });
      expect(
        loadDriverConfig({ FULLSEND_CONFIG_PATH: appOnlyPath, HOME: "/home/someone", FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH: keyPath })
          .githubApp,
      ).toEqual({ appId: "6129911", privateKeyPath: keyPath });

      // Missing credentials (no installationId and no repo, or missing privateKeyPath) must refuse before any HTTP call.
      let missingHttpCalls = 0;
      expect(
        () =>
          new DriverGitHubAppTokenProvider({
            app: { appId: "101", privateKeyPath: keyPath },
            httpRequest: async () => {
              missingHttpCalls += 1;
              return { status: 200, text: async () => "{}" };
            },
          }),
      ).toThrow(/githubApp\.installationId/u);
      expect(
        () =>
          new DriverGitHubAppTokenProvider({
            app: { appId: "101", installationId: "202" },
            httpRequest: async () => {
              missingHttpCalls += 1;
              return { status: 200, text: async () => "{}" };
            },
          }),
      ).toThrow(/githubApp\.privateKeyPath/u);
      expect(missingHttpCalls).toBe(0);

      // Per-repo installation lookup when installationId is omitted and repo is provided, plus 404 refusal.
      const lookupCalls: Array<{ url: string; method: string }> = [];
      const perRepo = new DriverGitHubAppTokenProvider({
        app: { appId: "101", privateKeyPath: keyPath },
        repo: "Owner/LockedRepo",
        nowMs: () => 1_700_000_000_000,
        httpRequest: async (url, init) => {
          lookupCalls.push({ url, method: init.method });
          if (init.method === "GET") return { status: 200, text: async () => JSON.stringify({ id: 4242 }) };
          return {
            status: 201,
            text: async () => JSON.stringify({ token: "ghs_repo", expires_at: new Date(1_700_000_120_000).toISOString() }),
          };
        },
      });
      expect(await perRepo.getInstallationToken()).toBe("ghs_repo");
      expect(lookupCalls).toEqual([
        { url: "https://api.github.com/repos/Owner/LockedRepo/installation", method: "GET" },
        { url: "https://api.github.com/app/installations/4242/access_tokens", method: "POST" },
      ]);
      const notInstalled = new DriverGitHubAppTokenProvider({
        app: { appId: "101", privateKeyPath: keyPath },
        repo: "Owner/Elsewhere",
        httpRequest: async () => ({ status: 404, text: async () => JSON.stringify({ message: "Not Found" }) }),
      });
      await expect(notInstalled.getInstallationToken()).rejects.toThrow(
        "GitHub App 101 is not installed on 'Owner/Elsewhere' (GET /repos/Owner/Elsewhere/installation returned 404). Install the App on that repository or set githubApp.installationId.",
      );

      // Bad key mode (0644) must refuse with the specific mode message and zero HTTP calls.
      const badModeKey = join(dir, "bad-mode.pem");
      writeFileSync(badModeKey, pem, "utf8");
      chmodSync(badModeKey, 0o644);
      let badModeHttpCalls = 0;
      const badModeProvider = new DriverGitHubAppTokenProvider({
        app: { appId: "101", installationId: "202", privateKeyPath: badModeKey },
        httpRequest: async () => {
          badModeHttpCalls += 1;
          return { status: 201, text: async () => JSON.stringify({ token: "ghs_bad" }) };
        },
      });
      await expect(badModeProvider.getInstallationToken()).rejects.toThrow(/must have mode 0600 \(found 0644\)/u);
      expect(badModeHttpCalls).toBe(0);

      // Key inside a git repository must refuse with the specific location message and zero HTTP calls.
      const gitDir = join(dir, "some-repo");
      mkdirSync(join(gitDir, ".git"), { recursive: true });
      const keyInRepo = join(gitDir, "in-repo.pem");
      writeFileSync(keyInRepo, pem, "utf8");
      chmodSync(keyInRepo, 0o600);
      let repoKeyHttpCalls = 0;
      const repoKeyProvider = new DriverGitHubAppTokenProvider({
        app: { appId: "101", installationId: "202", privateKeyPath: keyInRepo },
        httpRequest: async () => {
          repoKeyHttpCalls += 1;
          return { status: 201, text: async () => JSON.stringify({ token: "ghs_bad" }) };
        },
      });
      await expect(repoKeyProvider.getInstallationToken()).rejects.toThrow(/must not be located inside any git repository/u);
      expect(repoKeyHttpCalls).toBe(0);

      // Token minting, exact JWT claims & RS256 signature verification, caching, and re-mint before expiry.
      let nowMs = 1_700_000_000_000;
      const calls: Array<{ url: string; method: string; auth: string }> = [];
      let mintCount = 0;
      const provider = new DriverGitHubAppTokenProvider({
        app: { appId: "101", installationId: "202", privateKeyPath: keyPath },
        nowMs: () => nowMs,
        httpRequest: async (url, init) => {
          mintCount += 1;
          calls.push({ url, method: init.method, auth: init.headers.Authorization ?? "" });
          const expiresAt = new Date(nowMs + 300_000).toISOString();
          return {
            status: 201,
            text: async () => JSON.stringify({ token: `ghs_tok_${mintCount}`, expires_at: expiresAt }),
          };
        },
      });

      const tok1 = await provider.getInstallationToken();
      expect(tok1).toBe("ghs_tok_1");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("https://api.github.com/app/installations/202/access_tokens");
      expect(calls[0]!.method).toBe("POST");
      expect(calls[0]!.auth.startsWith("Bearer ")).toBe(true);
      const jwt = calls[0]!.auth.slice("Bearer ".length);
      const jwtParts = jwt.split(".");
      expect(jwtParts).toHaveLength(3);
      const [headerB64, payloadB64, sigB64] = jwtParts as [string, string, string];
      expect(JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"))).toEqual({ alg: "RS256", typ: "JWT" });
      const expectedNowSec = Math.floor(nowMs / 1000);
      expect(JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"))).toEqual({
        iat: expectedNowSec - 60,
        exp: expectedNowSec + 540,
        iss: "101",
      });
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${headerB64}.${payloadB64}`);
      verifier.end();
      expect(verifier.verify(publicKey, Buffer.from(sigB64, "base64url"))).toBe(true);

      // Cached while well before expiry.
      nowMs += 60_000;
      expect(await provider.getInstallationToken()).toBe("ghs_tok_1");
      expect(calls).toHaveLength(1);

      // Re-mints once within refresh margin of expiry.
      nowMs += 200_000;
      expect(await provider.getInstallationToken()).toBe("ghs_tok_2");
      expect(calls).toHaveLength(2);
    });
  });

  test("isPrMergeStateReady in both modes and GhPrClient mergeable/reviewDecision + App-token policy", async () => {
    const baseSnap: PrChecksSnapshot = {
      headSha: HEAD_SHA,
      state: "green",
      checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      failingChecks: [],
      headObserved: true,
      mergeStateStatus: "BLOCKED",
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      summary: "All 1 check(s) green.",
    };

    // Unlocked mode: BLOCKED is false, CLEAN/UNSTABLE/HAS_HOOKS are true.
    expect(isPrMergeStateReady(baseSnap, { locked: false, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(false);
    expect(isPrMergeStateReady({ ...baseSnap, mergeStateStatus: "CLEAN" }, { locked: false, requiredPolicyResolved: false, requiredWorkflowCount: 1 })).toBe(true);
    expect(isPrMergeStateReady({ ...baseSnap, mergeStateStatus: "HAS_HOOKS" }, { locked: true, requiredPolicyResolved: false, requiredWorkflowCount: 1 })).toBe(true);

    // Locked mode: BLOCKED accepted only when all conditions hold.
    expect(isPrMergeStateReady(baseSnap, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(true);
    expect(isPrMergeStateReady({ ...baseSnap, reviewDecision: "" }, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(true);
    expect(isPrMergeStateReady(baseSnap, { locked: true, requiredPolicyResolved: false, requiredWorkflowCount: 0 })).toBe(false);
    expect(isPrMergeStateReady(baseSnap, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 1 })).toBe(false);
    expect(isPrMergeStateReady({ ...baseSnap, mergeable: "CONFLICTING" }, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(false);
    expect(isPrMergeStateReady({ ...baseSnap, reviewDecision: "REVIEW_REQUIRED" }, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(false);
    expect(isPrMergeStateReady({ ...baseSnap, reviewDecision: "CHANGES_REQUESTED" }, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(false);
    expect(isPrMergeStateReady({ ...baseSnap, state: "pending" }, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(false);
    expect(isPrMergeStateReady({ ...baseSnap, mergeStateStatus: "BEHIND" }, { locked: true, requiredPolicyResolved: true, requiredWorkflowCount: 0 })).toBe(false);

    // GhPrClient.getCheckRuns populates mergeable & reviewDecision; getChecksPolicy uses App token.
    const policyTokens: Array<string | undefined> = [];
    const client = new GhPrClient({
      appTokenProvider: { getInstallationToken: async () => "ghs_policy_tok" },
      runGh: (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          expect(args).toContain("headRefOid,mergeStateStatus,mergeable,reviewDecision,statusCheckRollup");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              headRefOid: HEAD_SHA,
              mergeStateStatus: "BLOCKED",
              mergeable: "MERGEABLE",
              reviewDecision: "APPROVED",
              statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
      runGhWithEnv: (args, envOverrides) => {
        policyTokens.push(envOverrides?.GH_TOKEN);
        const path = args[2] ?? "";
        if (path.includes("/rules/branches/")) {
          return { exitCode: 0, stdout: "HTTP/2 200\r\n\r\n[]", stderr: "" };
        }
        if (path.includes("/protection/required_status_checks")) {
          return { exitCode: 0, stdout: 'HTTP/2 404\r\n\r\n{"message":"Branch not protected"}', stderr: "" };
        }
        if (path.includes("/actions/permissions")) {
          return { exitCode: 0, stdout: 'HTTP/2 200\r\n\r\n{"enabled":true}', stderr: "" };
        }
        if (path.includes("/actions/workflows")) {
          return { exitCode: 0, stdout: 'HTTP/2 200\r\n\r\n{"workflows":[]}', stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });

    const snap = await client.getCheckRuns({ repo: "Owner/Repo", number: 7, headSha: HEAD_SHA });
    expect(snap.mergeStateStatus).toBe("BLOCKED");
    expect(snap.mergeable).toBe("MERGEABLE");
    expect(snap.reviewDecision).toBe("APPROVED");

    const policy = await client.getChecksPolicy({ repo: "Owner/Repo", baseBranch: "main", headSha: HEAD_SHA });
    expect(policy.requiredPolicyResolved).toBe(true);
    expect(policyTokens).toEqual(["ghs_policy_tok", "ghs_policy_tok", "ghs_policy_tok", "ghs_policy_tok"]);
  });

  test("GateMergeRunner locked branch (check refusal, dispatch order, sha PUT, 405/409, resume) and unlocked branch", async () => {
    await withTempDir(async (dir) => {
      let prState: PullRequestInfo = {
        number: 42,
        url: "https://github.com/Owner/Repo/pull/42",
        state: "OPEN",
        headSha: HEAD_SHA,
        baseRefName: "main",
      };
      const fakePrClient: PrClient = {
        findExistingPr: async () => null,
        createPr: async () => prState,
        updatePr: async () => prState,
        getPr: async () => prState,
        getCheckRuns: async () => ({
          headSha: HEAD_SHA,
          state: "green",
          checks: [],
          failingChecks: [],
          summary: "ok",
        }),
      };

      // 1. Locked branch happy path: dispatch before check & PUT, exact sha/method, never calls `gate merge`.
      const events: string[] = [];
      let putUrl = "";
      let putBody = "";
      let putAuth = "";
      const lockedRunner = new GateMergeRunner({
        prClient: fakePrClient,
        gatePath: "/fake/gate",
        pythonBin: "python3",
        locked: true,
        appTokenProvider: { getInstallationToken: async () => "ghs_merge_tok" },
        execCmd: (cmd) => {
          events.push(`exec:${cmd.join(" ")}`);
          expect(cmd).toEqual(["python3", "/fake/gate", "check", "--repo", "Owner/Repo", "--pr", "42", "--locked", "--json"]);
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, checks: [] }), stderr: "" };
        },
        httpRequest: async (url, init) => {
          expect(init.method).toBe("PUT");
          events.push(`put:${url}`);
          putUrl = url;
          putBody = init.body ?? "";
          putAuth = init.headers.Authorization ?? "";
          prState = { ...prState, state: "MERGED", mergeCommitSha: MERGE_SHA };
          return { status: 200, text: async () => JSON.stringify({ merged: true, sha: MERGE_SHA }) };
        },
      });
      const merged = await lockedRunner.mergePr({
        repo: "Owner/Repo",
        prNumber: 42,
        headSha: HEAD_SHA,
        method: "squash",
        repoRoot: dir,
        onBeforeGateInvoke: () => {
          events.push("dispatch");
        },
      });
      expect(merged).toEqual({ merged: true, mergeCommitSha: MERGE_SHA, method: "squash", alreadyMerged: false });
      expect(events[0]).toBe("dispatch");
      expect(events[1]).toBe("exec:python3 /fake/gate check --repo Owner/Repo --pr 42 --locked --json");
      expect(events[2]).toBe("put:https://api.github.com/repos/Owner/Repo/pulls/42/merge");
      expect(putUrl).toBe("https://api.github.com/repos/Owner/Repo/pulls/42/merge");
      expect(putAuth).toBe("Bearer ghs_merge_tok");
      expect(JSON.parse(putBody)).toEqual({ sha: HEAD_SHA, merge_method: "squash" });

      // 2. Already-merged adoption on resume (priorMergeDispatched = true -> externalMerge = false).
      const adopted = await lockedRunner.mergePr({
        repo: "Owner/Repo",
        prNumber: 42,
        headSha: HEAD_SHA,
        method: "merge",
        repoRoot: dir,
        priorMergeDispatched: true,
      });
      expect(adopted).toEqual({
        merged: true,
        mergeCommitSha: MERGE_SHA,
        method: "merge",
        alreadyMerged: true,
        externalMerge: false,
      });

      // Reset to OPEN for refusal & 405/409 tests.
      prState = { ...prState, state: "OPEN", mergeCommitSha: undefined };

      // 3. `gate check --locked --json` refusal routes through classifyGateRefusal.
      const refusedRunner = new GateMergeRunner({
        prClient: fakePrClient,
        gatePath: "/fake/gate",
        pythonBin: "python3",
        locked: true,
        appTokenProvider: { getInstallationToken: async () => "ghs_merge_tok" },
        execCmd: () => ({
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            checks: [{ name: "merge_state", status: "FAIL", detail: "mergeStateStatus BEHIND: rebase" }],
          }),
          stderr: "",
        }),
        httpRequest: async () => {
          throw new Error("should not call PUT when gate check fails");
        },
      });
      await expect(
        refusedRunner.mergePr({ repo: "Owner/Repo", prNumber: 42, headSha: HEAD_SHA, repoRoot: dir }),
      ).rejects.toThrow(MergeBaseUpdateRequiredError);

      // 4. 409 Base branch modified -> MergeBaseUpdateRequiredError; 405 Head changed / not mergeable -> MergeOwnerActionError.
      const put409Runner = new GateMergeRunner({
        prClient: fakePrClient,
        gatePath: "/fake/gate",
        pythonBin: "python3",
        locked: true,
        appTokenProvider: { getInstallationToken: async () => "ghs_merge_tok" },
        execCmd: () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, checks: [] }), stderr: "" }),
        httpRequest: async () => ({
          status: 409,
          text: async () => JSON.stringify({ message: "Base branch was modified. Review and try the merge again." }),
        }),
      });
      await expect(
        put409Runner.mergePr({ repo: "Owner/Repo", prNumber: 42, headSha: HEAD_SHA, repoRoot: dir }),
      ).rejects.toThrow(MergeBaseUpdateRequiredError);

      const put405Runner = new GateMergeRunner({
        prClient: fakePrClient,
        gatePath: "/fake/gate",
        pythonBin: "python3",
        locked: true,
        appTokenProvider: { getInstallationToken: async () => "ghs_merge_tok" },
        execCmd: () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, checks: [] }), stderr: "" }),
        httpRequest: async () => ({
          status: 405,
          text: async () => JSON.stringify({ message: "Pull Request is not mergeable" }),
        }),
      });
      await expect(
        put405Runner.mergePr({ repo: "Owner/Repo", prNumber: 42, headSha: HEAD_SHA, repoRoot: dir }),
      ).rejects.toThrow(MergeOwnerActionError);

      // 5. Unlocked branch keeps exact `gate merge` command line unchanged.
      let unlockedCmd: ReadonlyArray<string> = [];
      const unlockedRunner = new GateMergeRunner({
        prClient: fakePrClient,
        gatePath: "/fake/gate",
        pythonBin: "python3",
        execCmd: (cmd) => {
          unlockedCmd = cmd;
          prState = { ...prState, state: "MERGED", mergeCommitSha: MERGE_SHA };
          return { exitCode: 0, stdout: "gate: merge requested", stderr: "" };
        },
      });
      const unlockedRes = await unlockedRunner.mergePr({
        repo: "Owner/Repo",
        prNumber: 42,
        headSha: HEAD_SHA,
        method: "merge",
        repoRoot: dir,
      });
      expect(unlockedCmd).toEqual(["python3", "/fake/gate", "merge", "--repo", "Owner/Repo", "--pr", "42", "--method", "merge"]);
      expect(unlockedRes.merged).toBe(true);
    });
  });

  test("scripts/gate check --locked (accept/reject/UNKNOWN retry) and scripts/gate merge refusal", async () => {
    await withTempDir((dir) => {
      const repoDir = join(dir, "repo");
      mkdirSync(repoDir, { recursive: true });
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" });
        if (res.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
        }
        return res.stdout.toString("utf8").trim();
      };
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      writeFileSync(join(repoDir, "README.md"), "base\n", "utf8");
      git("add", "README.md");
      git("commit", "-m", "base");
      const baseSha = git("rev-parse", "HEAD");
      git("checkout", "-b", "feat/test");
      writeFileSync(join(repoDir, "README.md"), "change\n", "utf8");
      git("add", "README.md");
      git("commit", "-m", "change");
      const headSha = git("rev-parse", "HEAD");

      // Fake gh script driven by env files.
      const ghCallsFile = join(dir, "gh-calls.log");
      const prResponsesFile = join(dir, "pr-responses.json");
      const fakeGh = join(dir, "fake-gh");
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(${JSON.stringify(ghCallsFile)}, "a", encoding="utf-8") as f:
    f.write(" ".join(args) + "\\n")
if args[:2] == ["api", "graphql"]:
    with open(${JSON.stringify(prResponsesFile)}, "r", encoding="utf-8") as f:
        items = json.load(f)
    item = items.pop(0) if len(items) > 1 else items[0]
    with open(${JSON.stringify(prResponsesFile)}, "w", encoding="utf-8") as f:
        json.dump(items, f)
    print(json.dumps({"data": {"repository": {"pullRequest": item}}}))
    sys.exit(0)
if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.com"}]))
    sys.exit(0)
if args[:1] == ["api"] and "rules/branches" in " ".join(args):
    print("[]")
    sys.exit(0)
if args[:1] == ["api"] and "protection/required_status_checks" in " ".join(args):
    sys.stderr.write("Branch not protected")
    sys.exit(1)
sys.stderr.write("unexpected gh call: " + " ".join(args))
sys.exit(1)
`,
        "utf8",
      );
      chmodSync(fakeGh, 0o755);

      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ lockedRepos: ["Owner/Locked"] }), "utf8");

      const runGate = (args: string[], extraEnv: Record<string, string> = {}) =>
        Bun.spawnSync(["python3", GATE_SCRIPT, ...args], {
          cwd: repoDir,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            TSTACK_GH: fakeGh,
            FULLSEND_CONFIG_PATH: cfgPath,
            FULLSEND_GATE_NO_WAIT: "1",
            ...extraEnv,
          },
        });

      const makePrPayload = (overrides: Record<string, unknown> = {}) => ({
        number: 10,
        url: "https://github.com/Owner/Locked/pull/10",
        state: "OPEN",
        isDraft: false,
        headRefOid: headSha,
        headRefName: "feat/test",
        baseRefName: "main",
        baseRefOid: baseSha,
        mergeStateStatus: "BLOCKED",
        mergeable: "MERGEABLE",
        reviewDecision: "APPROVED",
        latestReviews: { nodes: [] },
        reviewThreads: { nodes: [] },
        ...overrides,
      });

      // 1. `gate merge` refuses in locked mode (config match and --locked flag) BEFORE any `gh pr merge` call.
      writeFileSync(ghCallsFile, "", "utf8");
      const mergeRefused = runGate(["merge", "--repo", "owner/locked", "--pr", "10", "--method", "merge"]);
      expect(mergeRefused.exitCode).toBe(1);
      expect(mergeRefused.stderr.toString("utf8")).toContain("merges only through the fullsend driver");
      expect(Bun.spawnSync(["cat", ghCallsFile]).stdout.toString("utf8")).not.toContain("pr merge");

      const mergeFlagRefused = runGate(["merge", "--repo", "Owner/Unlocked", "--pr", "10", "--locked"]);
      expect(mergeFlagRefused.exitCode).toBe(1);
      expect(mergeFlagRefused.stderr.toString("utf8")).toContain("merges only through the fullsend driver");

      // 2. `gate check --locked --json` rejects BLOCKED when other checks (receipts) fail.
      writeFileSync(prResponsesFile, JSON.stringify([makePrPayload()]), "utf8");
      const checkOtherFail = runGate(["check", "--repo", "Owner/Locked", "--pr", "10", "--locked", "--json"]);
      expect(checkOtherFail.exitCode).toBe(1);
      const parsedOtherFail = JSON.parse(checkOtherFail.stdout.toString("utf8")) as {
        ok: boolean;
        checks: Array<{ name: string; status: string; detail: string }>;
      };
      const msOtherFail = parsedOtherFail.checks.find((c) => c.name === "merge_state");
      expect(msOtherFail?.status).toBe("FAIL");
      expect(msOtherFail?.detail).toContain("other gate checks failed");

      // 3. `gate check --locked --json` retries `mergeable == UNKNOWN` 3 times before failing.
      writeFileSync(ghCallsFile, "", "utf8");
      writeFileSync(
        prResponsesFile,
        JSON.stringify([
          makePrPayload({ mergeable: "UNKNOWN" }),
          makePrPayload({ mergeable: "UNKNOWN" }),
          makePrPayload({ mergeable: "UNKNOWN" }),
          makePrPayload({ mergeable: "UNKNOWN" }),
        ]),
        "utf8",
      );
      const checkUnknown = runGate(["check", "--repo", "Owner/Locked", "--pr", "10", "--locked", "--json"]);
      expect(checkUnknown.exitCode).toBe(1);
      const graphqlCalls = Bun.spawnSync(["cat", ghCallsFile])
        .stdout.toString("utf8")
        .trim()
        .split("\n")
        .filter((l) => l.startsWith("api graphql"));
      // 1 initial fetch + 3 retries = 4 GraphQL PR reads.
      expect(graphqlCalls).toHaveLength(4);
      const parsedUnknown = JSON.parse(checkUnknown.stdout.toString("utf8")) as {
        checks: Array<{ name: string; status: string; detail: string }>;
      };
      expect(parsedUnknown.checks.find((c) => c.name === "merge_state")).toEqual({
        name: "merge_state",
        status: "FAIL",
        detail: "mergeStateStatus BLOCKED: mergeable is UNKNOWN (expected MERGEABLE)",
      });
    });
  });
});
