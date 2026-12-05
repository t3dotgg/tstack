import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import {  join } from "node:path";
import {  type FakeT3Server,  startFakeT3Server } from "./fake_t3.ts";
import { defaultLockPath, loadLockFile, validateLockFile } from "./lock.ts";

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
});
