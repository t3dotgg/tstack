import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CheckerCapCleanupError, CheckerRunawayError, OVERSIZED_BRIEF_PATH, T3_MESSAGE_MAX_CHARS } from "./checker.ts";
import { appendNextJournalEntry } from "./journal.ts";
import { getIntegrityJudgeOutputSchema, validateIntegrityJudgeOutput } from "./schemas.ts";
import { CheckerCapExceededError, TokenExpiredError, waitWithStallDetection } from "./t3.ts";
import {
  capRunOpts,
  catchError,
  completedWait,
  createVirtualClock,
  createWaitMockClient,
  runGit,
  threadReply,
  withCheckerScenario,
  wrapClient,
} from "./test_helpers/checker_scenario.ts";

const FIX_D_OPTS = { runId: "fs-fixd-caps", defaultApprove: true, withBystander: true } as const;

describe("Fix D (R-P5): runaway checker caps and retry limits", () => {
  test("new items reset the no-progress timer so an active checker completes without capping", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(1_000);
      let pollIndex = 0;
      const brief = s.brief("fixd-progress-resets");
      s.fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", remaining: 3 });
      const clockClient = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_wait") {
          clock.advance(20);
          s.fakeT3.setThreadState(String(args.threadId ?? ""), { itemCount: ++pollIndex });
        }
        return next();
      });

      const okRes = await s.runChecker(brief, capRunOpts(clock, { client: clockClient, waitPollTimeoutMs: 20 }));
      expect(okRes.output).toEqual(s.approveOut);
      expect(s.fakeT3.interruptedThreads).toHaveLength(0);
    });
  });

  test("attempt 1 no_progress cap interrupts only own threadId, cleans up, journals, and succeeds on retry attempt 2", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(10_000);
      const interruptTimes: number[] = [];
      const brief = s.brief("fixd-retry-once-succeeds");
      const cid1 = s.cid("fixd-retry-once-succeeds");
      const cid2 = `${cid1}:cap-retry-2`;
      const projectsBefore = s.fakeT3.createdProjects.length;
      s.injectWaitTimeout("fixd-retry-once-succeeds");

      const clockClient = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_wait") clock.advance(Number(args.timeoutMs ?? 25));
        if (name === "t3_thread_interrupt") interruptTimes.push(clock.now());
        return next();
      });

      const recovered = await s.runChecker(brief, capRunOpts(clock, { client: clockClient, clientRequestId: cid1 }));
      expect(recovered.output).toEqual(s.approveOut);
      expect(recovered.clientRequestId).toBe(cid2);
      expect(interruptTimes).toEqual([10_060]);

      const rec1 = s.checkerRecord(cid1)!;
      const rec2 = s.checkerRecord(cid2)!;
      expect(rec1.status).toBe("capped");
      expect(rec1.capKind).toBe("no_progress");
      expect(rec1.capAttempt).toBe(1);
      expect(rec1.capElapsedMs).toBe(60);
      expect(rec1.capLimitMs).toBe(60);
      expect(rec1.interrupted).toBe(true);
      expect(rec1.cleanedUp).toBe(true);
      expect(existsSync(rec1.checkoutDir!)).toBe(false);
      expect(rec2.status).toBe("completed");
      expect(rec2.cleanedUp).toBe(true);
      expect(rec2.threadId).not.toBe(rec1.threadId);
      expect(s.fakeT3.interruptedThreads).toEqual([
        { threadId: rec1.threadId!, stop: true, reason: expect.stringMatching(/no-progress cap/u), clientRequestId: `${cid1}:interrupt` },
      ]);
      expect(s.fakeT3.interruptedThreads.some((i) => i.threadId === s.bystanderThread!.threadId)).toBe(false);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);
      expect(s.fakeT3.createdProjects.length).toBe(projectsBefore + 2);
    });
  });

  test("double cap interrupts both attempts, skips post-deadline reads, stops cleanly, and refuses attempt 3 even after unrelated stop_resumed", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(50_000);
      let attempt2Items = 1;
      const interruptTimes: number[] = [];
      const attempt2ReadTimes: number[] = [];
      const brief = s.brief("fixd-double-cap-stops");
      const cid1 = s.cid("fixd-double-cap-stops");
      const cid2 = `${cid1}:cap-retry-2`;
      const interruptsBefore = s.fakeT3.interruptedThreads.length;
      s.injectWaitTimeout("fixd-double-cap-stops", { remaining: 100, attempt1Only: false });

      const clockClient = wrapClient(s.client, (name, args, next) => {
        const rec = s.threadById(args.threadId);
        if (name === "t3_thread_wait") {
          clock.advance(Number(args.timeoutMs ?? 25));
          if (rec?.title.endsWith("-a2")) s.fakeT3.setThreadState(rec.threadId, { itemCount: ++attempt2Items });
        }
        if (name === "t3_thread_read" && rec?.title.endsWith("-a2") && interruptTimes.length < 2) {
          attempt2ReadTimes.push(clock.now());
        }
        if (name === "t3_thread_interrupt") interruptTimes.push(clock.now());
        return next();
      });

      const runawayErr = await catchError<CheckerRunawayError>(() =>
        s.runChecker(brief, capRunOpts(clock, { client: clockClient, clientRequestId: cid1, wallTimeoutMs: 120 })),
      );
      expect(runawayErr).toBeInstanceOf(CheckerRunawayError);
      expect(interruptTimes).toEqual([50_060, 50_180]);
      expect(attempt2ReadTimes.length).toBeGreaterThan(0);
      expect(attempt2ReadTimes.every((ts) => ts < 50_180)).toBe(true);

      const rec1 = s.checkerRecord(cid1)!;
      const rec2 = s.checkerRecord(cid2)!;
      expect(rec1.status).toBe("capped");
      expect(rec1.capKind).toBe("no_progress");
      expect(rec1.capAttempt).toBe(1);
      expect(rec1.capElapsedMs).toBe(60);
      expect(rec1.capLimitMs).toBe(60);
      expect(rec1.cleanedUp).toBe(true);
      expect(existsSync(rec1.checkoutDir!)).toBe(false);
      expect(rec2.status).toBe("capped");
      expect(rec2.capKind).toBe("wall_timeout");
      expect(rec2.capAttempt).toBe(2);
      expect(rec2.capElapsedMs).toBe(120);
      expect(rec2.capLimitMs).toBe(120);
      expect(rec2.cleanedUp).toBe(true);
      expect(existsSync(rec2.checkoutDir!)).toBe(false);
      expect(runawayErr!.role).toBe("reviewer");
      expect(runawayErr!.firstThreadId).toBe(rec1.threadId!);
      expect(runawayErr!.firstCapKind).toBe("no_progress");
      expect(runawayErr!.threadId).toBe(rec2.threadId!);
      expect(runawayErr!.capKind).toBe("wall_timeout");
      expect(s.fakeT3.interruptedThreads.slice(interruptsBefore).map((i) => ({ threadId: i.threadId, stop: i.stop }))).toEqual([
        { threadId: rec1.threadId!, stop: true },
        { threadId: rec2.threadId!, stop: true },
      ]);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);

      const launchesBeforeRecheck = s.fakeT3.launchedThreads.length;
      await expect(s.runChecker(brief, { clientRequestId: cid1 })).rejects.toThrow(CheckerRunawayError);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBeforeRecheck);

      // R2 #5: Unrelated checker's stop_resumed must NOT authorize attempt 3 on this exhausted checker.
      appendNextJournalEntry(s.run.journalPath, {
        runId: s.runId,
        type: "stop_resumed",
        stage: "review",
        transitionId: "fs-fixd-caps:stop-resumed:999",
        payload: {
          stopSeq: 999,
          stopReason: "checker_runaway",
          checkerClientRequestId: "fullsend:fs-fixd-caps:checker:reviewer:some-other-checker",
          exhaustedCycle: 0,
        },
      });
      await expect(s.runChecker(brief, { clientRequestId: cid1 })).rejects.toThrow(CheckerRunawayError);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBeforeRecheck);
    });
  });

  test("async interrupt_requested polls until terminal, cleans up project, and retries attempt 2", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(77_400);
      const brief = s.brief("fixd-async-interrupt-poll");
      const cid = s.cid("fixd-async-interrupt-poll");
      s.injectWaitTimeout("fixd-async-interrupt-poll");

      let intRequested = false;
      let confirmReadCount = 0;
      const asyncIntClient = wrapClient(s.client, (name, args, next) => {
        const thread = s.threadById(args.threadId);
        const isAttempt1 = Boolean(thread?.title.includes("fixd-async-interrupt-poll") && !thread.title.endsWith("-a2"));
        if (name === "t3_thread_wait") clock.advance(Number(args.timeoutMs ?? 25));
        if (name === "t3_thread_interrupt" && isAttempt1) {
          intRequested = true;
          s.fakeT3.setThreadState(thread!.threadId, { status: "running" });
          return Promise.resolve({ threadId: thread!.threadId, runId: thread!.runId, status: "interrupt_requested" });
        }
        if (name === "t3_thread_read" && args.view === "messages" && intRequested && isAttempt1) {
          if (++confirmReadCount === 1) return Promise.resolve(threadReply(thread!.runId));
          s.fakeT3.setThreadState(thread!.threadId, { status: "interrupted" });
        }
        return next();
      });

      const res = await s.runChecker(brief, capRunOpts(clock, { client: asyncIntClient, clientRequestId: cid }));
      expect(confirmReadCount).toBe(2);
      expect(res.clientRequestId).toBe(`${cid}:cap-retry-2`);
      expect(s.checkerRecord(cid)?.interrupted).toBe(true);
      expect(s.checkerRecord(cid)?.cleanedUp).toBe(true);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);
    });
  });

  test("repair turn crossing wall deadline triggers wall_timeout and retries attempt 2", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(78_000);
      const brief = s.brief("fixd-s1-verify-wall");
      const cid1 = s.cid("fixd-s1-verify-wall");
      s.fakeT3.injectFault("t3_thread_wait", {
        kind: "invalid_output",
        output: null,
        match: (_args, thread) => Boolean(thread?.title.includes("fixd-s1-verify-wall") && !thread.title.endsWith("-a2")),
      });

      const subClient = wrapClient(s.client, (name, args, next) => {
        const thread = s.threadById(args.threadId);
        const isAttempt1 = Boolean(thread?.title.includes("fixd-s1-verify-wall") && !thread.title.endsWith("-a2"));
        if (name === "t3_thread_wait" && isAttempt1) clock.advance(110);
        if (name === "t3_thread_send" && isAttempt1) clock.advance(10);
        return next();
      });

      const res = await s.runChecker(brief, {
        client: subClient,
        clientRequestId: cid1,
        waitPollTimeoutMs: 50,
        noProgressTimeoutMs: 120,
        wallTimeoutMs: 120,
        now: clock.now,
      });
      expect(res.clientRequestId).toBe(`${cid1}:cap-retry-2`);
      expect(s.checkerRecord(cid1)?.capKind).toBe("wall_timeout");
    });
  });
});

