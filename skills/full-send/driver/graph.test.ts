import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { assertThirdFamilyArbiter, isVerifiedSettledDismissal, ThirdFamilyViolationError } from "./arbiter.ts";
import {
  DEFAULT_CHECKER_CAPS,
  evaluateDistinctFamilyEdges,
  evaluateGraphConstraints,
  SLOT_SPECS,
  type SlotName,
  sortedDistinctFamilyEdges,
  sortedGraphSlots,
} from "./graph.ts";
import type { ArbiterRulingRecord } from "./journal.ts";
import {
  checkLockArbiterIndependence,
  defaultLockPath,
  getSlotConfig,
  loadLockFile,
  type LockFileV2,
  serializeLockSnapshot,
  validateLockFile,
} from "./lock.ts";
import { evaluateLockGraphContract } from "./lock_graph_contract.ts";
import { summarizeRoles } from "./preflight.ts";

function makeValidLockV2(): Record<string, unknown> & { roles: Record<SlotName, Record<string, unknown>> } {
  return {
    version: 2,
    snapshotId: "snap-test-001",
    checkerCaps: {
      noProgressTimeoutMs: 900_000,
      wallTimeoutMs: 3_600_000,
    },
    roles: {
      builder: {
        provider: "antigravity",
        model: "gemini-4-neon",
        canonicalModel: "google/gemini-4-neon",
        family: "cat-alpha",
        options: [{ id: "thought_level", value: "high" }],
        resolvedRoute: "route-builder",
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      fix_builder: {
        provider: "claudeAgent",
        model: "claude-opus-5-5",
        canonicalModel: "anthropic/claude-opus-5-5",
        family: "cat-beta",
        resolvedRoute: { routeId: "route-fix", tier: "high" },
        auxiliaryModels: ["claude-haiku-4"],
        timeoutMs: 600_000,
        maxRounds: 3,
      },
      key_writer_a: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        resolvedRoute: "route-kwa",
        timeoutMs: 300_000,
        maxRounds: 1,
      },
      key_writer_b: {
        provider: "antigravity",
        model: "gemini-4-neon",
        canonicalModel: "google/gemini-4-neon",
        family: "cat-alpha",
        resolvedRoute: "route-kwb",
        timeoutMs: 300_000,
        maxRounds: 1,
      },
      key_arbiter: {
        provider: "claudeAgent",
        model: "claude-fable-5-2",
        canonicalModel: "anthropic/claude-fable-5-2",
        family: "google",
        resolvedRoute: "route-karb",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
      integrity_judge: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        resolvedRoute: "route-ij",
        timeoutMs: 300_000,
        maxRounds: 2,
      },
      reviewer: {
        provider: "codex",
        model: "gpt-6.2-sol",
        canonicalModel: "openai/gpt-6.2-sol",
        family: "cat-gamma",
        resolvedRoute: "route-rev",
        timeoutMs: 600_000,
        maxRounds: 3,
        softCapRatio: 0.5,
        softCapMaxMs: 600_000,
      },
      review_arbiter: {
        provider: "openrouter",
        model: "deepseek-r2",
        canonicalModel: "deepseek/deepseek-r2",
        family: "google",
        resolvedRoute: { routeId: "route-rarb" },
        timeoutMs: 300_000,
        maxRounds: 2,
      },
    },
  };
}

function cloneTrackedLockV1(): Record<string, unknown> & { roles: Record<string, Record<string, unknown>> } {
  return JSON.parse(readFileSync(defaultLockPath(), "utf8")) as Record<string, unknown> & {
    roles: Record<string, Record<string, unknown>>;
  };
}

