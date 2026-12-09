import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import {  join } from "node:path";
import {  type FakeT3Server,  startFakeT3Server } from "./fake_t3.ts";
import { defaultLockPath, loadLockFile, validateLockFile } from "./lock.ts";
import { runPreflight } from "./preflight.ts";
import { McpClient } from "./t3.ts";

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

  test("Fix D (R-P5): lock.json pins 15m no-progress and 60m wall checker caps and rejects missing or invalid caps", () => {
    const loaded = loadLockFile();
    expect(loaded.lock.checkerCaps).toEqual({
      noProgressTimeoutMs: 900_000,
      wallTimeoutMs: 3_600_000,
    });

    const missingCaps = cloneDefaultLock();
    delete missingCaps.checkerCaps;
    expect(validateLockFile(missingCaps)).toEqual({
      ok: false,
      errors: ["Lock file 'checkerCaps' must be an object (noProgressTimeoutMs, wallTimeoutMs)."],
    });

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

  test("dynamic preflight resolves v19 array response without snapshotId and fake T3 rejects legacy mode/distinctFamilyEdges", async () => {
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    await client.initialize();
    try {
      const res = await runPreflight({
        dynamicRouting: true,
        client,
        stateDir: tmpDir,
      });
      expect(res.ok).toBe(true);
      expect(res.dynamicResolved).toBe(true);
      expect(res.lock?.version).toBe(2);
      if (res.lock?.version === 2) {
        expect(res.lock.snapshotId).toMatch(/^mr-[0-9a-f]{16}$/u);
        expect(Object.keys(res.lock.roles).sort()).toEqual([
          "builder",
          "fix_builder",
          "integrity_judge",
          "key_arbiter",
          "key_writer_a",
          "key_writer_b",
          "review_arbiter",
          "reviewer",
        ]);
      }

      await expect(
        client.callTool("t3_resolve_models", {
          mode: "initial",
          slots: [],
          distinctFamilyEdges: [],
        }),
      ).rejects.toThrow(/Unknown arguments "mode", "distinctFamilyEdges"/u);

      await expect(
        client.callTool("t3_validate_assignment", {
          snapshotId: "snap-1",
          slots: [],
          assignments: {},
        }),
      ).rejects.toThrow(/Unknown argument "snapshotId"/u);

      await expect(
        client.callTool("t3_report_route_health", {
          slot: "reviewer",
          provider: "antigravity",
          model: "gemini-4-neon",
          outcome: "rate_limited",
        }),
      ).rejects.toThrow(/Unknown arguments "slot", "provider", "outcome"/u);
    } finally {
      await client.close();
    }
  });
});