describe("waitWithStallDetection: deterministic wall and no-progress cap edge cases", () => {
  test("rejects late output at/after wall deadline and enforces wallTimeoutMs on hung RPC via local timer", async () => {
    const lateClock = createVirtualClock(70_000);
    const lateErr = await catchError<CheckerCapExceededError>(() =>
      waitWithStallDetection(
        { async callTool() { lateClock.advance(120); return completedWait("t-late", "r-late", { ok: 1 }); } },
        { threadId: "t-late", pollCapMs: 120, wallTimeoutMs: 120, now: lateClock.now },
      ),
    );
    expect(lateErr).toBeInstanceOf(CheckerCapExceededError);
    expect(lateErr!.capKind).toBe("wall_timeout");

    // S1b (T-e534d6f0): Local timer enforces wallTimeoutMs at exact 40ms on hung RPC.
    const hungClock = createVirtualClock(75_000);
    const scheduledWallDelays: number[] = [];
    const hungErr = await catchError<CheckerCapExceededError>(() =>
      waitWithStallDetection(
        { callTool: () => new Promise(() => {}) },
        {
          threadId: "t-hung",
          pollCapMs: 5_000,
          wallTimeoutMs: 40,
          now: hungClock.now,
          scheduleTimer: (cb, delayMs) => {
            scheduledWallDelays.push(delayMs);
            queueMicrotask(() => { hungClock.advance(delayMs); cb(); });
            return () => {};
          },
        },
      ),
    );
    expect(scheduledWallDelays).toEqual([40]);
    expect(hungErr).toBeInstanceOf(CheckerCapExceededError);
    expect(hungErr!.capKind).toBe("wall_timeout");
    expect(hungErr!.capMs).toBe(40);
    expect(hungErr!.elapsedMs).toBe(40);
  });

  test("samples progress on local no_progress timer, backoff expiry, and straddling stale reads", async () => {
    // S1c (R2 #1): Local no_progress timer samples t3_thread_read within wall budget and resets progress.
    const sampleClock = createVirtualClock(76_000);
    const sampledDelays: number[] = [];
    const sampleMock = createWaitMockClient({
      wait(n) {
        if (n === 1) { sampleClock.advance(30); return { timedOut: true, runId: "r-prog", status: "running" }; }
        if (n === 2) return new Promise(() => {});
        return completedWait("t-prog", "r-prog", { ok: true });
      },
      read: () => threadReply("r-prog", { itemCount: sampleMock.counts.wait === 1 ? 1 : 2 }),
    });
    const sampleRes = await waitWithStallDetection(sampleMock.client, {
      threadId: "t-prog",
      pollCapMs: 30,
      pollBackoffMs: 0,
      noProgressTimeoutMs: 60,
      wallTimeoutMs: 200,
      now: sampleClock.now,
      scheduleTimer: (cb, delayMs) => {
        sampledDelays.push(delayMs);
        if (sampleMock.counts.wait === 2 && delayMs === 30) queueMicrotask(() => { sampleClock.advance(delayMs); cb(); });
        return () => {};
      },
    });
    expect(sampleRes.output).toEqual({ ok: true });
    expect(sampleMock.counts.wait).toBe(3);
    expect(sampledDelays).toEqual([30, 170, 30, 140, 60]);

    // S1c-backoff (R3 #1): Item added during final polling backoff is sampled before declaring no_progress.
    const backoffClock = createVirtualClock(76_500);
    let backoffItemCount = 1;
    const backoffMock = createWaitMockClient({
      wait(n) {
        if (n === 1) { backoffClock.advance(30); return { timedOut: true, runId: "r-bo", status: "running" }; }
        return completedWait("t-bo", "r-bo", { ok: "backoff" });
      },
      read: () => threadReply("r-bo", { itemCount: backoffItemCount }),
    });
    const backoffRes = await waitWithStallDetection(backoffMock.client, {
      threadId: "t-bo",
      pollCapMs: 30,
      pollBackoffMs: 30,
      noProgressTimeoutMs: 60,
      wallTimeoutMs: 200,
      now: backoffClock.now,
      sleep: async (ms) => { backoffClock.advance(ms); backoffItemCount = 2; },
    });
    expect(backoffRes.output).toEqual({ ok: "backoff" });
    expect(backoffMock.counts.read).toBe(2);
    expect(backoffMock.counts.wait).toBe(2);

    // S1c-straddle (R4 #1): Read started before deadline returning stale count after it takes fresh follow-up sample.
    const straddleClock = createVirtualClock(76_800);
    const straddleMock = createWaitMockClient({
      wait(n) {
        if (n === 1) { straddleClock.advance(55); return { timedOut: true, runId: "r-str", status: "running" }; }
        return completedWait("t-str", "r-str", { ok: "straddle" });
      },
      read(n) {
        if (n === 1) { straddleClock.advance(10); return threadReply("r-str", { itemCount: 1 }); }
        return threadReply("r-str", { itemCount: 2 });
      },
    });
    const straddleRes = await waitWithStallDetection(straddleMock.client, {
      threadId: "t-str",
      pollCapMs: 55,
      pollBackoffMs: 0,
      noProgressTimeoutMs: 60,
      wallTimeoutMs: 200,
      initialLastItemCount: 1,
      now: straddleClock.now,
    });
    expect(straddleRes.output).toEqual({ ok: "straddle" });
    expect(straddleMock.counts.read).toBe(2);
    expect(straddleMock.counts.wait).toBe(2);
  });

  test("grants one output fetch on completed deadline sample, caps if still missing, and retries transient 502 reads", async () => {
    // S1c-completed-at-deadline (R5 #1)
    const compClock = createVirtualClock(76_900);
    const compMock = createWaitMockClient({
      wait(n) {
        if (n === 1) { compClock.advance(60); return { timedOut: true, runId: "r-comp", status: "running" }; }
        return completedWait("t-comp", "r-comp", { ok: "completed-fetch" });
      },
      read: () => threadReply("r-comp", { status: "completed", activeRunId: null, itemCount: 1 }),
    });
    const compRes = await waitWithStallDetection(compMock.client, {
      threadId: "t-comp", pollCapMs: 60, pollBackoffMs: 0, noProgressTimeoutMs: 60, wallTimeoutMs: 200, initialLastItemCount: 1, now: compClock.now,
    });
    expect(compRes.output).toEqual({ ok: "completed-fetch" });
    expect(compMock.counts.wait).toBe(2);

    // If that single output fetch still times out without output, no_progress fires with 0 extra reads.
    const missClock = createVirtualClock(76_950);
    const missMock = createWaitMockClient({
      wait(n) { if (n === 1) missClock.advance(60); return { timedOut: true, runId: "r-comp-miss", status: "completed" }; },
      read: () => threadReply("r-comp-miss", { status: "completed", activeRunId: null, itemCount: 1 }),
    });
    const missingErr = await catchError<CheckerCapExceededError>(() =>
      waitWithStallDetection(missMock.client, {
        threadId: "t-comp-miss", pollCapMs: 60, pollBackoffMs: 0, noProgressTimeoutMs: 60, wallTimeoutMs: 200, initialLastItemCount: 1, now: missClock.now,
      }),
    );
    expect(missMock.counts.wait).toBe(2);
    expect(missMock.counts.read).toBe(1);
    expect(missingErr).toBeInstanceOf(CheckerCapExceededError);
    expect(missingErr!.capKind).toBe("no_progress");

    // R11 #3: Transient HTTP 502 on deadline activity read retries within remaining wall budget.
    const flakyClock = createVirtualClock(77_000);
    const flakyMock = createWaitMockClient({
      wait(n) {
        if (n === 1) { flakyClock.advance(60); return { timedOut: true, runId: "r-flaky", status: "running" }; }
        return completedWait("t-flaky", "r-flaky", { ok: "recovered-read" });
      },
      read(n) {
        if (n === 1) throw new Error("HTTP 502 transient read outage");
        return threadReply("r-flaky", { itemCount: 2 });
      },
    });
    const flakyRes = await waitWithStallDetection(flakyMock.client, {
      threadId: "t-flaky", pollCapMs: 60, pollBackoffMs: 10, noProgressTimeoutMs: 60, wallTimeoutMs: 200, initialLastItemCount: 1, now: flakyClock.now, sleep: flakyClock.sleep,
    });
    expect(flakyRes.output).toEqual({ ok: "recovered-read" });
    expect(flakyMock.counts.read).toBe(2);
    expect(flakyMock.counts.wait).toBe(2);
  });

  test("wall deadline beats stalled_on_approval, pre-first-poll items advance progress, and overdue resumed thread with itemCount=1 caps immediately", async () => {
    const stallClock = createVirtualClock(77_000);
    const stallMock = createWaitMockClient({
      wait() { stallClock.advance(100); return { timedOut: true, runId: "r-w", status: "running" }; },
      read() { stallClock.advance(20); return threadReply("r-w", { status: "waiting", pendingRequestCount: 1 }); },
    });
    const stallAtWallErr = await catchError<CheckerCapExceededError>(() =>
      waitWithStallDetection(stallMock.client, { threadId: "t-w", pollCapMs: 100, wallTimeoutMs: 120, now: stallClock.now }),
    );
    expect(stallAtWallErr).toBeInstanceOf(CheckerCapExceededError);
    expect(stallAtWallErr!.capKind).toBe("wall_timeout");

    // Sol #1: Items emitted before first poll (> 1) advance lastProgressAt.
    const fpClock = createVirtualClock(89_000);
    const fpMock = createWaitMockClient({
      wait(n) {
        if (n === 1) { fpClock.advance(15); return { timedOut: true, runId: "r-fp", status: "running" }; }
        if (n === 2) { fpClock.advance(50); return { timedOut: true, runId: "r-fp", status: "running" }; }
        return completedWait("t-fp", "r-fp", { ok: "first-poll-progress" });
      },
      read: () => threadReply("r-fp", { itemCount: 2 }),
    });
    const fpRes = await waitWithStallDetection(fpMock.client, {
      threadId: "t-fp", pollCapMs: 50, pollBackoffMs: 0, noProgressTimeoutMs: 60, wallTimeoutMs: 200, now: fpClock.now,
    });
    expect(fpRes.output).toEqual({ ok: "first-poll-progress" });
    expect(fpMock.counts.wait).toBe(3);

    // Overdue resumed checker with no saved itemCount and itemCount===1 caps immediately with 0 wait calls.
    const overdueMock = createWaitMockClient({
      wait: () => completedWait("t-overdue", "r-ov", { ok: "bad" }),
      read: () => threadReply("r-ov", { itemCount: 1 }),
    });
    const overdueErr = await catchError<CheckerCapExceededError>(() =>
      waitWithStallDetection(overdueMock.client, {
        threadId: "t-overdue", pollCapMs: 50, noProgressTimeoutMs: 60, wallTimeoutMs: 200,
        initialWaitStartMs: 89_000, initialLastProgressAtMs: 89_000, now: () => 89_070,
      }),
    );
    expect(overdueMock.counts.wait).toBe(0);
    expect(overdueErr).toBeInstanceOf(CheckerCapExceededError);
    expect(overdueErr!.capKind).toBe("no_progress");
  });
});

