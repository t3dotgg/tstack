import { describe, expect, test } from "bun:test";
import {  mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeRawCasesWithPython, runSubprocessWithTimeout } from "./grader.ts";
import { appendNextJournalEntry, replayJournal } from "./journal.ts";
import { validateSingleInputGenerator } from "./stages.ts";
import { ThreadStalledError, } from "./t3.ts";
import {
  SAMPLE_REQUEST,
  
  catchError,
  
  createDeferred,
  
  
  
  makeContractSpec,
  makeFnEntry,
  makeNoContract,
  makeOracleArtifact,
  makeTempEnv,
  
  pyGen,
  pyOracle,
  pythonShellCmd,
  routeKeyOutputs,
  sha256Hex,
  
  
  withStageHarness,
} from "./test_helpers/stages_scenario.ts";

describe("runKeyStage: skip guards, cross-family rules, and crash-resume", () => {
});

describe("runKeyStage: two-phase spec locking, arbitration, and grade modes", () => {

  test("Fix A regressions: S6 shared-edge-case generator collision dedup and S3 upgrade-safe legacy brief reuse", async () => {
    const lenOraclePy = pyOracle("len(str(c['input']['text']))");
    const genCollisionPy = (tagForEmpty: string, uniqueInput: string) =>
      pyGen(
        `[{'layer': 'core', 'rule': '${tagForEmpty}', 'input': {'text': ''}}, {'layer': 'core', 'rule': 'R-EMPTY', 'input': {'text': ' '}}, {'layer': 'core', 'rule': 'R-HEADER', 'input': {'text': '${uniqueInput}'}}]`,
      );

    await withStageHarness(
      "fix-a-s3-s6",
      {
        outputHandler: routeKeyOutputs({
          phase4b: ({ isA }) =>
            makeOracleArtifact(lenOraclePy, isA ? genCollisionPy("R-EMPTY", "a,b") : genCollisionPy("R-HEADER", "x,y"), "collision test generator"),
          spec: () =>
            makeContractSpec(
              makeFnEntry("measureText", "measureText(s: string): number", "{ text: string }", "integer length"),
              [
                { layer: "core", rule: "R-EMPTY", input_json: '{"text": ""}' },
                { layer: "core", rule: "R-HEADER", input_json: '{"text": "a,b"}' },
              ],
              { rules: ["R-EMPTY", "R-HEADER"], reason: "text contract" },
            ),
        }),
      },
      async (h) => {
        const res = await h.runKey();
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(res.lockedSpec?.rules).toEqual(["R-EMPTY", "R-HEADER"]);
        const wrapperPath = join(h.runDir, "oracles", "input-gen-wrapper.py");
        expect(res.lockedSpec?.inputGenCommand).toBe(pythonShellCmd(wrapperPath));

        const wrapProc = Bun.spawnSync(["python3", wrapperPath, "--seed", "test-seed", "--attempt", "1"], { stdout: "pipe", stderr: "pipe" });
        expect(wrapProc.exitCode).toBe(0);
        expect((JSON.parse(wrapProc.stdout.toString("utf8")) as { cases: unknown[] }).cases).toEqual([
          { layer: "core", rule: "R-EMPTY", input: { text: "" } },
          { layer: "core", rule: "R-EMPTY", input: { text: " " } },
          { layer: "core", rule: "R-HEADER", input: { text: "a,b" } },
          { layer: "core", rule: "R-HEADER", input: { text: "x,y" } },
        ]);
      },
    );

    await withStageHarness("fix-a-s3-resume", { outputHandler: () => makeNoContract("writer B no_contract") }, async (h) => {
      const legacyBriefId = `key-writer-a-${h.baseSha.slice(0, 12)}`;
      mkdirSync(join(h.runDir, "briefs"), { recursive: true });
      const legacyBriefPath = join(h.runDir, "briefs", `${legacyBriefId}.md`);
      const legacyContent = `${SAMPLE_REQUEST}\n\n---\n\n## Checker Role: key_writer_a\n\nBase commit: \`${h.baseSha}\`\n\nLegacy instructions.\n`;
      writeFileSync(legacyBriefPath, legacyContent, "utf8");
      const cidA = h.cid(`key:key_writer_a:${h.baseSha}`);
      appendNextJournalEntry(h.env.runPaths.journalPath, {
        runId: h.runId,
        type: "checker_completed",
        stage: "key",
        transitionId: cidA,
        payload: {
          role: "key_writer_a",
          briefId: legacyBriefId,
          briefSha256: sha256Hex(legacyContent),
          requestSha256: h.requestSha256,
          baseSha: h.baseSha,
          commitSha: h.baseSha,
          clientRequestId: cidA,
          modelSelection: {
            provider: h.lock.roles.key_writer_a.provider,
            model: h.lock.roles.key_writer_a.model,
            ...(h.lock.roles.key_writer_a.options ? { options: h.lock.roles.key_writer_a.options } : {}),
          },
          output: makeNoContract("legacy completed writer A"),
        },
      });
      const resumed = await h.runKey();
      expect(resumed.status).toBe("skipped_no_contract");
      expect(h.fake.launchedThreads).toHaveLength(1);
      expect(readFileSync(legacyBriefPath, "utf8")).toBe(legacyContent);
    });
  });
});

