import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKER_SOFT_CAP_PROMPT } from "./checker.ts";
import { parseJournalFile } from "./journal.ts";
import { defaultLockPath, loadLockFile, type LockFile, softCapMs } from "./lock.ts";
import {
  capRunOpts,
  completedWait,
  createVirtualClock,
  withCheckerScenario,
  wrapClient,
} from "./test_helpers/checker_scenario.ts";

const OPTS = { runId: "fs-rp23-soft-cap", defaultApprove: true, withBystander: true } as const;

function softCapEntries(journalPath: string, cid: string): ReadonlyArray<Record<string, unknown>> {
  return parseJournalFile(journalPath)
    .entries.filter((e) => e.type === "checker_progress" && e.transitionId === cid)
    .map((e) => e.payload as Record<string, unknown>)
    .filter((p) => p.softCapRequested === true);
}

describe("R-P23: one submit-now turn at the soft cap before any checker cap interrupt", () => {
  test("a lock without soft-cap fields still loads; the default is min(75% of the cap, 20 minutes)", () => {
    const current = JSON.parse(readFileSync(defaultLockPath(), "utf8")) as {
      roles: Record<string, Record<string, unknown>>;
    };
    for (const role of Object.values(current.roles)) {
      delete role.softCapRatio;
      delete role.softCapMaxMs;
    }
    const dir = mkdtempSync(join(tmpdir(), "fs-rp23-oldlock-"));
    try {
      const oldLockPath = join(dir, "lock.json");
      writeFileSync(oldLockPath, `${JSON.stringify(current, null, 2)}\n`);
      const { lock } = loadLockFile(oldLockPath);
      const writer = lock.roles.key_writer_b;
      expect(softCapMs(lock.checkerCaps.wallTimeoutMs, writer)).toBe(1_200_000);
      expect(softCapMs(lock.checkerCaps.noProgressTimeoutMs, writer)).toBe(675_000);

      const bad = structuredClone(current);
      bad.roles.reviewer!.softCapRatio = 1;
      writeFileSync(oldLockPath, `${JSON.stringify(bad, null, 2)}\n`);
      expect(() => loadLockFile(oldLockPath)).toThrow(/softCapRatio must be a number strictly between 0 and 1/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const { lock } = loadLockFile();
    for (const role of Object.values(lock.roles)) {
      expect(softCapMs(lock.checkerCaps.wallTimeoutMs, role)).toBe(1_200_000);
    }
  });

  test("a checker that answers the submit-now turn completes on attempt 1 with no interrupt or retry", async () => {
    await withCheckerScenario(OPTS, async (s) => {
      const clock = createVirtualClock(10_000);
      const brief = s.brief("rp23-answers");
      const cid = s.cid("rp23-answers");
      s.injectWaitTimeout("rp23-answers");
      let steeredAtMs: number | undefined;
      const client = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_send" && args.mode === "steer") steeredAtMs = clock.now();
        if (name === "t3_thread_wait") {
          if (steeredAtMs !== undefined) {
            const thread = s.threadById(args.threadId)!;
            return Promise.resolve(completedWait(thread.threadId, thread.runId ?? "", s.approveOut));
          }
          clock.advance(Number(args.timeoutMs ?? 25));
        }
        return next();
      });

      const res = await s.runChecker(brief, capRunOpts(clock, { client, clientRequestId: cid }));
      expect(res.output).toEqual(s.approveOut);
      expect(res.clientRequestId).toBe(cid);
      expect(s.fakeT3.interruptedThreads).toHaveLength(0);
      expect(s.fakeT3.launchedThreads.filter((t) => t.title.includes("rp23-answers"))).toHaveLength(1);
      // No-progress cap 60ms: the steer goes at the 45ms soft cap, before the hard cap.
      expect(steeredAtMs).toBeGreaterThanOrEqual(10_045);
      expect(steeredAtMs).toBeLessThan(10_060);
      const rec = s.checkerRecord(cid)!;
      expect(rec.status).toBe("completed");
      expect(rec.softCapRequested).toBe(true);
      expect(s.fakeT3.steeredMessages).toEqual([
        { threadId: rec.threadId!, message: CHECKER_SOFT_CAP_PROMPT, clientRequestId: `${cid}:soft-cap` },
      ]);
      const journaled = softCapEntries(s.run.journalPath, cid);
      expect(journaled.length).toBeGreaterThanOrEqual(1);
      expect(journaled[0]).toMatchObject({ softCapKind: "no_progress", softCapMs: 45, hardCapMs: 60, attempt: 1 });
    });
  });

  test("a checker that ignores the submit-now turn is interrupted at the unchanged hard cap and retried as before", async () => {
    await withCheckerScenario(OPTS, async (s) => {
      const clock = createVirtualClock(10_000);
      const interruptTimes: number[] = [];
      const brief = s.brief("rp23-ignores");
      const cid = s.cid("rp23-ignores");
      s.injectWaitTimeout("rp23-ignores");
      const client = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_wait") clock.advance(Number(args.timeoutMs ?? 25));
        if (name === "t3_thread_interrupt") interruptTimes.push(clock.now());
        return next();
      });

      const res = await s.runChecker(brief, capRunOpts(clock, { client, clientRequestId: cid }));
      expect(res.output).toEqual(s.approveOut);
      expect(res.clientRequestId).toBe(`${cid}:cap-retry-2`);
      expect(interruptTimes).toEqual([10_060]);
      const rec1 = s.checkerRecord(cid)!;
      expect(rec1.status).toBe("capped");
      expect(rec1.capKind).toBe("no_progress");
      expect(rec1.capLimitMs).toBe(60);
      expect(rec1.interrupted).toBe(true);
      expect(rec1.softCapRequested).toBe(true);
      // Exactly one submit-now turn on attempt 1, sent before the interrupt.
      expect(s.fakeT3.steeredMessages.filter((m) => m.threadId === rec1.threadId)).toHaveLength(1);
      expect(softCapEntries(s.run.journalPath, cid)[0]).toMatchObject({ softCapKind: "no_progress", softCapMs: 45 });
    });
  });

  test("the wall soft cap uses the role's ceiling: min(75% of the wall cap, softCapMaxMs)", async () => {
    await withCheckerScenario(OPTS, async (s) => {
      const clock = createVirtualClock(20_000);
      const brief = s.brief("rp23-wall");
      const cid = s.cid("rp23-wall");
      s.injectWaitTimeout("rp23-wall");
      const lock: LockFile = {
        ...s.lock,
        roles: { ...s.lock.roles, reviewer: { ...s.lock.roles.reviewer, softCapMaxMs: 100 } },
      };
      let items = 1;
      let steeredAtMs: number | undefined;
      const client = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_send" && args.mode === "steer") steeredAtMs = clock.now();
        if (name === "t3_thread_wait") {
          if (steeredAtMs !== undefined) {
            const thread = s.threadById(args.threadId)!;
            return Promise.resolve(completedWait(thread.threadId, thread.runId ?? "", s.approveOut));
          }
          clock.advance(Number(args.timeoutMs ?? 25));
          // Busy checker: new items every poll, so only the wall cap can fire.
          s.fakeT3.setThreadState(String(args.threadId ?? ""), { itemCount: ++items });
        }
        return next();
      });

      const res = await s.runChecker(
        brief,
        capRunOpts(clock, { client, clientRequestId: cid, lock, noProgressTimeoutMs: 400, wallTimeoutMs: 400 }),
      );
      expect(res.clientRequestId).toBe(cid);
      expect(s.fakeT3.interruptedThreads).toHaveLength(0);
      expect(steeredAtMs).toBeGreaterThanOrEqual(20_100);
      expect(steeredAtMs).toBeLessThan(20_300);
      expect(softCapEntries(s.run.journalPath, cid)[0]).toMatchObject({
        softCapKind: "wall_timeout",
        softCapMs: 100,
        hardCapMs: 400,
      });
    });
  });
});
