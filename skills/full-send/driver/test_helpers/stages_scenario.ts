import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_FAKE_CAPABILITIES,
  startFakeT3Server,
  type FakeFault,
  type FakeOutputHandler,
  type FakeT3Options,
  type FakeThreadRecord,
} from "../fake_t3.ts";
import { captureRequestVerbatim, parseJournalFile, replayJournal, resolveRunPaths } from "../journal.ts";
import { loadLockFile, type LockFile } from "../lock.ts";
import { computeOracleDisagreementId, type ReviewerFinding, type ReviewerOutput } from "../schemas.ts";
import {
  runKeyStage,
  runReviewLoop,
  type BuilderReplyRequestContext,
  type RunKeyStageParams,
  type RunReviewLoopParams,
} from "../stages.ts";
import { McpClient, type McpToolCaller } from "../t3.ts";

export const SAMPLE_REQUEST = `# Import CSV entries

R1. Support standard RFC 4180 CSV with quoted fields containing commas or newlines.
R2. Ignore blank lines and return a summary of imported rows.
`;

const DOCS_REQUEST = "Update README prose only.\n";

function runGit(args: ReadonlyArray<string>, cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  return proc.stdout.toString("utf8").trim();
}

function createFixtureRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "tstack-stages-test"], dir);
  runGit(["config", "user.email", "stages-test@example.invalid"], dir);

  const commitChange = (file: string, content: string, message: string): string => {
    writeFileSync(join(dir, file), content);
    runGit(["add", file], dir);
    runGit(["commit", "-m", message], dir);
    return runGit(["rev-parse", "HEAD"], dir);
  };
  const baseSha = commitChange("README.md", "# Sample\n", "base commit");
  mkdirSync(join(dir, "src"), { recursive: true });
  const headSha1 = commitChange("src/csv.ts", "export const parse = (s: string) => s.split('\\n');\n", "initial impl");
  return { baseSha, headSha1, commitChange };
}

