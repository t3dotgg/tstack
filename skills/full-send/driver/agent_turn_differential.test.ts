// Step 7 trace differential. The legacy builder-turn runners below are copied verbatim from main at
// abd284d (only renamed with a `legacy` prefix). Each scenario drives the legacy runner and the new
// runAgentTurn-based runner with the same fake-T3 script on identical fresh repos, and requires the
// same T3 tool calls (name and arguments, request IDs included), the same progress updates and the
// same outcome.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBuilderIntegrityRubricSection,
  buildLockedEntryPointBuilderSection,
  buildOwnerClarificationsSection,
} from "./brief.ts";
import { DEFAULT_FAKE_CAPABILITIES, type FakeT3Server, startFakeT3Server } from "./fake_t3.ts";
import type { JournalStage } from "./journal.ts";
import { loadLockFile, type LockFile } from "./lock.ts";
import {
  BUILD_OUTPUT_SCHEMA,
  type BuildContext,
  type BuilderProgressUpdate,
  type BuilderRecoveryPhase,
  BuilderInvalidOutputError,
  type BuildOutput,
  FIX_OUTPUT_SCHEMA,
  isTypeScriptStarterRepo,
  type PipelineFixContext,
  type PipelineFixOutput,
  runDefaultT3Build,
  runDefaultT3Fix,
  validateBuilderTurnSubmission,
} from "./pipeline.ts";
import { getBuilderReplyOutputSchema, type ReviewerOutput, type RunnerDescriptor } from "./schemas.ts";
import { BuilderReplyTerminalError, type RequestBuilderReplyViaT3Params, requestBuilderReplyViaT3 } from "./stages.ts";
import {
  launchGuardedThread,
  McpClient,
  type McpToolCaller,
  type OrchestratorCapabilities,
  ThreadStalledError,
  waitWithStallDetection,
} from "./t3.ts";
import { createT3Port, type T3ThreadWaitReply } from "./t3_port.ts";

const TERMINAL_FAILED_RUN_STATUSES = new Set(["failed", "cancelled", "interrupted", "rolled_back", "error"]);

// ---- Legacy runners (verbatim from abd284d) ----

function legacyBuildBuilderRepairPrompt(params: {
  readonly stageLabel: string;
  readonly defect: string;
}): string {
  return [
    `### Invalid Output / Working Tree Defect (${params.stageLabel} — Same-Thread Repair Turn)`,
    "",
    "Your previous submission was rejected with the following defect(s):",
    `- ${params.defect}`,
    "",
    "Fix every defect above now:",
    "- Ensure your changes are committed cleanly on your feature branch (never on the base branch, no uncommitted/untracked files). The driver derives `head_sha` and `branch` directly from `git rev-parse`; do NOT include `head_sha` or `branch` in your JSON.",
    "- If submitting `grade_runner`, supply ONLY `{ \"runtime\", \"entry\", \"args\" }` where `args` contains only extra arguments (use `[]` when none are needed; do NOT repeat `runtime`, `\"run\"`, or `entry`, and do NOT use `argv`). Pass `null` if no contract entry point applies or if unchanged.",
    "- Submit your corrected `{ \"claims\": [...], \"grade_runner\": ... }` via `t3_submit_output`.",
  ].join("\n");
}

