import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assembleBrief } from "./brief.ts";
import { CheckerNoOutputError, runChecker } from "./checker.ts";
import {  initializeRun } from "./driver.ts";
import { DEFAULT_FAKE_CAPABILITIES, isSplitThreadTitle, startFakeT3Server } from "./fake_t3.ts";
import { KeytoolGrader } from "./grader.ts";
import type { IssueFiler } from "./issue.ts";
import { parseJournalFile, replayJournal, sha256Bytes } from "./journal.ts";
import { defaultLockPath, loadLockFile } from "./lock.ts";
import { assertValidFeatureBranch, defaultPushBranch, PipelineInvariantError, ShellGateRecorder, type PipelineOptions } from "./pipeline.ts";
import {
  evaluateStatusCheckRollup, GateMergeRunner, GhPrClient,  runIdPrMarker,
    type PrChecksSnapshot,  type PullRequestInfo,
} from "./pr.ts";
import { buildRunReport, formatRunReportMarkdown, } from "./report.ts";
import { CHECKER_ROLES, getCheckerOutputSchema, type KeyWriterOutput } from "./schemas.ts";
import { getFileModeOctal, McpClient, ThreadStalledError, waitWithStallDetection } from "./t3.ts";
import {
  approveReviewOut, argValue, cleanIntegrityScanner, commitFile, FakePrClient, initGitRepo, InMemoryIssueFiler,
  makeFakeMergeRunner, noContractKeyOut, passingProofRunner, REAL_GATE_PATH, runGit, withPipelineScenario, writeFakeGh,
  type PipelineScenario,
} from "./test_helpers/pipeline_scenario.ts";

// Local setup helpers (no expect() calls hidden inside helpers).
function ciSnapshot(headSha: string, state: "pending" | "failed" | "green", name = "ci"): PrChecksSnapshot {
  if (state === "pending") {
    return { headSha, state, checks: [{ name, status: "IN_PROGRESS", conclusion: null }], failingChecks: [], summary: "1 check(s), pending completion." };
  }
  if (state === "failed") {
    return { headSha, state, checks: [{ name, status: "COMPLETED", conclusion: "FAILURE" }], failingChecks: [`${name} (FAILURE)`], summary: `1/1 check(s) failed: ${name} (FAILURE)` };
  }
  return { headSha, state, checks: [{ name, status: "COMPLETED", conclusion: "SUCCESS" }], failingChecks: [], summary: "All 1 check(s) green." };
}

const hasRunFailedEntry = (journalPath: string): boolean =>
  parseJournalFile(journalPath).entries.some((e) => (e.type as string) === "run_failed");

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, { mode: 0o700 });
  chmodSync(filePath, 0o700);
}

function noContractOutputHandler(opts: {
  readonly baseSha: string;
  readonly headSha: string | (() => string);
  readonly buildOutput?: (args: Record<string, unknown>) => unknown;
  readonly keyReason?: string;
}): (args: Record<string, unknown>) => unknown {
  return (args) => {
    const title = String(args.title ?? "");
    if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut(opts.keyReason ?? "Simple change.");
    if (opts.buildOutput && title.includes("fullsend-build-")) return opts.buildOutput(args);
    const resolvedHead = typeof opts.headSha === "function" ? opts.headSha() : opts.headSha;
    return approveReviewOut(opts.baseSha, resolvedHead);
  };
}

function writeRealGateFakeGh(opts: Parameters<typeof writeFakeGh>[0]) {
  const gh = writeFakeGh(opts);
  const orig = readFileSync(gh.fakeGhPath, "utf8");
  const anchor = `    if any("/actions/workflows" in a for a in args):\n        print(json.dumps({"workflows": [{"state": "active"}]}))\n        sys.exit(0)\n    print(json.dumps([]))\n    sys.exit(0)`;
  const replacement = `    if any("/actions/workflows" in a for a in args):\n        print(json.dumps({"workflows": [{"state": "active"}]}))\n        sys.exit(0)\n    if "rules/branches" in " ".join(args):\n        print("[]")\n        sys.exit(0)\n    if "protection/required_status_checks" in " ".join(args):\n        print(json.dumps({"contexts": ["ci"]}))\n        sys.exit(0)\n    print("{}")\n    sys.exit(0)`;
  if (!orig.includes(anchor)) throw new Error("writeRealGateFakeGh anchor not found");
  writeExecutable(gh.fakeGhPath, orig.replace(anchor, replacement));
  return gh;
}

function realGateRunOverrides(fakeGhPath: string, extraEnv?: Record<string, string | undefined>): Partial<PipelineOptions> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    FULLSEND_CONFIG_PATH: join(dirname(fakeGhPath), "driver-config.json"),
    TSTACK_GH: fakeGhPath,
    ...extraEnv,
  };
  const prClient = new GhPrClient({ ghBin: fakeGhPath });
  return {
    env,
    gatePath: REAL_GATE_PATH,
    prClient,
    gateRecorder: new ShellGateRecorder({ gatePath: REAL_GATE_PATH, env }),
    mergeRunner: new GateMergeRunner({
      prClient,
      gatePath: REAL_GATE_PATH,
      execCmd: (cmd, cwd) => {
        const proc = Bun.spawnSync([...cmd], { cwd, env, stdout: "pipe", stderr: "pipe" });
        return { exitCode: proc.exitCode, stdout: proc.stdout.toString("utf8"), stderr: proc.stderr.toString("utf8") };
      },
    }),
    pushBranch: undefined,
    proofRunner: undefined,
    sweepRunner: undefined,
    integrityScanner: undefined,
    ciPollIntervalMs: 0,
  };
}

function writeSweepWorkFixture(sweepDir: string, baseCheckoutDir: string): string {
  for (const sub of ["run", "directed"]) {
    const dir = join(sweepDir, sub);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "checkpoints.json"), JSON.stringify({ sweep_paths: ["app.ts"] }, null, 2) + "\n");
    writeFileSync(join(dir, "checkpoints.json.verified.json"), JSON.stringify({ cmd: "echo old-capture", cmd_cwd: baseCheckoutDir }) + "\n");
    writeFileSync(join(dir, "inputs.jsonl"), '{"id":1}\n');
    writeFileSync(join(dir, "old.jsonl"), '{"id":1,"out":41}\n');
    writeFileSync(join(dir, "new.jsonl"), '{"id":1,"out":42}\n');
    writeFileSync(join(dir, "groups.json"), JSON.stringify({ groups: [{ name: "answer-change", intended: true, reason: "requested update to 42" }] }) + "\n");
  }
  return realpathSync(sweepDir);
}

const ALL_RECEIPTS_RECORDER = { recordAll: () => ["proof", "answer-key", "sweep", "integrity", "review"] };
const APPROVAL_BLOCKED_OUT = {
  exitCode: 1,
  stdout: "FAIL merge_state: mergeStateStatus BLOCKED: a required approval is missing (reviewDecision REVIEW_REQUIRED); ask the user\nGATE FAIL\n",
  stderr: "gate: not merging\n",
};

async function catchRejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