export function makeTempEnv(runId: string, requestText = SAMPLE_REQUEST) {
  const root = mkdtempSync(join(tmpdir(), "tstack-stages-"));
  const repoDir = join(root, "repo");
  const stateDir = join(root, "state");
  const repo = createFixtureRepo(repoDir);
  const runPaths = resolveRunPaths(stateDir, runId);
  mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
  const { requestSha256 } = captureRequestVerbatim(runPaths, Buffer.from(requestText, "utf8"));
  return { root, repoDir, stateDir, runPaths, requestSha256, repo, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const makeFinding = (
  severity: ReviewerFinding["severity"],
  id: string,
  summary: string,
  line: number | null,
): ReviewerFinding => ({ id, severity, category: "general", file: "src/csv.ts", line, summary, claim_challenged: null });

export const makeBlocker = (id: string, summary = "Multiline quoted field is split prematurely") => makeFinding("blocker", id, summary, 1);
export const makeShould = (id: string, summary = "Consider streaming large files") => makeFinding("should", id, summary, 2);
export const makeNit = (id: string, summary = "Rename temp var") => makeFinding("nit", id, summary, null);

export const makeChanges = (base: string, head: string, findings: ReadonlyArray<ReviewerFinding>): ReviewerOutput => ({
  verdict: "CHANGES", reviewed_base: base, reviewed_head: head, findings: [...findings],
});
const makeApprove = (base: string, head: string): ReviewerOutput => ({
  verdict: "APPROVE", reviewed_base: base, reviewed_head: head, findings: [],
});
export const fixAllReply = (ctx: BuilderReplyRequestContext, reasonPrefix?: string) => ({
  responses: ctx.reviewOutput.findings.map((f) => ({ finding_id: f.id, action: "fix" as const, reason: reasonPrefix ? `${reasonPrefix} ${f.id}` : "" })),
});

export const makeNoContract = (reason = "No deterministic I/O contract.") => ({
  status: "no_contract" as const, oracle_command: null, rules: [] as string[], reason,
});

const docsNoContractHandler: FakeOutputHandler = (args) =>
  makeNoContract(String(args.title ?? "").includes("key_writer_a") ? "A sees docs only." : "B sees docs only.");

export const makeFnEntry = (name: string, signature: string, input_schema: string, output_schema: string) => ({
  kind: "function" as const, name, signature, input_schema, output_schema,
});

export const makeContractSpec = (
  entry_point: ReturnType<typeof makeFnEntry>,
  public_fixtures: ReadonlyArray<{ layer: string; rule: string; input_json: string }>,
  overrides: Record<string, unknown> = {},
) => ({
  status: "contract" as const, oracle_command: null, rules: ["R1"], reason: "Deterministic contract.",
  grade_mode: "oracle-grade" as const, entry_point, base_runner: null, public_fixtures: [...public_fixtures],
  ...overrides,
});

export const makeArbiterNullRuling = (ruling: "ambiguous" | "no_contract", reason: string) => ({
  ruling, grade_mode: null, entry_point: null, rules: [] as string[], public_fixtures: [] as unknown[], base_runner: null, reason,
});

export const makeOracleArtifact = (oracle_source: string, input_gen_source: string, reason = "phase 4b artifact") => ({
  language: "python3" as const, oracle_source, input_gen_source, reason,
});

export interface KeyRouteCtx {
  readonly isA: boolean;
  readonly title: string;
  readonly msg: string;
  readonly args: Record<string, unknown>;
}

export function routeKeyOutputs(routes: {
  readonly spec: (ctx: KeyRouteCtx) => unknown;
  readonly phase4b?: (ctx: KeyRouteCtx) => unknown;
  readonly protocolRepair?: (ctx: KeyRouteCtx) => unknown;
  readonly crossCheckRepair?: (ctx: KeyRouteCtx) => unknown;
  readonly arbiter?: (ctx: KeyRouteCtx) => unknown;
}): FakeOutputHandler {
  return (args) => {
    const title = String(args.title ?? "");
    const msg = String(args.message ?? "");
    const ctx: KeyRouteCtx = { isA: title.includes("key_writer_a"), title, msg, args };
    if (routes.arbiter && title.includes("arbiter")) return routes.arbiter(ctx);
    if (routes.protocolRepair && msg.includes("Protocol Validation Failure")) return routes.protocolRepair(ctx);
    if (routes.crossCheckRepair && msg.includes("Independent Oracle Cross-Check Repair")) return routes.crossCheckRepair(ctx);
    if (routes.phase4b && msg.includes("Phase 4b: Executable Oracle")) return routes.phase4b(ctx);
    return routes.spec(ctx);
  };
}

export const pyOracle = (valueExpr: string, preamble = "") =>
  [
    ...(preamble ? [preamble] : []),
    "import json, sys",
    "cases = json.loads(sys.stdin.read())['cases']",
    `print(json.dumps({'status': 'ok', 'results': [{'ok': True, 'value': ${valueExpr}} for c in cases]}))`,
  ].join("\n");

export const pyGen = (casesExpr: string, preamble: ReadonlyArray<string> = [], imports = "argparse, json") =>
  [
    `import ${imports}`,
    "ap = argparse.ArgumentParser(); ap.add_argument('--seed', required=True); ap.add_argument('--attempt', required=True); a = ap.parse_args()",
    ...preamble,
    `print(json.dumps({'cases': ${casesExpr}}))`,
  ].join("\n");

export const pythonShellCmd = (scriptPath: string) =>
  /^[A-Za-z0-9_./:@%+=,-]+$/u.test(scriptPath)
    ? `python3 ${scriptPath}`
    : `python3 '${scriptPath.replaceAll("'", "'\"'\"'")}'`;

export const lockWithRole = <K extends keyof LockFile["roles"]>(
  lock: LockFile,
  role: K,
  value: LockFile["roles"][K],
): LockFile => ({ ...lock, roles: { ...lock.roles, [role]: value } });

export function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

export function createBarrier(target = 2) {
  let count = 0;
  const gate = createDeferred<void>();
  return {
    arrive: () => {
      if ((count += 1) >= target) gate.resolve();
    },
    async waitOrFail(label: string, timeoutMs = 2_000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          gate.promise,
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error(`Sequential execution detected: ${label} did not overlap`)), timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

export async function catchError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

export function canonicalizeJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalizeJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalizeJson(o[k])}`).join(",")}}`;
}

export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export const extractProposalBlock = (msg: string, label: "A" | "B") =>
  msg.match(new RegExp(`#### Proposal ${label}\\n\`\`\`json\\n([\\s\\S]*?)\\n\`\`\``, "u"));

export const projectLaunches = (threads: ReadonlyArray<FakeThreadRecord>) =>
  threads.map((t) => ({
    clientRequestId: t.clientRequestId,
    provider: typeof t.modelSelection?.provider === "string" ? t.modelSelection.provider : undefined,
    model: typeof t.modelSelection?.model === "string" ? t.modelSelection.model : undefined,
  }));

export const sortByCid = <T extends { readonly clientRequestId?: string }>(list: ReadonlyArray<T>): T[] =>
  [...list].sort((a, b) => String(a.clientRequestId).localeCompare(String(b.clientRequestId)));

export interface StageHarnessOptions {
  readonly requestText?: string;
  readonly outputHandler?: FakeOutputHandler;
  readonly fake?: Omit<FakeT3Options, "outputHandler">;
  readonly autoInit?: boolean;
}

function buildHarness(
  env: ReturnType<typeof makeTempEnv>,
  fake: ReturnType<typeof startFakeT3Server>,
  client: McpClient,
  lock: LockFile,
) {
  const cid = (suffix: string) => `fullsend:${env.runPaths.runId}:${suffix}`;
  const baseParams = {
    runId: env.runPaths.runId,
    runDir: env.runPaths.runDir,
    repoRoot: env.repoDir,
    baseSha: env.repo.baseSha,
    expectedRequestSha256: env.requestSha256,
    lock,
    capabilities: DEFAULT_FAKE_CAPABILITIES,
    client,
  };
  const keyParams = (overrides: Partial<RunKeyStageParams> = {}): RunKeyStageParams => ({ ...baseParams, ...overrides });
  const reviewParams = (overrides: Partial<RunReviewLoopParams> = {}): RunReviewLoopParams => ({
    ...baseParams,
    headSha: env.repo.headSha1,
    ...overrides,
  });
  const replay = () => replayJournal(env.runPaths.journalPath).state;

  return {
    env,
    fake,
    client,
    lock,
    runId: env.runPaths.runId,
    runDir: env.runPaths.runDir,
    repoDir: env.repoDir,
    baseSha: env.repo.baseSha,
    headSha1: env.repo.headSha1,
    requestSha256: env.requestSha256,
    cid,
    commitFix: (label: string, content?: string) =>
      env.repo.commitChange("src/csv.ts", content ?? `export const parse = (s: string) => [s]; // ${label}\n`, label),
    async launchBuilder(projectId: string, title = "builder-session") {
      if (!fake.projects.has(projectId)) {
        fake.registerProject({ id: projectId, title: "builder", workspaceRoot: env.repoDir });
      }
      const launched = await client.callTool("t3_thread_launch", { projectId, title, message: "start" });
      const threadId = String(launched.threadId);
      return { threadId, record: fake.launchedThreads.find((t) => t.threadId === threadId)! };
    },
    keyParams,
    runKey: (overrides?: Partial<RunKeyStageParams>) => runKeyStage(keyParams(overrides)),
    runKeyForEnv: (other: ReturnType<typeof makeTempEnv>, overrides?: Partial<RunKeyStageParams>) =>
      runKeyStage(
        keyParams({
          runId: other.runPaths.runId,
          runDir: other.runPaths.runDir,
          repoRoot: other.repoDir,
          baseSha: other.repo.baseSha,
          expectedRequestSha256: other.requestSha256,
          ...overrides,
        }),
      ),
    reviewParams,
    runReview: (overrides?: Partial<RunReviewLoopParams>) => runReviewLoop(reviewParams(overrides)),
    replay,
    journal: () => parseJournalFile(env.runPaths.journalPath),
    checker: (role: string) => Object.values(replay().checkers).find((c) => c.role === role)!,
    project: (substr: string) => fake.createdProjects.find((p) => p.title.includes(substr))!,
    roleLaunch: (role: keyof LockFile["roles"], suffix: string) => ({
      clientRequestId: cid(`${suffix}:${env.repo.baseSha}`),
      provider: lock.roles[role].provider,
      model: lock.roles[role].model,
    }),
    disagreementId: (input: unknown, expectedA: unknown, expectedB: unknown, layer = "unit", rule = "R1") =>
      computeOracleDisagreementId({
        modelA: lock.roles.key_writer_a.model,
        modelB: lock.roles.key_writer_b.model,
        layer,
        input,
        ruleA: rule,
        expectedA,
        ruleB: rule,
        expectedB,
      }),
    injectWaitFault(roleSubstr: string, fault: FakeFault, extraMatch?: (t: FakeThreadRecord) => boolean) {
      fake.injectFault("t3_thread_wait", {
        ...fault,
        match: (_args, t) => Boolean(t?.title.includes(roleSubstr) && (!extraMatch || extraMatch(t))),
      });
    },
    injectWaitHold(roleSubstr: string, onFirst: () => void, remaining = 999, extraMatch?: (t: FakeThreadRecord) => boolean) {
      let seen = false;
      fake.injectFault("t3_thread_wait", {
        kind: "wait_timeout",
        remaining,
        match: (_args, t) => {
          if (!t?.title.includes(roleSubstr) || (extraMatch && !extraMatch(t))) return false;
          if (!seen) ((seen = true), onFirst());
          return true;
        },
      });
    },
    wrapClient(
      intercept: (
        name: string,
        args: Record<string, unknown>,
        thread: FakeThreadRecord | undefined,
        next: () => Promise<Record<string, unknown>>,
      ) => Promise<unknown>,
    ): McpToolCaller {
      return {
        callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
          const tid = typeof args.threadId === "string" ? args.threadId : "";
          const thread = tid ? fake.launchedThreads.find((t) => t.threadId === tid) : undefined;
          return intercept(name, args, thread, () => client.callTool(name, args)) as Promise<T>;
        },
      };
    },
  };
}

export type StageHarness = ReturnType<typeof buildHarness>;

export function setupTwoRoundReviewer(
  h: StageHarness,
  headSha2: string,
  opts: {
    readonly builderReply?: unknown;
    readonly round1Findings?: ReadonlyArray<ReviewerFinding>;
    readonly onRound1?: (prompt: string) => void;
    readonly onRound2?: (prompt: string) => void;
  } = {},
) {
  let calls = 0;
  h.fake.setOutputHandler((args) => {
    if (opts.builderReply !== undefined && typeof args.threadId === "string") return opts.builderReply;
    if (opts.builderReply !== undefined && !String(args.title ?? "").includes("reviewer")) return { status: "ready" };
    calls += 1;
    const prompt = String(args.message ?? "");
    if (calls === 1) {
      opts.onRound1?.(prompt);
      return makeChanges(h.baseSha, h.headSha1, opts.round1Findings ?? [makeBlocker("B1")]);
    }
    opts.onRound2?.(prompt);
    return makeApprove(h.baseSha, headSha2);
  });
  return { calls: () => calls };
}

export const withDocsHarness = <T>(
  runId: string,
  fn: (h: StageHarness) => Promise<T>,
  outputHandler: FakeOutputHandler = docsNoContractHandler,
): Promise<T> => withStageHarness(runId, { requestText: DOCS_REQUEST, outputHandler }, fn);

export async function withStageHarness<T>(
  runId: string,
  optsOrFn: StageHarnessOptions | ((h: StageHarness) => Promise<T>),
  maybeFn?: (h: StageHarness) => Promise<T>,
): Promise<T> {
  const opts: StageHarnessOptions = typeof optsOrFn === "function" ? {} : optsOrFn;
  const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn!;
  const { lock } = loadLockFile();
  const env = makeTempEnv(runId, opts.requestText ?? SAMPLE_REQUEST);
  const fake = startFakeT3Server({
    requireRegisteredProject: true,
    ...opts.fake,
    ...(opts.outputHandler ? { outputHandler: opts.outputHandler } : {}),
  });
  const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
  try {
    if (opts.autoInit !== false) await client.initialize();
    return await fn(buildHarness(env, fake, client, lock));
  } finally {
    await client.close();
    fake.stop();
    env.cleanup();
  }
}
