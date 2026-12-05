import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {  join } from "node:path";
import {
  isRecord,
  omitUndefined,
  readBool,
  readEnum,
  readInt,
  readNonEmpty,
  readStringArray,
  readTrimmed,
} from "./codec.ts";
import {
  appendJournalEvent,
  
  JOURNAL_SCHEMA_VERSION,
  
  
  
  replayJournal,
} from "./journal.ts";

describe("Step 2: codec, typed journal events, and split reducer", () => {
  test("codec readers and omitUndefined preserve falsy values", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord({ name: "  demo  ", count: 0, flag: false, mode: "a", note: null, tags: ["x"] })).toBe(true);
    expect(isRecord({ a: 1, b: 2 })).toBe(true);
    expect(isRecord({ index: 1, status: "ok" })).toBe(true);
    expect(isRecord({ ok: 1 })).toBe(true);
    expect(readNonEmpty("")).toBeUndefined();
    expect(readTrimmed("  hi  ")).toBe("hi");
    expect(readInt(2.5)).toBeUndefined();
    expect(readBool(false)).toBe(false);
    expect(readEnum("x", ["x", "y"] as const)).toBe("x");
    expect(readStringArray(["a", "b"])).toEqual(["a", "b"]);
    expect(readStringArray(["a", 1])).toBeUndefined();

    const cleaned = omitUndefined({
      zero: 0,
      no: false,
      empty: "",
      nil: null,
      drop: undefined,
    });
    expect(cleaned).toEqual({ zero: 0, no: false, empty: "", nil: null });
    expect("drop" in cleaned).toBe(false);

    // Own JSON `__proto__` keys must be preserved as own data properties (not dropped via prototype setter).
    const protoInput = JSON.parse('{"__proto__": 7, "ok": 1}') as Record<string, unknown>;
    expect(isRecord(protoInput)).toBe(true);
    const protoCleaned = omitUndefined(protoInput);
    expect(Object.prototype.hasOwnProperty.call(protoCleaned, "__proto__")).toBe(true);
    expect(protoCleaned["__proto__"]).toBe(7);
  });

  test("checker reducer edge-case sequences match exact v2 semantics", () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-step2-checker-edges-"));
    try {
      const baseRun = (name: string) => {
        const jp = join(dir, `${name}.jsonl`);
        const runId = `fs-${name}`;
        appendJournalEvent(jp, {
          runId,
          type: "run_created",
          stage: "intake",
          transitionId: `${runId}:init`,
          payload: {
            schemaVersion: JOURNAL_SCHEMA_VERSION,
            pipelineMode: "full",
            repoRoot: "/tmp/repo",
            repoSlug: "BrettHamlin/tstack",
            baseSha: "a".repeat(40),
            requestPath: "/tmp/req.txt",
            requestSha256: "b".repeat(64),
            requestBytesLength: 4,
          },
        });
        return { jp, runId };
      };

      // 1. checker_capped followed by checker_progress keeps status "capped" and clears cap/interrupt fields.
      {
        const { jp, runId } = baseRun("cap-progress");
        const cid = `fullsend:${runId}:checker:reviewer:b1`;
        appendJournalEvent(jp, {
          runId,
          type: "checker_capped",
          stage: "checker",
          transitionId: cid,
          payload: {
            role: "reviewer",
            briefId: "b1",
            briefSha256: "c".repeat(64),
            commitSha: "d".repeat(40),
            clientRequestId: cid,
            capKind: "wall_timeout",
            attempt: 1,
            elapsedMs: 60_000,
            capMs: 60_000,
            interrupted: true,
          },
        });
        appendJournalEvent(jp, {
          runId,
          type: "checker_progress",
          stage: "checker",
          transitionId: cid,
          payload: { clientRequestId: cid, lastProgressAtMs: 5_000, lastItemCount: 2 },
        });
        const rec = replayJournal(jp).state.checkers[cid]!;
        expect(rec.status).toBe("capped");
        expect(rec.capKind).toBeUndefined();
        expect(rec.capAttempt).toBeUndefined();
        expect(rec.capElapsedMs).toBeUndefined();
        expect(rec.capLimitMs).toBeUndefined();
        expect(rec.interrupted).toBeUndefined();
        expect(rec.interruptError).toBeUndefined();
        expect(rec.lastItemCount).toBe(2);
      }

      // 2. repair_requested(repairDispatched: false) followed by repair_requested(repairRunId: "") replays repairDispatched: true.
      {
        const { jp, runId } = baseRun("repair-empty-runid");
        const cid = `fullsend:${runId}:checker:reviewer:b2`;
        appendJournalEvent(jp, {
          runId,
          type: "checker_no_output_repair_requested",
          stage: "checker",
          transitionId: cid,
          payload: { clientRequestId: cid, repairDispatched: false },
        });
        appendJournalEvent(jp, {
          runId,
          type: "checker_no_output_repair_requested",
          stage: "checker",
          transitionId: cid,
          payload: { clientRequestId: cid, repairRunId: "" },
        });
        const rec = replayJournal(jp).state.checkers[cid]!;
        expect(rec.repairDispatched).toBe(true);
        expect(rec.repairRunId).toBeUndefined();
      }

      // 3. checker_completed without payload.output preserves own `output` property with value `undefined`.
      {
        const { jp, runId } = baseRun("completed-no-output");
        const cid = `fullsend:${runId}:checker:reviewer:b3`;
        const entry = {
          seq: 2,
          ts: new Date().toISOString(),
          runId,
          type: "checker_completed",
          stage: "checker",
          transitionId: cid,
          payload: { clientRequestId: cid },
        };
        writeFileSync(jp, `${readFileSync(jp, "utf8")}${JSON.stringify(entry)}\n`, "utf8");
        const rec = replayJournal(jp).state.checkers[cid]!;
        expect(rec.status).toBe("completed");
        expect(Object.prototype.hasOwnProperty.call(rec, "output")).toBe(true);
        expect(rec.output).toBeUndefined();
      }

      // 4. checker_cleanup_deferred(error: "") followed by checker_progress / repair / terminal drops empty cleanupDeferredError.
      for (const followType of ["checker_progress", "checker_no_output_repair_requested", "checker_failed"] as const) {
        const { jp, runId } = baseRun(`defer-empty-${followType}`);
        const cid = `fullsend:${runId}:checker:reviewer:b4`;
        appendJournalEvent(jp, {
          runId,
          type: "checker_cleanup_deferred",
          stage: "checker",
          transitionId: cid,
          payload: { clientRequestId: cid, error: "" },
        });
        if (followType === "checker_failed") {
          appendJournalEvent(jp, {
            runId,
            type: "checker_failed",
            stage: "checker",
            transitionId: cid,
            payload: { clientRequestId: cid, error: "boom" },
          });
        } else {
          appendJournalEvent(jp, {
            runId,
            type: followType,
            stage: "checker",
            transitionId: cid,
            payload: { clientRequestId: cid },
          });
        }
        const rec = replayJournal(jp).state.checkers[cid]!;
        expect(Object.prototype.hasOwnProperty.call(rec, "cleanupDeferredError")).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
