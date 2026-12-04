import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_FAKE_CAPABILITIES, type FakeT3Server, makeFakeBearerToken, startFakeT3Server } from "./fake_t3.ts";
import { defaultLockPath, loadLockFile, matchesPreFixDLockDigest, validateLockFile } from "./lock.ts";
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

  async function runCliAsync(args: string[], env: Record<string, string | undefined>) {
    const proc = Bun.spawn([FULLSEND_BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  test("default lock.json loads cleanly and passes preflight against fake T3 server", async () => {
    const rawLockDigest = createHash("sha256").update(readFileSync(defaultLockPath())).digest("hex");
    const loaded = loadLockFile();
    expect(loaded.lockSha256).toBe(rawLockDigest);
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
    expect(res.lockSha256).toBe(rawLockDigest);
    expect(res.tokenSid).toBe("fake-t3-sid");
    expect(res.roles).toEqual({
      builder: { provider: "antigravity", model: "gemini-4-neon", family: "google" },
      key_writer_a: { provider: "codex", model: "gpt-6.2-sol", family: "openai" },
      key_writer_b: { provider: "antigravity", model: "gemini-4-neon", family: "google" },
      integrity_judge: { provider: "codex", model: "gpt-6.2-sol", family: "openai" },
      reviewer: { provider: "codex", model: "gpt-6.2-sol", family: "openai" },
      arbiter: { provider: "claudeAgent", model: "claude-fable-5-2", family: "anthropic" },
    });
  });

  test("preflight records explicit $BUN path without hardcoding", async () => {
    const res = await runPreflight({
      mcpUrl: fakeT3.mcpUrl,
      token: fakeT3.token,
      env: { BUN: "/custom/env/bun" },
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.bunPath).toBe("/custom/env/bun");
  });

  test("preflight refuses missing provider and missing model route with exact errors", async () => {
    const missingProvider: OrchestratorCapabilities = {
      providers: DEFAULT_FAKE_CAPABILITIES.providers.filter((p) => p.providerInstanceId !== "claudeAgent"),
    };
    fakeT3.setCapabilities(missingProvider);
    const res1 = await runPreflight({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    expect(res1.ok).toBe(false);
    expect(res1.errors).toEqual([
      "Role 'arbiter' (claudeAgent/claude-fable-5-2): Provider 'claudeAgent' is not present in orchestrator_capabilities.",
    ]);

    const missingModel: OrchestratorCapabilities = {
      providers: DEFAULT_FAKE_CAPABILITIES.providers.map((p) =>
        p.providerInstanceId === "codex" ? { ...p, models: [{ id: "gpt-6.1-sol" }] } : p,
      ),
    };
    fakeT3.setCapabilities(missingModel);
    const res2 = await runPreflight({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    expect(res2.ok).toBe(false);
    expect(res2.errors).toEqual([
      "Role 'key_writer_a' (codex/gpt-6.2-sol): Model 'gpt-6.2-sol' is not advertised under enabled provider 'codex'.",
      "Role 'integrity_judge' (codex/gpt-6.2-sol): Model 'gpt-6.2-sol' is not advertised under enabled provider 'codex'.",
      "Role 'reviewer' (codex/gpt-6.2-sol): Model 'gpt-6.2-sol' is not advertised under enabled provider 'codex'.",
    ]);

    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
  });

  test("preflight refuses disabled provider with exact errors", async () => {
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
    expect(res.errors).toEqual([
      "Role 'key_writer_a' (codex/gpt-6.2-sol): Provider 'codex' is disabled or unavailable (Provider instance is disabled.).",
      "Role 'integrity_judge' (codex/gpt-6.2-sol): Provider 'codex' is disabled or unavailable (Provider instance is disabled.).",
      "Role 'reviewer' (codex/gpt-6.2-sol): Provider 'codex' is disabled or unavailable (Provider instance is disabled.).",
    ]);

    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
  });

  test("lock validator and preflight refuse unpinned aliases ('latest', 'default', 'auto', 'current', 'stable') with exact errors", async () => {
    for (const alias of ["latest", "default", "auto", "current", "stable"]) {
      const expectedError = `Role 'reviewer': Unpinned model alias '${alias}' is rejected by lock.`;
      const lock = cloneDefaultLock();
      ((lock.roles as Record<string, Record<string, unknown>>).reviewer!).model = alias;
      const staticRes = validateLockFile(lock);
      expect(staticRes).toEqual({ ok: false, errors: [expectedError] });

      const lockPath = writeTempLock(`alias-${alias}`, lock);
      const pre = await runPreflight({ lockPath, mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
      expect(pre.ok).toBe(false);
      expect(pre.errors).toEqual([expectedError]);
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
      const expectedError = `Role 'arbiter': Banned model '${banned}' is rejected by lock (never Grok 4.6).`;
      const lock = cloneDefaultLock();
      const arbiter = (lock.roles as Record<string, Record<string, unknown>>).arbiter!;
      arbiter.provider = "xai";
      arbiter.model = banned;
      arbiter.family = "xai";
      delete arbiter.options;

      const lockPath = writeTempLock(`banned-${banned}`, lock);
      const pre = await runPreflight({ lockPath, mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
      expect(pre.ok).toBe(false);
      expect(pre.errors).toEqual([expectedError]);
    }

    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
  });

  test("lock validator refuses missing roles, invalid/mismatched family, and cross-family violations with exact errors", () => {
    // Missing role
    const missingRole = cloneDefaultLock();
    delete (missingRole.roles as Record<string, unknown>).arbiter;
    expect(validateLockFile(missingRole)).toEqual({
      ok: false,
      errors: ["Lock file missing required role 'arbiter'."],
    });

    // Invalid family
    const badFamily = cloneDefaultLock();
    ((badFamily.roles as Record<string, Record<string, unknown>>).builder!).family = "unknown";
    expect(validateLockFile(badFamily)).toEqual({
      ok: false,
      errors: ["Role 'builder' has invalid or missing family 'unknown' (expected one of anthropic, openai, google, xai)."],
    });

    // Mismatched model vs declared family
    const spoofedFamily = cloneDefaultLock();
    ((spoofedFamily.roles as Record<string, Record<string, unknown>>).reviewer!).family = "google";
    expect(validateLockFile(spoofedFamily)).toEqual({
      ok: false,
      errors: ["Role 'reviewer' declares family 'google' but model 'gpt-6.2-sol' belongs to 'openai'."],
    });

    // Same-family key_writer_a / key_writer_b
    const sameWriters = cloneDefaultLock();
    (sameWriters.roles as Record<string, Record<string, unknown>>).key_writer_b = {
      provider: "codex",
      model: "gpt-6.2-sol",
      family: "openai",
      timeoutMs: 300000,
      maxRounds: 1,
    };
    expect(validateLockFile(sameWriters)).toEqual({
      ok: false,
      errors: ["Cross-family violation: key_writer_a and key_writer_b share family 'openai'."],
    });

    // Same-family integrity_judge / builder
    const sameJudge = cloneDefaultLock();
    (sameJudge.roles as Record<string, Record<string, unknown>>).integrity_judge = {
      provider: "antigravity",
      model: "gemini-4-neon",
      family: "google",
      timeoutMs: 300000,
      maxRounds: 2,
    };
    expect(validateLockFile(sameJudge)).toEqual({
      ok: false,
      errors: ["Cross-family violation: integrity_judge and builder share family 'google'."],
    });

    // Same-family reviewer / builder
    const sameReviewer = cloneDefaultLock();
    (sameReviewer.roles as Record<string, Record<string, unknown>>).reviewer = {
      provider: "antigravity",
      model: "gemini-4-neon",
      family: "google",
      timeoutMs: 600000,
      maxRounds: 3,
    };
    expect(validateLockFile(sameReviewer)).toEqual({
      ok: false,
      errors: ["Cross-family violation: reviewer and builder share family 'google'."],
    });

    // Arbiter matching builder
    const arbiterBuilder = cloneDefaultLock();
    (arbiterBuilder.roles as Record<string, Record<string, unknown>>).arbiter = {
      provider: "antigravity",
      model: "gemini-4-neon",
      family: "google",
      timeoutMs: 300000,
      maxRounds: 2,
    };
    expect(validateLockFile(arbiterBuilder)).toEqual({
      ok: false,
      errors: ["Cross-family violation: arbiter and builder share family 'google'."],
    });

    // Arbiter matching reviewer
    const arbiterReviewer = cloneDefaultLock();
    (arbiterReviewer.roles as Record<string, Record<string, unknown>>).arbiter = {
      provider: "codex",
      model: "gpt-6.2-sol",
      family: "openai",
      timeoutMs: 300000,
      maxRounds: 2,
    };
    expect(validateLockFile(arbiterReviewer)).toEqual({
      ok: false,
      errors: ["Cross-family violation: arbiter and reviewer share family 'openai'."],
    });
  });

  test("preflight refuses expired token without calling MCP and warns within expiry window", async () => {
    const now = 1_800_000_000_000;
    const expiredAtMs = now - 60_000;
    const expiredIso = new Date(expiredAtMs).toISOString();
    const expiredToken = makeFakeBearerToken("expired-sid", expiredAtMs);
    const callsBefore = fakeT3.calls.length;
    const expiredRes = await runPreflight({
      mcpUrl: fakeT3.mcpUrl,
      token: expiredToken,
      nowMs: now,
    });
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.errors).toEqual([`T3 bearer token (sid=expired-sid) expired at ${expiredIso}.`]);
    expect(fakeT3.calls.length).toBe(callsBefore);

    const soonExpMs = now + 2 * 86_400_000;
    const soonIso = new Date(soonExpMs).toISOString();
    const soonClaims = { sid: "soon-sid", expMs: soonExpMs, raw: {} };
    const warnCheck = checkTokenExpiry(soonClaims, now, DEFAULT_TOKEN_WARN_WINDOW_MS);
    expect(warnCheck).toEqual({
      ok: true,
      expiresAt: soonIso,
      remainingMs: 2 * 86_400_000,
      warning: `T3 bearer token (sid=soon-sid) expires in 48h (at ${soonIso}); re-authenticate soon.`,
    });

    const soonToken = makeFakeBearerToken("soon-sid", soonExpMs);
    const soonServer = startFakeT3Server({ token: soonToken });
    try {
      const soonRes = await runPreflight({
        mcpUrl: soonServer.mcpUrl,
        token: soonServer.token,
        nowMs: now,
      });
      expect(soonRes.ok).toBe(true);
      expect(soonRes.errors).toEqual([]);
      expect(soonRes.warnings).toEqual([
        `T3 bearer token (sid=soon-sid) expires in 48h (at ${soonIso}); re-authenticate soon.`,
      ]);
    } finally {
      soonServer.stop();
    }
  });

  test("CLI fullsend preflight exits 0 on valid fake T3 and exit 1 with exact alias diagnostic", async () => {
    fakeT3.setCapabilities(DEFAULT_FAKE_CAPABILITIES);
    const cliEnv = {
      ...process.env,
      FULLSEND_MCP_URL: fakeT3.mcpUrl,
      FULLSEND_MCP_TOKEN: fakeT3.token,
      FULLSEND_STATE_DIR: join(tmpDir, "cli-state"),
    };
    const okProc = await runCliAsync(["preflight", "--json"], cliEnv);
    expect(okProc.exitCode).toBe(0);
    const okJson = JSON.parse(okProc.stdout) as { ok: boolean; bunPath: string; errors: string[]; warnings: string[] };
    expect(okJson.ok).toBe(true);
    expect(okJson.errors).toEqual([]);
    expect(okJson.warnings).toEqual([]);
    expect(okJson.bunPath).toBe(Bun.which("bun")!);

    const badLock = cloneDefaultLock();
    ((badLock.roles as Record<string, Record<string, unknown>>).reviewer!).model = "latest";
    const badLockPath = writeTempLock("cli-bad-lock", badLock);

    const failProc = await runCliAsync(["preflight", "--lock", badLockPath, "--json"], cliEnv);
    expect(failProc.exitCode).toBe(1);
    const failJson = JSON.parse(failProc.stdout) as { ok: boolean; errors: string[] };
    expect(failJson.ok).toBe(false);
    expect(failJson.errors).toEqual(["Role 'reviewer': Unpinned model alias 'latest' is rejected by lock."]);
  });

  test("Fix D (R-P5): lock.json pins 15m no-progress and 60m wall checker caps, preserves legacy v1 locks with defaults, and rejects invalid caps", () => {
    const loaded = loadLockFile();
    expect(loaded.lock.checkerCaps).toEqual({
      noProgressTimeoutMs: 900_000,
      wallTimeoutMs: 3_600_000,
    });

    // Legacy version-1 lockfile without checkerCaps validates cleanly with the Fix D defaults.
    const legacyLock = cloneDefaultLock();
    delete legacyLock.checkerCaps;
    const legacyCheck = validateLockFile(legacyLock);
    expect(legacyCheck.ok).toBe(true);
    if (!legacyCheck.ok) throw new Error("expected legacy lock to validate");
    expect(legacyCheck.lock.checkerCaps).toEqual({
      noProgressTimeoutMs: 900_000,
      wallTimeoutMs: 3_600_000,
    });

    // Upgrade-path digest check matches the EXACT SHA-256 of the pre-Fix-D lock.json bytes on main
    // and rejects any role/model edit or non-default caps!
    const PRE_FIX_D_LOCK_SHA256 = "b089e490cc6cbefd055f8c32f648e10f7deb0840ca559479e0faf207e647f401";
    expect(matchesPreFixDLockDigest(loaded.lockPath, PRE_FIX_D_LOCK_SHA256)).toBe(true);
    const tamperedLegacy = cloneDefaultLock();
    delete tamperedLegacy.checkerCaps;
    ((tamperedLegacy.roles as Record<string, Record<string, unknown>>).reviewer!).model = "gpt-9.9-other";
    const tamperedDigest = createHash("sha256")
      .update(Buffer.from(`${JSON.stringify(tamperedLegacy, null, 2)}\n`, "utf8"))
      .digest("hex");
    expect(matchesPreFixDLockDigest(loaded.lockPath, tamperedDigest)).toBe(false);
    // R4 #2: Legacy migration ONLY accepts the exact Fix D default caps (15m/60m), NOT arbitrary caps like 10h!
    const inflatedCapsLock = cloneDefaultLock();
    inflatedCapsLock.checkerCaps = { noProgressTimeoutMs: 900_000, wallTimeoutMs: 36_000_000 };
    const inflatedPath = writeTempLock("inflated-caps-lock", inflatedCapsLock);
    expect(matchesPreFixDLockDigest(inflatedPath, PRE_FIX_D_LOCK_SHA256)).toBe(false);

    const nullCaps = cloneDefaultLock();
    nullCaps.checkerCaps = null;
    expect(validateLockFile(nullCaps)).toEqual({
      ok: false,
      errors: ["Lock file 'checkerCaps' must be an object (noProgressTimeoutMs, wallTimeoutMs)."],
    });

    const badNoProgress = cloneDefaultLock();
    badNoProgress.checkerCaps = { noProgressTimeoutMs: 0, wallTimeoutMs: 3_600_000 };
    expect(validateLockFile(badNoProgress)).toEqual({
      ok: false,
      errors: ["Lock file checkerCaps.noProgressTimeoutMs must be a positive integer."],
    });

    const badWall = cloneDefaultLock();
    badWall.checkerCaps = { noProgressTimeoutMs: 900_000, wallTimeoutMs: -1 };
    expect(validateLockFile(badWall)).toEqual({
      ok: false,
      errors: ["Lock file checkerCaps.wallTimeoutMs must be a positive integer."],
    });

    const invertedCaps = cloneDefaultLock();
    invertedCaps.checkerCaps = { noProgressTimeoutMs: 120_000, wallTimeoutMs: 60_000 };
    expect(validateLockFile(invertedCaps)).toEqual({
      ok: false,
      errors: ["Lock file checkerCaps.noProgressTimeoutMs (120000) cannot exceed checkerCaps.wallTimeoutMs (60000)."],
    });
  });
});