async function legacyExecuteBuilderTurnWithRecovery(params: {
  readonly runId: string;
  readonly stage: JournalStage;
  readonly waitStage: string;
  readonly label: string;
  readonly client: McpToolCaller;
  readonly lock: LockFile;
  readonly capabilities?: OrchestratorCapabilities;
  readonly projectId?: string;
  readonly runtimeMode?: "auto" | "full-access";
  readonly waitPollTimeoutMs?: number;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly baseBranch: string;
  readonly priorHeadSha?: string;
  readonly expectedBranch?: string;
  readonly baseClientRequestId: string;
  readonly outputSchema: Record<string, unknown>;
  readonly initialDispatch: () => Promise<{ readonly threadId: string; readonly threadRunId?: string }>;
  readonly buildFreshRetryPrompt: (defect: string) => string;
  readonly retryTitle: string;
  readonly existingThreadId?: string;
  readonly existingThreadRunId?: string;
  readonly existingRecoveryPhase?: BuilderRecoveryPhase;
  readonly existingFirstThreadId?: string;
  readonly existingFirstError?: string;
  readonly onProgress?: (update: BuilderProgressUpdate) => void;
}): Promise<{
  readonly headSha: string;
  readonly branch: string;
  readonly claims: string[];
  readonly gradeRunner?: RunnerDescriptor;
  readonly threadId: string;
  readonly threadRunId?: string;
}> {
  let phase: BuilderRecoveryPhase = params.existingRecoveryPhase ?? "initial";
  let threadId = params.existingThreadId;
  let threadRunId = params.existingThreadRunId;
  let firstThreadId = params.existingFirstThreadId ?? params.existingThreadId;
  let firstError = params.existingFirstError;

  const waitAndValidate = async (tid: string, rid: string | undefined) => {
    let waited: T3ThreadWaitReply;
    try {
      waited = await waitWithStallDetection(params.client, {
        threadId: tid,
        runId: rid,
        untilOutput: true,
        failFastOnIdleMissingOutput: true,
        timeoutMs: params.lock.roles.builder.timeoutMs,
        ...(params.waitPollTimeoutMs !== undefined ? { pollCapMs: params.waitPollTimeoutMs } : {}),
        stage: params.waitStage,
      });
    } catch (waitErr) {
      if (waitErr instanceof ThreadStalledError && waitErr.idleMissingOutput === true) {
        return {
          ok: false as const,
          error: "Builder turn completed without submitting required structured output via t3_submit_output.",
        };
      }
      throw waitErr;
    }
    return validateBuilderTurnSubmission({
      waited,
      label: params.label,
      repoRoot: params.repoRoot,
      baseSha: params.baseSha,
      baseBranch: params.baseBranch,
      priorHeadSha: params.priorHeadSha,
      expectedBranch: params.expectedBranch,
    });
  };

  if (phase === "initial") {
    if (!threadId || !threadRunId) {
      const dispatched = await params.initialDispatch();
      threadId = dispatched.threadId;
      threadRunId = dispatched.threadRunId;
      firstThreadId = firstThreadId ?? threadId;
      params.onProgress?.({
        threadId,
        ...(threadRunId ? { threadRunId } : {}),
        recoveryPhase: "initial",
        firstThreadId,
      });
    }
    const res1 = await waitAndValidate(threadId, threadRunId);
    if (res1.ok) {
      return { ...res1, threadId, threadRunId };
    }
    firstError = res1.error;
    // Step 1: One same-thread repair turn naming the exact defect.
    const repairSent = await createT3Port(params.client).sendThread({
      threadId,
      mode: "queue",
      clientRequestId: `${params.baseClientRequestId}:repair`,
      outputSchema: params.outputSchema,
      message: legacyBuildBuilderRepairPrompt({ stageLabel: params.waitStage, defect: res1.error }),
    });
    threadRunId = repairSent.runId;
    phase = "repair";
    params.onProgress?.({
      threadId,
      ...(threadRunId ? { threadRunId } : {}),
      recoveryPhase: "repair",
      firstThreadId: firstThreadId ?? threadId,
      firstError,
    });
  }

  let repairDefect = firstError ?? "Previous builder turn produced invalid output.";
  if (phase === "repair") {
    if (!threadId) {
      throw new Error(`Cannot wait on builder repair turn for '${params.waitStage}' without threadId.`);
    }
    const res2 = await waitAndValidate(threadId, threadRunId);
    if (res2.ok) {
      return { ...res2, threadId, threadRunId };
    }
    repairDefect = res2.error;
    // Step 2: One fresh retry (fresh thread when projectId+capabilities are available, else fresh queued turn).
    const retryCid = `${params.baseClientRequestId}:retry`;
    const retryMessage = params.buildFreshRetryPrompt(repairDefect);
    if (params.projectId && params.capabilities) {
      const launched = await launchGuardedThread(params.client, params.capabilities, {
        title: params.retryTitle,
        projectId: params.projectId,
        modelSelection: params.lock.roles.builder,
        clientRequestId: retryCid,
        runtimeMode: params.runtimeMode ?? "full-access",
        workspaceStrategy: { type: "root" },
        outputSchema: params.outputSchema,
        message: retryMessage,
      });
      const retryThreadId = launched.threadId ?? "";
      if (!retryThreadId) {
        throw new Error(`t3_thread_launch for builder retry (${params.waitStage}) returned no threadId.`);
      }
      threadId = retryThreadId;
      threadRunId = launched.runId;
    } else {
      const retrySent = await createT3Port(params.client).sendThread({
        threadId,
        mode: "queue",
        clientRequestId: retryCid,
        outputSchema: params.outputSchema,
        message: retryMessage,
      });
      threadRunId = retrySent.runId;
    }
    phase = "retry";
    params.onProgress?.({
      threadId,
      ...(threadRunId ? { threadRunId } : {}),
      recoveryPhase: "retry",
      firstThreadId: firstThreadId ?? threadId,
      firstError,
    });
  }

  if (!threadId) {
    throw new Error(`Cannot wait on builder fresh retry for '${params.waitStage}' without threadId.`);
  }
  const res3 = await waitAndValidate(threadId, threadRunId);
  if (res3.ok) {
    return { ...res3, threadId, threadRunId };
  }

  // Step 3: Resumable stop (NEVER a raw throw / unclassified_stage_error / run_failed).
  const question = `Builder failed to produce valid committed output in stage '${params.waitStage}' after a same-thread repair turn and one fresh retry (${res3.error}). Inspect thread ${threadId} (initial thread ${firstThreadId ?? threadId}) and resume with \`fullsend resume ${params.runId}\`.`;
  throw new BuilderInvalidOutputError({
    stage: params.stage,
    threadId,
    firstThreadId: firstThreadId ?? threadId,
    lastError: res3.error,
    ...(firstError ? { firstError } : {}),
    question,
  });
}

