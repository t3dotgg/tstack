/**
 * Split stage: after intake, issue and preflight, before key.
 *
 * Both key writers propose a split of the request into 1 to 6 parts. When both propose one part the run
 * continues exactly as an unsplit run. Otherwise the third-family arbiter settles the final plan and answers
 * every open decision, code validates and orders the plan, and each part runs as a child run of the full
 * pipeline on top of the previous part's merged base. The parent completes when the last part merges.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { assembleBrief } from "./brief.ts";
import { reconcileAllPendingCappedCheckers, runChecker } from "./checker.ts";
import { omitUndefined } from "./codec.ts";
import { initializeRun } from "./driver.ts";
import {
  allHistoricalFamilies,
  effectiveAssignment,
  effectiveLockForState,
  isDynamicLock,
  type JournalEntry,
  parseJournalFile,
  type ReplayedRunState,
  replayJournal,
  resolveRunPaths,
  type SplitDecidedPayload,
  type SplitDecisionAnswer,
  type SplitPartRunRecord,
  type SplitPartSpec,
  type SplitProposalRecord,
  writeFileAtomic,
} from "./journal.ts";
import { arbiterCheckEdgesForStage, evaluateDistinctFamilyEdges } from "./graph.ts";
import {
  checkLockArbiterIndependence,
  getSlotConfig,
  type LockFile,
  verifySlotFamily,
} from "./lock.ts";
import { type ResumeInput, runGitSync, runPipeline } from "./pipeline.ts";
import { hasPendingCappedCleanup, type PipelineContext } from "./pipeline_stages/context.ts";
import { reserveParallelDispatches, seedChildRoutingFromParent } from "./routing.ts";
import {
  getSplitArbiterOutputSchema,
  getSplitProposalOutputSchema,
  orderSplitParts,
  type SplitArbiterOutput,
  type SplitPartOutput,
  type SplitProposalOutput,
  validateSplitArbiterOutput,
  validateSplitProposalOutput,
} from "./schemas.ts";
import type { McpToolCaller, OrchestratorCapabilities } from "./t3.ts";

type KeyWriterRole = "key_writer_a" | "key_writer_b";

export const SPLIT_PROPOSAL_INSTRUCTIONS = [
  "## Split Proposal (full-send split stage)",
  "",
  "Before anything is built, propose how to split the request above into parts that are each built, reviewed and merged on their own, one after another, each on top of the previous part's merged code.",
  "- A small or single-concern request gets exactly 1 part. Split only when separate parts are each easier to build and check than the whole.",
  "- Use 1 to 6 parts. Give each a short unique `id` (P1, P2, ...), a `title`, and a self-contained `request`: a builder who reads only that text (plus the original request as background) must know what to build and what done means.",
  "- `depends_on` lists the ids of parts that must merge first. No cycles.",
  "- `decisions` lists behaviors the request leaves undefined that some part needs settled before it can be built. Give each an `id` (D1, D2, ...), the `question`, and the `options` you see. Use an empty array when nothing is undefined.",
  "- Refactor part: only when the request's behaviors share tangled existing code (several behaviors mixed in a few functions, so fixing one regresses another), make the first part `\"kind\": \"refactor\"` with `\"scope\": { \"files\": [...] }` listing the repo-relative files it may change. It is the minimal, targeted untangling that gives those behaviors a single source of truth and single-purpose functions, never a rewrite, and it must not change behavior. Keep the scope to the smallest set of files that covers the shared code. At most one refactor part, always first; every other part omits `kind` and `scope`.",
  "- Do not write code or change files. Judge from the request and the repository at the base commit.",
  "- Submit exactly one JSON object `{ \"parts\": [...], \"decisions\": [...] }` via `t3_submit_output`.",
].join("\n");

export function buildSplitArbiterInstructions(params: {
  readonly modelA: string;
  readonly modelB: string;
  readonly proposalA: SplitProposalRecord;
  readonly proposalB: SplitProposalRecord;
  readonly decisionIds: ReadonlyArray<string>;
}): string {
  const asWire = (p: SplitProposalRecord): unknown => ({
    parts: p.parts.map((part) => ({
      id: part.id, title: part.title, request: part.request, depends_on: part.dependsOn,
      ...(part.kind ? { kind: part.kind } : {}), ...(part.scope ? { scope: part.scope } : {}),
    })),
    decisions: p.decisions,
  });
  return [
    "## Split Arbitration (full-send split stage)",
    "",
    "Two independent writers from different model families proposed how to split the request above into parts that are built, reviewed and merged one after another. At least one proposed more than one part. Settle the final plan.",
    "",
    `### Proposal A (${params.modelA})`,
    "",
    "```json",
    JSON.stringify(asWire(params.proposalA), null, 2),
    "```",
    "",
    `### Proposal B (${params.modelB})`,
    "",
    "```json",
    JSON.stringify(asWire(params.proposalB), null, 2),
    "```",
    "",
    "Instructions:",
    "- Return the final `parts` (1 to 6, unique ids, `depends_on` naming earlier-merging parts, no cycles, each `request` self-contained). One part is a valid answer when splitting does not help.",
    "- Answer every open decision. The proposed decisions are named `A-<id>` and `B-<id>`: " +
      (params.decisionIds.length > 0 ? params.decisionIds.map((id) => `\`${id}\``).join(", ") : "(none)") +
      ". Each entry in `decisions` gives an `id`, the `question`, your `answer` (a concrete behavior, not a deferral), a one-sentence `rationale`, the final part ids it affects in `parts`, and the proposed decision names it settles in `covers` (merge duplicates into one entry). You may add decisions neither writer listed, with `covers: []`.",
    "- A refactor part (`kind: \"refactor\"` with `scope.files`) is allowed only first and at most once. Keep one only when the request's behaviors share tangled existing code. When the writers name different scopes, pick the smaller scope that still covers the shared code.",
    "- Nobody else will be asked: your answers become binding requirements in the affected parts.",
    "- Submit exactly one JSON object `{ \"parts\": [...], \"decisions\": [...], \"summary\": \"...\" }` via `t3_submit_output`.",
  ].join("\n");
}

function toProposalRecord(out: SplitProposalOutput): SplitProposalRecord {
  return {
    parts: out.parts.map(toPartSpec),
    decisions: out.decisions.map((d) => ({ id: d.id, question: d.question, options: [...d.options] })),
  };
}

function toPartSpec(p: SplitPartOutput): SplitPartSpec {
  const spec = { id: p.id, title: p.title, request: p.request, dependsOn: [...p.depends_on] };
  return p.kind === "refactor" && p.scope ? { ...spec, kind: "refactor", scope: { files: [...p.scope.files] } } : spec;
}

/** The proposed decision names the arbiter must settle: `A-<id>` and `B-<id>`. */
export function proposedDecisionIds(proposalA: SplitProposalRecord, proposalB: SplitProposalRecord): string[] {
  return [...proposalA.decisions.map((d) => `A-${d.id}`), ...proposalB.decisions.map((d) => `B-${d.id}`)];
}

