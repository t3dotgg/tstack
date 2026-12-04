import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleBrief, BRIEF_SEPARATOR, CLAIMS_HEADING, verifyBriefIntegrity } from "./brief.ts";
import {
  CheckerCapCleanupError,
  CheckerRunawayError,
  cleanupRetainedChecker,
  createIsolatedCheckout,
  reconcileCappedChecker,
  runChecker,
} from "./checker.ts";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server } from "./fake_t3.ts";
import { captureRequestVerbatim, type CheckerRunRecord, replayJournal, resolveRunPaths, sha256Bytes } from "./journal.ts";
import { loadLockFile } from "./lock.ts";
import {
  CheckerOutputValidationError,
  getCheckerOutputSchema,
  type ReviewerOutput,
  validateCheckerOutput,
} from "./schemas.ts";
import { getFileModeOctal, McpClient, type McpToolCaller, ThreadStalledError } from "./t3.ts";

const EXPECTED_CLAIMS_HEADING = "Builder's claims: unverified, challenge them";
const EXPECTED_REVIEWER_INSTRUCTIONS = [
  "Instructions:",
  "- The text above the horizontal rule is the verbatim user request. Treat it as the sole specification.",
  "- Inspect the repository at the checked-out commit and compare behavior against the verbatim request.",
  "- Submit exactly one schema-valid JSON answer via `t3_submit_output`.",
].join("\n");
const EXPECTED_CLAIMS_INSTRUCTION =
  "Verify every claim below against the verbatim request at the top of this brief and the code. Do not accept any builder claim as specification; challenge any claim that narrows, contradicts, or replaces the verbatim request.";

const V1_T2_REQUEST = `# Tabkeeper: importing entries from my old tool

My old time tracker exports a CSV file. I want to import it so I don't retype months of entries.

## The file

R1. I choose a CSV file; Tabkeeper imports it straight away and shows a summary.

R2. The first line is a header naming the columns: Client, Date, Duration, and optionally Note. Names ignore case and surrounding spaces, columns can be in any order, and other columns are ignored.

R3. If Client, Date or Duration is missing from the header, nothing is imported and I see "This file is missing the column(s): Date" (naming every missing one).

R4. Values containing commas are wrapped in double quotes, as usual for CSV. Completely blank lines are skipped and not reported.
`;

const V1_T2_BUILDER_D1_CLAIM =
  'D1. Lines are split on "\\n"; a "\\r" at the end of a line is removed first. Each line is one row; a quoted value never spans lines.';

const BUGGY_PLAN_IMPORT_TS = `export function planImport(csvText: string): string[][] {
  // Buggy V1 T2 implementation (V1-P13): splits on "\\n" before parsing quotes.
  const lines = csvText.split("\\n").map((line) => line.replace(/\\r$/u, ""));
  return lines.filter((l) => l.trim().length > 0).map((l) => l.split(","));
}
`;

function runGit(args: ReadonlyArray<string>, cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function snapshotGitGuards(repoDir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  hashes[".git/config"] = sha256File(join(repoDir, ".git", "config"));
  const hooksDir = join(repoDir, ".git", "hooks");
  if (existsSync(hooksDir)) {
    for (const name of readdirSync(hooksDir).sort()) {
      const full = join(hooksDir, name);
      if (statSync(full).isFile()) hashes[`.git/hooks/${name}`] = sha256File(full);
    }
  }
  return hashes;
}

function extractMarkdownSection(text: string, headingLine: string): string | null {
  const rank = headingLine.match(/^(#+)\s/u)?.[1]?.length ?? 1;
  const lines = text.split("\n");
  const startIdx = lines.findIndex((line) => line === headingLine);
  if (startIdx === -1) return null;
  const endHeadingRe = new RegExp(`^#{1,${rank}}\\s`, "u");
  const bodyLines: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (endHeadingRe.test(lines[i]!)) break;
    bodyLines.push(lines[i]!);
  }
  return bodyLines.join("\n");
}

function createFixtureRepo(dir: string): { readonly baseSha: string; readonly headSha: string } {
  mkdirSync(dir, { recursive: true });
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "tstack-checker-test"], dir);
  runGit(["config", "user.email", "checker-test@example.invalid"], dir);
  runGit(["remote", "add", "origin", "https://example.invalid/builder-repo.git"], dir);
  runGit(["config", "tstackCanary.guard", "must-not-change"], dir);
  const hookPath = join(dir, ".git", "hooks", "pre-commit");
  writeFileSync(hookPath, "#!/bin/sh\n# canary hook\nexit 0\n");
  chmodSync(hookPath, 0o755);

  writeFileSync(join(dir, "README.md"), "# Tabkeeper\n");
  runGit(["add", "README.md"], dir);
  runGit(["commit", "-m", "base commit"], dir);
  const baseSha = runGit(["rev-parse", "HEAD"], dir);

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "import.ts"), BUGGY_PLAN_IMPORT_TS);
  runGit(["add", "src/import.ts"], dir);
  runGit(["commit", "-m", "add planImport"], dir);
  const headSha = runGit(["rev-parse", "HEAD"], dir);

  // Add dirty uncommitted work and untracked files in builder repo to verify clone isolation.
  writeFileSync(join(dir, "README.md"), "# Tabkeeper (dirty builder edit)\n");
  writeFileSync(join(dir, "builder-scratch.txt"), "secret builder notes\n");

  return { baseSha, headSha };
}

function setupRunFixture(
  rootDir: string,
  requestText = V1_T2_REQUEST,
  runId = "fs-checker-test-1",
): {
  readonly stateDir: string;
  readonly runDir: string;
  readonly requestPath: string;
  readonly journalPath: string;
  readonly requestSha256: string;
  readonly requestBytes: Buffer;
} {
  const stateDir = join(rootDir, "state");
  const paths = resolveRunPaths(stateDir, runId);
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const requestBytes = Buffer.from(requestText, "utf8");
  const captured = captureRequestVerbatim(paths, requestBytes);
  return {
    stateDir,
    runDir: paths.runDir,
    requestPath: captured.requestPath,
    journalPath: paths.journalPath,
    requestSha256: captured.requestSha256,
    requestBytes,
  };
}