async function legacyRunDefaultT3Build(ctx: BuildContext): Promise<BuildOutput> {
  const requestText = readFileSync(ctx.requestPath, "utf8");
  const baseClientRequestId =
    ctx.resumedCycle && ctx.resumedCycle > 0
      ? `fullsend:${ctx.runId}:build:resumed-${ctx.resumedCycle}`
      : `fullsend:${ctx.runId}:build`;

  const buildPrompt = (extraRetryDefect?: string): string => {
    const promptLines = [
      requestText,
      "",
      "---",
      "",
      "## Driven Build Instructions",
      "",
      `- Base commit: \`${ctx.baseSha}\` (base branch: \`${ctx.baseBranch}\`)`,
      "- Create a dedicated feature branch (never commit directly to the base/default branch) and commit your changes cleanly.",
      "- Do NOT skip required stages, close review blockers, or record gate receipts directly.",
      "- Code derives `head_sha` and `branch` directly from `git rev-parse` in the repo; submit ONLY labelled `claims` and `grade_runner` (or `null` when no contract entry point was locked) via `t3_submit_output`.",
      "",
      buildBuilderIntegrityRubricSection(),
    ];
    if (ctx.lockedKeySpec) {
      promptLines.push(
        "",
        buildLockedEntryPointBuilderSection({
          gradeMode: ctx.lockedKeySpec.gradeMode,
          entryPoint: ctx.lockedKeySpec.entryPoint,
          rules: ctx.lockedKeySpec.rules,
          publicFixtures: ctx.lockedKeySpec.publicFixtures,
          isTypeScriptRepo: isTypeScriptStarterRepo(ctx.repoRoot, ctx.baseSha),
        }),
      );
    }
    const ownerSection = ctx.ownerClarifications
      ? buildOwnerClarificationsSection(ctx.ownerClarifications)
      : undefined;
    if (ownerSection) {
      promptLines.push("", ownerSection);
    }
    if (extraRetryDefect) {
      promptLines.push(
        "",
        "### Previous Builder Attempt Failed Validation (Fresh Retry)",
        "",
        `The previous attempt failed validation with: ${extraRetryDefect}`,
        "Check git status/branch/HEAD in the repo, fix the defect cleanly on a dedicated feature branch, commit your work, and submit valid `{ \"claims\", \"grade_runner\" }` via `t3_submit_output`.",
      );
    }
    return promptLines.join("\n");
  };

  const result = await legacyExecuteBuilderTurnWithRecovery({
    runId: ctx.runId,
    stage: "build",
    waitStage: "build",
    label: "builder",
    client: ctx.client,
    lock: ctx.lock,
    capabilities: ctx.capabilities,
    projectId: ctx.projectId,
    runtimeMode: ctx.runtimeMode ?? "full-access",
    waitPollTimeoutMs: ctx.waitPollTimeoutMs,
    repoRoot: ctx.repoRoot,
    baseSha: ctx.baseSha,
    baseBranch: ctx.baseBranch,
    baseClientRequestId,
    outputSchema: BUILD_OUTPUT_SCHEMA,
    initialDispatch: async () => {
      const launched = await launchGuardedThread(ctx.client, ctx.capabilities, {
        title: `fullsend-build-${ctx.runId}`,
        projectId: ctx.projectId,
        modelSelection: ctx.lock.roles.builder,
        clientRequestId: baseClientRequestId,
        runtimeMode: ctx.runtimeMode ?? "full-access",
        workspaceStrategy: { type: "root" },
        outputSchema: BUILD_OUTPUT_SCHEMA,
        message: buildPrompt(),
      });
      const tid = launched.threadId ?? "";
      if (!tid) throw new Error("t3_thread_launch for builder returned no threadId.");
      return { threadId: tid, threadRunId: launched.runId };
    },
    buildFreshRetryPrompt: (defect) => buildPrompt(defect),
    retryTitle: `fullsend-build-${ctx.runId}-retry`,
    existingThreadId: ctx.existingThreadId,
    existingThreadRunId: ctx.existingThreadRunId,
    existingRecoveryPhase: ctx.existingRecoveryPhase,
    existingFirstThreadId: ctx.existingFirstThreadId,
    existingFirstError: ctx.existingFirstError,
    onProgress: ctx.onThreadStarted,
  });

  return {
    headSha: result.headSha,
    branch: result.branch,
    baseBranch: ctx.baseBranch,
    threadId: result.threadId,
    threadRunId: result.threadRunId,
    claims: result.claims,
    ...(result.gradeRunner ? { gradeRunner: result.gradeRunner } : {}),
  };
}