/**
 * Code's settlement of the arbiter's plan: re-validates it, orders parts by dependency, and writes every
 * decision's answer into the request text of each part it affects.
 */
export function settleSplitPlan(out: SplitArbiterOutput, requiredCovers: ReadonlyArray<string>): SplitDecidedPayload {
  const validated = validateSplitArbiterOutput(out, requiredCovers);
  const errors: string[] = [];
  const ordered = orderSplitParts(validated.parts, "parts", errors);
  if (errors.length > 0) throw new Error(`Invalid split plan: ${errors.join("; ")}`);
  const decisions: SplitDecisionAnswer[] = validated.decisions.map((d) => ({
    id: d.id, question: d.question, answer: d.answer, rationale: d.rationale, parts: [...d.parts],
  }));
  const parts = ordered.map((part) => {
    const settled = decisions.filter((d) => d.parts.includes(part.id));
    const spec = toPartSpec(part);
    if (settled.length === 0) return spec;
    const lines = [
      spec.request,
      "",
      "Settled decisions (binding; decided by the split arbiter):",
      ...settled.map((d) => `- ${d.id}: ${d.question} Answer: ${d.answer} (${d.rationale})`),
    ];
    return { ...spec, request: lines.join("\n") };
  });
  // One part with settled decisions still runs as a child run, so the answers reach the builder in its request.
  return { split: parts.length > 1 || decisions.length > 0, parts, decisions };
}

