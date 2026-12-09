/**
 * Shared scenario builder and test doubles for `pipeline*.test.ts`.
 * Test-only helper: never imported by production driver code.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeRun } from "../driver.ts";
import { startFakeT3Server, type FakeT3Server } from "../fake_t3.ts";
import type { FiledIssue, IssueFiler } from "../issue.ts";
import type { ReplayedRunState } from "../journal.ts";
import {
  runPipeline,
  type IntegrityScanner,
  type PipelineOptions,
  type ProofRunner,
  type SweepRunner,
} from "../pipeline.ts";
import {
  runIdPrMarker,
  type MergePrInput,
  type MergeRunner,
  type PrChecksSnapshot,
  type PrClient,
  type PullRequestInfo,
} from "../pr.ts";
import type { ReviewerOutput } from "../schemas.ts";

const HELPER_DIR = dirname(fileURLToPath(import.meta.url));
export const REAL_GATE_PATH = join(HELPER_DIR, "..", "..", "scripts", "gate");

export function runGit(args: ReadonlyArray<string>, cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  }
  return proc.stdout.toString("utf8").trim();
}

export function initGitRepo(
  dir: string,
  opts?: { readonly initialFile?: string; readonly initialContent?: string; readonly bareRemoteDir?: string },
): string {
  mkdirSync(dir, { recursive: true });
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "tstack-test"], dir);
  runGit(["config", "user.email", "test@example.invalid"], dir);
  if (opts?.bareRemoteDir) {
    mkdirSync(opts.bareRemoteDir, { recursive: true });
    runGit(["init", "--bare", "-b", "main"], opts.bareRemoteDir);
    runGit(["remote", "add", "origin", opts.bareRemoteDir], dir);
  } else {
    runGit(["remote", "add", "origin", "https://github.com/BrettHamlin/tstack.git"], dir);
  }
  runGit(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], dir);
  const file = opts?.initialFile ?? "app.ts";
  writeFileSync(join(dir, file), opts?.initialContent ?? "export const answer = 41;\n");
  runGit(["add", file], dir);
  runGit(["commit", "-m", "base"], dir);
  if (opts?.bareRemoteDir) {
    runGit(["push", "-u", "origin", "main"], dir);
  }
  return runGit(["rev-parse", "HEAD"], dir);
}

export function commitFile(dir: string, filename: string, content: string, message: string): string {
  writeFileSync(join(dir, filename), content);
  runGit(["add", filename], dir);
  runGit(["commit", "-m", message], dir);
  return runGit(["rev-parse", "HEAD"], dir);
}

export function argValue(cmd: ReadonlyArray<string>, flag: string): string | undefined {
  const idx = cmd.indexOf(flag);
  if (idx === -1 || idx + 1 >= cmd.length) return undefined;
  return cmd[idx + 1];
}

export const noContractKeyOut = (reason = "Simple change.") => ({
  status: "no_contract" as const,
  oracle_command: null,
  rules: [] as string[],
  reason,
});

export const approveReviewOut = (reviewed_base: string, reviewed_head: string): ReviewerOutput => ({
  verdict: "APPROVE",
  reviewed_base,
  reviewed_head,
  findings: [],
});

export const passingProofRunner =
  (commands: ReadonlyArray<string> = ["true"], summary = "ok"): ProofRunner =>
  () => ({ passed: true, commands: [...commands], summary });

export const skippedSweepRunner =
  (reason = "none"): SweepRunner =>
  () => ({ status: "skipped", reason });

export const cleanIntegrityScanner = (): IntegrityScanner => () => ({ flags: [] });

export class InMemoryIssueFiler implements IssueFiler {
  calls = 0;
  async fileRequestIssue(input: { readonly repo: string; readonly requestSha256: string }): Promise<FiledIssue> {
    this.calls += 1;
    return {
      number: 70 + this.calls,
      url: `https://github.com/${input.repo}/issues/${70 + this.calls}`,
      createdAt: "2026-12-03T18:00:00Z",
      repo: input.repo,
      bodySha256: input.requestSha256,
    };
  }
}

export class FakePrClient implements PrClient {
  createCalls = 0;
  updateCalls = 0;
  lastCreatedBody = "";
  lastUpdatedBody = "";
  currentHeadSha = "0".repeat(40);
  pr: PullRequestInfo | null = null;
  getChecksPolicy?: PrClient["getChecksPolicy"];
  checkResponder: (query: { repo: string; number: number; headSha: string }) => PrChecksSnapshot = ({ headSha }) => ({
    headSha,
    state: "green",
    checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }],
    failingChecks: [],
    summary: "All 1 check(s) green.",
  });

  async findExistingPr(query: { readonly runId?: string }): Promise<PullRequestInfo | null> {
    if (!this.pr || this.pr.state !== "OPEN") return null;
    if (query.runId && !this.lastCreatedBody.includes(runIdPrMarker(query.runId))) return null;
    return this.pr;
  }

  async createPr(input: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequestInfo> {
    this.createCalls += 1;
    this.lastCreatedBody = input.body;
    const headMatch = input.body.match(/\*\*Head Commit:\*\* `([0-9a-f]{40})`/u);
    const headSha = headMatch?.[1] ?? this.currentHeadSha;
    this.currentHeadSha = headSha;
    const num = 100 + this.createCalls;
    this.pr = {
      number: num,
      url: `https://github.com/${input.repo}/pull/${num}`,
      state: "OPEN",
      headSha,
    };
    return this.pr;
  }

  async updatePr(input: { readonly number: number; readonly body: string }): Promise<PullRequestInfo> {
    this.updateCalls += 1;
    this.lastUpdatedBody = input.body;
    if (!this.pr || this.pr.number !== input.number) {
      throw new Error(`Unknown PR #${input.number}`);
    }
    const headMatch = input.body.match(/\*\*Head Commit:\*\* `([0-9a-f]{40})`/u);
    if (headMatch?.[1]) {
      this.currentHeadSha = headMatch[1];
      this.pr = { ...this.pr, headSha: headMatch[1] };
    }
    return this.pr;
  }

  async getPr(query: { readonly number: number }): Promise<PullRequestInfo> {
    if (!this.pr || this.pr.number !== query.number) {
      throw new Error(`Unknown PR #${query.number}`);
    }
    return this.pr;
  }

  async getCheckRuns(query: {
    readonly repo: string;
    readonly number: number;
    readonly headSha: string;
  }): Promise<PrChecksSnapshot> {
    return this.checkResponder(query);
  }
}

export function makeFakeMergeRunner(
  prClient: FakePrClient,
  mergeSha = "b".repeat(40),
  onMerge?: (input: MergePrInput) => void,
): MergeRunner {
  return {
    async mergePr(input) {
      if (!input.method) throw new Error("expected merge method");
      onMerge?.(input);
      if (prClient.pr) prClient.pr = { ...prClient.pr, state: "MERGED", mergeCommitSha: mergeSha };
      return { merged: true, mergeCommitSha: mergeSha, method: input.method, alreadyMerged: false };
    },
  };
}

export interface FakeGhOptions {
  readonly caseDir: string;
  readonly dbFilename?: string;
  readonly scriptFilename?: string;
  readonly prNumber?: number;
  readonly repo?: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeSha: string;
  readonly strictMergeArgs?: boolean;
}

export interface FakeGhHandle {
  readonly fakeGhPath: string;
  readonly ghDbPath: string;
  readDb(): Record<string, unknown>;
  updateDb(patch: Record<string, unknown>): void;
}

export function writeFakeGh(opts: FakeGhOptions): FakeGhHandle {
  const prNum = opts.prNumber ?? 77;
  const repo = opts.repo ?? "BrettHamlin/tstack";
  const baseBranch = opts.baseBranch ?? "main";
  const [owner, repoName] = repo.split("/");
  const ghDbPath = join(opts.caseDir, opts.dbFilename ?? "fake-gh-db.json");
  const fakeGhPath = join(opts.caseDir, opts.scriptFilename ?? "fake-gh");
  const prUrl = `https://github.com/${repo}/pull/${prNum}`;
  writeFileSync(
    ghDbPath,
    JSON.stringify({
      created: false,
      body: "",
      merged: false,
      mergeCalls: 0,
      baseSha: opts.baseSha,
      headSha: opts.headSha,
      mergeSha: opts.mergeSha,
    }),
  );
  const strictCheck =
    opts.strictMergeArgs !== false
      ? `    expected = ["pr", "merge", ${JSON.stringify(String(prNum))}, "-R", ${JSON.stringify(repo)}, "--merge", "--match-head-commit", db["headSha"]]
    if args != expected:
        sys.stderr.write(f"unexpected gh pr merge args: got {args}, expected {expected}\\n")
        sys.exit(2)`
      : `    pass`;
  const src = `#!/usr/bin/env python3
import json, sys
db_path = ${JSON.stringify(ghDbPath)}
def load():
    with open(db_path) as f: return json.load(f)
def save(d):
    with open(db_path, "w") as f: json.dump(d, f)
args = sys.argv[1:]
db = load()
if args[:2] == ["pr", "list"]:
    if "--head" in args:
        head_arg = args[args.index("--head") + 1]
        if ":" in head_arg:
            sys.stderr.write(f"unsupported owner:branch filter in gh pr list --head: {head_arg}\\n")
            sys.exit(2)
    if db["created"] and not db["merged"]:
        print(json.dumps([{"number": ${prNum}, "url": ${JSON.stringify(prUrl)}, "state": "OPEN", "headRefOid": db["headSha"], "headRefName": ${JSON.stringify(opts.branch)}, "baseRefName": ${JSON.stringify(baseBranch)}, "headRepository": {"name": ${JSON.stringify(repoName)}}, "headRepositoryOwner": {"login": ${JSON.stringify(owner)}}, "body": db["body"], "mergeCommit": None}]))
    else:
        print(json.dumps([]))
    sys.exit(0)
if args[:2] == ["pr", "create"]:
    db["body"] = sys.stdin.read()
    db["created"] = True
    save(db)
    print(${JSON.stringify(prUrl)})
    sys.exit(0)
if args[:2] == ["pr", "edit"]:
    if "--body-file" in args:
        bf = args[args.index("--body-file") + 1]
        db["body"] = sys.stdin.read() if bf == "-" else open(bf).read()
        save(db)
    print(${JSON.stringify(prUrl)})
    sys.exit(0)
if args[:2] == ["pr", "view"]:
    state = "MERGED" if db["merged"] else "OPEN"
    mc = {"oid": db["mergeSha"]} if db["merged"] else None
    print(json.dumps({"number": ${prNum}, "url": ${JSON.stringify(prUrl)}, "state": state, "isDraft": False, "baseRefName": ${JSON.stringify(baseBranch)}, "baseRefOid": db["baseSha"], "headRefName": ${JSON.stringify(opts.branch)}, "headRefOid": db["headSha"], "headRepository": {"name": ${JSON.stringify(repoName)}}, "headRepositoryOwner": {"login": ${JSON.stringify(owner)}}, "body": db["body"], "mergeStateStatus": "CLEAN", "mergeable": "MERGEABLE", "reviewDecision": "", "reviews": [], "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}], "mergeCommit": mc}))
    sys.exit(0)
if args[:2] == ["pr", "checks"]:
    print(json.dumps([{"name": "ci", "bucket": "pass", "link": "https://example.invalid/ci"}]))
    sys.exit(0)
if args[:2] == ["pr", "merge"]:
${strictCheck}
    db["merged"] = True
    db["mergeCalls"] += 1
    save(db)
    print("Merged pull request #${prNum}")
    sys.exit(0)
if args[:1] == ["api"]:
    if "graphql" in args:
        ctx_node = {"__typename": "CheckRun", "name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS", "isRequired": False}
        rollup = {"contexts": {"nodes": [ctx_node], "pageInfo": {"hasNextPage": False, "endCursor": None}}}
        print(json.dumps({"data": {"repository": {"pullRequest": {"baseRefName": ${JSON.stringify(baseBranch)}, "baseRefOid": db["baseSha"], "headRefName": ${JSON.stringify(opts.branch)}, "headRefOid": db["headSha"], "isDraft": False, "state": "MERGED" if db["merged"] else "OPEN", "mergeStateStatus": "CLEAN", "mergeable": "MERGEABLE", "reviewDecision": None, "reviews": {"nodes": []}, "reviewThreads": {"nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None}}, "statusCheckRollup": rollup, "commits": {"nodes": [{"commit": {"oid": db["headSha"], "statusCheckRollup": rollup}}]}}}}}))
        sys.exit(0)
    if any("/check-runs" in a for a in args):
        print(json.dumps({"check_runs": [{"name": "ci", "status": "completed", "conclusion": "success", "app": {"id": 15368, "slug": "github-actions"}}]}))
        sys.exit(0)
    if any("/actions/permissions" in a for a in args):
        print(json.dumps({"enabled": True}))
        sys.exit(0)
    if any("/actions/workflows" in a for a in args):
        print(json.dumps({"workflows": [{"state": "active"}]}))
        sys.exit(0)
    print(json.dumps([]))
    sys.exit(0)
sys.stderr.write(f"unexpected fake-gh args: {args}\\n")
sys.exit(1)
`;
  writeFileSync(fakeGhPath, src, "utf8");
  chmodSync(fakeGhPath, 0o755);
  return {
    fakeGhPath,
    ghDbPath,
    readDb: () => JSON.parse(readFileSync(ghDbPath, "utf8")) as Record<string, unknown>,
    updateDb: (patch) => {
      const cur = JSON.parse(readFileSync(ghDbPath, "utf8")) as Record<string, unknown>;
      writeFileSync(ghDbPath, JSON.stringify({ ...cur, ...patch }), "utf8");
    },
  };
}

export interface PipelineScenarioOptions {
  readonly branch?: string;
  readonly initialCommit?: { readonly file: string; readonly content: string; readonly message: string };
  readonly bareRemote?: boolean;
  readonly projectId?: string;
  readonly mergeSha?: string;
  readonly fakeT3?: Parameters<typeof startFakeT3Server>[0];
  readonly registerProject?: boolean;
}

export interface PipelineScenario {
  readonly caseDir: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly bareRemoteDir?: string;
  readonly baseSha: string;
  headSha: string;
  readonly projectId: string;
  readonly fake: FakeT3Server;
  readonly issueFiler: InMemoryIssueFiler;
  readonly prClient: FakePrClient;
  readonly mergeRunner: MergeRunner;
  runId: string;
  checkout(branch: string): void;
  commit(filename: string, content: string, message: string): string;
  initRun(overrides?: Partial<Parameters<typeof initializeRun>[0]>): ReturnType<typeof initializeRun>;
  run(overrides?: Partial<PipelineOptions>, runIdOverride?: string): Promise<ReplayedRunState>;
  stop(): void;
}

export function createPipelineScenario(
  tmpDir: string,
  name: string,
  opts: PipelineScenarioOptions = {},
): PipelineScenario {
  const caseDir = join(tmpDir, name);
  const repoDir = join(caseDir, "repo");
  const stateDir = join(caseDir, "state");
  const bareRemoteDir = opts.bareRemote ? join(caseDir, "origin.git") : undefined;
  const baseSha = initGitRepo(repoDir, bareRemoteDir ? { bareRemoteDir } : undefined);
  let headSha = baseSha;
  if (opts.branch) {
    runGit(["checkout", "-b", opts.branch], repoDir);
  }
  if (opts.initialCommit) {
    headSha = commitFile(repoDir, opts.initialCommit.file, opts.initialCommit.content, opts.initialCommit.message);
  }
  const projectId = opts.projectId ?? `proj-${name}`;
  const fake = startFakeT3Server({ requireRegisteredProject: true, ...opts.fakeT3 });
  if (opts.registerProject !== false) {
    fake.registerProject({ id: projectId, title: name, workspaceRoot: repoDir });
  }
  const issueFiler = new InMemoryIssueFiler();
  const prClient = new FakePrClient();
  const mergeRunner = makeFakeMergeRunner(prClient, opts.mergeSha ?? "b".repeat(40));

  const scenario: PipelineScenario = {
    caseDir,
    repoDir,
    stateDir,
    bareRemoteDir,
    baseSha,
    headSha,
    projectId,
    fake,
    issueFiler,
    prClient,
    mergeRunner,
    runId: "",
    checkout(branch: string) {
      runGit(["checkout", "-b", branch], repoDir);
    },
    commit(filename: string, content: string, message: string): string {
      scenario.headSha = commitFile(repoDir, filename, content, message);
      return scenario.headSha;
    },
    initRun(overrides = {}) {
      const init = initializeRun({
        requestBytes: Buffer.from("Implement requested change.\n", "utf8"),
        repoRoot: repoDir,
        repoSlug: "BrettHamlin/tstack",
        baseSha,
        baseBranch: "main",
        proofCommands: ["true"],
        projectId,
        stateDir,
        mcpUrl: fake.mcpUrl,
        env: { ...process.env, T3CODE_THREAD_ID: "" },
        ...overrides,
      });
      scenario.runId = init.runId;
      return init;
    },
    run(overrides = {}, runIdOverride?: string) {
      const isolatedConfigPath = join(caseDir, "driver-config.json");
      return runPipeline(runIdOverride ?? scenario.runId, {
        env: { ...process.env, FULLSEND_CONFIG_PATH: isolatedConfigPath },
        stateDir,
        mcpUrl: fake.mcpUrl,
        token: fake.token,
        issueFiler,
        prClient,
        mergeRunner,
        pushBranch: () => undefined,
        integrityScanner: cleanIntegrityScanner(),
        ciPollIntervalMs: 0,
        ...overrides,
      });
    },
    stop() {
      fake.stop();
    },
  };
  return scenario;
}

export async function withPipelineScenario<T>(
  tmpDir: string,
  name: string,
  opts: PipelineScenarioOptions,
  fn: (s: PipelineScenario) => Promise<T>,
): Promise<T> {
  const s = createPipelineScenario(tmpDir, name, opts);
  try {
    return await fn(s);
  } finally {
    s.stop();
  }
}