describe("Fix D uncertain cleanup recovery (CheckerCapCleanupError)", () => {
  test("unwritable journal during cap recovery stops with checker_cleanup_uncertain without force-deleting", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(77_100);
      const brief = s.brief("fixd-general-journal-fail-cap");
      const cid = s.cid("fixd-general-journal-fail-cap");
      s.injectWaitTimeout("fixd-general-journal-fail-cap", { attempt1Only: false });

      let madeJournalReadOnly = false;
      const callsBefore = s.fakeT3.calls.length;
      const jFailClient = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_wait") {
          clock.advance(Number(args.timeoutMs ?? 25));
          if (!madeJournalReadOnly && clock.now() >= 77_160) {
            madeJournalReadOnly = true;
            chmodSync(s.run.journalPath, 0o400);
          }
        }
        return next();
      });

      let jFailErr: unknown;
      try {
        jFailErr = await catchError(() => s.runChecker(brief, capRunOpts(clock, { client: jFailClient, clientRequestId: cid })));
      } finally {
        chmodSync(s.run.journalPath, 0o600);
      }

      expect(jFailErr).toBeInstanceOf(CheckerCapCleanupError);
      expect((jFailErr as CheckerCapCleanupError).stopReason).toBe("checker_cleanup_uncertain");
      const rec = s.checkerRecord(cid)!;
      expect(s.calls("t3_project_delete", callsBefore).filter((c) => c.args.projectId === rec.projectId)).toEqual([]);
      expect(s.fakeT3.projects.has(rec.projectId!)).toBe(true);
      expect(existsSync(rec.checkoutDir!)).toBe(true);

      await s.client.callTool("t3_project_delete", { projectId: rec.projectId!, force: true });
      rmSync(rec.checkoutDir!, { recursive: true, force: true });
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);
    });
  });

  test("archived bystander thread blocking delete keeps checkout until project absence is confirmed on resume", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(77_200);
      const brief = s.brief("fixd-general-uncertain-cleanup");
      const cid = s.cid("fixd-general-uncertain-cleanup");
      const failFirstLaunchClient = wrapClient(
        s.client,
        (name, _args, next, hooks) => {
          if (name === "t3_thread_launch") {
            hooks?.onBeforeForward?.();
            return Promise.reject(new Error("network error before reaching T3"));
          }
          return next();
        },
        { supportsBeforeForwardHook: true },
      );

      const capOpts = { clientRequestId: cid, noProgressTimeoutMs: 60, wallTimeoutMs: 60, now: clock.now };
      await expect(s.runChecker(brief, { ...capOpts, client: failFirstLaunchClient })).rejects.toThrow(
        /network error before reaching T3/u,
      );

      const pre = s.checkerRecord(cid)!;
      const projId = pre.projectId!;
      const sentinel = join(pre.checkoutDir!, "keep-intact.txt");
      writeFileSync(sentinel, "preserve-me\n", "utf8");
      const archived = await s.client.callTool<{ threadId: string }>("t3_thread_launch", {
        projectId: projId,
        title: "archived-bystander-thread",
        modelSelection: s.lock.roles.reviewer,
        runtimeMode: "auto",
        workspaceStrategy: { type: "root" },
        clientRequestId: "unc-archived-bystander-cid",
        message: "bystander",
      });
      s.fakeT3.setThreadState(archived.threadId, { archived: true });

      const callsBeforeUnc = s.fakeT3.calls.length;
      clock.advance(80);
      const uncErr1 = await catchError<CheckerCapCleanupError>(() => s.runChecker(brief, capOpts));
      expect(uncErr1).toBeInstanceOf(CheckerCapCleanupError);
      expect(uncErr1!.stopReason).toBe("checker_cleanup_uncertain");
      expect(
        s.calls("t3_project_delete", callsBeforeUnc).filter((c) => c.args.projectId === projId && c.args.force === true),
      ).toEqual([]);
      expect(s.fakeT3.projects.has(projId)).toBe(true);
      expect(existsSync(sentinel)).toBe(true);
      expect(s.checkerRecord(cid)?.projectPreserved).toBe(true);

      // Resume while project still exists stops again without deleting and keeps checkout.
      const callsBeforeResume = s.fakeT3.calls.length;
      await expect(s.runChecker(brief, capOpts)).rejects.toThrow(CheckerCapCleanupError);
      expect(s.calls("t3_project_delete", callsBeforeResume).filter((c) => c.args.projectId === projId)).toEqual([]);
      expect(s.fakeT3.projects.has(projId)).toBe(true);
      expect(existsSync(sentinel)).toBe(true);

      // Once project is gone from T3, resume confirms absence, removes checkout, and completes attempt 2.
      await s.client.callTool("t3_project_delete", { projectId: projId, force: true });
      const resumed = await s.runChecker(brief, capOpts);
      expect(resumed.clientRequestId).toBe(`${cid}:cap-retry-2`);
      expect(resumed.output).toEqual(s.approveOut);
      expect(existsSync(pre.checkoutDir!)).toBe(false);
      expect(s.checkerRecord(cid)?.cleanedUp).toBe(true);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);
    });
  });

  test("crash after interrupt ack persists pre-interrupt cap record and waits for t3_project_list absence before attempt 2", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(80_000);
      const brief = s.brief("fixd-s2-crash-after-interrupt");
      const cid1 = s.cid("fixd-s2-crash-after-interrupt");
      const cid2 = `${cid1}:cap-retry-2`;
      s.injectWaitTimeout("fixd-s2-crash-after-interrupt", { remaining: 20 });

      const launchesBefore = s.fakeT3.launchedThreads.length;
      let crashedOnInterrupt = false;
      let sawPreInterruptCappedOnDisk = false;
      const crashClient = wrapClient(s.client, async (name, args, next) => {
        if (name === "t3_thread_wait") clock.advance(Number(args.timeoutMs ?? 25));
        if (name === "t3_thread_interrupt" && !crashedOnInterrupt) {
          const beforeForward = s.checkerRecord(cid1);
          sawPreInterruptCappedOnDisk =
            beforeForward?.status === "capped" && beforeForward.interrupted === false && beforeForward.cleanedUp === false;
        }
        const res = await next();
        if (name === "t3_thread_interrupt" && !crashedOnInterrupt) {
          crashedOnInterrupt = true;
          throw new TokenExpiredError("simulated lost interrupt reply");
        }
        return res;
      });

      const baseOpts = capRunOpts(clock, { clientRequestId: cid1 });
      const s2Err = await catchError<CheckerCapCleanupError>(() => s.runChecker(brief, { ...baseOpts, client: crashClient }));
      expect(s2Err).toBeInstanceOf(CheckerCapCleanupError);
      expect(s2Err!.stopReason).toBe("checker_cleanup_uncertain");
      expect(sawPreInterruptCappedOnDisk).toBe(true);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBefore + 1);

      const mid = s.checkerRecord(cid1)!;
      expect(mid.status).toBe("capped");
      expect(mid.interrupted).toBe(false);
      expect(mid.cleanedUp).toBe(false);
      expect(mid.projectPreserved).toBe(true);
      expect(existsSync(mid.checkoutDir!)).toBe(true);
      expect(s.fakeT3.projects.size).toBe(2);

      const callsBeforeStill = s.fakeT3.calls.length;
      const stillErr = await catchError<CheckerCapCleanupError>(() => s.runChecker(brief, baseOpts));
      expect(stillErr).toBeInstanceOf(CheckerCapCleanupError);
      expect(stillErr!.stopReason).toBe("checker_cleanup_uncertain");
      expect(s.calls("t3_project_delete", callsBeforeStill).filter((c) => c.args.projectId === mid.projectId)).toEqual([]);
      expect(s.calls("t3_thread_interrupt", callsBeforeStill)).toEqual([]);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBefore + 1);
      expect(existsSync(mid.checkoutDir!)).toBe(true);
      expect(s.fakeT3.projects.has(mid.projectId!)).toBe(true);

      const held = await s.resumeThroughHeldProjectList(brief, mid.projectId!, mid.checkoutDir!, cid1, baseOpts);
      expect(held.whileHeld.checkoutExists).toBe(true);
      expect(held.whileHeld.cleanedUp).toBe(false);
      expect(held.whileHeld.launches).toBe(launchesBefore + 1);
      expect(held.capturedAtRelease).toEqual({ checkoutExists: true, cleanedUp: false, launches: launchesBefore + 1 });
      expect(held.resumed.clientRequestId).toBe(cid2);
      expect(held.resumed.output).toEqual(s.approveOut);
      expect(existsSync(mid.checkoutDir!)).toBe(false);
      const after = s.checkerRecord(cid1)!;
      expect(after.status).toBe("capped");
      expect(after.cleanedUp).toBe(true);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);
    });
  });

  test("transient project delete failure during cap cleanup records cleanupDeferredError and waits for confirmed absence", async () => {
    await withCheckerScenario(FIX_D_OPTS, async (s) => {
      const clock = createVirtualClock(90_000);
      const brief = s.brief("fixd-s5-deferred-cap-cleanup");
      const cid1 = s.cid("fixd-s5-deferred-cap-cleanup");
      const cid2 = `${cid1}:cap-retry-2`;
      s.injectWaitTimeout("fixd-s5-deferred-cap-cleanup", { remaining: 20 });

      const launchesBefore = s.fakeT3.launchedThreads.length;
      let failedFirstDelete = false;
      const flakyDeleteClient = wrapClient(s.client, (name, args, next) => {
        if (name === "t3_thread_wait") clock.advance(Number(args.timeoutMs ?? 25));
        if (name === "t3_project_delete" && !failedFirstDelete) {
          failedFirstDelete = true;
          return Promise.reject(new Error("transient project delete failure"));
        }
        return next();
      });

      const s5Err = await catchError<CheckerCapCleanupError>(() =>
        s.runChecker(brief, capRunOpts(clock, { client: flakyDeleteClient, clientRequestId: cid1 })),
      );
      expect(s5Err).toBeInstanceOf(CheckerCapCleanupError);
      expect(s5Err!.stopReason).toBe("checker_cleanup_uncertain");
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBefore + 1);
      expect(s.fakeT3.projects.size).toBe(2);

      const mid = s.checkerRecord(cid1)!;
      expect(mid.status).toBe("capped");
      expect(mid.capKind).toBe("no_progress");
      expect(mid.capAttempt).toBe(1);
      expect(mid.capElapsedMs).toBe(60);
      expect(mid.capLimitMs).toBe(60);
      expect(mid.cleanedUp).toBe(false);
      expect(mid.projectPreserved).toBe(true);
      expect(mid.cleanupDeferredError).toBe("transient project delete failure");
      expect(existsSync(mid.checkoutDir!)).toBe(true);

      const callsBeforeStill = s.fakeT3.calls.length;
      const stillErr = await catchError<CheckerCapCleanupError>(() => s.runChecker(brief, { clientRequestId: cid1 }));
      expect(stillErr).toBeInstanceOf(CheckerCapCleanupError);
      expect(stillErr!.stopReason).toBe("checker_cleanup_uncertain");
      expect(s.calls("t3_project_delete", callsBeforeStill).filter((c) => c.args.projectId === mid.projectId)).toEqual([]);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBefore + 1);
      expect(existsSync(mid.checkoutDir!)).toBe(true);

      const held = await s.resumeThroughHeldProjectList(brief, mid.projectId!, mid.checkoutDir!, cid1);
      expect(held.whileHeld.checkoutExists).toBe(true);
      expect(held.whileHeld.cleanedUp).toBe(false);
      expect(held.whileHeld.launches).toBe(launchesBefore + 1);
      expect(held.capturedAtRelease).toEqual({ checkoutExists: true, cleanedUp: false, launches: launchesBefore + 1 });
      expect(held.resumed.clientRequestId).toBe(cid2);
      expect(held.resumed.output).toEqual(s.approveOut);
      expect(existsSync(mid.checkoutDir!)).toBe(false);
      expect([...s.fakeT3.projects.keys()]).toEqual([s.bystanderProj!.id]);
      const after = s.checkerRecord(cid1)!;
      expect(after.cleanedUp).toBe(true);
      expect(after.cleanupDeferredError).toBeUndefined();
    });
  });
});