/** The child run's request: the part, the original request as context, and which parts already merged. */
export function composeChildRequest(params: {
  readonly part: SplitPartSpec;
  readonly index: number;
  readonly parts: ReadonlyArray<SplitPartSpec>;
  readonly originalRequest: string;
}): string {
  const { part, index, parts } = params;
  const merged = parts.slice(0, index);
  const later = parts.slice(index + 1);
  return [
    part.request.trim(),
    "",
    "---",
    "",
    `## Split Context (part ${part.id}, ${index + 1} of ${parts.length})`,
    "",
    `This request is one part ("${part.title}") of a larger request that the full-send driver split into ${parts.length} parts, built and merged one after another. Build only this part.`,
    merged.length > 0
      ? `- Already merged on the base branch: ${merged.map((p) => `${p.id} ("${p.title}")`).join(", ")}.`
      : "- No other part has merged yet; this is the first.",
    later.length > 0
      ? `- Still to come after this part (do not build them): ${later.map((p) => `${p.id} ("${p.title}")`).join(", ")}.`
      : "- This is the last part.",
    "",
    ...(part.kind === "refactor" && part.scope
      ? [
          "### Refactor Part (behavior-preserving)",
          "",
          "This part is a refactor. Behavior must not change: a hidden differential harness compares your commits with base and any difference fails. Only these files may change; a change to any other file is refused before review:",
          ...part.scope.files.map((f) => `- \`${f}\``),
          "",
        ]
      : []),
    "### Original Request (context only)",
    "",
    params.originalRequest.trim(),
    "",
  ].join("\n");
}

interface SplitCheckerContext {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath: string;
  readonly journalPath: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly requestSha256: string;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly opts: PipelineContext["opts"];
}

async function runSplitChecker<Out>(
  c: SplitCheckerContext,
  role: KeyWriterRole | "arbiter",
  briefId: string,
  clientRequestId: string,
  extraInstructions: string,
  outputSchema: Record<string, unknown>,
  validate: (raw: unknown) => Out,
  dispatchOpts?: { readonly expectedEpoch?: number; readonly skipPreDispatchValidation?: boolean; readonly lockOverride?: LockFile },
): Promise<{ readonly output: Out; readonly model: string }> {
  const state = replayJournal(c.journalPath).state;
  const existing = state.checkers[clientRequestId];
  const existingBriefPath = existing?.briefId ? `${c.runDir}/briefs/${existing.briefId}.md` : undefined;
  const brief =
    existing?.briefId && existing.briefSha256 && existingBriefPath && existsSync(existingBriefPath)
      ? { briefId: existing.briefId, briefPath: existingBriefPath, briefSha256: existing.briefSha256, requestSha256: existing.requestSha256 ?? c.requestSha256 }
      : assembleBrief({
          runDir: c.runDir,
          requestPath: c.requestPath,
          expectedRequestSha256: c.requestSha256,
          role,
          briefId,
          baseSha: c.baseSha,
          ...(role === "arbiter" ? { keyArbitration: true } : { keyPhase: "split" as const }),
          extraInstructions,
        });
  const effectiveLock = dispatchOpts?.lockOverride ?? effectiveLockForState(c.lock, state);
  const checked = await runChecker({
    runId: c.runId,
    runDir: c.runDir,
    requestPath: c.requestPath,
    journalPath: c.journalPath,
    repoRoot: c.repoRoot,
    role,
    slot: role === "arbiter" ? "key_arbiter" : role,
    commitSha: c.baseSha,
    baseSha: c.baseSha,
    brief: {
      briefId: brief.briefId,
      briefPath: brief.briefPath,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256 || c.requestSha256,
    },
    lock: effectiveLock,
    baseLock: c.lock,
    capabilities: c.capabilities,
    client: c.client,
    clientRequestId,
    waitPollTimeoutMs: c.opts.waitPollTimeoutMs,
    noProgressTimeoutMs: c.opts.checkerNoProgressTimeoutMs,
    wallTimeoutMs: c.opts.checkerWallTimeoutMs,
    now: c.opts.nowMsFn,
    sleep: c.opts.sleepMsFn,
    runtimeMode: c.opts.checkerRuntimeMode,
    baseOnly: true,
    outputSchemaOverride: outputSchema,
    validateOutputOverride: validate,
    ...(dispatchOpts?.expectedEpoch !== undefined ? { expectedEpoch: dispatchOpts.expectedEpoch } : {}),
    ...(dispatchOpts?.skipPreDispatchValidation ? { skipPreDispatchValidation: true } : {}),
  });
  return { output: checked.output as Out, model: checked.model };
}

