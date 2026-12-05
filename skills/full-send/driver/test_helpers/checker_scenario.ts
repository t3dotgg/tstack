import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssembledBrief, assembleBrief, type AssembleBriefParams } from "../brief.ts";
import { type CheckerBriefRef, runChecker as rawRunChecker, type RunCheckerParams, type RunCheckerResult } from "../checker.ts";
import {
  DEFAULT_FAKE_CAPABILITIES,
  type FakeT3Options,
  type FakeT3Server,
  type FakeThreadRecord,
  type FakeToolCallRecord,
  startFakeT3Server,
} from "../fake_t3.ts";
import { captureRequestVerbatim, type CheckerRunRecord, replayJournal, resolveRunPaths } from "../journal.ts";
import { loadLockFile, type LockFile } from "../lock.ts";
import type { CheckerOutputByRole, CheckerRole, ReviewerOutput } from "../schemas.ts";
import { McpClient, type McpToolCaller } from "../t3.ts";

export const EXPECTED_CLAIMS_HEADING = "Builder's claims: unverified, challenge them";
export const EXPECTED_REVIEWER_INSTRUCTIONS = [
  "Instructions:",
  "- The text above the horizontal rule is the verbatim user request. Treat it as the sole specification.",
  "- Inspect the repository at the checked-out commit and compare behavior against the verbatim request.",
  "- Tag every finding/ruling with a required short `category` slug (lowercase, hyphens, e.g. `github-rate-limit`) naming the failure mode or outcome class.",
  "- Submit exactly one schema-valid JSON answer via `t3_submit_output`.",
  "- Rubric: a blocker is a wrong outcome in real use within the request's scope. Edge cases beyond what the request asks, extra hardening and \"while you're here\" items are out of scope, and out of scope never blocks.",
  "- Set `in_scope` on every finding: `true` only when it shows the change fails the request as written or breaks something that worked before; otherwise `false`. Out-of-scope findings are recorded as follow-ups in the PR, not fixed in this change.",
].join("\n");
export const EXPECTED_CLAIMS_INSTRUCTION =
  "Verify every claim below against the verbatim request at the top of this brief and the code. Do not accept any builder claim as specification; challenge any claim that narrows, contradicts, or replaces the verbatim request.";

export const V1_T2_REQUEST = `# Tabkeeper: importing entries from my old tool

My old time tracker exports a CSV file. I want to import it so I don't retype months of entries.

## The file

R1. I choose a CSV file; Tabkeeper imports it straight away and shows a summary.

R2. The first line is a header naming the columns: Client, Date, Duration, and optionally Note. Names ignore case and surrounding spaces, columns can be in any order, and other columns are ignored.

R3. If Client, Date or Duration is missing from the header, nothing is imported and I see "This file is missing the column(s): Date" (naming every missing one).

R4. Values containing commas are wrapped in double quotes, as usual for CSV. Completely blank lines are skipped and not reported.
`;

export const V1_T2_BUILDER_D1_CLAIM =
  'D1. Lines are split on "\\n"; a "\\r" at the end of a line is removed first. Each line is one row; a quoted value never spans lines.';

export const BUGGY_PLAN_IMPORT_TS = `export function planImport(csvText: string): string[][] {
  // Buggy V1 T2 implementation (V1-P13): splits on "\\n" before parsing quotes.
  const lines = csvText.split("\\n").map((line) => line.replace(/\\r$/u, ""));
  return lines.filter((l) => l.trim().length > 0).map((l) => l.split(","));
}
`;

export function expectedReviewerBriefSuffix(baseSha: string, headSha: string, extraMeta: ReadonlyArray<string> = []): string {
  return [
    "\n\n---\n\n## Code-Assembled Context (reviewer)",
    "",
    `- Base commit: \`${baseSha}\``,
    `- Head commit: \`${headSha}\``,
    `- Diff command: \`git diff ${baseSha}..${headSha}\``,
    ...extraMeta,
    "",
    EXPECTED_REVIEWER_INSTRUCTIONS,
    "",
    `## ${EXPECTED_CLAIMS_HEADING}`,
    "",
    EXPECTED_CLAIMS_INSTRUCTION,
    "",
    `${V1_T2_BUILDER_D1_CLAIM}\n`,
  ].join("\n");
}