describe("runKeyStage: contract vs no-contract split arbitration (Fix B)", () => {
});

describe("runKeyStage: parallel execution, stall settling, and cleanup reconciliation (Fix C)", () => {
});

describe("runKeyStage: reattached wall budget and missing progress baseline (Fix D S4)", () => {
  test("preserves original wall budget when reattaching aborted parallel writer, gives attempt 2 a fresh budget, and establishes itemCount baseline on overdue reattach in the same MCP session", async () => {
    await withStageHarness(
      "fix-d-s4-reattach-wall",
      { outputHandler: () => makeNoContract("Docs only.") },
      async (h) => {
        let nowMs = 1_000;
        const interruptTimes: number[] = [];
        const aWaiting = createDeferred();
        let aItems = 1;

        h.injectWaitHold("key_writer_a", () => aWaiting.resolve(), 100, (t) => !t.title.endsWith("-a2"));
        h.injectWaitFault("key_writer_b", { kind: "stalled_on_approval", pendingRequestCount: 1, threadStatus: "running" });

        const phase1Client = h.wrapClient(async (name, args, thread, next) => {
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) {
            await aWaiting.promise;
            nowMs = 1_040;
          }
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
            aItems += 1;
            h.fake.setThreadState(String(args.threadId ?? ""), { itemCount: aItems });
            nowMs += 20;
          }
          return next();
        });

        const stallErr = await catchError(() =>
          h.runKey({
            client: phase1Client,
            waitPollTimeoutMs: 20,
            noProgressTimeoutMs: 200,
            wallTimeoutMs: 120,
            now: () => nowMs,
            sleep: async (ms, signal) => {
              await new Promise<void>((resolve) => {
                if (signal?.aborted) return resolve();
                const timer = setTimeout(() => {
                  nowMs += ms;
                  resolve();
                }, 2_000);
                signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
              });
            },
          }),
        );
        expect(stallErr).toBeInstanceOf(ThreadStalledError);
        const bThreadId = (stallErr as ThreadStalledError).threadId;
        const cidA1 = h.cid(`key:key_writer_a:${h.baseSha}`);
        const midA = h.replay().checkers[cidA1]!;
        expect(midA.status).toBe("started");
        expect(midA.waitStartedAtMs).toBe(1_000);

        nowMs = 1_100;
        h.fake.setThreadState(bThreadId, { status: "completed", pendingRequestCount: 0 });
        const bDone = createDeferred();
        const phase2Client = h.wrapClient(async (name, args, thread, next) => {
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a") && !thread.title.endsWith("-a2")) {
            await bDone.promise;
            aItems += 1;
            h.fake.setThreadState(String(args.threadId ?? ""), { itemCount: aItems });
            nowMs += Number(args.timeoutMs ?? 20);
          }
          if (name === "t3_thread_interrupt") interruptTimes.push(nowMs);
          const res = await next();
          if (name === "t3_project_delete") {
            const pid = String(args.projectId ?? "");
            if (h.fake.launchedThreads.some((t) => t.projectId === pid && t.threadId === bThreadId)) bDone.resolve();
          }
          return res;
        });

        const done = await h.runKey({
          client: phase2Client,
          waitPollTimeoutMs: 20,
          noProgressTimeoutMs: 200,
          wallTimeoutMs: 120,
          now: () => nowMs,
          sleep: async (ms) => {
            nowMs += ms;
          },
        });
        expect(done.status).toBe("skipped_no_contract");
        expect(interruptTimes).toEqual([1_120]);
        const finalState = h.replay();
        expect(finalState.checkers[cidA1]?.status).toBe("capped");
        expect(finalState.checkers[cidA1]?.capKind).toBe("wall_timeout");
        expect(finalState.checkers[cidA1]?.capElapsedMs).toBe(120);
        expect(finalState.checkers[`${cidA1}:cap-retry-2`]?.status).toBe("completed");
        expect(h.fake.projects.size).toBe(0);

        // Second run on the SAME MCP session & FakeT3Server (with default CSV request) so stale launch IDs from the capped retry remain in server history.
        const env2 = makeTempEnv("fix-d-s4-missing-baseline");
        try {
          let now2 = 2_000;
          const aStarted = createDeferred();
          h.fake.clearFaults();
          h.fake.injectFault("t3_thread_wait", {
            kind: "stalled_on_approval",
            pendingRequestCount: 1,
            threadStatus: "running",
            match: (_a, t) => Boolean(t?.title.includes("key_writer_b")),
          });
          const earlyAbortClient = h.wrapClient(async (name, _args, thread, next) => {
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
              aStarted.resolve();
              return new Promise(() => {});
            }
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) await aStarted.promise;
            return next();
          });

          const earlyStall = await catchError(() =>
            h.runKey({
              runId: env2.runPaths.runId,
              runDir: env2.runPaths.runDir,
              repoRoot: env2.repoDir,
              baseSha: env2.repo.baseSha,
              expectedRequestSha256: env2.requestSha256,
              client: earlyAbortClient,
              waitPollTimeoutMs: 20,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 200,
              now: () => now2,
            }),
          );
          expect(earlyStall).toBeInstanceOf(ThreadStalledError);
          const cidAEarly = `fullsend:${env2.runPaths.runId}:key:key_writer_a:${env2.repo.baseSha}`;
          const midEarly = replayJournal(env2.runPaths.journalPath).state.checkers[cidAEarly]!;
          expect(midEarly.status).toBe("started");
          expect(midEarly.lastItemCount).toBeUndefined();

          now2 = 2_080;
          h.fake.setThreadState(midEarly.threadId!, { status: "running", itemCount: 4 });
          h.fake.setThreadState((earlyStall as ThreadStalledError).threadId, { status: "completed", pendingRequestCount: 0 });
          h.fake.clearFaults();

          let firstResumedWaitA: { threadId: string; baselineItemCount: number | undefined } | undefined;
          const resumedInspectClient = h.wrapClient(async (name, args, thread, next) => {
            if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a") && !firstResumedWaitA) {
              firstResumedWaitA = {
                threadId: String(args.threadId ?? ""),
                baselineItemCount: replayJournal(env2.runPaths.journalPath).state.checkers[cidAEarly]?.lastItemCount,
              };
            }
            return next();
          });
          h.fake.injectFault("t3_thread_wait", {
            kind: "wait_timeout",
            remaining: 1,
            match: (_args, thread) => {
              if (thread?.threadId === midEarly.threadId) {
                h.fake.setThreadState(midEarly.threadId!, { status: "completed", itemCount: 5 });
                return true;
              }
              return false;
            },
          });

          const done2 = await h.runKey({
            runId: env2.runPaths.runId,
            runDir: env2.runPaths.runDir,
            repoRoot: env2.repoDir,
            baseSha: env2.repo.baseSha,
            expectedRequestSha256: env2.requestSha256,
            client: resumedInspectClient,
            waitPollTimeoutMs: 20,
            noProgressTimeoutMs: 60,
            wallTimeoutMs: 200,
            now: () => now2,
          });
          expect(firstResumedWaitA).toEqual({ threadId: midEarly.threadId!, baselineItemCount: 4 });
          expect(done2.status).toBe("skipped_no_contract");
          expect(replayJournal(env2.runPaths.journalPath).state.checkers[cidAEarly]?.status).toBe("completed");
        } finally {
          env2.cleanup();
        }
      },
    );
  });
});