let tmpDir: string;
beforeAll(() => { tmpDir = mkdtempSync(join(tmpdir(), "tstack-pipeline-core-")); });
afterAll(() => { rmSync(tmpDir, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------
// 1. Core End-to-End Pipeline & Real Gate Integration
// ---------------------------------------------------------------------------

describe("core end-to-end pipeline & real gate integration", () => {

  test("real skills/full-send/scripts/gate end-to-end: ShellGateRecorder writes all 5 receipts and real gate merge executes and merges with fake gh", async () => {
    const mergeSha = "e".repeat(40);
    await withPipelineScenario(
      tmpDir,
      "real-gate-e2e",
      {
        bareRemote: true,
        branch: "feat/real-gate-test",
        initialCommit: { file: "app.ts", content: "export const answer = 42;\n", message: "update answer" },
      },
      async (s) => {
        const gh = writeRealGateFakeGh({
          caseDir: s.caseDir,
          prNumber: 77,
          branch: "feat/real-gate-test",
          baseSha: s.baseSha,
          headSha: s.headSha,
          mergeSha,
        });
        s.fake.setOutputHandler(noContractOutputHandler({ baseSha: s.baseSha, headSha: s.headSha, keyReason: "simple constant edit" }));
        s.initRun({ requestBytes: Buffer.from("Update answer constant to 42.\n", "utf8") });

        const finalState = await s.run({
          ...realGateRunOverrides(gh.fakeGhPath),
          buildRunner: () => ({ headSha: s.headSha, branch: "feat/real-gate-test", baseBranch: "main" }),
        });

        expect(finalState.status).toBe("completed");
        expect(finalState.gateReceipts?.headSha).toBe(s.headSha);
        expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
        expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
        const db = gh.readDb() as { merged: boolean; mergeCalls: number };
        expect(db.merged).toBe(true);
        expect(db.mergeCalls).toBe(1);
      },
    );
  });

  test("real skills/full-send/scripts/gate end-to-end with required oracle-grade answer-key AND required checkpoints.json sweep", async () => {
    const mergeSha = "d".repeat(40);
    await withPipelineScenario(tmpDir, "real-gate-contract-and-sweep", { bareRemote: true }, async (s) => {
      writeFileSync(join(s.repoDir, "checkpoints.json"), JSON.stringify({ sweep_paths: ["app.ts"] }, null, 2) + "\n");
      writeFileSync(join(s.repoDir, "obsolete.ts"), "export const old = 1;\n");
      runGit(["add", "checkpoints.json", "obsolete.ts"], s.repoDir);
      runGit(["commit", "-m", "add checkpoints contract and obsolete file"], s.repoDir);
      const baseSha = runGit(["rev-parse", "HEAD"], s.repoDir);
      runGit(["push", "-u", "origin", "main"], s.repoDir);

      s.checkout("feat/contract-sweep-e2e");
      // Delete obsolete.ts alongside updating app.ts to verify deleted files are excluded from keytool --files.
      runGit(["rm", "-q", "obsolete.ts"], s.repoDir);
      writeFileSync(join(s.repoDir, "app.ts"), "export const answer = 42;\n");
      mkdirSync(join(s.repoDir, "scripts"), { recursive: true });
      writeFileSync(
        join(s.repoDir, "scripts", "grade_runner.mjs"),
        'import { readFileSync } from "node:fs";\nconst data = JSON.parse(readFileSync(0, "utf8"));\nconsole.log(JSON.stringify({ status: "ok", results: data.cases.map(() => ({ ok: true, value: 42 })) }));\n',
      );
      runGit(["add", "app.ts", "scripts/grade_runner.mjs"], s.repoDir);
      runGit(["commit", "-m", "implement contract with runner shim and remove obsolete"], s.repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], s.repoDir);

      const baseCheckoutDir = join(s.caseDir, "base-checkout");
      runGit(["clone", "-q", s.bareRemoteDir!, baseCheckoutDir], s.caseDir);
      runGit(["checkout", "-q", baseSha], baseCheckoutDir);
      const sweepDir = join(s.caseDir, "sweep-work");
      const resolvedSweepDir = writeSweepWorkFixture(sweepDir, baseCheckoutDir);

      const fakeAuditPath = join(s.caseDir, "fake-audit.py");
      writeExecutable(
        fakeAuditPath,
        `#!/usr/bin/env python3
import json, sys
expected = ["--handback", ${JSON.stringify(resolvedSweepDir)}, "--json"]
if sys.argv[1:] != expected:
    sys.stderr.write(f"unexpected audit args: got {sys.argv[1:]}, expected {expected}\\n")
    sys.exit(2)
print(json.dumps({"ok": True, "isolated": "NA", "isolated_na_reason": "nested", "checks": [{"status": "PASS", "name": "sweep", "detail": "all groups intended"}], "coverage_unaudited": []}))
`,
      );

      const keytoolCallsPath = join(s.caseDir, "keytool-calls.jsonl");
      const fakeKeytoolPath = join(s.caseDir, "fake-keytool.py");
      writeExecutable(
        fakeKeytoolPath,
        `#!/usr/bin/env python3
import hashlib, json, shlex, subprocess, sys
args = sys.argv[1:]
with open(${JSON.stringify(keytoolCallsPath)}, "a") as f: f.write(json.dumps(args) + "\\n")
if not args or args[0] != "oracle-grade":
    sys.stderr.write(f"expected oracle-grade, got {args}\\n"); sys.exit(2)
def flag(name):
    if name not in args: sys.stderr.write(f"missing {name}\\n"); sys.exit(2)
    return args[args.index(name) + 1]
if flag("--commit-sha") != ${JSON.stringify(headSha)}: sys.stderr.write("commit_sha mismatch\\n"); sys.exit(2)
if flag("--runner") != "node scripts/grade_runner.mjs" or "--inputs" in args or not flag("--input-gen").endswith("/oracles/input-gen-wrapper.py"): sys.stderr.write("runner/input-gen mismatch\\n"); sys.exit(2)
if flag("--require-rules") != "R-1,R-2": sys.stderr.write(f"require-rules mismatch: {flag('--require-rules')}\\n"); sys.exit(2)
if not flag("--oracle-a").endswith("/oracles/oracle_a.py") or not flag("--oracle-b").endswith("/oracles/oracle_b.py"): sys.stderr.write("oracle files not passed\\n"); sys.exit(2)
if "--receipt-out" in args:
    if "--files" not in args: sys.stderr.write("grading call omitted --files\\n"); sys.exit(2)
    fi = args.index("--files") + 1
    files = []
    while fi < len(args) and not args[fi].startswith("--"):
        files.append(args[fi]); fi += 1
    if files != ["app.ts", "scripts/grade_runner.mjs"]: sys.stderr.write(f"expected --files == ['app.ts', 'scripts/grade_runner.mjs'], got {files}\\n"); sys.exit(2)
attempt = int(flag("--attempt"))
seed = args[args.index("--seed") + 1] if "--seed" in args else "seed-contract-sweep"
gen_proc = subprocess.run([*shlex.split(flag("--input-gen")), "--seed", seed, "--attempt", str(attempt)], capture_output=True, text=True, check=True)
drawn = json.loads(gen_proc.stdout)
cases = drawn if isinstance(drawn, list) else drawn["cases"]
canon = lambda obj: json.dumps(obj, sort_keys=True, separators=(",", ":"))
inputs_sha = hashlib.sha256(canon(sorted([(c["layer"], c["rule"], canon(c["input"])) for c in cases])).encode()).hexdigest()
print(json.dumps({"accepted": True, "commit_sha": ${JSON.stringify(headSha)}, "draw_seed": seed, "inputs_sha256": inputs_sha, "failing_rules": [], "attempt": attempt, "canary_leaked": False}))
`,
      );

      const gh = writeRealGateFakeGh({
        caseDir: s.caseDir,
        prNumber: 88,
        branch: "feat/contract-sweep-e2e",
        baseSha,
        headSha,
        mergeSha,
      });

      const answerOraclePy =
        "import json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 42} for c in data['cases']]}))\n";
      const makeAnswerGenPy = (start: number) =>
        `import argparse, json\nap = argparse.ArgumentParser()\nap.add_argument('--seed', required=True)\nap.add_argument('--attempt', required=True)\nap.parse_args()\nprint(json.dumps({'cases': [{'layer': 'core', 'rule': 'R-1', 'input': {'k': ${start}}}, {'layer': 'core', 'rule': 'R-2', 'input': {'k': 0}}]}))\n`;

      s.fake.setOutputHandler((args) => {
        const title = String(args.title ?? "");
        const msg = String(args.message ?? "");
        if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
          if (msg.includes("Phase 4b: Executable Oracle")) {
            return {
              language: "python3",
              oracle_source: answerOraclePy,
              input_gen_source: makeAnswerGenPy(title.includes("key_writer_a") ? 1 : 2),
              reason: "phase 4b oracle & generator",
            };
          }
          return {
            status: "contract",
            oracle_command: null,
            rules: ["R-1", "R-2"],
            reason: "contract",
            grade_mode: "oracle-grade",
            entry_point: {
              kind: "function",
              name: "answer",
              signature: "answer(k: int) -> int",
              input_schema: "JSON object with integer k",
              output_schema: "integer 42",
            },
            base_runner: null,
            public_fixtures: [
              { layer: "core", rule: "R-1", input_json: '{"k": 3}' },
              { layer: "core", rule: "R-2", input_json: '{"k": 0}' },
            ],
          };
        }
        return approveReviewOut(baseSha, headSha);
      });

      const init = s.initRun({
        requestBytes: Buffer.from("Implement deterministic contract with checkpoints sweep.\n", "utf8"),
        baseSha,
        sweepConfig: { dir: sweepDir, newCmd: `sh -c 'printf "{\\"id\\":1,\\"out\\":42}\\n" > {out}'` },
      });

      const finalState = await s.run({
        ...realGateRunOverrides(gh.fakeGhPath, {
          TSTACK_ANSWER_KEY_TOOL: fakeKeytoolPath,
          TSTACK_CHECKPOINTS_AUDIT: fakeAuditPath,
        }),
        buildRunner: () => ({
          headSha,
          branch: "feat/contract-sweep-e2e",
          baseBranch: "main",
          gradeRunner: { runtime: "node", entry: "scripts/grade_runner.mjs", argv: ["scripts/grade_runner.mjs"] },
        }),
      });

      expect(finalState.status).toBe("completed");
      expect(finalState.grades.at(-1)?.status).toBe("passed");
      expect(finalState.sweeps.at(-1)?.status).toBe("passed");
      expect(finalState.gateReceipts?.receipts).toEqual(["proof", "answer-key", "sweep", "integrity", "review"]);
      expect(finalState.merge?.mergeCommitSha).toBe(mergeSha);
      const db = gh.readDb() as { merged: boolean; mergeCalls: number };
      expect(db.merged).toBe(true);
      expect(db.mergeCalls).toBe(1);

      const receiptsFile = join(s.repoDir, ".git", "tstack-gate", "feat__contract-sweep-e2e", "receipts.jsonl");
      const diskReceipts = readFileSync(receiptsFile, "utf8")
        .trim()
        .split(/\r?\n/u)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const akReceipt = diskReceipts.filter((r) => r.kind === "answer_key" && r.head === headSha).at(-1);
      expect(akReceipt).toBeDefined();
      expect(akReceipt?.grade_mode).toBe("oracle-grade");
      expect(akReceipt?.inputs_sha256).toBe("ece651022e982ce2deba26e23ce5d4ba06e8fb07f54c67efeffb9c051fec4440");
      expect(akReceipt?.rule_count).toBe(2);
      expect(akReceipt?.accepted).toBe(true);
      const sweepReceipt = diskReceipts.filter((r) => r.kind === "sweep" && r.head === headSha).at(-1);
      expect(sweepReceipt).toBeDefined();
      expect(sweepReceipt?.ok).toBe(true);
      expect(sweepReceipt?.dir).toBe(resolvedSweepDir);

      const ktCalls = readFileSync(keytoolCallsPath, "utf8")
        .trim()
        .split(/\r?\n/u)
        .map((line) => JSON.parse(line) as string[]);
      expect(ktCalls.length).toBe(2);
      const oraclesDir = join(s.stateDir, "runs", init.runId, "oracles");
      const expectedPythonCmd = (p: string): string =>
        /^[A-Za-z0-9_./:@%+=,-]+$/u.test(p) ? `python3 ${p}` : `python3 '${p.replaceAll("'", "'\"'\"'")}'`;
      for (const argv of ktCalls) {
        const flagValue = (name: string): string | undefined => {
          const idx = argv.indexOf(name);
          return idx === -1 ? undefined : argv[idx + 1];
        };
        expect(flagValue("--runner")).toBe("node scripts/grade_runner.mjs");
        expect(flagValue("--input-gen")).toBe(expectedPythonCmd(join(oraclesDir, "input-gen-wrapper.py")));
        expect(flagValue("--oracle-a")).toBe(expectedPythonCmd(join(oraclesDir, "oracle_a.py")));
        expect(flagValue("--oracle-b")).toBe(expectedPythonCmd(join(oraclesDir, "oracle_b.py")));
        expect(argv).not.toContain("--inputs");
      }
      const gradeCall = ktCalls.find((argv) => argv.includes("--receipt-out"));
      expect(gradeCall).toBeDefined();
      const filesIdx = gradeCall!.indexOf("--files");
      expect(filesIdx).toBeGreaterThan(-1);
      const filesEnd = gradeCall!.findIndex((arg, i) => i > filesIdx && arg.startsWith("--"));
      expect(filesEnd).toBeGreaterThan(filesIdx);
      expect(gradeCall!.slice(filesIdx + 1, filesEnd)).toEqual(["app.ts", "scripts/grade_runner.mjs"]);
    });
  });

  test("DL-2 legacy resume: a grade_fix_limit_reached resume that carried --grade-* overrides regrades the current head first; a plain limit extension dispatches the fix first", async () => {
    const { appendJournalEvent } = await import("./journal.ts");
    const oraclePy =
      "import json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': 42} for c in data['cases']]}))\n";
    const makeGenPy = (start: number) =>
      `import argparse, json\nap = argparse.ArgumentParser()\nap.add_argument('--seed', required=True)\nap.add_argument('--attempt', required=True)\nap.parse_args()\nprint(json.dumps({'cases': [{'layer': 'core', 'rule': 'R-01', 'input': {'k': ${start}}}]}))\n`;

    const runCase = async (label: string, legacyGradeOverride: boolean) =>
      withPipelineScenario(
        tmpDir,
        `dl2-legacy-resume-${label}`,
        {
          branch: `feat/dl2-${label}`,
          initialCommit: { file: "app.ts", content: "export const answer = 41; // draft\n", message: "build draft" },
          fakeT3: {
            outputHandler: (args) => {
              const title = String(args.title ?? "");
              const msg = String(args.message ?? "");
              if (title.includes("key_writer_a") || title.includes("key_writer_b")) {
                if (msg.includes("Phase 4b: Executable Oracle")) {
                  return {
                    language: "python3",
                    oracle_source: oraclePy,
                    input_gen_source: makeGenPy(title.includes("key_writer_a") ? 1 : 2),
                    reason: "phase 4b",
                  };
                }
                return {
                  status: "contract",
                  oracle_command: null,
                  rules: ["R-01"],
                  reason: "Deterministic output contract.",
                  grade_mode: "oracle-grade",
                  entry_point: {
                    kind: "function",
                    name: "answer",
                    signature: "answer(k: int) -> int",
                    input_schema: "JSON object with integer k",
                    output_schema: "integer 42",
                  },
                  base_runner: null,
                  public_fixtures: [{ layer: "core", rule: "R-01", input_json: '{"k": 3}' }],
                };
              }
              return { status: "ready" };
            },
          },
        },
        async (s) => {
          const events: string[] = [];
          const grader = new KeytoolGrader({
            keytoolPath: "/fake/keytool.py",
            runCommand: (cmd) => {
              events.push(`grade:${argValue(cmd, "--commit-sha")}`);
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  accepted: false,
                  commit_sha: argValue(cmd, "--commit-sha"),
                  inputs_sha256: "2".repeat(64),
                  failing_rules: ["R-01"],
                  canary_leaked: false,
                }),
                stderr: "",
              };
            },
          });
          const runOverrides = {
            grader,
            maxGradeFixRounds: 0,
            buildRunner: () => ({ headSha: s.headSha, branch: `feat/dl2-${label}`, baseBranch: "main" }),
            proofRunner: ({ headSha }: { readonly headSha: string }) => ({
              passed: true,
              commands: ["bun test"],
              summary: `Passed on ${headSha.slice(0, 12)}`,
            }),
            fixRunner: (ctx: { readonly stage: string }) => {
              events.push(`fix:${ctx.stage}`);
              throw new Error("stop after the first post-resume action");
            },
          };
          const init = s.initRun({ requestBytes: Buffer.from("Return 42 from app.ts answer export.\n", "utf8"), mode: "full" });
          const stopped = await s.run(runOverrides);
          expect(stopped.runStopped?.stopReason).toBe("grade_fix_limit_reached");
          expect(events).toEqual([`grade:${s.headSha}`]);

          appendJournalEvent(init.runPaths.journalPath, {
            runId: init.runId,
            type: "stop_resumed",
            stage: "grade",
            transitionId: `${init.runId}:resume:legacy-test`,
            payload: {
              stopSeq: stopped.runStopped!.stoppedSeq,
              stopReason: "grade_fix_limit_reached",
              extraRounds: 1,
              ...(legacyGradeOverride
                ? ({ gradeConfig: { runnerCommand: "python3 runner.py" } } as Record<string, unknown>)
                : {}),
            },
          });
          events.length = 0;
          await s.run(runOverrides);
          return { firstAction: events[0], buildSha: s.headSha };
        },
      );

    const legacy = await runCase("legacy-override", true);
    expect(legacy.firstAction).toBe(`grade:${legacy.buildSha}`);
    const plain = await runCase("plain-extension", false);
    expect(plain.firstAction).toBe("fix:grade");
  });
});

