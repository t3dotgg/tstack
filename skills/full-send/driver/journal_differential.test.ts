import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  JOURNAL_EVENT_TYPES,
  JOURNAL_SCHEMA_VERSION,
  type JournalEventType,
  type NewJournalEntryInput,
  parseJournalFile,
  replayJournal,
} from "./journal.ts";
import { JOURNAL_REDUCERS } from "./journal_reducers/index.ts";

const UNDEFINED_SENTINEL = "__UNDEFINED__";

function serializeWithOwnUndefined(value: unknown): unknown {
  if (value === undefined) return UNDEFINED_SENTINEL;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(serializeWithOwnUndefined);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    Object.defineProperty(out, key, {
      value: serializeWithOwnUndefined((value as Record<string, unknown>)[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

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

  test("JOURNAL_REDUCERS covers every JournalEventType exhaustively and replays all 52 event types cleanly at every prefix 1..N", () => {
    expect(Object.keys(JOURNAL_REDUCERS).sort()).toEqual([...JOURNAL_EVENT_TYPES].sort());

    const dir = mkdtempSync(join(tmpdir(), "fs-step2-all52-"));
    try {
      const jp = join(dir, "journal.jsonl");
      const runId = "fs-step2-all52";
      const baseSha = "a".repeat(40);
      const head1 = "b".repeat(40);
      const head2 = "c".repeat(40);
      const mergeSha = "d".repeat(40);
      const reqSha = "e".repeat(64);
      const briefSha = "f".repeat(64);
      const cid1 = `fullsend:${runId}:checker:reviewer:b1`;
      const cid2 = `fullsend:${runId}:checker:reviewer:b2`;
      const cid3 = `fullsend:${runId}:checker:arbiter:a1`;
      const modelSelection = { provider: "codex", model: "gpt-6.2-sol" } as const;

      const finding = {
        id: "F1",
        severity: "blocker" as const,
        category: "edge-case",
        file: "src/app.ts",
        line: 12,
        summary: "Missing bounds check.",
        claim_challenged: null,
      };
      const precedent = {
        kind: "codebase" as const,
        reference: "src/other.ts:10",
        behavior: "clamps negative offsets",
      };
      const writerSummaryA = {
        role: "key_writer_a" as const,
        family: "openai",
        provider: "codex",
        model: "gpt-6.2-sol",
        briefId: "kw-a",
        briefSha256: briefSha,
        status: "contract" as const,
        oracleCommand: "bun oracle-a.ts",
        rules: ["R1"],
        reason: "deterministic contract",
      };
      const writerSummaryB = {
        ...writerSummaryA,
        role: "key_writer_b" as const,
        family: "google",
        provider: "antigravity",
        model: "gemini-4-neon",
        briefId: "kw-b",
        oracleCommand: "bun oracle-b.ts",
      };
      const lockedSpec = {
        gradeMode: "oracle-grade" as const,
        entryPoint: {
          kind: "command" as const,
          name: "demo-cli",
          signature: "demo-cli <stdin>",
          input_schema: "{\"x\": \"number\"}",
          output_schema: "{\"y\": \"number\"}",
        },
        rules: ["R1"],
        publicFixtures: [{ layer: "core", rule: "R1", input: { x: 1 } }],
      };

      let stepSec = 0;
      const append = <T extends JournalEventType>(
        journalPath: string,
        entry: Omit<NewJournalEntryInput<T>, "ts">,
      ) => {
        stepSec += 1;
        return appendJournalEvent(journalPath, {
          ...entry,
          ts: `2026-12-05T00:00:${String(stepSec).padStart(2, "0")}.000Z`,
        });
      };
      // 1-8: core + transitions + tokens
      append(jp, {
        runId,
        type: "run_created",
        stage: "intake",
        transitionId: `${runId}:init`,
        payload: {
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          pipelineMode: "full",
          repoRoot: "/tmp/repo",
          repoSlug: "BrettHamlin/tstack",
          baseSha,
          baseBranch: "main",
          proofCommands: ["bun test"],
          // Journals written before the CLI grade overrides were removed carry gradeConfig; replay ignores it.
          ...({ gradeConfig: { mode: "oracle-grade", runnerCommand: "bun run grade" } } as Record<string, unknown>),
          sweepConfig: { dir: "sweeps", newCmd: "bun run sweep" },
          projectId: "proj-1",
          lockPath: "/tmp/lock.json",
          mcpUrl: "http://127.0.0.1:4321/mcp",
          requestPath: "/tmp/request.txt",
          requestSha256: reqSha,
          requestBytesLength: 16,
        },
      });
      append(jp, {
        runId,
        type: "worker_started",
        stage: "intake",
        transitionId: `${runId}:worker:1`,
        payload: { pid: 12345 },
      });
      append(jp, {
        runId,
        type: "transition_started",
        stage: "issue",
        transitionId: `${runId}:issue:1`,
        payload: { attempt: 1, clientRequestId: `fullsend:${runId}:issue` },
      });
      append(jp, {
        runId,
        type: "transition_progress",
        stage: "issue",
        transitionId: `${runId}:issue:1`,
        payload: { phase: "creating" },
      });
      append(jp, {
        runId,
        type: "transition_failed",
        stage: "issue",
        transitionId: `${runId}:issue:1`,
        payload: { error: "transient 502" },
      });
      append(jp, {
        runId,
        type: "transition_completed",
        stage: "preflight",
        transitionId: `${runId}:preflight:1`,
        payload: {
          bunPath: "/usr/local/bin/bun",
          lockPath: "/tmp/lock.json",
          lockSha256: reqSha,
          tokenSid: "sid-1",
          tokenExpiresAt: "2026-12-06T00:00:00.000Z",
          warnings: ["Token sid=sid-1 expires in 5m"],
        },
      });
      append(jp, {
        runId,
        type: "token_warning_recorded",
        stage: "key",
        transitionId: `${runId}:token-warn:1`,
        payload: {
          tokenSid: "sid-1",
          tokenExpiresAt: "2026-12-06T00:00:00.000Z",
          warning: "Token sid=sid-1 expires soon",
        },
      });
      append(jp, {
        runId,
        type: "token_metadata_updated",
        stage: "key",
        transitionId: `${runId}:token-meta:1`,
        payload: {
          tokenSid: "sid-2",
          tokenExpiresAt: "2026-12-07T00:00:00.000Z",
          clearPreviousTokenWarnings: true,
        },
      });

      // 9-18: all 10 checker_* events
      append(jp, {
        runId,
        type: "checker_prepared",
        stage: "checker",
        transitionId: cid1,
        payload: {
          role: "reviewer",
          briefId: "b1",
          briefSha256: briefSha,
          requestSha256: reqSha,
          baseSha,
          commitSha: head1,
          clientRequestId: cid1,
          projectId: "proj-c1",
          checkoutDir: "/tmp/c1",
          modelSelection,
        },
      });
      append(jp, {
        runId,
        type: "checker_started",
        stage: "checker",
        transitionId: cid1,
        payload: {
          clientRequestId: cid1,
          threadId: "th-c1",
          threadRunId: "run-c1",
          waitStartedAtMs: 1_000,
          lastProgressAtMs: 1_000,
          lastItemCount: 0,
        },
      });
      append(jp, {
        runId,
        type: "checker_progress",
        stage: "checker",
        transitionId: cid1,
        payload: {
          clientRequestId: cid1,
          lastProgressAtMs: 2_000,
          lastItemCount: 3,
        },
      });
      append(jp, {
        runId,
        type: "checker_no_output_repair_requested",
        stage: "checker",
        transitionId: cid1,
        payload: {
          clientRequestId: cid1,
          repairClientRequestId: `${cid1}:repair`,
          repairRunId: "run-c1-repair",
          repairMessage: "Submit JSON",
          lastItemCount: 4,
        },
      });
      append(jp, {
        runId,
        type: "checker_no_output",
        stage: "checker",
        transitionId: cid1,
        payload: {
          clientRequestId: cid1,
          attempt: 1,
          repairAttempted: true,
          error: "no structured output",
        },
      });
      append(jp, {
        runId,
        type: "checker_cleanup_deferred",
        stage: "checker",
        transitionId: cid1,
        payload: {
          clientRequestId: cid1,
          error: "delete timeout",
        },
      });
      append(jp, {
        runId,
        type: "checker_cleaned_up",
        stage: "checker",
        transitionId: cid1,
        payload: {
          clientRequestId: cid1,
        },
      });
      append(jp, {
        runId,
        type: "checker_capped",
        stage: "checker",
        transitionId: cid2,
        payload: {
          role: "reviewer",
          briefId: "b2",
          briefSha256: briefSha,
          commitSha: head1,
          clientRequestId: cid2,
          capKind: "no_progress",
          attempt: 1,
          elapsedMs: 900_000,
          capMs: 900_000,
          interrupted: true,
        },
      });
      append(jp, {
        runId,
        type: "checker_failed",
        stage: "checker",
        transitionId: `${cid2}:fail`,
        payload: {
          role: "reviewer",
          briefId: "b2",
          briefSha256: briefSha,
          commitSha: head1,
          clientRequestId: `${cid2}:fail`,
          error: "provider crashed",
        },
      });
      append(jp, {
        runId,
        type: "checker_completed",
        stage: "checker",
        transitionId: cid3,
        payload: {
          role: "arbiter",
          briefId: "a1",
          briefSha256: briefSha,
          commitSha: head1,
          clientRequestId: cid3,
          modelSelection,
          output: { ruling: "dismiss" },
        },
      });

      // 19-27: key, build, proof, grade, sweep, integrity
      append(jp, {
        runId,
        type: "key_stage_decided",
        stage: "key",
        transitionId: `${runId}:key:decided`,
        payload: {
          decision: "contract_required",
          baseSha,
          requestSha256: reqSha,
          keyWriterA: writerSummaryA,
          keyWriterB: writerSummaryB,
          lockedSpec,
        },
      });
      append(jp, {
        runId,
        type: "grade_draw_pinned",
        stage: "grade",
        transitionId: `${runId}:grade:draw:1`,
        payload: { headSha: head1, attempt: 1, drawSeed: "seed-pin-1" },
      });
      append(jp, {
        runId,
        type: "oracle_disagreements_resolved",
        stage: "grade",
        transitionId: `${runId}:grade:oracle-res`,
        payload: {
          phase: "grade",
          headSha: head1,
          attempt: 1,
          drawSeed: "seed-res-1",
          resolutionsPath: "/tmp/resolutions.json",
          resolutions: { C1: "A" },
        },
      });
      append(jp, {
        runId,
        type: "build_completed",
        stage: "build",
        transitionId: `${runId}:build:1`,
        payload: { headSha: head1, branch: "feat/demo", baseBranch: "main", claims: ["handled edge case"] },
      });
      append(jp, {
        runId,
        type: "proof_recorded",
        stage: "proof",
        transitionId: `${runId}:proof:1`,
        payload: { attempt: 1, headSha: head1, passed: true, commands: ["bun test"], summary: "ok" },
      });
      append(jp, {
        runId,
        type: "grade_plan_recorded",
        stage: "grade",
        transitionId: `${runId}:grade:plan:1`,
        payload: {
          headSha: head1,
          mode: "oracle-grade",
          runnerCommand: "bun run grade",
          requiredRules: ["R1"],
        },
      });
      append(jp, {
        runId,
        type: "grade_recorded",
        stage: "grade",
        transitionId: `${runId}:grade:1`,
        payload: { attempt: 1, headSha: head1, status: "passed", backend: "local", failedRuleIds: [] },
      });
      append(jp, {
        runId,
        type: "sweep_recorded",
        stage: "sweep",
        transitionId: `${runId}:sweep:1`,
        payload: { attempt: 1, headSha: head1, status: "passed", reason: "ok", groups: ["g1"], unexplainedGroups: [] },
      });
      append(jp, {
        runId,
        type: "integrity_recorded",
        stage: "integrity",
        transitionId: `${runId}:integrity:1`,
        payload: {
          attempt: 1,
          headSha: head1,
          status: "passed",
          flags: ["T-11111111"],
          rulings: [
            {
              flagId: "T-11111111",
              ruling: "KEEP",
              rule: "R7",
              category: "new-test",
              reason: "Valid coverage.",
              alternative: null,
            },
          ],
        },
      });

      // 28-30: pending_fix_*
      append(jp, {
        runId,
        type: "pending_fix_started",
        stage: "review",
        transitionId: `${runId}:fix:review:1:start`,
        payload: {
          stage: "review",
          attempt: 1,
          headSha: head1,
          branch: "feat/demo",
          clientRequestId: `fullsend:${runId}:fix:review:1`,
          feedback: "Fix F1",
        },
      });
      append(jp, {
        runId,
        type: "pending_fix_progress",
        stage: "review",
        transitionId: `${runId}:fix:review:1:progress`,
        payload: {
          clientRequestId: `fullsend:${runId}:fix:review:1`,
          threadId: "th-fix",
          threadRunId: "run-fix",
          recoveryPhase: "initial",
        },
      });
      append(jp, {
        runId,
        type: "pending_fix_completed",
        stage: "merge",
        transitionId: `${runId}:fix:merge:1:done`,
        payload: { newHeadSha: head2 },
      });

      // 31-41: review, builder reply, arbiter, category rules, decision, fix_completed
      append(jp, {
        runId,
        type: "review_round_started",
        stage: "review",
        transitionId: `${runId}:review:r1:start`,
        payload: { round: 1, maxRounds: 3, baseSha, headSha: head1, briefId: "rev-1", briefSha256: briefSha },
      });
      append(jp, {
        runId,
        type: "review_round_completed",
        stage: "review",
        transitionId: `${runId}:review:r1:done`,
        payload: {
          round: 1,
          baseSha,
          headSha: head1,
          briefId: "rev-1",
          briefSha256: briefSha,
          verdict: "CHANGES",
          findings: [finding],
        },
      });
      append(jp, {
        runId,
        type: "builder_reply_requested",
        stage: "review",
        transitionId: `${runId}:review:r1:reply:req`,
        payload: { round: 1, attempt: 1, clientRequestId: `fullsend:${runId}:reply:1`, threadId: "th-b" },
      });
      append(jp, {
        runId,
        type: "builder_reply_rejected",
        stage: "review",
        transitionId: `${runId}:review:r1:reply:rej`,
        payload: { round: 1, attempt: 1, errors: ["invalid"] },
      });
      append(jp, {
        runId,
        type: "builder_reply_recorded",
        stage: "review",
        transitionId: `${runId}:review:r1:reply:rec`,
        payload: {
          round: 1,
          responses: [{ finding_id: "F1", action: "dispute", reason: "Handled in caller." }],
        },
      });
      append(jp, {
        runId,
        type: "arbiter_ruling_recorded",
        stage: "arbiter",
        transitionId: `${runId}:arbiter:r1:F1`,
        payload: {
          round: 1,
          headSha: head1,
          findingId: "F1",
          findingKey: "fk-1",
          finding,
          builderReason: "Handled in caller.",
          arbiterProvider: "xai",
          arbiterModel: "grok-test",
          arbiterFamily: "xai",
          builderFamily: "google",
          reviewerFamily: "openai",
          briefId: "a1",
          briefSha256: briefSha,
          clientRequestId: cid3,
          ruling: "ambiguous",
          agreesWith: "builder",
          category: "edge-case",
          precedentEstablishesReading: true,
          precedentCited: precedent,
          reversible: true,
          decision: "Keep caller clamp.",
          reason: "Matches codebase precedent.",
          outcome: "decided_for_builder",
        },
      });
      append(jp, {
        runId,
        type: "category_general_rule_triggered",
        stage: "review",
        transitionId: `${runId}:cat:edge-case`,
        payload: { category: "edge-case", count: 3, round: 1 },
      });
      append(jp, {
        runId,
        type: "finding_category_downgraded",
        stage: "review",
        transitionId: `${runId}:cat-down:F2`,
        payload: {
          category: "edge-case",
          count: 4,
          round: 1,
          findingId: "F2",
          originalSeverity: "blocker",
          downgradedSeverity: "nit",
        },
      });
      append(jp, {
        runId,
        type: "decision_recorded",
        stage: "arbiter",
        transitionId: `${runId}:decision:F1`,
        payload: {
          round: 1,
          headSha: head1,
          findingId: "F1",
          findingKey: "fk-1",
          decision: "Keep caller clamp.",
          precedentCited: precedent,
          reversible: true,
          agreesWith: "builder",
          agreeingFamilies: ["xai", "google"],
          arbiterModel: "grok-test",
          reason: "Matches codebase precedent.",
        },
      });
      append(jp, {
        runId,
        type: "fix_completed",
        stage: "review",
        transitionId: `${runId}:fix:r1`,
        payload: { round: 1, previousHeadSha: head1, newHeadSha: head2, proofPassed: true },
      });
      append(jp, {
        runId,
        type: "review_loop_approved",
        stage: "review",
        transitionId: `${runId}:review:approved`,
        payload: { round: 1, headSha: head2, briefSha256: briefSha, clearedBySettledDismissals: true },
      });

      // 42-52: gate receipts, pr, ci, merge, report, stop/resume, completed
      append(jp, {
        runId,
        type: "gate_receipts_recorded",
        stage: "merge",
        transitionId: `${runId}:gate:1`,
        payload: { headSha: head2, baseSha, receipts: ["proof", "review"] },
      });
      append(jp, {
        runId,
        type: "pr_progress",
        stage: "pr",
        transitionId: `${runId}:pr:prog`,
        payload: { phase: "create_dispatched", headSha: head2, branch: "feat/demo", baseBranch: "main" },
      });
      append(jp, {
        runId,
        type: "pr_recorded",
        stage: "pr",
        transitionId: `${runId}:pr:1`,
        payload: {
          number: 99,
          url: "https://github.com/BrettHamlin/tstack/pull/99",
          headSha: head2,
          branch: "feat/demo",
          baseBranch: "main",
          title: "Demo PR",
          decisionsCount: 1,
        },
      });
      append(jp, {
        runId,
        type: "ci_check_recorded",
        stage: "ci_wait",
        transitionId: `${runId}:ci:1`,
        payload: {
          attempt: 1,
          prNumber: 99,
          headSha: head2,
          status: "green",
          checks: [{ name: "ci/tests", status: "COMPLETED", conclusion: "SUCCESS" }],
          failingChecks: [],
          summary: "All green",
        },
      });
      append(jp, {
        runId,
        type: "merge_progress",
        stage: "merge",
        transitionId: `${runId}:merge:prog`,
        payload: { phase: "merge_dispatched", prNumber: 99, headSha: head2, method: "merge" },
      });
      append(jp, {
        runId,
        type: "merge_recorded",
        stage: "merge",
        transitionId: `${runId}:merge:1`,
        payload: {
          prNumber: 99,
          prUrl: "https://github.com/BrettHamlin/tstack/pull/99",
          headSha: head2,
          mergeCommitSha: mergeSha,
          method: "merge",
          alreadyMerged: false,
        },
      });
      append(jp, {
        runId,
        type: "stage_stopped",
        stage: "review",
        transitionId: `${runId}:stage-stop:1`,
        payload: { reason: "review_limit_reached", roundsUsed: 1, headSha: head2 },
      });
      const stopEntry = append(jp, {
        runId,
        type: "run_stopped",
        stage: "review",
        transitionId: `${runId}:stop:1`,
        payload: { stopReason: "review_limit_reached", question: "Extend review limit?" },
      });
      append(jp, {
        runId,
        type: "stop_resumed",
        stage: "review",
        transitionId: `${runId}:resume:1`,
        payload: { stopSeq: stopEntry.seq, stopReason: "review_limit_reached", extraRounds: 2 },
      });
      append(jp, {
        runId,
        type: "report_emitted",
        stage: "report",
        transitionId: `${runId}:report:completed`,
        payload: { status: "completed", reportSha256: reqSha },
      });
      append(jp, {
        runId,
        type: "run_completed",
        stage: "report",
        transitionId: `${runId}:complete`,
        payload: { prNumber: 99, mergeCommitSha: mergeSha },
      });

      const parsed = parseJournalFile(jp);
      // Replay every prefix 1..N of the 52 baseline event types and compare the FULL replayed state
      // against the base-reducer golden fixture captured from `origin/main`.
      const fixturePath = join(dirname(import.meta.path), "fixtures", "journal_prefix_states.json");
      const lines = readFileSync(jp, "utf8").trim().split("\n");
      const expectedFixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
        readonly baseCommit: string;
        readonly eventCount: number;
        readonly prefixStates: ReadonlyArray<unknown>;
      };
      expect(expectedFixture.eventCount).toBe(lines.length);
      expect(expectedFixture.prefixStates).toHaveLength(lines.length);
      for (let k = 1; k <= lines.length; k += 1) {
        const prefixPath = join(dir, `prefix-${k}.jsonl`);
        writeFileSync(prefixPath, `${lines.slice(0, k).join("\n")}\n`, "utf8");
        const r = replayJournal(prefixPath);
        expect(r.state.lastSeq).toBe(k);
        expect(r.entries).toHaveLength(k);
        expect(Object.getPrototypeOf(r.state.categoryFindingCounts)).toBeNull();
        expect(serializeWithOwnUndefined(r.state)).toEqual(expectedFixture.prefixStates[k - 1]);
      }

      // Append Fix E's checker_transcript_scanned event after the 52-event golden fixture so
      // exhaustive coverage holds across all JOURNAL_EVENT_TYPES without mutating the baseline fixture.
      append(jp, {
        runId,
        type: "checker_transcript_scanned",
        stage: "checker",
        transitionId: cid3,
        payload: {
          role: "arbiter",
          briefId: "a1",
          briefSha256: briefSha,
          requestSha256: reqSha,
          baseSha,
          commitSha: head1,
          clientRequestId: cid3,
          threadId: "th-3",
          modelSelection,
          ok: true,
          scannedItems: 4,
          violations: [],
        },
      });
      // The split stage's four events, appended the same way so the baseline fixture stays unchanged.
      const splitPart = { id: "P1", title: "t", request: "r", dependsOn: [] };
      const splitProposal = { parts: [splitPart], decisions: [] };
      append(jp, {
        runId, type: "split_proposed", stage: "split", transitionId: `${runId}:split:proposed`,
        payload: { proposalA: splitProposal, proposalB: splitProposal, modelA: "a", modelB: "b" },
      });
      append(jp, {
        runId, type: "split_decided", stage: "split", transitionId: `${runId}:split:decided`,
        payload: { split: false, parts: [], decisions: [] },
      });
      append(jp, {
        runId, type: "part_started", stage: "split", transitionId: `${runId}:split:part:P1:started`,
        payload: { partId: "P1", index: 0, childRunId: `${runId}-p1`, baseSha },
      });
      append(jp, {
        runId, type: "part_completed", stage: "split", transitionId: `${runId}:split:part:P1:completed`,
        payload: { partId: "P1", childRunId: `${runId}-p1`, mergeCommitSha: mergeSha },
      });
      // The differential harness events likewise follow the golden fixture.
      append(jp, {
        runId,
        type: "harness_decided",
        stage: "key",
        transitionId: `${runId}:key:harness-decided`,
        payload: { status: "provided", command: "sh run.sh", allowed: [{ obs: "v", when_op: ["set"] }], reason: "seeded scenarios" },
      });
      append(jp, {
        runId,
        type: "harness_recorded",
        stage: "harness",
        transitionId: `${runId}:harness:1`,
        payload: { attempt: 1, headSha: head2, baseSha, status: "passed", diffCount: 0, maskedCount: 0, signatures: [] },
      });
      append(jp, {
        runId,
        type: "harness_variants_ruled",
        stage: "harness",
        transitionId: `${runId}:harness:ruled`,
        payload: { headSha: head2, baseSha, rulings: [{ key: "k", signature: "add -> stderr", base: "a", candidate: "b", allow: false, steps: ["1:0"], reason: "not requested" }] },
      });
      // Dynamic routing & isolated write-attempt events likewise follow the golden fixture.
      append(jp, {
        runId,
        type: "assignment_epoch",
        stage: "preflight",
        transitionId: `${runId}:routing:epoch:1`,
        payload: {
          epoch: 1,
          snapshotId: "snap-1",
          mode: "resolve_remaining",
          assignments: {},
        },
      });
      append(jp, {
        runId,
        type: "dispatch_reserved",
        stage: "key",
        transitionId: `${runId}:routing:reserve:key_writer_a:e1`,
        payload: {
          reservationId: `res-1`,
          epoch: 1,
          slot: "key_writer_a",
          clientRequestId: cid1,
          pinReason: "in_flight",
          family: "openai",
          provider: "codex",
          model: "gpt-6.2-sol",
        },
      });
      append(jp, {
        runId,
        type: "attempt_prepared",
        stage: "build",
        transitionId: `${runId}:attempt:att-1:prepared`,
        payload: {
          attemptId: "att-1",
          slot: "builder",
          epoch: 1,
          clientRequestId: `fullsend:${runId}:build`,
          baseHeadSha: baseSha,
          acceptedRef: "refs/heads/feat/test",
          provider: "antigravity",
          model: "gemini-4-neon",
          family: "google",
        },
      });
      append(jp, {
        runId,
        type: "attempt_bound",
        stage: "build",
        transitionId: `${runId}:attempt:att-1:bound`,
        payload: {
          attemptId: "att-1",
          slot: "builder",
          epoch: 1,
          clientRequestId: `fullsend:${runId}:build`,
          threadId: "th-build-1",
        },
      });
      append(jp, {
        runId,
        type: "attempt_verified",
        stage: "build",
        transitionId: `${runId}:attempt:att-1:verified`,
        payload: {
          attemptId: "att-1",
          slot: "builder",
          epoch: 1,
          clientRequestId: `fullsend:${runId}:build`,
          baseHeadSha: baseSha,
          candidateHeadSha: head1,
          acceptedRef: "refs/heads/feat/test",
          family: "google",
          provider: "antigravity",
          model: "gemini-4-neon",
        },
      });
      append(jp, {
        runId,
        type: "attempt_accepted",
        stage: "build",
        transitionId: `${runId}:attempt:att-1:accepted`,
        payload: {
          attemptId: "att-1",
          slot: "builder",
          epoch: 1,
          clientRequestId: `fullsend:${runId}:build`,
          baseHeadSha: baseSha,
          candidateHeadSha: head1,
          acceptedRef: "refs/heads/feat/test",
          family: "google",
          provider: "antigravity",
          model: "gemini-4-neon",
        },
      });
      append(jp, {
        runId,
        type: "attempt_quarantined",
        stage: "fix",
        transitionId: `${runId}:attempt:att-2:quarantined`,
        payload: {
          attemptId: "att-2",
          slot: "fix_builder",
          epoch: 1,
          reason: "served_model_mismatch",
          errorClass: "served_model_mismatch",
        },
      });
      append(jp, {
        runId,
        type: "correction_candidates_detected",
        stage: "correction",
        transitionId: `${runId}:correction:detected`,
        payload: {
          candidates: [
            {
              key: "revert:weakened-assertion",
              trigger: "integrity_revert",
              category: "weakened-assertion",
              count: 1,
              runIds: [runId],
              prNumbers: [99],
              evidence: [
                {
                  runId,
                  prNumber: 99,
                  source: "integrity_revert",
                  category: "weakened-assertion",
                  summary: "Relaxed assertion to pass broken code",
                  flagId: "T-00000001",
                  rule: "R1",
                },
              ],
            },
          ],
          dedupedKeys: [],
          cappedKeys: [],
          scannedPriorRuns: 2,
        },
      });
      append(jp, {
        runId,
        type: "correction_loop_recorded",
        stage: "correction",
        transitionId: `${runId}:correction:recorded`,
        payload: {
          status: "routed",
          candidates: [
            {
              key: "revert:weakened-assertion",
              trigger: "integrity_revert",
              category: "weakened-assertion",
              count: 1,
              runIds: [runId],
              prNumbers: [99],
              evidence: [
                {
                  runId,
                  prNumber: 99,
                  source: "integrity_revert",
                  category: "weakened-assertion",
                  summary: "Relaxed assertion to pass broken code",
                  flagId: "T-00000001",
                  rule: "R1",
                },
              ],
            },
          ],
          results: [
            {
              candidate_key: "revert:weakened-assertion",
              action: "pr_opened",
              scope: "project",
              rule_id: "no-weakened-assertion",
              pr_url: "https://github.com/o/r/pull/100",
              bstack_pr_url: null,
              reason: "Added lint check in project repo.",
            },
          ],
          dedupedKeys: [],
          cappedKeys: [],
          scannedPriorRuns: 2,
          summary: "Opened 1 project rule PR (unmerged).",
        },
      });
      appendJournalEvent(jp, {
        runId,
        type: "run_report_warning",
        stage: "intake",
        transitionId: `${runId}:run_report_warning:unknown_tool`,
        payload: {
          status: "started",
          reason: "unknown_tool",
          warning: "fullsend_run_report(started) failed (unknown_tool): Unknown tool",
        },
      });
      const parsedWithFixE = parseJournalFile(jp);
      expect(new Set(parsedWithFixE.entries.map((e) => e.type)).size).toBe(JOURNAL_EVENT_TYPES.length);
      expect(parsed.entries.length).toBe(expectedFixture.eventCount);

      const final = replayJournal(jp).state;
      expect(final.status).toBe("completed");
      expect(final.warnings).toEqual(["fullsend_run_report(started) failed (unknown_tool): Unknown tool"]);
      expect(final.tokenSid).toBe("sid-2");
      expect(final.lastError).toBe("transient 502");
      expect(final.checkers[cid1]?.cleanedUp).toBe(true);
      expect(final.checkers[cid2]?.capKind).toBe("no_progress");
      expect(final.checkers[cid3]?.status).toBe("completed");
      expect(final.keyStage?.decision).toBe("contract_required");
      expect(final.oracleDisagreementResolutions).toEqual({ C1: "A" });
      expect(final.pinnedGradeDraws).toBeUndefined();
      expect(final.mergeBaseUpdateCount).toBe(1);
      expect(final.reviewLoop?.maxRounds).toBe(5);
      expect(final.reviewLoop?.approved?.headSha).toBe(head2);
      expect(final.settledDismissals).toHaveLength(1);
      expect(final.decisionsMade).toHaveLength(1);
      expect(final.downgradedFindings).toHaveLength(1);
      expect(final.pr?.number).toBe(99);
      expect(final.ciChecks).toHaveLength(1);
      expect(final.correctionLoop?.status).toBe("routed");
      expect(final.correctionLoop?.results).toHaveLength(1);
      expect(final.merge?.mergeCommitSha).toBe(mergeSha);
      expect(final.extraLimits.review).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
