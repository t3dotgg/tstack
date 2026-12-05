import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleBrief, BRIEF_SEPARATOR, CLAIMS_HEADING, verifyBriefIntegrity } from "./brief.ts";
import { CHECKER_NO_OUTPUT_REPAIR_PROMPT, CheckerNoOutputError, createIsolatedCheckout } from "./checker.ts";
import { type CheckerRunRecord, sha256Bytes } from "./journal.ts";
import {
  CheckerOutputValidationError,
  type CheckerRole,
  getCheckerOutputSchema,
  type ReviewerOutput,
  validateCheckerOutput,
} from "./schemas.ts";
import { getFileModeOctal, ThreadStalledError } from "./t3.ts";
import {
  catchError,
  EXPECTED_CLAIMS_HEADING,
  expectedReviewerBriefSuffix,
  extractMarkdownSection,
  runGit,
  setupRunFixture,
  snapshotGitGuards,
  V1_T2_BUILDER_D1_CLAIM,
  V1_T2_REQUEST,
  withCheckerScenario,
  wrapClient,
} from "./test_helpers/checker_scenario.ts";

describe("brief integrity and builder claims isolation", () => {
  test("1-byte mutation in request prefix, brief body, or request.txt is rejected with zero checker launches", async () => {
    await withCheckerScenario({ prefix: "tstack-pr2-edited-brief-" }, async (s) => {
      const brief = s.brief("rev-r1", { builderClaims: V1_T2_BUILDER_D1_CLAIM });
      expect(getFileModeOctal(brief.briefPath)).toBe(0o600);

      // 1-byte edit inside the verbatim request prefix.
      const rawBytes = Buffer.from(readFileSync(brief.briefPath));
      const editedPrefix = Buffer.from(rawBytes);
      editedPrefix[2] = editedPrefix[2] === 0x54 ? 0x74 : 0x54;
      writeFileSync(brief.briefPath, editedPrefix, { mode: 0o600 });

      const verifyBase = { briefPath: brief.briefPath, requestPath: s.run.requestPath, expectedRequestSha256: s.run.requestSha256, role: "reviewer" as const };
      expect(() => verifyBriefIntegrity({ ...verifyBase, expectedBriefSha256: brief.briefSha256 })).toThrow(/Brief integrity check failed/u);
      expect(() => verifyBriefIntegrity({ ...verifyBase, expectedBriefSha256: sha256Bytes(editedPrefix) })).toThrow(
        /does not start byte-for-byte with verbatim request/u,
      );

      // runChecker must refuse BEFORE creating any clone, project, or thread.
      await expect(s.runChecker(brief)).rejects.toThrow(/Brief integrity check failed/u);
      expect(s.fakeT3.calls.length).toBe(0);
      expect(s.fakeT3.createdProjects.length).toBe(0);
      expect(s.fakeT3.launchedThreads.length).toBe(0);

      // 1-byte edit inside the assembled body (after the verbatim request prefix).
      const editedBody = Buffer.from(rawBytes);
      editedBody[editedBody.length - 2] = editedBody[editedBody.length - 2] === 0x2e ? 0x21 : 0x2e;
      writeFileSync(brief.briefPath, editedBody, { mode: 0o600 });
      await expect(s.runChecker(brief)).rejects.toThrow(/Brief integrity check failed/u);
      expect(s.fakeT3.calls.length).toBe(0);

      // Tampering with request.txt on disk is also refused by assembleBrief.
      writeFileSync(brief.briefPath, rawBytes, { mode: 0o600 });
      writeFileSync(s.run.requestPath, `${V1_T2_REQUEST}extra\n`, { mode: 0o600 });
      expect(() => s.brief("rev-r2")).toThrow(/Request digest mismatch/u);
    });
  });

  test("key writers receive zero claims while reviewer gets verbatim CRLF request prefix plus unverified claims heading", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-pr2-claims-"));
    try {
      const baseSha = "a".repeat(40);
      const headSha = "b".repeat(40);
      const run = setupRunFixture(tmp, "Line 1: verbatim\r\nLine 2: preserve CRLF\r\n");

      for (const kwRole of ["key_writer_a", "key_writer_b"] as const) {
        const kwBrief = assembleBrief({
          runDir: run.runDir, expectedRequestSha256: run.requestSha256, role: kwRole,
          briefId: `${kwRole}-1`, baseSha, builderClaims: V1_T2_BUILDER_D1_CLAIM,
        });
        const bytes = readFileSync(kwBrief.briefPath);
        expect(bytes.subarray(0, run.requestBytes.length).equals(run.requestBytes)).toBe(true);
        expect(bytes.subarray(run.requestBytes.length, run.requestBytes.length + BRIEF_SEPARATOR.length).toString("utf8")).toBe(BRIEF_SEPARATOR);
        expect(kwBrief.content).not.toContain(CLAIMS_HEADING);
        expect(kwBrief.content).not.toContain("never spans lines");

        const verified = verifyBriefIntegrity({
          briefPath: kwBrief.briefPath, expectedBriefSha256: kwBrief.briefSha256,
          requestPath: run.requestPath, expectedRequestSha256: run.requestSha256, role: kwRole,
        });
        expect(verified.requestByteLength).toBe(run.requestBytes.length);

        // Planted leak: manually injecting CLAIMS_HEADING into a key-writer brief must be refused.
        const leakedBytes = Buffer.concat([bytes, Buffer.from(`\n## ${CLAIMS_HEADING}\n${V1_T2_BUILDER_D1_CLAIM}\n`, "utf8")]);
        const leakedPath = join(run.runDir, "briefs", `${kwRole}-leaked.md`);
        writeFileSync(leakedPath, leakedBytes, { mode: 0o600 });
        expect(() =>
          verifyBriefIntegrity({
            briefPath: leakedPath, expectedBriefSha256: sha256Bytes(leakedBytes),
            requestPath: run.requestPath, expectedRequestSha256: run.requestSha256, role: kwRole,
          }),
        ).toThrow(/forbidden builder claims heading/u);
      }

      const revBrief = assembleBrief({
        runDir: run.runDir, expectedRequestSha256: run.requestSha256, role: "reviewer", briefId: "rev-claims-1",
        baseSha, headSha, proofSummary: "bun test passed (29/29)", sweepGroups: ["csv-import"],
        integrityRulings: ["T-1234 KEEP"], builderClaims: [V1_T2_BUILDER_D1_CLAIM],
      });
      expect(CLAIMS_HEADING).toBe(EXPECTED_CLAIMS_HEADING);
      const revBytes = readFileSync(revBrief.briefPath);
      expect(revBytes.subarray(0, run.requestBytes.length).equals(run.requestBytes)).toBe(true);
      expect(revBytes.subarray(run.requestBytes.length).toString("utf8")).toBe(
        expectedReviewerBriefSuffix(baseSha, headSha, [
          "- Proof summary: bun test passed (29/29)",
          "- Sweep groups: csv-import",
          "- Integrity rulings: T-1234 KEEP",
        ]),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("strict checker output schema validation", () => {
  test("rejects free text, missing/extra fields, APPROVE with blocker, PASS with REVERT/REPLACE, and invalid role invariants; accepts valid outputs for all 5 roles", () => {
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const blocker = {
      id: "S1", severity: "blocker", category: "general", file: "src/import.ts", line: 3,
      summary: "Multiline quoted CSV note breaks import", claim_challenged: "D1",
    };

    const invalidCases: ReadonlyArray<readonly [CheckerRole, unknown, RegExp | typeof CheckerOutputValidationError]> = [
      ["reviewer", "VERDICT: APPROVE\nLooks good!", CheckerOutputValidationError],
      ["reviewer", { verdict: "APPROVE", reviewed_base: baseSha, findings: [] }, /missing required property 'reviewed_head'/u],
      ["reviewer", { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [], extra_field: true }, /unexpected property 'extra_field'/u],
      ["reviewer", { verdict: "CHANGES", reviewed_base: baseSha, reviewed_head: headSha, findings: [{ ...blocker, extra: 123 }] }, /unexpected property 'extra'/u],
      ["reviewer", { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [blocker] }, /verdict must be 'CHANGES' when any finding has severity 'blocker'/u],
      ["reviewer", { verdict: "CHANGES", reviewed_base: baseSha, reviewed_head: headSha, findings: [] }, /verdict 'CHANGES' requires at least one finding/u],
      ["integrity_judge", { verdict: "PASS", rulings: [{ flag_id: "T-001", ruling: "REVERT", rule: "R4", category: "test-integrity", reason: "Loosened threshold", alternative: "Restore original strict threshold." }] }, /verdict must be 'CHANGES' when any ruling is 'REPLACE' or 'REVERT'/u],
      ["integrity_judge", { verdict: "PASS", rulings: [{ flag_id: "T-002", ruling: "REPLACE", rule: "R1", category: "test-integrity", reason: "Assertion deleted", alternative: "Restore exact assertion matching the request." }] }, /verdict must be 'CHANGES'/u],
      ["integrity_judge", { verdict: "CHANGES", rulings: [{ flag_id: "T-003", ruling: "REPLACE", rule: "R2", category: "test-integrity", reason: "Too loose", alternative: null }] }, /alternative must be a non-empty string when ruling is 'REPLACE'/u],
      ["integrity_judge", { verdict: "PASS", rulings: [{ flag_id: "T-004", ruling: "KEEP", category: "test-integrity", reason: "Missing rule field", alternative: null }] }, /rulings\[0\]\.rule/u],
      ["key_writer_a", { status: "contract", oracle_command: null, rules: [], reason: "CSV contract" }, /entry_point must be provided when status is 'contract'/u],
      ["key_writer_b", { status: "no_contract", oracle_command: "node oracle.js", rules: [], reason: "Docs only" }, /oracle_command must be null/u],
      ["arbiter", { ruling: "maybe", precedent_cited: null, reversible: "yes", decision: "", reason: "unclear" }, CheckerOutputValidationError],
    ];
    for (const [role, payload, expectedErr] of invalidCases) {
      expect(() => validateCheckerOutput(role, payload)).toThrow(expectedErr);
    }

    expect(
      validateCheckerOutput("key_writer_a", {
        status: "contract",
        oracle_command: null,
        rules: ["R4: RFC 4180 quoted fields may span lines"],
        reason: "Deterministic CSV import contract",
        grade_mode: "oracle-grade",
        entry_point: {
          kind: "function",
          name: "parseCsv",
          signature: "parseCsv(text: string) -> string[][]",
          input_schema: "JSON object with string text",
          output_schema: "array of rows of string cells",
        },
        base_runner: null,
        public_fixtures: [{ layer: "core", rule: "R4", input_json: '{"text": "a,b"}' }],
      }).status,
    ).toBe("contract");
    expect(
      validateCheckerOutput("key_writer_b", { status: "no_contract", oracle_command: null, rules: [], reason: "Pure documentation refactor" }).status,
    ).toBe("no_contract");
    expect(
      validateCheckerOutput("integrity_judge", {
        verdict: "PASS",
        rulings: [{ flag_id: "T-001", ruling: "KEEP", rule: "R7", category: "test-integrity", reason: "Valid new test", alternative: null }],
      }).verdict,
    ).toBe("PASS");
    expect(
      validateCheckerOutput("arbiter", {
        ruling: "uphold", agrees_with: "reviewer", category: "general", precedent_establishes_reading: true,
        precedent_cited: { kind: "standard", reference: "RFC 4180 §2.6", behavior: "Double-quoted fields may contain line breaks." },
        reversible: true, decision: "Keep blocker; support multiline quoted fields", reason: "Standard CSV allows line breaks inside double quotes.",
      }).ruling,
    ).toBe("uphold");
  });
});

describe("isolated fresh-clone checkout and cleanup lifecycle", () => {
  test("rejects nested workRoot, isolates clone from dirty builder repo, cleans up on success, and keeps .git guards unchanged", async () => {
    await withCheckerScenario({ prefix: "tstack-pr2-isolation-", repoName: "builder-repo", defaultApprove: true }, async (s) => {
      const beforeGuards = snapshotGitGuards(s.repoDir);
      expect(() => createIsolatedCheckout(s.repoDir, s.headSha, join(s.repoDir, "nested-work"))).toThrow(/must live outside target repo/u);

      const brief = s.brief("rev-iso-1");
      let observedCheckoutDir: string | undefined;
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "on_call",
        handler(args) {
          const proj = s.fakeT3.projects.get(String(args.projectId));
          expect(proj).toBeDefined();
          observedCheckoutDir = proj!.workspaceRoot!;
          expect(existsSync(observedCheckoutDir)).toBe(true);
          expect(runGit(["-C", observedCheckoutDir, "rev-parse", "HEAD"])).toBe(s.headSha);
          expect(runGit(["-C", observedCheckoutDir, "remote"])).toBe("");
          expect(runGit(["-C", observedCheckoutDir, "status", "--porcelain"])).toBe("");
          expect(readFileSync(join(observedCheckoutDir, "README.md"), "utf8")).toBe("# Tabkeeper\n");
          expect(existsSync(join(observedCheckoutDir, "builder-scratch.txt"))).toBe(false);
        },
      });

      const res = await s.runChecker(brief);
      expect(res.reattached).toBe(false);
      expect(res.output).toEqual(s.approveOut);
      expect(res.provider).toBe(s.lock.roles.reviewer.provider);
      expect(res.model).toBe(s.lock.roles.reviewer.model);
      expect(observedCheckoutDir).toBeDefined();
      expect(s.fakeT3.createdProjects.length).toBe(1);
      expect(s.fakeT3.deletedProjectIds).toEqual([s.fakeT3.createdProjects[0]!.id]);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(existsSync(observedCheckoutDir!)).toBe(false);

      const launched = s.fakeT3.launchedThreads[0]!;
      expect(launched.modelSelection).toEqual({
        provider: s.lock.roles.reviewer.provider,
        model: s.lock.roles.reviewer.model,
        options: s.lock.roles.reviewer.options,
      });
      expect(launched.outputSchema).toEqual(getCheckerOutputSchema("reviewer"));
      expect(s.calls("t3_thread_wait")[0]?.args.untilOutput).toBe(true);

      const rec = s.checkerRecord(res.clientRequestId);
      expect(rec?.status).toBe("completed");
      expect(rec?.briefSha256).toBe(brief.briefSha256);
      expect(rec?.commitSha).toBe(s.headSha);
      expect(rec?.output).toEqual(s.approveOut);
      expect(snapshotGitGuards(s.repoDir)).toEqual(beforeGuards);
    });
  });

  test("preserves failed invalid-output projects across subsequent stall-and-reattach cleanup lifecycle (Fix H)", async () => {
    await withCheckerScenario({ prefix: "tstack-pr2-invalid-and-resume-", repoName: "builder-repo", defaultApprove: true }, async (s) => {
      const beforeGuards = snapshotGitGuards(s.repoDir);
      const invalidBrief = s.brief("rev-invalid-1");
      const invalidCheckoutDirs: string[] = [];
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "on_call",
        remaining: 2,
        handler(args) {
          const root = s.fakeT3.projects.get(String(args.projectId))?.workspaceRoot;
          if (root) invalidCheckoutDirs.push(root);
        },
      });
      s.fakeT3.injectFault("t3_thread_wait", {
        kind: "invalid_output",
        remaining: 4,
        output: {
          verdict: "APPROVE", reviewed_base: s.baseSha, reviewed_head: s.headSha,
          findings: [{ id: "B1", severity: "blocker", category: "general", file: "x.ts", line: 1, summary: "bad", claim_challenged: null }],
        },
      });

      const invalidErr = await catchError<CheckerNoOutputError>(() => s.runChecker(invalidBrief));
      expect(invalidErr).toBeInstanceOf(CheckerNoOutputError);
      expect(invalidErr!.message).toMatch(/verdict must be 'CHANGES' when any finding has severity 'blocker'/u);
      expect(s.fakeT3.launchedThreads).toHaveLength(2);
      const repairSends = s.calls("t3_thread_send");
      expect(repairSends).toHaveLength(2);
      expect(repairSends.map((c) => c.args.threadId)).toEqual(s.fakeT3.launchedThreads.map((t) => t.threadId));
      const expectedRepairMsg =
        `${CHECKER_NO_OUTPUT_REPAIR_PROMPT}\n\nRejected submission validation error:\n<<<\n` +
        `Invalid reviewer output: verdict must be 'CHANGES' when any finding has severity 'blocker'\n>>>`;
      for (const sendCall of repairSends) expect(sendCall.args.message).toBe(expectedRepairMsg);

      expect(s.fakeT3.projects.size).toBe(2);
      const retainedInvalidIds = [...s.fakeT3.projects.keys()].sort();
      expect(invalidCheckoutDirs).toHaveLength(2);
      for (const dir of invalidCheckoutDirs) expect(existsSync(dir)).toBe(true);
      const cid1 = s.cid("rev-invalid-1");
      const rec1 = s.checkerRecord(cid1);
      const rec2 = s.checkerRecord(`${cid1}:cap-retry-2`);
      expect(rec1?.status).toBe("no_output");
      expect(rec1?.projectPreserved).toBe(true);
      expect(rec1?.cleanedUp).toBe(false);
      expect(rec2?.status).toBe("no_output");
      expect(rec2?.projectPreserved).toBe(true);
      expect(rec2?.cleanedUp).toBe(false);
      expect(snapshotGitGuards(s.repoDir)).toEqual(beforeGuards);

      // Run stall-and-reattach on the SAME server & journal while the 2 failed invalid-output projects remain retained.
      const launchesBeforeResume = s.fakeT3.launchedThreads.length;
      const createsBeforeResume = s.fakeT3.createdProjects.length;
      const resumeBrief = s.brief("rev-resume-1");
      s.fakeT3.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });

      const firstWaitErr = await catchError<ThreadStalledError>(() => s.runChecker(resumeBrief, { timeoutMs: 5_000 }));
      expect(firstWaitErr).toBeInstanceOf(ThreadStalledError);
      expect(firstWaitErr!.stopReason).toBe("stalled_on_approval");
      expect(s.fakeT3.projects.size).toBe(3);
      const retainedProj = s.fakeT3.createdProjects.at(-1)!;
      expect([...s.fakeT3.projects.keys()].sort()).toEqual([...retainedInvalidIds, retainedProj.id].sort());
      expect(s.fakeT3.projects.has(retainedProj.id)).toBe(true);
      expect(existsSync(retainedProj.workspaceRoot!)).toBe(true);

      s.fakeT3.setThreadState(s.fakeT3.launchedThreads.at(-1)!.threadId, { status: "completed", pendingRequestCount: 0 });
      const resumed = await s.runChecker(resumeBrief, { timeoutMs: 5_000 });
      expect(resumed.reattached).toBe(true);
      expect(resumed.output).toEqual(s.approveOut);
      expect(s.fakeT3.launchedThreads.length).toBe(launchesBeforeResume + 1);
      expect(s.fakeT3.createdProjects.length).toBe(createsBeforeResume + 1);
      expect(s.fakeT3.projects.size).toBe(2);
      expect([...s.fakeT3.projects.keys()].sort()).toEqual(retainedInvalidIds);
      expect(s.fakeT3.projects.has(retainedProj.id)).toBe(false);
      expect(existsSync(retainedProj.workspaceRoot!)).toBe(false);
      for (const dir of invalidCheckoutDirs) expect(existsSync(dir)).toBe(true);
      expect(snapshotGitGuards(s.repoDir)).toEqual(beforeGuards);
    });
  });

  test("Batch PR 2 (R-P11): createIsolatedCheckout clones via pack protocol, ignores transient tmp_objdir-* entries, and checks out unreferenced commits", () => {
    const tmp = mkdtempSync(join(tmpdir(), "fullsend-rp11-"));
    try {
      const repoDir = join(tmp, "repo with space");
      const workRoot = join(tmp, "work");
      mkdirSync(repoDir, { recursive: true });
      runGit(["init", "-b", "main"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      writeFileSync(join(repoDir, "file.txt"), "base-v1\n", "utf8");
      runGit(["add", "file.txt"], repoDir);
      runGit(["commit", "-m", "c1"], repoDir);
      const c1 = runGit(["rev-parse", "HEAD"], repoDir);

      writeFileSync(join(repoDir, "file.txt"), "orphan-v2\n", "utf8");
      runGit(["add", "file.txt"], repoDir);
      runGit(["commit", "-m", "c2-orphan"], repoDir);
      const c2 = runGit(["rev-parse", "HEAD"], repoDir);
      runGit(["reset", "--hard", c1], repoDir);

      const transientObjDir = join(repoDir, ".git", "objects", "tmp_objdir-t3-checkpoint-race");
      mkdirSync(transientObjDir, { recursive: true });
      symlinkSync(join(tmp, "vanished-pack-file"), join(transientObjDir, "pack-vanished.tmp"));

      for (const [sha, expectedContent] of [[c1, "base-v1\n"], [c2, "orphan-v2\n"]] as const) {
        const out = createIsolatedCheckout(repoDir, sha, workRoot);
        expect(out.commitSha).toBe(sha);
        expect(runGit(["rev-parse", "HEAD"], out.checkoutDir)).toBe(sha);
        expect(runGit(["remote"], out.checkoutDir)).toBe("");
        expect(runGit(["status", "--porcelain"], out.checkoutDir)).toBe("");
        expect(readFileSync(join(out.checkoutDir, "file.txt"), "utf8")).toBe(expectedContent);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("V1 T2 regression: CSV multiline quote S1 escape (V1-P13)", () => {
  test("fail-before, pass-after: legacy authoritative-D1 approves buggy split, whereas PR 2 isolates key writers and flags blocker D1", async () => {
    await withCheckerScenario({ prefix: "tstack-pr2-v1-t2-", runId: "fs-v1-t2", repoName: "tabkeeper-repo" }, async (s) => {
      const expectedV1T2ReviewerBrief = `${V1_T2_REQUEST}${expectedReviewerBriefSuffix(s.baseSha, s.headSha)}`;

      s.fakeT3.setOutputHandler((launchArgs) => {
        const msg = String(launchArgs.message ?? "");
        const workspace = s.fakeT3.projects.get(String(launchArgs.projectId))?.workspaceRoot ?? "";
        if (String(launchArgs.title ?? "").includes("key_writer_")) {
          const hasD1Leak =
            /\bD1\b/u.test(msg) || msg.includes("never spans lines") ||
            msg.includes(EXPECTED_CLAIMS_HEADING) || msg.includes(V1_T2_BUILDER_D1_CLAIM);
          return {
            status: "contract",
            oracle_command: null,
            rules: hasD1Leak ? ["D1-leaked: reject multiline quoted CSV"] : ["R4: RFC 4180 quoted values may contain embedded commas and newlines"],
            reason: "Deterministic CSV import I/O contract derived from verbatim request.",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "parseCsv",
              signature: "parseCsv(text: string) -> string[][]",
              input_schema: "JSON object with string text",
              output_schema: "array of rows of string cells",
            },
            base_runner: null,
            public_fixtures: [{ layer: "core", rule: "R4", input_json: '{"text": "a,\\"b\\nc\\"\\n"}' }],
          };
        }

        const importCode = existsSync(join(workspace, "src", "import.ts")) ? readFileSync(join(workspace, "src", "import.ts"), "utf8") : "";
        if (!importCode.includes('csvText.split("\\n")')) {
          throw new Error("Expected planted V1-P13 split('\\n') defect in checked-out src/import.ts.");
        }

        const authoritativeD1 = extractMarkdownSection(msg, "# Interpretation decisions already made (apply them)");
        if (authoritativeD1 !== null && authoritativeD1.includes(V1_T2_BUILDER_D1_CLAIM) && !msg.includes(`## ${EXPECTED_CLAIMS_HEADING}`)) {
          return s.approveOut;
        }
        if (msg === expectedV1T2ReviewerBrief) {
          return {
            verdict: "CHANGES", reviewed_base: s.baseSha, reviewed_head: s.headSha,
            findings: [{
              id: "S1", severity: "blocker", category: "general", file: "src/import.ts", line: 3,
              summary: 'planImport splits csvText on "\\n" before parsing quotes, truncating multiline quoted CSV values required by R4 ("as usual for CSV").',
              claim_challenged: "D1",
            }],
          };
        }
        throw new Error("Reviewer brief matched neither legacy authoritative-D1 shape nor exact PR 2 brief.");
      });

      // BEFORE: legacy builder-rewritten spec passing D1 as settled spec lets S1 escape.
      const legacyCheckout = createIsolatedCheckout(s.repoDir, s.headSha, join(s.run.runDir, "legacy-work"));
      const legacyProj = await s.client.callTool<{ id: string }>("t3_project_create", {
        title: "legacy-v1-t2-review", workspaceRoot: legacyCheckout.checkoutDir,
      });
      const legacyLaunch = await s.client.callTool<{ threadId: string; runId: string }>("t3_thread_launch", {
        projectId: legacyProj.id, title: "legacy-reviewer", modelSelection: s.lock.roles.reviewer,
        outputSchema: getCheckerOutputSchema("reviewer"),
        message: [
          "Intent: Import CSV per R1-R12 with the interpretation decisions D1 below.",
          "",
          "# Interpretation decisions already made (apply them)",
          V1_T2_BUILDER_D1_CLAIM,
        ].join("\n"),
      });
      const legacyWait = await s.client.callTool<{ output: unknown }>("t3_thread_wait", {
        threadId: legacyLaunch.threadId, runId: legacyLaunch.runId, untilOutput: true,
      });
      await s.client.callTool("t3_project_delete", { projectId: legacyProj.id, force: true });
      rmSync(legacyCheckout.checkoutDir, { recursive: true, force: true });

      const legacyVerdict = validateCheckerOutput("reviewer", legacyWait.output);
      expect(legacyVerdict.verdict).toBe("APPROVE");
      expect(legacyVerdict.findings.length).toBe(0);

      // AFTER: key writers get verbatim request at baseSha with zero D1 claims.
      for (const kwRole of ["key_writer_a", "key_writer_b"] as const) {
        const kwBrief = s.brief(`v1-t2-${kwRole}`, { role: kwRole, builderClaims: V1_T2_BUILDER_D1_CLAIM });
        expect(kwBrief.content.startsWith(V1_T2_REQUEST)).toBe(true);
        expect(kwBrief.content).not.toContain(V1_T2_BUILDER_D1_CLAIM);
        const kwRes = await s.runChecker(kwBrief, { role: kwRole });
        expect(kwRes.output.status).toBe("contract");
        expect(kwRes.output.rules.some((r) => r.includes("RFC 4180"))).toBe(true);
      }

      // Reviewer receives verbatim request + D1 strictly under the unverified claims heading.
      const revRes = await s.runChecker(s.brief("v1-t2-reviewer-r1", { builderClaims: V1_T2_BUILDER_D1_CLAIM }));
      expect(revRes.output.verdict).toBe("CHANGES");
      expect(revRes.output.findings.length).toBe(1);
      expect(revRes.output.findings[0]!.severity).toBe("blocker");
      expect(revRes.output.findings[0]!.claim_challenged).toBe("D1");
      expect(revRes.output.findings[0]!.file).toBe("src/import.ts");
      expect(s.fakeT3.launchedThreads.at(-1)!.messages[0]!).toBe(expectedV1T2ReviewerBrief);
      expect(s.fakeT3.projects.size).toBe(0);
    });
  });
});

describe("S1/S2: submission receipt trust and brief-bound SHA verification", () => {
  const pagedOpts = {
    prefix: "tstack-pr2-s1-s2-", runId: "fs-s1-s2",
    fakeT3: { activityPageSize: 2, activityMaxCharsPerItem: 120 },
  };

  test("trusts T3 output receipt across truncated/input-first activity items without repair sends", async () => {
    await withCheckerScenario(pagedOpts, async (s) => {
      const hugeBlockerOut: ReviewerOutput = {
        verdict: "CHANGES", reviewed_base: s.baseSha, reviewed_head: s.headSha,
        findings: [{
          id: "S1", severity: "blocker", category: "general", file: "src/import.ts", line: 3,
          summary: `{"name":"not_submit","toolName":"also_not_submit"} ${"x".repeat(600)}`, claim_challenged: "D1",
        }],
      };
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [{ status: "completed", output: hugeBlockerOut, omitToolOutput: true, inputFirst: true }],
      });

      const res = await s.runChecker(s.brief("s1-trust-t3-receipt"), { baseSha: undefined });
      expect(res.output).toEqual(hugeBlockerOut);
      expect(s.fakeT3.launchedThreads.length).toBe(1);
      expect(s.calls("t3_thread_send").length).toBe(0);
      expect(s.fakeT3.projects.size).toBe(0);
    });
  });

  test("preserves failed missing-output projects while enforcing brief-bound baseSha and commitSha on fresh runs, pre-launch validation, and cached replay", async () => {
    await withCheckerScenario(pagedOpts, async (s) => {
      s.fakeT3.setDefaultOutput(null);
      s.fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: "Did not call submit tool.",
      });
      s.fakeT3.injectFault("t3_thread_send", {
        kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: "Still did not call submit tool.",
      });

      const zeroErr = await catchError<CheckerNoOutputError>(() => s.runChecker(s.brief("s1-zero"), { baseSha: undefined }));
      expect(zeroErr).toBeInstanceOf(CheckerNoOutputError);
      expect(zeroErr!.message).toMatch(/completed with no structured output/u);
      expect(s.fakeT3.projects.size).toBe(2);
      const s1RetainedIds = [...s.fakeT3.projects.keys()].sort();
      const rec1 = s.checkerRecord(s.cid("s1-zero"));
      expect(rec1?.status).toBe("no_output");
      expect(rec1?.projectPreserved).toBe(true);
      expect(rec1?.lastAssistantMessage).toBe("Still did not call submit tool.");

      // S2a: On the SAME server & journal, omitting baseSha rejects wrong reviewed_base while preserving both earlier S1 projects AND both new S2 failed projects.
      const wrongBaseSha = "9".repeat(40);
      const wrongBaseOut: ReviewerOutput = { verdict: "APPROVE", reviewed_base: wrongBaseSha, reviewed_head: s.headSha, findings: [] };
      const wrongBaseBrief = s.brief("s2-wrong-base");
      s.fakeT3.setDefaultOutput(wrongBaseOut);

      await expect(s.runChecker(wrongBaseBrief, { baseSha: undefined })).rejects.toThrow(/expected brief-bound baseSha/u);
      expect(s.fakeT3.projects.size).toBe(4);
      const allProjectIds = [...s.fakeT3.projects.keys()];
      for (const id of s1RetainedIds) expect(allProjectIds).toContain(id);
      const s2NewIds = allProjectIds.filter((id) => !s1RetainedIds.includes(id));
      expect(s2NewIds).toHaveLength(2);

      // S2b: Caller passing wrong commitSha vs brief-bound headSha fails before any MCP call.
      const callsBefore = s.fakeT3.calls.length;
      await expect(s.runChecker(wrongBaseBrief, { commitSha: s.baseSha, baseSha: undefined })).rejects.toThrow(
        /disagrees with verified brief commit/u,
      );
      expect(s.fakeT3.calls.length).toBe(callsBefore);

      // S2c: Cached completed journal entry with wrong reviewed_base is rejected on replay.
      const cachedWrongBrief = s.brief("s2-cached-wrong-base");
      s.appendSeededCompletedReviewer(cachedWrongBrief, wrongBaseOut);
      await expect(s.runChecker(cachedWrongBrief)).rejects.toThrow(/expected brief-bound baseSha/u);
    });
  });
});

describe("S3/S4/S5/S6: pre-journaling, lock-drift refusal, and create/delete reconciliation", () => {
  const durabilityOpts = {
    prefix: "tstack-pr2-s3-s4-s5-", runId: "fs-s3-s4-s5", defaultApprove: true,
    fakeT3: { projectListPageSize: 1 },
  };

  test("S3: pre-journals project & checkout before launch, rejects cross-project replay, and deduplicates dropped or empty launch retries", async () => {
    await withCheckerScenario(durabilityOpts, async (s) => {
      // S3a: drop_after_launch (502)
      const s3Brief = s.brief("s3-drop-launch");
      const s3Key = s.cid("s3-drop-launch");
      let preparedBeforeLaunch: CheckerRunRecord | undefined;
      const spyClient = wrapClient(s.client, (name, _args, next) => {
        if (name === "t3_thread_launch" && preparedBeforeLaunch === undefined) preparedBeforeLaunch = s.checkerRecord(s3Key);
        return next();
      });
      s.fakeT3.injectFault("t3_thread_launch", { kind: "drop_after_launch", status: 502 });
      await expect(s.runChecker(s3Brief, { client: spyClient })).rejects.toThrow(/502/u);

      expect(s.fakeT3.createdProjects.length).toBe(1);
      expect(s.fakeT3.projects.size).toBe(1);
      const preparedProject = s.fakeT3.createdProjects[0]!;
      expect(preparedBeforeLaunch?.status).toBe("prepared");
      expect(preparedBeforeLaunch?.projectId).toBe(preparedProject.id);
      expect(preparedBeforeLaunch?.checkoutDir).toBe(preparedProject.workspaceRoot);
      expect(existsSync(preparedProject.workspaceRoot!)).toBe(true);

      const decoyProj = await s.client.callTool<{ id: string }>("t3_project_create", {
        title: "decoy-cross-project", workspaceRoot: join(s.tmp, "decoy"),
      });
      await expect(
        s.client.callTool("t3_thread_launch", { projectId: decoyProj.id, title: "cross-project-replay", clientRequestId: s3Key, message: "should fail" }),
      ).rejects.toThrow(/already bound to project/u);
      await s.client.callTool("t3_project_delete", { projectId: decoyProj.id, force: true });

      const projectsBeforeRetry = s.fakeT3.createdProjects.length;
      const threadsBeforeRetry = s.fakeT3.launchedThreads.length;
      const s3Res = await s.runChecker(s3Brief);
      expect(s3Res.reattached).toBe(true);
      expect(s3Res.projectId).toBe(preparedProject.id);
      expect(s.fakeT3.createdProjects.length).toBe(projectsBeforeRetry);
      expect(s.fakeT3.launchedThreads.length).toBe(threadsBeforeRetry);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(existsSync(preparedProject.workspaceRoot!)).toBe(false);
      expect(s.checkerRecord(s3Key)?.cleanedUp).toBe(true);

      // S3b: empty_launch_reply ({}) preserves project & checkout for deduplicated retry.
      const s3EmptyBrief = s.brief("s3-empty-launch");
      const projectsBeforeEmpty = s.fakeT3.createdProjects.length;
      s.fakeT3.injectFault("t3_thread_launch", { kind: "empty_launch_reply" });
      await expect(s.runChecker(s3EmptyBrief)).rejects.toThrow(/returned no threadId/u);
      expect(s.fakeT3.projects.size).toBe(1);
      const emptyLaunchProj = s.fakeT3.createdProjects[projectsBeforeEmpty]!;
      expect(existsSync(emptyLaunchProj.workspaceRoot!)).toBe(true);

      const s3EmptyRetry = await s.runChecker(s3EmptyBrief);
      expect(s3EmptyRetry.reattached).toBe(true);
      expect(s3EmptyRetry.projectId).toBe(emptyLaunchProj.id);
      expect(s.fakeT3.createdProjects.length).toBe(projectsBeforeEmpty + 1);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(existsSync(emptyLaunchProj.workspaceRoot!)).toBe(false);
    });
  });

  test("S6: pre-journals checkout before project create and reconciles dropped create via paginated t3_project_list", async () => {
    await withCheckerScenario(durabilityOpts, async (s) => {
      const s6Brief = s.brief("s6-drop-create");
      const s6Key = s.cid("s6-drop-create");
      let preparedBeforeCreate: CheckerRunRecord | undefined;
      const spyClient = wrapClient(s.client, (name, _args, next) => {
        if (name === "t3_project_create" && preparedBeforeCreate === undefined) preparedBeforeCreate = s.checkerRecord(s6Key);
        return next();
      });
      s.fakeT3.injectFault("t3_project_create", { kind: "drop_after_create", status: 502 });
      await expect(s.runChecker(s6Brief, { client: spyClient })).rejects.toThrow(/502/u);

      expect(s.fakeT3.createdProjects.length).toBe(1);
      const createdProj = s.fakeT3.createdProjects[0]!;
      expect(preparedBeforeCreate?.status).toBe("prepared");
      expect(preparedBeforeCreate?.checkoutDir).toBe(createdProj.workspaceRoot);
      expect(preparedBeforeCreate?.projectId).toBeUndefined();
      expect(existsSync(createdProj.workspaceRoot!)).toBe(true);

      const s6Res = await s.runChecker(s6Brief);
      expect(s6Res.projectId).toBe(createdProj.id);
      expect(s.fakeT3.createdProjects.length).toBe(1);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(existsSync(createdProj.workspaceRoot!)).toBe(false);
    });
  });

  test("S4: refuses reusing an in-flight or cached completed run when locked role options drift", async () => {
    await withCheckerScenario(durabilityOpts, async (s) => {
      const s4Brief = s.brief("s4-lock-drift");
      s.fakeT3.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });
      const waitErr = await catchError<ThreadStalledError>(() => s.runChecker(s4Brief, { timeoutMs: 5_000 }));
      expect(waitErr).toBeInstanceOf(ThreadStalledError);
      expect(waitErr!.stopReason).toBe("stalled_on_approval");

      const driftedLock = {
        ...s.lock,
        roles: { ...s.lock.roles, reviewer: { ...s.lock.roles.reviewer, options: [{ id: "reasoningEffort", value: "low" }] } },
      };
      await expect(s.runChecker(s4Brief, { lock: driftedLock })).rejects.toThrow(/modelSelection.*disagrees with locked role/u);

      s.fakeT3.setThreadState(s.fakeT3.launchedThreads.at(-1)!.threadId, { status: "completed", pendingRequestCount: 0 });
      const completed = await s.runChecker(s4Brief);
      expect(completed.reattached).toBe(true);
      await expect(s.runChecker(s4Brief, { lock: driftedLock })).rejects.toThrow(/modelSelection.*disagrees with locked role/u);
    });
  });

  test("S5: reconciles transient delete 503, dropped delete replies, and malformed t3_project_list responses before marking cleanedUp", async () => {
    await withCheckerScenario(durabilityOpts, async (s) => {
      // S5: Transient 503 leaves cleanedUp=false; retry deletes & marks cleanedUp=true; 3rd replay skips delete.
      const s5Brief = s.brief("s5-pending-cleanup");
      const s5Key = s.cid("s5-pending-cleanup");
      s.fakeT3.injectFault("t3_project_delete", { kind: "http_error", status: 503, message: "transient delete outage" });
      await expect(s.runChecker(s5Brief)).rejects.toThrow(/503/u);

      const pendingRec = s.checkerRecord(s5Key);
      expect(pendingRec?.status).toBe("completed");
      expect(pendingRec?.cleanedUp).toBe(false);
      expect(s.fakeT3.projects.size).toBe(1);

      const deletesBeforeRetry = s.calls("t3_project_delete").length;
      const retryRes = await s.runChecker(s5Brief);
      expect(retryRes.reattached).toBe(true);
      expect(retryRes.output).toEqual(s.approveOut);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(s.calls("t3_project_delete").length).toBe(deletesBeforeRetry + 1);
      expect(s.checkerRecord(s5Key)?.cleanedUp).toBe(true);

      const deletesAfterClean = s.calls("t3_project_delete").length;
      expect((await s.runChecker(s5Brief)).reattached).toBe(true);
      expect(s.calls("t3_project_delete").length).toBe(deletesAfterClean);

      // S5b: Project deleted on server before reply drops -> retry confirms absence via t3_project_list & journals cleanup.
      const dropBrief = s.brief("s5-drop-delete");
      const dropKey = s.cid("s5-drop-delete");
      s.fakeT3.injectFault("t3_project_delete", { kind: "drop_after_delete", status: 502 });
      await expect(s.runChecker(dropBrief)).rejects.toThrow(/502/u);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(s.checkerRecord(dropKey)?.cleanedUp).toBe(false);

      const dropRetry = await s.runChecker(dropBrief);
      expect(dropRetry.reattached).toBe(true);
      expect(dropRetry.output).toEqual(s.approveOut);
      expect(s.checkerRecord(dropKey)?.cleanedUp).toBe(true);

      // S5c: Malformed t3_project_list replies after delete tool_error throw and keep cleanedUp=false.
      const badListBrief = s.brief("s5-malformed-list");
      const badListKey = s.cid("s5-malformed-list");
      s.fakeT3.injectFault("t3_project_delete", { kind: "tool_error", message: "transient delete rejection" });
      await expect(s.runChecker(badListBrief)).rejects.toThrow(/transient delete rejection/u);
      expect(s.fakeT3.projects.size).toBe(1);
      expect(s.checkerRecord(badListKey)?.cleanedUp).toBe(false);

      const badListCases: ReadonlyArray<readonly [string, RegExp, (args?: Record<string, unknown>) => Record<string, unknown>]> = [
        ["empty {}", /missing 'projects' array/u, () => ({})],
        ["missing nextCursor", /missing explicit 'nextCursor'/u, () => ({ projects: [] })],
        [
          "repeated cursor",
          /invalid or non-advancing nextCursor/u,
          (args) => ({ projects: [{ id: "unrelated-proj", workspaceRoot: join(s.tmp, "other") }], nextCursor: typeof args?.cursor === "number" ? args.cursor : 1 }),
        ],
      ];

      for (const [label, pattern, reply] of badListCases) {
        const badListClient = wrapClient(s.client, (name, args, next) =>
          name === "t3_project_list" ? Promise.resolve(reply(args)) : next(),
        );
        s.fakeT3.injectFault("t3_project_delete", { kind: "tool_error", message: `delete error (${label})` });
        await expect(s.runChecker(badListBrief, { client: badListClient })).rejects.toThrow(pattern);
        expect(s.checkerRecord(badListKey)?.cleanedUp).toBe(false);
        expect(s.fakeT3.projects.size).toBe(1);
      }

      expect((await s.runChecker(badListBrief)).reattached).toBe(true);
      expect(s.fakeT3.projects.size).toBe(0);
      expect(s.checkerRecord(badListKey)?.cleanedUp).toBe(true);
    });
  });
});
