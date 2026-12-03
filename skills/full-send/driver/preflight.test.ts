import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_FAKE_CAPABILITIES, type FakeT3Server, makeFakeBearerToken, startFakeT3Server } from "./fake_t3.ts";
import { defaultLockPath, loadLockFile, validateLockFile } from "./lock.ts";
import { checkTokenExpiry, DEFAULT_TOKEN_WARN_WINDOW_MS, runPreflight } from "./preflight.ts";
import type { OrchestratorCapabilities } from "./t3.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const FULLSEND_BIN = join(SCRIPT_DIR, "..", "scripts", "fullsend");

function cloneDefaultLock(): Record<string, unknown> {
  return JSON.parse(readFileSync(defaultLockPath(), "utf8")) as Record<string, unknown>;
}

describe("full-send lock file and preflight", () => {
  let tmpDir: string;
  let fakeT3: FakeT3Server;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-preflight-test-"));
    fakeT3 = startFakeT3Server();
  });

  afterAll(() => {
    fakeT3.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeTempLock(name: string, obj: unknown): string {
    const p = join(tmpDir, `${name}.json`);
    writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`);
    return p;
  }

  test("default lock.json loads cleanly and passes preflight against fake T3 server", async () => {
    const loaded = loadLockFile();
    expect(loaded.lock.roles.builder.model).toBe("gemini-4-neon");
    expect(loaded.lock.roles.reviewer.model).toBe("gpt-6.2-sol");
    expect(loaded.lock.roles.arbiter.model).toBe("claude-fable-5-2");

    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
    const res = await runPreflight({
      mcpUrl: fakeT3.mcpUrl,
      token: fakeT3.token,
      env: { ...process.env },
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.bunPath).toBe(Bun.which("bun")!);
    expect(res.lockSha256).toBe(loaded.lockSha256);
    expect(res.tokenSid).toBe("fake-t3-sid");
    expect(res.roles?.arbiter).toEqual({
      provider: "claudeAgent",
      model: "claude-fable-5-2",
      family: "anthropic",
    });
  });

  test("preflight records explicit $BUN path without hardcoding", async () => {
    const res = await runPreflight({
      mcpUrl: fakeT3.mcpUrl,
      token: fakeT3.token,
      env: { BUN: "/custom/env/bun" },
    });
    expect(res.ok).toBe(true);
    expect(res.bunPath).toBe("/custom/env/bun");
  });

  test("preflight refuses missing provider and missing model route", async () => {
    const missingProvider: OrchestratorCapabilities = {
      providers: DEFAULT_FAKE_CAPABILITIES.providers.filter((p) => p.providerInstanceId !== "claudeAgent"),
    };
    fakeT3.setCapabilities(missingProvider);
    const res1 = await runPreflight({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    expect(res1.ok).toBe(false);
    expect(res1.errors.some((e) => e.includes("arbiter") && e.includes("claudeAgent"))).toBe(true);

    const missingModel: OrchestratorCapabilities = {
      providers: DEFAULT_FAKE_CAPABILITIES.providers.map((p) =>
        p.providerInstanceId === "codex" ? { ...p, models: [{ id: "gpt-6.1-sol" }] } : p,
      ),
    };
    fakeT3.setCapabilities(missingModel);
    const res2 = await runPreflight({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    expect(res2.ok).toBe(false);
    expect(res2.errors.some((e) => e.includes("gpt-6.2-sol") && e.includes("codex"))).toBe(true);

    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
  });

  test("preflight refuses disabled provider", async () => {
    const disabledCodex: OrchestratorCapabilities = {
      providers: DEFAULT_FAKE_CAPABILITIES.providers.map((p) =>
        p.providerInstanceId === "codex"
          ? { ...p, canRunChildTask: false, constraints: ["Provider instance is disabled."] }
          : p,
      ),
    };
    fakeT3.setCapabilities(disabledCodex);
    const res = await runPreflight({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("codex") && e.includes("disabled"))).toBe(true);

    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
  });

  test("lock validator and preflight refuse unpinned aliases ('latest', 'default', 'auto', 'current', 'stable')", async () => {
    for (const alias of ["latest", "default", "auto", "current", "stable"]) {
      const lock = cloneDefaultLock();
      ((lock.roles as Record<string, Record<string, unknown>>).reviewer!).model = alias;
      const staticRes = validateLockFile(lock);
      expect(staticRes.ok).toBe(false);
      if (!staticRes.ok) {
        expect(staticRes.errors.some((e) => e.includes(`Unpinned model alias '${alias}'`))).toBe(true);
      }

      const lockPath = writeTempLock(`alias-${alias}`, lock);
      const pre = await runPreflight({ lockPath, mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
      expect(pre.ok).toBe(false);
      expect(pre.errors.some((e) => e.includes(alias))).toBe(true);
    }
  });

  test("lock validator and preflight refuse grok-4.6 and grok-4.6-fast even if advertised", async () => {
    fakeT3.setCapabilities({
      providers: [
        ...DEFAULT_FAKE_CAPABILITIES.providers,
        {
          providerInstanceId: "xai",
          canRunChildTask: true,
          models: [{ id: "grok-4.6" }, { id: "grok-4.6-fast" }],
        },
      ],
    });

    for (const banned of ["grok-4.6", "grok-4.6-fast"]) {
      const lock = cloneDefaultLock();
      const arbiter = (lock.roles as Record<string, Record<string, unknown>>).arbiter!;
      arbiter.provider = "xai";
      arbiter.model = banned;
      arbiter.family = "xai";
      delete arbiter.options;

      const lockPath = writeTempLock(`banned-${banned}`, lock);
      const pre = await runPreflight({ lockPath, mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
      expect(pre.ok).toBe(false);
      expect(pre.errors.some((e) => e.includes(`Banned model '${banned}'`))).toBe(true);
    }

    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
  });

  test("lock validator refuses missing roles, invalid/mismatched family, and cross-family violations", () => {
    // Missing role
    const missingRole = cloneDefaultLock();
    delete (missingRole.roles as Record<string, unknown>).arbiter;
    expect(validateLockFile(missingRole).ok).toBe(false);

    // Invalid family
    const badFamily = cloneDefaultLock();
    ((badFamily.roles as Record<string, Record<string, unknown>>).builder!).family = "unknown";
    expect(validateLockFile(badFamily).ok).toBe(false);

    // Mismatched model vs declared family
    const spoofedFamily = cloneDefaultLock();
    ((spoofedFamily.roles as Record<string, Record<string, unknown>>).reviewer!).family = "google";
    const spoofed = validateLockFile(spoofedFamily);
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.errors.some((e) => e.includes("belongs to 'openai'"))).toBe(true);

    // Same-family key_writer_a / key_writer_b
    const sameWriters = cloneDefaultLock();
    (sameWriters.roles as Record<string, Record<string, unknown>>).key_writer_b = {
      provider: "codex",
      model: "gpt-6.2-sol",
      family: "openai",
      timeoutMs: 300000,
      maxRounds: 1,
    };
    const rWriters = validateLockFile(sameWriters);
    expect(rWriters.ok).toBe(false);
    if (!rWriters.ok) expect(rWriters.errors.some((e) => e.includes("key_writer_a and key_writer_b"))).toBe(true);

    // Same-family integrity_judge / builder
    const sameJudge = cloneDefaultLock();
    (sameJudge.roles as Record<string, Record<string, unknown>>).integrity_judge = {
      provider: "antigravity",
      model: "gemini-4-neon",
      family: "google",
      timeoutMs: 300000,
      maxRounds: 2,
    };
    const rJudge = validateLockFile(sameJudge);
    expect(rJudge.ok).toBe(false);
    if (!rJudge.ok) expect(rJudge.errors.some((e) => e.includes("integrity_judge and builder"))).toBe(true);

    // Same-family reviewer / builder
    const sameReviewer = cloneDefaultLock();
    (sameReviewer.roles as Record<string, Record<string, unknown>>).reviewer = {
      provider: "antigravity",
      model: "gemini-4-neon",
      family: "google",
      timeoutMs: 600000,
      maxRounds: 3,
    };
    const rRev = validateLockFile(sameReviewer);
    expect(rRev.ok).toBe(false);
    if (!rRev.ok) expect(rRev.errors.some((e) => e.includes("reviewer and builder"))).toBe(true);

    // Arbiter matching builder
    const arbiterBuilder = cloneDefaultLock();
    (arbiterBuilder.roles as Record<string, Record<string, unknown>>).arbiter = {
      provider: "antigravity",
      model: "gemini-4-neon",
      family: "google",
      timeoutMs: 300000,
      maxRounds: 2,
    };
    const rArbB = validateLockFile(arbiterBuilder);
    expect(rArbB.ok).toBe(false);
    if (!rArbB.ok) expect(rArbB.errors.some((e) => e.includes("arbiter and builder"))).toBe(true);

    // Arbiter matching reviewer
    const arbiterReviewer = cloneDefaultLock();
    (arbiterReviewer.roles as Record<string, Record<string, unknown>>).arbiter = {
      provider: "codex",
      model: "gpt-6.2-sol",
      family: "openai",
      timeoutMs: 300000,
      maxRounds: 2,
    };
    const rArbR = validateLockFile(arbiterReviewer);
    expect(rArbR.ok).toBe(false);
    if (!rArbR.ok) expect(rArbR.errors.some((e) => e.includes("arbiter and reviewer"))).toBe(true);
  });

  test("preflight refuses expired token without calling MCP and warns within expiry window", async () => {
    const now = Date.now();
    const expiredToken = makeFakeBearerToken("expired-sid", now - 60_000);
    const callsBefore = fakeT3.calls.length;
    const expiredRes = await runPreflight({
      mcpUrl: fakeT3.mcpUrl,
      token: expiredToken,
      nowMs: now,
    });
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.errors.some((e) => e.includes("expired"))).toBe(true);
    expect(fakeT3.calls.length).toBe(callsBefore);

    const soonClaims = { sid: "soon-sid", expMs: now + 2 * 86_400_000, raw: {} };
    const warnCheck = checkTokenExpiry(soonClaims, now, DEFAULT_TOKEN_WARN_WINDOW_MS);
    expect(warnCheck.ok).toBe(true);
    expect(warnCheck.warning).toContain("expires in");

    const soonServer = startFakeT3Server({ tokenExpiresInMs: 2 * 86_400_000 });
    try {
      const soonRes = await runPreflight({
        mcpUrl: soonServer.mcpUrl,
        token: soonServer.token,
        nowMs: now,
      });
      expect(soonRes.ok).toBe(true);
      expect(soonRes.warnings.length).toBe(1);
      expect(soonRes.warnings[0]).toContain("expires in");
    } finally {
      soonServer.stop();
    }
  });

  async function runCliAsync(args: string[], env: Record<string, string | undefined>) {
    const proc = Bun.spawn([FULLSEND_BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  test("CLI fullsend preflight exits 0 on valid fake T3 and non-zero on refused route", async () => {
    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
    const cliEnv = {
      ...process.env,
      FULLSEND_MCP_URL: fakeT3.mcpUrl,
      FULLSEND_MCP_TOKEN: fakeT3.token,
      FULLSEND_STATE_DIR: join(tmpDir, "cli-state"),
    };
    const okProc = await runCliAsync(["preflight", "--json"], cliEnv);
    expect(okProc.exitCode).toBe(0);
    const okJson = JSON.parse(okProc.stdout) as { ok: boolean; bunPath: string };
    expect(okJson.ok).toBe(true);
    expect(okJson.bunPath).toBe(Bun.which("bun")!);

    const badLock = cloneDefaultLock();
    ((badLock.roles as Record<string, Record<string, unknown>>).reviewer!).model = "latest";
    const badLockPath = writeTempLock("cli-bad-lock", badLock);

    const failProc = await runCliAsync(["preflight", "--lock", badLockPath, "--json"], cliEnv);
    expect(failProc.exitCode).toBe(1);
    const failJson = JSON.parse(failProc.stdout) as { ok: boolean; errors: string[] };
    expect(failJson.ok).toBe(false);
    expect(failJson.errors.some((e) => e.includes("latest"))).toBe(true);
  });
});