describe("runKeyStage: Phase 4b protocol validation, seeded cross-check, and generator isolation (Fix I)", () => {

  test("Fix I R2: isolates per-author generator failures, enforces 1 vs 1.0 / bool Python parity, and pins subprocess env", async () => {
    const specOutput = makeContractSpec(
      makeFnEntry("num_kind", "num_kind(x: number) -> number", '{"x": number}', "number"),
      [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 2 }) }],
      { reason: "Numeric contract." },
    );

    await withStageHarness("fix-i-r2-gen-isolation", { requestText: "Return x.\n" }, async (h) => {
      const genASecret = "GEN_A_PRIVATE_STDERR_MARKER_777";
      const genAInitial = pyGen(
        "[{'layer': 'unit', 'rule': 'R1', 'input': {'x': 2}}]",
        [`if not a.seed.startswith('smoke:'):\n    sys.stderr.write('${genASecret}\\n'); sys.exit(2)`],
        "argparse, json, sys",
      );
      const genBEmpty = pyGen("[]");
      const validFloatGen = [
        "import argparse, json",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        'print(\'{"cases":[{"layer":"unit","rule":"R1","input":{"x":1.0}},{"layer":"unit","rule":"R1","input":{"x":3.0}}]}\')',
      ].join("\n");
      const oracleInt = pyOracle("1 if c['input']['x'] in (1, 3) else 2");
      const oracleFloat = pyOracle("1.0 if c['input']['x'] == 1 else (True if c['input']['x'] == 3 else 2)");

      const pyIdProc = Bun.spawnSync(
        [
          "python3",
          "-c",
          [
            "import hashlib, json, sys",
            "def canon(o): return json.dumps(o, sort_keys=True, separators=(',', ':'))",
            `ma, mb = ${JSON.stringify(h.lock.roles.key_writer_a.model)}, ${JSON.stringify(h.lock.roles.key_writer_b.model)}`,
            'inp = json.loads(\'{"x":3.0}\')',
            "p = [ma, mb, 'unit', canon(inp), 'R1', canon(1), 'R1', canon(True)]",
            "print('D-' + hashlib.sha256(canon(p).encode()).hexdigest()[:10])",
          ].join("\n"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(pyIdProc.exitCode).toBe(0);
      const expectedBoolDid = pyIdProc.stdout.toString("utf8").trim();

      let repairPromptA = "";
      let repairPromptB = "";
      let arbiterPromptFloat = "";
      h.fake.setOutputHandler(
        routeKeyOutputs({
          arbiter: ({ msg }) => {
            arbiterPromptFloat = msg;
            return {
              rulings: [{ id: expectedBoolDid, choice: "pick_b", reason: "Boolean true required for x=3.0." }],
              summary: "Picked bool true.",
            };
          },
          protocolRepair: ({ isA, msg }) => {
            if (isA) {
              repairPromptA = msg;
              return makeOracleArtifact(oracleInt, validFloatGen, "fixed gen A");
            }
            repairPromptB = msg;
            return makeOracleArtifact(oracleFloat, validFloatGen, "fixed gen B");
          },
          crossCheckRepair: ({ isA }) => makeOracleArtifact(isA ? oracleInt : oracleFloat, validFloatGen),
          phase4b: ({ isA }) =>
            isA ? makeOracleArtifact(oracleInt, genAInitial, "init A") : makeOracleArtifact(oracleFloat, genBEmpty, "init B"),
          spec: () => specOutput,
        }),
      );

      const res = await h.runKey({ oracleCrossCheckSeeds: 1 });
      expect(res.status).toBe("contract_required");
      if (res.status !== "contract_required") throw new Error("expected contract_required");
      expect(repairPromptA).toContain(genASecret);
      expect(repairPromptB).toContain("returned zero cases");
      expect(repairPromptB).not.toContain(genASecret);
      expect(arbiterPromptFloat).toContain(expectedBoolDid);
      expect(arbiterPromptFloat).toContain('"expected_a": 1,');
      expect(arbiterPromptFloat).toMatch(/"expected_b": true(?=\r?\n\s*\})/u);
      expect(arbiterPromptFloat).toContain('"input": {"x":3.0}');
      expect(arbiterPromptFloat).not.toContain('"input": {"x":1.0}');
      expect(res.lockedSpec?.oracleResolutions).toEqual({ [expectedBoolDid]: "B" });
      expect(statSync(res.lockedSpec!.resolutionsPath!).mode & 0o777).toBe(0o600);

      const envProbe = await runSubprocessWithTimeout({
        argv: [
          "python3",
          "-c",
          "import json, os; print(json.dumps({k: os.environ.get(k) for k in ['PYTHONHASHSEED','TZ','PYTHONUTF8','PYTHONDONTWRITEBYTECODE']}))",
        ],
        env: { PYTHONHASHSEED: "random", TZ: "America/New_York", PYTHONUTF8: "0" },
      });
      expect(envProbe.exitCode).toBe(0);
      expect(JSON.parse(envProbe.stdout)).toEqual({
        PYTHONHASHSEED: "0",
        TZ: "UTC",
        PYTHONUTF8: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      });
    });

    // Independent per-author repair budget on post-dedup coverage failure, cross-draw dedup, and stuck-child SIGKILL (all under the same shared 15s deadline).
    const twoRuleSpec = makeContractSpec(
      makeFnEntry("num_kind", "num_kind(x: number) -> number", '{"x": number}', "number"),
      [
        { layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 1 }) },
        { layer: "unit", rule: "R2", input_json: JSON.stringify({ x: 2 }) },
      ],
      { rules: ["R1", "R2"], reason: "Numeric contract." },
    );
    const oracleOk = pyOracle("c['input']['x']");

    await withStageHarness("fix-i-r2-per-author-repair-budget", { requestText: "Return x.\n" }, async (h) => {
      const genABad = "import sys\nsys.stderr.write('genA broke\\n'); sys.exit(2)\n";
      const genACollide = pyGen("[{'layer': 'unit', 'rule': 'R1', 'input': {'x': 9}}]");
      const genBInitial = pyGen("[{'layer': 'unit', 'rule': 'R2', 'input': {'x': 9}}]");
      const genBRepaired = pyGen("[{'layer': 'unit', 'rule': 'R2', 'input': {'x': 12}}]");
      let repairedA = 0;
      let repairedB = 0;
      const repairOrder: string[] = [];
      const repairPromptsB: string[] = [];

      h.fake.setOutputHandler(
        routeKeyOutputs({
          protocolRepair: ({ isA, msg }) => {
            if (isA) {
              repairedA += 1;
              repairOrder.push("A");
              return makeOracleArtifact(oracleOk, genACollide, "fixed A gen");
            }
            repairedB += 1;
            repairOrder.push("B");
            repairPromptsB.push(msg);
            return makeOracleArtifact(oracleOk, genBRepaired, "resolved collision in B gen");
          },
          phase4b: ({ isA }) => makeOracleArtifact(oracleOk, isA ? genABad : genBInitial),
          spec: () => twoRuleSpec,
        }),
      );

      const res = await h.runKey({ oracleCrossCheckSeeds: 1 });
      expect(res.status).toBe("contract_required");
      expect(repairedA).toBe(1);
      expect(repairedB).toBe(1);
      expect(repairOrder).toEqual(["A", "B"]);
      expect(repairPromptsB[0]).toContain("missed locked rule(s) after deduplication: R2");
    });

    const merged = await mergeRawCasesWithPython({
      draws: [
        { seed: "s1", sources: [JSON.stringify([{ layer: "unit", rule: "R1", input: { x: 7 } }])], includeInMerged: true },
        { seed: "s2", sources: [JSON.stringify([{ layer: "unit", rule: "R2", input: { x: 7 } }])], includeInMerged: true },
      ],
      requiredRules: [],
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) throw new Error("expected ok");
    expect(JSON.parse(merged.casesJson)).toEqual([
      { layer: "unit", rule: "R1", input: { x: 7 } },
      { layer: "unit", rule: "R2", input: { x: 7 } },
    ]);

    const tmp = mkdtempSync(join(tmpdir(), "fix-i-stuck-gen-"));
    try {
      const stuckGen = join(tmp, "stuck.py");
      const grandchildPidFile = join(tmp, "grandchild.pid");
      writeFileSync(
        stuckGen,
        [
          "import subprocess, sys, time",
          `grandchild_code = "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); open(sys.argv[1], 'w').write(str(__import__('os').getpid())); time.sleep(30)"`,
          `subprocess.Popen([sys.executable, '-c', grandchild_code, ${JSON.stringify(grandchildPidFile)}])`,
          "time.sleep(30)",
        ].join("\n") + "\n",
        "utf8",
      );
      const t0 = Date.now();
      const res = await validateSingleInputGenerator("python3", stuckGen, "smoke:g0", 1, 350);
      const elapsed = Date.now() - t0;
      expect(res).toEqual({
        ok: false,
        reason: `Input generator (python3 ${stuckGen}) timed out after 350ms (seed=smoke:g0).`,
      });
      expect(elapsed).toBeLessThan(3_500);

      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      let probeErr: NodeJS.ErrnoException | undefined;
      try {
        process.kill(grandchildPid, 0);
      } catch (err) {
        probeErr = err as NodeJS.ErrnoException;
      }
      expect(probeErr?.code).toBe("ESRCH");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