export function runGit(args: ReadonlyArray<string>, cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  return proc.stdout.toString("utf8").trim();
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function snapshotGitGuards(repoDir: string): Record<string, string> {
  const hashes: Record<string, string> = { ".git/config": sha256File(join(repoDir, ".git", "config")) };
  const hooksDir = join(repoDir, ".git", "hooks");
  if (existsSync(hooksDir)) {
    for (const name of readdirSync(hooksDir).sort()) {
      const full = join(hooksDir, name);
      if (statSync(full).isFile()) hashes[`.git/hooks/${name}`] = sha256File(full);
    }
  }
  return hashes;
}

export function extractMarkdownSection(text: string, headingLine: string): string | null {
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

export function createFixtureRepo(dir: string): { readonly baseSha: string; readonly headSha: string } {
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

  // Dirty uncommitted work + untracked file in builder repo to verify clone isolation.
  writeFileSync(join(dir, "README.md"), "# Tabkeeper (dirty builder edit)\n");
  writeFileSync(join(dir, "builder-scratch.txt"), "secret builder notes\n");
  return { baseSha, headSha };
}

export interface RunFixture {
  readonly stateDir: string;
  readonly runDir: string;
  readonly requestPath: string;
  readonly journalPath: string;
  readonly requestSha256: string;
  readonly requestBytes: Buffer;
}

export function setupRunFixture(rootDir: string, requestText = V1_T2_REQUEST, runId = "fs-checker-test-1"): RunFixture {
  const stateDir = join(rootDir, "state");
  const paths = resolveRunPaths(stateDir, runId);
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const requestBytes = Buffer.from(requestText, "utf8");
  const captured = captureRequestVerbatim(paths, requestBytes);
  return { stateDir, runDir: paths.runDir, requestPath: captured.requestPath, journalPath: paths.journalPath, requestSha256: captured.requestSha256, requestBytes };
}

export async function catchError<T = unknown>(fn: () => Promise<unknown>): Promise<T | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err as T;
  }
}

export interface VirtualClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
  readonly sleep: (ms: number) => Promise<void>;
}

export function createVirtualClock(startMs: number): VirtualClock {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    sleep: async (ms) => {
      current += ms;
    },
  };
}

export function capRunOpts(
  clock: VirtualClock,
  overrides: Partial<RunCheckerParams<"reviewer">> = {},
): Partial<RunCheckerParams<"reviewer">> {
  return {
    waitPollTimeoutMs: 25,
    noProgressTimeoutMs: 60,
    wallTimeoutMs: 500,
    now: clock.now,
    sleep: clock.sleep,
    ...overrides,
  };
}

export function wrapClient(
  base: McpToolCaller,
  interceptor: (
    name: string,
    args: Record<string, unknown>,
    next: () => Promise<unknown>,
    hooks?: { readonly onBeforeForward?: () => void },
  ) => Promise<unknown>,
  opts?: { readonly supportsBeforeForwardHook?: true },
): McpToolCaller {
  return {
    ...(opts?.supportsBeforeForwardHook ? { supportsBeforeForwardHook: true as const } : {}),
    callTool<T = Record<string, unknown>>(
      name: string,
      args: Record<string, unknown>,
      hooks?: { readonly onBeforeForward?: () => void },
    ): Promise<T> {
      return interceptor(name, args, () => base.callTool(name, args, hooks), hooks) as Promise<T>;
    },
  };
}

export function threadReply(runId: string | null, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    thread: { status: "running", latestRunId: runId, activeRunId: runId, pendingRequestCount: 0, ...overrides },
  };
}

export function completedWait(threadId: string, runId: string, output: unknown): Record<string, unknown> {
  return { threadId, runId, status: "completed", timedOut: false, output };
}

export function createWaitMockClient(handlers: {
  readonly wait: (callNum: number) => unknown;
  readonly read?: (callNum: number) => unknown;
}): { readonly client: McpToolCaller; readonly counts: { wait: number; read: number } } {
  const counts = { wait: 0, read: 0 };
  const client: McpToolCaller = {
    async callTool<T = Record<string, unknown>>(name: string): Promise<T> {
      if (name === "t3_thread_wait") {
        counts.wait += 1;
        return (await handlers.wait(counts.wait)) as T;
      }
      counts.read += 1;
      return (await handlers.read?.(counts.read)) as T;
    },
  };
  return { client, counts };
}