function assertSplitArbiterIsThirdFamily(lock: LockFile, state?: ReplayedRunState): void {
  const effectiveLock = state ? effectiveLockForState(lock, state) : lock;
  const arbiter = state ? effectiveAssignment(state, "key_arbiter", effectiveLock) : getSlotConfig(effectiveLock, "key_arbiter");
  const a = state ? effectiveAssignment(state, "key_writer_a", effectiveLock) : getSlotConfig(effectiveLock, "key_writer_a");
  const b = state ? effectiveAssignment(state, "key_writer_b", effectiveLock) : getSlotConfig(effectiveLock, "key_writer_b");
  if (!arbiter || !a || !b) {
    throw new Error("Lock file must define key_arbiter (or arbiter), key_writer_a, and key_writer_b.");
  }
  verifySlotFamily(effectiveLock, "key_arbiter");
  const check = checkLockArbiterIndependence(effectiveLock, "split");
  if (!check.ok) {
    throw new Error(
      `Split arbiter family '${arbiter.family}' must differ from both key_writer_a ('${a.family}') and key_writer_b ('${b.family}').`,
    );
  }
  if (state && isDynamicLock(effectiveLock)) {
    const history = allHistoricalFamilies(state);
    const histViolations = evaluateDistinctFamilyEdges({
      current: { key_arbiter: arbiter.family, key_writer_a: a.family, key_writer_b: b.family },
      history,
      edges: arbiterCheckEdgesForStage("split", 2),
    });
    if (histViolations.length > 0) {
      throw new Error(
        `Split arbiter family '${arbiter.family}' violates historical independence with '${histViolations[0]!.pair[0]}'/'${histViolations[0]!.pair[1]}' on family '${histViolations[0]!.family}'.`,
      );
    }
  }
}

async function decideSplit(ctx: PipelineContext): Promise<void> {
  const { runId, runPaths, append, checkpoint, ensureMcp } = ctx;
  await checkpoint("before_stage:split");
  const { client, preflight } = await ensureMcp("split");
  const state = ctx.state();
  const baseSha = state.baseSha!;
  const c: SplitCheckerContext = {
    runId, runDir: runPaths.runDir, requestPath: runPaths.requestPath, journalPath: runPaths.journalPath,
    repoRoot: state.repoRoot!, baseSha, requestSha256: state.requestSha256!, lock: preflight.lock!,
    capabilities: preflight.capabilities!, client, opts: ctx.opts,
  };

  if (!state.split?.proposed) {
    const cidA = `fullsend:${runId}:split:key_writer_a:${baseSha}`;
    const cidB = `fullsend:${runId}:split:key_writer_b:${baseSha}`;
    const reserved = isDynamicLock(c.lock)
      ? await reserveParallelDispatches({
          runId,
          stage: "split",
          journalPath: runPaths.journalPath,
          client,
          baseLock: c.lock,
          entries: [
            { slot: "key_writer_a", clientRequestId: cidA },
            { slot: "key_writer_b", clientRequestId: cidB },
          ],
        })
      : undefined;
    const propose = (role: KeyWriterRole) => {
      const cid = role === "key_writer_a" ? cidA : cidB;
      return runSplitChecker(
        c, role,
        `${role.replaceAll("_", "-")}-split-${baseSha.slice(0, 12)}`,
        cid,
        SPLIT_PROPOSAL_INSTRUCTIONS,
        getSplitProposalOutputSchema(),
        (raw) => validateSplitProposalOutput(role, raw),
        reserved
          ? {
              expectedEpoch: reserved.epoch,
              skipPreDispatchValidation: true,
              lockOverride: reserved.lock,
            }
          : undefined,
      );
    };
    // Wait for both writers before acting on either failure, so no checker is left running past this stage.
    const [a, b] = await Promise.allSettled([propose("key_writer_a"), propose("key_writer_b")]);
    if (a.status === "rejected") throw a.reason;
    if (b.status === "rejected") throw b.reason;
    append("split_proposed", "split", `${runId}:split:proposed`, {
      proposalA: toProposalRecord(a.value.output), proposalB: toProposalRecord(b.value.output),
      modelA: a.value.model, modelB: b.value.model,
    });
  }

  const latestAfterProposals = ctx.state();
  const proposed = latestAfterProposals.split!.proposed!;
  if (proposed.proposalA.parts.length === 1 && proposed.proposalB.parts.length === 1) {
    append("split_decided", "split", `${runId}:split:decided`, { split: false, parts: [], decisions: [] });
    return;
  }

  assertSplitArbiterIsThirdFamily(c.lock, latestAfterProposals);
  const decisionIds = proposedDecisionIds(proposed.proposalA, proposed.proposalB);
  const arb = await runSplitChecker(
    c, "arbiter",
    `arbiter-split-${baseSha.slice(0, 12)}`,
    `fullsend:${runId}:split:arbiter:${baseSha}`,
    buildSplitArbiterInstructions({ ...proposed, decisionIds }),
    getSplitArbiterOutputSchema(),
    (raw) => validateSplitArbiterOutput(raw, decisionIds),
  );
  const settled = settleSplitPlan(arb.output, decisionIds);
  append("split_decided", "split", `${runId}:split:decided`, { ...settled, arbiterModel: arb.model });
}

