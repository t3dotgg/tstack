import { describe, expect, test } from "bun:test";
import {  existsSync, readFileSync,  } from "node:fs";
import { join } from "node:path";
import {   OVERSIZED_BRIEF_PATH, T3_MESSAGE_MAX_CHARS } from "./checker.ts";
import { getIntegrityJudgeOutputSchema, validateIntegrityJudgeOutput } from "./schemas.ts";
import {   waitWithStallDetection } from "./t3.ts";
import {
  capRunOpts,
  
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
});

describe("waitWithStallDetection: deterministic wall and no-progress cap edge cases", () => {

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
});

describe("Fix D uncertain cleanup recovery (CheckerCapCleanupError)", () => {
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