describe("full-send slot constraint graph and Lock v2 schema", () => {
  test("declares all 8 slots, 10 history-scoped edges, requiresEvals, operational defaults, and history evaluation", () => {
    expect(sortedGraphSlots()).toEqual([
      "builder",
      "fix_builder",
      "integrity_judge",
      "key_arbiter",
      "key_writer_a",
      "key_writer_b",
      "review_arbiter",
      "reviewer",
    ]);

    const expectedEdges: Array<{
      readonly pair: readonly [SlotName, SlotName];
      readonly scope: "history";
      readonly v1: "load" | "stage" | "never";
    }> = [
      { pair: ["builder", "integrity_judge"], scope: "history", v1: "load" },
      { pair: ["builder", "review_arbiter"], scope: "history", v1: "load" },
      { pair: ["builder", "reviewer"], scope: "history", v1: "load" },
      { pair: ["fix_builder", "integrity_judge"], scope: "history", v1: "load" },
      { pair: ["fix_builder", "review_arbiter"], scope: "history", v1: "never" },
      { pair: ["fix_builder", "reviewer"], scope: "history", v1: "load" },
      { pair: ["key_arbiter", "key_writer_a"], scope: "history", v1: "stage" },
      { pair: ["key_arbiter", "key_writer_b"], scope: "history", v1: "stage" },
      { pair: ["key_writer_a", "key_writer_b"], scope: "history", v1: "load" },
      { pair: ["review_arbiter", "reviewer"], scope: "history", v1: "load" },
    ];
    expect(
      sortedDistinctFamilyEdges().map((e) => ({ pair: e.pair, scope: e.scope, v1: e.v1 })),
    ).toEqual(expectedEdges);

    const expectedRequiresEvals: Record<
      SlotName,
      readonly [{ access: "read_only" | "worktree_write"; structuredOutput: boolean; usageWeight: "heavy" | "normal" | "conditional" }]
    > = {
      builder: [{ access: "worktree_write", structuredOutput: true, usageWeight: "heavy" }],
      fix_builder: [{ access: "worktree_write", structuredOutput: true, usageWeight: "conditional" }],
      key_writer_a: [{ access: "read_only", structuredOutput: true, usageWeight: "normal" }],
      key_writer_b: [{ access: "read_only", structuredOutput: true, usageWeight: "normal" }],
      key_arbiter: [{ access: "read_only", structuredOutput: true, usageWeight: "conditional" }],
      integrity_judge: [{ access: "read_only", structuredOutput: true, usageWeight: "conditional" }],
      reviewer: [{ access: "read_only", structuredOutput: true, usageWeight: "heavy" }],
      review_arbiter: [{ access: "read_only", structuredOutput: true, usageWeight: "conditional" }],
    };
    const expectedDefaults: Record<SlotName, { timeoutMs: number; maxRounds: number; softCapRatio: number; softCapMaxMs: number }> = {
      builder: { timeoutMs: 600_000, maxRounds: 3, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
      fix_builder: { timeoutMs: 600_000, maxRounds: 3, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
      key_writer_a: { timeoutMs: 300_000, maxRounds: 1, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
      key_writer_b: { timeoutMs: 300_000, maxRounds: 1, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
      key_arbiter: { timeoutMs: 300_000, maxRounds: 2, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
      integrity_judge: { timeoutMs: 300_000, maxRounds: 2, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
      reviewer: { timeoutMs: 600_000, maxRounds: 3, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
      review_arbiter: { timeoutMs: 300_000, maxRounds: 2, softCapRatio: 0.75, softCapMaxMs: 1_200_000 },
    };

    const allSlots: ReadonlyArray<SlotName> = [
      "builder",
      "fix_builder",
      "key_writer_a",
      "key_writer_b",
      "key_arbiter",
      "integrity_judge",
      "reviewer",
      "review_arbiter",
    ];
    expect(DEFAULT_CHECKER_CAPS).toEqual({ noProgressTimeoutMs: 900_000, wallTimeoutMs: 3_600_000 });
    for (const slot of allSlots) {
      expect(SLOT_SPECS[slot].requiresEvals).toHaveLength(1);
      expect(SLOT_SPECS[slot].requiresEvals).toEqual(expectedRequiresEvals[slot]);
      expect(SLOT_SPECS[slot].defaults).toEqual(expectedDefaults[slot]);
    }

    // Every edge triggers on both current-vs-current and history-vs-current collisions.
    for (const { pair } of expectedEdges) {
      const [a, b] = pair;
      const curResult = evaluateGraphConstraints({ current: { [a]: "fam-shared", [b]: "fam-shared" } });
      expect(curResult.ok).toBe(false);
      expect(curResult.violations.map((v) => ({ pair: v.pair, family: v.family }))).toEqual([
        { pair, family: "fam-shared" },
      ]);

      const histResult = evaluateGraphConstraints({
        current: { [a]: "fam-new-a", [b]: "fam-old" },
        history: { [a]: ["fam-old", "fam-old"] },
      });
      expect(histResult.ok).toBe(false);
      expect(histResult.violations.map((v) => ({ pair: v.pair, family: v.family }))).toEqual([
        { pair, family: "fam-old" },
      ]);
    }

    // Non-edge sharing, same-slot reuse, and case-different opaque families produce zero violations.
    const allowed = evaluateDistinctFamilyEdges({
      current: {
        builder: "Cat-Alpha",
        fix_builder: "Cat-Alpha",
        key_writer_b: "Cat-Alpha",
        reviewer: "cat-alpha",
        key_arbiter: "fam-arb",
        review_arbiter: "fam-arb",
      },
      history: {
        builder: ["Cat-Alpha", "Cat-Alpha"],
        key_arbiter: ["fam-arb"],
      },
    });
    expect(allowed).toEqual([]);
  });

  test("validates Lock v2 with opaque catalog families, separate arbiters, full 10-edge enforcement, and schema errors", () => {
    const raw = makeValidLockV2();
    const valid = validateLockFile(raw);
    expect(valid.ok).toBe(true);
    if (!valid.ok || valid.lock.version !== 2) throw new Error("expected valid Lock v2");
    expect(valid.lock.snapshotId).toBe("snap-test-001");
    expect(valid.lock.roles.key_arbiter.model).toBe("claude-fable-5-2");
    expect(valid.lock.roles.key_arbiter.family).toBe("google");
    expect(valid.lock.roles.review_arbiter.model).toBe("deepseek-r2");
    expect(valid.lock.roles.review_arbiter.family).toBe("google");
    expect(valid.lock.roles.fix_builder.resolvedRoute).toEqual({ routeId: "route-fix", tier: "high" });
    expect(valid.lock.roles.fix_builder.auxiliaryModels).toEqual(["claude-haiku-4"]);
    expect(valid.lock.roles.builder.softCapRatio).toBe(0.75);
    expect(valid.lock.roles.builder.softCapMaxMs).toBe(1_200_000);
    expect(valid.lock.roles.reviewer.softCapRatio).toBe(0.5);
    expect(valid.lock.roles.reviewer.softCapMaxMs).toBe(600_000);
    expect(serializeLockSnapshot(valid.lock)).toBe(`${JSON.stringify(valid.lock, null, 2)}\n`);

    // Every one of the 10 graph edges is enforced at load time on Lock v2 (including fix_builder/review_arbiter and key_arbiter/key_writer_*).
    const allTenPairs: ReadonlyArray<readonly [SlotName, SlotName]> = [
      ["key_writer_a", "key_writer_b"],
      ["key_arbiter", "key_writer_a"],
      ["key_arbiter", "key_writer_b"],
      ["integrity_judge", "builder"],
      ["integrity_judge", "fix_builder"],
      ["reviewer", "builder"],
      ["reviewer", "fix_builder"],
      ["review_arbiter", "builder"],
      ["review_arbiter", "fix_builder"],
      ["review_arbiter", "reviewer"],
    ];
    for (const [left, right] of allTenPairs) {
      const bad = makeValidLockV2();
      bad.roles[right].family = bad.roles[left].family;
      const res = validateLockFile(bad);
      expect(res.ok).toBe(false);
    }

    // Schema error matrix for Lock v2 and unsupported root/versions.
    expect(validateLockFile(null).ok).toBe(false);
    expect(validateLockFile([]).ok).toBe(false);
    expect(validateLockFile("lock").ok).toBe(false);
    expect(validateLockFile({ version: 0 }).ok).toBe(false);
    expect(validateLockFile({ version: 3 }).ok).toBe(false);
    expect(validateLockFile({}).ok).toBe(false);

    const mutateAndReject = (mutate: (doc: Record<string, unknown> & { roles: Record<SlotName, Record<string, unknown>> }) => void) => {
      const doc = makeValidLockV2();
      mutate(doc);
      expect(validateLockFile(doc).ok).toBe(false);
    };

    mutateAndReject((d) => { delete d.snapshotId; });
    mutateAndReject((d) => { d.snapshotId = ""; });
    mutateAndReject((d) => { d.snapshotId = 123; });
    mutateAndReject((d) => { delete d.checkerCaps; });
    mutateAndReject((d) => { d.checkerCaps = { noProgressTimeoutMs: 0, wallTimeoutMs: 100 }; });
    mutateAndReject((d) => { d.checkerCaps = { noProgressTimeoutMs: 1.5, wallTimeoutMs: 100 }; });
    mutateAndReject((d) => { delete (d as Record<string, unknown>).roles; });
    mutateAndReject((d) => { delete (d.roles as Record<string, unknown>).review_arbiter; });
    mutateAndReject((d) => { delete d.roles.builder.provider; });
    mutateAndReject((d) => { d.roles.builder.model = ""; });
    mutateAndReject((d) => { delete d.roles.builder.canonicalModel; });
    mutateAndReject((d) => { d.roles.builder.family = ""; });
    mutateAndReject((d) => { d.roles.builder.resolvedRoute = null; });
    mutateAndReject((d) => { d.roles.builder.resolvedRoute = ""; });
    mutateAndReject((d) => { delete d.roles.builder.resolvedRoute; });
    mutateAndReject((d) => { d.roles.builder.timeoutMs = 0; });
    mutateAndReject((d) => { d.roles.builder.timeoutMs = 10.5; });
    mutateAndReject((d) => { delete d.roles.reviewer.maxRounds; });
    mutateAndReject((d) => { d.roles.reviewer.maxRounds = -1; });
    mutateAndReject((d) => { d.roles.reviewer.softCapRatio = 0; });
    mutateAndReject((d) => { d.roles.reviewer.softCapRatio = 1; });
    mutateAndReject((d) => { d.roles.reviewer.softCapMaxMs = 0; });
    mutateAndReject((d) => { d.roles.builder.options = "bad"; });
    mutateAndReject((d) => { d.roles.builder.options = [{ id: "", value: "high" }]; });
    mutateAndReject((d) => { d.roles.builder.options = [{ id: "effort", value: 42 }]; });
  });

  test("preserves Lock v1 validation results, exact messages/order, tracked lock.json loading, and unified slot lookup", () => {
    // Tracked driver/lock.json loads cleanly even though fix_builder and arbiter share 'anthropic'.
    const tracked = loadLockFile();
    expect(tracked.lock.version).toBe(1);
    expect(getSlotConfig(tracked.lock, "fix_builder")?.family).toBe("anthropic");
    expect(getSlotConfig(tracked.lock, "review_arbiter")?.family).toBe("anthropic");
    expect(getSlotConfig(tracked.lock, "key_arbiter")).toEqual(getSlotConfig(tracked.lock, "review_arbiter"));

    // Lock v1 without optional fix_builder returns undefined for fix_builder and defaults reviewer.maxRounds to 3.
    const v1NoFix = cloneTrackedLockV1();
    delete v1NoFix.roles.fix_builder;
    delete v1NoFix.roles.reviewer!.maxRounds;
    delete v1NoFix.roles.builder!.softCapRatio;
    delete v1NoFix.roles.builder!.softCapMaxMs;
    // Key-stage edge (arbiter == key_writer_a) is NOT enforced at v1 load time.
    v1NoFix.roles.key_writer_a = {
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      family: "anthropic",
      timeoutMs: 300_000,
      maxRounds: 1,
    };
    const v1Ok = validateLockFile(v1NoFix);
    expect(v1Ok.ok).toBe(true);
    if (!v1Ok.ok || v1Ok.lock.version !== 1) throw new Error("expected valid Lock v1");
    expect(v1Ok.lock.roles.reviewer.maxRounds).toBe(3);
    expect(v1Ok.lock.roles.builder.softCapRatio).toBe(0.75);
    expect(v1Ok.lock.roles.builder.softCapMaxMs).toBe(1_200_000);
    expect(getSlotConfig(v1Ok.lock, "fix_builder")).toBeUndefined();
    expect(getSlotConfig(v1Ok.lock, "key_arbiter")).toEqual(v1Ok.lock.roles.arbiter);
    expect(getSlotConfig(v1Ok.lock, "review_arbiter")).toEqual(v1Ok.lock.roles.arbiter);

    // Exact Lock v1 enum and inferModelFamily consistency messages.
    const badFamily = cloneTrackedLockV1();
    badFamily.roles.builder!.family = "cat-alpha";
    expect(validateLockFile(badFamily)).toEqual({
      ok: false,
      errors: [
        "Role 'builder' has invalid or missing family 'cat-alpha' (expected one of anthropic, openai, google, xai).",
      ],
    });

    const badInfer = cloneTrackedLockV1();
    badInfer.roles.arbiter!.family = "google";
    expect(validateLockFile(badInfer)).toEqual({
      ok: false,
      errors: [
        "Role 'arbiter' declares family 'google' but model 'claude-fable-5-2' belongs to 'anthropic'.",
      ],
    });

    // Exact Lock v1 load-time cross-family errors and exact base ordering across all 7 v1 edges.
    const allSame = cloneTrackedLockV1();
    const googleRole = { provider: "antigravity", model: "gemini-4-neon", family: "google", timeoutMs: 300_000, maxRounds: 2 };
    for (const k of Object.keys(allSame.roles)) {
      allSame.roles[k] = { ...googleRole };
    }
    expect(validateLockFile(allSame)).toEqual({
      ok: false,
      errors: [
        "Cross-family violation: reviewer and fix_builder share family 'google'.",
        "Cross-family violation: integrity_judge and fix_builder share family 'google'.",
        "Cross-family violation: key_writer_a and key_writer_b share family 'google'.",
        "Cross-family violation: integrity_judge and builder share family 'google'.",
        "Cross-family violation: reviewer and builder share family 'google'.",
        "Cross-family violation: arbiter and builder share family 'google'.",
        "Cross-family violation: arbiter and reviewer share family 'google'.",
      ],
    });

    // Unified lookup on Lock v2 returns distinct key_arbiter and review_arbiter configs.
    const v2Res = validateLockFile(makeValidLockV2());
    if (!v2Res.ok) throw new Error("expected valid v2");
    expect(getSlotConfig(v2Res.lock, "key_arbiter")?.model).toBe("claude-fable-5-2");
    expect(getSlotConfig(v2Res.lock, "review_arbiter")?.model).toBe("deepseek-r2");
  });

  test("enforces stage arbiter independence, preflight role summary, settled dismissal slot lookup, and contract adapter", () => {
    // Stage arbiter checks on Lock v1: key/split fail when arbiter == key_writer_a, harness adds no check, review ignores fix_builder == arbiter.
    const v1Raw = cloneTrackedLockV1();
    v1Raw.roles.key_writer_a = {
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      family: "anthropic",
      timeoutMs: 300_000,
      maxRounds: 1,
    };
    const v1Valid = validateLockFile(v1Raw);
    if (!v1Valid.ok) throw new Error("expected valid v1");

    const keyCheckV1 = checkLockArbiterIndependence(v1Valid.lock, "key");
    expect(keyCheckV1.ok).toBe(false);
    expect(keyCheckV1.slot).toBe("key_arbiter");
    expect(keyCheckV1.violations.map((v) => ({ pair: v.pair, family: v.family }))).toEqual([
      { pair: ["key_arbiter", "key_writer_a"], family: "anthropic" },
    ]);

    const splitCheckV1 = checkLockArbiterIndependence(v1Valid.lock, "split");
    expect(splitCheckV1.ok).toBe(false);
    expect(splitCheckV1.violations.map((v) => ({ pair: v.pair, family: v.family }))).toEqual([
      { pair: ["key_arbiter", "key_writer_a"], family: "anthropic" },
    ]);

    const harnessCheckV1 = checkLockArbiterIndependence(v1Valid.lock, "harness");
    expect(harnessCheckV1.ok).toBe(true);
    expect(harnessCheckV1.violations).toEqual([]);

    const reviewCheckV1 = checkLockArbiterIndependence(v1Valid.lock, "review");
    expect(reviewCheckV1.ok).toBe(true);
    expect(reviewCheckV1.slot).toBe("review_arbiter");
    expect(assertThirdFamilyArbiter(v1Valid.lock)).toEqual({
      builderFamily: "google",
      reviewerFamily: "openai",
      arbiterFamily: "anthropic",
    });

    // Lock v2: assertThirdFamilyArbiter checks opaque families without inferModelFamily and enforces fix_builder edges.
    const v2Valid = validateLockFile(makeValidLockV2());
    if (!v2Valid.ok || v2Valid.lock.version !== 2) throw new Error("expected valid v2");
    expect(assertThirdFamilyArbiter(v2Valid.lock)).toEqual({
      builderFamily: "cat-alpha",
      reviewerFamily: "cat-gamma",
      arbiterFamily: "google",
    });
    const v2BadFixArb: LockFileV2 = {
      ...v2Valid.lock,
      roles: {
        ...v2Valid.lock.roles,
        review_arbiter: { ...v2Valid.lock.roles.review_arbiter, family: "cat-beta" },
      },
    };
    expect(() => assertThirdFamilyArbiter(v2BadFixArb)).toThrow(ThirdFamilyViolationError);

    // Settled dismissal checks against review_arbiter on Lock v2 (not key_arbiter).
    const baseRuling: ArbiterRulingRecord = {
      round: 1,
      headSha: "a".repeat(40),
      findingId: "B1",
      findingKey: "app.ts:1:x",
      finding: {
        id: "B1",
        severity: "blocker",
        category: "edge-case",
        file: "app.ts",
        line: 1,
        summary: "x",
        claim_challenged: null,
      },
      builderReason: "dispute",
      arbiterProvider: "openrouter",
      arbiterModel: "deepseek-r2",
      arbiterFamily: "google",
      builderFamily: "cat-alpha",
      reviewerFamily: "cat-gamma",
      briefId: "brief-1",
      briefSha256: "b".repeat(64),
      clientRequestId: "cid-1",
      ruling: "dismiss",
      agreesWith: "builder",
      precedentEstablishesReading: false,
      precedentCited: null,
      reversible: true,
      decision: "dismiss",
      reason: "valid",
      outcome: "dismissed",
      recordedSeq: 1,
      recordedAt: "2026-12-07T00:00:00.000Z",
    };
    expect(isVerifiedSettledDismissal(baseRuling, v2Valid.lock)).toBe(true);
    expect(
      isVerifiedSettledDismissal(
        { ...baseRuling, arbiterProvider: "claudeAgent", arbiterModel: "claude-fable-5-2" },
        v2Valid.lock,
      ),
    ).toBe(false);

    // Preflight role summary: 6 legacy roles on v1 (no fix_builder), 8 slots on v2.
    expect(Object.keys(summarizeRoles(v1Valid.lock))).toEqual([
      "builder",
      "key_writer_a",
      "key_writer_b",
      "integrity_judge",
      "reviewer",
      "arbiter",
    ]);
    expect(Object.keys(summarizeRoles(v2Valid.lock))).toEqual([
      "builder",
      "fix_builder",
      "key_writer_a",
      "key_writer_b",
      "key_arbiter",
      "integrity_judge",
      "reviewer",
      "review_arbiter",
    ]);
    expect(summarizeRoles(v2Valid.lock).review_arbiter).toEqual({
      provider: "openrouter",
      model: "deepseek-r2",
      family: "google",
    });

    // Contract adapter covers all 7 ops deterministically.
    expect(evaluateLockGraphContract({ op: "inspect_slot", slot: "builder", field: "requiresEvals" })).toEqual({
      slot: "builder",
      requiresEvals: [{ access: "worktree_write", structuredOutput: true, usageWeight: "heavy" }],
    });
    expect(evaluateLockGraphContract({ op: "inspect_slot", slot: "key_arbiter", field: "defaults" })).toEqual({
      slot: "key_arbiter",
      timeoutMs: 300_000,
      maxRounds: 2,
      softCapRatio: 0.75,
      softCapMaxMs: 1_200_000,
      checkerCaps: { noProgressTimeoutMs: 900_000, wallTimeoutMs: 3_600_000 },
    });
    expect(evaluateLockGraphContract({ op: "lookup_slot", raw: v1Raw, slot: "key_arbiter" })).toEqual({
      ok: true,
      found: true,
      role: {
        provider: "claudeAgent",
        model: "claude-fable-5-2",
        family: "anthropic",
        options: [{ id: "effort", value: "high" }],
        timeoutMs: 300_000,
        maxRounds: 2,
        softCapRatio: 0.75,
        softCapMaxMs: 1_200_000,
        canonicalModel: null,
        resolvedRoute: null,
        auxiliaryModels: null,
      },
    });
    expect(evaluateLockGraphContract({ op: "summarize_roles", raw: { version: 3 } })).toEqual({
      ok: false,
      roles: null,
    });
    expect(evaluateLockGraphContract({ op: "check_arbiter", stage: "review", raw: { version: 2 } })).toEqual({
      loaded: false,
      ok: false,
      slot: null,
      arbiter: null,
      violations: [],
    });
  });
});