async function legacyRunDefaultT3Fix(ctx: PipelineFixContext): Promise<PipelineFixOutput> {
  const initialThreadId = ctx.existingThreadId ?? ctx.builderThreadId;
  if (!initialThreadId) {
    throw new Error(`Cannot run default T3 fix for stage '${ctx.stage}' without builderThreadId.`);
  }
  const rawBaseCid =
    ctx.clientRequestId ?? `fullsend:${ctx.runId}:fix:${ctx.stage}:${ctx.attempt}:${ctx.headSha}`;
  const baseClientRequestId =
    ctx.resumedCycle && ctx.resumedCycle > 0 ? `${rawBaseCid}:resumed-${ctx.resumedCycle}` : rawBaseCid;

  const buildFixPrompt = (extraRetryDefect?: string): string => {
    const lines = [
      `## Fix Required (${ctx.stage}, attempt ${ctx.attempt})`,
      "",
      `- Current head: \`${ctx.headSha}\` on branch \`${ctx.branch}\``,
      "",
      ctx.feedback,
    ];
    if (ctx.stage === "grade" && ctx.lockedKeySpec) {
      lines.push(
        "",
        buildLockedEntryPointBuilderSection({
          gradeMode: ctx.lockedKeySpec.gradeMode,
          entryPoint: ctx.lockedKeySpec.entryPoint,
          rules: ctx.lockedKeySpec.rules,
          publicFixtures: ctx.lockedKeySpec.publicFixtures,
          isTypeScriptRepo: isTypeScriptStarterRepo(ctx.repoRoot, ctx.baseSha),
        }),
      );
    }
    if (extraRetryDefect) {
      lines.push(
        "",
        buildBuilderIntegrityRubricSection(),
        "",
        "### Previous Fix Attempt Failed Validation (Fresh Retry)",
        "",
        `The previous fix attempt failed validation with: ${extraRetryDefect}`,
        `Inspect branch \`${ctx.branch}\` in \`${ctx.repoRoot}\`, resolve the defect cleanly, and commit your fix.`,
      );
    }
    lines.push(
      "",
      "Commit your fix cleanly on the branch. Code derives the new `head_sha` and `branch` directly from `git rev-parse`; submit ONLY updated `claims` and `grade_runner` (or `null` if unchanged) via `t3_submit_output`.",
    );
    return lines.join("\n");
  };

  const result = await legacyExecuteBuilderTurnWithRecovery({
    runId: ctx.runId,
    stage: ctx.stage,
    waitStage: `fix:${ctx.stage}`,
    label: "fix",
    client: ctx.client,
    lock: ctx.lock,
    capabilities: ctx.capabilities,
    projectId: ctx.projectId,
    runtimeMode: ctx.runtimeMode ?? "full-access",
    waitPollTimeoutMs: ctx.waitPollTimeoutMs,
    repoRoot: ctx.repoRoot,
    baseSha: ctx.baseSha,
    baseBranch: ctx.baseBranch ?? "main",
    priorHeadSha: ctx.headSha,
    expectedBranch: ctx.branch,
    baseClientRequestId,
    outputSchema: FIX_OUTPUT_SCHEMA,
    initialDispatch: async () => {
      const sent = await createT3Port(ctx.client).sendThread({
        threadId: initialThreadId,
        mode: "queue",
        clientRequestId: baseClientRequestId,
        outputSchema: FIX_OUTPUT_SCHEMA,
        message: buildFixPrompt(),
      });
      return { threadId: initialThreadId, threadRunId: sent.runId };
    },
    buildFreshRetryPrompt: (defect) => buildFixPrompt(defect),
    retryTitle: `fullsend-fix-${ctx.runId}-${ctx.stage}-${ctx.attempt}-retry`,
    existingThreadId: ctx.existingThreadRunId ? initialThreadId : undefined,
    existingThreadRunId: ctx.existingThreadRunId,
    existingRecoveryPhase: ctx.existingRecoveryPhase,
    existingFirstThreadId: ctx.existingFirstThreadId ?? initialThreadId,
    existingFirstError: ctx.existingFirstError,
    onProgress: ctx.onDispatched,
  });

  return {
    headSha: result.headSha,
    threadId: result.threadId,
    claims: result.claims,
    ...(result.gradeRunner ? { gradeRunner: result.gradeRunner } : {}),
  };
}

function legacyFormatBuilderReplyPrompt(
  round: number,
  headSha: string,
  reviewOutput: ReviewerOutput,
  generalRuleInstruction?: string,
): string {
  const lines = [
    `## Review Round ${round} Findings (head \`${headSha}\`)`,
    "",
    "Respond to every finding below using `t3_submit_output` matching the required JSON schema:",
    "- For `blocker` findings: `action` MUST be `\"fix\"` or `\"dispute\"` (with a non-empty `reason`). Declining a blocker is forbidden.",
    "- For `should` and `nit` findings: `action` may be `\"fix\"`, `\"dispute\"`, or `\"decline\"` (dispute/decline require a non-empty `reason`).",
    "- Include every finding ID exactly once.",
    "",
  ];
  if (generalRuleInstruction?.trim()) {
    lines.push(`**Required general rule:** ${generalRuleInstruction.trim()}`, "");
  }
  for (const f of reviewOutput.findings) {
    const loc = f.line !== null ? `${f.file}:${f.line}` : f.file;
    lines.push(`- [${f.id}] (${f.severity}, category=${f.category}) ${loc}: ${f.summary}`);
  }
  return `${lines.join("\n")}\n`;
}