// ---------------------------------------------------------------------------
// 2. Stall Detection, Approval Backstop & wait_timeout Auto Re-Wait
// ---------------------------------------------------------------------------

describe("stall detection, approval backstop & wait_timeout auto re-wait", () => {

  test("Fix C (R-P1): full-mode wait_timeout automatically re-waits across key/build/review while still stopping immediately on stalled_on_approval and terminal status", async () => {
    const mergeSha = "c".repeat(40);
    const withFixCScenario = (name: string, fn: (s: PipelineScenario) => Promise<void>) =>
      withPipelineScenario(
        tmpDir,
        name,
        { branch: "feat/fixc-rewait", initialCommit: { file: "README.md", content: "updated docs\n", message: "docs update" }, mergeSha },
        async (s) => {
          s.fake.setOutputHandler(
            noContractOutputHandler({
              baseSha: s.baseSha,
              headSha: s.headSha,
              keyReason: "Docs-only edit.",
              buildOutput: () => ({ head_sha: s.headSha, branch: "feat/fixc-rewait", claims: ["Updated README"], grade_runner: null }),
            }),
          );
          await fn(s);
        },
      );

    // 1. Multiple consecutive wait_timeouts across key, default T3 build, and review -> auto re-wait, ZERO stops, merges cleanly.
    await withFixCScenario("fix-c-auto-rewait", async (s) => {
      const isKeyA = (t: string) => t.includes("key_writer_a") && !isSplitThreadTitle(t);
      for (const match of [isKeyA, (t: string) => t.startsWith("fullsend-build-"), (t: string) => t.includes("reviewer")]) {
        s.fake.injectFault("t3_thread_wait", { kind: "wait_timeout", remaining: 2, match: (_a, thread) => Boolean(thread && match(thread.title)) });
      }
      s.initRun({ requestBytes: Buffer.from("Update README wording.\n", "utf8") });
      const done = await s.run({ waitPollTimeoutMs: 20 });

      expect(done.status).toBe("completed");
      expect(done.merge?.mergeCommitSha).toBe(mergeSha);
      expect(done.runStopped).toBeUndefined();
      expect(done.stopResumptions).toEqual([]);

      const waitCalls = s.fake.calls.filter((c) => c.toolName === "t3_thread_wait");
      // 10 key/build/review waits plus one wait for each split proposal.
      expect(waitCalls).toHaveLength(12);
      const findThread = (pred: (title: string) => boolean) => {
        const found = s.fake.launchedThreads.find((t) => pred(t.title));
        if (!found) throw new Error("expected launched thread");
        return found;
      };
      const waitsFor = (tid: string) => waitCalls.filter((c) => c.args.threadId === tid).map((c) => c.args.runId);
      const splitThreadIds = new Set(s.fake.launchedThreads.filter((t) => isSplitThreadTitle(t.title)).map((t) => t.threadId));
      expect(waitCalls.filter((c) => !splitThreadIds.has(String(c.args.threadId)))).toHaveLength(10);
      const splitAThread = findThread((t) => isSplitThreadTitle(t) && t.includes("key_writer_a"));
      const splitBThread = findThread((t) => isSplitThreadTitle(t) && t.includes("key_writer_b"));
      expect(waitsFor(splitAThread.threadId)).toEqual([splitAThread.runId]);
      expect(waitsFor(splitBThread.threadId)).toEqual([splitBThread.runId]);
      const keyAThread = findThread(isKeyA);
      const keyBThread = findThread((t) => t.includes("key_writer_b") && !isSplitThreadTitle(t));
      const buildThread = findThread((t) => t.startsWith("fullsend-build-"));
      const reviewerThread = findThread((t) => t.includes("reviewer"));
      expect(waitsFor(keyAThread.threadId)).toEqual([keyAThread.runId, keyAThread.runId, keyAThread.runId]);
      expect(waitsFor(keyBThread.threadId)).toEqual([keyBThread.runId]);
      expect(waitsFor(buildThread.threadId)).toEqual([buildThread.runId, buildThread.runId, buildThread.runId]);
      expect(waitsFor(reviewerThread.threadId)).toEqual([reviewerThread.runId, reviewerThread.runId, reviewerThread.runId]);
      expect(s.fake.calls.filter((c) => c.toolName === "t3_thread_read" && c.args.view === "messages")).toHaveLength(6);
    });

    // 2. Two wait_timeouts followed by stalled_on_approval (status='running' + pendingRequestCount=2) -> stops & resumes cleanly.
    await withFixCScenario("fix-c-rewait-then-stall", async (s) => {
      s.initRun({ requestBytes: Buffer.from("Update README with approval stall after re-wait.\n", "utf8") });
      let injectedBuildFaults = false;
      const runOpts: Partial<PipelineOptions> = {
        waitPollTimeoutMs: 20,
        onCheckpoint: (pt) => {
          if (pt === "before_stage:build" && !injectedBuildFaults) {
            injectedBuildFaults = true;
            const isBuild = (_a: Record<string, unknown>, thread?: { title: string }) => Boolean(thread?.title.startsWith("fullsend-build-"));
            s.fake.injectFault("t3_thread_wait", { kind: "wait_timeout", remaining: 2, match: isBuild });
            s.fake.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 2, threadStatus: "running", match: isBuild });
          }
        },
      };
      const stopped = await s.run(runOpts);
      expect(stopped.status).toBe("stopped");
      expect(stopped.runStopped?.stage).toBe("build");
      expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
      expect(stopped.runStopped?.pendingRequestCount).toBe(2);
      expect(stopped.runStopped?.threadStatus).toBe("running");
      const stallWaits = s.fake.calls.filter((c) => c.toolName === "t3_thread_wait");
      // 2 split proposals + 2 key writers + 3 build waits.
      expect(stallWaits).toHaveLength(7);
      const splitThreads = s.fake.launchedThreads.filter((t) => isSplitThreadTitle(t.title));
      const splitThreadIds = new Set(splitThreads.map((t) => t.threadId));
      expect(stallWaits.filter((c) => !splitThreadIds.has(String(c.args.threadId)))).toHaveLength(5);
      for (const writer of ["key_writer_a", "key_writer_b"]) {
        const thread = splitThreads.find((t) => t.title.includes(writer));
        expect(thread).toBeDefined();
        expect(stallWaits.filter((c) => c.args.threadId === thread?.threadId).map((c) => c.args.runId)).toEqual([thread?.runId]);
      }

      s.fake.setThreadState(stopped.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });
      const resumed = await s.run(runOpts);
      expect(resumed.status).toBe("completed");
      expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
    });

    // 3. Settled terminal failure from T3 after a timed-out poll exits cleanly with T3's terminal status.
    const calls: string[] = [];
    let waits = 0;
    const res = await waitWithStallDetection(
      {
        async callTool(name) {
          calls.push(name);
          if (name === "t3_thread_wait") {
            waits += 1;
            return waits === 1
              ? { timedOut: true, runId: "run-term", status: "running", output: null }
              : { timedOut: false, runId: "run-term", status: "failed", output: null };
          }
          return { thread: { status: "running", latestRunId: "run-term", activeRunId: "run-term", pendingRequestCount: 0 }, recentRuns: [{ runId: "run-term", ordinal: 1, status: "running" }] };
        },
      },
      { threadId: "t-terminal", runId: "run-term", pollCapMs: 10, pollBackoffMs: 0 },
    );
    expect(res).toEqual({ timedOut: false, runId: "run-term", status: "failed", output: null });
    expect(calls).toEqual(["t3_thread_wait", "t3_thread_read", "t3_thread_wait"]);
  });

  test("Batch PR 2 (Group 2 / R-P10): full-mode builder launches with runtimeMode full-access, and stalled_on_approval backstop journals pending request details on run_stopped", async () => {
    await withPipelineScenario(
      tmpDir,
      "batch2-rp10-full-access",
      { branch: "feat/rp10-full-access", initialCommit: { file: "app.ts", content: "export const v = 42;\n", message: "build" }, mergeSha: "f".repeat(40) },
      async (s) => {
        s.fake.setOutputHandler(
          noContractOutputHandler({
            baseSha: s.baseSha,
            headSha: s.headSha,
            buildOutput: () => ({ head_sha: s.headSha, branch: "feat/rp10-full-access", claims: ["Updated v"], grade_runner: null }),
          }),
        );
        const init = s.initRun({ requestBytes: Buffer.from("Set v to 42.\n", "utf8") });
        // Waits 1-4 (both split proposals, both key writers) pass; the build's wait stalls.
        s.fake.injectFault("t3_thread_wait", { kind: "on_call", remaining: 4, handler: () => undefined });
        s.fake.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1, threadStatus: "waiting", remaining: 1 });

        const stopped = await s.run({ sweepRunner: undefined });
        const buildLaunchCall = s.fake.calls.find((c) => c.toolName === "t3_thread_launch" && String(c.args.title ?? "").includes("fullsend-build-"));
        expect(buildLaunchCall).toBeDefined();
        expect(buildLaunchCall!.args.runtimeMode).toBe("full-access");
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
        expect(stopped.runStopped?.pendingRequestCount).toBe(1);

        // 3a. Immediate waiting response + t3_pending_request list/read + activity filtering & deduplication.
        const caughtImmediate = await catchRejection(() =>
          waitWithStallDetection(
            {
              async callTool(name, args) {
                if (name === "t3_thread_wait") return { threadId: "t-imm", runId: "r-imm", status: "waiting", pendingRequestCount: 2, timedOut: false };
                if (name === "t3_pending_request" && args?.action === "list") return { requestIds: ["req-q1", "req-q2"] };
                if (name === "t3_pending_request" && args?.action === "read" && (args?.requestId === "req-q1" || args?.requestId === "req-q2")) {
                  return { requestId: args.requestId, questions: [{ header: "Confirm flag", question: "Proceed with flag?" }] };
                }
                if (name === "t3_thread_read" && args?.view === "activity") {
                  return {
                    items: [
                      ...Array.from({ length: 5 }, (_, idx) => ({ itemId: `done-appr-${idx}`, runId: "r-imm", type: "approval_request", status: "completed", title: `Old approval ${idx}`, command: "echo old" })),
                      { itemId: "interrupted-appr", runId: "r-imm", type: "approval_request", status: "interrupted", title: "Interrupted approval", command: "echo stale" },
                      { itemId: "other-run-appr", runId: "r-other", type: "approval_request", status: "pending", title: "Other run approval", command: "echo other" },
                      { itemId: "timeline-q1", runId: "r-imm", type: "user_input_request", status: "pending", text: JSON.stringify([{ header: "Confirm flag", question: "Proceed with flag?" }], null, 2) },
                      { itemId: "appr-1", runId: "r-imm", type: "approval_request", status: "pending", title: "Command approval", command: "bun test --timeout 30000" },
                    ],
                  };
                }
                return {};
              },
            },
            { threadId: "t-imm", runId: "r-imm", stage: "build" },
          ),
        );
        expect(caughtImmediate).toBeInstanceOf(ThreadStalledError);
        const stallErr = caughtImmediate as ThreadStalledError;
        expect(stallErr.stopReason).toBe("stalled_on_approval");
        expect(stallErr.pendingRequestCount).toBe(2);
        expect(stallErr.pendingRequests).toEqual([
          { id: "req-q1", kind: "question", title: "Confirm flag", detail: "Proceed with flag?" },
          { id: "req-q2", kind: "question", title: "Confirm flag", detail: "Proceed with flag?" },
          { id: "appr-1", kind: "approval", title: "Command approval", detail: "bun test --timeout 30000" },
        ]);
        expect(stallErr.question).toContain("Command approval");
        expect(stallErr.question).toContain("bun test --timeout 30000");

        // 3b. Hanging detail RPC MUST NOT hang a confirmed immediate stalled_on_approval stop.
        const hangStart = Date.now();
        const caughtBounded = await catchRejection(() =>
          waitWithStallDetection(
            {
              async callTool(name) {
                if (name === "t3_thread_wait") return { threadId: "t-hang", runId: "r-hang", status: "waiting", pendingRequestCount: 1, timedOut: false };
                return new Promise<Record<string, unknown>>(() => {});
              },
            },
            { threadId: "t-hang", runId: "r-hang", timeoutMs: 80, stage: "build" },
          ),
        );
        expect(Date.now() - hangStart).toBeLessThan(1_000);
        expect(caughtBounded).toBeInstanceOf(ThreadStalledError);
        expect((caughtBounded as ThreadStalledError).stopReason).toBe("stalled_on_approval");
        expect((caughtBounded as ThreadStalledError).pendingRequestCount).toBe(1);

        // 3c. Timed-out wait with pendingRequestCount > 0 stops immediately even when follow-up reads hang.
        const tpStart = Date.now();
        const caughtTimedPending = await catchRejection(() =>
          waitWithStallDetection(
            {
              async callTool(name) {
                if (name === "t3_thread_wait") return { threadId: "t-tp", runId: "r-tp", status: "running", pendingRequestCount: 2, timedOut: true };
                return new Promise<Record<string, unknown>>(() => {});
              },
            },
            { threadId: "t-tp", runId: "r-tp", timeoutMs: 80, pollCapMs: 20, wallTimeoutMs: 60, stage: "build" },
          ),
        );
        expect(Date.now() - tpStart).toBeLessThan(1_000);
        expect(caughtTimedPending).toBeInstanceOf(ThreadStalledError);
        expect((caughtTimedPending as ThreadStalledError).stopReason).toBe("stalled_on_approval");
        expect((caughtTimedPending as ThreadStalledError).pendingRequestCount).toBe(2);

        // 4. Journal replay + markdown report preserve pendingRequests on run_stopped, then resume completes.
        const buildThread = s.fake.launchedThreads.find((t) => t.title.includes("fullsend-build-"))!;
        buildThread.activityItems.push({
          position: buildThread.activityItems.length, visibility: "local", sourceThreadId: buildThread.threadId,
          itemId: "appr-live-1", runId: buildThread.runId, messageId: null, createdBy: "system", creationSource: "server",
          type: "approval_request", status: "pending", title: "Shell approval", text: "bun -e check", updatedAt: new Date().toISOString(),
        });
        s.fake.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1, threadStatus: "waiting", remaining: 1 });
        const stoppedWithDetails = await s.run({ sweepRunner: undefined });
        expect(stoppedWithDetails.status).toBe("stopped");
        expect(stoppedWithDetails.runStopped?.stopReason).toBe("stalled_on_approval");
        expect(stoppedWithDetails.runStopped?.pendingRequests).toEqual([
          { id: "appr-live-1", kind: "approval", title: "Shell approval", detail: "bun -e check" },
        ]);
        const reportMd = formatRunReportMarkdown(buildRunReport(init.runId, s.stateDir));
        expect(reportMd).toContain("Pending Request Detail");
        expect(reportMd).toContain("Shell approval");
        expect(reportMd).toContain("bun -e check");

        s.fake.setThreadState(buildThread.threadId, { pendingRequestCount: 0, status: "completed" });
        const resumed = await s.run({ sweepRunner: undefined });
        expect(resumed.status).toBe("completed");
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Token Expiry, Error Backstop & Crash-Resume Idempotency
// ---------------------------------------------------------------------------