/** The parent's stop for a stopped child carries the child's reason, so the same resume flags apply. */
function mirroredStopDetails(entries: ReadonlyArray<JournalEntry>, childRunId: string, childStopSeq: number): ResumeInput | undefined {
  const stop = [...entries].reverse().find(
    (e) => e.type === "run_stopped" && e.stage === "split" &&
      e.payload.details?.childRunId === childRunId && e.payload.details?.childStopSeq === childStopSeq,
  );
  if (!stop) return undefined;
  const resumed = entries.find((e) => e.type === "stop_resumed" && e.payload.stopSeq === stop.seq);
  if (!resumed || resumed.type !== "stop_resumed") return undefined;
  const p = resumed.payload;
  return omitUndefined({
    answer: p.answer, extraRounds: p.extraRounds, proofCommands: p.proofCommands, sweepConfig: p.sweepConfig,
  });
}

/** Attempts to fetch a base that contains the previous part's merge before a part stops as split_base_not_merged. */
export const SPLIT_BASE_FETCH_ATTEMPTS = 3;
const SPLIT_BASE_FETCH_BACKOFF_MS = 5_000;

type MergedBase = { readonly ok: true; readonly base: string } | { readonly ok: false; readonly reason: string };

function tryMergedBase(ctx: PipelineContext, repoRoot: string, previous: SplitPartRunRecord): MergedBase {
  const merged = previous.mergeCommitSha;
  if (!merged) return { ok: false, reason: `part ${previous.partId} completed without a recorded merge commit` };
  const fetched = ctx.fetchBase(repoRoot, ctx.baseBranch, ctx.env, { force: true });
  if (!fetched.attempted || !fetched.ok) return { ok: false, reason: `fetching origin/${ctx.baseBranch} failed: ${fetched.detail}` };
  const remote = runGitSync(["rev-parse", "--verify", `origin/${ctx.baseBranch}^{commit}`], repoRoot);
  if (remote.exitCode !== 0) return { ok: false, reason: `origin/${ctx.baseBranch} does not resolve after the fetch` };
  if (runGitSync(["merge-base", "--is-ancestor", merged, remote.stdout], repoRoot).exitCode !== 0) {
    return { ok: false, reason: `origin/${ctx.baseBranch} (${remote.stdout}) does not contain part ${previous.partId}'s merge commit ${merged}` };
  }
  return { ok: true, base: remote.stdout };
}