async function legacyRequestBuilderReplyViaT3(params: RequestBuilderReplyViaT3Params): Promise<unknown> {
  const outputSchema = getBuilderReplyOutputSchema(params.reviewOutput.findings);
  const attempt = params.attempt ?? 1;
  const clientRequestId =
    params.clientRequestId?.trim() ||
    `fullsend:${params.runId}:builder-reply:round-${params.round}:${params.headSha}:attempt-${attempt}`;
  const sent = await createT3Port(params.client).sendThread({
    threadId: params.threadId,
    mode: "queue",
    clientRequestId,
    outputSchema,
    message: legacyFormatBuilderReplyPrompt(
      params.round,
      params.headSha,
      params.reviewOutput,
      params.generalRuleInstruction,
    ),
  });
  const sentRunId = sent.runId;

  const totalTimeoutMs = params.timeoutMs ?? 600_000;
  const pollCapMs = params.waitPollTimeoutMs ?? Math.min(30_000, totalTimeoutMs);
  const waited = await waitWithStallDetection(params.client, {
    threadId: params.threadId,
    runId: sentRunId,
    untilOutput: true,
    timeoutMs: totalTimeoutMs,
    pollCapMs,
    stage: `review:round-${params.round}:builder-reply`,
    timeoutMessage: `Builder reply timed out on round ${params.round} (threadId=${params.threadId}, runId=${sentRunId ?? "latest"}).`,
  });

  if (waited.status && waited.status !== "completed") {
    if (TERMINAL_FAILED_RUN_STATUSES.has(waited.status)) {
      throw new BuilderReplyTerminalError(params.threadId, waited.status);
    }
    throw new Error(
      `Builder reply thread '${params.threadId}' ended with non-completed status '${waited.status}'.`,
    );
  }
  return waited.output;
}

// ---- Differential harness ----

const RUN = "fs-step7-differential";
const CID_PREFIX = `fullsend:${RUN}:`;
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "step7",
  GIT_AUTHOR_EMAIL: "step7@example.invalid",
  GIT_COMMITTER_NAME: "step7",
  GIT_COMMITTER_EMAIL: "step7@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

// What the fake agent does in the repo when a turn with a matching request ID runs.
type Action = "commit" | "none" | "null" | "dirty" | "reply";

function act(repo: string, action: Action, n: number): unknown {
  switch (action) {
    case "commit":
      git(repo, "checkout", "-q", "-B", "feat/x");
      writeFileSync(join(repo, `change-${n}.txt`), `change ${n}\n`);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", `change ${n}`);
      return { claims: [`change ${n}`], grade_runner: null };
    case "none":
      return { claims: ["claimed without committing"], grade_runner: null };
    case "null":
      return null;
    case "dirty":
      writeFileSync(join(repo, `untracked-${n}.txt`), "x\n");
      return { claims: [], grade_runner: null };
    case "reply":
      return { responses: [{ finding_id: "F1", action: "fix", reason: "" }] };
  }
}

interface Env {
  readonly repo: string;
  readonly baseSha: string;
  readonly fake: FakeT3Server;
  readonly client: McpToolCaller;
  readonly lock: LockFile;
  readonly requestPath: string;
  readonly progress: BuilderProgressUpdate[];
  seed?: { readonly threadId: string; readonly runId?: string };
  headSha?: string;
}

type Impl = "legacy" | "new";

interface Scenario {
  readonly name: string;
  readonly script: ReadonlyArray<readonly [RegExp, Action]>;
  readonly setup?: (env: Env) => Promise<void>;
  readonly run: (env: Env, impl: Impl) => Promise<unknown>;
  // Request IDs of every launch and send, to pin which ladder path the scenario exercised.
  readonly expectCids: ReadonlyArray<string>;
}

const { lock: baseLock } = loadLockFile();
const LOCK: LockFile = {
  ...baseLock,
  roles: { ...baseLock.roles, builder: { ...baseLock.roles.builder, timeoutMs: 5_000 } },
};

async function seedThread(env: Env, action?: Action): Promise<void> {
  const launched = await launchGuardedThread(env.client, DEFAULT_FAKE_CAPABILITIES, {
    title: "seed",
    projectId: "proj-step7",
    modelSelection: env.lock.roles.builder,
    clientRequestId: action ? `seed:${action}` : "seed",
    runtimeMode: "full-access",
    workspaceStrategy: { type: "root" },
    ...(action ? { outputSchema: BUILD_OUTPUT_SCHEMA, message: "seed turn" } : {}),
  });
  env.seed = { threadId: launched.threadId ?? "", ...(launched.runId ? { runId: launched.runId } : {}) };
}