describe("token expiry, error backstop & crash-resume idempotency", () => {

  test("Round 2 regressions: stalled replacement-SHA review resumes on B, issue recovery avoids duplicates, CI failure crash recovers without double-count, unrelated open PR blocks push, and approval_required stops cleanly", async () => {
    const mergeSha = "c".repeat(40);
    await withPipelineScenario(
      tmpDir,
      "round2-regressions",
      { branch: "feat/r2-reg", initialCommit: { file: "app.ts", content: "export const v = 1;\n", message: "commit A" }, fakeT3: { requireRegisteredProject: false } },
      async (s) => {
        const shaA = s.headSha;
        const shaB = s.commit("app.ts", "export const v = 2;\n", "commit B");
        const makeTwoShaReviewHandler = (counter: { n: number }) => (args: Record<string, unknown>) => {
          const title = String(args.title ?? "");
          if (title.includes("key_writer_a") || title.includes("key_writer_b")) return noContractKeyOut("no contract");
          counter.n += 1;
          return approveReviewOut(s.baseSha, counter.n === 1 ? shaA : shaB);
        };
        const makeFailAThenGreenB = (onPollA: () => void) => ({ headSha }: { headSha: string }) => {
          if (headSha === shaA) { onPollA(); return ciSnapshot(shaA, "failed", "ci"); }
          return ciSnapshot(shaB, "green", "ci");
        };

        // 1-3: Flaky issue verify + stalled replacement-SHA review on B + approval_required stop & resume.
        let issueCreateCount = 0;
        let failFirstVerify = true;
        const makeIssue = (repo: string, number: number, bodySha256: string) => ({ number, url: `https://github.com/${repo}/issues/${number}`, createdAt: "2026-12-03T18:00:00Z", repo, bodySha256 });
        const flakyIssueFiler: IssueFiler = {
          async fileRequestIssue(input) {
            const created = await this.createRequestIssue!(input);
            return this.verifyRequestIssue!({ repo: input.repo, number: created.number, requestBytes: input.requestBytes, requestSha256: input.requestSha256 });
          },
          async createRequestIssue(input) { issueCreateCount += 1; return makeIssue(input.repo, 101, input.requestSha256); },
          async verifyRequestIssue(input) {
            if (failFirstVerify) { failFirstVerify = false; throw new Error("Transient GitHub 502 verifying issue"); }
            return makeIssue(input.repo, input.number, input.requestSha256);
          },
        };

        const reviewerCounter = { n: 0 };
        let stallSecondReviewOnce = true;
        s.fake.setOutputHandler(makeTwoShaReviewHandler(reviewerCounter));
        let ciPollsOnA = 0;
        s.prClient.checkResponder = makeFailAThenGreenB(() => { ciPollsOnA += 1; });

        let blockApprovalOnce = true;
        const gateMergeRunner = new GateMergeRunner({
          prClient: s.prClient,
          execCmd: () => {
            if (blockApprovalOnce) { blockApprovalOnce = false; return APPROVAL_BLOCKED_OUT; }
            s.prClient.pr = { ...s.prClient.pr!, state: "MERGED", mergeCommitSha: mergeSha };
            return { exitCode: 0, stdout: "gate: merge requested\n", stderr: "" };
          },
        });
        const pushedShas: string[] = [];
        const init = s.initRun({ requestBytes: Buffer.from("Round 2 regressions test.\n", "utf8") });
        const sharedOpts: Partial<PipelineOptions> = {
          issueFiler: flakyIssueFiler,
          mergeRunner: gateMergeRunner,
          pushBranch: ({ headSha }) => { pushedShas.push(headSha); },
          buildRunner: () => ({ headSha: shaA, branch: "feat/r2-reg", baseBranch: "main" }),
          fixRunner: () => ({ headSha: shaB, claims: ["Fixed CI on B"] }),
          proofRunner: undefined,
          sweepRunner: undefined,
          maxCiFixRounds: 1,
        };

        // Step 1: Transient issue verify failure stops resumably (never run_failed) and resume does NOT re-create issue.
        const issueErrStopped = await s.run(sharedOpts);
        expect(issueErrStopped.status).toBe("stopped");
        expect(issueErrStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
        expect(issueErrStopped.runStopped?.stage).toBe("issue");
        expect(issueErrStopped.runStopped?.error).toBe("Transient GitHub 502 verifying issue");
        expect(hasRunFailedEntry(init.runPaths.journalPath)).toBe(false);
        expect(issueCreateCount).toBe(1);

        // Step 2: Resume -> fails CI on A -> fixes to B -> stalls during round 2 review on B.
        let injectedStall = false;
        const stalledOnB = await s.run({
          ...sharedOpts,
          onCheckpoint: (cp) => {
            if (cp === "after_stage:pr" && !injectedStall && stallSecondReviewOnce) {
              injectedStall = true;
              stallSecondReviewOnce = false;
              s.fake.injectFault("t3_thread_wait", { kind: "stalled_on_approval", pendingRequestCount: 1 });
            }
          },
        });
        expect(issueCreateCount).toBe(1);
        expect(stalledOnB.status).toBe("stopped");
        expect(stalledOnB.runStopped?.stage).toBe("review");
        expect(stalledOnB.runStopped?.stopReason).toBe("stalled_on_approval");
        expect(pushedShas).toEqual([shaA]);

        s.fake.setThreadState(stalledOnB.runStopped!.threadId!, { status: "completed", pendingRequestCount: 0 });
        const stoppedOnApproval = await s.run(sharedOpts);
        expect(stoppedOnApproval.status).toBe("stopped");
        expect(stoppedOnApproval.runStopped?.stopReason).toBe("approval_required");
        expect(stoppedOnApproval.reviewLoop?.approved?.headSha).toBe(shaB);
        expect(pushedShas).toEqual([shaA, shaB]);

        // Step 3: Resume after GitHub approval completes cleanly.
        const done = await s.run(sharedOpts);
        expect(done.status).toBe("completed");
        expect(done.runStopped).toBeUndefined();
        expect(done.merge?.mergeCommitSha).toBe(mergeSha);
        expect(reviewerCounter.n).toBe(2);
        expect(ciPollsOnA).toBe(1);

        // Step 3b: Crash after ci_check_recorded (before pending_fix_started) recovers without re-polling or double-counting.
        const ciCrashStateDir = join(s.caseDir, "state-ci-crash");
        const ciCrashPrClient = new FakePrClient();
        let crashPollsOnA = 0;
        ciCrashPrClient.checkResponder = makeFailAThenGreenB(() => { crashPollsOnA += 1; });
        let failFixDispatchOnce = true;
        const crashFakeT3 = startFakeT3Server({ outputHandler: makeTwoShaReviewHandler({ n: 0 }) });
        try {
          const ciCrashInit = s.initRun({ requestBytes: Buffer.from("CI failure crash recovery.\n", "utf8"), projectId: "proj-ci-crash", stateDir: ciCrashStateDir, mcpUrl: crashFakeT3.mcpUrl });
          const crashOpts: Partial<PipelineOptions> = {
            stateDir: ciCrashStateDir, mcpUrl: crashFakeT3.mcpUrl, token: crashFakeT3.token, issueFiler: new InMemoryIssueFiler(),
            prClient: ciCrashPrClient, mergeRunner: makeFakeMergeRunner(ciCrashPrClient, mergeSha),
            buildRunner: () => ({ headSha: shaA, branch: "feat/r2-reg", baseBranch: "main" }),
            fixRunner: () => {
              if (failFixDispatchOnce) { failFixDispatchOnce = false; throw new Error("Simulated crash right after ci_check_recorded"); }
              return { headSha: shaB, claims: ["Fixed CI on B"] };
            },
            proofRunner: undefined, sweepRunner: undefined, maxCiFixRounds: 1,
          };
          const fixErrStopped = await s.run(crashOpts, ciCrashInit.runId);
          expect(fixErrStopped.status).toBe("stopped");
          expect(fixErrStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
          expect(fixErrStopped.runStopped?.error).toBe("Simulated crash right after ci_check_recorded");
          expect(hasRunFailedEntry(ciCrashInit.runPaths.journalPath)).toBe(false);

          const rawLines = readFileSync(ciCrashInit.runPaths.journalPath, "utf8").trim().split(/\r?\n/u);
          const ciIdx = rawLines.findIndex((l) => JSON.parse(l).type === "ci_check_recorded");
          expect(ciIdx).toBeGreaterThan(-1);
          writeFileSync(ciCrashInit.runPaths.journalPath, `${rawLines.slice(0, ciIdx + 1).join("\n")}\n`);
          expect(replayJournal(ciCrashInit.runPaths.journalPath).state.pendingFix).toBeUndefined();
          expect(crashPollsOnA).toBe(1);
          const recovered = await s.run(crashOpts, ciCrashInit.runId);
          expect(recovered.status).toBe("completed");
          expect(crashPollsOnA).toBe(1);
        } finally {
          crashFakeT3.stop();
        }

        // Step 4: Pre-push check refuses unrelated PR, retargeted PR (with run marker), and incomplete metadata.
        const unrelatedStateDir = join(s.caseDir, "state-unrelated-pr");
        const unrelatedInit = s.initRun({ requestBytes: Buffer.from("Unrelated PR guard.\n", "utf8"), projectId: "proj-unrelated", stateDir: unrelatedStateDir });
        let unrelatedPushed = false;
        const runWithOpenPr = (openPr: PullRequestInfo) =>
          s.run(
            {
              stateDir: unrelatedStateDir,
              issueFiler: new InMemoryIssueFiler(),
              prClient: {
                listOpenPrsForBranch: async () => [openPr],
                findExistingPr: async () => null,
                createPr: s.prClient.createPr.bind(s.prClient),
                updatePr: s.prClient.updatePr.bind(s.prClient),
                getPr: s.prClient.getPr.bind(s.prClient),
                getCheckRuns: s.prClient.getCheckRuns.bind(s.prClient),
              },
              pushBranch: () => { unrelatedPushed = true; },
              buildRunner: () => ({ headSha: shaB, branch: "feat/r2-reg", baseBranch: "main" }),
              proofRunner: undefined,
              sweepRunner: undefined,
            },
            unrelatedInit.runId,
          );

        const basePrMeta = { state: "OPEN" as const, headSha: shaA, headRefName: "feat/r2-reg", headRepoOwner: "BrettHamlin", headRepoName: "tstack" };
        // 4a. Unrelated open PR (missing marker)
        const unrelatedStopped = await runWithOpenPr({ ...basePrMeta, number: 999, url: "https://github.com/BrettHamlin/tstack/pull/999", baseRefName: "main", body: "Unrelated manual PR with no run marker" });
        expect(unrelatedStopped.status).toBe("stopped");
        expect(unrelatedStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
        expect(unrelatedStopped.runStopped?.error).toBe(
          `Refusing to push branch 'feat/r2-reg': open PR #999 (https://github.com/BrettHamlin/tstack/pull/999) on BrettHamlin/tstack:feat/r2-reg does not match expected base 'main' and run marker '${runIdPrMarker(unrelatedInit.runId)}'.`,
        );
        expect(hasRunFailedEntry(unrelatedInit.runPaths.journalPath)).toBe(false);
        expect(unrelatedPushed).toBe(false);

        // 4b. Retargeted PR (has run marker, wrong baseRefName)
        const retargetedStopped = await runWithOpenPr({ ...basePrMeta, number: 998, url: "https://github.com/BrettHamlin/tstack/pull/998", baseRefName: "release", body: runIdPrMarker(unrelatedInit.runId) });
        expect(retargetedStopped.status).toBe("stopped");
        expect(retargetedStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
        expect(retargetedStopped.runStopped?.error).toBe(
          `Refusing to push branch 'feat/r2-reg': open PR #998 (https://github.com/BrettHamlin/tstack/pull/998) on BrettHamlin/tstack:feat/r2-reg does not match expected base 'main' and run marker '${runIdPrMarker(unrelatedInit.runId)}'.`,
        );
        expect(hasRunFailedEntry(unrelatedInit.runPaths.journalPath)).toBe(false);
        expect(unrelatedPushed).toBe(false);

        // 4c. Incomplete PR metadata
        const incompleteStopped = await runWithOpenPr({ number: 997, url: "https://github.com/BrettHamlin/tstack/pull/997", state: "OPEN", headSha: shaA });
        expect(incompleteStopped.status).toBe("stopped");
        expect(incompleteStopped.runStopped?.stopReason).toBe("unclassified_stage_error");
        expect(incompleteStopped.runStopped?.error).toBe(
          `Refusing to push branch 'feat/r2-reg': open PR #997 (https://github.com/BrettHamlin/tstack/pull/997) returned incomplete identity metadata.`,
        );
        expect(hasRunFailedEntry(unrelatedInit.runPaths.journalPath)).toBe(false);
        expect(unrelatedPushed).toBe(false);

        // Step 5: Rename out of a covered sweep_paths directory STILL triggers required sweep.
        const renameRepo = join(s.caseDir, "rename-sweep-repo");
        initGitRepo(renameRepo);
        mkdirSync(join(renameRepo, "covered"), { recursive: true });
        writeFileSync(join(renameRepo, "checkpoints.json"), JSON.stringify({ sweep_paths: ["covered/"] }) + "\n");
        writeFileSync(join(renameRepo, "covered", "mod.ts"), "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n");
        runGit(["add", "checkpoints.json", "covered/mod.ts"], renameRepo);
        runGit(["commit", "-m", "add covered file"], renameRepo);
        const renameBaseSha = runGit(["rev-parse", "HEAD"], renameRepo);
        runGit(["checkout", "-b", "feat/rename-out"], renameRepo);
        mkdirSync(join(renameRepo, "other"), { recursive: true });
        runGit(["mv", "covered/mod.ts", "other/mod.ts"], renameRepo);
        runGit(["commit", "-m", "move file out of covered dir"], renameRepo);
        const renameHeadSha = runGit(["rev-parse", "HEAD"], renameRepo);
        const renameStateDir = join(s.caseDir, "state-rename");
        const renameInit = s.initRun({ requestBytes: Buffer.from("Move mod.ts out of covered/.\n", "utf8"), repoRoot: renameRepo, baseSha: renameBaseSha, projectId: "proj-rename", stateDir: renameStateDir });
        const renameRes = await s.run(
          { stateDir: renameStateDir, issueFiler: new InMemoryIssueFiler(), buildRunner: () => ({ headSha: renameHeadSha, branch: "feat/rename-out", baseBranch: "main" }), proofRunner: undefined, sweepRunner: undefined },
          renameInit.runId,
        );
        expect(renameRes.status).toBe("stopped");
        expect(renameRes.runStopped?.stopReason).toBe("sweep_adapter_required");

        // Step 6: External merge after approval_required refusal records externalMerge=true (never gate merge).
        const extStateDir = join(s.caseDir, "state-ext-after-refusal");
        const extInit = s.initRun({ requestBytes: Buffer.from("External merge after refusal.\n", "utf8"), projectId: "proj-ext-refusal", stateDir: extStateDir });
        const extPrClient = new FakePrClient();
        const extOpts: Partial<PipelineOptions> = {
          stateDir: extStateDir, issueFiler: new InMemoryIssueFiler(), prClient: extPrClient,
          mergeRunner: new GateMergeRunner({ prClient: extPrClient, execCmd: () => APPROVAL_BLOCKED_OUT }),
          buildRunner: () => ({ headSha: shaB, branch: "feat/r2-reg", baseBranch: "main" }), proofRunner: undefined, sweepRunner: undefined,
        };
        const extStopped = await s.run(extOpts, extInit.runId);
        expect(extStopped.status).toBe("stopped");
        expect(extStopped.runStopped?.stopReason).toBe("approval_required");

        extPrClient.pr = { ...extPrClient.pr!, state: "MERGED", mergeCommitSha: mergeSha };
        const extResumed = await s.run(extOpts, extInit.runId);
        expect(extResumed.status).toBe("completed");
        expect(extResumed.merge?.externalMerge).toBe(true);
        expect(extResumed.merge?.method).toBe("external");
      },
    );
  });

  test("Fix I (Item 1 backstop): unclassified stage error preserves full >5KB log without truncation, never journals run_failed, and resumes cleanly", async () => {
    const mergeSha = "c".repeat(40);
    const hugeErrorMsg = `Unexpected stage crash: ${"X".repeat(5_500)} :: END_OF_6000_CHAR_UNTRUNCATED_DIAGNOSTIC_TAIL_987654321`;
    let failProofOnce = true;

    await withPipelineScenario(
      tmpDir,
      "fix-i-unclassified-backstop",
      {
        branch: "feat/fix-i-backstop",
        initialCommit: { file: "README.md", content: "backstop update\n", message: "backstop update" },
        mergeSha,
      },
      async (s) => {
        s.fake.setOutputHandler(noContractOutputHandler({ baseSha: s.baseSha, headSha: s.headSha, keyReason: "Docs only." }));
        const init = s.initRun({ requestBytes: Buffer.from("Update README prose.\n", "utf8") });
        const commonOpts: Partial<PipelineOptions> = {
          buildRunner: () => ({ headSha: s.headSha, branch: "feat/fix-i-backstop", baseBranch: "main" }),
          proofRunner: () => {
            if (failProofOnce) {
              failProofOnce = false;
              throw new Error(hugeErrorMsg);
            }
            return { passed: true, commands: ["ok"], summary: "proof ok" };
          },
          sweepRunner: undefined,
        };

        const stopped = await s.run(commonOpts);
        expect(stopped.status).toBe("stopped");
        expect(stopped.runStopped?.stopReason).toBe("unclassified_stage_error");
        expect(stopped.runStopped?.stage).toBe("proof");
        expect(stopped.runStopped?.error).toBe(hugeErrorMsg);
        expect(stopped.runStopped?.error?.length).toBeGreaterThan(5_500);
        expect(stopped.runStopped?.logPath).toBeTruthy();
        expect(existsSync(stopped.runStopped!.logPath!)).toBe(true);
        const logContent = readFileSync(stopped.runStopped!.logPath!, "utf8");
        expect(logContent).toContain(`--- message ---\n${hugeErrorMsg}\n`);
        expect(logContent).toContain("stage: proof");
        expect(hasRunFailedEntry(init.runPaths.journalPath)).toBe(false);

        const resumed = await s.run(commonOpts);
        expect(resumed.status).toBe("completed");
        expect(resumed.merge?.mergeCommitSha).toBe(mergeSha);
        expect(resumed.stopResumptions.map((r) => r.stopReason)).toEqual(["unclassified_stage_error"]);
        expect(hasRunFailedEntry(init.runPaths.journalPath)).toBe(false);
      },
    );
  });

  test("Fix I R2 (Sol F8 & F9): McpClient preserves full >4KB HTTP error body and tampered key_stage_decided in crash window hard-refuses with PipelineInvariantError", async () => {
    // 1. Sol F8: MCP HTTP error body > 4 KB is preserved verbatim without 300-char truncation.
    const hugeHttpBody = `${"E".repeat(4_200)}::MCP_4KB_HTTP_ERROR_TAIL_SENTINEL_XYZ`;
    const errClient = new McpClient({
      mcpUrl: "http://127.0.0.1:1/mcp",
      token: "tok",
      fetchImpl: (async () => new Response(hugeHttpBody, { status: 500 })) as unknown as typeof fetch,
    });
    const mcpErr = await catchRejection(() => errClient.initialize());
    expect(mcpErr).toBeInstanceOf(Error);
    expect((mcpErr as Error).message).toBe(`MCP HTTP 500 on initialize: ${hugeHttpBody}`);

    // 2. Sol F9: Tampered key_stage_decided BEFORE transition_completed(key) hard-refuses via PipelineInvariantError.
    await withPipelineScenario(tmpDir, "fix-i-tampered-key-window", { fakeT3: { outputHandler: () => noContractKeyOut("docs") } }, async (s) => {
      const init = s.initRun({ requestBytes: Buffer.from("Docs only.\n", "utf8") });
      await expect(
        s.run({ onCheckpoint: (cp) => { if (cp === "after_stage:key") throw new Error("Simulated crash before key completion"); } }),
      ).rejects.toThrow("Simulated crash before key completion");

      const tampered = readFileSync(init.runPaths.journalPath, "utf8")
        .trim()
        .split("\n")
        .filter((line) => { const e = JSON.parse(line) as { type: string; stage: string }; return !(e.type === "transition_completed" && e.stage === "key"); })
        .map((line) => {
          const e = JSON.parse(line) as { type: string; payload: Record<string, unknown> };
          if (e.type === "key_stage_decided") e.payload.decision = "contract_required";
          return JSON.stringify(e);
        });
      writeFileSync(init.runPaths.journalPath, `${tampered.join("\n")}\n`, "utf8");

      const invariantErr = await catchRejection(() => s.run());
      expect(invariantErr).toBeInstanceOf(PipelineInvariantError);
      expect((invariantErr as Error).message).toContain("disagrees with writer statuses");
      expect(replayJournal(init.runPaths.journalPath).state.runStopped).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Lockfile Snapshot Integrity
// ---------------------------------------------------------------------------

describe("lock.json snapshot integrity", () => {
  test("Batch PR 3 (R-P13): preflight snapshots lock.json into <runDir>/lock.json so target-repo lock edits never break resume while snapshot tamper/deletion fails closed", async () => {
    await withPipelineScenario(tmpDir, "batch3-rp13-lock-snapshot", { branch: "feat/batch3-rp13" }, async (s) => {
      const repoLockRel = "skills/full-send/driver/lock.json";
      const repoLockAbs = join(s.repoDir, repoLockRel);
      const originalLockBytes = readFileSync(defaultLockPath());
      mkdirSync(join(s.repoDir, "skills/full-send/driver"), { recursive: true });
      writeFileSync(repoLockAbs, originalLockBytes);
      runGit(["add", repoLockRel], s.repoDir);
      runGit(["commit", "-m", "add lock"], s.repoDir);
      const baseWithLockSha = runGit(["rev-parse", "HEAD"], s.repoDir);
      s.fake.setOutputHandler(noContractOutputHandler({ baseSha: baseWithLockSha, headSha: () => runGit(["rev-parse", "HEAD"], s.repoDir), keyReason: "Docs." }));

      const init = s.initRun({ requestBytes: Buffer.from("Modify target repo lock.json safely.\n", "utf8"), baseSha: baseWithLockSha, lockPath: repoLockAbs });
      await expect(
        s.run({ onCheckpoint: (pt) => { if (pt === "after_stage:preflight") throw new Error("simulated crash after preflight"); } }),
      ).rejects.toThrow("simulated crash after preflight");

      expect(existsSync(init.runPaths.lockSnapshotPath)).toBe(true);
      expect(getFileModeOctal(init.runPaths.lockSnapshotPath)).toBe(0o600);
      expect(readFileSync(init.runPaths.lockSnapshotPath).equals(originalLockBytes)).toBe(true);

      const mutatedLockObj = JSON.parse(originalLockBytes.toString("utf8")) as { roles: Record<string, { timeoutMs: number }> };
      mutatedLockObj.roles.builder!.timeoutMs = 999_999;
      const mutatedBytes = Buffer.from(`${JSON.stringify(mutatedLockObj, null, 2)}\n`, "utf8");
      const headSha = s.commit(repoLockRel, mutatedBytes.toString("utf8"), "edit repo lock.json");

      const baseBuildOpts: Partial<PipelineOptions> = {
        buildRunner: () => ({ headSha, branch: "feat/batch3-rp13", baseBranch: "main" }),
        proofRunner: passingProofRunner(),
        gateRecorder: ALL_RECEIPTS_RECORDER,
        integrityScanner: cleanIntegrityScanner(),
        sweepRunner: undefined,
      };
      const initSub = (suffix: string, req: string, lockPath = defaultLockPath()) => {
        const stateDir = join(s.caseDir, `state-${suffix}`);
        return { stateDir, init: s.initRun({ requestBytes: Buffer.from(req, "utf8"), baseSha: baseWithLockSha, projectId: `proj-rp13-${suffix}`, lockPath, stateDir }) };
      };

      // 1) Tampering with <runDir>/lock.json fails closed with digest mismatch and zero thread launches.
      writeFileSync(init.runPaths.lockSnapshotPath, mutatedBytes);
      await expect(s.run()).rejects.toThrow(/Lock file digest changed since preflight/u);
      expect(s.fake.launchedThreads.length).toBe(0);

      // 2) Deleting <runDir>/lock.json fails closed with zero thread launches and zero merges.
      rmSync(init.runPaths.lockSnapshotPath, { force: true });
      let missingSnapshotMergeCalls = 0;
      await expect(
        s.run({ ...baseBuildOpts, mergeRunner: makeFakeMergeRunner(s.prClient, "e".repeat(40), () => { missingSnapshotMergeCalls += 1; }) }),
      ).rejects.toThrow(/Failed to read lock file/u);
      expect(s.fake.launchedThreads.length).toBe(0);
      expect(missingSnapshotMergeCalls).toBe(0);

      // 3) Restoring <runDir>/lock.json while leaving target-repo lock.json mutated lets resume succeed end-to-end.
      writeFileSync(init.runPaths.lockSnapshotPath, originalLockBytes, { mode: 0o600 });
      const done = await s.run({ ...baseBuildOpts, prClient: new FakePrClient(), mergeRunner: makeFakeMergeRunner(new FakePrClient(), "e".repeat(40)) });
      expect(done.status).toBe("completed");
      expect(done.lockPath).toBe(init.runPaths.lockSnapshotPath);

      // 4) R1 S2a: Crash AFTER snapshot write and BEFORE preflight transition_completed MUST NOT overwrite <runDir>/lock.json.
      const sourceLockCrashPath = join(s.caseDir, "source-crash-lock.json");
      writeFileSync(sourceLockCrashPath, originalLockBytes);
      const crash = initSub("crash-before-preflight-complete", "Crash after preflight snapshot write.\n", sourceLockCrashPath);
      await expect(
        s.run({ ...baseBuildOpts, stateDir: crash.stateDir, issueFiler: new InMemoryIssueFiler(), prClient: new FakePrClient(), onCheckpoint: (pt) => { if (pt === "after_snapshot:preflight") throw new Error("crash before preflight completion"); } }, crash.init.runId),
      ).rejects.toThrow("crash before preflight completion");
      expect(existsSync(crash.init.runPaths.lockSnapshotPath)).toBe(true);
      writeFileSync(sourceLockCrashPath, mutatedBytes);
      const crashResumed = await s.run(
        { ...baseBuildOpts, stateDir: crash.stateDir, issueFiler: new InMemoryIssueFiler(), prClient: new FakePrClient(), mergeRunner: makeFakeMergeRunner(new FakePrClient(), "e".repeat(40)) },
        crash.init.runId,
      );
      expect(crashResumed.status).toBe("completed");
      expect(readFileSync(crash.init.runPaths.lockSnapshotPath).equals(originalLockBytes)).toBe(true);
      expect(crashResumed.lockSha256).toBe(sha256Bytes(originalLockBytes));

      // 5) R1 S2b + R2 S2: Deleting <runDir>/lock.json mid-run at key checkpoints fails closed with 0 merge calls.
      for (const deletePoint of ["after_stage:preflight", "before_stage:merge", "after_dispatch:merge"] as const) {
        const live = initSub(`live-delete-${deletePoint.replace(":", "-")}`, `Live snapshot deletion at ${deletePoint} must block merge.\n`);
        let mergeCallsOnDeletedSnapshot = 0;
        const livePr = new FakePrClient();
        await expect(
          s.run(
            {
              ...baseBuildOpts, stateDir: live.stateDir, issueFiler: new InMemoryIssueFiler(), prClient: livePr,
              mergeRunner: makeFakeMergeRunner(livePr, "e".repeat(40), () => { mergeCallsOnDeletedSnapshot += 1; }),
              onCheckpoint: (pt) => { if (pt === deletePoint) rmSync(live.init.runPaths.lockSnapshotPath, { force: true }); },
            },
            live.init.runId,
          ),
        ).rejects.toThrow(/Failed to read lock file/u);
        expect(mergeCallsOnDeletedSnapshot).toBe(0);
      }

      // 6) R2 S2: Deleting <runDir>/lock.json during GateMergeRunner's prClient.getPr lookup fails closed before execCmd.
      const gateWin = initSub("gate-merge-window", "GateMergeRunner lookup window deletion must block gate merge.\n");
      const pipelinePrClient = new FakePrClient();
      let deletedInGateMergeGetPr = false;
      const gateOnlyDeletingPrClient: typeof pipelinePrClient = Object.assign(
        Object.create(Object.getPrototypeOf(pipelinePrClient)),
        pipelinePrClient,
        {
          getPr: async (input: { readonly repo: string; readonly number: number }) => {
            const res = await pipelinePrClient.getPr(input);
            deletedInGateMergeGetPr = true;
            rmSync(gateWin.init.runPaths.lockSnapshotPath, { force: true });
            return res;
          },
        },
      );
      let gateMergeExecCalls = 0;
      const gateMergeRunner = new GateMergeRunner({
        prClient: gateOnlyDeletingPrClient,
        gatePath: REAL_GATE_PATH,
        execCmd: () => { gateMergeExecCalls += 1; return { exitCode: 0, stdout: "", stderr: "" }; },
      });
      await expect(
        s.run({ ...baseBuildOpts, stateDir: gateWin.stateDir, issueFiler: new InMemoryIssueFiler(), prClient: pipelinePrClient, mergeRunner: gateMergeRunner }, gateWin.init.runId),
      ).rejects.toThrow(/Failed to read lock file/u);
      expect(deletedInGateMergeGetPr).toBe(true);
      expect(gateMergeExecCalls).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// 5. PR Client, Status Rollup, Grader, Branch Guards & T3 Wire Compatibility
// ---------------------------------------------------------------------------

describe("PR client, status rollup, grader, branch guards & T3 wire compatibility", () => {
  test("GhPrClient, evaluateStatusCheckRollup, KeytoolGrader, branch push guards, and GateMergeRunner enforce exact rules", async () => {
    const head = "1".repeat(40);
    expect(evaluateStatusCheckRollup([], head, undefined).state).toBe("pending");
    expect(evaluateStatusCheckRollup([], head, "2".repeat(40)).state).toBe("pending");
    expect(evaluateStatusCheckRollup([], head, head).state).toBe("pending");
    expect(() => evaluateStatusCheckRollup(null, head, head)).toThrow(/malformed non-array statusCheckRollup/iu);
    expect(evaluateStatusCheckRollup([{ name: "ci", status: "IN_PROGRESS", conclusion: null }], head, head).state).toBe("pending");
    expect(evaluateStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }], head, head).state).toBe("failed");
    expect(evaluateStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], head, head).state).toBe("green");

    // Protected branch, remote default branch ('trunk'), & mismatched SHA push guards.
    expect(() => assertValidFeatureBranch("main", "main")).toThrow(/protected\/base\/default branch/iu);
    expect(() => assertValidFeatureBranch("release", "release")).toThrow(/protected\/base\/default branch/iu);
    expect(() => assertValidFeatureBranch("trunk", "release", "trunk")).toThrow(/protected\/base\/default branch/iu);
    const guardBare = join(tmpDir, "push-guard-trunk-origin.git");
    mkdirSync(guardBare, { recursive: true });
    runGit(["init", "--bare", "-b", "trunk"], guardBare);
    const guardRepo = join(tmpDir, "push-guard-repo");
    mkdirSync(guardRepo, { recursive: true });
    runGit(["init", "-b", "trunk"], guardRepo);
    runGit(["config", "user.name", "tstack-test"], guardRepo);
    runGit(["config", "user.email", "test@example.invalid"], guardRepo);
    runGit(["remote", "add", "origin", guardBare], guardRepo);
    const guardBase = commitFile(guardRepo, "README.md", "# trunk\n", "init");
    runGit(["push", "-u", "origin", "trunk"], guardRepo);
    expect(() => defaultPushBranch({ repoRoot: guardRepo, branch: "trunk", baseBranch: "release", headSha: guardBase })).toThrow(
      /protected\/base\/default branch/iu,
    );
    runGit(["checkout", "-b", "feat/guard"], guardRepo);
    expect(() => defaultPushBranch({ repoRoot: guardRepo, branch: "feat/guard", baseBranch: "release", headSha: "9".repeat(40) })).toThrow(
      /does not match journaled headSha/iu,
    );
    expect(guardBase.length).toBe(40);

    // GhPrClient passes bare branch name to `gh pr list --head`, requires complete identity metadata, and ignores foreign forks.
    const ghCalls: Array<ReadonlyArray<string>> = [];
    const ghPrClient = new GhPrClient({
      runGh: (args, stdin) => {
        ghCalls.push(args);
        if (args[0] === "pr" && args[1] === "list") {
          const headIdx = args.indexOf("--head");
          expect(headIdx).toBeGreaterThan(-1);
          expect(args[headIdx + 1]).toBe("feat/x");
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { number: 43, url: "https://github.com/BrettHamlin/tstack/pull/43", state: "OPEN", headRefOid: head, body: runIdPrMarker("run-1") },
              { number: 44, url: "https://github.com/BrettHamlin/tstack/pull/44", state: "OPEN", headRefOid: head, headRefName: "feat/x", baseRefName: "main", headRepository: { name: "tstack" }, headRepositoryOwner: { login: "other-fork" }, body: runIdPrMarker("run-1") },
              { number: 55, url: "https://github.com/BrettHamlin/tstack/pull/55", state: "OPEN", headRefOid: head, headRefName: "feat/x", baseRefName: "main", headRepository: { name: "tstack" }, headRepositoryOwner: { login: "BrettHamlin" }, body: runIdPrMarker("run-1") },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "create") {
          expect(args).toContain("BrettHamlin:feat/x");
          expect(Buffer.from(stdin ?? []).toString("utf8")).toContain("body text");
          return { exitCode: 0, stdout: "https://github.com/BrettHamlin/tstack/pull/55\n", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return { exitCode: 0, stdout: JSON.stringify({ number: 55, url: "https://github.com/BrettHamlin/tstack/pull/55", state: "OPEN", headRefOid: head, mergeCommit: null }), stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const found = await ghPrClient.findExistingPr({ repo: "BrettHamlin/tstack", branch: "feat/x", baseBranch: "main", runId: "run-1" });
    expect(found?.number).toBe(55);
    const created = await ghPrClient.createPr({ repo: "BrettHamlin/tstack", branch: "feat/x", baseBranch: "main", title: "Test PR", body: "body text" });
    expect(created.number).toBe(55);
    expect(ghCalls.every((args) => args.includes("--repo") && args.includes("BrettHamlin/tstack"))).toBe(true);

    // KeytoolGrader rejects empty {} receipt on exit 0, validates isConfigured(), and rejects same-family oracles.
    const baseGradeReq = {
      runId: "r1",
      repoRoot: tmpDir,
      baseCommitSha: "a".repeat(40),
      headCommitSha: "b".repeat(40),
      requestSha256: "c".repeat(64),
      trackedFiles: [],
      attempt: 1,
    };
    const emptyReceiptGrader = new KeytoolGrader({ runCommand: () => ({ exitCode: 0, stdout: "{}", stderr: "" }) });
    await expect(
      emptyReceiptGrader.grade({
        ...baseGradeReq,
        oracles: [
          { id: "a", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "1", runnerCommand: ["echo"] },
          { id: "b", family: "google", provider: "antigravity", model: "gemini-4-neon", oracleSha256: "2", runnerCommand: ["echo"] },
        ],
      }),
    ).rejects.toThrow(/missing required boolean 'accepted'/iu);

    expect(new KeytoolGrader({ mode: "oracle-grade", runnerCommand: "echo c", inputsPath: "/tmp/in.json", inputGen: "echo gen" }).isConfigured()).toBe(false);
    expect(new KeytoolGrader({ mode: "old-code-grade", runnerCommand: "echo c", inputsPath: "/tmp/in.json" }).isConfigured()).toBe(false);
    expect(new KeytoolGrader({ mode: "old-code-grade", baseRunnerCommand: "echo base", runnerCommand: "echo c", inputsPath: "/tmp/in.json" }).isConfigured()).toBe(true);

    const badGrader = new KeytoolGrader({ runCommand: () => ({ exitCode: 0, stdout: "{}", stderr: "" }) });
    await expect(
      badGrader.grade({
        ...baseGradeReq,
        oracles: [
          { id: "a", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "1", runnerCommand: ["echo"] },
          { id: "b", family: "openai", provider: "codex", model: "gpt-6.2-sol", oracleSha256: "2", runnerCommand: ["echo"] },
        ],
      }),
    ).rejects.toThrow(/cross-family violation/iu);
  });

  test("live T3 wire compatibility: checker schemas omit forbidden JSON Schema 'pattern' and accept outputless Antigravity dynamic_tool items strictly once matching waited.output", async () => {
    const containsPatternKey = (node: unknown): boolean => {
      if (typeof node !== "object" || node === null) return false;
      if (Array.isArray(node)) return node.some(containsPatternKey);
      const rec = node as Record<string, unknown>;
      return "pattern" in rec || Object.values(rec).some(containsPatternKey);
    };
    for (const role of CHECKER_ROLES) {
      expect(containsPatternKey(getCheckerOutputSchema(role))).toBe(false);
    }

    const caseDir = join(tmpDir, "agy-outputless-submit");
    const repoDir = join(caseDir, "repo");
    const stateDir = join(caseDir, "state");
    const baseSha = initGitRepo(repoDir);
    const { lock } = loadLockFile();
    const validKeyOut: KeyWriterOutput = { status: "no_contract", oracle_command: null, rules: [], reason: "prose only" };
    const invalidKeyOut = { status: "contract", oracle_command: null, rules: [], reason: "missing oracle" };

    const init = initializeRun({
      requestBytes: Buffer.from("Prose typo fix.\n", "utf8"),
      repoRoot: repoDir,
      repoSlug: "BrettHamlin/tstack",
      baseSha,
      projectId: "proj-agy",
      stateDir,
    });

    const fakeT3 = startFakeT3Server({ defaultOutput: validKeyOut });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
    await client.initialize();
    const runKeyB = (briefId: string) =>
      runChecker({
        runId: init.runId,
        runDir: init.runPaths.runDir,
        repoRoot: repoDir,
        role: "key_writer_b",
        commitSha: baseSha,
        brief: assembleBrief({ runDir: init.runPaths.runDir, expectedRequestSha256: init.requestSha256, role: "key_writer_b", briefId, baseSha }),
        lock,
        capabilities: DEFAULT_FAKE_CAPABILITIES,
        client,
      });

    try {
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [
          { status: "completed", output: invalidKeyOut, omitToolOutput: true },
          { status: "completed", output: validKeyOut, omitToolOutput: true },
        ],
      });
      const res = await runKeyB("agy-one-valid");
      expect(res.output).toEqual(validKeyOut);

      // Fix H: Trust T3's own output receipt even for large truncated input-first Antigravity payloads.
      const largeKeyOut = { ...validKeyOut, reason: `{"name":"inner_key","toolName":"inner_tool"} ${"a".repeat(25_000)}` };
      const largeLaunchesBefore = fakeT3.launchedThreads.length;
      const largeSendsBefore = fakeT3.calls.filter((c) => c.toolName === "t3_thread_send").length;
      fakeT3.injectFault("t3_thread_launch", {
        kind: "activity_submissions",
        submissions: [{ status: "completed", output: largeKeyOut, omitToolOutput: true, inputFirst: true }],
      });
      const largeRes = await runKeyB("agy-large-truncated-receipt");
      expect(largeRes.output).toEqual(largeKeyOut);
      expect(fakeT3.launchedThreads.length - largeLaunchesBefore).toBe(1);
      expect(fakeT3.calls.filter((c) => c.toolName === "t3_thread_send").length - largeSendsBefore).toBe(0);
      expect(fakeT3.projects.size).toBe(0);

      // Null output across repair + retry stops with CheckerNoOutputError and preserves failed checker's projects.
      fakeT3.setDefaultOutput(null);
      fakeT3.injectFault("t3_thread_launch", { kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: "Finished in prose without submitting." });
      fakeT3.injectFault("t3_thread_send", { kind: "activity_submissions", remaining: 2, submissions: [], clearOutput: true, assistantMessage: "Still forgot to call t3_submit_output." });
      const nullOutErr = await catchRejection(() => runKeyB("agy-null-output"));
      expect(nullOutErr).toBeInstanceOf(CheckerNoOutputError);
      expect(fakeT3.projects.size).toBe(2);
    } finally {
      await client.close();
      fakeT3.stop();
    }
  });
});
