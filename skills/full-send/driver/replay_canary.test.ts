import { describe, expect, test } from "bun:test";
import { runAllCanaryVariants } from "./replay_canary.ts";

describe("Tier 1 deterministic replay canary", () => {
  test(
    "runs real fullsend + keytool.py + scan.py + scripts/gate across standard and moving_base variants to merge_recorded",
    async () => {
      const report = await runAllCanaryVariants(["standard", "moving_base"]);
      expect(report.ok).toBe(true);
      expect(report.variants.map((v) => v.variant)).toEqual(["standard", "moving_base"]);
      for (const v of report.variants) {
        expect(v.runId.length).toBeGreaterThan(0);
        expect(v.baseSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(v.headSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(v.mergeCommitSha).toMatch(/^[0-9a-f]{40}$/u);
        expect(v.mergeCommitSha).not.toBe(v.baseSha);
        expect(v.scannedFlagCount).toBeGreaterThanOrEqual(1);
        expect(v.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
        if (v.variant === "moving_base") {
          expect(v.movedBaseSha).toMatch(/^[0-9a-f]{40}$/u);
          expect(v.movedBaseSha).not.toBe(v.baseSha);
        } else {
          expect(v.movedBaseSha).toBeNull();
        }
      }
    },
    60_000,
  );
});
