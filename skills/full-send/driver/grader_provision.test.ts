import { describe, expect, test } from "bun:test";
import { PROVISION_TIMEOUT_MS } from "./grader.ts";
import { evaluate_case, runFeedbackScenario } from "./p1_provision_runner.ts";

describe("P1 provisioning primitives, typed shim checks, and base checkout", () => {
  test("provisionTypeScriptStarter bounds, env, pinned node, kept clean-tree, and applicability", async () => {
    expect(PROVISION_TIMEOUT_MS).toBe(600_000);
    expect(await evaluate_case("unit", { op: "constants" })).toEqual({ provisionTimeoutMs: 600_000 });

    const [noopNonStarter, noopPython, okNode, failInstall, hangInstall, dirtyKept, nodeEmpty] =
      await Promise.all([
        evaluate_case("unit", { op: "provision", runtime: "node", layout: "none" }),
        evaluate_case("unit", { op: "provision", runtime: "python3", layout: "full", toolsDir: "custom" }),
        evaluate_case("unit", { op: "provision", runtime: "node", layout: "full", cacheDir: "custom" }),
        evaluate_case("unit", { op: "provision", runtime: "bun", layout: "full", installMode: "fail" }),
        evaluate_case("unit", { op: "provision", runtime: "bun", layout: "full", installMode: "hang" }),
        evaluate_case("unit", { op: "provision", runtime: "bun", layout: "full", installMode: "dirty", kept: true }),
        evaluate_case("unit", { op: "provision", runtime: "node", layout: "full", nodeMode: "empty" }),
      ]);

    expect(noopNonStarter).toEqual({
      ok: true,
      kind: null,
      installCalls: 0,
      nodeModulesExists: false,
      noopEnvUnchanged: true,
      installSawCi: false,
      installSawSentinel: false,
      installToolsDir: null,
      installCacheDir: null,
      defaultToolsDirMode: null,
      resultToolsDir: null,
      nodePathIsPinned: false,
      pathStartsWithPinnedNodeDir: false,
      reasonHasStderrTail: false,
      reasonHasStderrHead: false,
      reasonHasPorcelain: false,
    });
    expect(noopPython.ok).toBe(true);
    expect(noopPython.installCalls).toBe(0);
    expect(noopPython.noopEnvUnchanged).toBe(true);
    expect(noopPython.resultToolsDir).toBe("$RUN/custom-tools");

    expect(okNode).toEqual({
      ok: true,
      kind: null,
      installCalls: 1,
      nodeModulesExists: true,
      noopEnvUnchanged: false,
      installSawCi: true,
      installSawSentinel: true,
      installToolsDir: "$RUN/provision-tools",
      installCacheDir: "$RUN/custom-cache",
      defaultToolsDirMode: 0o700,
      resultToolsDir: "$RUN/provision-tools",
      nodePathIsPinned: true,
      pathStartsWithPinnedNodeDir: true,
      reasonHasStderrTail: false,
      reasonHasStderrHead: false,
      reasonHasPorcelain: false,
    });

    expect(failInstall.ok).toBe(false);
    expect(failInstall.kind).toBe("provision");
    expect(failInstall.nodeModulesExists).toBe(false);
    expect(failInstall.reasonHasStderrTail).toBe(true);
    expect(failInstall.reasonHasStderrHead).toBe(false);

    expect(hangInstall.ok).toBe(false);
    expect(hangInstall.kind).toBe("provision");
    expect(hangInstall.nodeModulesExists).toBe(false);

    expect(dirtyKept.ok).toBe(false);
    expect(dirtyKept.kind).toBe("provision");
    expect(dirtyKept.reasonHasPorcelain).toBe(true);

    expect(nodeEmpty.ok).toBe(false);
    expect(nodeEmpty.kind).toBe("provision");
  });

  test("static pre-check, shim timing/kind separation, preparedCheckout, and feedback settlement", async () => {
    const [staticMissing, slowInstallOkShim, hangShim, preparedOk, fbComplete, fbDeadline] =
      await Promise.all([
        evaluate_case("unit", { op: "shim", runtime: "node", layout: "full", staticFault: "missing" }),
        evaluate_case("unit", {
          op: "shim",
          runtime: "node",
          layout: "full",
          installMode: "slow",
          shimMode: "echo",
          fixtureInputs: [{ n: 42 }],
        }),
        evaluate_case("unit", { op: "shim", runtime: "node", layout: "full", shimMode: "hang" }),
        evaluate_case("unit", {
          op: "prepared",
          runtime: "node",
          layout: "full",
          shimMode: "echo",
          fixtureInputs: [{ a: "ok" }],
        }),
        runFeedbackScenario({ runtime: "node", layout: "full", feedbackMode: "complete" }),
        runFeedbackScenario({ runtime: "node", layout: "full", feedbackMode: "deadline" }),
      ]);

    expect(staticMissing).toEqual({
      ok: false,
      kind: "runner",
      values: null,
      installCalls: 0,
      ranPinnedNode: false,
      checkoutsRemaining: 0,
      reasonHasStderrTail: false,
    });

    expect(slowInstallOkShim).toEqual({
      ok: true,
      kind: null,
      values: [{ n: 42 }],
      installCalls: 1,
      ranPinnedNode: true,
      checkoutsRemaining: 0,
      reasonHasStderrTail: false,
    });

    expect(hangShim).toEqual({
      ok: false,
      kind: "runner",
      values: null,
      installCalls: 1,
      ranPinnedNode: true,
      checkoutsRemaining: 0,
      reasonHasStderrTail: false,
    });

    expect(preparedOk).toEqual({
      ok: true,
      kind: null,
      values: [{ a: "ok" }],
      installCalls: 0,
      directoryExists: true,
      shimSawPreparedEnv: true,
      ranPinnedNode: true,
    });

    expect(fbComplete).toEqual({
      feedback:
        "Public fixtures for the failed rule(s): the output every oracle agrees on, and what your runner returned. Make your code and runner return exactly the expected output for these, and for every hidden input of the same rules:\n" +
        '- [R1] input {"n": 1}: expected {"expected": 1}; your runner returned {"expected": 2} (differs)',
      installCalls: 0,
      directoryExists: true,
      probeProcessesAliveAfterSettlement: 0,
    });

    expect(fbDeadline).toEqual({
      feedback: undefined,
      installCalls: 0,
      directoryExists: true,
      probeProcessesAliveAfterSettlement: 0,
    });
  });

  test("ensureProvisionedBaseCheckout reuse, rebuild triggers, failure cleanup, and non-starter no-op", async () => {
    const [starterLifecycle, nonStarter] = await Promise.all([
      evaluate_case("unit", {
        op: "base",
        runtime: "node",
        layout: "full",
        steps: [
          "ensure",
          "ensure",
          "dirty-tree",
          "ensure",
          "delete-marker",
          "ensure",
          "ensure-install-fail",
          "ensure",
          "remove",
        ],
      }),
      evaluate_case("unit", {
        op: "base",
        runtime: "node",
        layout: "none",
        steps: ["ensure"],
      }),
    ]);

    expect(starterLifecycle.installCwdsAllFinal).toBe(true);
    expect(starterLifecycle.nodeCwdsAllFinal).toBe(true);
    expect(starterLifecycle.finalDirectoryExists).toBe(false);
    expect(starterLifecycle.finalMarkerExists).toBe(false);
    const steps = starterLifecycle.results as ReadonlyArray<Record<string, unknown>>;
    expect(steps.map((s) => [s.ok, s.reused, s.directoryExists, s.markerExists])).toEqual([
      [true, false, true, true],
      [true, true, true, true],
      [true, false, true, true],
      [true, false, true, true],
      [false, false, false, false],
      [true, false, true, true],
    ]);

    expect(nonStarter).toEqual({
      results: [
        {
          ok: true,
          applicable: false,
          kind: null,
          reused: false,
          installCalls: 0,
          dirIsFinalPath: false,
          markerHoldsBaseSha: false,
          headIsBaseSha: false,
          treeClean: false,
          nodePathIsPinned: false,
          directoryExists: false,
          markerExists: false,
        },
      ],
      installCwdsAllFinal: true,
      nodeCwdsAllFinal: true,
      finalDirectoryExists: false,
      finalMarkerExists: false,
    });
  });

  test("KeytoolGrader --base-cwd, ProvisionFailedError stops, wrapper group cleanup, and effective-command", async () => {
    const [ktOld, ktOracle, stopCand, stopBase, wrapTerm, wrapIgnore, effFull, effNone] = await Promise.all([
      evaluate_case("unit", { op: "keytool", gradeMode: "old-code-grade", baseCwd: "/run/base-checkout" }),
      evaluate_case("unit", { op: "keytool", gradeMode: "oracle-grade", baseCwd: "/run/base-checkout" }),
      evaluate_case("unit", { op: "stop", side: "candidate", reason: "install exited 3", runId: "fs-abc" }),
      evaluate_case("unit", { op: "stop", side: "base", reason: "node missing", runId: "fs-xyz" }),
      evaluate_case("unit", { op: "wrapper", descendantIgnoresTerm: false }),
      evaluate_case("unit", { op: "wrapper", descendantIgnoresTerm: true }),
      evaluate_case("unit", { op: "effective-command", runtime: "node", layout: "full" }),
      evaluate_case("unit", { op: "effective-command", runtime: "node", layout: "none" }),
    ]);

    expect(ktOld).toEqual({ forwardedBaseCwd: "/run/base-checkout", baseCwdOccurrences: 1 });
    expect(ktOracle).toEqual({ forwardedBaseCwd: null, baseCwdOccurrences: 0 });
    expect(stopCand).toEqual({
      stopReason: "candidate_provision_failed",
      transient: true,
      resume: "auto",
      stageKept: true,
      questionHasReason: true,
      questionHasResumeCommand: true,
      extraHasReason: true,
    });
    expect(stopBase).toEqual({
      stopReason: "base_provision_failed",
      transient: true,
      resume: "auto",
      stageKept: true,
      questionHasReason: true,
      questionHasResumeCommand: true,
      extraHasReason: true,
    });
    expect(wrapTerm).toEqual({
      installStarted: true,
      descendantSawTerm: true,
      groupGoneAfterExit: true,
      wrapperExited: true,
    });
    expect(wrapIgnore).toEqual({
      installStarted: true,
      descendantSawTerm: true,
      groupGoneAfterExit: true,
      wrapperExited: true,
    });
    expect(effFull).toEqual({ wrapped: true, tailIsBareArgv: true });
    expect(effNone).toEqual({ wrapped: false, tailIsBareArgv: true });
  });
});