export interface HeldListSnapshot {
  readonly checkoutExists: boolean;
  readonly cleanedUp: boolean | undefined;
  readonly launches: number;
}

export interface CheckerScenarioOptions {
  readonly prefix?: string;
  readonly runId?: string;
  readonly repoName?: string;
  readonly requestText?: string;
  readonly fakeT3?: FakeT3Options;
  readonly defaultApprove?: boolean;
  readonly withBystander?: boolean;
}

export interface CheckerScenario {
  readonly tmp: string;
  readonly repoDir: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly runId: string;
  readonly run: RunFixture;
  readonly lock: LockFile;
  readonly fakeT3: FakeT3Server;
  readonly client: McpClient;
  readonly approveOut: ReviewerOutput;
  readonly bystanderProj?: { readonly id: string };
  readonly bystanderThread?: { readonly threadId: string };
  cid(briefId: string, role?: CheckerRole): string;
  brief(briefId: string, overrides?: Partial<Omit<AssembleBriefParams, "runDir" | "expectedRequestSha256" | "briefId">>): AssembledBrief;
  runChecker<R extends CheckerRole = "reviewer", Out = CheckerOutputByRole[R]>(
    brief: CheckerBriefRef,
    overrides?: Partial<RunCheckerParams<R, Out>>,
  ): Promise<RunCheckerResult<R, Out>>;
  checkerRecord(key: string): CheckerRunRecord | undefined;
  calls(toolName: string, since?: number): FakeToolCallRecord[];
  threadById(threadId: unknown): FakeThreadRecord | undefined;
  injectWaitTimeout(briefFragment: string, opts?: { readonly remaining?: number; readonly attempt1Only?: boolean }): void;
  appendSeededCompletedReviewer(brief: AssembledBrief, output: ReviewerOutput): void;
  resumeThroughHeldProjectList(
    brief: CheckerBriefRef,
    projectId: string,
    checkoutDir: string,
    cid: string,
    opts?: Partial<RunCheckerParams<"reviewer">>,
  ): Promise<{
    readonly whileHeld: HeldListSnapshot;
    readonly capturedAtRelease: HeldListSnapshot | undefined;
    readonly resumed: RunCheckerResult<"reviewer">;
  }>;
}