async function featureHead(env: Env): Promise<void> {
  git(env.repo, "checkout", "-q", "-b", "feat/x");
  writeFileSync(join(env.repo, "feature.txt"), "feature\n");
  git(env.repo, "add", "-A");
  git(env.repo, "commit", "-q", "-m", "feature");
  env.headSha = git(env.repo, "rev-parse", "HEAD");
  await seedThread(env);
}

function buildCtx(env: Env, extra: Partial<BuildContext> = {}): BuildContext {
  return {
    runId: RUN,
    runDir: env.repo,
    repoRoot: env.repo,
    baseSha: env.baseSha,
    baseBranch: "main",
    requestPath: env.requestPath,
    requestSha256: "0".repeat(64),
    projectId: "proj-step7",
    lock: env.lock,
    capabilities: DEFAULT_FAKE_CAPABILITIES,
    client: env.client,
    waitPollTimeoutMs: 50,
    onThreadStarted: (u) => env.progress.push(u),
    ...extra,
  };
}

function fixCtx(env: Env, extra: Partial<PipelineFixContext> = {}): PipelineFixContext {
  return {
    runId: RUN,
    stage: "proof",
    attempt: 1,
    repoRoot: env.repo,
    baseSha: env.baseSha,
    baseBranch: "main",
    headSha: env.headSha ?? "",
    branch: "feat/x",
    builderThreadId: env.seed?.threadId,
    feedback: "Proof failed: fix it.",
    client: env.client,
    lock: env.lock,
    waitPollTimeoutMs: 50,
    onDispatched: (u) => env.progress.push(u),
    ...extra,
  };
}

const build = (env: Env, impl: Impl, extra: Partial<BuildContext> = {}): Promise<BuildOutput> =>
  impl === "legacy" ? legacyRunDefaultT3Build(buildCtx(env, extra)) : runDefaultT3Build(buildCtx(env, extra));
const fix = (env: Env, impl: Impl, extra: Partial<PipelineFixContext> = {}): Promise<PipelineFixOutput> =>
  impl === "legacy" ? legacyRunDefaultT3Fix(fixCtx(env, extra)) : runDefaultT3Fix(fixCtx(env, extra));

const REVIEW: ReviewerOutput = {
  verdict: "CHANGES",
  reviewed_base: "a".repeat(40),
  reviewed_head: "b".repeat(40),
  findings: [
    { id: "F1", severity: "blocker", category: "correctness", file: "x.ts", line: 3, summary: "bug", claim_challenged: null },
  ],
};

function reply(env: Env, impl: Impl, extra: Partial<RequestBuilderReplyViaT3Params> = {}): Promise<unknown> {
  const params: RequestBuilderReplyViaT3Params = {
    client: env.client,
    threadId: env.seed?.threadId ?? "",
    runId: RUN,
    round: 1,
    headSha: "b".repeat(40),
    reviewOutput: REVIEW,
    timeoutMs: 5_000,
    waitPollTimeoutMs: 50,
    ...extra,
  };
  return impl === "legacy" ? legacyRequestBuilderReplyViaT3(params) : requestBuilderReplyViaT3(params);
}