/** The next part's base: a freshly fetched origin/<base> that contains the previous part's merge, never a stale one. */
async function resolveMergedBase(ctx: PipelineContext, previous: SplitPartRunRecord): Promise<MergedBase> {
  const repoRoot = ctx.state().repoRoot!;
  let result = tryMergedBase(ctx, repoRoot, previous);
  for (let attempt = 2; attempt <= SPLIT_BASE_FETCH_ATTEMPTS && !result.ok; attempt += 1) {
    await ctx.sleepMs(SPLIT_BASE_FETCH_BACKOFF_MS * (attempt - 1));
    result = tryMergedBase(ctx, repoRoot, previous);
  }
  return result;
}

/** The lockPath the run was launched with. Preflight later repoints the replayed state at the run's lock.json snapshot. */
function createdLockPath(journalPath: string): string | undefined {
  const first = parseJournalFile(journalPath).entries[0];
  const lockPath = first?.type === "run_created" ? (first.payload as { lockPath?: unknown }).lockPath : undefined;
  return typeof lockPath === "string" && lockPath.length > 0 ? lockPath : undefined;
}

/** True once the child's journal starts with run_created; an interrupted creation leaves the directory without it. */
function childRunCreated(journalPath: string): boolean {
  return existsSync(journalPath) && parseJournalFile(journalPath).entries[0]?.type === "run_created";
}