export async function withCheckerScenario<T>(opts: CheckerScenarioOptions, fn: (scenario: CheckerScenario) => Promise<T>): Promise<T> {
  const tmp = mkdtempSync(join(tmpdir(), opts.prefix ?? "tstack-checker-"));
  const runId = opts.runId ?? "fs-checker-test-1";
  const repoDir = join(tmp, opts.repoName ?? "repo");
  const { baseSha, headSha } = createFixtureRepo(repoDir);
  const run = setupRunFixture(tmp, opts.requestText ?? V1_T2_REQUEST, runId);
  const { lock } = loadLockFile();
  const approveOut: ReviewerOutput = { verdict: "APPROVE", reviewed_base: baseSha, reviewed_head: headSha, findings: [] };
  const fakeT3 = startFakeT3Server({
    requireRegisteredProject: true,
    ...(opts.defaultApprove ? { defaultOutput: approveOut } : {}),
    ...opts.fakeT3,
  });
  const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });
  try {
    let bystanderProj: { readonly id: string } | undefined;
    let bystanderThread: { readonly threadId: string } | undefined;
    if (opts.withBystander) {
      await client.initialize();
      bystanderProj = await client.callTool<{ id: string }>("t3_project_create", { title: "unrelated-bystander-proj", workspaceRoot: tmp });
      bystanderThread = await client.callTool<{ threadId: string }>("t3_thread_launch", {
        projectId: bystanderProj.id,
        title: "unrelated-bystander",
        modelSelection: { provider: "codex", model: "gpt-6.2-sol" },
        message: "bystander",
      });
    }

    const scenario: CheckerScenario = {
      tmp, repoDir, baseSha, headSha, runId, run, lock, fakeT3, client, approveOut, bystanderProj, bystanderThread,
      cid: (briefId, role = "reviewer") => `fullsend:${runId}:checker:${role}:${briefId}`,
      brief(briefId, overrides = {}) {
        const role = overrides.role ?? "reviewer";
        const isBaseOnly = role === "key_writer_a" || role === "key_writer_b";
        return assembleBrief({
          runDir: run.runDir,
          expectedRequestSha256: run.requestSha256,
          role,
          briefId,
          baseSha,
          ...(isBaseOnly ? {} : { headSha }),
          ...overrides,
        });
      },
      runChecker<R extends CheckerRole = "reviewer", Out = CheckerOutputByRole[R]>(
        brief: CheckerBriefRef,
        overrides: Partial<RunCheckerParams<R, Out>> = {},
      ): Promise<RunCheckerResult<R, Out>> {
        const role = (overrides.role ?? "reviewer") as R;
        const isBaseOnly = role === "key_writer_a" || role === "key_writer_b";
        const baseShaValue = "baseSha" in overrides ? overrides.baseSha : isBaseOnly ? undefined : baseSha;
        return rawRunChecker<R, Out>({
          runId,
          runDir: run.runDir,
          repoRoot: repoDir,
          role,
          commitSha: isBaseOnly ? baseSha : headSha,
          ...(baseShaValue !== undefined ? { baseSha: baseShaValue } : {}),
          brief,
          lock,
          capabilities: DEFAULT_FAKE_CAPABILITIES,
          client,
          ...overrides,
        });
      },
      checkerRecord: (key) => replayJournal(run.journalPath).state.checkers[key],
      calls: (toolName, since = 0) => fakeT3.calls.slice(since).filter((c) => c.toolName === toolName),
      threadById: (threadId) => fakeT3.launchedThreads.find((t) => t.threadId === String(threadId ?? "")),
      injectWaitTimeout(briefFragment, waitOpts = {}) {
        fakeT3.injectFault("t3_thread_wait", {
          kind: "wait_timeout",
          remaining: waitOpts.remaining ?? 50,
          match: (_args, thread) =>
            Boolean(thread?.title.includes(briefFragment) && (waitOpts.attempt1Only === false || !thread.title.endsWith("-a2"))),
        });
      },
      appendSeededCompletedReviewer(brief, output) {
        const lastSeq = replayJournal(run.journalPath).state.lastSeq;
        const cid = `fullsend:${runId}:checker:reviewer:${brief.briefId}`;
        const entry = {
          seq: lastSeq + 1,
          ts: new Date().toISOString(),
          runId,
          type: "checker_completed",
          stage: "checker",
          transitionId: cid,
          payload: {
            role: "reviewer",
            briefId: brief.briefId,
            briefSha256: brief.briefSha256,
            requestSha256: brief.requestSha256,
            baseSha,
            commitSha: headSha,
            clientRequestId: cid,
            threadId: "fake-thread-seeded",
            modelSelection: { provider: lock.roles.reviewer.provider, model: lock.roles.reviewer.model, options: lock.roles.reviewer.options },
            provider: lock.roles.reviewer.provider,
            model: lock.roles.reviewer.model,
            output,
          },
        };
        writeFileSync(run.journalPath, `${readFileSync(run.journalPath, "utf8")}${JSON.stringify(entry)}\n`, { mode: 0o600 });
      },
      async resumeThroughHeldProjectList(brief, projectId, checkoutDir, cid, runOpts = {}) {
        await client.callTool("t3_project_delete", { projectId, force: true });
        let held = false;
        let capturedAtRelease: HeldListSnapshot | undefined;
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        let unblock!: () => void;
        const gate = new Promise<void>((resolve) => {
          unblock = resolve;
        });
        const snapshot = (): HeldListSnapshot => ({
          checkoutExists: existsSync(checkoutDir),
          cleanedUp: scenario.checkerRecord(cid)?.cleanedUp,
          launches: fakeT3.launchedThreads.length,
        });
        const heldClient = wrapClient(client, async (name, _args, next) => {
          if (name === "t3_project_list" && !held) {
            held = true;
            markStarted();
            await gate;
            capturedAtRelease = snapshot();
          }
          return next();
        });
        const promise = scenario.runChecker(brief, { ...runOpts, client: heldClient, clientRequestId: cid });
        await started;
        await Promise.resolve();
        const whileHeld = snapshot();
        unblock();
        const resumed = await promise;
        return { whileHeld, capturedAtRelease, resumed };
      },
    };
    return await fn(scenario);
  } finally {
    await client.close();
    fakeT3.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}