const SCENARIOS: ReadonlyArray<Scenario> = [
  { name: "build: valid first turn", script: [[/^build$/u, "commit"]], run: (e, i) => build(e, i), expectCids: [`${CID_PREFIX}build`] },
  {
    name: "build: invalid > same-thread repair valid",
    script: [[/^build$/u, "none"], [/^build:repair$/u, "commit"]],
    run: (e, i) => build(e, i),
    expectCids: [`${CID_PREFIX}build`, `${CID_PREFIX}build:repair`],
  },
  {
    name: "build: no output > repair valid",
    script: [[/^build$/u, "null"], [/^build:repair$/u, "commit"]],
    run: (e, i) => build(e, i),
    expectCids: [`${CID_PREFIX}build`, `${CID_PREFIX}build:repair`],
  },
  {
    name: "build: invalid > repair dirty > fresh-thread retry valid",
    script: [[/^build$/u, "none"], [/^build:repair$/u, "dirty"], [/^build:retry$/u, "commit"]],
    run: (e, i) => build(e, i),
    expectCids: [`${CID_PREFIX}build`, `${CID_PREFIX}build:repair`, `${CID_PREFIX}build:retry`],
  },
  {
    name: "build: every phase invalid > BuilderInvalidOutputError",
    script: [[/^build/u, "none"]],
    run: (e, i) => build(e, i),
    expectCids: [`${CID_PREFIX}build`, `${CID_PREFIX}build:repair`, `${CID_PREFIX}build:retry`],
  },
  {
    name: "build: resumed cycle prefixes every request ID",
    script: [[/^build:resumed-2$/u, "none"], [/^build:resumed-2:repair$/u, "commit"]],
    run: (e, i) => build(e, i, { resumedCycle: 2 }),
    expectCids: [`${CID_PREFIX}build:resumed-2`, `${CID_PREFIX}build:resumed-2:repair`],
  },
  {
    name: "build: launch reply without threadId",
    script: [[/^build$/u, "commit"]],
    setup: async (e) => e.fake.injectFault("t3_thread_launch", { kind: "empty_launch_reply" }),
    run: (e, i) => build(e, i),
    expectCids: [`${CID_PREFIX}build`],
  },
  {
    name: "build: retry launch reply without threadId",
    script: [[/^build/u, "none"]],
    setup: async (e) =>
      e.fake.injectFault("t3_thread_launch", {
        kind: "empty_launch_reply",
        match: (args) => String(args.clientRequestId).endsWith(":retry"),
      }),
    run: (e, i) => build(e, i),
    expectCids: [`${CID_PREFIX}build`, `${CID_PREFIX}build:repair`, `${CID_PREFIX}build:retry`],
  },
  {
    name: "build: resume in initial phase with thread and run waits without dispatch",
    script: [[/^seed:commit$/u, "commit"]],
    setup: (e) => seedThread(e, "commit"),
    run: (e, i) =>
      build(e, i, { existingThreadId: e.seed?.threadId, existingThreadRunId: e.seed?.runId, existingRecoveryPhase: "initial" }),
    expectCids: ["seed:commit"],
  },
  {
    name: "build: resume in initial phase without run re-dispatches",
    script: [[/^build$/u, "commit"]],
    run: (e, i) => build(e, i, { existingThreadId: "stale-thread", existingRecoveryPhase: "initial" }),
    expectCids: [`${CID_PREFIX}build`],
  },
  {
    name: "build: resume in repair phase > retry valid",
    script: [[/^seed:none$/u, "none"], [/^build:retry$/u, "commit"]],
    setup: (e) => seedThread(e, "none"),
    run: (e, i) =>
      build(e, i, {
        existingThreadId: e.seed?.threadId,
        existingThreadRunId: e.seed?.runId,
        existingRecoveryPhase: "repair",
        existingFirstError: "earlier defect",
      }),
    expectCids: ["seed:none", `${CID_PREFIX}build:retry`],
  },
  {
    name: "build: resume in retry phase invalid > exhausted with resumed firstError",
    script: [[/^seed:none$/u, "none"]],
    setup: (e) => seedThread(e, "none"),
    run: (e, i) =>
      build(e, i, {
        existingThreadId: e.seed?.threadId,
        existingThreadRunId: e.seed?.runId,
        existingRecoveryPhase: "retry",
        existingFirstThreadId: "first-thread",
        existingFirstError: "earlier defect",
      }),
    expectCids: ["seed:none"],
  },
  {
    name: "build: resume in repair phase with thread but no run waits on the thread's latest run",
    script: [[/^seed:none$/u, "none"], [/^build:retry$/u, "commit"]],
    setup: (e) => seedThread(e, "none"),
    run: (e, i) => build(e, i, { existingThreadId: e.seed?.threadId, existingRecoveryPhase: "repair", existingFirstError: "x" }),
    expectCids: ["seed:none", `${CID_PREFIX}build:retry`],
  },
  {
    name: "build: resume in retry phase with thread but no run waits on the thread's latest run",
    script: [[/^seed:none$/u, "none"]],
    setup: (e) => seedThread(e, "none"),
    run: (e, i) => build(e, i, { existingThreadId: e.seed?.threadId, existingRecoveryPhase: "retry" }),
    expectCids: ["seed:none"],
  },
  {
    name: "build: resume in repair phase without threadId",
    script: [],
    run: (e, i) => build(e, i, { existingRecoveryPhase: "repair" }),
    expectCids: [],
  },
  {
    name: "fix: valid first turn on the builder thread",
    script: [[/^fix:proof:1:/u, "commit"]],
    setup: featureHead,
    run: (e, i) => fix(e, i),
    expectCids: ["seed", "<fix>"],
  },
  {
    name: "fix: invalid > repair invalid > same-thread retry valid (no project)",
    script: [[/^fix:proof:1:[0-9a-f]+$/u, "none"], [/:repair$/u, "dirty"], [/:retry$/u, "commit"]],
    setup: featureHead,
    run: (e, i) => fix(e, i),
    expectCids: ["seed", "<fix>", "<fix>:repair", "<fix>:retry"],
  },
  {
    name: "fix: every phase invalid with project > fresh-thread retry > exhausted",
    script: [[/^fix:/u, "none"]],
    setup: featureHead,
    run: (e, i) => fix(e, i, { projectId: "proj-step7", capabilities: DEFAULT_FAKE_CAPABILITIES }),
    expectCids: ["seed", "<fix>", "<fix>:repair", "<fix>:retry"],
  },
  {
    name: "fix: resumed in repair phase on the pending run",
    script: [[/^fix:proof:1:[0-9a-f]+$/u, "none"], [/:retry$/u, "commit"]],
    setup: featureHead,
    run: async (e, i) => {
      const cid = `${CID_PREFIX}fix:proof:1:${e.headSha}`;
      const sent = await createT3Port(e.client).sendThread({
        threadId: e.seed?.threadId ?? "",
        mode: "queue",
        clientRequestId: cid,
        outputSchema: FIX_OUTPUT_SCHEMA,
        message: "pending",
      });
      return fix(e, i, { existingThreadRunId: sent.runId, existingRecoveryPhase: "repair", existingFirstError: "x" });
    },
    expectCids: ["seed", "<fix>", "<fix>:retry"],
  },
  {
    name: "fix: resume in repair phase with thread but no run clears the thread",
    script: [],
    setup: featureHead,
    run: (e, i) => fix(e, i, { existingThreadId: e.seed?.threadId, existingRecoveryPhase: "repair" }),
    expectCids: ["seed"],
  },
  {
    name: "fix: resume in retry phase with thread but no run clears the thread",
    script: [],
    setup: featureHead,
    run: (e, i) => fix(e, i, { existingThreadId: e.seed?.threadId, existingRecoveryPhase: "retry" }),
    expectCids: ["seed"],
  },
  {
    name: "reply: completed turn returns the output",
    script: [[/^builder-reply:/u, "reply"]],
    setup: (e) => seedThread(e),
    run: (e, i) => reply(e, i),
    expectCids: ["seed", `${CID_PREFIX}builder-reply:round-1:${"b".repeat(40)}:attempt-1`],
  },
  {
    name: "reply: explicit attempt and request ID",
    script: [[/^custom-reply$/u, "reply"]],
    setup: (e) => seedThread(e),
    run: (e, i) => reply(e, i, { attempt: 3, clientRequestId: "custom-reply", generalRuleInstruction: "Add a rule." }),
    expectCids: ["seed", "custom-reply"],
  },
  {
    name: "reply: terminal failed status > BuilderReplyTerminalError",
    script: [[/^builder-reply:/u, "reply"]],
    setup: async (e) => {
      await seedThread(e);
      e.fake.injectFault("t3_thread_wait", { kind: "invalid_output", status: "failed", output: null });
    },
    run: (e, i) => reply(e, i),
    expectCids: ["seed", `${CID_PREFIX}builder-reply:round-1:${"b".repeat(40)}:attempt-1`],
  },
  {
    name: "reply: send fails",
    script: [],
    setup: async (e) => {
      await seedThread(e);
      e.fake.injectFault("t3_thread_send", { kind: "tool_error", message: "send refused" });
    },
    run: (e, i) => reply(e, i),
    expectCids: ["seed", `${CID_PREFIX}builder-reply:round-1:${"b".repeat(40)}:attempt-1`],
  },
];