async function runParts(ctx: PipelineContext, decided: SplitDecidedPayload): Promise<ReplayedRunState> {
  const { runId, runPaths, append, stateDir } = ctx;
  const originalRequest = readFileSync(runPaths.requestPath, "utf8");
  for (const [index, part] of decided.parts.entries()) {
    let state = ctx.state();
    let record = state.split?.partRuns[part.id];
    if (record?.completedSeq !== undefined) continue;

    if (!record) {
      const previous = index > 0 ? state.split?.partRuns[decided.parts[index - 1]!.id] : undefined;
      const resolved: MergedBase = previous ? await resolveMergedBase(ctx, previous) : { ok: true, base: state.baseSha! };
      if (!resolved.ok) {
        return ctx.stopRun(
          "split",
          "split_base_not_merged",
          `Part ${part.id} ("${part.title}", ${index + 1} of ${decided.parts.length}) cannot start: after ${SPLIT_BASE_FETCH_ATTEMPTS} attempts, ${resolved.reason}. Resume with \`fullsend resume ${runId}\` once origin/${ctx.baseBranch} has the merge.`,
          { details: { partId: part.id, previousPartId: previous!.partId, ...(previous!.mergeCommitSha ? { mergeCommitSha: previous!.mergeCommitSha } : {}) } },
        );
      }
      const baseSha = resolved.base;
      const childRunId = `${runId}-p${index + 1}`.slice(0, 128);
      const childPaths = resolveRunPaths(stateDir, childRunId);
      // A crash after the child journaled run_created but before part_started leaves a usable child run: reuse it.
      // A crash inside creation leaves the reserved directory without run_created; nothing ran there, so start it over.
      const parentHistoricalFamilies = allHistoricalFamilies(state);
      const hasParentHistory = Object.keys(parentHistoricalFamilies).length > 0;
      if (!childRunCreated(childPaths.journalPath)) {
        rmSync(childPaths.runDir, { recursive: true, force: true });
        initializeRun({
          requestBytes: Buffer.from(composeChildRequest({ part, index, parts: decided.parts, originalRequest }), "utf8"),
          repoRoot: state.repoRoot!,
          repoSlug: state.repoSlug!,
          baseSha,
          baseBranch: ctx.baseBranch,
          ...(state.proofCommands ? { proofCommands: state.proofCommands } : {}),
          ...(state.sweepConfig ? { sweepConfig: state.sweepConfig } : {}),
          ...(state.projectId ? { projectId: state.projectId } : {}),
          // Carry the parent's launch lockPath and driver revision so moving the frozen checkout before part creation cannot shift e2e attribution.
          lockPath: createdLockPath(runPaths.journalPath) ?? runPaths.lockSnapshotPath,
          ...(state.driverCommitSha ? { driverCommitSha: state.driverCommitSha } : {}),
          ...(state.driverTreeSha ? { driverTreeSha: state.driverTreeSha } : {}),
          ...(state.driverDirty ? { driverDirty: true } : {}),
          ...(state.mcpUrl ? { mcpUrl: state.mcpUrl } : {}),
          stateDir,
          runId: childRunId,
          env: ctx.env,
          splitParent: {
            runId,
            partId: part.id,
            ...(part.kind === "refactor" && part.scope ? { refactorScope: [...part.scope.files] } : {}),
            ...(hasParentHistory ? { historicalFamilies: parentHistoricalFamilies } : {}),
          },
        });
      }
      // Seed the child's pinned lock from the parent's snapshot, so Epoch 0 stays byte-for-byte identical.
      if (!existsSync(childPaths.lockSnapshotPath)) {
        writeFileAtomic(childPaths.lockSnapshotPath, readFileSync(runPaths.lockSnapshotPath), 0o600);
      }
      // Seed child journal with parent's assignment_epoch events and accepted-attempt historicalFamilies.
      seedChildRoutingFromParent({
        parentState: state,
        childRunId,
        childJournalPath: childPaths.journalPath,
      });
      append("part_started", "split", `${runId}:split:part:${part.id}:started`, { partId: part.id, index, childRunId, baseSha });
      record = ctx.state().split!.partRuns[part.id]!;
    }

    const childJournal = resolveRunPaths(stateDir, record.childRunId).journalPath;
    const before = replayJournal(childJournal).state;
    const resumeInput =
      before.status === "stopped" && before.runStopped
        ? mirroredStopDetails(replayJournal(runPaths.journalPath).entries, record.childRunId, before.runStopped.stoppedSeq)
        : undefined;
    const { resumeInput: _parentResumeInput, ...childOpts } = ctx.opts;
    const child = await runPipeline(record.childRunId, { ...childOpts, stateDir, ...(resumeInput ? { resumeInput } : {}) });

    if (child.status !== "completed") {
      const stop = child.runStopped;
      const reason = stop?.stopReason ?? "split_part_stopped";
      return ctx.stopRun(
        "split",
        reason,
        `Part ${part.id} ("${part.title}", ${index + 1} of ${decided.parts.length}) stopped in child run ${record.childRunId} at stage '${stop?.stage ?? child.currentStage}' (${reason}): ${stop?.question ?? "no stop question recorded"} Resume the parent with \`fullsend resume ${runId}\`; resume flags pass through to the child run.`,
        { details: { childRunId: record.childRunId, partId: part.id, childStage: stop?.stage ?? child.currentStage, ...(stop ? { childStopSeq: stop.stoppedSeq } : {}) } },
      );
    }
    append("part_completed", "split", `${runId}:split:part:${part.id}:completed`, omitUndefined({
      partId: part.id, childRunId: record.childRunId, mergeCommitSha: child.merge?.mergeCommitSha, prNumber: child.pr?.number,
    }));
  }

  if (hasPendingCappedCleanup(ctx.state())) {
    const { client } = await ctx.ensureMcp("report");
    await reconcileAllPendingCappedCheckers(client, runPaths.journalPath, runId);
  }
  await ctx.checkpoint("before_finalize");
  const last = ctx.state().split!.partRuns[decided.parts.at(-1)!.id];
  append("transition_completed", "report", `${runId}:report:completed`, { status: "completed" });
  append("run_completed", "report", `${runId}:complete`, omitUndefined({
    completedStages: ctx.state().completedStages, mergeCommitSha: last?.mergeCommitSha,
  }));
  ctx.emitReportMarker("completed");
  return ctx.state();
}

/**
 * Runs the split stage. Returns undefined when the run continues as an unsplit run (both proposals had one part,
 * the run is itself a part, or it was created before the split stage existed); otherwise the parent's terminal state.
 */
export async function runSplitStage(ctx: PipelineContext): Promise<ReplayedRunState | undefined> {
  const state = ctx.state();
  if (state.splitParent) return undefined;
  if (!state.split && state.completedStages.includes("key")) return undefined;
  if (!state.split?.decided) {
    await ctx.inStage("split", () => decideSplit(ctx));
  }
  const decided = ctx.state().split!.decided!;
  if (!decided.split) return undefined;
  return await ctx.inStage("split", () => runParts(ctx, decided));
}