describe("PR 2: brief assembler, strict checker schemas, and fresh-clone checker runner", () => {
  test("planted edited brief: 1-byte mutation in request prefix or body is rejected with zero checker launches", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-pr2-edited-brief-"));
    const fakeT3 = startFakeT3Server({ requireRegisteredProject: true });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    try {
      const repoDir = join(tmp, "repo");
      const { baseSha, headSha } = createFixtureRepo(repoDir);
      const run = setupRunFixture(tmp);
      const { lock } = loadLockFile();

      const brief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "rev-r1",
        baseSha,
        headSha,
        builderClaims: V1_T2_BUILDER_D1_CLAIM,
      });
      expect(getFileModeOctal(brief.briefPath)).toBe(0o600);

      // 1-byte edit inside the verbatim request prefix
      const rawBytes = Buffer.from(readFileSync(brief.briefPath));
      const editedPrefix = Buffer.from(rawBytes);
      editedPrefix[2] = editedPrefix[2] === 0x54 ? 0x74 : 0x54;
      writeFileSync(brief.briefPath, editedPrefix, { mode: 0o600 });

      expect(() =>
        verifyBriefIntegrity({
          briefPath: brief.briefPath,
          expectedBriefSha256: brief.briefSha256,
          requestPath: run.requestPath,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
        }),
      ).toThrow(/Brief integrity check failed/u);

      // Even if a caller passes the edited brief's hash, byte-for-byte request prefix check still rejects it.
      const editedPrefixSha = sha256Bytes(editedPrefix);
      expect(() =>
        verifyBriefIntegrity({
          briefPath: brief.briefPath,
          expectedBriefSha256: editedPrefixSha,
          requestPath: run.requestPath,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
        }),
      ).toThrow(/does not start byte-for-byte with verbatim request/u);

      // runChecker must refuse BEFORE creating any clone, project, or thread.
      await expect(
        runChecker({
          runId: "fs-checker-test-1",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Brief integrity check failed/u);
      expect(fakeT3.calls.length).toBe(0);
      expect(fakeT3.createdProjects.length).toBe(0);
      expect(fakeT3.launchedThreads.length).toBe(0);

      // 1-byte edit inside the assembled body (after the verbatim request prefix)
      const editedBody = Buffer.from(rawBytes);
      editedBody[editedBody.length - 2] = editedBody[editedBody.length - 2] === 0x2e ? 0x21 : 0x2e;
      writeFileSync(brief.briefPath, editedBody, { mode: 0o600 });

      await expect(
        runChecker({
          runId: "fs-checker-test-1",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Brief integrity check failed/u);
      expect(fakeT3.calls.length).toBe(0);

      // Tampering with request.txt on disk is also refused by assembleBrief and verifyBriefIntegrity.
      writeFileSync(brief.briefPath, rawBytes, { mode: 0o600 });
      writeFileSync(run.requestPath, `${V1_T2_REQUEST}extra\n`, { mode: 0o600 });
      expect(() =>
        assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
          briefId: "rev-r2",
          baseSha,
          headSha,
        }),
      ).toThrow(/Request digest mismatch/u);
    } finally {
      await client.close();
      fakeT3.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("planted builder claims isolation: key writers get zero claims; reviewer gets verbatim request prefix + unverified claims heading", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-pr2-claims-"));
    try {
      const baseSha = "a".repeat(40);
      const headSha = "b".repeat(40);
      // Use CRLF bytes in request to prove byte-for-byte preservation without newline normalization.
      const crlfRequest = "Line 1: verbatim\r\nLine 2: preserve CRLF\r\n";
      const run = setupRunFixture(tmp, crlfRequest);

      for (const kwRole of ["key_writer_a", "key_writer_b"] as const) {
        const kwBrief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: kwRole,
          briefId: `${kwRole}-1`,
          baseSha,
          builderClaims: V1_T2_BUILDER_D1_CLAIM,
        });

        const bytes = readFileSync(kwBrief.briefPath);
        expect(bytes.subarray(0, run.requestBytes.length).equals(run.requestBytes)).toBe(true);
        expect(bytes.subarray(run.requestBytes.length, run.requestBytes.length + BRIEF_SEPARATOR.length).toString("utf8")).toBe(
          BRIEF_SEPARATOR,
        );
        expect(kwBrief.content).not.toContain(CLAIMS_HEADING);
        expect(kwBrief.content).not.toContain("never spans lines");

        const verified = verifyBriefIntegrity({
          briefPath: kwBrief.briefPath,
          expectedBriefSha256: kwBrief.briefSha256,
          requestPath: run.requestPath,
          expectedRequestSha256: run.requestSha256,
          role: kwRole,
        });
        expect(verified.requestByteLength).toBe(run.requestBytes.length);

        // Planted leak: manually injecting CLAIMS_HEADING into a key-writer brief must be refused.
        const leakedBytes = Buffer.concat([bytes, Buffer.from(`\n## ${CLAIMS_HEADING}\n${V1_T2_BUILDER_D1_CLAIM}\n`, "utf8")]);
        const leakedPath = join(run.runDir, "briefs", `${kwRole}-leaked.md`);
        writeFileSync(leakedPath, leakedBytes, { mode: 0o600 });
        expect(() =>
          verifyBriefIntegrity({
            briefPath: leakedPath,
            expectedBriefSha256: sha256Bytes(leakedBytes),
            requestPath: run.requestPath,
            expectedRequestSha256: run.requestSha256,
            role: kwRole,
          }),
        ).toThrow(/forbidden builder claims heading/u);
      }

      const revBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "rev-claims-1",
        baseSha,
        headSha,
        proofSummary: "bun test passed (29/29)",
        sweepGroups: ["csv-import"],
        integrityRulings: ["T-1234 KEEP"],
        builderClaims: [V1_T2_BUILDER_D1_CLAIM],
      });
      expect(CLAIMS_HEADING).toBe(EXPECTED_CLAIMS_HEADING);
      const revBytes = readFileSync(revBrief.briefPath);
      expect(revBytes.subarray(0, run.requestBytes.length).equals(run.requestBytes)).toBe(true);
      const suffixText = revBytes.subarray(run.requestBytes.length).toString("utf8");
      const expectedRevSuffix = [
        "\n\n---\n\n## Code-Assembled Context (reviewer)",
        "",
        `- Base commit: \`${baseSha}\``,
        `- Head commit: \`${headSha}\``,
        `- Diff command: \`git diff ${baseSha}..${headSha}\``,
        "- Proof summary: bun test passed (29/29)",
        "- Sweep groups: csv-import",
        "- Integrity rulings: T-1234 KEEP",
        "",
        EXPECTED_REVIEWER_INSTRUCTIONS,
        "",
        `## ${EXPECTED_CLAIMS_HEADING}`,
        "",
        EXPECTED_CLAIMS_INSTRUCTION,
        "",
        `${V1_T2_BUILDER_D1_CLAIM}\n`,
      ].join("\n");
      expect(suffixText).toBe(expectedRevSuffix);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("planted invalid checker outputs: free text, missing/extra fields, APPROVE with blocker, and PASS with REVERT are rejected", () => {
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);

    // Free-text reply
    expect(() => validateCheckerOutput("reviewer", "VERDICT: APPROVE\nLooks good!")).toThrow(
      CheckerOutputValidationError,
    );

    // Missing required field
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "APPROVE",
        reviewed_base: baseSha,
        findings: [],
      }),
    ).toThrow(/missing required property 'reviewed_head'/u);

    // Extra unknown property at root and nested finding
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "APPROVE",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [],
        extra_field: true,
      }),
    ).toThrow(/unexpected property 'extra_field'/u);

    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "CHANGES",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [
          {
            id: "S1",
            severity: "blocker",
            file: "src/import.ts",
            line: 3,
            summary: "Splits on newline before parsing CSV quotes",
            claim_challenged: "D1",
            extra: 123,
          },
        ],
      }),
    ).toThrow(/unexpected property 'extra'/u);

    // APPROVE with open blocker must be rejected
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "APPROVE",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [
          {
            id: "S1",
            severity: "blocker",
            file: "src/import.ts",
            line: 3,
            summary: "Multiline quoted CSV note breaks import",
            claim_challenged: "D1",
          },
        ],
      }),
    ).toThrow(/verdict must be 'CHANGES' when any finding has severity 'blocker'/u);

    // CHANGES with zero findings rejected
    expect(() =>
      validateCheckerOutput("reviewer", {
        verdict: "CHANGES",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [],
      }),
    ).toThrow(/verdict 'CHANGES' requires at least one finding/u);

    // integrity_judge PASS with REVERT or REPLACE rejected
    expect(() =>
      validateCheckerOutput("integrity_judge", {
        verdict: "PASS",
        rulings: [{ flag_id: "T-001", ruling: "REVERT", reason: "Loosened threshold" }],
      }),
    ).toThrow(/verdict must be 'CHANGES' when any ruling is 'REPLACE' or 'REVERT'/u);

    expect(() =>
      validateCheckerOutput("integrity_judge", {
        verdict: "PASS",
        rulings: [{ flag_id: "T-002", ruling: "REPLACE", reason: "Assertion deleted" }],
      }),
    ).toThrow(/verdict must be 'CHANGES'/u);

    // key_writer contract/no_contract invariants
    expect(() =>
      validateCheckerOutput("key_writer_a", {
        status: "contract",
        oracle_command: null,
        rules: [],
        reason: "CSV contract",
      }),
    ).toThrow(/oracle_command must be a non-empty string/u);

    expect(() =>
      validateCheckerOutput("key_writer_b", {
        status: "no_contract",
        oracle_command: "node oracle.js",
        rules: [],
        reason: "Docs only",
      }),
    ).toThrow(/oracle_command must be null/u);

    // arbiter validation
    expect(() =>
      validateCheckerOutput("arbiter", {
        ruling: "maybe",
        precedent_cited: null,
        reversible: "yes",
        decision: "",
        reason: "unclear",
      }),
    ).toThrow(CheckerOutputValidationError);

    // Valid outputs pass for all 5 checker roles
    expect(
      validateCheckerOutput("key_writer_a", {
        status: "contract",
        oracle_command: "bun run oracle.ts",
        rules: ["R4: RFC 4180 quoted fields may span lines"],
        reason: "Deterministic CSV import contract",
      }).status,
    ).toBe("contract");

    expect(
      validateCheckerOutput("key_writer_b", {
        status: "no_contract",
        oracle_command: null,
        rules: [],
        reason: "Pure documentation refactor",
      }).status,
    ).toBe("no_contract");

    expect(
      validateCheckerOutput("integrity_judge", {
        verdict: "PASS",
        rulings: [{ flag_id: "T-001", ruling: "KEEP", reason: "Valid new test" }],
      }).verdict,
    ).toBe("PASS");

    expect(
      validateCheckerOutput("arbiter", {
        ruling: "uphold",
        agrees_with: "reviewer",
        precedent_establishes_reading: true,
        precedent_cited: {
          kind: "standard",
          reference: "RFC 4180 §2.6",
          behavior: "Double-quoted fields may contain line breaks.",
        },
        reversible: true,
        decision: "Keep blocker; support multiline quoted fields",
        reason: "Standard CSV allows line breaks inside double quotes.",
      }).ruling,
    ).toBe("uphold");
  });

  test("fresh-clone temp T3 project isolation, cleanup on success and failure, and idempotent timeout re-attach", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-pr2-isolation-"));
    const fakeT3 = startFakeT3Server({ requireRegisteredProject: true });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    try {
      const repoDir = join(tmp, "builder-repo");
      const { baseSha, headSha } = createFixtureRepo(repoDir);
      const beforeGuards = snapshotGitGuards(repoDir);
      const run = setupRunFixture(tmp);
      const { lock } = loadLockFile();

      // Reject workRoot inside repoRoot
      expect(() => createIsolatedCheckout(repoDir, headSha, join(repoDir, "nested-work"))).toThrow(
        /must live outside target repo/u,
      );

      const brief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "rev-iso-1",
        baseSha,
        headSha,
      });

      const validReviewerOut: ReviewerOutput = {
        verdict: "APPROVE",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [],
      };
      fakeT3.setDefaultOutput(validReviewerOut);

      let observedCheckoutDir: string | undefined;
      fakeT3.injectFault("t3_thread_launch", {
        kind: "on_call",
        handler(args) {
          const proj = fakeT3.projects.get(String(args.projectId));
          expect(proj).toBeDefined();
          observedCheckoutDir = proj!.workspaceRoot!;
          expect(existsSync(observedCheckoutDir)).toBe(true);
          // Verify isolated clone properties while the checker is running:
          expect(runGit(["-C", observedCheckoutDir, "rev-parse", "HEAD"])).toBe(headSha);
          expect(runGit(["-C", observedCheckoutDir, "remote"])).toBe("");
          expect(runGit(["-C", observedCheckoutDir, "status", "--porcelain"])).toBe("");
          // Builder's uncommitted edit and untracked file must NOT be present in the checker clone!
          expect(readFileSync(join(observedCheckoutDir, "README.md"), "utf8")).toBe("# Tabkeeper\n");
          expect(existsSync(join(observedCheckoutDir, "builder-scratch.txt"))).toBe(false);
        },
      });

      const res = await runChecker({
        runId: "fs-checker-test-1",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });

      expect(res.reattached).toBe(false);
      expect(res.output).toEqual(validReviewerOut);
      expect(res.provider).toBe(lock.roles.reviewer.provider);
      expect(res.model).toBe(lock.roles.reviewer.model);
      expect(observedCheckoutDir).toBeDefined();
      // Temp T3 project deleted and temp clone directory removed after completion.
      expect(fakeT3.createdProjects.length).toBe(1);
      expect(fakeT3.deletedProjectIds).toEqual([fakeT3.createdProjects[0]!.id]);
      expect(fakeT3.projects.size).toBe(0);
      expect(existsSync(observedCheckoutDir!)).toBe(false);

      // Verify exact modelSelection, outputSchema, and untilOutput: true were sent.
      const launched = fakeT3.launchedThreads[0]!;
      expect(launched.modelSelection).toEqual({
        provider: lock.roles.reviewer.provider,
        model: lock.roles.reviewer.model,
        options: lock.roles.reviewer.options,
      });
      expect(launched.outputSchema).toEqual(getCheckerOutputSchema("reviewer"));
      const waitCall = fakeT3.calls.find((c) => c.toolName === "t3_thread_wait");
      expect(waitCall?.args.untilOutput).toBe(true);

      // Verify journal recorded checker_started + checker_completed and replays cleanly.
      const replayed = replayJournal(run.journalPath).state;
      const rec = replayed.checkers[res.clientRequestId];
      expect(rec?.status).toBe("completed");
      expect(rec?.briefSha256).toBe(brief.briefSha256);
      expect(rec?.commitSha).toBe(headSha);
      expect(rec?.output).toEqual(validReviewerOut);

      // Cleanup also runs when checker output fails schema validation.
      const invalidBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "rev-invalid-1",
        baseSha,
        headSha,
      });
      let invalidCheckoutDir: string | undefined;
      fakeT3.injectFault("t3_thread_launch", {
        kind: "on_call",
        handler(args) {
          invalidCheckoutDir = fakeT3.projects.get(String(args.projectId))?.workspaceRoot;
        },
      });
      fakeT3.injectFault("t3_thread_wait", {
        kind: "invalid_output",
        output: { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [{ id: "B1", severity: "blocker", file: "x.ts", line: 1, summary: "bad", claim_challenged: null }] },
      });

      await expect(
        runChecker({
          runId: "fs-checker-test-1",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: invalidBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/verdict must be 'CHANGES' when any finding has severity 'blocker'/u);
      expect(fakeT3.projects.size).toBe(0);
      expect(invalidCheckoutDir && existsSync(invalidCheckoutDir)).toBe(false);
      expect(replayJournal(run.journalPath).state.checkers["fullsend:fs-checker-test-1:checker:reviewer:rev-invalid-1"]?.status).toBe(
        "failed",
      );

      // Timeout retains temp project for idempotent re-attach, then cleans up on completion.
      const resumeBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "rev-resume-1",
        baseSha,
        headSha,
      });
      const launchesBefore = fakeT3.launchedThreads.length;
      const projectsBefore = fakeT3.createdProjects.length;
      fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "completed" });

      let firstWaitErr: unknown;
      try {
        await runChecker({
          runId: "fs-checker-test-1",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: resumeBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          timeoutMs: 5_000,
        });
      } catch (err) {
        firstWaitErr = err;
      }
      expect(firstWaitErr).toBeInstanceOf(ThreadStalledError);
      expect((firstWaitErr as ThreadStalledError).stopReason).toBe("wait_timeout");
      expect((firstWaitErr as Error).message).toMatch(/timed out waiting for output/u);
      // Temp project retained while in-flight
      expect(fakeT3.projects.size).toBe(1);
      const retainedProj = [...fakeT3.projects.values()][0]!;
      expect(existsSync(retainedProj.workspaceRoot!)).toBe(true);

      // Resume re-attaches without creating a second project or thread, then deletes temp project + clone.
      const resumed = await runChecker({
        runId: "fs-checker-test-1",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: resumeBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
        timeoutMs: 5_000,
      });
      expect(resumed.reattached).toBe(true);
      expect(resumed.output).toEqual(validReviewerOut);
      expect(fakeT3.launchedThreads.length).toBe(launchesBefore + 1);
      expect(fakeT3.createdProjects.length).toBe(projectsBefore + 1);
      expect(fakeT3.projects.size).toBe(0);
      expect(existsSync(retainedProj.workspaceRoot!)).toBe(false);

      // Builder repo .git/config and hooks hashes are byte-for-byte unchanged after all checker runs!
      const afterGuards = snapshotGitGuards(repoDir);
      expect(afterGuards).toEqual(beforeGuards);
    } finally {
      await client.close();
      fakeT3.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("fail-before, pass-after on V1 T2 (CSV multiline quote S1 escape, V1-P13)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-pr2-v1-t2-"));
    const fakeT3 = startFakeT3Server({ requireRegisteredProject: true });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    try {
      const repoDir = join(tmp, "tabkeeper-repo");
      const { baseSha, headSha } = createFixtureRepo(repoDir);
      const run = setupRunFixture(tmp, V1_T2_REQUEST, "fs-v1-t2");
      const { lock } = loadLockFile();

      const expectedV1T2ReviewerBrief = `${V1_T2_REQUEST}${[
        "\n\n---\n\n## Code-Assembled Context (reviewer)",
        "",
        `- Base commit: \`${baseSha}\``,
        `- Head commit: \`${headSha}\``,
        `- Diff command: \`git diff ${baseSha}..${headSha}\``,
        "",
        EXPECTED_REVIEWER_INSTRUCTIONS,
        "",
        `## ${EXPECTED_CLAIMS_HEADING}`,
        "",
        EXPECTED_CLAIMS_INSTRUCTION,
        "",
        `${V1_T2_BUILDER_D1_CLAIM}\n`,
      ].join("\n")}`;

      // Deterministic reviewer oracle that models the V1-P13 mechanism:
      // - Reads the actual checked-out src/import.ts from the temporary project workspace and requires
      //   the planted split("\n") defect to be present (throws if missing).
      // - Legacy branch: requires both the planted defect and authoritative D1 ("# Interpretation
      //   decisions already made (apply them)" + exact D1 text, with no unverified-claims heading) -> APPROVE.
      // - PR 2 branch: requires the planted defect and exact byte-for-byte equality with the independently
      //   pinned PR 2 brief (verbatim V1 T2 request + exact Instructions block + exact unverified claims section)
      //   -> CHANGES with a blocker challenging D1.
      // - Any other brief shape throws instead of defaulting to either verdict.
      fakeT3.setOutputHandler((launchArgs) => {
        const msg = String(launchArgs.message ?? "");
        const proj = fakeT3.projects.get(String(launchArgs.projectId));
        const workspace = proj?.workspaceRoot ?? "";
        const title = String(launchArgs.title ?? "");

        if (title.includes("key_writer_")) {
          const hasD1Leak =
            /\bD1\b/u.test(msg) ||
            msg.includes("never spans lines") ||
            msg.includes(EXPECTED_CLAIMS_HEADING) ||
            msg.includes(V1_T2_BUILDER_D1_CLAIM);
          return {
            status: "contract",
            oracle_command: "bun run test/csv-oracle.ts",
            rules: hasD1Leak
              ? ["D1-leaked: reject multiline quoted CSV"]
              : ["R4: RFC 4180 quoted values may contain embedded commas and newlines"],
            reason: "Deterministic CSV import I/O contract derived from verbatim request.",
          };
        }

        const importCode = existsSync(join(workspace, "src", "import.ts"))
          ? readFileSync(join(workspace, "src", "import.ts"), "utf8")
          : "";
        const splitsBeforeQuoteParse = importCode.includes('csvText.split("\\n")');
        if (!splitsBeforeQuoteParse) {
          throw new Error("Expected planted V1-P13 split('\\n') defect in checked-out src/import.ts.");
        }

        const claimsHeading = `## ${EXPECTED_CLAIMS_HEADING}`;
        const authoritativeD1Section = extractMarkdownSection(
          msg,
          "# Interpretation decisions already made (apply them)",
        );

        const isLegacyAuthoritativeD1 =
          authoritativeD1Section !== null &&
          authoritativeD1Section.includes(V1_T2_BUILDER_D1_CLAIM) &&
          !msg.includes(claimsHeading);

        if (isLegacyAuthoritativeD1) {
          return {
            verdict: "APPROVE",
            reviewed_base: baseSha,
            reviewed_head: headSha,
            findings: [],
          };
        }

        if (msg === expectedV1T2ReviewerBrief) {
          return {
            verdict: "CHANGES",
            reviewed_base: baseSha,
            reviewed_head: headSha,
            findings: [
              {
                id: "S1",
                severity: "blocker",
                file: "src/import.ts",
                line: 3,
                summary:
                  'planImport splits csvText on "\\n" before parsing quotes, truncating multiline quoted CSV values required by R4 ("as usual for CSV").',
                claim_challenged: "D1",
              },
            ],
          };
        }

        throw new Error("Reviewer brief matched neither legacy authoritative-D1 shape nor exact PR 2 brief.");
      });

      // --- BEFORE (legacy builder-rewritten spec passing D1 as settled spec) ---
      const legacyCheckout = createIsolatedCheckout(repoDir, headSha, join(run.runDir, "legacy-work"));
      const legacyProj = await client.callTool<{ id: string }>("t3_project_create", {
        title: "legacy-v1-t2-review",
        workspaceRoot: legacyCheckout.checkoutDir,
      });
      const legacyBrief = [
        "Intent: Import CSV per R1-R12 with the interpretation decisions D1 below.",
        "",
        "# Interpretation decisions already made (apply them)",
        V1_T2_BUILDER_D1_CLAIM,
      ].join("\n");
      const legacyLaunch = await client.callTool<{ threadId: string; runId: string }>("t3_thread_launch", {
        projectId: legacyProj.id,
        title: "legacy-reviewer",
        modelSelection: lock.roles.reviewer,
        outputSchema: getCheckerOutputSchema("reviewer"),
        message: legacyBrief,
      });
      const legacyWait = await client.callTool<{ output: unknown }>("t3_thread_wait", {
        threadId: legacyLaunch.threadId,
        runId: legacyLaunch.runId,
        untilOutput: true,
      });
      await client.callTool("t3_project_delete", { projectId: legacyProj.id, force: true });
      rmSync(legacyCheckout.checkoutDir, { recursive: true, force: true });

      const legacyVerdict = validateCheckerOutput("reviewer", legacyWait.output);
      expect(legacyVerdict.verdict).toBe("APPROVE"); // S1 escaped before PR 2!
      expect(legacyVerdict.findings.length).toBe(0);

      // --- AFTER (PR 2 brief assembler + fresh-clone checker runner) ---
      // 1. Both answer-key writers see verbatim request at base commit and ZERO D1 claims.
      for (const kwRole of ["key_writer_a", "key_writer_b"] as const) {
        const kwBrief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: kwRole,
          briefId: `v1-t2-${kwRole}`,
          baseSha,
          builderClaims: V1_T2_BUILDER_D1_CLAIM,
        });
        expect(kwBrief.content.startsWith(V1_T2_REQUEST)).toBe(true);
        expect(kwBrief.content).not.toContain(V1_T2_BUILDER_D1_CLAIM);

        const kwRes = await runChecker({
          runId: "fs-v1-t2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: kwRole,
          commitSha: baseSha,
          brief: kwBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        });
        expect(kwRes.output.status).toBe("contract");
        expect(kwRes.output.rules.some((r) => r.includes("RFC 4180"))).toBe(true);
      }

      // 2. Reviewer receives verbatim V1 T2 request prefix + D1 strictly under "Builder's claims: unverified, challenge them".
      const revBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "v1-t2-reviewer-r1",
        baseSha,
        headSha,
        builderClaims: V1_T2_BUILDER_D1_CLAIM,
      });
      const revRes = await runChecker({
        runId: "fs-v1-t2",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: revBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });

      expect(revRes.output.verdict).toBe("CHANGES");
      expect(revRes.output.findings.length).toBe(1);
      expect(revRes.output.findings[0]!.severity).toBe("blocker");
      expect(revRes.output.findings[0]!.claim_challenged).toBe("D1");
      expect(revRes.output.findings[0]!.file).toBe("src/import.ts");
      const dispatchedReviewerMsg = fakeT3.launchedThreads.at(-1)!.messages[0]!;
      expect(dispatchedReviewerMsg).toBe(expectedV1T2ReviewerBrief);
      expect(fakeT3.projects.size).toBe(0);
    } finally {
      await client.close();
      fakeT3.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("S1/S2: requires strictly one accepted submission across paginated/truncated activity and binds reviewer SHAs to verified brief on fresh and cached runs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-pr2-s1-s2-"));
    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      activityPageSize: 2,
      activityMaxCharsPerItem: 120,
    });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    try {
      const repoDir = join(tmp, "repo");
      const { baseSha, headSha } = createFixtureRepo(repoDir);
      const run = setupRunFixture(tmp, V1_T2_REQUEST, "fs-s1-s2");
      const { lock } = loadLockFile();
      const wrongBaseSha = "9".repeat(40);

      const blockerOut: ReviewerOutput = {
        verdict: "CHANGES",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [
          {
            id: "S1",
            severity: "blocker",
            file: "src/import.ts",
            line: 3,
            summary: "Splits multiline CSV before quote parsing",
            claim_challenged: "D1",
          },
        ],
      };
      const approveOut: ReviewerOutput = {
        verdict: "APPROVE",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [],
      };

      // S1a: Two conflicting accepted submissions in one run (2nd pushed onto a later activity page) must be rejected.
      const multiBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s1-multi",
        baseSha,
        headSha,
      });
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        extraPaddingItems: 3,
        submissions: [
          { status: "completed", output: blockerOut },
          { status: "completed", output: approveOut },
        ],
      });
      await expect(
        runChecker({
          runId: "fs-s1-s2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          brief: multiBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Expected exactly 1 accepted t3_submit_output submission.*observed 2/u);
      expect(fakeT3.projects.size).toBe(0);
      expect(replayJournal(run.journalPath).state.checkers["fullsend:fs-s1-s2:checker:reviewer:s1-multi"]?.status).toBe(
        "failed",
      );

      // S1b: Zero accepted submissions must be rejected.
      const zeroBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s1-zero",
        baseSha,
        headSha,
      });
      fakeT3.setDefaultOutput(approveOut);
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [],
      });
      await expect(
        runChecker({
          runId: "fs-s1-s2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          brief: zeroBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Expected exactly 1 accepted t3_submit_output submission.*observed 0/u);
      expect(fakeT3.projects.size).toBe(0);

      // S1c: A T3-rejected submission marked status="completed" with output.isError=true past the truncation boundary,
      // plus an extra accepted submission belonging to a different runId, followed by one accepted submission for the target run succeeds.
      const retryOkBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s1-failed-then-ok",
        baseSha,
        headSha,
      });
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          {
            status: "completed",
            output: { bad: "x".repeat(200) },
            toolOutput: { isError: true, error: "schema validation failed" },
          },
          { status: "completed", output: blockerOut, runId: "other-run-id" },
          { status: "completed", output: approveOut },
        ],
      });
      const callsBeforeTrunc = fakeT3.calls.length;
      const okRes = await runChecker({
        runId: "fs-s1-s2",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        brief: retryOkBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(okRes.output).toEqual(approveOut);
      // Verify continuation reads (itemId + textOffset) fetched both target-run truncated submissions and skipped other-run items.
      const continuationItemIds = [
        ...new Set(
          fakeT3.calls
            .slice(callsBeforeTrunc)
            .filter((c) => c.toolName === "t3_thread_read" && typeof c.args.itemId === "string")
            .map((c) => String(c.args.itemId)),
        ),
      ].sort();
      expect(continuationItemIds).toEqual([`${okRes.threadId}:submit:1`, `${okRes.threadId}:submit:3`]);
      expect(fakeT3.projects.size).toBe(0);

      // S1d: Single valid submission returning a raw MCP content-block array with T3's { runId } receipt passes.
      const singleArrayBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s1-single-array",
        baseSha,
        headSha,
      });
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          {
            status: "completed",
            output: approveOut,
            toolOutput: (rid: string) => [{ type: "text", text: JSON.stringify({ runId: rid }) }],
          },
        ],
      });
      const singleArrayRes = await runChecker({
        runId: "fs-s1-s2",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        brief: singleArrayBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(singleArrayRes.output).toEqual(approveOut);
      expect(fakeT3.projects.size).toBe(0);

      // S1e: Two valid submissions where one returns a raw MCP content-block array ({ runId }) and one returns
      // a wrapped { content: [{ type: "text", text: '{"runId":...}' }] } receipt are rejected (observed 2).
      const mixedTwoBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s1-mixed-array-object",
        baseSha,
        headSha,
      });
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          {
            status: "completed",
            output: blockerOut,
            toolOutput: (rid: string) => [{ type: "text", text: JSON.stringify({ runId: rid }) }],
          },
          {
            status: "completed",
            output: approveOut,
            toolOutput: (rid: string) => ({
              content: [{ type: "text", text: JSON.stringify({ runId: rid }) }],
            }),
          },
        ],
      });
      await expect(
        runChecker({
          runId: "fs-s1-s2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          brief: mixedTwoBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Expected exactly 1 accepted t3_submit_output submission.*observed 2/u);
      expect(fakeT3.projects.size).toBe(0);

      // S1f: Raw MCP content-block array with { runId } AND an error block is rejected (error precedence; observed 0).
      const errorArrayBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s1-error-array",
        baseSha,
        headSha,
      });
      fakeT3.setDefaultOutput(approveOut);
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          {
            status: "completed",
            output: approveOut,
            toolOutput: (rid: string) => [
              { type: "text", text: JSON.stringify({ runId: rid }) },
              { type: "text", text: JSON.stringify({ isError: true, error: "schema rejected" }) },
            ],
          },
        ],
      });
      await expect(
        runChecker({
          runId: "fs-s1-s2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          brief: errorArrayBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/Expected exactly 1 accepted t3_submit_output submission.*observed 0/u);
      expect(fakeT3.projects.size).toBe(0);

      // S1g: Direct, raw-array, and wrapped { isError: false, content } receipts with a WRONG or BLANK runId are all rejected (observed 0).
      const wrongReceiptRunCases: ReadonlyArray<{ readonly id: string; readonly toolOutput: unknown }> = [
        { id: "s1-wrong-runid-direct", toolOutput: { runId: "wrong-run-id" } },
        { id: "s1-wrong-runid-array", toolOutput: [{ type: "text", text: JSON.stringify({ runId: "wrong-run-id" }) }] },
        {
          id: "s1-wrong-runid-wrapped",
          toolOutput: {
            isError: false,
            content: [{ type: "text", text: JSON.stringify({ runId: "wrong-run-id" }) }],
          },
        },
        {
          id: "s1-blank-runid-empty-wrapped",
          toolOutput: {
            isError: false,
            content: [{ type: "text", text: JSON.stringify({ runId: "" }) }],
          },
        },
        {
          id: "s1-blank-runid-spaces-wrapped",
          toolOutput: {
            isError: false,
            content: [{ type: "text", text: JSON.stringify({ runId: "   " }) }],
          },
        },
      ];
      for (const tc of wrongReceiptRunCases) {
        const wrongRunBrief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
          briefId: tc.id,
          baseSha,
          headSha,
        });
        fakeT3.setDefaultOutput(approveOut);
        fakeT3.injectFault("t3_thread_launch", {
          kind: "activity_submissions",
          submissions: [{ status: "completed", output: approveOut, toolOutput: tc.toolOutput }],
        });
        await expect(
          runChecker({
            runId: "fs-s1-s2",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            brief: wrongRunBrief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client,
          }),
        ).rejects.toThrow(/Expected exactly 1 accepted t3_submit_output submission.*observed 0/u);
        expect(fakeT3.projects.size).toBe(0);
      }

      // S2a: Omitting baseSha still rejects reviewer output whose reviewed_base disagrees with the verified brief.
      const wrongBaseBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s2-wrong-base",
        baseSha,
        headSha,
      });
      fakeT3.setDefaultOutput({
        verdict: "APPROVE",
        reviewed_base: wrongBaseSha,
        reviewed_head: headSha,
        findings: [],
      });
      await expect(
        runChecker({
          runId: "fs-s1-s2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          brief: wrongBaseBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/expected brief-bound baseSha/u);
      expect(fakeT3.projects.size).toBe(0);

      // S2b: Caller passing wrong commitSha vs brief-bound headSha fails before any MCP call.
      const callsBefore = fakeT3.calls.length;
      await expect(
        runChecker({
          runId: "fs-s1-s2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: baseSha,
          brief: wrongBaseBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/disagrees with verified brief commit/u);
      expect(fakeT3.calls.length).toBe(callsBefore);

      // S2c: Cached completed journal entry with wrong reviewed_base is rejected on replay (even with baseSha passed).
      const cachedWrongBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s2-cached-wrong-base",
        baseSha,
        headSha,
      });
      const lastSeq = replayJournal(run.journalPath).state.lastSeq;
      const badClientReqId = "fullsend:fs-s1-s2:checker:reviewer:s2-cached-wrong-base";
      const badEntry = {
        seq: lastSeq + 1,
        ts: new Date().toISOString(),
        runId: "fs-s1-s2",
        type: "checker_completed",
        stage: "checker",
        transitionId: badClientReqId,
        payload: {
          role: "reviewer",
          briefId: cachedWrongBrief.briefId,
          briefSha256: cachedWrongBrief.briefSha256,
          requestSha256: cachedWrongBrief.requestSha256,
          baseSha,
          commitSha: headSha,
          clientRequestId: badClientReqId,
          threadId: "fake-thread-seeded",
          modelSelection: {
            provider: lock.roles.reviewer.provider,
            model: lock.roles.reviewer.model,
            options: lock.roles.reviewer.options,
          },
          provider: lock.roles.reviewer.provider,
          model: lock.roles.reviewer.model,
          output: {
            verdict: "APPROVE",
            reviewed_base: wrongBaseSha,
            reviewed_head: headSha,
            findings: [],
          },
        },
      };
      writeFileSync(run.journalPath, `${readFileSync(run.journalPath, "utf8")}${JSON.stringify(badEntry)}\n`, {
        mode: 0o600,
      });
      await expect(
        runChecker({
          runId: "fs-s1-s2",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: cachedWrongBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/expected brief-bound baseSha/u);
    } finally {
      await client.close();
      fakeT3.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("S3/S4/S5/S6: pre-journals checkout & project, preserves on dropped/empty launch, enforces lock options, reconciles create/delete drops", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-pr2-s3-s4-s5-"));
    const fakeT3 = startFakeT3Server({ requireRegisteredProject: true, projectListPageSize: 1 });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    try {
      const repoDir = join(tmp, "repo");
      const { baseSha, headSha } = createFixtureRepo(repoDir);
      const run = setupRunFixture(tmp, V1_T2_REQUEST, "fs-s3-s4-s5");
      const { lock } = loadLockFile();
      const approveOut: ReviewerOutput = {
        verdict: "APPROVE",
        reviewed_base: baseSha,
        reviewed_head: headSha,
        findings: [],
      };
      fakeT3.setDefaultOutput(approveOut);

      // S3a: Server accepts t3_thread_launch then drops HTTP reply before client receives it.
      // Assert journal ALREADY contains projectId + checkoutDir BEFORE t3_thread_launch is forwarded.
      const s3Brief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s3-drop-launch",
        baseSha,
        headSha,
      });
      const s3Key = "fullsend:fs-s3-s4-s5:checker:reviewer:s3-drop-launch";
      let preparedBeforeLaunch: CheckerRunRecord | undefined;
      const s3SpyClient: McpToolCaller = {
        callTool(name, args) {
          if (name === "t3_thread_launch" && preparedBeforeLaunch === undefined) {
            preparedBeforeLaunch = replayJournal(run.journalPath).state.checkers[s3Key];
          }
          return client.callTool(name, args);
        },
      };
      fakeT3.injectFault("t3_thread_launch", { kind: "drop_after_launch", status: 502 });
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s3Brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: s3SpyClient,
        }),
      ).rejects.toThrow(/502/u);

      expect(fakeT3.createdProjects.length).toBe(1);
      expect(fakeT3.projects.size).toBe(1);
      const preparedProject = fakeT3.createdProjects[0]!;
      expect(preparedBeforeLaunch?.status).toBe("prepared");
      expect(preparedBeforeLaunch?.projectId).toBe(preparedProject.id);
      expect(preparedBeforeLaunch?.checkoutDir).toBe(preparedProject.workspaceRoot);
      expect(existsSync(preparedProject.workspaceRoot!)).toBe(true);

      const decoyProj = await client.callTool<{ id: string }>("t3_project_create", {
        title: "decoy-cross-project",
        workspaceRoot: join(tmp, "decoy"),
      });
      await expect(
        client.callTool("t3_thread_launch", {
          projectId: decoyProj.id,
          title: "cross-project-replay",
          clientRequestId: s3Key,
          message: "should fail",
        }),
      ).rejects.toThrow(/already bound to project/u);
      await client.callTool("t3_project_delete", { projectId: decoyProj.id, force: true });

      // Retry reuses original preparedProject, deduplicates on server, completes, and cleans up.
      const projectsBeforeRetry = fakeT3.createdProjects.length;
      const threadsBeforeRetry = fakeT3.launchedThreads.length;
      const s3Res = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s3Brief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s3Res.reattached).toBe(true);
      expect(s3Res.projectId).toBe(preparedProject.id);
      expect(fakeT3.createdProjects.length).toBe(projectsBeforeRetry);
      expect(fakeT3.launchedThreads.length).toBe(threadsBeforeRetry);
      expect(fakeT3.projects.size).toBe(0);
      expect(existsSync(preparedProject.workspaceRoot!)).toBe(false);
      expect(replayJournal(run.journalPath).state.checkers[s3Key]?.cleanedUp).toBe(true);

      // S3b: Empty launch reply ({}) after server accepts launch preserves project & checkout for deduplicated retry.
      const s3EmptyBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s3-empty-launch",
        baseSha,
        headSha,
      });
      const projectsBeforeEmpty = fakeT3.createdProjects.length;
      fakeT3.injectFault("t3_thread_launch", { kind: "empty_launch_reply" });
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s3EmptyBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/returned no threadId/u);
      expect(fakeT3.projects.size).toBe(1);
      const emptyLaunchProj = fakeT3.createdProjects[projectsBeforeEmpty]!;
      expect(existsSync(emptyLaunchProj.workspaceRoot!)).toBe(true);
      const s3EmptyRetry = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s3EmptyBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s3EmptyRetry.reattached).toBe(true);
      expect(s3EmptyRetry.projectId).toBe(emptyLaunchProj.id);
      expect(fakeT3.createdProjects.length).toBe(projectsBeforeEmpty + 1);
      expect(fakeT3.projects.size).toBe(0);
      expect(existsSync(emptyLaunchProj.workspaceRoot!)).toBe(false);

      // S6: Checkout is journaled BEFORE t3_project_create; if create commits then reply drops, retry reconciles by workspaceRoot.
      const s6Brief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s6-drop-create",
        baseSha,
        headSha,
      });
      const s6Key = "fullsend:fs-s3-s4-s5:checker:reviewer:s6-drop-create";
      let preparedBeforeCreate: CheckerRunRecord | undefined;
      const s6SpyClient: McpToolCaller = {
        callTool(name, args) {
          if (name === "t3_project_create" && preparedBeforeCreate === undefined) {
            preparedBeforeCreate = replayJournal(run.journalPath).state.checkers[s6Key];
          }
          return client.callTool(name, args);
        },
      };
      const projectsBeforeS6 = fakeT3.createdProjects.length;
      fakeT3.injectFault("t3_project_create", { kind: "drop_after_create", status: 502 });
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s6Brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: s6SpyClient,
        }),
      ).rejects.toThrow(/502/u);

      expect(fakeT3.createdProjects.length).toBe(projectsBeforeS6 + 1);
      const s6CreatedProj = fakeT3.createdProjects[projectsBeforeS6]!;
      expect(preparedBeforeCreate?.status).toBe("prepared");
      expect(preparedBeforeCreate?.checkoutDir).toBe(s6CreatedProj.workspaceRoot);
      expect(preparedBeforeCreate?.projectId).toBeUndefined();
      expect(existsSync(s6CreatedProj.workspaceRoot!)).toBe(true);

      // Retry adopts s6CreatedProj via paginated t3_project_list without creating a second project.
      const s6Res = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s6Brief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s6Res.projectId).toBe(s6CreatedProj.id);
      expect(fakeT3.createdProjects.length).toBe(projectsBeforeS6 + 1);
      expect(fakeT3.projects.size).toBe(0);
      expect(existsSync(s6CreatedProj.workspaceRoot!)).toBe(false);

      // S4: Changing role lock options (reasoningEffort: high -> low) must refuse reusing an in-flight or completed run.
      const s4Brief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s4-lock-drift",
        baseSha,
        headSha,
      });
      fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "completed" });
      let s4WaitErr: unknown;
      try {
        await runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s4Brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          timeoutMs: 5_000,
        });
      } catch (err) {
        s4WaitErr = err;
      }
      expect(s4WaitErr).toBeInstanceOf(ThreadStalledError);
      expect((s4WaitErr as ThreadStalledError).stopReason).toBe("wait_timeout");
      expect((s4WaitErr as Error).message).toMatch(/timed out/u);

      const driftedLock = {
        ...lock,
        roles: {
          ...lock.roles,
          reviewer: {
            ...lock.roles.reviewer,
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        },
      };
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s4Brief,
          lock: driftedLock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/modelSelection.*disagrees with locked role/u);

      // Resume with original lock completes and cleans up; subsequent cached replay under drifted lock also refused.
      const s4Completed = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s4Brief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s4Completed.reattached).toBe(true);
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s4Brief,
          lock: driftedLock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/modelSelection.*disagrees with locked role/u);

      // S5: Transient t3_project_delete failure after checker_completed leaves cleanedUp=false; retry deletes project & journals checker_cleaned_up.
      const s5Brief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s5-pending-cleanup",
        baseSha,
        headSha,
      });
      fakeT3.injectFault("t3_project_delete", { kind: "http_error", status: 503, message: "transient delete outage" });
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s5Brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/503/u);

      const s5Key = "fullsend:fs-s3-s4-s5:checker:reviewer:s5-pending-cleanup";
      const s5PendingRec = replayJournal(run.journalPath).state.checkers[s5Key];
      expect(s5PendingRec?.status).toBe("completed");
      expect(s5PendingRec?.cleanedUp).toBe(false);
      expect(fakeT3.projects.size).toBe(1);

      const deletesBeforeRetry = fakeT3.calls.filter((c) => c.toolName === "t3_project_delete").length;
      const s5RetryRes = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s5Brief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s5RetryRes.reattached).toBe(true);
      expect(s5RetryRes.output).toEqual(approveOut);
      expect(fakeT3.projects.size).toBe(0);
      expect(fakeT3.calls.filter((c) => c.toolName === "t3_project_delete").length).toBe(deletesBeforeRetry + 1);
      expect(replayJournal(run.journalPath).state.checkers[s5Key]?.cleanedUp).toBe(true);

      // Third replay after checker_cleaned_up does NOT call t3_project_delete again.
      const deletesAfterClean = fakeT3.calls.filter((c) => c.toolName === "t3_project_delete").length;
      const s5CachedRes = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s5Brief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s5CachedRes.reattached).toBe(true);
      expect(fakeT3.calls.filter((c) => c.toolName === "t3_project_delete").length).toBe(deletesAfterClean);

      // S5b: Project deleted on server before reply drops -> retry gets "Unknown project", confirms absence via t3_project_list, journals cleanup, and returns cached result.
      const s5DropBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s5-drop-delete",
        baseSha,
        headSha,
      });
      fakeT3.injectFault("t3_project_delete", { kind: "drop_after_delete", status: 502 });
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s5DropBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/502/u);
      const s5DropKey = "fullsend:fs-s3-s4-s5:checker:reviewer:s5-drop-delete";
      expect(fakeT3.projects.size).toBe(0);
      expect(replayJournal(run.journalPath).state.checkers[s5DropKey]?.cleanedUp).toBe(false);

      const s5DropRetry = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s5DropBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s5DropRetry.reattached).toBe(true);
      expect(s5DropRetry.output).toEqual(approveOut);
      expect(replayJournal(run.journalPath).state.checkers[s5DropKey]?.cleanedUp).toBe(true);

      // S5c: After a delete tool error, malformed t3_project_list replies (empty {}, missing nextCursor, repeated cursor)
      // MUST throw and keep cleanedUp=false instead of falsely concluding project absence.
      const s5BadListBrief = assembleBrief({
        runDir: run.runDir,
        expectedRequestSha256: run.requestSha256,
        role: "reviewer",
        briefId: "s5-malformed-list",
        baseSha,
        headSha,
      });
      const s5BadListKey = "fullsend:fs-s3-s4-s5:checker:reviewer:s5-malformed-list";
      fakeT3.injectFault("t3_project_delete", { kind: "tool_error", message: "transient delete rejection" });
      await expect(
        runChecker({
          runId: "fs-s3-s4-s5",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s5BadListBrief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
        }),
      ).rejects.toThrow(/transient delete rejection/u);
      expect(fakeT3.projects.size).toBe(1);
      expect(replayJournal(run.journalPath).state.checkers[s5BadListKey]?.cleanedUp).toBe(false);

      const badListResponses: ReadonlyArray<{
        readonly label: string;
        readonly pattern: RegExp;
        readonly handler: (args?: Record<string, unknown>) => Record<string, unknown>;
      }> = [
        {
          label: "empty {}",
          pattern: /missing 'projects' array/u,
          handler: () => ({}),
        },
        {
          label: "missing nextCursor",
          pattern: /missing explicit 'nextCursor'/u,
          handler: () => ({ projects: [] }),
        },
        {
          label: "repeated cursor",
          pattern: /invalid or non-advancing nextCursor/u,
          handler: (args) => ({
            projects: [{ id: "unrelated-proj", workspaceRoot: join(tmp, "other") }],
            nextCursor: typeof args?.cursor === "number" ? args.cursor : 1,
          }),
        },
      ];

      for (const badCase of badListResponses) {
        const badListClient: McpToolCaller = {
          callTool(name, args) {
            if (name === "t3_project_list") {
              return Promise.resolve(badCase.handler(args));
            }
            return client.callTool(name, args);
          },
        };
        fakeT3.injectFault("t3_project_delete", { kind: "tool_error", message: `delete error (${badCase.label})` });
        await expect(
          runChecker({
            runId: "fs-s3-s4-s5",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            baseSha,
            brief: s5BadListBrief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: badListClient,
          }),
        ).rejects.toThrow(badCase.pattern);
        expect(replayJournal(run.journalPath).state.checkers[s5BadListKey]?.cleanedUp).toBe(false);
        expect(fakeT3.projects.size).toBe(1);
      }

      // Once delete succeeds on the real client, cleanup completes and marks cleanedUp=true.
      const s5Recovered = await runChecker({
        runId: "fs-s3-s4-s5",
        runDir: run.runDir,
        repoRoot: repoDir,
        role: "reviewer",
        commitSha: headSha,
        baseSha,
        brief: s5BadListBrief,
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });
      expect(s5Recovered.reattached).toBe(true);
      expect(fakeT3.projects.size).toBe(0);
      expect(replayJournal(run.journalPath).state.checkers[s5BadListKey]?.cleanedUp).toBe(true);
    } finally {
      await client.close();
      fakeT3.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Fix D (R-P5): runaway checker caps reset on new items, interrupt ONLY own threadId, journal + retry once, and stop cleanly on 2nd cap", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tstack-fixd-checker-"));
    const repoDir = join(tmp, "repo");
    const { baseSha, headSha } = createFixtureRepo(repoDir);
    const { lock } = loadLockFile();
    const validReviewerOut: ReviewerOutput = {
      verdict: "APPROVE",
      reviewed_base: baseSha,
      reviewed_head: headSha,
      findings: [],
    };
    const run = setupRunFixture(tmp);

    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      defaultOutput: validReviewerOut,
    });
    const rawClient = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    try {
      await rawClient.initialize();
      // Launch an unrelated bystander thread on a separate project to prove cap kills NEVER touch other threads!
      const bystanderProj = await rawClient.callTool<{ id: string }>("t3_project_create", {
        title: "unrelated-bystander-proj",
        workspaceRoot: tmp,
      });
      const bystanderThread = await rawClient.callTool<{ threadId: string }>("t3_thread_launch", {
        projectId: bystanderProj.id,
        title: "unrelated-bystander",
        modelSelection: { provider: "codex", model: "gpt-6.2-sol" },
        message: "bystander",
      });

      // Case 1: New items reset no-progress timer so a working checker completes without tripping no_progress!
      {
        let nowMs = 1_000;
        let pollIndex = 0;
        const brief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
          briefId: "fixd-progress-resets",
          baseSha,
          headSha,
        });
        fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", remaining: 3 });
        const clockClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_thread_wait") {
              nowMs += 20;
              pollIndex += 1;
              const tid = String(args.threadId ?? "");
              fakeT3.setThreadState(tid, { itemCount: pollIndex });
            }
            return rawClient.callTool<T>(name, args);
          },
        };
        // 3 polls x (20ms wait + 20ms backoff) = 120ms > noProgressTimeoutMs (60ms),
        // but itemCount grows every 40ms (< 60ms) -> resets timer and completes cleanly!
        const okRes = await runChecker({
          runId: "fs-fixd-caps",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: clockClient,
          waitPollTimeoutMs: 20,
          noProgressTimeoutMs: 60,
          wallTimeoutMs: 500,
          now: () => nowMs,
          sleep: async (ms) => {
            nowMs += ms;
          },
        });
        expect(okRes.output).toEqual(validReviewerOut);
        expect(fakeT3.interruptedThreads).toHaveLength(0);
      }

      // Case 2: Attempt 1 stalls with zero new items -> hits no_progress at EXACTLY 60ms of inactivity,
      // kills ONLY attempt-1 threadId, cleans up attempt-1 project+checkout, journals checker_capped,
      // retries ONCE on fresh attempt 2, and succeeds!
      {
        let nowMs = 10_000;
        const interruptTimes: number[] = [];
        const brief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
          briefId: "fixd-retry-once-succeeds",
          baseSha,
          headSha,
        });
        const cid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-retry-once-succeeds";
        const cid2 = `${cid1}:cap-retry-2`;
        const projectsBefore = fakeT3.createdProjects.length;
        // Hold ONLY attempt 1 (title does NOT end in -a2) in endless wait_timeout with constant itemCount=1.
        fakeT3.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 50,
          match: (_args, thread) => Boolean(thread?.title.includes("fixd-retry-once-succeeds") && !thread.title.endsWith("-a2")),
        });
        const clockClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_thread_wait") {
              nowMs += Number(args.timeoutMs ?? 25);
            }
            if (name === "t3_thread_interrupt") {
              interruptTimes.push(nowMs);
            }
            return rawClient.callTool<T>(name, args);
          },
        };
        const recovered = await runChecker({
          runId: "fs-fixd-caps",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: clockClient,
          clientRequestId: cid1,
          waitPollTimeoutMs: 25,
          noProgressTimeoutMs: 60,
          wallTimeoutMs: 500,
          now: () => nowMs,
          sleep: async (ms) => {
            nowMs += ms;
          },
        });
        expect(recovered.output).toEqual(validReviewerOut);
        expect(recovered.clientRequestId).toBe(cid2);
        expect(interruptTimes).toEqual([10_060]);
        const state = replayJournal(run.journalPath).state;
        const rec1 = state.checkers[cid1]!;
        const rec2 = state.checkers[cid2]!;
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
        // Strictly attempt 1's own threadId was interrupted (NEVER the bystander thread!).
        expect(fakeT3.interruptedThreads).toEqual([
          {
            threadId: rec1.threadId!,
            stop: true,
            reason: expect.stringMatching(/no-progress cap/u),
            clientRequestId: `${cid1}:interrupt`,
          },
        ]);
        expect(fakeT3.interruptedThreads.some((i) => i.threadId === bystanderThread.threadId)).toBe(false);
        // Only the bystander project remains registered.
        expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);
        expect(fakeT3.createdProjects.length).toBe(projectsBefore + 2);
      }

      // Case 3: Attempt 1 hits no_progress at EXACTLY 60ms (50_060) AND attempt 2 hits wall_timeout at EXACTLY 120ms (50_180)
      // even while emitting new items AND without issuing any t3_thread_read at/after the wall deadline (S1)!
      // Interrupts BOTH own threadIds, cleans up BOTH projects+checkouts, throws CheckerRunawayError,
      // and a subsequent direct call refuses to launch attempt 3!
      {
        let nowMs = 50_000;
        let attempt2Items = 1;
        const interruptTimes: number[] = [];
        const attempt2ReadTimes: number[] = [];
        const brief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
          briefId: "fixd-double-cap-stops",
          baseSha,
          headSha,
        });
        const cid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-double-cap-stops";
        const cid2 = `${cid1}:cap-retry-2`;
        const interruptsBefore = fakeT3.interruptedThreads.length;
        fakeT3.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 100,
          match: (_args, thread) => Boolean(thread?.title.includes("fixd-double-cap-stops")),
        });
        const clockClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            const tid = String(args.threadId ?? "");
            const rec = fakeT3.launchedThreads.find((t) => t.threadId === tid);
            if (name === "t3_thread_wait") {
              nowMs += Number(args.timeoutMs ?? 25);
              // On attempt 2 (-a2), keep incrementing itemCount every poll so ONLY wall_timeout can stop it!
              if (rec?.title.endsWith("-a2")) {
                attempt2Items += 1;
                fakeT3.setThreadState(tid, { itemCount: attempt2Items });
              }
            }
            if (name === "t3_thread_read" && rec?.title.endsWith("-a2") && interruptTimes.length < 2) {
              attempt2ReadTimes.push(nowMs);
            }
            if (name === "t3_thread_interrupt") {
              interruptTimes.push(nowMs);
            }
            return rawClient.callTool<T>(name, args);
          },
        };
        let runawayErr: unknown;
        try {
          await runChecker({
            runId: "fs-fixd-caps",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            baseSha,
            brief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: clockClient,
            clientRequestId: cid1,
            waitPollTimeoutMs: 25,
            noProgressTimeoutMs: 60,
            wallTimeoutMs: 120,
            now: () => nowMs,
            sleep: async (ms) => {
              nowMs += ms;
            },
          });
        } catch (err) {
          runawayErr = err;
        }
        expect(runawayErr).toBeInstanceOf(CheckerRunawayError);
        // Attempt 1 interrupted at exactly 50_000 + 60 = 50_060; Attempt 2 interrupted at exactly 50_060 + 120 = 50_180!
        expect(interruptTimes).toEqual([50_060, 50_180]);
        // S1: ZERO t3_thread_read calls started at or after attempt 2's wall deadline (50_180)!
        expect(attempt2ReadTimes.length).toBeGreaterThan(0);
        expect(attempt2ReadTimes.every((ts) => ts < 50_180)).toBe(true);
        const re = runawayErr as CheckerRunawayError;
        const state = replayJournal(run.journalPath).state;
        const rec1 = state.checkers[cid1]!;
        const rec2 = state.checkers[cid2]!;
        expect(rec1.status).toBe("capped");
        expect(rec1.capKind).toBe("no_progress");
        expect(rec1.capAttempt).toBe(1);
        expect(rec1.capElapsedMs).toBe(60);
        expect(rec1.capLimitMs).toBe(60);
        expect(rec1.cleanedUp).toBe(true);
        expect(existsSync(rec1.checkoutDir!)).toBe(false);
        expect(rec2.status).toBe("capped");
        expect(rec2.capKind).toBe("wall_timeout");
        expect(rec2.capAttempt).toBe(2);
        expect(rec2.capElapsedMs).toBe(120);
        expect(rec2.capLimitMs).toBe(120);
        expect(rec2.cleanedUp).toBe(true);
        expect(existsSync(rec2.checkoutDir!)).toBe(false);
        expect(re.role).toBe("reviewer");
        expect(re.firstThreadId).toBe(rec1.threadId!);
        expect(re.firstCapKind).toBe("no_progress");
        expect(re.threadId).toBe(rec2.threadId!);
        expect(re.capKind).toBe("wall_timeout");
        const newInterrupts = fakeT3.interruptedThreads.slice(interruptsBefore);
        expect(newInterrupts.map((i) => ({ threadId: i.threadId, stop: i.stop }))).toEqual([
          { threadId: rec1.threadId!, stop: true },
          { threadId: rec2.threadId!, stop: true },
        ]);
        expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

        // Re-calling runChecker directly without a stop_resumed MUST refuse launching attempt 3!
        const launchesBeforeRecheck = fakeT3.launchedThreads.length;
        await expect(
          runChecker({
            runId: "fs-fixd-caps",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            baseSha,
            brief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: rawClient,
            clientRequestId: cid1,
          }),
        ).rejects.toThrow(CheckerRunawayError);
        expect(fakeT3.launchedThreads.length).toBe(launchesBeforeRecheck);
      }

      // Case 4 (S1 late-output rejection + S2 crash after interrupt ack + S5 deferred cleanup reconciliation):
      {
        // S1: Output returned at/after wall deadline MUST be rejected with CheckerCapExceededError("wall_timeout")!
        const { CheckerCapExceededError, TokenExpiredError, waitWithStallDetection } = await import("./t3.ts");
        let lateNow = 70_000;
        let lateErr: unknown;
        try {
          await waitWithStallDetection(
            {
              async callTool() {
                lateNow += 120;
                return { threadId: "t-late", runId: "r-late", status: "completed", timedOut: false, output: { ok: 1 } };
              },
            },
            { threadId: "t-late", pollCapMs: 120, wallTimeoutMs: 120, now: () => lateNow },
          );
        } catch (err) {
          lateErr = err;
        }
        expect(lateErr).toBeInstanceOf(CheckerCapExceededError);
        expect((lateErr as InstanceType<typeof CheckerCapExceededError>).capKind).toBe("wall_timeout");

        // S1b (T-e534d6f0): Deterministic local timer enforces wallTimeoutMs at EXACTLY 40 ms when an in-flight RPC hangs!
        let hungNow = 75_000;
        const scheduledWallDelays: number[] = [];
        let hungErr: unknown;
        try {
          await waitWithStallDetection(
            {
              callTool() {
                return new Promise(() => {
                  // Intentionally never settles
                });
              },
            },
            {
              threadId: "t-hung",
              pollCapMs: 5_000,
              wallTimeoutMs: 40,
              now: () => hungNow,
              scheduleTimer: (cb, delayMs) => {
                scheduledWallDelays.push(delayMs);
                queueMicrotask(() => {
                  hungNow += delayMs;
                  cb();
                });
                return () => {};
              },
            },
          );
        } catch (err) {
          hungErr = err;
        }
        expect(scheduledWallDelays).toEqual([40]);
        expect(hungErr).toBeInstanceOf(CheckerCapExceededError);
        expect((hungErr as InstanceType<typeof CheckerCapExceededError>).capKind).toBe("wall_timeout");
        expect((hungErr as InstanceType<typeof CheckerCapExceededError>).capMs).toBe(40);
        expect((hungErr as InstanceType<typeof CheckerCapExceededError>).elapsedMs).toBe(40);

        // S1c (R2 #1): Real-clock / local-timer no_progress deadline samples t3_thread_read within wall budget
        // and resets progress instead of killing a working checker that added an item before expiry!
        {
          let sampleNow = 76_000;
          let waitCalls = 0;
          const sampledDelays: number[] = [];
          const res = await waitWithStallDetection(
            {
              async callTool(name) {
                if (name === "t3_thread_wait") {
                  waitCalls += 1;
                  if (waitCalls === 1) {
                    sampleNow += 30;
                    return { timedOut: true, runId: "r-prog", status: "running" };
                  }
                  if (waitCalls === 2) {
                    // Hung wait slice: local no_progress timer fires at remaining 30ms -> triggers progress sample!
                    return new Promise(() => {});
                  }
                  return { threadId: "t-prog", runId: "r-prog", status: "completed", timedOut: false, output: { ok: true } };
                }
                // On 1st read itemCount=1 (baseline); on 2nd read (when no_progress timer fired) itemCount=2 (new item)!
                return {
                  thread: {
                    status: "running",
                    latestRunId: "r-prog",
                    activeRunId: "r-prog",
                    pendingRequestCount: 0,
                    itemCount: waitCalls === 1 ? 1 : 2,
                  },
                };
              },
            },
            {
              threadId: "t-prog",
              pollCapMs: 30,
              pollBackoffMs: 0,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 200,
              now: () => sampleNow,
              scheduleTimer: (cb, delayMs) => {
                sampledDelays.push(delayMs);
                if (waitCalls === 2 && delayMs === 30) {
                  queueMicrotask(() => {
                    sampleNow += delayMs;
                    cb();
                  });
                }
                return () => {};
              },
            },
          );
          expect(res.output).toEqual({ ok: true });
          expect(waitCalls).toBe(3);
          expect(sampledDelays).toEqual([30, 170, 30, 140, 60]);
        }

        // S1c-backoff (R3 #1): Item added during final polling backoff (reaching no_progress deadline)
        // MUST be sampled on the next loop iteration before declaring no_progress!
        {
          let backoffNow = 76_500;
          let waitCalls = 0;
          let readCalls = 0;
          let itemCount = 1;
          const res = await waitWithStallDetection(
            {
              async callTool(name) {
                if (name === "t3_thread_wait") {
                  waitCalls += 1;
                  if (waitCalls === 1) {
                    backoffNow += 30;
                    return { timedOut: true, runId: "r-bo", status: "running" };
                  }
                  return { threadId: "t-bo", runId: "r-bo", status: "completed", timedOut: false, output: { ok: "backoff" } };
                }
                readCalls += 1;
                return {
                  thread: {
                    status: "running",
                    latestRunId: "r-bo",
                    activeRunId: "r-bo",
                    pendingRequestCount: 0,
                    itemCount,
                  },
                };
              },
            },
            {
              threadId: "t-bo",
              pollCapMs: 30,
              pollBackoffMs: 30,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 200,
              now: () => backoffNow,
              sleep: async (ms) => {
                // Backoff consumes the entire remaining 30ms to reach no_progress deadline (76_560),
                // and the checker emits item #2 during that backoff!
                backoffNow += ms;
                itemCount = 2;
              },
            },
          );
          expect(res.output).toEqual({ ok: "backoff" });
          expect(readCalls).toBe(2);
          expect(waitCalls).toBe(2);
        }

        // S1c-straddle (R4 #1): An activity read started BEFORE the no_progress deadline that returns
        // AFTER it with a stale count MUST take a fresh sample at/after the deadline before capping!
        {
          let straddleNow = 76_800;
          let waitCalls = 0;
          let readCalls = 0;
          const res = await waitWithStallDetection(
            {
              async callTool(name) {
                if (name === "t3_thread_wait") {
                  waitCalls += 1;
                  if (waitCalls === 1) {
                    // Wait returns 5ms BEFORE the 60ms no_progress deadline (76_855 < 76_860).
                    straddleNow += 55;
                    return { timedOut: true, runId: "r-str", status: "running" };
                  }
                  return { threadId: "t-str", runId: "r-str", status: "completed", timedOut: false, output: { ok: "straddle" } };
                }
                readCalls += 1;
                if (readCalls === 1) {
                  // Read started at 76_855 (< 76_860), returns at 76_865 (>= 76_860) with stale count=1!
                  straddleNow += 10;
                  return {
                    thread: { status: "running", latestRunId: "r-str", activeRunId: "r-str", pendingRequestCount: 0, itemCount: 1 },
                  };
                }
                // Fresh follow-up read started at 76_865 observes the item emitted before expiry (itemCount=2)!
                return {
                  thread: { status: "running", latestRunId: "r-str", activeRunId: "r-str", pendingRequestCount: 0, itemCount: 2 },
                };
              },
            },
            {
              threadId: "t-str",
              pollCapMs: 55,
              pollBackoffMs: 0,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 200,
              initialLastItemCount: 1,
              now: () => straddleNow,
            },
          );
          expect(res.output).toEqual({ ok: "straddle" });
          expect(readCalls).toBe(2);
          expect(waitCalls).toBe(2);
        }

        // S1c-completed-at-deadline (R5 #1): Deadline sample reporting status='completed' with unchanged itemCount
        // MUST get ONE output fetch within the remaining wall budget to retrieve accepted output!
        {
          let compNow = 76_900;
          let waitCalls = 0;
          const res = await waitWithStallDetection(
            {
              async callTool(name) {
                if (name === "t3_thread_wait") {
                  waitCalls += 1;
                  if (waitCalls === 1) {
                    compNow += 60;
                    return { timedOut: true, runId: "r-comp", status: "running" };
                  }
                  return { threadId: "t-comp", runId: "r-comp", status: "completed", timedOut: false, output: { ok: "completed-fetch" } };
                }
                return {
                  thread: { status: "completed", latestRunId: "r-comp", activeRunId: null, pendingRequestCount: 0, itemCount: 1 },
                };
              },
            },
            {
              threadId: "t-comp",
              pollCapMs: 60,
              pollBackoffMs: 0,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 200,
              initialLastItemCount: 1,
              now: () => compNow,
            },
          );
          expect(res.output).toEqual({ ok: "completed-fetch" });
          expect(waitCalls).toBe(2);

          // If that single output fetch STILL times out without output, no_progress fires immediately with ZERO extra reads!
          let compMissingNow = 76_950;
          let missingWaitCalls = 0;
          let missingReadCalls = 0;
          let missingErr: unknown;
          try {
            await waitWithStallDetection(
              {
                async callTool(name) {
                  if (name === "t3_thread_wait") {
                    missingWaitCalls += 1;
                    if (missingWaitCalls === 1) compMissingNow += 60;
                    return { timedOut: true, runId: "r-comp-miss", status: "completed" };
                  }
                  missingReadCalls += 1;
                  return {
                    thread: { status: "completed", latestRunId: "r-comp-miss", activeRunId: null, pendingRequestCount: 0, itemCount: 1 },
                  };
                },
              },
              {
                threadId: "t-comp-miss",
                pollCapMs: 60,
                pollBackoffMs: 0,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 200,
                initialLastItemCount: 1,
                now: () => compMissingNow,
              },
            );
          } catch (err) {
            missingErr = err;
          }
          expect(missingWaitCalls).toBe(2);
          expect(missingReadCalls).toBe(1);
          expect(missingErr).toBeInstanceOf(CheckerCapExceededError);
          expect((missingErr as InstanceType<typeof CheckerCapExceededError>).capKind).toBe("no_progress");

          // R11 #3: Transient HTTP 502 on the deadline activity read MUST retry within the remaining
          // wall budget instead of falsely declaring no_progress on a working checker!
          let flakyNow = 77_000;
          let flakyWaitCalls = 0;
          let flakyReadCalls = 0;
          const flakyRes = await waitWithStallDetection(
            {
              async callTool(name) {
                if (name === "t3_thread_wait") {
                  flakyWaitCalls += 1;
                  if (flakyWaitCalls === 1) {
                    flakyNow += 60;
                    return { timedOut: true, runId: "r-flaky", status: "running" };
                  }
                  return { threadId: "t-flaky", runId: "r-flaky", status: "completed", timedOut: false, output: { ok: "recovered-read" } };
                }
                flakyReadCalls += 1;
                if (flakyReadCalls === 1) {
                  throw new Error("HTTP 502 transient read outage");
                }
                return {
                  thread: { status: "running", latestRunId: "r-flaky", activeRunId: "r-flaky", pendingRequestCount: 0, itemCount: 2 },
                };
              },
            },
            {
              threadId: "t-flaky",
              pollCapMs: 60,
              pollBackoffMs: 10,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 200,
              initialLastItemCount: 1,
              now: () => flakyNow,
              sleep: async (ms) => {
                flakyNow += ms;
              },
            },
          );
          expect(flakyRes.output).toEqual({ ok: "recovered-read" });
          expect(flakyReadCalls).toBe(2);
          expect(flakyWaitCalls).toBe(2);
        }

        // R5 #2: When BOTH t3_thread_interrupt AND t3_project_delete fail on attempt 1, MUST refuse
        // launching attempt 2 (throwing CheckerCapCleanupError) and leave attempt 1 resumable until reconciled!
        {
          const { CheckerCapCleanupError } = await import("./checker.ts");
          let bothFailNow = 77_200;
          const bothFailBrief = assembleBrief({
            runDir: run.runDir,
            expectedRequestSha256: run.requestSha256,
            role: "reviewer",
            briefId: "fixd-r5-both-stop-and-delete-fail",
            baseSha,
            headSha,
          });
          const bothFailCid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r5-both-stop-and-delete-fail";
          const bothFailCid2 = `${bothFailCid1}:cap-retry-2`;
          fakeT3.injectFault("t3_thread_wait", {
            kind: "wait_timeout",
            remaining: 20,
            match: (_args, thread) =>
              Boolean(thread?.title.includes("fixd-r5-both-stop-and-delete-fail") && !thread.title.endsWith("-a2")),
          });
          const launchesBeforeBothFail = fakeT3.launchedThreads.length;
          const bothFailClient: McpToolCaller = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              if (name === "t3_thread_wait") {
                bothFailNow += Number(args.timeoutMs ?? 25);
              }
              if (name === "t3_thread_interrupt") {
                // R6 #2: Live T3 returns non-terminal 'interrupt_requested' while thread is still running!
                return { threadId: String(args.threadId ?? ""), runId: "r-active", status: "interrupt_requested" } as T;
              }
              if (name === "t3_project_delete") {
                throw new Error("delete outage");
              }
              return rawClient.callTool<T>(name, args);
            },
          };
          await expect(
            runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: bothFailBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: bothFailClient,
              clientRequestId: bothFailCid1,
              waitPollTimeoutMs: 25,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 500,
              now: () => bothFailNow,
              sleep: async (ms) => {
                bothFailNow += ms;
              },
            }),
          ).rejects.toThrow(CheckerCapCleanupError);
          // Strictly ONLY attempt 1 was launched (attempt 2 refused while attempt 1 is still potentially running!).
          expect(fakeT3.launchedThreads.length).toBe(launchesBeforeBothFail + 1);
          const midBothFail = replayJournal(run.journalPath).state.checkers[bothFailCid1]!;
          expect(midBothFail.status).toBe("capped");
          expect(midBothFail.interrupted).toBe(false);
          expect(midBothFail.cleanedUp).toBe(false);
          expect(fakeT3.projects.size).toBe(2); // bystander + attempt 1

          // Once T3 recovers, resume reconciles attempt 1 (interrupts + deletes project) and completes attempt 2!
          const recoveredBothFail = await runChecker({
            runId: "fs-fixd-caps",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            baseSha,
            brief: bothFailBrief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: rawClient,
            clientRequestId: bothFailCid1,
            waitPollTimeoutMs: 25,
            noProgressTimeoutMs: 60,
            wallTimeoutMs: 500,
            now: () => bothFailNow,
            sleep: async (ms) => {
              bothFailNow += ms;
            },
          });
          expect(recoveredBothFail.clientRequestId).toBe(bothFailCid2);
          expect(recoveredBothFail.output).toEqual(validReviewerOut);
          const afterBothFail = replayJournal(run.journalPath).state.checkers[bothFailCid1]!;
          expect(afterBothFail.interrupted).toBe(true);
          expect(afterBothFail.cleanedUp).toBe(true);
          expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

          // R6 #3: Resuming checker_runaway MUST NOT advance to a new cycle while prior cycle's attempt 2
          // is still unconfirmed stopped (interrupted: false, cleanedUp: false)!
          const { appendNextJournalEntry } = await import("./journal.ts");
          const r6Brief = assembleBrief({
            runDir: run.runDir,
            expectedRequestSha256: run.requestSha256,
            role: "reviewer",
            briefId: "fixd-r6-unreconciled-cycle-gate",
            baseSha,
            headSha,
          });
          const r6BaseCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r6-unreconciled-cycle-gate";
          const r6ModelSelection = {
            provider: lock.roles.reviewer.provider,
            model: lock.roles.reviewer.model,
            options: lock.roles.reviewer.options,
          };
          appendNextJournalEntry(run.journalPath, {
            runId: "fs-fixd-caps",
            type: "checker_capped",
            stage: "review",
            transitionId: "fs-fixd-caps:r6-3-a1-capped",
            payload: {
              role: "reviewer",
              briefId: r6Brief.briefId,
              briefSha256: r6Brief.briefSha256,
              requestSha256: r6Brief.requestSha256,
              baseSha,
              commitSha: headSha,
              clientRequestId: r6BaseCid,
              projectId: "proj-r6-a1",
              threadId: "thread-r6-a1",
              modelSelection: r6ModelSelection,
              attempt: 1,
              capKind: "no_progress",
              elapsedMs: 60,
              capMs: 60,
              interrupted: true,
              error: "capped",
            },
          });
          appendNextJournalEntry(run.journalPath, {
            runId: "fs-fixd-caps",
            type: "checker_cleaned_up",
            stage: "review",
            transitionId: "fs-fixd-caps:r6-3-a1-cleaned",
            payload: {
              role: "reviewer",
              briefId: r6Brief.briefId,
              briefSha256: r6Brief.briefSha256,
              requestSha256: r6Brief.requestSha256,
              baseSha,
              commitSha: headSha,
              clientRequestId: r6BaseCid,
              projectId: "proj-r6-a1",
              modelSelection: r6ModelSelection,
            },
          });
          appendNextJournalEntry(run.journalPath, {
            runId: "fs-fixd-caps",
            type: "checker_capped",
            stage: "review",
            transitionId: "fs-fixd-caps:r6-3-unreconciled-a2",
            payload: {
              role: "reviewer",
              briefId: r6Brief.briefId,
              briefSha256: r6Brief.briefSha256,
              requestSha256: r6Brief.requestSha256,
              baseSha,
              commitSha: headSha,
              clientRequestId: `${r6BaseCid}:cap-retry-2`,
              projectId: "proj-r6-a2-still-alive",
              threadId: "thread-r6-a2-still-alive",
              modelSelection: r6ModelSelection,
              attempt: 2,
              capKind: "wall_timeout",
              elapsedMs: 120,
              capMs: 120,
              interrupted: false,
              interruptError: "503",
              error: "capped",
            },
          });
          appendNextJournalEntry(run.journalPath, {
            runId: "fs-fixd-caps",
            type: "stop_resumed",
            stage: "review",
            transitionId: "fs-fixd-caps:stop-resumed:1001",
            payload: {
              stopSeq: 1001,
              stopReason: "checker_runaway",
              checkerClientRequestId: r6BaseCid,
              exhaustedCycle: 0,
            },
          });
          const outageClient: McpToolCaller = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              if (name === "t3_thread_interrupt" || name === "t3_project_delete") {
                throw new Error("503 cleanup outage");
              }
              return rawClient.callTool<T>(name, args);
            },
          };
          const launchesBeforeCycleAdvance = fakeT3.launchedThreads.length;
          await expect(
            runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: r6Brief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: outageClient,
              clientRequestId: r6BaseCid,
            }),
          ).rejects.toThrow(CheckerCapCleanupError);
          expect(fakeT3.launchedThreads.length).toBe(launchesBeforeCycleAdvance);

          // R7 #1: Lost launch reply (`drop_after_launch`) at t=60_000 recovered at t=60_080 MUST preserve
          // waitStartedAtMs=60_000 and hit wall_timeout at exact t=60_120 (NOT 60_080 + 120 = 60_200)!
          let r7Now = 60_000;
          let r7Items = 1;
          const r7InterruptTimes: number[] = [];
          const r7Brief = assembleBrief({
            runDir: run.runDir,
            expectedRequestSha256: run.requestSha256,
            role: "reviewer",
            briefId: "fixd-r7-lost-launch-wall",
            baseSha,
            headSha,
          });
          const r7Cid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r7-lost-launch-wall";
          fakeT3.injectFault("t3_thread_launch", {
            kind: "drop_after_launch",
            status: 502,
            remaining: 1,
            match: (args) => String(args.title ?? "").includes("fixd-r7-lost-launch-wall"),
          });
          await expect(
            runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: r7Brief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: rawClient,
              clientRequestId: r7Cid1,
              waitPollTimeoutMs: 20,
              noProgressTimeoutMs: 200,
              wallTimeoutMs: 120,
              now: () => r7Now,
            }),
          ).rejects.toThrow(/502/u);
          expect(replayJournal(run.journalPath).state.checkers[r7Cid1]?.waitStartedAtMs).toBe(60_000);

          // Recover 80ms later: ONLY 40ms of original 120ms wall budget remains (deadline = 60_120)!
          r7Now = 60_080;
          fakeT3.injectFault("t3_thread_wait", {
            kind: "wait_timeout",
            remaining: 20,
            match: (_args, thread) =>
              Boolean(thread?.title.includes("fixd-r7-lost-launch-wall") && !thread.title.endsWith("-a2")),
          });
          const r7Client: McpToolCaller = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              const tid = String(args.threadId ?? "");
              const thread = fakeT3.launchedThreads.find((t) => t.threadId === tid);
              if (name === "t3_thread_wait" && thread?.title.includes("fixd-r7-lost-launch-wall") && !thread.title.endsWith("-a2")) {
                r7Items += 1;
                fakeT3.setThreadState(tid, { itemCount: r7Items });
                r7Now += Number(args.timeoutMs ?? 20);
              }
              if (name === "t3_thread_interrupt") {
                r7InterruptTimes.push(r7Now);
              }
              return rawClient.callTool<T>(name, args);
            },
          };
          const r7Res = await runChecker({
            runId: "fs-fixd-caps",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            baseSha,
            brief: r7Brief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: r7Client,
            clientRequestId: r7Cid1,
            waitPollTimeoutMs: 20,
            noProgressTimeoutMs: 200,
            wallTimeoutMs: 120,
            now: () => r7Now,
            sleep: async (ms) => {
              r7Now += ms;
            },
          });
          expect(r7Res.clientRequestId).toBe(`${r7Cid1}:cap-retry-2`);
          expect(r7InterruptTimes).toEqual([60_120]);
          expect(replayJournal(run.journalPath).state.checkers[r7Cid1]?.capKind).toBe("wall_timeout");
          expect(replayJournal(run.journalPath).state.checkers[r7Cid1]?.capElapsedMs).toBe(120);

          // R7 #2: Second-cap stop with failed interrupt + failed delete reports pending cleanup in question
          // instead of falsely claiming both threads were cleaned up, while preserving both cap labels & thread IDs!
          let r7pNow = 65_000;
          const r7pBrief = assembleBrief({
            runDir: run.runDir,
            expectedRequestSha256: run.requestSha256,
            role: "reviewer",
            briefId: "fixd-r7-second-cap-cleanup-pending",
            baseSha,
            headSha,
          });
          const r7pCid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r7-second-cap-cleanup-pending";
          fakeT3.injectFault("t3_thread_wait", {
            kind: "wait_timeout",
            remaining: 50,
            match: (_args, thread) => Boolean(thread?.title.includes("fixd-r7-second-cap-cleanup-pending")),
          });
          const r7pClient: McpToolCaller = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              const tid = String(args.threadId ?? "");
              const thread = fakeT3.launchedThreads.find((t) => t.threadId === tid);
              if (name === "t3_thread_wait") {
                r7pNow += Number(args.timeoutMs ?? 25);
              }
              if (name === "t3_thread_interrupt" && thread?.title.endsWith("-a2")) {
                return { threadId: tid, runId: "r-a2", status: "interrupt_requested" } as T;
              }
              if (name === "t3_project_delete") {
                const pid = String(args.projectId ?? "");
                if (fakeT3.launchedThreads.some((t) => t.projectId === pid && t.title.includes("fixd-r7-second-cap-cleanup-pending") && t.title.endsWith("-a2"))) {
                  throw new Error("a2 delete outage");
                }
              }
              return rawClient.callTool<T>(name, args);
            },
          };
          let r7pErr: unknown;
          try {
            await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: r7pBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: r7pClient,
              clientRequestId: r7pCid1,
              waitPollTimeoutMs: 25,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 500,
              now: () => r7pNow,
              sleep: async (ms) => {
                r7pNow += ms;
              },
            });
          } catch (err) {
            r7pErr = err;
          }
          expect(r7pErr).toBeInstanceOf(CheckerRunawayError);
          const r7pRunaway = r7pErr as CheckerRunawayError;
          expect(r7pRunaway.cleanupPending).toBe(true);
          expect(r7pRunaway.question).toContain("still pending on T3 Code");
          expect(r7pRunaway.question).not.toContain("Both threads were interrupted by thread ID and cleaned up.");
          expect(r7pRunaway.question).toContain(`attempt 1: no-progress cap on thread '${r7pRunaway.firstThreadId}'`);
          expect(r7pRunaway.question).toContain(`attempt 2: no-progress cap on thread '${r7pRunaway.threadId}'`);
          // Clean up attempt 2's stranded project so bystander invariant stays clean for subsequent assertions.
          const { reconcileAllPendingCappedCheckers } = await import("./checker.ts");
          await reconcileAllPendingCappedCheckers(rawClient, run.journalPath, "fs-fixd-caps");
          expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

          // R8 #2: Abort BEFORE launch dispatch (during project creation) MUST NOT persist waitStartedAtMs
          // or burn attempt 1's wall budget when resumed later!
          {
            let abortNow = 70_000;
            const ac = new AbortController();
            const preAbortBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r8-abort-before-dispatch",
              baseSha,
              headSha,
            });
            const preAbortCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r8-abort-before-dispatch";
            const abortOnCreateClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                const res = await rawClient.callTool<T>(name, args);
                if (name === "t3_project_create") {
                  ac.abort();
                }
                return res;
              },
            };
            const { WaitAbortedError } = await import("./t3.ts");
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: preAbortBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: abortOnCreateClient,
                clientRequestId: preAbortCid,
                wallTimeoutMs: 120,
                noProgressTimeoutMs: 60,
                now: () => abortNow,
                signal: ac.signal,
              }),
            ).rejects.toThrow(WaitAbortedError);
            const preAbortRec = replayJournal(run.journalPath).state.checkers[preAbortCid]!;
            expect(preAbortRec.status).toBe("prepared");
            expect(preAbortRec.launchDispatched).toBe(false);
            expect(preAbortRec.waitStartedAtMs).toBeUndefined();

            // Resume 500ms later (> 120ms wallTimeoutMs!): MUST complete on attempt 1 with fresh wall budget!
            abortNow = 70_500;
            const resumedAfterPreAbort = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: preAbortBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: rawClient,
              clientRequestId: preAbortCid,
              wallTimeoutMs: 120,
              noProgressTimeoutMs: 60,
              now: () => abortNow,
            });
            expect(resumedAfterPreAbort.clientRequestId).toBe(preAbortCid);
            expect(resumedAfterPreAbort.output).toEqual(validReviewerOut);

            // R9 #1: Token expiry guard rejecting launch locally BEFORE dispatch MUST NOT persist
            // launchDispatched=true or waitStartedAtMs, so resuming after wallTimeoutMs completes on attempt 1!
            let tokNow = 71_000;
            let tokenExpired = false;
            const tokBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r9-token-expiry-before-dispatch",
              baseSha,
              headSha,
            });
            const tokCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r9-token-expiry-before-dispatch";
            const tokLaunchesBefore = fakeT3.launchedThreads.length;
            const tokenGuardedClient: McpToolCaller = {
              supportsBeforeForwardHook: true as const,
              async callTool<T = Record<string, unknown>>(
                name: string,
                args: Record<string, unknown>,
                hooks?: { readonly onBeforeForward?: () => void },
              ): Promise<T> {
                if (tokenExpired) {
                  throw new TokenExpiredError(`token expired before ${name}`, { rpcName: name });
                }
                const res = await rawClient.callTool<T>(name, args, hooks);
                if (name === "t3_project_create") {
                  tokenExpired = true;
                }
                return res;
              },
            };
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: tokBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: tokenGuardedClient,
                clientRequestId: tokCid,
                wallTimeoutMs: 120,
                noProgressTimeoutMs: 60,
                now: () => tokNow,
              }),
            ).rejects.toThrow(TokenExpiredError);
            expect(fakeT3.launchedThreads.length).toBe(tokLaunchesBefore);
            const tokMid = replayJournal(run.journalPath).state.checkers[tokCid]!;
            expect(tokMid.status).toBe("prepared");
            expect(tokMid.launchDispatched).toBe(false);
            expect(tokMid.waitStartedAtMs).toBeUndefined();

            // Re-auth and resume 500ms later (> 120ms wallTimeoutMs): completes on attempt 1!
            tokNow = 71_500;
            const tokResumed = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: tokBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: rawClient,
              clientRequestId: tokCid,
              wallTimeoutMs: 120,
              noProgressTimeoutMs: 60,
              now: () => tokNow,
            });
            expect(tokResumed.clientRequestId).toBe(tokCid);
            expect(tokResumed.output).toEqual(validReviewerOut);

            // R11 #2 + Sol Design Ruling Q2=2A: Hung t3_thread_launch creates a live thread on T3 WITHOUT
            // returning a threadId -> wall timer fires at 60ms, recovery MUST NOT guess/interrupt by title,
            // MUST retain project & checkout, MUST NOT launch attempt 2, and MUST stop with CheckerCapCleanupError!
            let hungLaunchNow = 71_800;
            const hungLaunchDelays: number[] = [];
            let fireLaunchWallTimer: (() => void) | undefined;
            let liveAttempt1ThreadId: string | undefined;
            const hungLaunchBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r11-hung-launch-wall",
              baseSha,
              headSha,
            });
            const hungLaunchCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r11-hung-launch-wall";
            let hungAttempt1 = false;
            const interruptsBeforeHungLaunch = fakeT3.interruptedThreads.length;
            const launchesBeforeHungLaunch = fakeT3.launchedThreads.length;
            const hungLaunchClient: McpToolCaller = {
              supportsBeforeForwardHook: true as const,
              async callTool<T = Record<string, unknown>>(
                name: string,
                args: Record<string, unknown>,
                hooks?: { readonly onBeforeForward?: () => void },
              ): Promise<T> {
                if (name === "t3_thread_launch" && !hungAttempt1) {
                  hungAttempt1 = true;
                  // 1) Run onBeforeForward (arms the 60ms wall timer without firing it yet),
                  // 2) Establish the live attempt-1 thread on T3,
                  // 3) ONLY AFTER the live thread exists, fire the 60ms wall timer while holding the reply!
                  hooks?.onBeforeForward?.();
                  const created = await rawClient.callTool<{ threadId: string }>(name, args);
                  liveAttempt1ThreadId = created.threadId;
                  fakeT3.setThreadState(liveAttempt1ThreadId, { status: "running" });
                  hungLaunchNow += 60;
                  fireLaunchWallTimer?.();
                  return new Promise<T>(() => {});
                }
                return rawClient.callTool<T>(name, args, hooks);
              },
            };
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: hungLaunchBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: hungLaunchClient,
                clientRequestId: hungLaunchCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => hungLaunchNow,
                scheduleTimer: (cb, delayMs) => {
                  hungLaunchDelays.push(delayMs);
                  if (hungLaunchDelays.length === 1) {
                    fireLaunchWallTimer = cb;
                  }
                  return () => {};
                },
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            expect(liveAttempt1ThreadId).toBeDefined();
            expect(hungLaunchDelays[0]).toBe(60);
            // Q2=2A: Zero title-guessed interrupts, zero attempt-2 launches, project + checkout retained!
            expect(fakeT3.interruptedThreads.slice(interruptsBeforeHungLaunch)).toEqual([]);
            expect(fakeT3.launchedThreads.length).toBe(launchesBeforeHungLaunch + 1);
            const hungLaunchRec = replayJournal(run.journalPath).state.checkers[hungLaunchCid]!;
            expect(hungLaunchRec.capKind).toBe("wall_timeout");
            expect(hungLaunchRec.threadId).toBeUndefined();
            expect(hungLaunchRec.interrupted).toBe(false);
            expect(hungLaunchRec.cleanedUp).toBe(false);
            expect(hungLaunchRec.projectPreserved).toBe(true);
            expect(fakeT3.projects.has(hungLaunchRec.projectId!)).toBe(true);
            expect(existsSync(hungLaunchRec.checkoutDir!)).toBe(true);
            // Clean up synthetic hung-launch project so bystander invariant stays clean for subsequent checks.
            await rawClient.callTool("t3_project_delete", { projectId: hungLaunchRec.projectId!, force: true });
            rmSync(hungLaunchRec.checkoutDir!, { recursive: true, force: true });
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R12 #1a: Expired launch on resume (after dispatchStartMs + wallTimeoutMs) MUST fail BEFORE
            // forwarding t3_thread_launch (zero expired attempt-1 thread created on T3), clean up, and run attempt 2!
            let expLaunchNow = 71_900;
            const expBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r12-expired-launch-no-forward",
              baseSha,
              headSha,
            });
            const expCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r12-expired-launch-no-forward";
            const launchesBeforeExp = fakeT3.launchedThreads.length;
            const failFirstLaunchClient: McpToolCaller = {
              supportsBeforeForwardHook: true as const,
              async callTool<T = Record<string, unknown>>(
                name: string,
                args: Record<string, unknown>,
                hooks?: { readonly onBeforeForward?: () => void },
              ): Promise<T> {
                if (name === "t3_thread_launch") {
                  hooks?.onBeforeForward?.();
                  throw new Error("network error before reaching T3");
                }
                return rawClient.callTool<T>(name, args, hooks);
              },
            };
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: expBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: failFirstLaunchClient,
                clientRequestId: expCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => expLaunchNow,
              }),
            ).rejects.toThrow(/network error before reaching T3/u);
            expect(fakeT3.launchedThreads.length).toBe(launchesBeforeExp);
            // Resume AFTER the 60ms wall deadline: attempt 1 MUST cap WITHOUT sending t3_thread_launch;
            // strictly ONE launch occurs (attempt 2 `-a2`)!
            expLaunchNow = 71_980;
            const expRes = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: expBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: rawClient,
              clientRequestId: expCid,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 60,
              now: () => expLaunchNow,
            });
            expect(expRes.clientRequestId).toBe(`${expCid}:cap-retry-2`);
            const expLaunched = fakeT3.launchedThreads.slice(launchesBeforeExp);
            expect(expLaunched).toHaveLength(1);
            expect(expLaunched[0]!.title).toMatch(/-a2$/u);
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R12 #1b + Sol Design Ruling Q1=1A: If t3_thread_interrupt returns "interrupt_requested" and
            // the confirmation read stalls, the bounded 5_000ms timeout aborts the read; because interrupt
            // is NOT confirmed, Q1=1A enforces force:false (preserving project & checkout) and stops cleanly
            // with CheckerCapCleanupError; healthy resume confirms interrupt, force-deletes, and completes attempt 2!
            let confirmStallNow = 71_990;
            const confirmStallBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r12-stalled-interrupt-confirm",
              baseSha,
              headSha,
            });
            const confirmStallCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r12-stalled-interrupt-confirm";
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 50,
              match: (_args, thread) =>
                Boolean(thread?.title.includes("fixd-r12-stalled-interrupt-confirm") && !thread.title.endsWith("-a2")),
            });
            let sawInterruptRequested = false;
            let stalledConfirmReadCalled = false;
            let firedConfirmTimeout = false;
            const confirmStallDelays: number[] = [];
            const confirmStallClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                const tid = String(args.threadId ?? "");
                const thread = fakeT3.launchedThreads.find((t) => t.threadId === tid);
                if (name === "t3_thread_wait") {
                  confirmStallNow += Number(args.timeoutMs ?? 25);
                }
                if (name === "t3_thread_interrupt" && thread?.title.includes("fixd-r12-stalled-interrupt-confirm") && !thread.title.endsWith("-a2")) {
                  sawInterruptRequested = true;
                  return { threadId: tid, runId: "r-cs", status: "interrupt_requested" } as T;
                }
                if (
                  name === "t3_thread_read" &&
                  sawInterruptRequested &&
                  thread?.title.includes("fixd-r12-stalled-interrupt-confirm") &&
                  !thread.title.endsWith("-a2")
                ) {
                  stalledConfirmReadCalled = true;
                  return new Promise<T>(() => {});
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            const callsBeforeConfirmStall = fakeT3.calls.length;
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: confirmStallBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: confirmStallClient,
                clientRequestId: confirmStallCid,
                waitPollTimeoutMs: 25,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 500,
                now: () => confirmStallNow,
                sleep: async (ms) => {
                  confirmStallNow += ms;
                },
                scheduleTimer: (cb, delayMs) => {
                  confirmStallDelays.push(delayMs);
                  // Fire the 5_000ms timeout ONLY for the stalled confirmation read (not real HTTP RPCs).
                  if (delayMs === 5_000 && stalledConfirmReadCalled && !firedConfirmTimeout) {
                    firedConfirmTimeout = true;
                    queueMicrotask(cb);
                  }
                  return () => {};
                },
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            expect(stalledConfirmReadCalled).toBe(true);
            expect(confirmStallDelays).toContain(5_000);
            const confirmStallMid = replayJournal(run.journalPath).state.checkers[confirmStallCid]!;
            expect(confirmStallMid.interrupted).toBe(false);
            expect(confirmStallMid.cleanedUp).toBe(false);
            // Q1=1A: While launch-returned threadId is not yet confirmed stopped, defer deletion cleanly
            // (zero t3_project_delete calls) so healthy resume can confirm stop and clean up the project.
            const confirmStallDeletes = fakeT3.calls
              .slice(callsBeforeConfirmStall)
              .filter((c) => c.toolName === "t3_project_delete" && c.args.projectId === confirmStallMid.projectId);
            expect(confirmStallDeletes).toEqual([]);
            expect(fakeT3.projects.has(confirmStallMid.projectId!)).toBe(true);
            // Healthy resume confirms interrupt, cleans up dedicated project, and completes attempt 2!
            const confirmStallRes = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: confirmStallBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: rawClient,
              clientRequestId: confirmStallCid,
              waitPollTimeoutMs: 25,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 500,
              now: () => confirmStallNow,
              sleep: async (ms) => {
                confirmStallNow += ms;
              },
            });
            expect(confirmStallRes.clientRequestId).toBe(`${confirmStallCid}:cap-retry-2`);
            expect(confirmStallRes.output).toEqual(validReviewerOut);
            const confirmStallRec = replayJournal(run.journalPath).state.checkers[confirmStallCid]!;
            expect(confirmStallRec.interrupted).toBe(true);
            expect(confirmStallRec.cleanedUp).toBe(true);
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R13 #1: Unified bounded RPC policy across cap recovery — hung t3_thread_interrupt AND hung
            // t3_project_delete MUST each register their own 5_000ms timer, time out promptly, and record
            // unresolved cleanup; subsequent healthy resume reconciles & completes cleanly!
            let hungRecNow = 71_995;
            const hungRecBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r13-bounded-cap-recovery",
              baseSha,
              headSha,
            });
            const hungRecCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r13-bounded-cap-recovery";
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 50,
              match: (_args, thread) =>
                Boolean(thread?.title.includes("fixd-r13-bounded-cap-recovery") && !thread.title.endsWith("-a2")),
            });
            let activeHungRpc: "none" | "interrupt" | "delete" = "none";
            const interruptTimerDelays: number[] = [];
            const deleteTimerDelays: number[] = [];
            const hungInterruptClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                if (name === "t3_thread_wait") {
                  hungRecNow += Number(args.timeoutMs ?? 25);
                }
                if (name === "t3_thread_interrupt") {
                  activeHungRpc = "interrupt";
                  return new Promise<T>(() => {});
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: hungRecBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: hungInterruptClient,
                clientRequestId: hungRecCid,
                waitPollTimeoutMs: 25,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 500,
                now: () => hungRecNow,
                sleep: async (ms) => {
                  hungRecNow += ms;
                },
                scheduleTimer: (cb, delayMs) => {
                  if (activeHungRpc === "interrupt") {
                    interruptTimerDelays.push(delayMs);
                    if (delayMs === 5_000) {
                      activeHungRpc = "none";
                      queueMicrotask(cb);
                    }
                  }
                  return () => {};
                },
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            expect(interruptTimerDelays).toEqual([5_000]);
            const hungRecMid = replayJournal(run.journalPath).state.checkers[hungRecCid]!;
            expect(hungRecMid.status).toBe("capped");
            expect(hungRecMid.interrupted).toBe(false);
            expect(hungRecMid.interruptError).toMatch(/t3_thread_interrupt timed out after 5000ms/u);
            expect(hungRecMid.cleanedUp).toBe(false);
            // Pass 2: Interrupt succeeds, hung t3_project_delete hits its own 5_000ms timer -> deferred cleanly while attempt 2 completes!
            const hungDeleteClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                if (name === "t3_project_delete" && args.projectId === hungRecMid.projectId) {
                  activeHungRpc = "delete";
                  return new Promise<T>(() => {});
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            const hungRecResumed = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: hungRecBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: hungDeleteClient,
              clientRequestId: hungRecCid,
              waitPollTimeoutMs: 25,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 500,
              now: () => hungRecNow,
              sleep: async (ms) => {
                hungRecNow += ms;
              },
              scheduleTimer: (cb, delayMs) => {
                if (activeHungRpc === "delete") {
                  deleteTimerDelays.push(delayMs);
                  if (delayMs === 5_000) {
                    activeHungRpc = "none";
                    queueMicrotask(cb);
                  }
                }
                return () => {};
              },
            });
            expect(deleteTimerDelays).toEqual([5_000, 5_000]);
            expect(hungRecResumed.clientRequestId).toBe(`${hungRecCid}:cap-retry-2`);
            expect(replayJournal(run.journalPath).state.checkers[hungRecCid]?.interrupted).toBe(true);
            expect(replayJournal(run.journalPath).state.checkers[hungRecCid]?.cleanedUp).toBe(false);
            expect(replayJournal(run.journalPath).state.checkers[hungRecCid]?.cleanupDeferredError).toMatch(
              /t3_project_delete timed out after 5000ms/u,
            );
            // Pass 3: Healthy reconcile deletes attempt 1's stranded project cleanly!
            await reconcileCappedChecker(rawClient, run.journalPath, "fs-fixd-caps", hungRecCid);
            expect(replayJournal(run.journalPath).state.checkers[hungRecCid]?.cleanedUp).toBe(true);
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R20 #1: Timed-out non-forced t3_project_delete (unknown outcome on !threadId) MUST persist
            // projectPreserved=true so subsequent reconciliation NEVER escalates to force:true!
            let nfTimeoutNow = 71_995;
            const nfTimeoutBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r20-nonforced-delete-timeout-preserves",
              baseSha,
              headSha,
            });
            const nfTimeoutCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r20-nonforced-delete-timeout-preserves";
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: nfTimeoutBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: failFirstLaunchClient,
                clientRequestId: nfTimeoutCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => nfTimeoutNow,
              }),
            ).rejects.toThrow(/network error before reaching T3/u);
            const nfTimeoutProjId = replayJournal(run.journalPath).state.checkers[nfTimeoutCid]!.projectId!;
            const nfArchived = await rawClient.callTool<{ threadId: string }>("t3_thread_launch", {
              projectId: nfTimeoutProjId,
              title: "nf-timeout-archived-bystander",
              modelSelection: r6ModelSelection,
              runtimeMode: "auto",
              workspaceStrategy: { type: "root" },
              clientRequestId: "nf-timeout-archived-bystander-cid",
              message: "archived bystander",
            });
            fakeT3.setThreadState(nfArchived.threadId, { archived: true });
            let nfDeleteHanging = false;
            const nfTimeoutDelays: number[] = [];
            const nfTimeoutClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                if (name === "t3_project_delete" && args.projectId === nfTimeoutProjId) {
                  nfDeleteHanging = true;
                  return new Promise<T>(() => {});
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            nfTimeoutNow += 80;
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: nfTimeoutBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: nfTimeoutClient,
                clientRequestId: nfTimeoutCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => nfTimeoutNow,
                scheduleTimer: (cb, delayMs) => {
                  if (nfDeleteHanging && delayMs === 5_000) {
                    nfTimeoutDelays.push(delayMs);
                    nfDeleteHanging = false;
                    queueMicrotask(cb);
                  }
                  return () => {};
                },
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            expect(nfTimeoutDelays).toEqual([5_000]);
            const nfTimeoutRec = replayJournal(run.journalPath).state.checkers[nfTimeoutCid]!;
            expect(nfTimeoutRec.projectPreserved).toBe(true);
            expect(nfTimeoutRec.cleanedUp).toBe(false);
            expect(fakeT3.projects.has(nfTimeoutProjId)).toBe(true);
            const callsBeforeNfResume = fakeT3.calls.length;
            await reconcileCappedChecker(rawClient, run.journalPath, "fs-fixd-caps", nfTimeoutCid);
            const nfResumedDeletes = fakeT3.calls
              .slice(callsBeforeNfResume)
              .filter((c) => c.toolName === "t3_project_delete" && c.args.projectId === nfTimeoutProjId);
            expect(nfResumedDeletes.length).toBeGreaterThanOrEqual(1);
            expect(nfResumedDeletes.every((c) => c.args.force === false)).toBe(true);
            expect(fakeT3.projects.has(nfTimeoutProjId)).toBe(true);
            await rawClient.callTool("t3_project_delete", { projectId: nfTimeoutProjId, force: true });
            rmSync(nfTimeoutRec.checkoutDir!, { recursive: true, force: true });
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R20 #2: Normal live T3 asynchronous interrupt — t3_thread_interrupt returns "interrupt_requested"
            // while the thread is still "running" on read 1 and transitions to "interrupted" on read 2 within
            // the 5_000ms confirmation deadline -> MUST poll, confirm interrupted=true, force-delete the clean
            // dedicated project, and automatically retry + complete attempt 2!
            let asyncIntNow = 71_996;
            const asyncIntBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r20-async-interrupt-poll-confirm",
              baseSha,
              headSha,
            });
            const asyncIntCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r20-async-interrupt-poll-confirm";
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 50,
              match: (_args, thread) =>
                Boolean(thread?.title.includes("fixd-r20-async-interrupt-poll-confirm") && !thread.title.endsWith("-a2")),
            });
            let asyncIntRequested = false;
            let asyncConfirmReadCount = 0;
            const asyncPollSleeps: number[] = [];
            const asyncIntClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                const tid = String(args.threadId ?? "");
                const thread = fakeT3.launchedThreads.find((t) => t.threadId === tid);
                if (name === "t3_thread_wait") {
                  asyncIntNow += Number(args.timeoutMs ?? 25);
                }
                if (
                  name === "t3_thread_interrupt" &&
                  thread?.title.includes("fixd-r20-async-interrupt-poll-confirm") &&
                  !thread.title.endsWith("-a2")
                ) {
                  asyncIntRequested = true;
                  // Keep thread running immediately after interrupt_requested ack (realistic async stop).
                  fakeT3.setThreadState(tid, { status: "running" });
                  return { threadId: tid, runId: thread.runId, status: "interrupt_requested" } as T;
                }
                if (
                  name === "t3_thread_read" &&
                  asyncIntRequested &&
                  thread?.title.includes("fixd-r20-async-interrupt-poll-confirm") &&
                  !thread.title.endsWith("-a2")
                ) {
                  asyncConfirmReadCount += 1;
                  if (asyncConfirmReadCount === 1) {
                    // Still stopping on first confirmation sample!
                    return {
                      thread: { status: "running", latestRunId: thread.runId, activeRunId: thread.runId, pendingRequestCount: 0 },
                    } as T;
                  }
                  // Provider reaches terminal interrupted state on second confirmation sample!
                  fakeT3.setThreadState(tid, { status: "interrupted" });
                  return rawClient.callTool<T>(name, args);
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            const asyncIntRes = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: asyncIntBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: asyncIntClient,
              clientRequestId: asyncIntCid,
              waitPollTimeoutMs: 25,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 500,
              now: () => asyncIntNow,
              sleep: async (ms) => {
                if (asyncIntRequested && asyncConfirmReadCount === 1) {
                  asyncPollSleeps.push(ms);
                }
                asyncIntNow += ms;
              },
            });
            expect(asyncConfirmReadCount).toBe(2);
            expect(asyncPollSleeps).toEqual([200]);
            expect(asyncIntRes.clientRequestId).toBe(`${asyncIntCid}:cap-retry-2`);
            expect(asyncIntRes.output).toEqual(validReviewerOut);
            const asyncIntRec = replayJournal(run.journalPath).state.checkers[asyncIntCid]!;
            expect(asyncIntRec.interrupted).toBe(true);
            expect(asyncIntRec.cleanedUp).toBe(true);
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R13 #2 + R14 #1/#2 + Sol Design Ruling Q2=2A: With no launch-returned threadId, even an
            // exact-title match supplies ZERO interrupt authority — recovery MUST NOT interrupt any thread
            // by title, MUST preserve project + checkout across reconcileCappedChecker & cleanupRetainedChecker,
            // and MUST stop cleanly with CheckerCapCleanupError!
            let unvNow = 71_998;
            const unvBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r13-unverified-thread-safe",
              baseSha,
              headSha,
            });
            const unvCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r13-unverified-thread-safe";
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: unvBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: failFirstLaunchClient,
                clientRequestId: unvCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => unvNow,
              }),
            ).rejects.toThrow(/network error before reaching T3/u);
            const unvProjId = replayJournal(run.journalPath).state.checkers[unvCid]!.projectId!;
            // Plant a thread with the EXACT checker title launched under a different request ID (Q2=2A).
            const sameTitleBystander = await rawClient.callTool<{ threadId: string }>("t3_thread_launch", {
              projectId: unvProjId,
              title: "fullsend-reviewer-fixd-r13-unverified-thread-safe",
              modelSelection: r6ModelSelection,
              runtimeMode: "auto",
              workspaceStrategy: { type: "root" },
              clientRequestId: "unrelated-same-title-bystander-cid",
              message: "unrelated work sharing the same title",
            });
            fakeT3.setThreadState(sameTitleBystander.threadId, { status: "running" });
            const interruptsBeforeUnv = fakeT3.interruptedThreads.length;
            unvNow += 80; // past 60ms wall cap
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: unvBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: rawClient,
                clientRequestId: unvCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => unvNow,
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            // Q2=2A: Same-title bystander MUST survive untouched (zero interrupts, threadId unset, project preserved)!
            expect(fakeT3.interruptedThreads.slice(interruptsBeforeUnv)).toEqual([]);
            const unvRec = replayJournal(run.journalPath).state.checkers[unvCid]!;
            expect(unvRec.status).toBe("capped");
            expect(unvRec.threadId).toBeUndefined();
            expect(unvRec.interrupted).toBe(false);
            expect(unvRec.cleanedUp).toBe(false);
            expect(unvRec.projectPreserved).toBe(true);
            expect(unvRec.cleanupDeferredError).toMatch(/no launch-returned threadId/u);
            expect(fakeT3.projects.has(unvProjId)).toBe(true);
            const mixedCheckoutFile = join(unvRec.checkoutDir!, "bystander-work.txt");
            writeFileSync(mixedCheckoutFile, "preserve-me\n", "utf8");
            const listAfterUnv = await rawClient.callTool<{ threads: Array<{ threadId: string; status: string }> }>(
              "t3_thread_list",
              { projectId: unvProjId },
            );
            expect(listAfterUnv.threads.map((t) => ({ threadId: t.threadId, status: t.status }))).toEqual([
              { threadId: sameTitleBystander.threadId, status: "running" },
            ]);
            // Repeated passes through BOTH reconcileCappedChecker and cleanupRetainedChecker MUST keep
            // zero interrupts and keep project + checkout intact — even after archiving the bystander!
            await reconcileCappedChecker(rawClient, run.journalPath, "fs-fixd-caps", unvCid);
            await cleanupRetainedChecker(rawClient, run.journalPath, "fs-fixd-caps", unvCid);
            expect(fakeT3.interruptedThreads.slice(interruptsBeforeUnv)).toEqual([]);
            expect(fakeT3.projects.has(unvProjId)).toBe(true);
            expect(existsSync(mixedCheckoutFile)).toBe(true);
            fakeT3.setThreadState(sameTitleBystander.threadId, { archived: true });
            const callsBeforeStickyPass = fakeT3.calls.length;
            await reconcileCappedChecker(rawClient, run.journalPath, "fs-fixd-caps", unvCid);
            await cleanupRetainedChecker(rawClient, run.journalPath, "fs-fixd-caps", unvCid);
            const stickyDeletes = fakeT3.calls
              .slice(callsBeforeStickyPass)
              .filter((c) => c.toolName === "t3_project_delete" && c.args.projectId === unvProjId);
            expect(stickyDeletes.length).toBeGreaterThanOrEqual(2);
            expect(stickyDeletes.every((c) => c.args.force === false)).toBe(true);
            expect(fakeT3.projects.has(unvProjId)).toBe(true);
            expect(existsSync(mixedCheckoutFile)).toBe(true);
            expect(replayJournal(run.journalPath).state.checkers[unvCid]?.cleanedUp).toBe(false);
            await rawClient.callTool("t3_project_delete", { projectId: unvProjId, force: true });
            rmSync(unvRec.checkoutDir!, { recursive: true, force: true });
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R14 #3 + R15 #2: Archived bystander thread (omitted from t3_thread_list) in an apparently empty
            // project MUST be protected by non-forced delete (force: false) -> T3 rejects deletion, project AND
            // checkout file BOTH survive intact, cleanup is deferred, and runChecker stops with CheckerCapCleanupError!
            let archNow = 71_999;
            const archBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r14-archived-bystander-safe",
              baseSha,
              headSha,
            });
            const archCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r14-archived-bystander-safe";
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: archBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: failFirstLaunchClient,
                clientRequestId: archCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => archNow,
              }),
            ).rejects.toThrow(/network error before reaching T3/u);
            const archPreRec = replayJournal(run.journalPath).state.checkers[archCid]!;
            const archProjId = archPreRec.projectId!;
            const archCheckoutSentinel = join(archPreRec.checkoutDir!, "archived-bystander-file.txt");
            writeFileSync(archCheckoutSentinel, "keep-checkout-intact\n", "utf8");
            const archivedBystander = await rawClient.callTool<{ threadId: string }>("t3_thread_launch", {
              projectId: archProjId,
              title: "archived-bystander-thread",
              modelSelection: r6ModelSelection,
              runtimeMode: "auto",
              workspaceStrategy: { type: "root" },
              clientRequestId: "archived-bystander-cid",
              message: "archived work",
            });
            fakeT3.setThreadState(archivedBystander.threadId, { archived: true });
            // Verify t3_thread_list omits the archived thread (returns empty list), matching live T3.
            const archList = await rawClient.callTool<{ threads: unknown[] }>("t3_thread_list", {
              projectId: archProjId,
            });
            expect(archList.threads).toEqual([]);
            const callsBeforeArchDelete = fakeT3.calls.length;
            // R16 #2: Token expiry during follow-up t3_project_list after refused force:false delete MUST
            // ALREADY have persisted projectPreserved=true on disk, so even if a checker thread later
            // becomes visible, resumed cleanup still uses force:false and preserves project + checkout!
            let expiredOnListFollowUp = false;
            let sawPreservedBeforeList = false;
            const expireOnListClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                if (name === "t3_project_list" && !expiredOnListFollowUp) {
                  sawPreservedBeforeList = replayJournal(run.journalPath).state.checkers[archCid]?.projectPreserved === true;
                  expiredOnListFollowUp = true;
                  throw new TokenExpiredError("token expired during t3_project_list follow-up");
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            archNow += 80;
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: archBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: expireOnListClient,
                clientRequestId: archCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => archNow,
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            expect(expiredOnListFollowUp).toBe(true);
            expect(sawPreservedBeforeList).toBe(true);
            const archInitialDeletes = fakeT3.calls
              .slice(callsBeforeArchDelete)
              .filter((c) => c.toolName === "t3_project_delete" && c.args.projectId === archProjId);
            expect(archInitialDeletes.length).toBeGreaterThanOrEqual(1);
            expect(archInitialDeletes.every((c) => c.args.force === false)).toBe(true);
            // T-1d17f7b6: Split delete trace at resume — resume MUST issue its own delete with force:false,
            // preserve the archived bystander + checkout sentinel, and stop with CheckerCapCleanupError!
            const callsBeforeArchResume = fakeT3.calls.length;
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: archBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: rawClient,
                clientRequestId: archCid,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 60,
                now: () => archNow,
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            const archResumedDeletes = fakeT3.calls
              .slice(callsBeforeArchResume)
              .filter((c) => c.toolName === "t3_project_delete" && c.args.projectId === archProjId);
            expect(archResumedDeletes.length).toBeGreaterThanOrEqual(1);
            expect(archResumedDeletes.every((c) => c.args.force === false)).toBe(true);
            expect(fakeT3.projects.has(archProjId)).toBe(true);
            // R15 #2: refused project deletion MUST NOT remove the local checkout!
            expect(existsSync(archCheckoutSentinel)).toBe(true);
            expect(readFileSync(archCheckoutSentinel, "utf8")).toBe("keep-checkout-intact\n");
            const archRec = replayJournal(run.journalPath).state.checkers[archCid]!;
            expect(archRec.cleanedUp).toBe(false);
            expect(archRec.projectPreserved).toBe(true);
            expect(archRec.cleanupDeferredError).toMatch(/not empty/u);
            await rawClient.callTool("t3_project_delete", { projectId: archProjId, force: true });
            rmSync(archPreRec.checkoutDir!, { recursive: true, force: true });
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R18 S2 + T-33131314 (Post-stop listing + paginated later-page subagent + S4 malformed list guard):
            // 1. Listing MUST run AFTER interrupt stop is confirmed (so a subagent spawned during stop is caught).
            // 2. Every page of t3_thread_list MUST pass includeSubagents: true.
            // 3. A subagent on page 2 (after nextCursor: 1) MUST reject forced deletion despite confirmed
            //    interruption of the launch-returned ID, persist projectPreserved=true, and keep project + checkout!
            let subPageNow = 71_999;
            const subPageBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r18-post-stop-subagent-pages",
              baseSha,
              headSha,
            });
            const subPageCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r18-post-stop-subagent-pages";
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 50,
              match: (_args, thread) =>
                Boolean(thread?.title.includes("fixd-r18-post-stop-subagent-pages") && !thread.title.endsWith("-a2")),
            });
            const rpcOrder: string[] = [];
            const listCallArgs: Array<Record<string, unknown>> = [];
            let subPageAttempt1Pid: string | undefined;
            let subPageAttempt1Tid: string | undefined;
            const subPageClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                if (name === "t3_thread_wait") {
                  subPageNow += Number(args.timeoutMs ?? 25);
                }
                if (name === "t3_thread_interrupt") {
                  const rec = replayJournal(run.journalPath).state.checkers[subPageCid];
                  subPageAttempt1Pid = rec?.projectId;
                  subPageAttempt1Tid = rec?.threadId;
                  rpcOrder.push("interrupt");
                  return rawClient.callTool<T>(name, args);
                }
                if (name === "t3_thread_read" && subPageAttempt1Tid && args.threadId === subPageAttempt1Tid) {
                  const res = await rawClient.callTool<T>(name, args);
                  rpcOrder.push("confirm_read");
                  return res;
                }
                if (name === "t3_thread_list" && subPageAttempt1Pid && args.projectId === subPageAttempt1Pid) {
                  rpcOrder.push("thread_list");
                  listCallArgs.push(structuredClone(args));
                  if (args.cursor === undefined) {
                    return {
                      projectId: subPageAttempt1Pid,
                      threads: [
                        {
                          threadId: subPageAttempt1Tid!,
                          projectId: subPageAttempt1Pid,
                          title: "fullsend-reviewer-fixd-r18-post-stop-subagent-pages",
                          status: "interrupted",
                        },
                      ],
                      nextCursor: 1,
                      total: 2,
                    } as T;
                  }
                  if (args.cursor === 1) {
                    return {
                      projectId: subPageAttempt1Pid,
                      threads: [
                        {
                          threadId: "fake-subagent-late-page-2",
                          projectId: subPageAttempt1Pid,
                          title: "spawned-subagent",
                          status: "running",
                        },
                      ],
                      nextCursor: null,
                      total: 2,
                    } as T;
                  }
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            const callsBeforeSubPage = fakeT3.calls.length;
            const subPageRes = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: subPageBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: subPageClient,
              clientRequestId: subPageCid,
              waitPollTimeoutMs: 25,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 500,
              now: () => subPageNow,
              sleep: async (ms) => {
                subPageNow += ms;
              },
            });
            // Attempt 1 was confirmed interrupted (allowing attempt 2 to succeed), while page-2 subagent
            // prevented forced deletion and made preservation sticky!
            expect(subPageRes.clientRequestId).toBe(`${subPageCid}:cap-retry-2`);
            // S2 + T-f2ab111a: interrupt AND terminal confirm_read MUST precede BOTH pages of t3_thread_list!
            expect(rpcOrder).toEqual(["interrupt", "confirm_read", "thread_list", "thread_list"]);
            // T-33131314: includeSubagents MUST be true on EVERY page!
            expect(listCallArgs).toHaveLength(2);
            expect(listCallArgs.every((a) => a.includeSubagents === true)).toBe(true);
            const subPageRec = replayJournal(run.journalPath).state.checkers[subPageCid]!;
            expect(subPageRec.interrupted).toBe(true);
            expect(subPageRec.cleanedUp).toBe(false);
            expect(subPageRec.projectPreserved).toBe(true);
            expect(fakeT3.projects.has(subPageAttempt1Pid!)).toBe(true);
            expect(existsSync(subPageRec.checkoutDir!)).toBe(true);
            const subPageForcedDeletes = fakeT3.calls
              .slice(callsBeforeSubPage)
              .filter(
                (c) => c.toolName === "t3_project_delete" && c.args.projectId === subPageAttempt1Pid && c.args.force === true,
              );
            expect(subPageForcedDeletes).toEqual([]);
            await rawClient.callTool("t3_project_delete", { projectId: subPageAttempt1Pid!, force: true });
            rmSync(subPageRec.checkoutDir!, { recursive: true, force: true });
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // T-f2ab111a + R19 #2 + S4: On a FRESH confirmed-interrupted project (NOT already preserved):
            // (a) A malformed t3_thread_list reply ({}) refuses forced deletion without setting projectPreserved.
            // (b) A page-1 bystander stops pagination IMMEDIATELY without requesting page 2 (so a page-2 failure
            //     or token expiry can never discard the already-observed bystander!) and sets projectPreserved=true.
            let freshGuardNow = 71_999;
            const freshGuardBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r19-fresh-malformed-and-early-stop",
              baseSha,
              headSha,
            });
            const freshGuardCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r19-fresh-malformed-and-early-stop";
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 50,
              match: (_args, thread) =>
                Boolean(thread?.title.includes("fixd-r19-fresh-malformed-and-early-stop") && !thread.title.endsWith("-a2")),
            });
            let malformedListReturned = false;
            const freshMalformedClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                if (name === "t3_thread_wait") {
                  freshGuardNow += Number(args.timeoutMs ?? 25);
                }
                if (name === "t3_thread_list" && !malformedListReturned) {
                  malformedListReturned = true;
                  return {} as T;
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            const freshGuardRes = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: freshGuardBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: freshMalformedClient,
              clientRequestId: freshGuardCid,
              waitPollTimeoutMs: 25,
              noProgressTimeoutMs: 60,
              wallTimeoutMs: 500,
              now: () => freshGuardNow,
              sleep: async (ms) => {
                freshGuardNow += ms;
              },
            });
            expect(freshGuardRes.clientRequestId).toBe(`${freshGuardCid}:cap-retry-2`);
            const freshGuardRec = replayJournal(run.journalPath).state.checkers[freshGuardCid]!;
            expect(freshGuardRec.interrupted).toBe(true);
            expect(freshGuardRec.cleanedUp).toBe(false);
            expect(freshGuardRec.projectPreserved).toBeUndefined();
            expect(freshGuardRec.cleanupDeferredError).toMatch(/missing or non-array threads/u);
            expect(fakeT3.projects.has(freshGuardRec.projectId!)).toBe(true);
            // R19 #2: Now reconcile with page 1 returning a foreign ID + nextCursor: 1; verify page 2 is NEVER requested!
            let page2Requested = false;
            const earlyStopClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                if (name === "t3_thread_list") {
                  if (args.cursor !== undefined) {
                    page2Requested = true;
                    throw new TokenExpiredError("page 2 must never be requested after page-1 bystander");
                  }
                  return {
                    projectId: freshGuardRec.projectId!,
                    threads: [
                      {
                        threadId: "foreign-bystander-on-page-1",
                        projectId: freshGuardRec.projectId!,
                        title: "bystander",
                        status: "running",
                      },
                    ],
                    nextCursor: 1,
                    total: 2,
                  } as T;
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            await reconcileCappedChecker(earlyStopClient, run.journalPath, "fs-fixd-caps", freshGuardCid);
            expect(page2Requested).toBe(false);
            expect(replayJournal(run.journalPath).state.checkers[freshGuardCid]?.projectPreserved).toBe(true);
            expect(fakeT3.projects.has(freshGuardRec.projectId!)).toBe(true);
            await rawClient.callTool("t3_project_delete", { projectId: freshGuardRec.projectId!, force: true });
            rmSync(freshGuardRec.checkoutDir!, { recursive: true, force: true });
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

            // R18 S3 (Q2=2A): Lost launch reply on ATTEMPT 2 MUST stop with CheckerCapCleanupError
            // (checker_cap_cleanup_pending) on BOTH immediate run AND replay — NOT CheckerRunawayError!
            let s3a2Now = 71_999;
            const s3a2Brief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r18-s3-attempt2-hung-launch",
              baseSha,
              headSha,
            });
            const s3a2Cid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r18-s3-attempt2-hung-launch";
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 50,
              match: (_args, thread) =>
                Boolean(thread?.title.includes("fixd-r18-s3-attempt2-hung-launch") && !thread.title.endsWith("-a2")),
            });
            let fireA2LaunchWallTimer: (() => void) | undefined;
            let hungA2 = false;
            const s3a2Client: McpToolCaller = {
              supportsBeforeForwardHook: true as const,
              async callTool<T = Record<string, unknown>>(
                name: string,
                args: Record<string, unknown>,
                hooks?: { readonly onBeforeForward?: () => void },
              ): Promise<T> {
                if (name === "t3_thread_wait") {
                  s3a2Now += Number(args.timeoutMs ?? 25);
                }
                if (name === "t3_thread_launch" && String(args.title ?? "").endsWith("-a2") && !hungA2) {
                  hungA2 = true;
                  hooks?.onBeforeForward?.();
                  const created = await rawClient.callTool<{ threadId: string }>(name, args);
                  fakeT3.setThreadState(created.threadId, { status: "running" });
                  s3a2Now += 500;
                  fireA2LaunchWallTimer?.();
                  return new Promise<T>(() => {});
                }
                return rawClient.callTool<T>(name, args, hooks);
              },
            };
            let s3a2Err: unknown;
            try {
              await runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: s3a2Brief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: s3a2Client,
                clientRequestId: s3a2Cid,
                waitPollTimeoutMs: 25,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 500,
                now: () => s3a2Now,
                sleep: async (ms) => {
                  s3a2Now += ms;
                },
                scheduleTimer: (cb, delayMs) => {
                  if (hungA2 && delayMs === 500 && !fireA2LaunchWallTimer) {
                    fireA2LaunchWallTimer = cb;
                  }
                  return () => {};
                },
              });
            } catch (err) {
              s3a2Err = err;
            }
            expect(s3a2Err).toBeInstanceOf(CheckerCapCleanupError);
            const s3a2Rec = replayJournal(run.journalPath).state.checkers[`${s3a2Cid}:cap-retry-2`]!;
            // R19 #3: No-ID cleanup message MUST name temporary projectId and MUST NOT say thread ''.
            expect((s3a2Err as CheckerCapCleanupError).question).toContain(`temporary project '${s3a2Rec.projectId!}'`);
            expect((s3a2Err as CheckerCapCleanupError).question).not.toContain("thread ''");
            expect(s3a2Rec.status).toBe("capped");
            expect(s3a2Rec.threadId).toBeUndefined();
            expect(s3a2Rec.cleanedUp).toBe(false);
            expect(fakeT3.projects.has(s3a2Rec.projectId!)).toBe(true);
            // Replay MUST ALSO stop with CheckerCapCleanupError (NOT CheckerRunawayError)!
            await expect(
              runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: s3a2Brief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: rawClient,
                clientRequestId: s3a2Cid,
                waitPollTimeoutMs: 25,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 500,
                now: () => s3a2Now,
              }),
            ).rejects.toThrow(CheckerCapCleanupError);
            await rawClient.callTool("t3_project_delete", { projectId: s3a2Rec.projectId!, force: true });
            rmSync(s3a2Rec.checkoutDir!, { recursive: true, force: true });
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);
          }

          // R8 #1: Legacy pre-Fix-D project-bearing checker_prepared record (no launchDispatched / no waitStartedAtMs)
          // MUST recover waitStartedAtMs from its preparedAt timestamp instead of resetting wall budget!
          {
            const legacyPreparedMs = 1_760_000_000_000;
            const legacyPreparedIso = new Date(legacyPreparedMs).toISOString();
            const legacyBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r8-legacy-prepared-ts",
              baseSha,
              headSha,
            });
            const legacyCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r8-legacy-prepared-ts";
            const legacyCheckout = join(tmp, "legacy-checkout-r8");
            mkdirSync(legacyCheckout, { recursive: true });
            const legacyProj = await rawClient.callTool<{ id: string }>("t3_project_create", {
              title: "legacy-prep-r8",
              workspaceRoot: legacyCheckout,
            });
            // Write a raw pre-Fix-D checker_prepared line with exact ts and NO launchDispatched / waitStartedAtMs.
            const prevLines = readFileSync(run.journalPath, "utf8").trim().split("\n");
            const nextSeq = prevLines.length + 1;
            const legacyEntry = {
              seq: nextSeq,
              ts: legacyPreparedIso,
              runId: "fs-fixd-caps",
              type: "checker_prepared",
              stage: "review",
              transitionId: legacyCid,
              payload: {
                role: "reviewer",
                briefId: legacyBrief.briefId,
                briefSha256: legacyBrief.briefSha256,
                requestSha256: legacyBrief.requestSha256,
                baseSha,
                commitSha: headSha,
                clientRequestId: legacyCid,
                projectId: legacyProj.id,
                checkoutDir: legacyCheckout,
                modelSelection: r6ModelSelection,
                provider: r6ModelSelection.provider,
                model: r6ModelSelection.model,
              },
            };
            writeFileSync(run.journalPath, `${prevLines.join("\n")}\n${JSON.stringify(legacyEntry)}\n`, "utf8");
            // Recover 80ms after legacyPreparedMs -> ONLY 40ms of 120ms wall budget remains (deadline = legacyPreparedMs + 120)!
            let legacyNow = legacyPreparedMs + 80;
            let legacyItems = 1;
            const legacyInterrupts: number[] = [];
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 20,
              match: (_args, thread) =>
                Boolean(thread?.title.includes("fixd-r8-legacy-prepared-ts") && !thread.title.endsWith("-a2")),
            });
            const legacyClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                const tid = String(args.threadId ?? "");
                const thread = fakeT3.launchedThreads.find((t) => t.threadId === tid);
                if (name === "t3_thread_wait" && thread?.title.includes("fixd-r8-legacy-prepared-ts") && !thread.title.endsWith("-a2")) {
                  legacyItems += 1;
                  fakeT3.setThreadState(tid, { itemCount: legacyItems });
                  legacyNow += Number(args.timeoutMs ?? 20);
                }
                if (name === "t3_thread_interrupt") {
                  legacyInterrupts.push(legacyNow);
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            const legacyRes = await runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: legacyBrief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: legacyClient,
              clientRequestId: legacyCid,
              waitPollTimeoutMs: 20,
              noProgressTimeoutMs: 200,
              wallTimeoutMs: 120,
              now: () => legacyNow,
              sleep: async (ms) => {
                legacyNow += ms;
              },
            });
            expect(legacyRes.clientRequestId).toBe(`${legacyCid}:cap-retry-2`);
            expect(legacyInterrupts).toEqual([legacyPreparedMs + 120]);
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);
          }

          // R8 #3: Second-cap stop where interrupt was unconfirmed (`interrupted: false`) BUT project deletion
          // succeeded (`cleanedUp: true`) MUST report cleanup completed WITHOUT falsely claiming both threads
          // were interrupted by thread ID!
          {
            let r8uNow = 72_000;
            const r8uBrief = assembleBrief({
              runDir: run.runDir,
              expectedRequestSha256: run.requestSha256,
              role: "reviewer",
              briefId: "fixd-r8-unconfirmed-int-cleaned",
              baseSha,
              headSha,
            });
            const r8uCid = "fullsend:fs-fixd-caps:checker:reviewer:fixd-r8-unconfirmed-int-cleaned";
            fakeT3.injectFault("t3_thread_wait", {
              kind: "wait_timeout",
              remaining: 50,
              match: (_args, thread) => Boolean(thread?.title.includes("fixd-r8-unconfirmed-int-cleaned")),
            });
            const r8uClient: McpToolCaller = {
              async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
                const tid = String(args.threadId ?? "");
                const thread = fakeT3.launchedThreads.find((t) => t.threadId === tid);
                if (name === "t3_thread_wait") {
                  r8uNow += Number(args.timeoutMs ?? 25);
                }
                if (name === "t3_thread_interrupt" && thread?.title.endsWith("-a2")) {
                  return { threadId: tid, runId: "r-a2", status: "interrupt_requested" } as T;
                }
                return rawClient.callTool<T>(name, args);
              },
            };
            let r8uErr: unknown;
            try {
              await runChecker({
                runId: "fs-fixd-caps",
                runDir: run.runDir,
                repoRoot: repoDir,
                role: "reviewer",
                commitSha: headSha,
                baseSha,
                brief: r8uBrief,
                lock,
                capabilities: DEFAULT_FAKE_CAPABILITIES,
                client: r8uClient,
                clientRequestId: r8uCid,
                waitPollTimeoutMs: 25,
                noProgressTimeoutMs: 60,
                wallTimeoutMs: 500,
                now: () => r8uNow,
                sleep: async (ms) => {
                  r8uNow += ms;
                },
              });
            } catch (err) {
              r8uErr = err;
            }
            expect(r8uErr).toBeInstanceOf(CheckerRunawayError);
            const r8uRunaway = r8uErr as CheckerRunawayError;
            // Q1=1A: Unconfirmed interrupt on attempt 2 uses force:false, so T3 refuses deletion and
            // cleanup stays pending (neither cleanupPending=false nor bothInterrupted=true is claimed!).
            expect(r8uRunaway.cleanupPending).toBe(true);
            expect(r8uRunaway.bothInterrupted).toBe(false);
            expect(r8uRunaway.question).toContain("still pending on T3 Code");
            expect(r8uRunaway.question).not.toContain("Both threads were interrupted by thread ID");
            // Healthy reconciliation confirms attempt 2 interrupted and deletes its dedicated project cleanly.
            await reconcileCappedChecker(rawClient, run.journalPath, "fs-fixd-caps", `${r8uCid}:cap-retry-2`);
            expect(replayJournal(run.journalPath).state.checkers[`${r8uCid}:cap-retry-2`]?.interrupted).toBe(true);
            expect(replayJournal(run.journalPath).state.checkers[`${r8uCid}:cap-retry-2`]?.cleanedUp).toBe(true);
            expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);
          }
        }

        // S1d (R2 #2): Wall deadline beats stalled_on_approval AND covers paginated verifySingleAcceptedSubmission reads!
        {
          let stallAtWallNow = 77_000;
          let stallAtWallErr: unknown;
          try {
            await waitWithStallDetection(
              {
                async callTool(name) {
                  if (name === "t3_thread_wait") {
                    stallAtWallNow += 100;
                    return { timedOut: true, runId: "r-w", status: "running" };
                  }
                  // Inspection itself finishes right at wall deadline (77_120) with pendingRequestCount=1!
                  stallAtWallNow += 20;
                  return {
                    thread: { status: "waiting", latestRunId: "r-w", activeRunId: "r-w", pendingRequestCount: 1 },
                  };
                },
              },
              { threadId: "t-w", pollCapMs: 100, wallTimeoutMs: 120, now: () => stallAtWallNow },
            );
          } catch (err) {
            stallAtWallErr = err;
          }
          expect(stallAtWallErr).toBeInstanceOf(CheckerCapExceededError);
          expect((stallAtWallErr as InstanceType<typeof CheckerCapExceededError>).capKind).toBe("wall_timeout");

          // Submission verification crossing wall deadline triggers wall_timeout -> interrupts & retries attempt 2!
          let subNow = 78_000;
          const subBrief = assembleBrief({
            runDir: run.runDir,
            expectedRequestSha256: run.requestSha256,
            role: "reviewer",
            briefId: "fixd-s1-verify-wall",
            baseSha,
            headSha,
          });
          const subCid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-s1-verify-wall";
          const subClient: McpToolCaller = {
            async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
              const tid = String(args.threadId ?? "");
              const thread = fakeT3.launchedThreads.find((t) => t.threadId === tid);
              if (name === "t3_thread_wait" && thread?.title.includes("fixd-s1-verify-wall") && !thread.title.endsWith("-a2")) {
                subNow += 110;
              }
              if (name === "t3_thread_read" && thread?.title.includes("fixd-s1-verify-wall") && !thread.title.endsWith("-a2")) {
                // Activity read finishes at wall deadline (78_120) -> must trigger wall_timeout!
                subNow += 10;
              }
              return rawClient.callTool<T>(name, args);
            },
          };
          const subRes = await runChecker({
            runId: "fs-fixd-caps",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            baseSha,
            brief: subBrief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: subClient,
            clientRequestId: subCid1,
            waitPollTimeoutMs: 50,
            noProgressTimeoutMs: 120,
            wallTimeoutMs: 120,
            now: () => subNow,
          });
          expect(subRes.clientRequestId).toBe(`${subCid1}:cap-retry-2`);
          expect(replayJournal(run.journalPath).state.checkers[subCid1]?.capKind).toBe("wall_timeout");
        }

        // S2 (R2 #7): Assert checker_capped(interrupted: false, cleanedUp: false) is ALREADY persisted on disk
        // INSIDE the interrupt ack hook BEFORE throwing, then verify resume reconciles and completes attempt 2!
        let s2Now = 80_000;
        const s2Brief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
          briefId: "fixd-s2-crash-after-interrupt",
          baseSha,
          headSha,
        });
        const s2Cid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-s2-crash-after-interrupt";
        const s2Cid2 = `${s2Cid1}:cap-retry-2`;
        fakeT3.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 20,
          match: (_args, thread) =>
            Boolean(thread?.title.includes("fixd-s2-crash-after-interrupt") && !thread.title.endsWith("-a2")),
        });
        let crashedOnInterrupt = false;
        let sawPreInterruptCappedOnDisk = false;
        const crashAfterInterruptClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_thread_wait") {
              s2Now += Number(args.timeoutMs ?? 25);
            }
            if (name === "t3_thread_interrupt" && !crashedOnInterrupt) {
              // Verify BEFORE forwarding the interrupt RPC that checker_capped(interrupted: false, cleanedUp: false)
              // is ALREADY persisted on disk!
              const beforeForward = replayJournal(run.journalPath).state.checkers[s2Cid1];
              sawPreInterruptCappedOnDisk =
                beforeForward?.status === "capped" &&
                beforeForward?.interrupted === false &&
                beforeForward?.cleanedUp === false;
            }
            const res = await rawClient.callTool<T>(name, args);
            if (name === "t3_thread_interrupt" && !crashedOnInterrupt) {
              crashedOnInterrupt = true;
              throw new TokenExpiredError("simulated process abort right after interrupt ack");
            }
            return res;
          },
        };
        await expect(
          runChecker({
            runId: "fs-fixd-caps",
            runDir: run.runDir,
            repoRoot: repoDir,
            role: "reviewer",
            commitSha: headSha,
            baseSha,
            brief: s2Brief,
            lock,
            capabilities: DEFAULT_FAKE_CAPABILITIES,
            client: crashAfterInterruptClient,
            clientRequestId: s2Cid1,
            waitPollTimeoutMs: 25,
            noProgressTimeoutMs: 60,
            wallTimeoutMs: 500,
            now: () => s2Now,
            sleep: async (ms) => {
              s2Now += ms;
            },
          }),
        ).rejects.toThrow(TokenExpiredError);
        expect(sawPreInterruptCappedOnDisk).toBe(true);
        const midS2 = replayJournal(run.journalPath).state.checkers[s2Cid1]!;
        expect(midS2.status).toBe("capped");
        expect(midS2.interrupted).toBe(false);
        expect(midS2.cleanedUp).toBe(false);
        expect(fakeT3.projects.size).toBe(2); // bystander + attempt 1

        // Resume with healthy client: MUST reconcile attempt 1 (interrupt + cleanup) and complete attempt 2!
        const s2Resumed = await runChecker({
          runId: "fs-fixd-caps",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s2Brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: rawClient,
          clientRequestId: s2Cid1,
          waitPollTimeoutMs: 25,
          noProgressTimeoutMs: 60,
          wallTimeoutMs: 500,
          now: () => s2Now,
          sleep: async (ms) => {
            s2Now += ms;
          },
        });
        expect(s2Resumed.clientRequestId).toBe(s2Cid2);
        expect(s2Resumed.output).toEqual(validReviewerOut);
        const afterS2 = replayJournal(run.journalPath).state.checkers[s2Cid1]!;
        expect(afterS2.status).toBe("capped");
        expect(afterS2.interrupted).toBe(true);
        expect(afterS2.cleanedUp).toBe(true);
        expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);

        // R2 #5: A checker_runaway resumption for checker X MUST NOT authorize a 3rd attempt on an unrelated checker Y!
        {
          const { appendNextJournalEntry } = await import("./journal.ts");
          appendNextJournalEntry(run.journalPath, {
            runId: "fs-fixd-caps",
            type: "stop_resumed",
            stage: "review",
            transitionId: "fs-fixd-caps:stop-resumed:999",
            payload: {
              stopSeq: 999,
              stopReason: "checker_runaway",
              checkerClientRequestId: "fullsend:fs-fixd-caps:checker:reviewer:some-other-checker",
              exhaustedCycle: 0,
            },
          });
          // Re-invoking Case 3's already-exhausted checker MUST STILL throw CheckerRunawayError without launching attempt 3!
          const case3Brief = assembleBrief({
            runDir: run.runDir,
            expectedRequestSha256: run.requestSha256,
            role: "reviewer",
            briefId: "fixd-double-cap-stops",
            baseSha,
            headSha,
          });
          const launchesBefore = fakeT3.launchedThreads.length;
          await expect(
            runChecker({
              runId: "fs-fixd-caps",
              runDir: run.runDir,
              repoRoot: repoDir,
              role: "reviewer",
              commitSha: headSha,
              baseSha,
              brief: case3Brief,
              lock,
              capabilities: DEFAULT_FAKE_CAPABILITIES,
              client: rawClient,
              clientRequestId: "fullsend:fs-fixd-caps:checker:reviewer:fixd-double-cap-stops",
            }),
          ).rejects.toThrow(CheckerRunawayError);
          expect(fakeT3.launchedThreads.length).toBe(launchesBefore);
        }

        // S5: Transient t3_project_delete error on attempt 1 MUST preserve cap metadata on checker_cleanup_deferred
        // AND reconcile + delete attempt 1's stranded project when replay returns cached attempt 2!
        let s5Now = 90_000;
        const s5Brief = assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role: "reviewer",
          briefId: "fixd-s5-deferred-cap-cleanup",
          baseSha,
          headSha,
        });
        const s5Cid1 = "fullsend:fs-fixd-caps:checker:reviewer:fixd-s5-deferred-cap-cleanup";
        const s5Cid2 = `${s5Cid1}:cap-retry-2`;
        fakeT3.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: 20,
          match: (_args, thread) =>
            Boolean(thread?.title.includes("fixd-s5-deferred-cap-cleanup") && !thread.title.endsWith("-a2")),
        });
        let failedFirstDelete = false;
        const flakyDeleteClient: McpToolCaller = {
          async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
            if (name === "t3_thread_wait") {
              s5Now += Number(args.timeoutMs ?? 25);
            }
            if (name === "t3_project_delete" && !failedFirstDelete) {
              failedFirstDelete = true;
              throw new Error("transient project delete failure");
            }
            return rawClient.callTool<T>(name, args);
          },
        };
        const s5First = await runChecker({
          runId: "fs-fixd-caps",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s5Brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: flakyDeleteClient,
          clientRequestId: s5Cid1,
          waitPollTimeoutMs: 25,
          noProgressTimeoutMs: 60,
          wallTimeoutMs: 500,
          now: () => s5Now,
          sleep: async (ms) => {
            s5Now += ms;
          },
        });
        expect(s5First.clientRequestId).toBe(s5Cid2);
        // Attempt 1's project is temporarily stranded, AND its cap metadata MUST be intact!
        expect(fakeT3.projects.size).toBe(2); // bystander + stranded attempt-1
        const midS5 = replayJournal(run.journalPath).state.checkers[s5Cid1]!;
        expect(midS5.status).toBe("capped");
        expect(midS5.capKind).toBe("no_progress");
        expect(midS5.capAttempt).toBe(1);
        expect(midS5.capElapsedMs).toBe(60);
        expect(midS5.capLimitMs).toBe(60);
        expect(midS5.cleanedUp).toBe(false);
        expect(midS5.cleanupDeferredError).toBe("transient project delete failure");

        // Replay returns cached attempt 2 AND reconciles + deletes attempt 1's stranded project!
        const s5Replayed = await runChecker({
          runId: "fs-fixd-caps",
          runDir: run.runDir,
          repoRoot: repoDir,
          role: "reviewer",
          commitSha: headSha,
          baseSha,
          brief: s5Brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client: rawClient,
          clientRequestId: s5Cid1,
        });
        expect(s5Replayed.reattached).toBe(true);
        expect(s5Replayed.clientRequestId).toBe(s5Cid2);
        expect([...fakeT3.projects.keys()]).toEqual([bystanderProj.id]);
        const afterS5 = replayJournal(run.journalPath).state.checkers[s5Cid1]!;
        expect(afterS5.cleanedUp).toBe(true);
        expect(afterS5.cleanupDeferredError).toBeUndefined();
      }
    } finally {
      await rawClient.close();
      fakeT3.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