async function trace(s: Scenario, impl: Impl): Promise<{ readonly cids: string[]; readonly record: unknown }> {
  const repo = mkdtempSync(join(tmpdir(), "step7-diff-"));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const requestPath = join(tmpdir(), `step7-request-${process.pid}.txt`);
  writeFileSync(requestPath, "Build the thing.\n");
  let n = 0;
  const fake = startFakeT3Server({
    outputHandler: (args) => {
      const cid = String(args.clientRequestId ?? "");
      const tail = cid.startsWith(CID_PREFIX) ? cid.slice(CID_PREFIX.length) : cid;
      const hit = s.script.find(([re]) => re.test(tail));
      return hit ? act(repo, hit[1], ++n) : null;
    },
  });
  try {
    const env: Env = {
      repo,
      baseSha: git(repo, "rev-parse", "HEAD"),
      fake,
      client: new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token }),
      lock: LOCK,
      requestPath,
      progress: [],
    };
    await s.setup?.(env);
    let outcome: unknown;
    try {
      outcome = { ok: await s.run(env, impl) };
    } catch (err) {
      const e = err as Error & Record<string, unknown>;
      outcome = { name: e.name, message: e.message, fields: { ...e } };
    }
    const fixCid = env.headSha ? `${CID_PREFIX}fix:proof:1:${env.headSha}` : undefined;
    const cids = fake.calls
      .filter((c) => c.toolName === "t3_thread_launch" || c.toolName === "t3_thread_send")
      .map((c) => String(c.args.clientRequestId))
      .map((cid) => (fixCid && cid.startsWith(fixCid) ? `<fix>${cid.slice(fixCid.length)}` : cid));
    const calls = fake.calls.map((c) => ({ toolName: c.toolName, args: c.args }));
    // Keep own keys whose value is undefined, so a payload that gains or loses such a key is a difference.
    const text = JSON.stringify(
      { calls, progress: env.progress, outcome, head: git(repo, "rev-parse", "HEAD") },
      (_key, value: unknown) => (value === undefined ? "<undefined>" : value),
    );
    return { cids, record: JSON.parse(text.split(repo).join("<repo>")) };
  } finally {
    fake.stop();
    rmSync(repo, { recursive: true, force: true });
  }
}

describe("Step 7: one agent-turn runner, T3 call-trace differential against the legacy runners", () => {
  for (const s of SCENARIOS) {
    test(s.name, async () => {
      const legacy = await trace(s, "legacy");
      const next = await trace(s, "new");
      expect(legacy.cids).toEqual([...s.expectCids]);
      expect(next.record).toEqual(legacy.record);
    });
  }
});
