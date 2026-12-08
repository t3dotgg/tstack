import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeytoolGrader, mergeRawCasesWithPython, runJsonProtocolCommand, runSubprocessWithTimeout } from "./grader.ts";
import { appendNextJournalEntry, replayJournal } from "./journal.ts";
import { validateCheckerOutput } from "./schemas.ts";
import { validateSingleInputGenerator } from "./stages.ts";
import { errorToStop } from "./stop.ts";
import { ThreadStalledError, TokenExpiredError } from "./t3.ts";
import { passingProofRunner, withPipelineScenario } from "./test_helpers/pipeline_scenario.ts";
import {
  SAMPLE_REQUEST,
  canonicalizeJson,
  catchError,
  createBarrier,
  createDeferred,
  extractProposalBlock,
  lockWithRole,
  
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
  
  withDocsHarness,
  withStageHarness,
} from "./test_helpers/stages_scenario.ts";

describe("runKeyStage: skip guards, cross-family rules, and crash-resume", () => {
});

describe("runKeyStage: two-phase spec locking, arbitration, and grade modes", () => {
  const doubleOraclePy = pyOracle("int(c['input']['n']) * 2");
  const makeOffsetGenPy = (offset: number) =>
    pyGen(`[{'layer': 'core', 'rule': 'R1', 'input': {'n': ${offset}}}, {'layer': 'core', 'rule': 'R2', 'input': {'n': ${offset + 10}}}]`);
  const entryPointA = makeFnEntry("doubleValue", "doubleValue(n: number): number", "{ n: integer }", "integer 2*n");
  const publicFixtures = [
    { layer: "core", rule: "R1", input_json: '{"n": 3}' },
    { layer: "core", rule: "R2", input_json: '{"n": 7}' },
  ];

  test("Fix A disagreement: rejects same-family arbiter and locks canonical spec via third-family arbiter", async () => {
    const entryPointB = { ...entryPointA, name: "multiplyByTwo" };
    await withStageHarness(
      "fix-a-arbiter",
      {
        outputHandler: routeKeyOutputs({
          arbiter: ({ msg }) => {
            expect(msg).not.toContain("Unverified Builder Claims");
            const digestAMatch = msg.match(/- Proposal A digest: `([0-9a-f]{64})`/u);
            const digestBMatch = msg.match(/- Proposal B digest: `([0-9a-f]{64})`/u);
            expect(digestAMatch).not.toBeNull();
            expect(digestBMatch).not.toBeNull();
            const propAMatch = extractProposalBlock(msg, "A");
            const propBMatch = extractProposalBlock(msg, "B");
            expect(propAMatch).not.toBeNull();
            expect(propBMatch).not.toBeNull();
            const expectedProposalA = {
              role: "key_writer_a",
              grade_mode: "oracle-grade",
              entry_point: entryPointA,
              rules: ["R1", "R2"],
              base_runner: null,
              public_fixtures: [
                { layer: "core", rule: "R1", input: { n: 3 } },
                { layer: "core", rule: "R2", input: { n: 7 } },
              ],
              reason: "Deterministic transform.",
            };
            const expectedProposalB = { ...expectedProposalA, role: "key_writer_b", entry_point: entryPointB };
            expect(JSON.parse(propAMatch![1]!)).toEqual(expectedProposalA);
            expect(JSON.parse(propBMatch![1]!)).toEqual(expectedProposalB);
            expect(digestAMatch![1]).toBe(sha256Hex(canonicalizeJson(expectedProposalA)));
            expect(digestBMatch![1]).toBe(sha256Hex(canonicalizeJson(expectedProposalB)));
            return {
              ruling: "select_a",
              grade_mode: "oracle-grade",
              entry_point: entryPointA,
              rules: ["R1", "R2"],
              public_fixtures: publicFixtures,
              base_runner: null,
              reason: "doubleValue matches request terminology.",
            };
          },
          phase4b: ({ isA }) =>
            makeOracleArtifact(doubleOraclePy, makeOffsetGenPy(isA ? 1 : 4), "oracle built against arbitrated entry point"),
          spec: ({ isA }) =>
            makeContractSpec(isA ? entryPointA : entryPointB, publicFixtures, {
              rules: ["R1", "R2"],
              reason: "Deterministic transform.",
            }),
        }),
      },
      async (h) => {
        const badArbiterLock = lockWithRole(h.lock, "arbiter", { ...h.lock.roles.key_writer_b });
        await expect(h.runKey({ runId: `${h.runId}-bad`, lock: badArbiterLock })).rejects.toThrow(
          /Third-family arbiter violation/u,
        );

        const env2 = makeTempEnv("fix-a-arbiter-ok");
        try {
          const res = await h.runKeyForEnv(env2);
          expect(res.status).toBe("contract_required");
          if (res.status !== "contract_required") throw new Error("expected contract_required");
          expect(res.lockedSpec?.arbitrated).toBe(true);
          expect(res.lockedSpec?.entryPoint.name).toBe("doubleValue");
        } finally {
          env2.cleanup();
        }
      },
    );
  });

  test("Fix A old-code-grade: probes baseSha (even when HEAD breaks it), honors oracle-grade override, and falls back when missing", async () => {
    const repoEnv = makeTempEnv("fix-a-old-code");
    mkdirSync(join(repoEnv.repoDir, "scripts"), { recursive: true });
    const baseWithRunner = repoEnv.repo.commitChange("scripts/base_runner.py", `${doubleOraclePy}\n`, "add base runner");
    repoEnv.repo.commitChange("scripts/base_runner.py", "import sys; sys.exit(99)\n", "break runner on HEAD");
    const workingBaseRunner = { runtime: "python3" as const, entry: "scripts/base_runner.py", argv: ["scripts/base_runner.py"] };
    const missingBaseRunner = { runtime: "python3" as const, entry: "scripts/nonexistent.py", argv: ["scripts/nonexistent.py"] };

    const runModeCase = (
      label: string,
      baseRunner: typeof workingBaseRunner,
    ) =>
      withStageHarness(
        label,
        {
          outputHandler: routeKeyOutputs({
            phase4b: ({ isA, msg }) => {
              expect(msg).not.toContain('status: "contract"');
              return makeOracleArtifact(
                msg.includes("Locked grade mode: `old-code-grade`") ? "" : doubleOraclePy,
                makeOffsetGenPy(isA ? 3 : 6),
              );
            },
            spec: () =>
              makeContractSpec(entryPointA, publicFixtures, {
                rules: ["R1", "R2"],
                reason: "Regression port against base.",
                grade_mode: "old-code-grade",
                base_runner: baseRunner,
              }),
          }),
        },
        async (h) => ({
          res: await h.runKey({ repoRoot: repoEnv.repoDir, baseSha: baseWithRunner }),
          launches: h.fake.launchedThreads.length,
          runDir: h.runDir,
        }),
      );

    try {
      const kept = await runModeCase("fix-a-old-code-keep", workingBaseRunner);
      expect(kept.res.status).toBe("contract_required");
      if (kept.res.status !== "contract_required") throw new Error("expected contract_required");
      expect(kept.res.lockedSpec?.gradeMode).toBe("old-code-grade");
      expect(kept.res.lockedSpec?.baseRunner?.entry).toBe("scripts/base_runner.py");
      expect(kept.res.lockedSpec?.inputGenCommand).toBe(pythonShellCmd(join(kept.runDir, "oracles", "input-gen-wrapper.py")));
      expect(kept.launches).toBe(3);

      const fallback = await runModeCase("fix-a-old-code-fallback", missingBaseRunner);
      expect(fallback.res.status).toBe("contract_required");
      if (fallback.res.status !== "contract_required") throw new Error("expected contract_required");
      expect(fallback.res.lockedSpec?.gradeMode).toBe("oracle-grade");
      expect(fallback.res.lockedSpec?.baseRunner).toBeUndefined();
      expect(fallback.res.lockedSpec?.oracleFiles).toHaveLength(2);
      expect(fallback.launches).toBe(4);
    } finally {
      repoEnv.cleanup();
    }
  });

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
  test("executes Phase 4a and Phase 4b key writers in parallel (barrier-proven) with single MCP handshake", async () => {
    const entryPoint = makeFnEntry("doubleValue", "doubleValue(n: number): number", "{ n: number }", "number");
    const oraclePy = pyOracle("c['input']['n'] * 2");
    await withStageHarness(
      "fix-c-parallel-barrier",
      {
        requestText: "Add doubleValue(n: number): number returning n * 2.\n",
        autoInit: false,
        fake: { requireInitializedNotification: true, onInitializedNotification: () => Bun.sleep(25) },
        outputHandler: routeKeyOutputs({
          phase4b: ({ isA }) =>
            makeOracleArtifact(oraclePy, pyGen(`[{'layer': 'core', 'rule': 'R1', 'input': {'n': ${isA ? 11 : 13}}}]`), "parallel phase 4b oracle"),
          spec: () =>
            makeContractSpec(entryPoint, [{ layer: "core", rule: "R1", input_json: '{"n": 5}' }], {
              reason: "Deterministic doubling contract.",
            }),
        }),
      },
      async (h) => {
        const phase4aBarrier = createBarrier(2);
        const phase4bBarrier = createBarrier(2);
        const threadPhase = new Map<string, "4a" | "4b">();
        const barrierClient = h.wrapClient(async (name, args, _thread, next) => {
          if (name === "t3_thread_launch") {
            const phase: "4a" | "4b" = String(args.clientRequestId ?? "").includes(":key:oracle:") ? "4b" : "4a";
            const res = await next();
            if (typeof res.threadId === "string") threadPhase.set(res.threadId, phase);
            (phase === "4a" ? phase4aBarrier : phase4bBarrier).arrive();
            return res;
          }
          if (name === "t3_thread_wait") {
            const phase = threadPhase.get(String(args.threadId ?? ""));
            if (phase === "4a") await phase4aBarrier.waitOrFail("Phase 4a key writers");
            if (phase === "4b") await phase4bBarrier.waitOrFail("Phase 4b oracle authors");
          }
          return next();
        });

        const res = await h.runKey({ client: barrierClient });
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(res.lockedSpec?.entryPoint).toEqual(entryPoint);
        expect(res.lockedSpec?.oracleFiles).toHaveLength(2);
        expect(h.fake.launchedThreads).toHaveLength(4);
        expect(h.fake.projects.size).toBe(0);
        expect(h.fake.handshakeCounts).toEqual({ initialize: 1, initializedNotification: 1, uninitializedToolCalls: 0 });

        const parsed = h.journal();
        expect(parsed.truncatedTail).toBe(false);
        const expectedWriterCids = [
          h.cid(`key:key_writer_a:${h.baseSha}`),
          h.cid(`key:key_writer_b:${h.baseSha}`),
          h.cid(`key:oracle:key_writer_a:${h.baseSha}`),
          h.cid(`key:oracle:key_writer_b:${h.baseSha}`),
        ].sort();
        const cidsByType = (type: string) =>
          parsed.entries
            .filter((e) => e.type === type)
            .map((e) => String((e.payload as { clientRequestId?: string }).clientRequestId ?? ""))
            .sort();
        expect(cidsByType("checker_started")).toEqual(expectedWriterCids);
        expect(cidsByType("checker_completed")).toEqual(expectedWriterCids);
        expect(parsed.entries.filter((e) => e.type === "key_stage_decided")).toHaveLength(1);
      },
    );
  });

  test("cleans up non-failed polling sibling on permanent failure while preserving failed writer project", async () => {
    await withDocsHarness("fix-c-permanent-failure-cleanup", async (h) => {
      const bStarted = createDeferred();
      h.injectWaitFault("key_writer_a", { kind: "tool_error", message: "Permanent provider error on key_writer_a" });
      h.injectWaitHold("key_writer_b", () => bStarted.resolve());
      const gatedClient = h.wrapClient(async (name, _args, thread, next) => {
        if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) await bStarted.promise;
        return next();
      });

      await expect(h.runKey({ client: gatedClient, waitPollTimeoutMs: 25 })).rejects.toThrow(
        /Permanent provider error on key_writer_a/u,
      );

      const callsAfterFail = h.fake.calls.length;
      await Bun.sleep(60);
      expect(h.fake.calls.length).toBe(callsAfterFail);
      expect(h.fake.createdProjects).toHaveLength(2);
      const projA = h.project("key-writer-a");
      const projB = h.project("key-writer-b");
      expect(typeof projA.workspaceRoot).toBe("string");
      expect(projA.workspaceRoot!.length).toBeGreaterThan(0);
      expect(typeof projB.workspaceRoot).toBe("string");
      expect(projB.workspaceRoot!.length).toBeGreaterThan(0);
      expect(h.fake.projects.size).toBe(1);
      expect(h.fake.deletedProjectIds).toEqual([projB.id]);
      expect(h.fake.projects.has(projA.id)).toBe(true);
      expect(h.fake.projects.has(projB.id)).toBe(false);
      expect(existsSync(projA.workspaceRoot!)).toBe(true);
      expect(existsSync(projB.workspaceRoot!)).toBe(false);

      expect(Object.values(h.replay().checkers)).toHaveLength(2);
      const recA = h.checker("key_writer_a");
      const recB = h.checker("key_writer_b");
      expect(recA.status).toBe("failed");
      expect(recA.projectPreserved).toBe(true);
      expect(recA.cleanedUp).toBe(false);
      expect(recB.cleanedUp).toBe(true);
    }, () => makeNoContract("B sees docs only."));
  });

  test("reconciles cleanup when approval stall settles before sibling's permanent failure", async () => {
    await withDocsHarness("fix-c-stall-then-permanent-fail", async (h) => {
      const bWaitThrew = createDeferred();
      const aStallSettled = createDeferred();
      const eventOrder: string[] = [];

      h.injectWaitFault("key_writer_a", { kind: "stalled_on_approval", pendingRequestCount: 1, threadStatus: "running" });
      h.injectWaitFault("key_writer_b", { kind: "tool_error", message: "Permanent provider error on key_writer_b" });
      const orderedClient = h.wrapClient(async (name, args, thread, next) => {
        if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) await bWaitThrew.promise;
        if (name === "t3_thread_read" && thread?.title.includes("key_writer_b")) {
          await aStallSettled.promise;
          eventOrder.push("b_post_error_diag");
        }
        try {
          const res = await next();
          if (name === "t3_thread_read" && args.view === "messages" && thread?.title.includes("key_writer_a")) {
            setTimeout(() => {
              eventOrder.push("a_stall_settled");
              aStallSettled.resolve();
            }, 10);
          }
          return res;
        } catch (err) {
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) bWaitThrew.resolve();
          throw err;
        }
      });

      await expect(h.runKey({ client: orderedClient, waitPollTimeoutMs: 25 })).rejects.toThrow(
        /Permanent provider error on key_writer_b/u,
      );

      expect(eventOrder[0]).toBe("a_stall_settled");
      expect(eventOrder[1]).toBe("b_post_error_diag");
      expect(h.fake.createdProjects).toHaveLength(2);
      const projA = h.project("key-writer-a");
      const projB = h.project("key-writer-b");
      expect(h.fake.projects.size).toBe(1);
      expect(h.fake.deletedProjectIds).toEqual([projA.id]);
      expect(h.fake.projects.has(projA.id)).toBe(false);
      expect(h.fake.projects.has(projB.id)).toBe(true);
      expect(typeof projA.workspaceRoot).toBe("string");
      expect(projA.workspaceRoot!.length).toBeGreaterThan(0);
      expect(existsSync(projA.workspaceRoot!)).toBe(false);
      expect(typeof projB.workspaceRoot).toBe("string");
      expect(projB.workspaceRoot!.length).toBeGreaterThan(0);
      expect(existsSync(projB.workspaceRoot!)).toBe(true);

      expect(Object.values(h.replay().checkers)).toHaveLength(2);
      const recA = h.checker("key_writer_a");
      const recB = h.checker("key_writer_b");
      expect(recA.cleanedUp).toBe(true);
      expect(recB.status).toBe("failed");
      expect(recB.projectPreserved).toBe(true);
      expect(recB.cleanedUp).toBe(false);
    }, () => makeNoContract("A sees docs only."));
  });

  test("keeps permanent failure primary over expired token/cleanup outage and drains deferred cleanup on reauth", async () => {
    await withDocsHarness("fix-c-token-vs-perm-fail", async (h) => {
      let tokenExpired = false;
      const bStarted = createDeferred();
      const aTokenFailed = createDeferred();
      const bFailed = createDeferred();
      h.injectWaitFault("key_writer_b", { kind: "tool_error", message: "Permanent provider error on key_writer_b" });
      const tokenClient = h.wrapClient(async (name, _args, thread, next) => {
        if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) {
          await bStarted.promise;
          tokenExpired = true;
          aTokenFailed.resolve();
          await bFailed.promise;
          throw new TokenExpiredError("token expired during A wait", { rpcName: "t3_thread_wait" });
        }
        if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) {
          bStarted.resolve();
          await aTokenFailed.promise;
          try {
            return await next();
          } finally {
            bFailed.resolve();
          }
        }
        if (tokenExpired && (name === "t3_project_delete" || name === "t3_project_list")) {
          throw new TokenExpiredError("token expired during cleanup", { rpcName: name });
        }
        return next();
      });

      const caught = await catchError(() => h.runKey({ client: tokenClient, waitPollTimeoutMs: 25 }));
      expect(caught).not.toBeInstanceOf(TokenExpiredError);
      const originalWriterBError = (caught as Error).message;
      expect(originalWriterBError).toMatch(/Permanent provider error on key_writer_b/u);
      const expectedRetryError = `Checker '${h.cid(`key:key_writer_b:${h.baseSha}`)}' already failed (${originalWriterBError}); start a new attempt with a fresh clientRequestId.`;

      expect(h.fake.projects.size).toBe(2);
      const midState = h.replay();
      const deferredCheckers = Object.values(midState.checkers).filter((c) => Boolean(c.cleanupDeferredError));
      expect(deferredCheckers).toHaveLength(1);
      expect(deferredCheckers[0]!.role).toBe("key_writer_a");
      expect(midState.warnings.filter((w) => w.includes("Deferred checker cleanup"))).toHaveLength(1);

      const failingDeleteClient = h.wrapClient(async (name, _args, _thread, next) => {
        if (name === "t3_project_delete") throw new Error("Cleanup service temporarily unavailable");
        return next();
      });
      const outageRetryErr = await catchError(() => h.runKey({ client: failingDeleteClient, waitPollTimeoutMs: 25 }));
      expect((outageRetryErr as Error).message).toBe(expectedRetryError);
      expect(h.replay().warnings.filter((w) => w.includes("Deferred checker cleanup"))).toHaveLength(1);

      const recoveredRetryErr = await catchError(() => h.runKey({ waitPollTimeoutMs: 25 }));
      expect((recoveredRetryErr as Error).message).toBe(expectedRetryError);
      expect(h.fake.projects.size).toBe(1);
      expect(h.fake.deletedProjectIds).toHaveLength(1);
      const afterReauth = h.replay();
      expect(afterReauth.warnings.filter((w) => w.includes("Deferred checker cleanup"))).toHaveLength(0);
      const finalA = h.checker("key_writer_a");
      const finalB = h.checker("key_writer_b");
      expect(finalA.cleanedUp).toBe(true);
      expect(finalA.cleanupDeferredError).toBeUndefined();
      expect(finalB.status).toBe("failed");
      expect(finalB.projectPreserved).toBe(true);
      expect(finalB.cleanedUp).toBe(false);
      expect(finalB.cleanupDeferredError).toBeUndefined();
      expect(h.fake.projects.has(finalB.projectId!)).toBe(true);
    }, () => makeNoContract("A sees docs only."));
  });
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

  test("#106: non-finite numbers stop key and grade as classified errors naming the case; huge integers still pass", async () => {
    const specOutput = makeContractSpec(
      makeFnEntry("bonus", "bonus(x: number) -> number", '{"x": number}', "number"),
      [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 2 }) }],
    );
    const bigInt = "9".repeat(401);
    const genPrinting = (inputJson: string) =>
      [
        "import argparse",
        "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); ap.parse_args()",
        `print('{"cases":[{"layer":"unit","rule":"R1","input":${inputJson}}]}')`,
      ].join("\n");
    await withStageHarness("t106-nonfinite-input", { requestText: "Reject a bonus that is not finite.\n" }, async (h) => {
      const overflowGen = genPrinting('{"x":1e999}');
      h.fake.setOutputHandler(
        routeKeyOutputs({
          protocolRepair: ({ isA }) => makeOracleArtifact(pyOracle(isA ? "1" : "2"), overflowGen),
          phase4b: ({ isA }) => makeOracleArtifact(pyOracle(isA ? "1" : "2"), overflowGen),
          spec: () => specOutput,
        }),
      );
      // Key stage: a classified, resumable stop naming the case, not a SyntaxError from the cross-check.
      const res = await h.runKey({ oracleCrossCheckSeeds: 1 });
      expect(res.status).toBe("key_oracle_protocol_failed");
      if (res.status !== "key_oracle_protocol_failed") throw new Error("expected key_oracle_protocol_failed");
      expect(res.reason).toContain("cases[0].input.x is a number literal that overflows to infinity");

      // Grade-time draws go through the driver's input-gen wrapper, which refuses the same input with the marker.
      const wrapper = join(h.runDir, "oracles", "input-gen-wrapper.py");
      const drawn = Bun.spawnSync(["python3", wrapper, "--seed", "grade-1", "--attempt", "1"], { stdout: "pipe", stderr: "pipe" });
      expect(drawn.exitCode).toBe(2);
      expect(drawn.stderr.toString("utf8")).toContain("fullsend:non-finite-number: generator");
      expect(drawn.stderr.toString("utf8")).toContain("case #0 input.x is not a finite number");

      // keytool's failure on that draw, and a disagreement report carrying bare Infinity, are classified stops.
      const keytoolOutputs = [
        { exitCode: 2, stdout: "", stderr: `keytool: input-gen failed (exit 2): ${drawn.stderr.toString("utf8")}` },
        { exitCode: 3, stdout: '{\n  "status": "DISAGREEMENTS",\n  "disagreements": [\n    {\n      "id": "D-0123456789",\n      "input": {\n        "id": "customer-123"\n      },\n      "expected_a": Infinity,\n      "expected_b": 2\n    }\n  ]\n}', stderr: "" },
      ];
      for (const out of keytoolOutputs) {
        const grader = new KeytoolGrader({ runnerCommand: "python3 runner.py", inputGen: `python3 ${wrapper}`, runCommand: async () => out });
        const err = await catchError(() =>
          grader.grade({
            runId: h.runId,
            repoRoot: h.repoDir,
            baseCommitSha: h.baseSha,
            headCommitSha: h.headSha1,
            requestSha256: h.requestSha256,
            oracles: [
              { id: "oracle_a", family: "openai", provider: "codex", model: "m-a", runnerCommand: ["python3", "oracle_a.py"], oracleSha256: "1" },
              { id: "oracle_b", family: "google", provider: "gemini", model: "m-b", runnerCommand: ["python3", "oracle_b.py"], oracleSha256: "2" },
            ],
            trackedFiles: [],
            attempt: 1,
          }),
        );
        const stop = errorToStop("grade", h.runId, err, { runDir: h.runDir, nextSeq: () => 1, writeAtomic: () => {} });
        expect(stop.stopReason).toBe("non_finite_number");
        expect(stop.question).toContain(out.exitCode === 2 ? "case #0 input.x" : "disagreement D-0123456789 has expected_a");
      }

      // A public fixture that would reach the oracles as null is refused by name.
      expect(() =>
        validateCheckerOutput("key_writer_a", makeContractSpec(specOutput.entry_point, [{ layer: "unit", rule: "R1", input_json: '{"x":1e999}' }])),
      ).toThrow("public_fixtures[0].input_json has input.x that is not a finite number");

      // Integers are exact in Python, so a 401-digit integer still passes generator and oracle checks.
      const bigGen = join(h.runDir, "big_gen.py");
      writeFileSync(bigGen, genPrinting(`{"x":${bigInt}}`));
      const genRes = await validateSingleInputGenerator("python3", bigGen, "s:g0", 1);
      expect(genRes.ok).toBe(true);
      const expectedBigOracleJson = `{"status":"ok","results":[{"ok":true,"value":${bigInt}}]}`;
      const oracleRes = await runJsonProtocolCommand({
        argv: ["python3", "-c", `print(${JSON.stringify(expectedBigOracleJson)})`],
        cwd: h.runDir,
        fixtures: [{ layer: "unit", rule: "R1", input: { x: 2 } }],
      });
      expect(oracleRes.ok).toBe(true);
      if (oracleRes.ok) expect(oracleRes.rawStdout).toBe(expectedBigOracleJson);
      // keytool reads only results[i].value, so an overflow in a field it ignores is not refused.
      const ignoredField = await runJsonProtocolCommand({
        argv: ["python3", "-c", `print('{"status":"ok","results":[{"ok":true,"value":1,"metadata":{"p":1e999}}]}')`],
        cwd: h.runDir,
        fixtures: [{ layer: "unit", rule: "R1", input: { x: 2 } }],
      });
      expect(ignoredField.ok).toBe(true);
    });

    // End-to-end grade: non-finite disagreement preserves draw seed across resume, and legacy locked
    // runs validate draws before they can reach a strict JSON oracle.
    const finiteGen = genPrinting('{"x":2}');
    const nodeRunner =
      'import { readFileSync } from "node:fs";\nconst cases = JSON.parse(readFileSync(0, "utf8")).cases;\nconsole.log(JSON.stringify({ status: "ok", results: cases.map(() => ({ ok: true, value: 1 })) }));\n';
    const scenarioRoot = mkdtempSync(join(tmpdir(), "t106-grade-"));
    try {
      await withPipelineScenario(
        scenarioRoot,
        "seed-and-legacy",
        {
          branch: "feat/t106",
          initialCommit: { file: "grade_runner.mjs", content: nodeRunner, message: "add grade runner" },
          fakeT3: {
            outputHandler: routeKeyOutputs({
              phase4b: () => makeOracleArtifact(pyOracle("1"), finiteGen),
              spec: () => specOutput,
            }),
          },
        },
        async (s) => {
          const keytoolLogPath = join(s.caseDir, "keytool-calls.jsonl");
          const modePath = join(s.caseDir, "keytool-mode.txt");
          writeFileSync(modePath, "disagree");
          const fakeKeytoolPath = join(s.caseDir, "fake_keytool_106.py");
          writeFileSync(
            fakeKeytoolPath,
            `#!/usr/bin/env python3
import json, shlex, subprocess, sys
args = sys.argv[1:]
get_one = lambda f: args[args.index(f) + 1] if f in args else ''
mode = open(${JSON.stringify(modePath)}).read().strip()
seed_arg = get_one('--seed')
seed = seed_arg or 'seed-nonfinite-1'
input_gen = get_one('--input-gen')
open(${JSON.stringify(keytoolLogPath)}, 'a').write(json.dumps({'mode': mode, 'seed_arg': seed_arg, 'input_gen': input_gen}) + '\\n')
if mode == 'disagree':
    if seed == 'seed-nonfinite-1':
        sys.stdout.write('{"status":"DISAGREEMENTS","draw_seed":"seed-nonfinite-1","disagreements":[{"id":"D-9999999999","input":{"x":2},"expected_a":Infinity,"expected_b":2}]}\\n')
        sys.exit(3)
    print(json.dumps({'accepted': True, 'commit_sha': get_one('--commit-sha'), 'draw_seed': seed, 'inputs_sha256': 'a' * 64, 'key_sha256': 'b' * 64, 'failing_rules': [], 'canary_leaked': False}))
    sys.exit(0)
gp = subprocess.run([*shlex.split(input_gen), '--seed', seed, '--attempt', get_one('--attempt') or '1'], capture_output=True, text=True)
if gp.returncode != 0:
    sys.stderr.write(f'keytool: input-gen failed (exit {gp.returncode}): {gp.stderr or gp.stdout}\\n')
    sys.exit(2)
# Simulate a strict JSON oracle receiving the raw drawn payload: bare Infinity would fail JSON.parse.
sys.stderr.write('keytool: strict JSON oracle crashed on non-JSON input\\n')
sys.exit(2)
`,
            { mode: 0o700 },
          );
          chmodSync(fakeKeytoolPath, 0o700);

          const init = s.initRun({ requestBytes: Buffer.from("Reject a bonus that is not finite.\n", "utf8"), mode: "full" });
          const commonOpts = {
            env: { ...process.env, TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath },
            oracleCrossCheckSeeds: 1,
            buildRunner: () => ({
              headSha: s.headSha,
              branch: "feat/t106",
              gradeRunner: { runtime: "node" as const, entry: "grade_runner.mjs", argv: [] },
            }),
            proofRunner: passingProofRunner(["true"], "proof ok"),
          };

          const stopped1 = await s.run(commonOpts);
          expect(stopped1.status).toBe("stopped");
          expect(stopped1.runStopped?.stopReason).toBe("non_finite_number");
          expect(stopped1.runStopped?.drawSeed).toBe("seed-nonfinite-1");
          expect(stopped1.pinnedGradeDraws?.[`${s.headSha}:1`]).toBe("seed-nonfinite-1");

          // Resuming must replay the exact pinned seed rather than drawing a new batch.
          const stopped2 = await s.run(commonOpts);
          expect(stopped2.status).toBe("stopped");
          expect(stopped2.runStopped?.stopReason).toBe("non_finite_number");
          expect(stopped2.runStopped?.drawSeed).toBe("seed-nonfinite-1");

          // Legacy already-locked run: overwrite input-gen-wrapper.py with a pre-#106 wrapper that has no
          // non-finite guard and emits bare Infinity from 1e999; verify.ts must catch it before oracles run.
          const legacyWrapper = join(init.runPaths.runDir, "oracles", "input-gen-wrapper.py");
          writeFileSync(
            legacyWrapper,
            '#!/usr/bin/env python3\nimport json\nprint(json.dumps(json.loads(\'{"cases":[{"layer":"unit","rule":"R1","input":{"x":1e999}}]}\')))\n',
            { mode: 0o700 },
          );
          chmodSync(legacyWrapper, 0o700);
          writeFileSync(modePath, "legacy-draw");

          const stopped3 = await s.run(commonOpts);
          expect(stopped3.status).toBe("stopped");
          expect(stopped3.runStopped?.stopReason).toBe("non_finite_number");
          expect(stopped3.runStopped?.drawSeed).toBe("seed-nonfinite-1");
          expect(stopped3.runStopped?.question).toContain("case #0 input.x is not a finite number");

          const ktCalls = readFileSync(keytoolLogPath, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { mode: string; seed_arg: string; input_gen: string });
          expect(ktCalls.map((c) => c.seed_arg)).toEqual(["", "seed-nonfinite-1", "seed-nonfinite-1"]);
          expect(ktCalls[2]!.input_gen).toContain("input-gen-finite-guard.py");
        },
      );
    } finally {
      rmSync(scenarioRoot, { recursive: true, force: true });
    }
  });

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
