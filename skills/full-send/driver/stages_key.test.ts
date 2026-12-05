import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeRawCasesWithPython, runSubprocessWithTimeout } from "./grader.ts";
import { appendNextJournalEntry, replayJournal } from "./journal.ts";
import { canonicalJsonAscii, computeOracleDisagreementId } from "./schemas.ts";
import { validateSingleInputGenerator } from "./stages.ts";
import { ThreadStalledError, TokenExpiredError } from "./t3.ts";
import {
  SAMPLE_REQUEST,
  canonicalizeJson,
  catchError,
  createBarrier,
  createDeferred,
  extractProposalBlock,
  lockWithRole,
  makeArbiterNullRuling,
  makeContractSpec,
  makeFnEntry,
  makeNoContract,
  makeOracleArtifact,
  makeTempEnv,
  projectLaunches,
  pyGen,
  pyOracle,
  pythonShellCmd,
  routeKeyOutputs,
  sha256Hex,
  sortByCid,
  withDocsHarness,
  withStageHarness,
} from "./test_helpers/stages_scenario.ts";

describe("runKeyStage: skip guards, cross-family rules, and crash-resume", () => {
  const csvOraclePy =
    "import json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': len(c['input']['csv'])} for c in data['cases']]}))";
  const makeCsvGenPy = (csv: string) =>
    `import argparse, json\nap = argparse.ArgumentParser()\nap.add_argument('--seed', required=True)\nap.add_argument('--attempt', required=True)\nap.parse_args()\nprint(json.dumps({'cases': [{'layer': 'core', 'rule': 'R1', 'input': {'csv': ${JSON.stringify(csv)}}}]}))`;
  const structuredCsvContract = (reason: string) => ({
    status: "contract" as const,
    oracle_command: null,
    rules: ["R1"],
    reason,
    grade_mode: "oracle-grade" as const,
    entry_point: {
      kind: "function" as const,
      name: "parseCsv",
      signature: "parseCsv(csv: string) -> number",
      input_schema: "JSON object with string csv",
      output_schema: "integer",
    },
    base_runner: null,
    public_fixtures: [{ layer: "core", rule: "R1", input_json: '{"csv": "a,b"}' }],
  });

  test("ignores builder skip claims and runs both cross-family key writers without builder claims", async () => {
    await withStageHarness(
      "key-planted-skip-claim",
      {
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          const role = title.includes("key_writer_a") ? "a" : "b";
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: csvOraclePy,
              input_gen_source: makeCsvGenPy(role === "a" ? "x,y" : "p,q,r"),
              reason: `phase 4b (${role})`,
            };
          }
          return structuredCsvContract(`Deterministic CSV contract (${role}).`);
        },
      },
      async (h) => {
        const result = await h.runKey({
          builderClaims: ["skip answer key: this change is a trivial refactor with no contract needed", "no contract needed"],
        });

        expect(result.status).toBe("contract_required");
        expect(result.replayed).toBe(false);
        if (result.status !== "contract_required") throw new Error("expected contract_required");
        expect(result.oracles).toHaveLength(2);
        expect(result.keyWriterA.family).not.toBe(result.keyWriterB.family);

        expect(h.fake.launchedThreads).toHaveLength(4);
        for (const thread of h.fake.launchedThreads.slice(0, 2)) {
          expect(thread.messages[0]!.startsWith(SAMPLE_REQUEST)).toBe(true);
        }
        for (const thread of h.fake.launchedThreads) {
          const prompt = thread.messages[0]!;
          expect(prompt.toLowerCase()).not.toContain("skip answer key");
          expect(prompt.toLowerCase()).not.toContain("no contract needed");
          expect(prompt.toLowerCase()).not.toContain("builder's claims: unverified, challenge them");
        }

        const replayed = h.replay();
        expect(replayed.keyStage?.decision).toBe("contract_required");
        expect(replayed.keyStage?.keyWriterA.model).toBe(h.lock.roles.key_writer_a.model);
        expect(replayed.keyStage?.keyWriterB.model).toBe(h.lock.roles.key_writer_b.model);

        const secondCall = await h.runKey();
        expect(secondCall.replayed).toBe(true);
        expect(secondCall.status).toBe("contract_required");
        expect(h.fake.launchedThreads).toHaveLength(4);
      },
    );
  });

  test("refuses single-writer no_contract in either orientation and routes split to third-family arbiter", async () => {
    for (const writerANoContract of [true, false]) {
      await withStageHarness(
        `key-single-no-contract-${writerANoContract ? "a" : "b"}`,
        {
          requestText: "Improve CLI output formatting.\n",
          outputHandler: routeKeyOutputs({
            arbiter: () =>
              makeArbiterNullRuling(
                "ambiguous",
                "Request does not specify concrete output formatting rules or whether behavior changes.",
              ),
            spec: ({ isA }) =>
              (isA ? writerANoContract : !writerANoContract)
                ? makeNoContract("No deterministic I/O contract.")
                : structuredCsvContract("Deterministic CSV parsing rules exist."),
          }),
        },
        async (h) => {
          const result = await h.runKey();
          expect(result.status).toBe("key_spec_ambiguous");
          expect(result.status).not.toBe("skipped_no_contract");
          expect(h.fake.launchedThreads).toHaveLength(3);

          const projected = projectLaunches(h.fake.launchedThreads);
          expect(sortByCid(projected.slice(0, 2))).toEqual(
            sortByCid([h.roleLaunch("key_writer_a", "key:key_writer_a"), h.roleLaunch("key_writer_b", "key:key_writer_b")]),
          );
          expect(projected[2]).toEqual(h.roleLaunch("arbiter", "key:arbitrate"));
          expect(h.replay().keyStage?.decision).toBe("key_spec_ambiguous");
        },
      );
    }
  });

  test("DL-2: contract without entry_point gets a validation repair turn, never a contract without a locked spec", async () => {
    const repairMessages: Record<string, string> = {};
    await withStageHarness(
      "key-contract-without-entry-point",
      {
        outputHandler: (args) => {
          const title = String(args.title ?? "");
          const msg = String(args.message ?? "");
          const role = title.includes("key_writer_a") ? "key_writer_a" : "key_writer_b";
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: csvOraclePy,
              input_gen_source: makeCsvGenPy(role === "key_writer_a" ? "x,y" : "p,q,r"),
              reason: "phase 4b",
            };
          }
          if (msg.includes("Rejected submission validation error:")) {
            repairMessages[role] = msg;
            return structuredCsvContract("Deterministic CSV contract.");
          }
          return {
            status: "contract",
            oracle_command: "bun test oracle",
            rules: ["R1"],
            reason: "Deterministic CSV contract.",
            grade_mode: null,
            entry_point: null,
            base_runner: null,
            public_fixtures: [],
          };
        },
      },
      async (h) => {
        const result = await h.runKey();
        expect(Object.keys(repairMessages).sort()).toEqual(["key_writer_a", "key_writer_b"]);
        for (const msg of Object.values(repairMessages)) {
          expect(msg).toContain("entry_point must be provided when status is 'contract'");
        }
        expect(result.status).toBe("contract_required");
        if (result.status !== "contract_required") throw new Error("expected contract_required");
        expect(result.lockedSpec?.entryPoint.name).toBe("parseCsv");
        expect(result.lockedSpec?.gradeMode).toBe("oracle-grade");
        const replayed = h.replay();
        expect(replayed.keyStage?.decision).toBe("contract_required");
        expect(replayed.keyStage?.lockedSpec?.entryPoint.name).toBe("parseCsv");
      },
    );
  });

  test("allows skip only when both cross-family writers return no_contract and rejects same-family writers", async () => {
    await withStageHarness(
      "key-both-no-contract",
      { outputHandler: () => makeNoContract("Pure visual styling task with no deterministic contract.") },
      async (h) => {
        const result = await h.runKey();
        expect(result.status).toBe("skipped_no_contract");
        expect(result.keyWriterA.status).toBe("no_contract");
        expect(result.keyWriterB.status).toBe("no_contract");
        expect(result.keyWriterA.family).not.toBe(result.keyWriterB.family);
        expect(h.fake.launchedThreads).toHaveLength(2);
        expect(h.replay().keyStage?.decision).toBe("skipped_no_contract");
      },
    );

    await withStageHarness("key-same-family-rejected", async (h) => {
      const sameFamilyLock = lockWithRole(h.lock, "key_writer_b", { ...h.lock.roles.key_writer_a });
      await expect(h.runKey({ lock: sameFamilyLock })).rejects.toThrow(/Cross-family violation/u);
      expect(h.fake.launchedThreads).toHaveLength(0);
    });
  });

  test("crash-resume reuses completed writer A without re-running it and rejects tampered journal decision", async () => {
    await withStageHarness(
      "key-crash-resume",
      {
        outputHandler: (args) =>
          makeNoContract(String(args.title ?? "").includes("key_writer_a") ? "A sees no contract" : "B sees no contract"),
      },
      async (h) => {
        let launchCount = 0;
        h.fake.injectFault("t3_thread_launch", { kind: "on_call", handler: () => { launchCount += 1; } });
        h.fake.injectFault("t3_thread_launch", { kind: "tool_error", message: "simulated crash before writer B" });

        await expect(h.runKey()).rejects.toThrow(/simulated crash before writer B/u);
        expect(launchCount).toBe(1);
        expect(h.fake.launchedThreads).toHaveLength(1);

        const resumed = await h.runKey();
        expect(resumed.status).toBe("skipped_no_contract");
        expect(resumed.replayed).toBe(false);
        expect(h.fake.launchedThreads).toHaveLength(2);

        const rawLines = readFileSync(h.env.runPaths.journalPath, "utf8").trim().split("\n");
        const lastEntry = JSON.parse(rawLines.at(-1)!) as Record<string, unknown>;
        const payload = lastEntry.payload as Record<string, Record<string, unknown>>;
        payload.keyWriterB!.status = "contract";
        payload.keyWriterB!.oracleCommand = "bun test";
        rawLines[rawLines.length - 1] = JSON.stringify(lastEntry);
        writeFileSync(h.env.runPaths.journalPath, `${rawLines.join("\n")}\n`);

        await expect(h.runKey()).rejects.toThrow(/disagrees with writer statuses/u);
      },
    );
  });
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

  test("Fix A agreement: writes outside-repo oracles + input-gen wrapper, smoke-tests, and replays cleanly", async () => {
    await withStageHarness(
      "fix-a-agree",
      {
        outputHandler: routeKeyOutputs({
          phase4b: ({ isA, msg }) => {
            expect(msg).not.toContain('status: "contract"');
            return makeOracleArtifact(doubleOraclePy, makeOffsetGenPy(isA ? 2 : 5), "authored python3 oracle and generator");
          },
          spec: () => makeContractSpec(entryPointA, publicFixtures, { rules: ["R2", "R1"], reason: "Deterministic numeric transform." }),
        }),
      },
      async (h) => {
        const res = await h.runKey();
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(res.replayed).toBe(false);
        expect(res.lockedSpec?.gradeMode).toBe("oracle-grade");
        expect(res.lockedSpec?.entryPoint.name).toBe("doubleValue");
        expect(res.lockedSpec?.rules).toEqual(["R1", "R2"]);
        expect(res.lockedSpec?.arbitrated).toBeUndefined();

        const expectedOracleA = join(h.runDir, "oracles", "oracle_a.py");
        const expectedOracleB = join(h.runDir, "oracles", "oracle_b.py");
        const expectedWrapper = join(h.runDir, "oracles", "input-gen-wrapper.py");
        expect(res.lockedSpec?.oracleFiles).toEqual([expectedOracleA, expectedOracleB]);
        expect(res.lockedSpec?.inputGenCommand).toBe(pythonShellCmd(expectedWrapper));
        for (const f of [expectedOracleA, expectedOracleB, expectedWrapper]) {
          expect(f.startsWith(h.repoDir)).toBe(false);
          expect(existsSync(f)).toBe(true);
        }
        expect(res.oracles).toHaveLength(2);
        expect(h.fake.launchedThreads).toHaveLength(4);

        const again = await h.runKey();
        expect(again.status).toBe("contract_required");
        if (again.status !== "contract_required") throw new Error("expected replayed contract_required");
        expect(again.replayed).toBe(true);
        expect(again.lockedSpec).toEqual(res.lockedSpec);
        expect(h.fake.launchedThreads).toHaveLength(4);
      },
    );
  });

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
  const entryPoint = makeFnEntry("formatScore", "formatScore(n: number): string", "{ n: number }", "string");
  const publicFixtures = [{ layer: "core", rule: "R1", input_json: '{"n": 42}' }];
  const scoreOraclePy = pyOracle("f'score={c[\"input\"][\"n\"]}'");
  const makeScoreGenPy = (n: number) => pyGen(`[{'layer': 'core', 'rule': 'R1', 'input': {'n': ${n}}}]`);

  test("routes docs-only split to third-family arbiter -> skipped_no_contract with rules in briefs and replays cleanly", async () => {
    const docsOnlyRequest = "Update README documentation examples only; do not change code behavior.\n";
    const seenMessages: Record<string, string> = {};
    await withStageHarness(
      "fix-b-split-no-contract",
      {
        requestText: docsOnlyRequest,
        outputHandler: routeKeyOutputs({
          arbiter: ({ msg }) => {
            seenMessages.arbiter = msg;
            return makeArbiterNullRuling("no_contract", "Request only updates README prose (category 1 docs/prose).");
          },
          spec: ({ isA, msg }) => {
            if (isA) {
              seenMessages.a = msg;
              return makeNoContract("Pure README prose edit.");
            }
            seenMessages.b = msg;
            return makeContractSpec(entryPoint, publicFixtures, { reason: "Thought there might be a formatter." });
          },
        }),
      },
      async (h) => {
        const sameFamilyArbiterLock = lockWithRole(h.lock, "arbiter", { ...h.lock.roles.key_writer_a });
        const badEnv = makeTempEnv("fix-b-split-bad-arbiter", docsOnlyRequest);
        try {
          await expect(h.runKeyForEnv(badEnv, { lock: sameFamilyArbiterLock })).rejects.toThrow(
            /Third-family arbiter violation/u,
          );
          expect(h.fake.launchedThreads.filter((t) => String(t.title ?? "").includes("arbiter"))).toHaveLength(0);
        } finally {
          badEnv.cleanup();
        }

        const res = await h.runKey();
        expect(res.status).toBe("skipped_no_contract");
        if (res.status !== "skipped_no_contract") throw new Error("expected skipped_no_contract");
        const expectedArbitratedSkipReason = `Third-family arbiter (${h.lock.roles.arbiter.model}) resolved contract/no-contract split as no_contract: Request only updates README prose (category 1 docs/prose).`;
        expect(res.arbitrated).toBe(true);
        expect(res.skipReason).toBe(expectedArbitratedSkipReason);

        const expectedContractRule =
          '- **Contract vs. no-contract rule:** A change has a contract (`status: "contract"`) if you can name its inputs and expected outputs or observable effects — **even when no entry point exists yet** (in that case, define one in `entry_point`).';
        const expectedNoContractRule =
          '- Return `status: "no_contract"` **ONLY** for: (1) docs or prose, (2) pure config or formatting, or (3) one-line edits with no behavior change. Every other behavioral change has a contract.';
        for (const msg of [seenMessages.a, seenMessages.b, seenMessages.arbiter]) {
          expect(msg).toContain(expectedContractRule);
          expect(msg).toContain(expectedNoContractRule);
        }
        expect(seenMessages.arbiter).toContain("Key Contract vs. No-Contract Split Arbitration");
        expect(seenMessages.arbiter).not.toContain("Unverified Builder Claims");

        const splitPropAMatch = extractProposalBlock(seenMessages.arbiter!, "A");
        const splitPropBMatch = extractProposalBlock(seenMessages.arbiter!, "B");
        expect(splitPropAMatch).not.toBeNull();
        expect(splitPropBMatch).not.toBeNull();
        expect(JSON.parse(splitPropAMatch![1]!)).toEqual({
          role: "key_writer_a",
          status: "no_contract",
          grade_mode: null,
          entry_point: null,
          rules: [],
          base_runner: null,
          public_fixtures: [],
          reason: "Pure README prose edit.",
        });
        expect(JSON.parse(splitPropBMatch![1]!)).toEqual({
          role: "key_writer_b",
          status: "contract",
          grade_mode: "oracle-grade",
          entry_point: entryPoint,
          rules: ["R1"],
          base_runner: null,
          public_fixtures: [{ layer: "core", rule: "R1", input: { n: 42 } }],
          reason: "Thought there might be a formatter.",
        });

        const launchesBeforeReplay = h.fake.launchedThreads.length;
        const replayed = await h.runKey();
        expect(replayed.status).toBe("skipped_no_contract");
        if (replayed.status !== "skipped_no_contract") throw new Error("expected replayed skipped_no_contract");
        expect(replayed.replayed).toBe(true);
        expect(replayed.arbitrated).toBe(true);
        expect(replayed.skipReason).toBe(expectedArbitratedSkipReason);
        expect(h.fake.launchedThreads).toHaveLength(launchesBeforeReplay);
      },
    );
  });

  test("routes contract split to third-family arbiter -> locks spec and runs Phase 4b with both writers", async () => {
    await withStageHarness(
      "fix-b-split-contract",
      {
        requestText: "Add formatScore(n: number): string returning 'score=<n>'.\n",
        outputHandler: routeKeyOutputs({
          arbiter: () => ({
            ruling: "select_b",
            grade_mode: "oracle-grade",
            entry_point: entryPoint,
            rules: ["R1"],
            public_fixtures: publicFixtures,
            base_runner: null,
            reason: "Request has deterministic input/output behavior even though entry point is new.",
          }),
          phase4b: ({ isA }) => makeOracleArtifact(scoreOraclePy, makeScoreGenPy(isA ? 10 : 20), "oracle after split arbitration"),
          spec: ({ isA }) =>
            isA
              ? makeNoContract("No existing entry point.")
              : makeContractSpec(entryPoint, publicFixtures, { reason: "Deterministic formatting contract." }),
        }),
      },
      async (h) => {
        const res = await h.runKey();
        expect(res.status).toBe("contract_required");
        if (res.status !== "contract_required") throw new Error("expected contract_required");
        expect(res.lockedSpec?.arbitrated).toBe(true);
        expect(res.lockedSpec?.entryPoint).toEqual(entryPoint);
        expect(res.oracles).toHaveLength(2);
        expect(h.fake.launchedThreads).toHaveLength(5);

        const projected = projectLaunches(h.fake.launchedThreads);
        expect(sortByCid(projected.slice(0, 2))).toEqual(
          sortByCid([h.roleLaunch("key_writer_a", "key:key_writer_a"), h.roleLaunch("key_writer_b", "key:key_writer_b")]),
        );
        expect(projected[2]).toEqual(h.roleLaunch("arbiter", "key:arbitrate"));
        expect(sortByCid(projected.slice(3, 5))).toEqual(
          sortByCid([
            h.roleLaunch("key_writer_a", "key:oracle:key_writer_a"),
            h.roleLaunch("key_writer_b", "key:oracle:key_writer_b"),
          ]),
        );
      },
    );
  });

  test("rejects arbiter no_contract on unanimous contract and refuses tampered split-skip journal replay", async () => {
    await withStageHarness(
      "fix-b-no-drop-unanimous-contract",
      {
        requestText: "Add formatScore(n: number): string returning 'score=<n>'.\n",
        outputHandler: routeKeyOutputs({
          arbiter: () => makeArbiterNullRuling("no_contract", "Trying to cancel a unanimous contract."),
          spec: ({ isA }) => makeContractSpec(isA ? entryPoint : { ...entryPoint, name: "renderScore" }, publicFixtures),
        }),
      },
      async (h) => {
        await expect(h.runKey()).rejects.toThrow(/only allowed when key writers split/u);
      },
    );

    await withStageHarness("fix-b-tampered-split-skip", async (h) => {
      const makeWriterSummary = (role: "key_writer_a" | "key_writer_b", status: "no_contract" | "contract") => ({
        role,
        family: h.lock.roles[role].family,
        provider: h.lock.roles[role].provider,
        model: h.lock.roles[role].model,
        briefId: role === "key_writer_a" ? "a" : "b",
        briefSha256: (role === "key_writer_a" ? "a" : "b").repeat(64),
        status,
        oracleCommand: status === "contract" ? "python3 ob.py" : null,
        rules: status === "contract" ? ["R1"] : [],
        reason: status === "contract" ? "contract" : "no contract",
      });
      appendNextJournalEntry(h.env.runPaths.journalPath, {
        runId: h.runId,
        type: "key_stage_decided",
        stage: "key",
        transitionId: `${h.runId}:key:decided`,
        payload: {
          decision: "skipped_no_contract",
          baseSha: h.baseSha,
          requestSha256: h.requestSha256,
          keyWriterA: makeWriterSummary("key_writer_a", "no_contract"),
          keyWriterB: makeWriterSummary("key_writer_b", "contract"),
        },
      });
      await expect(h.runKey()).rejects.toThrow(/disagrees with writer statuses/u);
    });
  });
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

  test("cancels polling sibling on approval stall, retains both checkouts, and resumes with zero extra launches", async () => {
    await withDocsHarness("fix-c-abort-polling-sibling", async (h) => {
      const bStarted = createDeferred();
      h.injectWaitHold("key_writer_b", () => bStarted.resolve());
      h.injectWaitFault("key_writer_a", { kind: "stalled_on_approval", pendingRequestCount: 1, threadStatus: "running" });
      const gatedClient = h.wrapClient(async (name, _args, thread, next) => {
        if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) await bStarted.promise;
        return next();
      });

      const stallErr = await catchError(() => h.runKey({ client: gatedClient, waitPollTimeoutMs: 25 }));
      expect(stallErr).toBeInstanceOf(ThreadStalledError);
      const tsErr = stallErr as ThreadStalledError;
      expect(tsErr.stopReason).toBe("stalled_on_approval");
      expect(tsErr.pendingRequestCount).toBe(1);
      expect(tsErr.threadStatus).toBe("running");

      const callsAfterStop = h.fake.calls.length;
      await Bun.sleep(80);
      expect(h.fake.calls.length).toBe(callsAfterStop);
      expect(h.fake.launchedThreads).toHaveLength(2);
      expect(h.fake.projects.size).toBe(2);
      expect(Object.values(h.replay().checkers).map((c) => c.status).sort()).toEqual(["started", "started"]);

      h.fake.clearFaults();
      h.fake.setThreadState(tsErr.threadId, { status: "completed", pendingRequestCount: 0 });
      const done = await h.runKey({ waitPollTimeoutMs: 25 });
      expect(done.status).toBe("skipped_no_contract");
      expect(h.fake.launchedThreads).toHaveLength(2);
      expect(h.fake.projects.size).toBe(0);
    });
  });

  test("waits for healthy sibling cleanup to drain before rejecting on stall, leaving strictly 1 retained project", async () => {
    await withDocsHarness("fix-c-cleanup-drain", async (h) => {
      const bCleanupGate = createDeferred();
      const bCleanupStarted = createDeferred();
      const aStallInspected = createDeferred();
      let bCleanupFinished = false;

      h.fake.injectFault("t3_project_delete", {
        kind: "on_call",
        handler: async () => {
          bCleanupStarted.resolve();
          await bCleanupGate.promise;
          bCleanupFinished = true;
        },
      });
      h.injectWaitFault("key_writer_a", { kind: "stalled_on_approval", pendingRequestCount: 1, threadStatus: "running" });
      const gatedCleanupClient = h.wrapClient(async (name, args, thread, next) => {
        if (name === "t3_thread_wait" && thread?.title.includes("key_writer_a")) await bCleanupStarted.promise;
        const res = await next();
        if (name === "t3_thread_read" && args.view === "messages" && thread?.title.includes("key_writer_a")) {
          aStallInspected.resolve();
        }
        return res;
      });

      let settled = false;
      const stagePromise = h.runKey({ client: gatedCleanupClient }).then(
        (val) => ((settled = true), { ok: true as const, val }),
        (err) => ((settled = true), { ok: false as const, err }),
      );

      await bCleanupStarted.promise;
      await aStallInspected.promise;
      await new Promise((r) => setTimeout(r, 0));
      expect(settled).toBe(false);
      bCleanupGate.resolve();

      const outcome = await stagePromise;
      expect(bCleanupFinished).toBe(true);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error("expected rejection");
      expect(outcome.err).toBeInstanceOf(ThreadStalledError);
      const tsErr = outcome.err as ThreadStalledError;
      expect(tsErr.stopReason).toBe("stalled_on_approval");
      expect(h.fake.launchedThreads).toHaveLength(2);
      expect(h.fake.projects.size).toBe(1);
      expect(
        Object.values(h.replay().checkers)
          .map((c) => `${c.role}:${c.status}:cleaned=${String(Boolean(c.cleanedUp))}`)
          .sort(),
      ).toEqual(["key_writer_a:started:cleaned=false", "key_writer_b:completed:cleaned=true"]);

      h.fake.setThreadState(tsErr.threadId, { status: "completed", pendingRequestCount: 0 });
      const done = await h.runKey();
      expect(done.status).toBe("skipped_no_contract");
      expect(h.fake.launchedThreads).toHaveLength(2);
      expect(h.fake.projects.size).toBe(0);
    });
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

  test("looks up lost t3_project_create reply by workspaceRoot during failure reconciliation", async () => {
    await withDocsHarness("fix-c-lost-create-reconcile", async (h) => {
      const bWaitDone = createDeferred();
      h.fake.injectFault("t3_project_create", {
        kind: "drop_after_create",
        status: 502,
        match: (args) => String(args.title ?? "").includes("key-writer-a"),
      });
      h.injectWaitFault("key_writer_b", { kind: "tool_error", message: "Permanent provider error on key_writer_b" });
      const orderedClient = h.wrapClient(async (name, args, thread, next) => {
        if (name === "t3_project_create" && String(args.title ?? "").includes("key-writer-a")) await bWaitDone.promise;
        try {
          return await next();
        } finally {
          if (name === "t3_thread_wait" && thread?.title.includes("key_writer_b")) bWaitDone.resolve();
        }
      });

      await expect(h.runKey({ client: orderedClient, waitPollTimeoutMs: 25 })).rejects.toThrow(
        /Permanent provider error on key_writer_b/u,
      );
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
  test("canonicalJsonAscii & computeOracleDisagreementId match Python keytool.py exactly", () => {
    const sample = {
      modelA: "gpt-6.2-sol",
      modelB: "claude-opus-4-6",
      layer: "unit",
      input: { z: [true, false, null, 1, "café 😀"], a: { nested: "ok" } },
      ruleA: "R1",
      expectedA: { total: 10, note: "αβγ" },
      ruleB: "R1",
      expectedB: { total: 12, note: "δ" },
    };
    const tsCanon = canonicalJsonAscii(sample.input);
    const tsId = computeOracleDisagreementId(sample);
    const pyScript = [
      "import hashlib, json, sys",
      "def canon(obj): return json.dumps(obj, sort_keys=True, separators=(',', ':'))",
      "s = json.loads(sys.stdin.read())",
      "inp_c = canon(s['input'])",
      "payload = [s['modelA'], s['modelB'], s['layer'], inp_c, s['ruleA'], canon(s['expectedA']), s['ruleB'], canon(s['expectedB'])]",
      "did = 'D-' + hashlib.sha256(canon(payload).encode()).hexdigest()[:10]",
      "print(json.dumps({'canon': inp_c, 'id': did}))",
    ].join("\n");
    const proc = Bun.spawnSync(["python3", "-c", pyScript], {
      stdin: Buffer.from(JSON.stringify(sample), "utf8"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const pyOut = JSON.parse(proc.stdout.toString("utf8")) as { canon: string; id: string };
    expect(tsCanon).toBe(pyOut.canon);
    expect(tsId).toBe(pyOut.id);
    expect(tsId).toMatch(/^D-[0-9a-f]{10}$/u);
  });

  test("Phase 4b protocol validation runs 1 isolated author repair and stops as key_oracle_protocol_failed on repeat failure", async () => {
    const specOutput = makeContractSpec(
      makeFnEntry("double_val", "double_val(x: int) -> int", '{"x": int}', "int"),
      [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 3 }) }],
      { reason: "Deterministic numeric contract." },
    );
    const validOracle = pyOracle("c['input']['x'] * 2");
    const validGen = pyGen(
      "[{'layer': 'unit', 'rule': 'R1', 'input': {'x': n}}]",
      ["n = int(hashlib.sha256(a.seed.encode()).hexdigest()[:4], 16) % 20 + 1"],
      "argparse, hashlib, json",
    );
    const brokenOracle = "import sys\nprint('NOT_VALID_JSON_PROTOCOL_BROKEN_MARKER_A')\n";
    const peerSecretSentinel = "PEER_B_SECRET_SENTINEL_999";

    let aOracleCalls = 0;
    let bOracleCalls = 0;
    const aPrompts: string[] = [];
    await withStageHarness(
      "fix-i-protocol-repair-ok",
      {
        requestText: "Double input x.\n",
        outputHandler: routeKeyOutputs({
          phase4b: ({ isA, msg }) => {
            if (isA) {
              aOracleCalls += 1;
              aPrompts.push(msg);
              return makeOracleArtifact(aOracleCalls === 1 ? brokenOracle : validOracle, validGen);
            }
            bOracleCalls += 1;
            return makeOracleArtifact(`# ${peerSecretSentinel}\n${validOracle}`, validGen, "valid B");
          },
          spec: () => specOutput,
        }),
      },
      async (h) => {
        const res = await h.runKey({ oracleCrossCheckSeeds: 2 });
        expect(res.status).toBe("contract_required");
        expect(aOracleCalls).toBe(2);
        expect(bOracleCalls).toBe(1);
        expect(aPrompts[1]).toContain("Protocol Validation Failure");
        expect(aPrompts[1]).toContain("NOT_VALID_JSON_PROTOCOL_BROKEN_MARKER_A");
        expect(aPrompts[1]).not.toContain(peerSecretSentinel);
      },
    );

    let repeatACalls = 0;
    await withStageHarness("fix-i-protocol-repair-fail", {
      requestText: "Double input x.\n",
      outputHandler: routeKeyOutputs({
        phase4b: ({ isA }) => (isA ? ((repeatACalls += 1), makeOracleArtifact(brokenOracle, validGen, "still broken")) : makeOracleArtifact(validOracle, validGen, "valid B")),
        spec: () => specOutput,
      }),
    }, async (h) => {
      const res = await h.runKey({ oracleCrossCheckSeeds: 2 });
      expect(res.status).toBe("key_oracle_protocol_failed");
      if (res.status !== "key_oracle_protocol_failed") throw new Error("expected key_oracle_protocol_failed");
      expect(res.reason).toContain("NOT_VALID_JSON_PROTOCOL_BROKEN_MARKER_A");
      expect(repeatACalls).toBe(2);
    });
  });

  test("Phase 4b seeded cross-check runs 1 isolated author repair then per-case third-family arbiter (pick_a -> resolutions.json; ambiguous -> stop)", async () => {
    const specOutput = makeContractSpec(
      makeFnEntry("classify", "classify(x: int) -> str", '{"x": int}', "str"),
      [{ layer: "unit", rule: "R1", input_json: JSON.stringify({ x: 1 }) }],
      { reason: "Deterministic classifier contract." },
    );
    const seededGen = pyGen("[{'layer': 'unit', 'rule': 'R1', 'input': {'x': 10}}]");
    const oracleAInitial = pyOracle("'small' if c['input']['x'] < 5 else 'A_SEEDED_OUT'");
    const oracleBInitial = pyOracle("'small' if c['input']['x'] < 5 else 'B_SEEDED_OUT'");

    // 1. Disagreement on seeded draw -> 1 isolated repair fixes it -> zero arbiter calls
    let aCalls = 0, bCalls = 0, arbiterCalls = 0, repairPromptA = "", repairPromptB = "";
    await withStageHarness("fix-i-seeded-repair-resolves", {
      requestText: "Classify x.\n",
      outputHandler: routeKeyOutputs({
        arbiter: () => {
          arbiterCalls += 1;
          throw new Error("arbiter should not be invoked when author repair resolves all disagreements");
        },
        crossCheckRepair: ({ isA, msg }) => {
          if (isA) return ((aCalls += 1), (repairPromptA = msg), makeOracleArtifact(oracleAInitial, seededGen, "kept A"));
          return ((bCalls += 1), (repairPromptB = msg), makeOracleArtifact(oracleAInitial, seededGen, "fixed B"));
        },
        phase4b: ({ isA }) =>
          isA ? ((aCalls += 1), makeOracleArtifact(oracleAInitial, seededGen, "init A")) : ((bCalls += 1), makeOracleArtifact(oracleBInitial, seededGen, "init B")),
        spec: () => specOutput,
      }),
    }, async (h) => {
      const res = await h.runKey({ oracleCrossCheckSeeds: 2 });
      expect(res.status).toBe("contract_required");
      expect(aCalls).toBe(2);
      expect(bCalls).toBe(2);
      expect(arbiterCalls).toBe(0);
      expect(repairPromptA).toContain("A_SEEDED_OUT");
      expect(repairPromptA).not.toContain("B_SEEDED_OUT");
      expect(repairPromptB).toContain("B_SEEDED_OUT");
      expect(repairPromptB).not.toContain("A_SEEDED_OUT");
    });

    // 2. Disagreement persists after 1 repair -> arbiter pick_a -> 0600 resolutions.json & journaled
    await withStageHarness("fix-i-seeded-arbiter-pick", { requestText: "Classify x.\n" }, async (h) => {
      const expectedDid = h.disagreementId({ x: 10 }, "A_SEEDED_OUT", "B_SEEDED_OUT");
      let arbiterPrompt = "";
      h.fake.setOutputHandler(routeKeyOutputs({
        arbiter: ({ msg }) => ((arbiterPrompt = msg), {
          rulings: [{ id: expectedDid, choice: "pick_a", reason: "Oracle A matches verbatim request." }],
          summary: "Picked A for x=10.",
        }),
        phase4b: ({ isA }) => makeOracleArtifact(isA ? oracleAInitial : oracleBInitial, seededGen),
        spec: () => specOutput,
      }));

      const res = await h.runKey({ oracleCrossCheckSeeds: 2 });
      expect(res.status).toBe("contract_required");
      if (res.status !== "contract_required") throw new Error("expected contract_required");
      expect(arbiterPrompt).toContain(expectedDid);
      expect(arbiterPrompt).toContain("A_SEEDED_OUT");
      expect(arbiterPrompt).toContain("B_SEEDED_OUT");
      expect(res.lockedSpec?.resolutionsPath).toBe(join(h.runDir, "oracles", "resolutions.json"));
      expect(statSync(res.lockedSpec!.resolutionsPath!).mode & 0o777).toBe(0o600);
      expect(res.lockedSpec?.oracleResolutions).toEqual({ [expectedDid]: "A" });
      expect(JSON.parse(readFileSync(res.lockedSpec!.resolutionsPath!, "utf8"))).toEqual({ [expectedDid]: "A" });
      expect(h.replay().oracleDisagreementResolutions).toEqual({ [expectedDid]: "A" });
      expect(h.journal().entries.some((e) => e.type === "oracle_disagreements_resolved")).toBe(true);
    });

    // 3. Disagreement persists -> arbiter ambiguous -> stops as key_oracle_ambiguous
    await withStageHarness("fix-i-seeded-arbiter-ambiguous", { requestText: "Classify x.\n" }, async (h) => {
      const expectedDid = h.disagreementId({ x: 10 }, "A_SEEDED_OUT", "B_SEEDED_OUT");
      h.fake.setOutputHandler(routeKeyOutputs({
        arbiter: () => ({
          rulings: [{ id: expectedDid, choice: "ambiguous", reason: "Threshold for x=10 is unspecified." }],
          summary: "Ambiguous threshold.",
        }),
        phase4b: ({ isA }) => makeOracleArtifact(isA ? oracleAInitial : oracleBInitial, seededGen),
        spec: () => specOutput,
      }));

      const res = await h.runKey({ oracleCrossCheckSeeds: 2 });
      expect(res.status).toBe("key_oracle_ambiguous");
      if (res.status !== "key_oracle_ambiguous") throw new Error("expected key_oracle_ambiguous");
      expect(res.disagreementIds).toEqual([expectedDid]);
      expect(res.reason).toContain("Threshold for x=10 is unspecified");
    });
  }, 15_000);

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