describe("R-P20: a brief over T3's message limit is sent whole through the checkout, never inline or truncated", () => {
  test("an integrity judge with 122 flags over 120,000 characters launches and reads every flag, in order, from the checkout", async () => {
    await withCheckerScenario({ prefix: "tstack-rp20-oversized-brief-", runId: "fs-checker-rp20", repoName: "builder-repo" }, async (s) => {
      const flagIds = Array.from({ length: 122 }, (_, i) => `T-${i.toString(16).padStart(8, "0")}`);
      const flags = flagIds.map(
        (id) => `${id} tests/import.test.ts:12  [test code removed or changed]\n  - ${"assertion context ".repeat(60).trim()}`,
      );
      const brief = s.brief("integrity-rp20-oversized", {
        role: "integrity_judge",
        findingContext: `Test-integrity scan flags:\n${flags.join("\n\n")}\n\nEarlier rulings: none`,
      });
      const briefText = readFileSync(brief.briefPath, "utf8");
      expect(briefText.length).toBeGreaterThan(120_000);

      let attachment: string | undefined;
      let statusInCheckout: string | undefined;
      let headInCheckout: string | undefined;
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "on_call",
        handler(args) {
          const checkout = s.fakeT3.projects.get(String(args.projectId))!.workspaceRoot!;
          const named = /`([^`]+)` under the root of this workspace/u.exec(String(args.message ?? ""));
          attachment = readFileSync(join(checkout, named![1]!), "utf8");
          statusInCheckout = runGit(["-C", checkout, "status", "--porcelain", "--ignored"]);
          headInCheckout = runGit(["-C", checkout, "rev-parse", "HEAD"]);
          const judged = [...attachment.matchAll(/^(T-[0-9a-f]{8}) /gmu)].map((m) => m[1]!);
          s.fakeT3.setDefaultOutput({
            verdict: "PASS",
            rulings: judged.map((id) => ({ flag_id: id, ruling: "KEEP", rule: "R7", category: "new-test", reason: "ok", alternative: null })),
            claim_rulings: [],
          });
        },
      });

      const res = await s.runChecker(brief, {
        role: "integrity_judge",
        outputSchemaOverride: getIntegrityJudgeOutputSchema({ expectedFlagIds: flagIds, includeClaimRulings: true }),
        validateOutputOverride: (raw) => validateIntegrityJudgeOutput(raw, { expectedFlagIds: flagIds }),
      });

      const message = String(s.calls("t3_thread_launch")[0]!.args.message ?? "");
      expect(message.length).toBeLessThanOrEqual(T3_MESSAGE_MAX_CHARS);
      expect(message).toContain(`\`${OVERSIZED_BRIEF_PATH}\` under the root of this workspace (sha256 \`${brief.briefSha256}\`)`);
      expect(attachment).toBe(briefText);
      const scanSection = attachment!.slice(
        attachment!.indexOf("Test-integrity scan flags:\n") + "Test-integrity scan flags:\n".length,
        attachment!.indexOf("\n\nEarlier rulings: none"),
      );
      expect(scanSection).toBe(flags.join("\n\n"));
      expect(res.output.rulings.map((r) => r.flag_id)).toEqual(flagIds);
      expect(OVERSIZED_BRIEF_PATH.startsWith(".git/")).toBe(true);
      expect(headInCheckout).toBe(s.headSha);
      expect(statusInCheckout).toBe("");
    });
  });
});
