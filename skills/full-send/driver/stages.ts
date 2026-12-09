import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runAgentTurn } from "./agent_turn.ts";
import {
  assertThirdFamilyArbiter,
  computeFindingKey,
  filterSettledDismissals,
  findUpheldRulingOnHead,
  formatDecisionMadeForYou,
  formatSettledDismissalForBrief,
  isVerifiedSettledDismissal,
  resolveDisputesWithArbiter,
  UpheldBlockerRedisputeError,
} from "./arbiter.ts";
import {
  assembleBrief,
  buildKeyArbitrationInstructions,
  buildKeyOraclePhaseInstructions,
  buildOracleDisagreementArbitrationInstructions,
  buildOracleDisagreementRepairInstructions,
  buildOracleProtocolRepairInstructions,
  buildOwnerClarificationsSection,
  verifyBriefIntegrity,
} from "./brief.ts";
import {
  CheckerForbiddenToolError,
  CheckerNoOutputError,
  CheckerRunawayError,
  cleanupRetainedChecker,
  findExhaustedForbiddenChecker,
  reconcileCappedChecker,
  runChecker,
  stripCheckerLogicalTurnCid,
} from "./checker.ts";
import { findOverflowingFloat, isRecord, NON_FINITE_MARKER, readString, readTrimmed } from "./codec.ts";
import {
  crossCheckOracleOutputsWithPython,
  mergeRawCasesWithPython,
  runJsonProtocolCommand,
  runSubprocessWithTimeout,
  verifyRunnerShimOnCommit,
} from "./grader.ts";
import {
  allHistoricalFamilies,
  appendJournalEvent,
  applyCategoryGeneralRulePolicy,
  type ArbiterRulingRecord,
  computeCategoryStateBeforeSeq,
  effectiveAssignment,
  effectiveLockForState,
  effectiveThread,
  isDynamicLock,
  type JournalStage,
  type KeyStageDecision,
  type KeyStageRecord,
  type KeyWriterDecisionSummary,
  type LockedKeySpecRecord,
  parseJournalFile,
  type PersistedReviewContext,
  PipelineInvariantError,
  type RecordedDecisionRecord,
  type ReplayedRunState,
  replayJournalIfPresent,
  type ReviewRoundRecord,
  type CheckerRunRecord,
  type RoutingStateRecord,
  writeFileAtomic,
} from "./journal.ts";
import { arbiterCheckEdgesForStage, edgesForSlots, evaluateDistinctFamilyEdges, type SlotName } from "./graph.ts";
import {
  checkLockArbiterIndependence,
  DEFAULT_REVIEWER_MAX_ROUNDS,
  getSlotConfig,
  type LockFile,
  type ResolvedRouteValue,
  type RoleLockConfig,
  requireSlotConfig,
  verifySlotFamily,
} from "./lock.ts";
import { reserveParallelDispatches, resolvedRouteKey } from "./routing.ts";
import {
  type BuilderFindingResponse,
  blocksApproval,
  isBlockingFinding,
  type BuilderReplyOutput,
  BuilderReplyValidationError,
  buildGeneralRuleBuilderInstruction,
  type EntryPointSpec,
  entryPointsEqual,
  FULL_SHA_RE,
  getBuilderReplyOutputSchema,
  getKeyArbitrationOutputSchema,
  getKeyOracleArbitrationOutputSchema,
  getKeyOracleAuthorOutputSchema,
  type KeyGradeMode,
  type KeyOracleAuthorOutput,
  normalizeRuleIds,
  type OracleCaseRuling,
  type OracleDisagreementCase,
  type OracleLanguage,
  type PublicFixtureCase,
  type ReviewerFinding,
  type ReviewerOutput,
  rulesEqual,
  type RunnerDescriptor,
  validateBuilderReply,
  validateCheckerOutput,
  validateKeyArbitrationOutput,
  validateKeyOracleArbitrationOutput,
  validateKeyOracleAuthorOutput,
} from "./schemas.ts";
import {
  type McpToolCaller,
  type OrchestratorCapabilities,
  ThreadStalledError,
  TokenExpiredError,
  WaitAbortedError,
} from "./t3.ts";
import { createT3Port } from "./t3_port.ts";

export const DEFAULT_REVIEW_MAX_ROUNDS = DEFAULT_REVIEWER_MAX_ROUNDS;
export const DEFAULT_ORACLE_CROSS_CHECK_SEEDS = 3;

export interface RunKeyStageParams {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly baseSha: string;
  readonly expectedRequestSha256: string;
  readonly lock: LockFile;
  /** Immutable epoch-0 base lock when `lock` is an already-reassigned effective lock. */
  readonly baseLock?: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  /**
   * Intentionally ignored by Design §3 & §4: answer-key writers receive zero builder claims
   * and a builder can never request or trigger an answer-key skip.
   */
  readonly builderClaims?: string | ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly runtimeMode?: "approval-required" | "auto" | "full-access";
  readonly ownerClarifications?: ReadonlyArray<string>;
  readonly attempt?: number;
  readonly oracleCrossCheckSeeds?: number;
}

export interface KeyOracleSpec {
  readonly role: "key_writer_a" | "key_writer_b";
  readonly family: string;
  readonly oracleCommand: string;
  readonly rules: ReadonlyArray<string>;
  readonly reason: string;
}

export type RunKeyStageResult =
  | {
      readonly status: "skipped_no_contract";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly skipReason?: string;
      readonly arbitrated?: boolean;
      readonly replayed: boolean;
    }
  | {
      readonly status: "contract_required";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly oracles: ReadonlyArray<KeyOracleSpec>;
      readonly lockedSpec?: LockedKeySpecRecord;
      readonly replayed: boolean;
    }
  | {
      readonly status: "key_writer_disagreement";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly replayed: boolean;
    }
  | {
      readonly status: "key_spec_ambiguous";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly reason: string;
      readonly replayed: boolean;
    }
  | {
      readonly status: "key_oracle_protocol_failed";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly reason: string;
      readonly replayed: boolean;
    }
  | {
      readonly status: "key_oracle_ambiguous";
      readonly baseSha: string;
      readonly requestSha256: string;
      readonly keyWriterA: KeyWriterDecisionSummary;
      readonly keyWriterB: KeyWriterDecisionSummary;
      readonly reason: string;
      readonly disagreementIds?: ReadonlyArray<string>;
      readonly replayed: boolean;
    };

export interface ReviewRoundContext {
  readonly diffCommand?: string;
  readonly proofSummary?: string;
  readonly sweepGroups?: ReadonlyArray<string>;
  readonly integrityRulings?: ReadonlyArray<string>;
  readonly builderClaims?: string | ReadonlyArray<string>;
  readonly extraInstructions?: string;
}

export interface BuilderReplyRequestContext {
  readonly runId: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly briefSha256: string;
  readonly outputSchema: Record<string, unknown>;
  readonly generalRuleInstruction?: string;
}

export type BuilderReplyProvider = (ctx: BuilderReplyRequestContext) => Promise<unknown> | unknown;

export interface DisputedBlocker {
  readonly finding: ReviewerFinding;
  readonly response: BuilderFindingResponse;
}

export interface DisputeContext {
  readonly runId: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly briefSha256: string;
  readonly disputedBlockers: ReadonlyArray<DisputedBlocker>;
  readonly responses: ReadonlyArray<BuilderFindingResponse>;
}

export type DisputeHandlerResult =
  | {
      readonly action: "fix";
      readonly fixFindingIds?: ReadonlyArray<string>;
      readonly rulings?: ReadonlyArray<ArbiterRulingRecord>;
      readonly decisions?: ReadonlyArray<RecordedDecisionRecord>;
    }
  | { readonly action: "stop"; readonly reason: string; readonly details?: Readonly<Record<string, unknown>> };

export type DisputeHandler = (ctx: DisputeContext) => Promise<DisputeHandlerResult> | DisputeHandlerResult;

export interface FixContext {
  readonly runId: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly responses: ReadonlyArray<BuilderFindingResponse>;
  readonly disputeResolution?: DisputeHandlerResult;
  readonly generalRuleInstruction?: string;
  /** R-P24: in-scope findings from every earlier review round; the fix must keep them fixed. */
  readonly earlierFindings?: ReadonlyArray<{ readonly round: number; readonly finding: ReviewerFinding }>;
}

export interface FixResult extends ReviewRoundContext {
  readonly proofPassed: boolean;
  readonly headSha?: string;
  readonly failureReason?: string;
}

export type FixHandler = (ctx: FixContext) => Promise<FixResult> | FixResult;

export interface RunReviewLoopParams extends ReviewRoundContext {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly expectedRequestSha256: string;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly builderThreadId?: string;
  readonly requestBuilderReply?: BuilderReplyProvider;
  readonly onFix?: FixHandler;
  readonly onDispute?: DisputeHandler;
  readonly enableArbiter?: boolean;
  readonly getRoundContext?: (info: {
    readonly round: number;
    readonly headSha: string;
  }) => Promise<ReviewRoundContext | undefined> | ReviewRoundContext | undefined;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly runtimeMode?: "approval-required" | "auto" | "full-access";
  readonly extraMaxRounds?: number;
  readonly allowBaseShaAdvance?: boolean;
  /** Files the driver itself made the builder commit, resolved for each reviewed head (R-P18). */
  readonly getDriverRequiredFiles?: (info: { readonly round: number; readonly headSha: string }) => ReadonlyArray<string>;
}

export type RunReviewLoopResult =
  | {
      readonly status: "approved";
      readonly roundsUsed: number;
      readonly headSha: string;
      readonly reviewOutput: ReviewerOutput;
      readonly briefSha256: string;
      readonly settledFindings?: ReadonlyArray<ReviewerFinding>;
      readonly downgradedFindings?: ReadonlyArray<ReviewerFinding>;
      readonly decisionsMade?: ReadonlyArray<RecordedDecisionRecord>;
      readonly replayed: boolean;
    }
  | {
      readonly status: "dispute_required";
      readonly round: number;
      readonly headSha: string;
      readonly reviewOutput: ReviewerOutput;
      readonly briefSha256: string;
      readonly disputedBlockers: ReadonlyArray<DisputedBlocker>;
      readonly responses: ReadonlyArray<BuilderFindingResponse>;
    }
  | {
      readonly status: "stopped";
      readonly reason: string;
      readonly roundsUsed: number;
      readonly headSha: string;
      readonly openFindings: ReadonlyArray<ReviewerFinding>;
      readonly details?: Readonly<Record<string, unknown>>;
      readonly decisionsMade?: ReadonlyArray<RecordedDecisionRecord>;
      readonly replayed: boolean;
    };

export class BuilderReplyTerminalError extends Error {
  readonly threadId: string;
  readonly status: string;

  constructor(threadId: string, status: string) {
    super(`Builder reply thread '${threadId}' ended with terminal status '${status}'.`);
    this.name = "BuilderReplyTerminalError";
    this.threadId = threadId;
    this.status = status;
  }
}

const TERMINAL_FAILED_RUN_STATUSES = new Set(["failed", "cancelled", "interrupted", "rolled_back", "error"]);

export interface RequestBuilderReplyViaT3Params {
  readonly client: McpToolCaller;
  readonly threadId: string;
  readonly runId: string;
  readonly round: number;
  readonly headSha: string;
  readonly reviewOutput: ReviewerOutput;
  readonly attempt?: number;
  readonly clientRequestId?: string;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly generalRuleInstruction?: string;
  readonly resolvedRoute?: ResolvedRouteValue;
}

function assertRoleFamilyConsistent(lock: LockFile, slot: SlotName): string {
  return verifySlotFamily(lock, slot);
}

function assertCrossFamilyKeyWriters(lock: LockFile): void {
  const writerA = getSlotConfig(lock, "key_writer_a");
  const writerB = getSlotConfig(lock, "key_writer_b");
  if (!writerA || !writerB) {
    throw new Error("Lock file must define both 'key_writer_a' and 'key_writer_b'.");
  }
  const familyA = assertRoleFamilyConsistent(lock, "key_writer_a");
  const familyB = assertRoleFamilyConsistent(lock, "key_writer_b");
  const violations = evaluateDistinctFamilyEdges({
    current: { key_writer_a: familyA, key_writer_b: familyB },
    edges: edgesForSlots(["key_writer_a", "key_writer_b"]),
  });
  if (violations.length > 0) {
    throw new Error(
      `Cross-family violation: key_writer_a and key_writer_b share family '${violations[0]!.family}'.`,
    );
  }
}

function assertCrossFamilyReviewerAndBuilder(lock: LockFile): void {
  const reviewer = getSlotConfig(lock, "reviewer");
  const builder = getSlotConfig(lock, "builder");
  if (!reviewer || !builder) {
    throw new Error("Lock file must define both 'reviewer' and 'builder'.");
  }
  const reviewerFamily = assertRoleFamilyConsistent(lock, "reviewer");
  const builderFamily = assertRoleFamilyConsistent(lock, "builder");
  const violations = evaluateDistinctFamilyEdges({
    current: { reviewer: reviewerFamily, builder: builderFamily },
    edges: edgesForSlots(["reviewer", "builder"]),
  });
  if (violations.length > 0) {
    throw new Error(`Cross-family violation: reviewer and builder share family '${violations[0]!.family}'.`);
  }
}

function resolveReviewerMaxRounds(lock: LockFile): number {
  const raw = (getSlotConfig(lock, "reviewer") as { maxRounds?: unknown } | undefined)?.maxRounds;
  if (raw === undefined) return DEFAULT_REVIEW_MAX_ROUNDS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`Invalid reviewer maxRounds '${String(raw)}' (expected integer >= 1).`);
  }
  return raw;
}

function decideKeyStage(
  statusA: "contract" | "no_contract",
  statusB: "contract" | "no_contract",
): KeyStageDecision {
  if (statusA === "no_contract" && statusB === "no_contract") {
    return "skipped_no_contract";
  }
  if (statusA === "contract" && statusB === "contract") {
    return "contract_required";
  }
  return "key_writer_disagreement";
}

export function assertThirdFamilyKeyArbiter(lock: LockFile, state?: ReplayedRunState): void {
  const effectiveLock = state ? effectiveLockForState(lock, state) : lock;
  const arbiter = state ? effectiveAssignment(state, "key_arbiter", effectiveLock) : getSlotConfig(effectiveLock, "key_arbiter");
  const writerA = state ? effectiveAssignment(state, "key_writer_a", effectiveLock) : getSlotConfig(effectiveLock, "key_writer_a");
  const writerB = state ? effectiveAssignment(state, "key_writer_b", effectiveLock) : getSlotConfig(effectiveLock, "key_writer_b");
  if (!arbiter) {
    throw new Error("Lock file must define 'arbiter' to arbitrate key-writer entry-point disagreements.");
  }
  if (!writerA || !writerB) {
    throw new Error("Lock file must define both 'key_writer_a' and 'key_writer_b'.");
  }
  assertRoleFamilyConsistent(effectiveLock, "key_arbiter");
  const check = checkLockArbiterIndependence(effectiveLock, "key");
  if (!check.ok) {
    throw new Error(
      `Third-family arbiter violation for key stage: arbiter family '${arbiter.family}' must differ from both key_writer_a ('${writerA.family}') and key_writer_b ('${writerB.family}').`,
    );
  }
  if (state && isDynamicLock(effectiveLock)) {
    const violations = evaluateDistinctFamilyEdges({
      current: { key_arbiter: arbiter.family, key_writer_a: writerA.family, key_writer_b: writerB.family },
      history: allHistoricalFamilies(state),
      edges: arbiterCheckEdgesForStage("key", 2),
    });
    if (violations.length > 0) {
      throw new Error(
        `Third-family arbiter violation for key stage (historical): arbiter family '${arbiter.family}' shares family '${violations[0]!.family}' with '${violations[0]!.pair[0]}'/'${violations[0]!.pair[1]}'.`,
      );
    }
  }
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function quotePosixArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(arg)) return arg;
  return `'${arg.replace(/'/gu, "'\"'\"'")}'`;
}

function formatScriptCommand(language: OracleLanguage, scriptPath: string): string {
  return `${language} ${quotePosixArg(scriptPath)}`;
}

function runnerDescriptorsEqual(a: RunnerDescriptor | undefined, b: RunnerDescriptor | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.runtime !== b.runtime || a.entry !== b.entry || a.argv.length !== b.argv.length) return false;
  return a.argv.every((arg, i) => arg === b.argv[i]);
}

function mergePublicFixtures(
  first: ReadonlyArray<PublicFixtureCase>,
  second: ReadonlyArray<PublicFixtureCase>,
): PublicFixtureCase[] {
  const seen = new Set<string>();
  const merged: PublicFixtureCase[] = [];
  for (const item of [...first, ...second]) {
    const key = `${item.layer}\0${canonicalJson(item.input)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

function buildInputGenWrapperSource(
  generators: ReadonlyArray<{ readonly runtime: OracleLanguage; readonly scriptPath: string }>,
  requiredRules: ReadonlyArray<string>,
): string {
  return [
    "#!/usr/bin/env python3",
    "import argparse",
    "import json",
    "import math",
    "import subprocess",
    "import sys",
    "",
    `GENERATORS = ${JSON.stringify(generators.map((g) => [g.runtime, g.scriptPath]))}`,
    `NON_FINITE_MARKER = ${JSON.stringify(NON_FINITE_MARKER)}`,
    `REQUIRED_RULES = ${JSON.stringify([...requiredRules])}`,
    "",
    "# Python reads 1e999, Infinity and NaN as non-finite floats and would write them back as bare",
    "# Infinity/NaN, which is not JSON. Integers stay exact, so only floats are refused.",
    "def non_finite_path(v, path):",
    "    if isinstance(v, float) and not math.isfinite(v):",
    "        return path",
    "    children = enumerate(v) if isinstance(v, list) else (v.items() if isinstance(v, dict) else ())",
    "    for k, x in children:",
    "        found = non_finite_path(x, f'{path}[{k}]' if isinstance(v, list) else f'{path}.{k}')",
    "        if found:",
    "            return found",
    "    return None",
    "",
    "def main() -> int:",
    "    ap = argparse.ArgumentParser()",
    "    ap.add_argument('--seed', required=True)",
    "    ap.add_argument('--attempt', required=True)",
    "    args = ap.parse_args()",
    "    merged = []",
    "    key_to_idx: dict[tuple[str, str], int] = {}",
    "    rule_counts: dict[str, int] = {}",
    "    for idx, cmd in enumerate(GENERATORS):",
    "        proc = subprocess.run([*cmd, '--seed', f'{args.seed}:g{idx}', '--attempt', str(args.attempt)], capture_output=True, text=True)",
    "        if proc.returncode != 0:",
    "            sys.stderr.write(f'generator {cmd} exited {proc.returncode}: {proc.stderr or proc.stdout}\\n')",
    "            return 2",
    "        raw = json.loads(proc.stdout)",
    "        cases = raw.get('cases') if isinstance(raw, dict) else raw",
    "        if not isinstance(cases, list) or len(cases) == 0:",
    "            sys.stderr.write(f'generator {cmd} did not return a non-empty JSON list or {{\"cases\": [...]}}\\n')",
    "            return 2",
    "        for i, c in enumerate(cases):",
    "            if not isinstance(c, dict):",
    "                sys.stderr.write('generator case must be an object\\n')",
    "                return 2",
    "            bad = non_finite_path(c.get('input'), 'input')",
    "            if bad:",
    "                sys.stderr.write(f'{NON_FINITE_MARKER}: generator {cmd} case #{i} {bad} is not a finite number (seed={args.seed}:g{idx}). JSON has no Infinity or NaN; generators must emit finite numbers only.\\n')",
    "                return 2",
    "            raw_layer = c.get('layer')",
    "            raw_rule = c.get('rule')",
    "            if not isinstance(raw_layer, str) or not raw_layer.strip() or not isinstance(raw_rule, str) or not raw_rule.strip() or not isinstance(c.get('input'), dict):",
    "                sys.stderr.write('generator case missing string layer/rule or JSON object input\\n')",
    "                return 2",
    "            layer = raw_layer.strip()",
    "            rule = raw_rule.strip()",
    "            key = (layer, json.dumps(c['input'], sort_keys=True, separators=(',', ':')))",
    "            if key in key_to_idx:",
    "                prev_idx = key_to_idx[key]",
    "                prev_rule = merged[prev_idx]['rule']",
    "                if prev_rule != rule and rule_counts.get(rule, 0) == 0 and rule_counts.get(prev_rule, 0) > 1:",
    "                    rule_counts[prev_rule] -= 1",
    "                    merged[prev_idx]['rule'] = rule",
    "                    rule_counts[rule] = rule_counts.get(rule, 0) + 1",
    "                continue",
    "            key_to_idx[key] = len(merged)",
    "            rule_counts[rule] = rule_counts.get(rule, 0) + 1",
    "            merged.append({'layer': layer, 'rule': rule, 'input': c['input']})",
    "    missing = [r for r in REQUIRED_RULES if rule_counts.get(r, 0) == 0]",
    "    if missing:",
    "        sys.stderr.write(f'input generator did not cover required rules: {missing}\\n')",
    "        return 2",
    "    print(json.dumps({'cases': merged}))",
    "    return 0",
    "",
    "if __name__ == '__main__':",
    "    sys.exit(main())",
    "",
  ].join("\n");
}

function buildInputGenFiniteGuardSource(innerCommand: string): string {
  return [
    "#!/usr/bin/env python3",
    "import json",
    "import math",
    "import shlex",
    "import subprocess",
    "import sys",
    "",
    `INNER_CMD = ${JSON.stringify(innerCommand)}`,
    `NON_FINITE_MARKER = ${JSON.stringify(NON_FINITE_MARKER)}`,
    "",
    "def non_finite_path(v, path):",
    "    if isinstance(v, float) and not math.isfinite(v):",
    "        return path",
    "    children = enumerate(v) if isinstance(v, list) else (v.items() if isinstance(v, dict) else ())",
    "    for k, x in children:",
    "        found = non_finite_path(x, f'{path}[{k}]' if isinstance(v, list) else f'{path}.{k}')",
    "        if found:",
    "            return found",
    "    return None",
    "",
    "def main() -> int:",
    "    args = sys.argv[1:]",
    "    seed = ''",
    "    for i, a in enumerate(args):",
    "        if a == '--seed' and i + 1 < len(args):",
    "            seed = args[i + 1]",
    "            break",
    "        if a.startswith('--seed='):",
    "            seed = a.split('=', 1)[1]",
    "            break",
    "    proc = subprocess.run([*shlex.split(INNER_CMD), *args], capture_output=True, text=True)",
    "    if proc.returncode != 0:",
    "        if proc.stderr:",
    "            sys.stderr.write(proc.stderr)",
    "        if proc.stdout:",
    "            sys.stdout.write(proc.stdout)",
    "        return proc.returncode",
    "    try:",
    "        raw = json.loads(proc.stdout)",
    "    except Exception:",
    "        sys.stdout.write(proc.stdout)",
    "        return 0",
    "    cases = raw.get('cases') if isinstance(raw, dict) else raw",
    "    if isinstance(cases, list):",
    "        for i, c in enumerate(cases):",
    "            if isinstance(c, dict):",
    "                bad = non_finite_path(c.get('input'), 'input')",
    "                if bad:",
    "                    seed_suffix = f' (seed={seed})' if seed else ''",
    "                    sys.stderr.write(f'{NON_FINITE_MARKER}: input-gen case #{i} {bad} is not a finite number{seed_suffix}. JSON has no Infinity or NaN; generators must emit finite numbers only.\\n')",
    "                    return 2",
    "    sys.stdout.write(proc.stdout)",
    "    return 0",
    "",
    "if __name__ == '__main__':",
    "    sys.exit(main())",
    "",
  ].join("\n");
}

/**
 * Ensures grade-time draws from an already-locked input-gen command are checked for non-finite
 * floats before keytool sends them to oracles (e.g. runs whose key locked before #106).
 */
export function ensureFiniteInputGenCommand(inputGenCommand: string, runDir: string): string {
  const trimmed = inputGenCommand.trim();
  if (!trimmed) return trimmed;
  const oraclesDir = join(runDir, "oracles");
  const wrapperPath = join(oraclesDir, "input-gen-wrapper.py");
  const guardPath = join(oraclesDir, "input-gen-finite-guard.py");
  if (trimmed === formatScriptCommand("python3", guardPath) && existsSync(guardPath)) {
    return trimmed;
  }
  if (trimmed === formatScriptCommand("python3", wrapperPath) && existsSync(wrapperPath)) {
    try {
      if (readFileSync(wrapperPath, "utf8").includes(NON_FINITE_MARKER)) {
        return trimmed;
      }
    } catch {
      // Fall through to guard wrapper.
    }
  }
  mkdirSync(oraclesDir, { recursive: true });
  writeFileAtomic(guardPath, buildInputGenFiniteGuardSource(trimmed), 0o700);
  chmodSync(guardPath, 0o700);
  return formatScriptCommand("python3", guardPath);
}

export type SeededDrawResult =
  | { readonly ok: true; readonly cases: ReadonlyArray<PublicFixtureCase>; readonly rawStdout: string }
  | { readonly ok: false; readonly reason: string };

function parseInputGeneratorCases(
  stdout: string,
  label: string,
  seed: string,
  opts: { readonly zeroMessage: string; readonly invalidJsonFormat: (err: string, raw: string) => string; readonly inputNote: string },
):
  | { readonly ok: true; readonly cases: PublicFixtureCase[]; readonly rules: Set<string>; readonly rawStdout: string }
  | { readonly ok: false; readonly reason: string } {
  const rawStdout = stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (err) {
    return {
      ok: false,
      reason: opts.invalidJsonFormat(err instanceof Error ? err.message : String(err), rawStdout),
    };
  }
  const overflow = findOverflowingFloat(rawStdout, (p) => {
    const list = Array.isArray(p) ? p : isRecord(p) && Array.isArray(p.cases) ? p.cases : [];
    return { cases: list.map((c) => ({ input: isRecord(c) ? c.input : undefined })) };
  });
  if (overflow) {
    return {
      ok: false,
      reason: `${label} output ${overflow} is a number literal that overflows to infinity (seed=${seed}). JSON has no Infinity or NaN; emit finite numbers only.`,
    };
  }
  const rawCases = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.cases)
      ? parsed.cases
      : null;
  if (!rawCases || rawCases.length === 0) {
    return { ok: false, reason: opts.zeroMessage };
  }
  const cases: PublicFixtureCase[] = [];
  const rules = new Set<string>();
  for (let i = 0; i < rawCases.length; i += 1) {
    const c = rawCases[i];
    if (!isRecord(c)) {
      return { ok: false, reason: `${label} case #${i} must be a JSON object (seed=${seed}).` };
    }
    const layer = readTrimmed(c.layer);
    if (!layer) {
      return { ok: false, reason: `${label} case #${i} is missing non-empty string 'layer' (seed=${seed}).` };
    }
    const rule = readTrimmed(c.rule);
    if (!rule) {
      return { ok: false, reason: `${label} case #${i} is missing non-empty string 'rule' (seed=${seed}).` };
    }
    if (!isRecord(c.input)) {
      return { ok: false, reason: `${label} case #${i} 'input' must be a JSON object (${opts.inputNote}).` };
    }
    rules.add(rule);
    cases.push({ layer, rule, input: c.input });
  }
  return { ok: true, cases, rules, rawStdout };
}

export async function validateSingleInputGenerator(
  runtime: OracleLanguage,
  scriptPath: string,
  seed: string,
  attempt: number,
  timeoutMs = 30_000,
): Promise<
  | { readonly ok: true; readonly rules: ReadonlySet<string>; readonly caseCount: number; readonly rawStdout: string }
  | { readonly ok: false; readonly reason: string }
> {
  const label = `Input generator (${runtime} ${scriptPath})`;
  const res = await runSubprocessWithTimeout({
    argv: [runtime, scriptPath, "--seed", seed, "--attempt", String(attempt)],
    timeoutMs,
  });
  if (!res.spawned) {
    return {
      ok: false,
      reason: `Failed to spawn input generator (${runtime} ${scriptPath}): ${res.spawnError ?? "unknown error"}`,
    };
  }
  if (res.timedOut) {
    return { ok: false, reason: `${label} timed out after ${timeoutMs}ms (seed=${seed}).` };
  }
  if (res.exitCode !== 0) {
    const stderrText = res.stderr.trim();
    const stdoutText = res.stdout.trim();
    const detail =
      stderrText && stdoutText && stderrText !== stdoutText
        ? `stderr=${stderrText}\nstdout=${stdoutText}`
        : stderrText || stdoutText;
    return {
      ok: false,
      reason: `${label} exited ${res.exitCode} (seed=${seed})${detail ? `: ${detail}` : ""}`,
    };
  }
  const parsed = parseInputGeneratorCases(res.stdout, label, seed, {
    zeroMessage: `${label} returned zero cases (seed=${seed}; expected non-empty JSON array or {"cases": [...]}).`,
    invalidJsonFormat: (err, raw) => `${label} emitted invalid JSON (seed=${seed}, ${err}): ${raw}`,
    inputNote: `seed=${seed}, required by keytool.py`,
  });
  if (!parsed.ok) return parsed;
  return { ok: true, rules: parsed.rules, caseCount: parsed.cases.length, rawStdout: parsed.rawStdout };
}

export async function drawSeededInputCases(
  wrapperPath: string,
  seed: string,
  attempt: number,
  requiredRules: ReadonlyArray<string>,
  timeoutMs = 30_000,
): Promise<SeededDrawResult> {
  return drawSeededInputCasesFromArgv(["python3", wrapperPath], seed, attempt, requiredRules, undefined, timeoutMs);
}

export async function drawSeededInputCasesFromCommand(
  commandStr: string,
  seed: string,
  attempt: number,
  requiredRules: ReadonlyArray<string>,
  cwd?: string,
  timeoutMs = 30_000,
): Promise<SeededDrawResult> {
  let argv: string[];
  if (!/['"\\#]/u.test(commandStr)) {
    argv = commandStr.trim().split(/\s+/u).filter(Boolean);
  } else {
    const splitProc = Bun.spawnSync(
      ["python3", "-c", "import json, shlex, sys; print(json.dumps(shlex.split(sys.argv[1])))", commandStr],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (splitProc.exitCode !== 0) {
      return {
        ok: false,
        reason: `Failed to parse input-gen command '${commandStr}': ${splitProc.stderr.toString("utf8").trim()}`,
      };
    }
    argv = JSON.parse(splitProc.stdout.toString("utf8").trim()) as string[];
  }
  if (!Array.isArray(argv) || argv.length === 0) {
    return { ok: false, reason: `Input-gen command '${commandStr}' parsed to empty argv.` };
  }
  return drawSeededInputCasesFromArgv(argv, seed, attempt, requiredRules, cwd, timeoutMs);
}

async function drawSeededInputCasesFromArgv(
  baseArgv: ReadonlyArray<string>,
  seed: string,
  attempt: number,
  requiredRules: ReadonlyArray<string>,
  cwd?: string,
  timeoutMs = 30_000,
): Promise<SeededDrawResult> {
  const res = await runSubprocessWithTimeout({
    argv: [...baseArgv, "--seed", seed, "--attempt", String(attempt)],
    ...(cwd ? { cwd } : {}),
    timeoutMs,
  });
  if (!res.spawned) {
    return {
      ok: false,
      reason: `Failed to spawn input generator (${baseArgv.join(" ")}): ${res.spawnError ?? "unknown error"}`,
    };
  }
  if (res.timedOut) {
    return { ok: false, reason: `Input generator wrapper timed out after ${timeoutMs}ms (seed=${seed}).` };
  }
  if (res.exitCode !== 0) {
    const stderrText = res.stderr.trim();
    const stdoutText = res.stdout.trim();
    const detail =
      stderrText && stdoutText && stderrText !== stdoutText
        ? `stderr=${stderrText}\nstdout=${stdoutText}`
        : stderrText || stdoutText;
    return {
      ok: false,
      reason: `Input generator wrapper failed (exit ${res.exitCode}, seed=${seed}): ${detail}`,
    };
  }
  const parsed = parseInputGeneratorCases(res.stdout, "Input generator wrapper", seed, {
    zeroMessage: `Input generator wrapper returned zero cases (seed=${seed}).`,
    invalidJsonFormat: (err, raw) => `Input generator wrapper emitted invalid JSON (seed=${seed}): ${err}; stdout=${raw}`,
    inputNote: `required by keytool.py, seed=${seed}`,
  });
  if (!parsed.ok) return parsed;
  const missing = requiredRules.filter((r) => !parsed.rules.has(r));
  if (missing.length > 0) {
    return { ok: false, reason: `Input generator wrapper missed locked rules (seed=${seed}): ${missing.join(", ")}.` };
  }
  return { ok: true, cases: parsed.cases, rawStdout: parsed.rawStdout };
}

export function writeOracleResolutionsFile(
  oraclesDir: string,
  newResolutions: Readonly<Record<string, "A" | "B">>,
): {
  readonly resolutionsPath: string;
  readonly mergedResolutions: Readonly<Record<string, "A" | "B">>;
} {
  mkdirSync(oraclesDir, { recursive: true, mode: 0o700 });
  chmodSync(oraclesDir, 0o700);
  const resolutionsPath = join(oraclesDir, "resolutions.json");
  const merged: Record<string, "A" | "B"> = {};
  if (existsSync(resolutionsPath)) {
    try {
      const existing = JSON.parse(readFileSync(resolutionsPath, "utf8")) as unknown;
      if (isRecord(existing)) {
        for (const [k, v] of Object.entries(existing)) {
          if (k.trim() && (v === "A" || v === "B")) {
            merged[k.trim()] = v;
          }
        }
      }
    } catch {
      // Overwrite corrupted file cleanly with valid atomic JSON below.
    }
  }
  for (const [k, v] of Object.entries(newResolutions)) {
    if (k.trim() && (v === "A" || v === "B")) {
      merged[k.trim()] = v;
    }
  }
  const sorted: Record<string, "A" | "B"> = {};
  for (const k of Object.keys(merged).sort()) {
    sorted[k] = merged[k]!;
  }
  writeFileAtomic(resolutionsPath, `${JSON.stringify(sorted, null, 2)}\n`, 0o600);
  return { resolutionsPath, mergedResolutions: sorted };
}

function formatUnanimousNoContractReason(
  keyWriterA: KeyWriterDecisionSummary,
  keyWriterB: KeyWriterDecisionSummary,
): string {
  const reasonA = keyWriterA.reason.trim();
  const reasonB = keyWriterB.reason.trim();
  if (reasonA && reasonB && reasonA !== reasonB) {
    return `Both independent cross-family key writers returned no_contract (${keyWriterA.model}: ${reasonA}; ${keyWriterB.model}: ${reasonB}).`;
  }
  if (reasonA) {
    return `Both independent cross-family key writers returned no_contract: ${reasonA}`;
  }
  return "Both independent cross-family key writers returned no_contract.";
}

function buildKeyStageResult(
  decision: KeyStageDecision,
  baseSha: string,
  requestSha256: string,
  keyWriterA: KeyWriterDecisionSummary,
  keyWriterB: KeyWriterDecisionSummary,
  replayed: boolean,
  lockedSpec?: LockedKeySpecRecord,
  ambiguityReason?: string,
  skipMeta?: { readonly skipReason?: string; readonly arbitrated?: boolean },
): RunKeyStageResult {
  if (decision === "skipped_no_contract") {
    return {
      status: "skipped_no_contract",
      baseSha,
      requestSha256,
      keyWriterA,
      keyWriterB,
      ...(skipMeta?.skipReason ? { skipReason: skipMeta.skipReason } : {}),
      ...(skipMeta?.arbitrated ? { arbitrated: true } : {}),
      replayed,
    };
  }
  if (decision === "key_spec_ambiguous") {
    return {
      status: "key_spec_ambiguous",
      baseSha,
      requestSha256,
      keyWriterA,
      keyWriterB,
      reason: ambiguityReason ?? "Third-family arbiter ruled the entry point or contract specification ambiguous.",
      replayed,
    };
  }
  if (decision === "key_oracle_protocol_failed") {
    return {
      status: "key_oracle_protocol_failed",
      baseSha,
      requestSha256,
      keyWriterA,
      keyWriterB,
      reason: ambiguityReason ?? "Oracle or input-generator protocol validation failed after author repair.",
      replayed,
    };
  }
  if (decision === "key_oracle_ambiguous") {
    return {
      status: "key_oracle_ambiguous",
      baseSha,
      requestSha256,
      keyWriterA,
      keyWriterB,
      reason: ambiguityReason ?? "Third-family arbiter ruled one or more oracle disagreement cases ambiguous.",
      replayed,
    };
  }
  if (decision === "contract_required") {
    const isOldCode = lockedSpec?.gradeMode === "old-code-grade";
    if (!isOldCode && (!keyWriterA.oracleCommand || !keyWriterB.oracleCommand)) {
      throw new Error("Contract-required key stage decision is missing an oracle command.");
    }
    const oracles: KeyOracleSpec[] = [];
    if (keyWriterA.oracleCommand) {
      oracles.push({
        role: "key_writer_a",
        family: keyWriterA.family,
        oracleCommand: keyWriterA.oracleCommand,
        rules: lockedSpec ? lockedSpec.rules : keyWriterA.rules,
        reason: keyWriterA.reason,
      });
    }
    if (keyWriterB.oracleCommand) {
      oracles.push({
        role: "key_writer_b",
        family: keyWriterB.family,
        oracleCommand: keyWriterB.oracleCommand,
        rules: lockedSpec ? lockedSpec.rules : keyWriterB.rules,
        reason: keyWriterB.reason,
      });
    }
    return {
      status: "contract_required",
      baseSha,
      requestSha256,
      keyWriterA,
      keyWriterB,
      oracles,
      ...(lockedSpec ? { lockedSpec } : {}),
      replayed,
    };
  }
  return { status: "key_writer_disagreement", baseSha, requestSha256, keyWriterA, keyWriterB, replayed };
}

type ParsedLegacyCheckerEpoch =
  | { readonly kind: "none" }
  | { readonly kind: "epoch"; readonly epoch: number }
  | { readonly kind: "malformed" };

const CANONICAL_EPOCH_SEGMENT_RE = /^e(0|[1-9]\d*)$/u;
const LEGACY_RETRY_SEGMENT_RE = /^(?:retry-[1-9]\d*|resumed-[1-9]\d*|cap-retry-2|forbidden-retry-2)$/u;
const LEGACY_ROUND_SEGMENT_RE = /^r[1-9]\d*$/u;

function parseLegacyCheckerEpochFromKeySpecCid(
  clientRequestId: string,
  slot: "key_writer_a" | "key_writer_b",
  baseSha: string,
  runId?: string,
): ParsedLegacyCheckerEpoch {
  const m = /^fullsend:([^:]+):key:(key_writer_a|key_writer_b):([0-9a-f]{40})(.*)$/u.exec(clientRequestId);
  if (!m) return { kind: "malformed" };
  if (runId !== undefined && m[1] !== runId) return { kind: "malformed" };
  if (m[2] !== slot || m[3] !== baseSha) return { kind: "malformed" };
  const tail = m[4] ?? "";
  if (tail.length === 0) return { kind: "none" };
  if (!tail.startsWith(":")) return { kind: "malformed" };
  const segments = tail.slice(1).split(":");
  if (segments.some((s) => s.length === 0)) return { kind: "malformed" };

  const epochIndices: number[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i]!.startsWith("e")) {
      epochIndices.push(i);
    }
  }
  if (epochIndices.length === 0) {
    return { kind: "none" };
  }
  if (epochIndices.length > 1) {
    return { kind: "malformed" };
  }
  const epochIdx = epochIndices[0]!;
  const epochMatch = CANONICAL_EPOCH_SEGMENT_RE.exec(segments[epochIdx]!);
  if (!epochMatch) {
    return { kind: "malformed" };
  }
  const epochNum = Number(epochMatch[1]);
  if (!Number.isSafeInteger(epochNum) || epochNum < 0) {
    return { kind: "malformed" };
  }
  if (epochIdx > 1 || (epochIdx === 1 && !LEGACY_ROUND_SEGMENT_RE.test(segments[0]!))) {
    return { kind: "malformed" };
  }
  for (let i = epochIdx + 1; i < segments.length; i += 1) {
    if (!LEGACY_RETRY_SEGMENT_RE.test(segments[i]!)) {
      return { kind: "malformed" };
    }
  }
  return { kind: "epoch", epoch: epochNum };
}

function normalizeModelOptionsForComparison(
  options: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined,
): ReadonlyArray<readonly [string, string | boolean]> {
  if (!options || options.length === 0) return [];
  return [...options]
    .map((o) => [o.id, o.value] as const)
    .sort((a, b) => a[0].localeCompare(b[0]) || String(a[1]).localeCompare(String(b[1])));
}

function modelOptionsEqual(
  a: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined,
  b: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined,
): boolean {
  const normA = normalizeModelOptionsForComparison(a);
  const normB = normalizeModelOptionsForComparison(b);
  if (normA.length !== normB.length) return false;
  for (let i = 0; i < normA.length; i++) {
    if (normA[i]![0] !== normB[i]![0] || normA[i]![1] !== normB[i]![1]) return false;
  }
  return true;
}

export function assertReplayedKeyStageValid(
  record: KeyStageRecord,
  params: Pick<RunKeyStageParams, "baseSha" | "expectedRequestSha256" | "lock" | "baseLock"> & {
    readonly runId?: string;
    readonly routing?: RoutingStateRecord;
    readonly checkers?: Readonly<Record<string, CheckerRunRecord>>;
    readonly refactorScope?: ReadonlyArray<string>;
  },
): void {
  if (record.baseSha !== params.baseSha || record.requestSha256 !== params.expectedRequestSha256) {
    throw new PipelineInvariantError(
      `Journaled key_stage_decided disagrees with requested run (baseSha=${record.baseSha}/${params.baseSha}, requestSha256=${record.requestSha256}/${params.expectedRequestSha256}).`,
    );
  }
  const baseLock = params.baseLock ?? params.lock;
  const lockA = requireSlotConfig(baseLock, "key_writer_a");
  const lockB = requireSlotConfig(baseLock, "key_writer_b");
  const matchesConfig = (
    writer: KeyWriterDecisionSummary,
    c: { readonly family: string; readonly provider: string; readonly model: string } | undefined,
  ): boolean => Boolean(c && writer.family === c.family && writer.provider === c.provider && writer.model === c.model);
  const isKeySpecAttemptCid = (cid: string, slot: "key_writer_a" | "key_writer_b"): boolean => {
    const m = /^fullsend:([^:]+):key:(key_writer_a|key_writer_b):([0-9a-f]{40})(?:$|:)/u.exec(cid);
    if (!m) return false;
    if (params.runId !== undefined && m[1] !== params.runId) return false;
    return m[2] === slot && m[3] === record.baseSha;
  };
  const hasRefactorScope = Boolean(params.refactorScope && params.refactorScope.length > 0);
  const validateWriter = (
    writer: KeyWriterDecisionSummary,
    slot: "key_writer_a" | "key_writer_b",
    baseCfg: typeof lockA,
  ): boolean => {
    if (!isDynamicLock(baseLock)) {
      return matchesConfig(writer, baseCfg);
    }
    if (
      hasRefactorScope &&
      writer.briefId === "refactor-part" &&
      writer.briefSha256 === "refactor-part" &&
      record.decision === "skipped_no_contract"
    ) {
      let cfgAtDecision = baseCfg;
      let bestSeq = -1;
      for (const e of params.routing?.epochs ?? []) {
        if (e.recordedSeq <= record.decidedSeq && e.recordedSeq >= bestSeq && e.assignments[slot]) {
          cfgAtDecision = e.assignments[slot]!;
          bestSeq = e.recordedSeq;
        }
      }
      return matchesConfig(writer, cfgAtDecision);
    }
    const attemptLaunchSeq = (c: CheckerRunRecord): number => c.launchDispatchedSeq ?? c.startedSeq;
    const acceptedAttempts = Object.values(params.checkers ?? {}).filter(
      (c) =>
        c.role === slot &&
        isKeySpecAttemptCid(c.clientRequestId, slot) &&
        c.status === "completed" &&
        c.transcriptScanOk !== false &&
        attemptLaunchSeq(c) < record.decidedSeq &&
        c.completedSeq !== undefined &&
        c.completedSeq < record.decidedSeq &&
        c.briefId === writer.briefId &&
        c.briefSha256 === writer.briefSha256 &&
        (c.baseSha === undefined || c.baseSha === record.baseSha) &&
        c.commitSha === record.baseSha &&
        (c.requestSha256 === undefined || c.requestSha256 === record.requestSha256),
    );
    return acceptedAttempts.some((attempt) => {
      const launchSeq = attemptLaunchSeq(attempt);
      const attemptProvider = attempt.modelSelection?.provider ?? attempt.provider;
      const attemptModel = attempt.modelSelection?.model ?? attempt.model;
      if (attemptProvider !== writer.provider || attemptModel !== writer.model) {
        return false;
      }
      if (attempt.family !== undefined && attempt.family !== writer.family) {
        return false;
      }
      const resolveEpochConfig = (launchEpoch: number): RoleLockConfig | undefined => {
        if (!Number.isInteger(launchEpoch) || launchEpoch < 0) {
          return undefined;
        }
        const routingEpochs = params.routing?.epochs ?? [];
        if (launchEpoch > 0) {
          const matchingEntries = routingEpochs.filter((e) => e.epoch === launchEpoch);
          if (matchingEntries.length !== 1) {
            return undefined;
          }
          const epochEntry = matchingEntries[0]!;
          if (epochEntry.recordedSeq > launchSeq || epochEntry.recordedSeq >= record.decidedSeq) {
            return undefined;
          }
        }
        let epochCfg: RoleLockConfig = baseCfg;
        let bestEpoch = 0;
        for (const e of routingEpochs) {
          if (e.recordedSeq > launchSeq || e.recordedSeq >= record.decidedSeq) {
            continue;
          }
          if (e.epoch > launchEpoch && e.assignments[slot]) {
            return undefined;
          }
          if (e.epoch <= launchEpoch && e.epoch >= bestEpoch && e.assignments[slot]) {
            epochCfg = e.assignments[slot]!;
            bestEpoch = e.epoch;
          }
        }
        return epochCfg;
      };

      if (attempt.assignmentEpoch !== undefined) {
        const epochCfg = resolveEpochConfig(attempt.assignmentEpoch);
        if (!epochCfg) {
          return false;
        }
        if (!matchesConfig(writer, epochCfg)) {
          return false;
        }
        if (attempt.family !== epochCfg.family) {
          return false;
        }
        if (!modelOptionsEqual(attempt.modelSelection?.options, epochCfg.options)) {
          return false;
        }
        const expectedCanonical = "canonicalModel" in epochCfg ? epochCfg.canonicalModel : undefined;
        if (attempt.canonicalModel !== expectedCanonical) {
          return false;
        }
        const expectedRoute = "resolvedRoute" in epochCfg ? resolvedRouteKey(epochCfg.resolvedRoute) : undefined;
        if (resolvedRouteKey(attempt.resolvedRoute) !== expectedRoute) {
          return false;
        }
        return true;
      }
      // Legacy pre-#116 journal replay: checker-level assignmentEpoch is absent.
      // Infer assignmentEpoch from a canonical :eN clientRequestId suffix when present, while
      // failing closed on malformed suffixes, missing/post-launch/post-decision epochs, superseding
      // slot reassignments, or conflicting model/options/provenance fields.
      const legacyEpoch = parseLegacyCheckerEpochFromKeySpecCid(
        attempt.clientRequestId,
        slot,
        record.baseSha,
        params.runId,
      );
      if (legacyEpoch.kind === "malformed") {
        return false;
      }
      const inferredEpoch = legacyEpoch.kind === "epoch" ? legacyEpoch.epoch : 0;
      const epochCfg = resolveEpochConfig(inferredEpoch);
      if (!epochCfg) {
        return false;
      }
      if (!matchesConfig(writer, epochCfg)) {
        return false;
      }
      if (attempt.family !== undefined && attempt.family !== epochCfg.family) {
        return false;
      }
      if (
        attempt.modelSelection?.options !== undefined &&
        !modelOptionsEqual(attempt.modelSelection.options, epochCfg.options)
      ) {
        return false;
      }
      if (
        attempt.canonicalModel !== undefined &&
        attempt.canonicalModel !== ("canonicalModel" in epochCfg ? epochCfg.canonicalModel : undefined)
      ) {
        return false;
      }
      if (
        attempt.resolvedRoute !== undefined &&
        resolvedRouteKey(attempt.resolvedRoute) !==
          ("resolvedRoute" in epochCfg ? resolvedRouteKey(epochCfg.resolvedRoute) : undefined)
      ) {
        return false;
      }
      return true;
    });
  };
  if (
    !validateWriter(record.keyWriterA, "key_writer_a", lockA) ||
    !validateWriter(record.keyWriterB, "key_writer_b", lockB)
  ) {
    throw new PipelineInvariantError("Journaled key_stage_decided writer models/families disagree with lock file.");
  }
  const writerViolations = evaluateDistinctFamilyEdges({
    current: { key_writer_a: record.keyWriterA.family, key_writer_b: record.keyWriterB.family },
    edges: edgesForSlots(["key_writer_a", "key_writer_b"]),
  });
  if (writerViolations.length > 0) {
    throw new PipelineInvariantError(
      `Journaled key_stage_decided violates cross-family rule (both '${writerViolations[0]!.family}').`,
    );
  }
  const expectedDecision = decideKeyStage(record.keyWriterA.status, record.keyWriterB.status);
  const allowedContractSubDecision =
    expectedDecision === "contract_required" &&
    (record.decision === "key_spec_ambiguous" ||
      record.decision === "key_oracle_protocol_failed" ||
      record.decision === "key_oracle_ambiguous");
  const allowedArbitratedSplit =
    expectedDecision === "key_writer_disagreement" &&
    (record.decision === "key_spec_ambiguous" ||
      record.decision === "key_oracle_protocol_failed" ||
      record.decision === "key_oracle_ambiguous" ||
      (record.decision === "skipped_no_contract" && record.arbitrated === true) ||
      (record.decision === "contract_required" && record.lockedSpec?.arbitrated === true));
  if (record.decision !== expectedDecision && !allowedContractSubDecision && !allowedArbitratedSplit) {
    throw new PipelineInvariantError(
      `Journaled key_stage_decided decision '${record.decision}' disagrees with writer statuses (${record.keyWriterA.status}/${record.keyWriterB.status} -> '${expectedDecision}').`,
    );
  }
}

function resolveOrAssembleKeyBrief(params: {
  readonly runDir: string;
  readonly journalPath: string;
  readonly clientRequestId: string;
  readonly assemble: () => {
    readonly briefId: string;
    readonly briefPath: string;
    readonly briefSha256: string;
    readonly requestSha256: string;
  };
}): {
  readonly briefId: string;
  readonly briefPath: string;
  readonly briefSha256: string;
  readonly requestSha256: string;
} {
  const existing = replayJournalIfPresent(params.journalPath)?.checkers[params.clientRequestId];
  if (existing && existing.briefId && existing.briefSha256) {
    const existingBriefPath = join(params.runDir, "briefs", `${existing.briefId}.md`);
    if (existsSync(existingBriefPath)) {
      return {
        briefId: existing.briefId,
        briefPath: existingBriefPath,
        briefSha256: existing.briefSha256,
        requestSha256: existing.requestSha256 ?? "",
      };
    }
  }
  return params.assemble();
}

async function runOneKeyWriter(
  role: "key_writer_a" | "key_writer_b",
  params: RunKeyStageParams,
  requestPath: string,
  journalPath: string,
  attempt: number,
  ownerClarificationSection?: string,
  signal?: AbortSignal,
  dispatchOpts?: { readonly expectedEpoch?: number; readonly skipPreDispatchValidation?: boolean; readonly lockOverride?: LockFile },
): Promise<KeyWriterDecisionSummary> {
  // Design §3 & §4: builder claims / skip requests are NEVER forwarded to key writers and NEVER skip this stage.
  const briefSuffix = attempt > 1 ? `-r${attempt}` : "";
  const cidSuffix = attempt > 1 ? `:r${attempt}` : "";
  const briefId = `${role.replaceAll("_", "-")}-${params.baseSha.slice(0, 12)}${briefSuffix}`;
  const clientRequestId = `fullsend:${params.runId}:key:${role}:${params.baseSha}${cidSuffix}`;
  const brief = resolveOrAssembleKeyBrief({
    runDir: params.runDir,
    journalPath,
    clientRequestId,
    assemble: () =>
      assembleBrief({
        runDir: params.runDir,
        requestPath,
        expectedRequestSha256: params.expectedRequestSha256,
        role,
        briefId,
        baseSha: params.baseSha,
        keyPhase: "spec",
        ...(ownerClarificationSection ? { extraInstructions: ownerClarificationSection } : {}),
      }),
  });
  const checked = await runChecker({
    runId: params.runId,
    runDir: params.runDir,
    requestPath,
    journalPath,
    repoRoot: params.repoRoot,
    workRoot: params.workRoot,
    role,
    commitSha: params.baseSha,
    baseSha: params.baseSha,
    brief: {
      briefId: brief.briefId,
      briefPath: brief.briefPath,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256 || params.expectedRequestSha256,
    },
    lock: dispatchOpts?.lockOverride ?? params.lock,
    baseLock: params.baseLock ?? params.lock,
    capabilities: params.capabilities,
    client: params.client,
    clientRequestId,
    timeoutMs: params.timeoutMs,
    waitPollTimeoutMs: params.waitPollTimeoutMs,
    noProgressTimeoutMs: params.noProgressTimeoutMs,
    wallTimeoutMs: params.wallTimeoutMs,
    now: params.now,
    sleep: params.sleep,
    signal,
    runtimeMode: params.runtimeMode,
    ...(dispatchOpts?.expectedEpoch !== undefined ? { expectedEpoch: dispatchOpts.expectedEpoch } : {}),
    ...(dispatchOpts?.skipPreDispatchValidation ? { skipPreDispatchValidation: true } : {}),
  });
  const postState = replayJournalIfPresent(journalPath);
  const baseLock = params.baseLock ?? params.lock;
  const completedChecker = postState?.checkers[checked.clientRequestId];
  const matchedAssignment = [
    ...(postState?.routing?.epochs ?? []).map((e) => e.assignments[role]),
    getSlotConfig(baseLock, role),
  ].find((a) => a && a.provider === checked.provider && a.model === checked.model);
  const resolvedFamily =
    completedChecker?.family ??
    matchedAssignment?.family ??
    (postState ? effectiveAssignment(postState, role, baseLock)?.family : undefined) ??
    requireSlotConfig(baseLock, role).family;
  return {
    role,
    family: resolvedFamily,
    provider: checked.provider,
    model: checked.model,
    briefId: brief.briefId,
    briefSha256: brief.briefSha256,
    status: checked.output.status,
    oracleCommand: checked.output.oracle_command,
    rules: checked.output.rules,
    reason: checked.output.reason,
    ...(checked.output.grade_mode ? { gradeMode: checked.output.grade_mode } : {}),
    ...(checked.output.entry_point ? { entryPoint: checked.output.entry_point } : {}),
    ...(checked.output.base_runner ? { baseRunner: checked.output.base_runner } : {}),
    ...(checked.output.public_fixtures && checked.output.public_fixtures.length > 0
      ? { publicFixtures: checked.output.public_fixtures }
      : {}),
  };
}

type KeyOracleCheckerContext = Pick<
  RunKeyStageParams,
  | "runId"
  | "runDir"
  | "repoRoot"
  | "workRoot"
  | "baseSha"
  | "expectedRequestSha256"
  | "lock"
  | "baseLock"
  | "capabilities"
  | "client"
  | "timeoutMs"
  | "waitPollTimeoutMs"
  | "noProgressTimeoutMs"
  | "wallTimeoutMs"
  | "now"
  | "sleep"
  | "runtimeMode"
>;

async function runKeyOracleAuthorWithIds(
  role: "key_writer_a" | "key_writer_b",
  ctx: KeyOracleCheckerContext,
  requestPath: string,
  journalPath: string,
  briefId: string,
  clientRequestId: string,
  extraInstructions: string,
  allowEmptyOracle: boolean,
  signal?: AbortSignal,
  dispatchOpts?: { readonly expectedEpoch?: number; readonly skipPreDispatchValidation?: boolean; readonly lockOverride?: LockFile },
): Promise<KeyOracleAuthorOutput> {
  const brief = resolveOrAssembleKeyBrief({
    runDir: ctx.runDir,
    journalPath,
    clientRequestId,
    assemble: () =>
      assembleBrief({
        runDir: ctx.runDir,
        requestPath,
        expectedRequestSha256: ctx.expectedRequestSha256,
        role,
        briefId,
        baseSha: ctx.baseSha,
        keyPhase: "oracle",
        extraInstructions,
      }),
  });
  const checked = await runChecker({
    runId: ctx.runId,
    runDir: ctx.runDir,
    requestPath,
    journalPath,
    repoRoot: ctx.repoRoot,
    workRoot: ctx.workRoot,
    role,
    commitSha: ctx.baseSha,
    baseSha: ctx.baseSha,
    brief: {
      briefId: brief.briefId,
      briefPath: brief.briefPath,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256 || ctx.expectedRequestSha256,
    },
    lock: dispatchOpts?.lockOverride ?? ctx.lock,
    baseLock: ctx.baseLock ?? ctx.lock,
    capabilities: ctx.capabilities,
    client: ctx.client,
    clientRequestId,
    timeoutMs: ctx.timeoutMs,
    waitPollTimeoutMs: ctx.waitPollTimeoutMs,
    noProgressTimeoutMs: ctx.noProgressTimeoutMs,
    wallTimeoutMs: ctx.wallTimeoutMs,
    now: ctx.now,
    sleep: ctx.sleep,
    signal,
    runtimeMode: ctx.runtimeMode,
    baseOnly: true,
    outputSchemaOverride: getKeyOracleAuthorOutputSchema(),
    validateOutputOverride: (raw) => validateKeyOracleAuthorOutput(role, raw, allowEmptyOracle),
    ...(dispatchOpts?.expectedEpoch !== undefined ? { expectedEpoch: dispatchOpts.expectedEpoch } : {}),
    ...(dispatchOpts?.skipPreDispatchValidation ? { skipPreDispatchValidation: true } : {}),
  });
  return checked.output as KeyOracleAuthorOutput;
}

async function runKeyOracleAuthor(
  role: "key_writer_a" | "key_writer_b",
  params: RunKeyStageParams,
  requestPath: string,
  journalPath: string,
  extraInstructions: string,
  allowEmptyOracle: boolean,
  attempt: number,
  signal?: AbortSignal,
  dispatchOpts?: { readonly expectedEpoch?: number; readonly skipPreDispatchValidation?: boolean; readonly lockOverride?: LockFile },
): Promise<KeyOracleAuthorOutput> {
  const briefSuffix = attempt > 1 ? `-r${attempt}` : "";
  const cidSuffix = attempt > 1 ? `:r${attempt}` : "";
  const briefId = `${role.replaceAll("_", "-")}-oracle-${params.baseSha.slice(0, 12)}${briefSuffix}`;
  const clientRequestId = `fullsend:${params.runId}:key:oracle:${role}:${params.baseSha}${cidSuffix}`;
  return runKeyOracleAuthorWithIds(
    role,
    params,
    requestPath,
    journalPath,
    briefId,
    clientRequestId,
    extraInstructions,
    allowEmptyOracle,
    signal,
    dispatchOpts,
  );
}

export interface OracleArtifactRef {
  readonly language: OracleLanguage;
  readonly path: string;
  readonly command: string;
}

export function inferOracleLanguageFromPath(oraclePath: string): OracleLanguage {
  return oraclePath.endsWith(".ts") ? "bun" : "python3";
}

function oracleExtFor(lang: OracleLanguage): string {
  return lang === "python3" ? "py" : "ts";
}

export interface RepairOracleAuthorsParams extends KeyOracleCheckerContext {
  readonly requestPath: string;
  readonly journalPath: string;
  readonly oraclesDir: string;
  readonly lockedSpec: Pick<LockedKeySpecRecord, "gradeMode" | "entryPoint" | "rules" | "publicFixtures">;
  readonly disagreements: ReadonlyArray<OracleDisagreementCase>;
  readonly validationCases: ReadonlyArray<PublicFixtureCase>;
  readonly validationPayloadJson?: string;
  readonly validationExpectedCount?: number;
  readonly outputPathPrefix?: string;
  readonly existingOracleA: OracleArtifactRef;
  readonly existingOracleB: OracleArtifactRef;
  readonly briefIdPrefix: string;
  readonly cidPrefix: string;
  readonly ownerClarificationSection?: string;
  readonly preserveExistingLanguage?: boolean;
}

export interface RepairOracleAuthorsResult {
  readonly oracleA: OracleArtifactRef;
  readonly oracleB: OracleArtifactRef;
  readonly repairedA: boolean;
  readonly repairedB: boolean;
  readonly valuesA?: ReadonlyArray<unknown>;
  readonly valuesB?: ReadonlyArray<unknown>;
  readonly rawStdoutA?: string;
  readonly rawStdoutB?: string;
  readonly repairProtocolErrorA?: string;
  readonly repairProtocolErrorB?: string;
}

/**
 * Gives each oracle author 1 strictly isolated repair turn on `baseSha` showing ONLY the
 * differing inputs, rule IDs, and THAT author's own outputs (never the other author's code
 * or outputs). Validates each repaired oracle via the shared JSON protocol before adopting it
 * so a broken repair never overwrites a working oracle.
 */
export async function repairOracleAuthorsForDisagreements(
  params: RepairOracleAuthorsParams,
): Promise<RepairOracleAuthorsResult> {
  mkdirSync(params.oraclesDir, { recursive: true, mode: 0o700 });
  chmodSync(params.oraclesDir, 0o700);

  const casesForA = params.disagreements.map((d) => ({
    layer: d.layer,
    rule: d.rule_a,
    input: d.input,
    your_output: d.expected_a,
    ...(d.input_json ? { input_json: d.input_json } : {}),
    ...(d.expected_a_json ? { your_output_json: d.expected_a_json } : {}),
  }));
  const casesForB = params.disagreements.map((d) => ({
    layer: d.layer,
    rule: d.rule_b,
    input: d.input,
    your_output: d.expected_b,
    ...(d.input_json ? { input_json: d.input_json } : {}),
    ...(d.expected_b_json ? { your_output_json: d.expected_b_json } : {}),
  }));

  const instrABase = buildOracleDisagreementRepairInstructions({
    gradeMode: params.lockedSpec.gradeMode,
    entryPoint: params.lockedSpec.entryPoint,
    rules: params.lockedSpec.rules,
    publicFixtures: params.lockedSpec.publicFixtures,
    cases: casesForA,
    preferredLanguage: params.existingOracleA.language,
    preserveExistingLanguage: params.preserveExistingLanguage,
  });
  const instrBBase = buildOracleDisagreementRepairInstructions({
    gradeMode: params.lockedSpec.gradeMode,
    entryPoint: params.lockedSpec.entryPoint,
    rules: params.lockedSpec.rules,
    publicFixtures: params.lockedSpec.publicFixtures,
    cases: casesForB,
    preferredLanguage: params.existingOracleB.language,
    preserveExistingLanguage: params.preserveExistingLanguage,
  });
  const instrA = params.ownerClarificationSection
    ? `${instrABase}\n\n${params.ownerClarificationSection}`
    : instrABase;
  const instrB = params.ownerClarificationSection
    ? `${instrBBase}\n\n${params.ownerClarificationSection}`
    : instrBBase;

  const briefIdA = `${params.briefIdPrefix}-a`;
  const briefIdB = `${params.briefIdPrefix}-b`;
  const cidA = `${params.cidPrefix}:key_writer_a`;
  const cidB = `${params.cidPrefix}:key_writer_b`;

  const [outA, outB] = await runKeyWriterPairInParallel(
    (signal) =>
      runKeyOracleAuthorWithIds(
        "key_writer_a",
        params,
        params.requestPath,
        params.journalPath,
        briefIdA,
        cidA,
        instrA,
        false,
        signal,
      ),
    (signal) =>
      runKeyOracleAuthorWithIds(
        "key_writer_b",
        params,
        params.requestPath,
        params.journalPath,
        briefIdB,
        cidB,
        instrB,
        false,
        signal,
      ),
    {
      getPermanentFailureFlags: () => getPairPermanentFailureFlags(params.journalPath, [cidA, cidB]),
      reconcileAfterError: () =>
        cleanupPairIfAttemptPermanentlyFailed(params.client, params.journalPath, params.runId, [cidA, cidB]),
    },
  );

  const tryAdopt = async (
    side: "a" | "b",
    candidate: KeyOracleAuthorOutput,
    existing: OracleArtifactRef,
  ): Promise<{
    readonly ref: OracleArtifactRef;
    readonly repaired: boolean;
    readonly values?: ReadonlyArray<unknown>;
    readonly rawStdout?: string;
    readonly protocolError?: string;
  }> => {
    if (params.preserveExistingLanguage && candidate.language !== existing.language) {
      return {
        ref: existing,
        repaired: false,
        protocolError: `Grade-time oracle repair for oracle_${side} changed language from '${existing.language}' to '${candidate.language}', which is forbidden after the key is locked.`,
      };
    }
    const ext = oracleExtFor(candidate.language);
    const tmpPath = join(params.oraclesDir, `oracle_${side}.repair-probe.${ext}`);
    writeFileAtomic(tmpPath, candidate.oracle_source, 0o600);
    try {
      const check = await runJsonProtocolCommand({
        argv: [candidate.language, tmpPath],
        cwd: params.oraclesDir,
        fixtures: params.validationCases,
        ...(params.validationPayloadJson ? { casesPayloadJson: params.validationPayloadJson } : {}),
        ...(params.validationExpectedCount !== undefined ? { expectedCaseCount: params.validationExpectedCount } : {}),
        label: `oracle_${side} disagreement repair validation`,
      });
      if (!check.ok) {
        return { ref: existing, repaired: false, protocolError: check.reason };
      }
      const targetFilename = params.outputPathPrefix
        ? `oracle_${side}.${params.outputPathPrefix}.${ext}`
        : `oracle_${side}.${ext}`;
      const targetPath = join(params.oraclesDir, targetFilename);
      writeFileAtomic(targetPath, candidate.oracle_source, 0o600);
      return {
        ref: {
          language: candidate.language,
          path: targetPath,
          command: formatScriptCommand(candidate.language, targetPath),
        },
        repaired: true,
        values: check.values,
        rawStdout: check.rawStdout,
      };
    } finally {
      rmSync(tmpPath, { force: true });
    }
  };

  const [resA, resB] = await Promise.all([
    tryAdopt("a", outA, params.existingOracleA),
    tryAdopt("b", outB, params.existingOracleB),
  ]);

  return {
    oracleA: resA.ref,
    oracleB: resB.ref,
    repairedA: resA.repaired,
    repairedB: resB.repaired,
    ...(resA.values ? { valuesA: resA.values } : {}),
    ...(resB.values ? { valuesB: resB.values } : {}),
    ...(resA.rawStdout ? { rawStdoutA: resA.rawStdout } : {}),
    ...(resB.rawStdout ? { rawStdoutB: resB.rawStdout } : {}),
    ...(resA.protocolError ? { repairProtocolErrorA: resA.protocolError } : {}),
    ...(resB.protocolError ? { repairProtocolErrorB: resB.protocolError } : {}),
  };
}

export interface ResolveOracleDisagreementsParams extends KeyOracleCheckerContext {
  readonly requestPath: string;
  readonly journalPath: string;
  readonly oraclesDir: string;
  readonly journalStage: JournalStage;
  readonly phase: "key" | "grade";
  readonly entryPoint: EntryPointSpec;
  readonly rules: ReadonlyArray<string>;
  readonly modelA: string;
  readonly modelB: string;
  readonly disagreements: ReadonlyArray<OracleDisagreementCase>;
  readonly briefId: string;
  readonly clientRequestId: string;
  readonly transitionId: string;
  readonly headSha?: string;
  readonly attempt?: number;
  readonly drawSeed?: string;
  readonly oracleACommand?: string;
  readonly oracleBCommand?: string;
  readonly oracleFiles?: ReadonlyArray<string>;
  readonly ownerClarificationSection?: string;
}

export type ResolveOracleDisagreementsResult =
  | {
      readonly status: "resolved";
      readonly resolutionsPath: string;
      readonly resolutions: Readonly<Record<string, "A" | "B">>;
      readonly mergedResolutions: Readonly<Record<string, "A" | "B">>;
      readonly rulings: ReadonlyArray<OracleCaseRuling>;
      readonly summary: string;
      readonly arbiterModel: string;
      readonly arbiterFamily: string;
    }
  | {
      readonly status: "ambiguous";
      readonly ambiguousRulings: ReadonlyArray<OracleCaseRuling>;
      readonly rulings: ReadonlyArray<OracleCaseRuling>;
      readonly summary: string;
      readonly reason: string;
      readonly arbiterModel: string;
      readonly arbiterFamily: string;
    };

/**
 * Runs a third-family arbiter on `baseSha` (base-only, zero builder claims) to rule per case
 * (`pick_a` | `pick_b` | `ambiguous`) on remaining oracle disagreements. Never settles by rule.
 */
export async function resolveOracleDisagreementsWithArbiter(
  params: ResolveOracleDisagreementsParams,
): Promise<ResolveOracleDisagreementsResult> {
  assertThirdFamilyKeyArbiter(params.lock);
  const arbiterFamily = requireSlotConfig(params.lock, "key_arbiter").family;
  const expectedIds = params.disagreements.map((d) => d.id);
  const arbInstructionsBase = buildOracleDisagreementArbitrationInstructions({
    entryPoint: params.entryPoint,
    rules: params.rules,
    modelA: params.modelA,
    modelB: params.modelB,
    disagreements: params.disagreements,
  });
  const arbInstructions = params.ownerClarificationSection
    ? `${arbInstructionsBase}\n\n${params.ownerClarificationSection}`
    : arbInstructionsBase;

  const arbBrief = resolveOrAssembleKeyBrief({
    runDir: params.runDir,
    journalPath: params.journalPath,
    clientRequestId: params.clientRequestId,
    assemble: () =>
      assembleBrief({
        runDir: params.runDir,
        requestPath: params.requestPath,
        expectedRequestSha256: params.expectedRequestSha256,
        role: "arbiter",
        briefId: params.briefId,
        baseSha: params.baseSha,
        keyArbitration: true,
        extraInstructions: arbInstructions,
      }),
  });

  const validateArb = (raw: unknown) => validateKeyOracleArbitrationOutput(raw, expectedIds);
  const checked = await runChecker({
    runId: params.runId,
    runDir: params.runDir,
    requestPath: params.requestPath,
    journalPath: params.journalPath,
    repoRoot: params.repoRoot,
    workRoot: params.workRoot,
    role: "arbiter",
    slot: "key_arbiter",
    commitSha: params.baseSha,
    baseSha: params.baseSha,
    brief: {
      briefId: arbBrief.briefId,
      briefPath: arbBrief.briefPath,
      briefSha256: arbBrief.briefSha256,
      requestSha256: arbBrief.requestSha256 || params.expectedRequestSha256,
    },
    lock: params.lock,
    baseLock: params.baseLock ?? params.lock,
    capabilities: params.capabilities,
    client: params.client,
    clientRequestId: params.clientRequestId,
    timeoutMs: params.timeoutMs,
    waitPollTimeoutMs: params.waitPollTimeoutMs,
    noProgressTimeoutMs: params.noProgressTimeoutMs,
    wallTimeoutMs: params.wallTimeoutMs,
    now: params.now,
    sleep: params.sleep,
    runtimeMode: params.runtimeMode,
    baseOnly: true,
    outputSchemaOverride: getKeyOracleArbitrationOutputSchema(params.disagreements.map((d) => d.id)),
    validateOutputOverride: validateArb,
  });

  const arbOut = validateArb(checked.output);
  const ambiguousRulings = arbOut.rulings.filter((r) => r.choice === "ambiguous");
  if (ambiguousRulings.length > 0) {
    const detailLines = ambiguousRulings.map((r) => `${r.id}: ${r.reason}`).join("; ");
    return {
      status: "ambiguous",
      ambiguousRulings,
      rulings: arbOut.rulings,
      summary: arbOut.summary,
      reason: `Third-family arbiter (${checked.model}) ruled ${ambiguousRulings.length} oracle disagreement case(s) ambiguous: ${detailLines}`,
      arbiterModel: checked.model,
      arbiterFamily,
    };
  }

  const resolutions: Record<string, "A" | "B"> = {};
  for (const r of arbOut.rulings) {
    resolutions[r.id] = r.choice === "pick_a" ? "A" : "B";
  }
  const written = writeOracleResolutionsFile(params.oraclesDir, resolutions);

  appendJournalEvent(params.journalPath, {
    runId: params.runId,
    type: "oracle_disagreements_resolved",
    stage: params.journalStage,
    transitionId: params.transitionId,
    payload: {
      phase: params.phase,
      ...(params.headSha ? { headSha: params.headSha } : {}),
      ...(params.attempt !== undefined ? { attempt: params.attempt } : {}),
      ...(params.drawSeed ? { drawSeed: params.drawSeed } : {}),
      resolutionsPath: written.resolutionsPath,
      resolutions,
      mergedResolutions: written.mergedResolutions,
      arbiterModel: checked.model,
      arbiterFamily,
      rulings: arbOut.rulings,
      summary: arbOut.summary,
      ...(params.oracleACommand ? { oracleACommand: params.oracleACommand } : {}),
      ...(params.oracleBCommand ? { oracleBCommand: params.oracleBCommand } : {}),
      ...(params.oracleFiles && params.oracleFiles.length > 0 ? { oracleFiles: params.oracleFiles } : {}),
    },
  });

  return {
    status: "resolved",
    resolutionsPath: written.resolutionsPath,
    resolutions,
    mergedResolutions: written.mergedResolutions,
    rulings: arbOut.rulings,
    summary: arbOut.summary,
    arbiterModel: checked.model,
    arbiterFamily,
  };
}

function findCheckerCidsForBaseCid(state: ReplayedRunState, baseCid: string): string[] {
  return Object.keys(state.checkers).filter((cid) => cid === baseCid || cid.startsWith(`${baseCid}:`));
}

function getPairPermanentFailureFlags(
  journalPath: string,
  cids: readonly [string, string],
): readonly [boolean, boolean] {
  const state = replayJournalIfPresent(journalPath);
  if (!state) return [false, false];
  const hasFailed = (baseCid: string): boolean =>
    findCheckerCidsForBaseCid(state, baseCid).some((cid) => state.checkers[cid]?.status === "failed");
  return [hasFailed(cids[0]), hasFailed(cids[1])];
}

async function retryDeferredCheckerCleanups(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  state: ReplayedRunState | undefined,
): Promise<void> {
  if (!state) return;
  const deferredRecs = Object.values(state.checkers).filter(
    (rec) => !rec.cleanedUp && Boolean(rec.cleanupDeferredError) && (rec.projectId || rec.checkoutDir),
  );
  if (deferredRecs.length === 0) return;
  const results = await Promise.allSettled(
    deferredRecs.map((rec) =>
      rec.status === "capped"
        ? reconcileCappedChecker(client, journalPath, runId, rec.clientRequestId)
        : cleanupRetainedChecker(client, journalPath, runId, rec.clientRequestId),
    ),
  );
  const forbiddenRejection = results.find(
    (r): r is PromiseRejectedResult => r.status === "rejected" && r.reason instanceof CheckerForbiddenToolError,
  );
  if (forbiddenRejection) {
    const postState = replayJournalIfPresent(journalPath);
    const forbiddenErr = forbiddenRejection.reason as CheckerForbiddenToolError;
    const turnKey = stripCheckerLogicalTurnCid(forbiddenErr.clientRequestId);
    const exhausted = postState
      ? findExhaustedForbiddenChecker(postState.checkers, (c) => stripCheckerLogicalTurnCid(c.clientRequestId) === turnKey)
      : undefined;
    if (exhausted) {
      throw forbiddenErr;
    }
  }
}

async function cleanupPairIfAttemptPermanentlyFailed(
  client: McpToolCaller,
  journalPath: string,
  runId: string,
  cids: readonly [string, string],
): Promise<void> {
  const state = replayJournalIfPresent(journalPath);
  if (!state) return;
  const [aFailed, bFailed] = getPairPermanentFailureFlags(journalPath, cids);
  if (!aFailed && !bFailed) return;
  const allCids = [...findCheckerCidsForBaseCid(state, cids[0]), ...findCheckerCidsForBaseCid(state, cids[1])].filter(
    (cid) => {
      const rec = state.checkers[cid];
      if (!rec) return false;
      // Fix H: Keep failed / no_output / projectPreserved checker projects for inspection;
      // only clean up non-failed aborted sibling resources.
      if (rec.projectPreserved === true || rec.status === "failed" || rec.status === "no_output") return false;
      return true;
    },
  );
  const results = await Promise.allSettled(
    allCids.map((cid) =>
      state.checkers[cid]?.status === "capped"
        ? reconcileCappedChecker(client, journalPath, runId, cid)
        : cleanupRetainedChecker(client, journalPath, runId, cid),
    ),
  );
  const forbiddenRejection = results.find(
    (r): r is PromiseRejectedResult => r.status === "rejected" && r.reason instanceof CheckerForbiddenToolError,
  );
  if (forbiddenRejection) {
    throw forbiddenRejection.reason;
  }
}

/**
 * Fix C (R-P1): run both cross-family key writers in parallel so wall time is bounded by
 * max(A, B) instead of A + B. If either writer stalls or fails, abort the sibling's local
 * wait immediately and drain both local tasks via Promise.allSettled. Once both settle,
 * reconcile any retained project/checkout for BOTH writers whenever the journal shows a
 * permanent `checker_failed` (which makes this attempt unusable on retry), and ensure a
 * permanent checker failure is never masked by a sibling's transient or `TokenExpiredError` stop.
 */
async function runKeyWriterPairInParallel<T>(
  runA: (signal: AbortSignal) => Promise<T>,
  runB: (signal: AbortSignal) => Promise<T>,
  opts: {
    readonly getPermanentFailureFlags: () => readonly [boolean, boolean];
    readonly reconcileAfterError: () => Promise<void>;
  },
): Promise<[T, T]> {
  const abortController = new AbortController();
  const wrap = (fn: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    fn(abortController.signal).catch((err) => {
      if (!(err instanceof WaitAbortedError)) {
        abortController.abort();
      }
      throw err;
    });
  const [resA, resB] = await Promise.allSettled([wrap(runA), wrap(runB)]);
  if (resA.status === "fulfilled" && resB.status === "fulfilled") {
    return [resA.value, resB.value];
  }
  const [aFailed, bFailed] = opts.getPermanentFailureFlags();
  const permErrors: unknown[] = [];
  if (resA.status === "rejected" && aFailed) permErrors.push(resA.reason);
  if (resB.status === "rejected" && bFailed) permErrors.push(resB.reason);
  const errors: unknown[] = [];
  if (resA.status === "rejected") errors.push(resA.reason);
  if (resB.status === "rejected") errors.push(resB.reason);
  const forbiddenErr = errors.find((e) => e instanceof CheckerForbiddenToolError);
  const tokenErr = errors.find((e) => e instanceof TokenExpiredError);
  const hardErr = errors.find(
    (e) =>
      !(e instanceof ThreadStalledError) &&
      !(e instanceof CheckerForbiddenToolError) &&
      !(e instanceof CheckerRunawayError) &&
      !(e instanceof CheckerNoOutputError) &&
      !(e instanceof WaitAbortedError) &&
      !(e instanceof TokenExpiredError),
  );
  const runawayOrNoOutputErr = errors.find(
    (e) => e instanceof CheckerRunawayError || e instanceof CheckerNoOutputError,
  );
  const stallErr = errors.find((e) => e instanceof ThreadStalledError);
  const winningErr =
    forbiddenErr ??
    (permErrors.length > 0 ? permErrors[0] : (tokenErr ?? hardErr ?? runawayOrNoOutputErr ?? stallErr ?? errors[0]));
  try {
    await opts.reconcileAfterError();
  } catch (reconcileErr) {
    if (reconcileErr instanceof CheckerForbiddenToolError && !forbiddenErr) {
      throw reconcileErr;
    }
    // Never mask the primary failure if best-effort reconciliation cleanup fails.
  }
  throw winningErr;
}

export async function runKeyStage(params: RunKeyStageParams): Promise<RunKeyStageResult> {
  if (!FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex commit SHA).`);
  }
  assertCrossFamilyKeyWriters(params.lock);

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");
  const attempt = params.attempt ?? 1;
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`Invalid key stage attempt '${String(attempt)}' (expected positive integer).`);
  }
  const ownerClarificationSection = params.ownerClarifications
    ? buildOwnerClarificationsSection(params.ownerClarifications)
    : undefined;
  const decidedTransitionId =
    attempt > 1 ? `${params.runId}:key:decided:r${attempt}` : `${params.runId}:key:decided`;

  const replayed = replayJournalIfPresent(journalPath);
  if (replayed?.keyStage) {
    assertReplayedKeyStageValid(replayed.keyStage, {
      ...params,
      baseLock: params.baseLock ?? params.lock,
      routing: replayed.routing,
      checkers: replayed.checkers,
      refactorScope: replayed.splitParent?.refactorScope,
    });
    return buildKeyStageResult(
      replayed.keyStage.decision,
      replayed.keyStage.baseSha,
      replayed.keyStage.requestSha256,
      replayed.keyStage.keyWriterA,
      replayed.keyStage.keyWriterB,
      true,
      replayed.keyStage.lockedSpec,
      replayed.keyStage.ambiguityReason,
      {
        ...(replayed.keyStage.skipReason ? { skipReason: replayed.keyStage.skipReason } : {}),
        ...(replayed.keyStage.arbitrated ? { arbitrated: true } : {}),
      },
    );
  }

  // Drain any deferred checker cleanups (e.g., after reauthentication following an expired-token failure) before proceeding.
  await retryDeferredCheckerCleanups(params.client, journalPath, params.runId, replayed);

  const cidSuffix = attempt > 1 ? `:r${attempt}` : "";
  const phase4aCidA = `fullsend:${params.runId}:key:key_writer_a:${params.baseSha}${cidSuffix}`;
  const phase4aCidB = `fullsend:${params.runId}:key:key_writer_b:${params.baseSha}${cidSuffix}`;
  const baseLock = params.baseLock ?? params.lock;
  const reserved4a = isDynamicLock(baseLock)
    ? await reserveParallelDispatches({
        runId: params.runId,
        stage: "key",
        journalPath,
        client: params.client,
        baseLock,
        entries: [
          { slot: "key_writer_a", clientRequestId: phase4aCidA },
          { slot: "key_writer_b", clientRequestId: phase4aCidB },
        ],
      })
    : undefined;
  const dispatchOpts4a = reserved4a
    ? { expectedEpoch: reserved4a.epoch, skipPreDispatchValidation: true, lockOverride: reserved4a.lock }
    : undefined;
  let [keyWriterA, keyWriterB] = await runKeyWriterPairInParallel(
    (signal) =>
      runOneKeyWriter("key_writer_a", params, requestPath, journalPath, attempt, ownerClarificationSection, signal, dispatchOpts4a),
    (signal) =>
      runOneKeyWriter("key_writer_b", params, requestPath, journalPath, attempt, ownerClarificationSection, signal, dispatchOpts4a),
    {
      getPermanentFailureFlags: () => getPairPermanentFailureFlags(journalPath, [phase4aCidA, phase4aCidB]),
      reconcileAfterError: () =>
        cleanupPairIfAttemptPermanentlyFailed(params.client, journalPath, params.runId, [phase4aCidA, phase4aCidB]),
    },
  );
  const initialDecision = decideKeyStage(keyWriterA.status, keyWriterB.status);

  // Unanimous no_contract -> skip answer key with recorded rationale from both writers.
  if (initialDecision === "skipped_no_contract") {
    const skipReason = formatUnanimousNoContractReason(keyWriterA, keyWriterB);
    appendJournalEvent(journalPath, {
      runId: params.runId,
      type: "key_stage_decided",
      stage: "key",
      transitionId: decidedTransitionId,
      payload: {
        decision: "skipped_no_contract",
        baseSha: params.baseSha,
        requestSha256: params.expectedRequestSha256,
        keyWriterA,
        keyWriterB,
        skipReason,
      },
    });
    return buildKeyStageResult(
      "skipped_no_contract",
      params.baseSha,
      params.expectedRequestSha256,
      keyWriterA,
      keyWriterB,
      false,
      undefined,
      undefined,
      { skipReason },
    );
  }

  // Fix A + Fix B flow: both writers returned contract (lock/arbitrate spec) OR writers split contract vs no_contract
  // (route split to third-family arbiter, NEVER unilaterally skip).
  const isContractSplit = initialDecision === "key_writer_disagreement";
  const bothStructured = Boolean(
    !isContractSplit &&
      keyWriterA.entryPoint &&
      keyWriterB.entryPoint &&
      keyWriterA.gradeMode &&
      keyWriterB.gradeMode &&
      keyWriterA.publicFixtures &&
      keyWriterA.publicFixtures.length > 0 &&
      keyWriterB.publicFixtures &&
      keyWriterB.publicFixtures.length > 0,
  );
  const writersAgree =
    bothStructured &&
    keyWriterA.gradeMode === keyWriterB.gradeMode &&
    entryPointsEqual(keyWriterA.entryPoint!, keyWriterB.entryPoint!) &&
    rulesEqual(keyWriterA.rules, keyWriterB.rules) &&
    (keyWriterA.gradeMode !== "old-code-grade" || runnerDescriptorsEqual(keyWriterA.baseRunner, keyWriterB.baseRunner));

  let lockedGradeMode: KeyGradeMode;
  let lockedEntryPoint: EntryPointSpec;
  let lockedRules: ReadonlyArray<string>;
  let lockedPublicFixtures: ReadonlyArray<PublicFixtureCase>;
  let lockedBaseRunner: RunnerDescriptor | undefined;
  let arbitrated = false;
  let arbitrationReason: string | undefined;

  if (writersAgree) {
    lockedGradeMode = keyWriterA.gradeMode!;
    lockedEntryPoint = keyWriterA.entryPoint!;
    lockedRules = normalizeRuleIds(keyWriterA.rules);
    lockedPublicFixtures = mergePublicFixtures(keyWriterA.publicFixtures!, keyWriterB.publicFixtures!);
    lockedBaseRunner = keyWriterA.baseRunner;
  } else {
    assertThirdFamilyKeyArbiter(params.lock, replayJournalIfPresent(journalPath));
    const proposalAObj = {
      role: "key_writer_a",
      ...(isContractSplit ? { status: keyWriterA.status } : {}),
      grade_mode: keyWriterA.gradeMode ?? null,
      entry_point: keyWriterA.entryPoint ?? null,
      rules: normalizeRuleIds(keyWriterA.rules),
      base_runner: keyWriterA.baseRunner ?? null,
      public_fixtures: keyWriterA.publicFixtures ?? [],
      reason: keyWriterA.reason,
    };
    const proposalBObj = {
      role: "key_writer_b",
      ...(isContractSplit ? { status: keyWriterB.status } : {}),
      grade_mode: keyWriterB.gradeMode ?? null,
      entry_point: keyWriterB.entryPoint ?? null,
      rules: normalizeRuleIds(keyWriterB.rules),
      base_runner: keyWriterB.baseRunner ?? null,
      public_fixtures: keyWriterB.publicFixtures ?? [],
      reason: keyWriterB.reason,
    };
    const proposalASha256 = sha256Text(canonicalJson(proposalAObj));
    const proposalBSha256 = sha256Text(canonicalJson(proposalBObj));

    const briefSuffix = attempt > 1 ? `-r${attempt}` : "";
    const cidSuffix = attempt > 1 ? `:r${attempt}` : "";
    const arbBriefId = `key-arbiter-${params.baseSha.slice(0, 12)}${briefSuffix}`;
    const arbClientRequestId = `fullsend:${params.runId}:key:arbitrate:${params.baseSha}${cidSuffix}`;
    const arbInstructionsBase = buildKeyArbitrationInstructions({
      proposalA: proposalAObj,
      proposalB: proposalBObj,
      proposalASha256,
      proposalBSha256,
      ...(isContractSplit ? { isContractSplit: true } : {}),
    });
    const arbInstructions = ownerClarificationSection
      ? `${arbInstructionsBase}\n\n${ownerClarificationSection}`
      : arbInstructionsBase;
    const arbBrief = resolveOrAssembleKeyBrief({
      runDir: params.runDir,
      journalPath,
      clientRequestId: arbClientRequestId,
      assemble: () =>
        assembleBrief({
          runDir: params.runDir,
          requestPath,
          expectedRequestSha256: params.expectedRequestSha256,
          role: "arbiter",
          briefId: arbBriefId,
          baseSha: params.baseSha,
          keyArbitration: true,
          extraInstructions: arbInstructions,
        }),
    });
    const validateArb = (raw: unknown) => validateKeyArbitrationOutput(raw, { allowNoContract: isContractSplit });
    const arbChecked = await runChecker({
      runId: params.runId,
      runDir: params.runDir,
      requestPath,
      journalPath,
      repoRoot: params.repoRoot,
      workRoot: params.workRoot,
      role: "arbiter",
      slot: "key_arbiter",
      commitSha: params.baseSha,
      baseSha: params.baseSha,
      brief: {
        briefId: arbBrief.briefId,
        briefPath: arbBrief.briefPath,
        briefSha256: arbBrief.briefSha256,
        requestSha256: arbBrief.requestSha256,
      },
      lock: params.lock,
      baseLock: params.baseLock ?? params.lock,
      capabilities: params.capabilities,
      client: params.client,
      clientRequestId: arbClientRequestId,
      timeoutMs: params.timeoutMs,
      waitPollTimeoutMs: params.waitPollTimeoutMs,
      noProgressTimeoutMs: params.noProgressTimeoutMs,
      wallTimeoutMs: params.wallTimeoutMs,
      now: params.now,
      sleep: params.sleep,
      runtimeMode: params.runtimeMode,
      baseOnly: true,
      outputSchemaOverride: getKeyArbitrationOutputSchema(),
      validateOutputOverride: validateArb,
    });
    const arbOut = validateArb(arbChecked.output);
    if (arbOut.ruling === "no_contract") {
      const skipReason = `Third-family arbiter (${arbChecked.model}) resolved contract/no-contract split as no_contract: ${arbOut.reason}`;
      appendJournalEvent(journalPath, {
        runId: params.runId,
        type: "key_stage_decided",
        stage: "key",
        transitionId: decidedTransitionId,
        payload: {
          decision: "skipped_no_contract",
          baseSha: params.baseSha,
          requestSha256: params.expectedRequestSha256,
          keyWriterA,
          keyWriterB,
          skipReason,
          arbitrated: true,
        },
      });
      return buildKeyStageResult(
        "skipped_no_contract",
        params.baseSha,
        params.expectedRequestSha256,
        keyWriterA,
        keyWriterB,
        false,
        undefined,
        undefined,
        { skipReason, arbitrated: true },
      );
    }
    if (arbOut.ruling === "ambiguous") {
      appendJournalEvent(journalPath, {
        runId: params.runId,
        type: "key_stage_decided",
        stage: "key",
        transitionId: decidedTransitionId,
        payload: {
          decision: "key_spec_ambiguous",
          baseSha: params.baseSha,
          requestSha256: params.expectedRequestSha256,
          keyWriterA,
          keyWriterB,
          ambiguityReason: arbOut.reason,
        },
      });
      return buildKeyStageResult(
        "key_spec_ambiguous",
        params.baseSha,
        params.expectedRequestSha256,
        keyWriterA,
        keyWriterB,
        false,
        undefined,
        arbOut.reason,
      );
    }
    lockedGradeMode = arbOut.grade_mode!;
    lockedEntryPoint = arbOut.entry_point!;
    lockedRules = normalizeRuleIds(arbOut.rules);
    lockedPublicFixtures = arbOut.public_fixtures;
    lockedBaseRunner = arbOut.base_runner ?? undefined;
    arbitrated = true;
    arbitrationReason = arbOut.reason;
  }

  const finalDecision: KeyStageDecision = "contract_required";

  // Probe base_runner on baseSha when old-code-grade is selected; fall back to oracle-grade if base cannot run it.
  if (lockedGradeMode === "old-code-grade") {
    if (!lockedBaseRunner) {
      lockedGradeMode = "oracle-grade";
    } else {
      const baseProbe = await verifyRunnerShimOnCommit({
        repoRoot: params.repoRoot,
        commitSha: params.baseSha,
        workRoot: params.workRoot ?? join(params.runDir, "key-probes"),
        runDir: params.runDir,
        runner: lockedBaseRunner,
        fixtures: lockedPublicFixtures,
        label: "base runner probe",
      });
      if (!baseProbe.ok) {
        lockedGradeMode = "oracle-grade";
        lockedBaseRunner = undefined;
      }
    }
  }

  // Phase 4b: author executable oracles & input generators into <runDir>/oracles/ (OUTSIDE candidate repo).
  const oraclesDir = join(params.runDir, "oracles");
  mkdirSync(oraclesDir, { recursive: true, mode: 0o700 });
  chmodSync(oraclesDir, 0o700);

  const hasBaseFile = (rel: string): boolean =>
    Bun.spawnSync(["git", "cat-file", "-e", `${params.baseSha}:${rel}`], {
      cwd: params.repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode === 0;
  const requirePythonOracle =
    lockedGradeMode === "oracle-grade" && hasBaseFile("tsconfig.base.json") && hasBaseFile("scripts/arch.py");

  const oraclePhaseBase = buildKeyOraclePhaseInstructions({
    gradeMode: lockedGradeMode,
    entryPoint: lockedEntryPoint,
    rules: lockedRules,
    publicFixtures: lockedPublicFixtures,
    generatorOnly: lockedGradeMode === "old-code-grade",
    requirePythonOracle,
  });
  const oraclePhaseInstructions = ownerClarificationSection
    ? `${oraclePhaseBase}\n\n${ownerClarificationSection}`
    : oraclePhaseBase;

  const extFor = (lang: OracleLanguage): string => oracleExtFor(lang);
  const writeOracleFile = (filename: string, content: string, mode = 0o600): string => {
    const filePath = join(oraclesDir, filename);
    writeFileAtomic(filePath, content, mode);
    return filePath;
  };
  const briefSuffix = attempt > 1 ? `-r${attempt}` : "";

  const stopKeyProtocolFailed = (reason: string): RunKeyStageResult => {
    appendJournalEvent(journalPath, {
      runId: params.runId,
      type: "key_stage_decided",
      stage: "key",
      transitionId: decidedTransitionId,
      payload: {
        decision: "key_oracle_protocol_failed",
        baseSha: params.baseSha,
        requestSha256: params.expectedRequestSha256,
        keyWriterA,
        keyWriterB,
        ambiguityReason: reason,
      },
    });
    return buildKeyStageResult(
      "key_oracle_protocol_failed",
      params.baseSha,
      params.expectedRequestSha256,
      keyWriterA,
      keyWriterB,
      false,
      undefined,
      reason,
    );
  };

  const stopKeyOracleAmbiguous = (reason: string, disagreementIds: ReadonlyArray<string>): RunKeyStageResult => {
    appendJournalEvent(journalPath, {
      runId: params.runId,
      type: "key_stage_decided",
      stage: "key",
      transitionId: decidedTransitionId,
      payload: {
        decision: "key_oracle_ambiguous",
        baseSha: params.baseSha,
        requestSha256: params.expectedRequestSha256,
        keyWriterA,
        keyWriterB,
        ambiguityReason: reason,
      },
    });
    return {
      status: "key_oracle_ambiguous",
      baseSha: params.baseSha,
      requestSha256: params.expectedRequestSha256,
      keyWriterA,
      keyWriterB,
      reason,
      disagreementIds,
      replayed: false,
    };
  };

  const buildProtocolRepairPrompt = (failureReason: string, generatorOnly: boolean): string => {
    const base = buildOracleProtocolRepairInstructions({
      gradeMode: lockedGradeMode,
      entryPoint: lockedEntryPoint,
      rules: lockedRules,
      publicFixtures: lockedPublicFixtures,
      generatorOnly,
      requirePythonOracle,
      failureReason,
    });
    return ownerClarificationSection ? `${base}\n\n${ownerClarificationSection}` : base;
  };

  const runProtocolRepairForAuthors = async (req: {
    readonly errA?: string;
    readonly errB?: string;
    readonly generatorOnly: boolean;
    readonly phaseTag: string;
  }): Promise<{ readonly repairedA?: KeyOracleAuthorOutput; readonly repairedB?: KeyOracleAuthorOutput }> => {
    const cidA = `fullsend:${params.runId}:key:oracle-protocol-repair:${req.phaseTag}:key_writer_a:${params.baseSha}${cidSuffix}`;
    const cidB = `fullsend:${params.runId}:key:oracle-protocol-repair:${req.phaseTag}:key_writer_b:${params.baseSha}${cidSuffix}`;
    const briefIdA = `key-writer-a-protocol-repair-${req.phaseTag}-${params.baseSha.slice(0, 12)}${briefSuffix}`;
    const briefIdB = `key-writer-b-protocol-repair-${req.phaseTag}-${params.baseSha.slice(0, 12)}${briefSuffix}`;
    if (req.errA && req.errB) {
      const [repairedA, repairedB] = await runKeyWriterPairInParallel(
        (signal) =>
          runKeyOracleAuthorWithIds(
            "key_writer_a",
            params,
            requestPath,
            journalPath,
            briefIdA,
            cidA,
            buildProtocolRepairPrompt(req.errA!, req.generatorOnly),
            req.generatorOnly,
            signal,
          ),
        (signal) =>
          runKeyOracleAuthorWithIds(
            "key_writer_b",
            params,
            requestPath,
            journalPath,
            briefIdB,
            cidB,
            buildProtocolRepairPrompt(req.errB!, req.generatorOnly),
            req.generatorOnly,
            signal,
          ),
        {
          getPermanentFailureFlags: () => getPairPermanentFailureFlags(journalPath, [cidA, cidB]),
          reconcileAfterError: () =>
            cleanupPairIfAttemptPermanentlyFailed(params.client, journalPath, params.runId, [cidA, cidB]),
        },
      );
      return { repairedA, repairedB };
    }
    if (req.errA) {
      const repairedA = await runKeyOracleAuthorWithIds(
        "key_writer_a",
        params,
        requestPath,
        journalPath,
        briefIdA,
        cidA,
        buildProtocolRepairPrompt(req.errA, req.generatorOnly),
        req.generatorOnly,
      );
      return { repairedA };
    }
    if (req.errB) {
      const repairedB = await runKeyOracleAuthorWithIds(
        "key_writer_b",
        params,
        requestPath,
        journalPath,
        briefIdB,
        cidB,
        buildProtocolRepairPrompt(req.errB, req.generatorOnly),
        req.generatorOnly,
      );
      return { repairedB };
    }
    return {};
  };

  let oracleACommand: string | null = keyWriterA.oracleCommand;
  let oracleBCommand: string | null = keyWriterB.oracleCommand;
  let oracleFiles: string[] | undefined;
  let resolutionsPath: string | undefined;
  let oracleResolutions: Readonly<Record<string, "A" | "B">> | undefined;
  let wrapperPath: string;

  if (lockedGradeMode === "oracle-grade") {
    const phase4bCidA = `fullsend:${params.runId}:key:oracle:key_writer_a:${params.baseSha}${cidSuffix}`;
    const phase4bCidB = `fullsend:${params.runId}:key:oracle:key_writer_b:${params.baseSha}${cidSuffix}`;
    const reserved4b = isDynamicLock(baseLock)
      ? await reserveParallelDispatches({
          runId: params.runId,
          stage: "key",
          journalPath,
          client: params.client,
          baseLock,
          entries: [
            { slot: "key_writer_a", clientRequestId: phase4bCidA },
            { slot: "key_writer_b", clientRequestId: phase4bCidB },
          ],
        })
      : undefined;
    const dispatchOpts4b = reserved4b
      ? { expectedEpoch: reserved4b.epoch, skipPreDispatchValidation: true, lockOverride: reserved4b.lock }
      : undefined;
    let [authorA, authorB] = await runKeyWriterPairInParallel(
      (signal) =>
        runKeyOracleAuthor("key_writer_a", params, requestPath, journalPath, oraclePhaseInstructions, false, attempt, signal, dispatchOpts4b),
      (signal) =>
        runKeyOracleAuthor("key_writer_b", params, requestPath, journalPath, oraclePhaseInstructions, false, attempt, signal, dispatchOpts4b),
      {
        getPermanentFailureFlags: () => getPairPermanentFailureFlags(journalPath, [phase4bCidA, phase4bCidB]),
        reconcileAfterError: () =>
          cleanupPairIfAttemptPermanentlyFailed(params.client, journalPath, params.runId, [phase4bCidA, phase4bCidB]),
      },
    );

    const crossCheckSeedCount = Math.max(0, params.oracleCrossCheckSeeds ?? DEFAULT_ORACLE_CROSS_CHECK_SEEDS);
    const drawSchedule: ReadonlyArray<{ readonly seed: string; readonly attempt: number; readonly isSmoke: boolean }> = [
      { seed: "smoke", attempt: 1, isSmoke: true },
      ...Array.from({ length: crossCheckSeedCount }, (_, i) => {
        const k = i + 1;
        return {
          seed: sha256Text(`${params.runId}:${params.baseSha}:oracle-crosscheck:${k}`).slice(0, 16),
          attempt: k,
          isSmoke: false,
        };
      }),
    ];

    const writeAndValidatePairOnAllDraws = async () => {
      const oracleAPath = writeOracleFile(`oracle_a.${extFor(authorA.language)}`, authorA.oracle_source);
      const oracleBPath = writeOracleFile(`oracle_b.${extFor(authorB.language)}`, authorB.oracle_source);
      const genAPath = writeOracleFile(`gen_a.${extFor(authorA.language)}`, authorA.input_gen_source);
      const genBPath = writeOracleFile(`gen_b.${extFor(authorB.language)}`, authorB.input_gen_source);
      const nextWrapperPath = writeOracleFile(
        "input-gen-wrapper.py",
        buildInputGenWrapperSource(
          [
            { runtime: authorA.language, scriptPath: genAPath },
            { runtime: authorB.language, scriptPath: genBPath },
          ],
          lockedRules,
        ),
        0o700,
      );
      const nextOracleA: OracleArtifactRef = {
        language: authorA.language,
        path: oracleAPath,
        command: formatScriptCommand(authorA.language, oracleAPath),
      };
      const nextOracleB: OracleArtifactRef = {
        language: authorB.language,
        path: oracleBPath,
        command: formatScriptCommand(authorB.language, oracleBPath),
      };

      // Validate each author's oracle on public fixtures AND each author's generator individually on the
      // EXACT wrapper arguments (`<seed>:g0` for A, `<seed>:g1` for B) across smoke + all seeded draws.
      // Never forward any shared wrapper diagnostic across authors.
      const [smokeA, smokeB, genResultsA, genResultsB] = await Promise.all([
        runJsonProtocolCommand({
          argv: [nextOracleA.language, nextOracleA.path],
          cwd: oraclesDir,
          fixtures: lockedPublicFixtures,
          label: "oracle_a smoke test",
        }),
        runJsonProtocolCommand({
          argv: [nextOracleB.language, nextOracleB.path],
          cwd: oraclesDir,
          fixtures: lockedPublicFixtures,
          label: "oracle_b smoke test",
        }),
        Promise.all(
          drawSchedule.map((d) =>
            validateSingleInputGenerator(authorA.language, genAPath, `${d.seed}:g0`, d.attempt).then((res) => ({
              draw: d,
              res,
            })),
          ),
        ),
        Promise.all(
          drawSchedule.map((d) =>
            validateSingleInputGenerator(authorB.language, genBPath, `${d.seed}:g1`, d.attempt).then((res) => ({
              draw: d,
              res,
            })),
          ),
        ),
      ]);

      const errsA: string[] = [];
      const errsB: string[] = [];
      if (requirePythonOracle && authorA.language !== "python3") {
        errsA.push(`oracle_a used language '${authorA.language}'; TypeScript repos require language 'python3' so the builder's .ts runner does not collide with the hidden oracles' language.`);
      }
      if (requirePythonOracle && authorB.language !== "python3") {
        errsB.push(`oracle_b used language '${authorB.language}'; TypeScript repos require language 'python3' so the builder's .ts runner does not collide with the hidden oracles' language.`);
      }
      if (!smokeA.ok) errsA.push(`oracle_a failed public-fixture protocol check: ${smokeA.reason}`);
      if (!smokeB.ok) errsB.push(`oracle_b failed public-fixture protocol check: ${smokeB.reason}`);

      const drawMergeInputs: Array<{
        readonly seed: string;
        readonly sources: ReadonlyArray<string>;
        readonly includeInMerged: boolean;
      }> = [];
      for (let i = 0; i < drawSchedule.length; i += 1) {
        const d = drawSchedule[i]!;
        const rA = genResultsA[i]!.res;
        const rB = genResultsB[i]!.res;
        if (!rA.ok) errsA.push(`gen_a failed protocol check (seed=${d.seed}:g0, attempt=${d.attempt}): ${rA.reason}`);
        if (!rB.ok) errsB.push(`gen_b failed protocol check (seed=${d.seed}:g1, attempt=${d.attempt}): ${rB.reason}`);
        if (rA.ok && rB.ok) {
          drawMergeInputs.push({
            seed: d.seed,
            sources: [rA.rawStdout, rB.rawStdout],
            includeInMerged: !d.isSmoke,
          });
        }
      }

      if (errsA.length > 0 || errsB.length > 0) {
        return {
          ok: false as const,
          oracleA: nextOracleA,
          oracleB: nextOracleB,
          wrapperPath: nextWrapperPath,
          sharedFailure: false,
          errA: errsA.length > 0 ? errsA.join("\n") : undefined,
          errB: errsB.length > 0 ? errsB.join("\n") : undefined,
        };
      }

      // Apply the EXACT wrapper merge, dedup, rule-reassignment, and post-dedup rule coverage semantics
      // per draw (preserving Python int vs float types like `1` vs `1.0`) while keeping diagnostics isolated.
      const merged = await mergeRawCasesWithPython({
        draws: drawMergeInputs,
        publicFixturesJson: JSON.stringify(lockedPublicFixtures),
        requiredRules: lockedRules,
      });
      if (!merged.ok) {
        if (merged.missingByDraw && merged.missingByDraw.length > 0) {
          const covErrsA: string[] = [];
          const covErrsB: string[] = [];
          for (const item of merged.missingByDraw) {
            covErrsA.push(
              `gen_a combined draw (seed=${item.seed}) missed locked rule(s) after deduplication: ${item.missing.join(", ")}. Ensure your generator produces distinct inputs covering every locked rule.`,
            );
            covErrsB.push(
              `gen_b combined draw (seed=${item.seed}) missed locked rule(s) after deduplication: ${item.missing.join(", ")}. Ensure your generator produces distinct inputs covering every locked rule.`,
            );
          }
          return {
            ok: false as const,
            oracleA: nextOracleA,
            oracleB: nextOracleB,
            wrapperPath: nextWrapperPath,
            sharedFailure: true,
            errA: covErrsA.join("\n"),
            errB: covErrsB.join("\n"),
          };
        }
        return {
          ok: false as const,
          oracleA: nextOracleA,
          oracleB: nextOracleB,
          wrapperPath: nextWrapperPath,
          sharedFailure: true,
          errA: `Failed to merge cross-check cases: ${merged.reason}`,
          errB: `Failed to merge cross-check cases: ${merged.reason}`,
        };
      }

      const [runA, runB] = await Promise.all([
        runJsonProtocolCommand({
          argv: [nextOracleA.language, nextOracleA.path],
          cwd: oraclesDir,
          fixtures: lockedPublicFixtures,
          casesPayloadJson: merged.runnerPayloadJson,
          expectedCaseCount: merged.caseCount,
          label: "oracle_a seeded cross-check",
        }),
        runJsonProtocolCommand({
          argv: [nextOracleB.language, nextOracleB.path],
          cwd: oraclesDir,
          fixtures: lockedPublicFixtures,
          casesPayloadJson: merged.runnerPayloadJson,
          expectedCaseCount: merged.caseCount,
          label: "oracle_b seeded cross-check",
        }),
      ]);
      if (!runA.ok) errsA.push(`oracle_a failed seeded cross-check protocol: ${runA.reason}`);
      if (!runB.ok) errsB.push(`oracle_b failed seeded cross-check protocol: ${runB.reason}`);
      if (!runA.ok || !runB.ok || errsA.length > 0 || errsB.length > 0) {
        return {
          ok: false as const,
          oracleA: nextOracleA,
          oracleB: nextOracleB,
          wrapperPath: nextWrapperPath,
          sharedFailure: false,
          errA: errsA.length > 0 ? errsA.join("\n") : undefined,
          errB: errsB.length > 0 ? errsB.join("\n") : undefined,
        };
      }

      return {
        ok: true as const,
        oracleA: nextOracleA,
        oracleB: nextOracleB,
        wrapperPath: nextWrapperPath,
        merged,
        rawStdoutA: runA.rawStdout,
        rawStdoutB: runB.rawStdout,
      };
    };

    // Track single-repair eligibility strictly PER AUTHOR so one author's generator failure never consumes the other author's repair turn.
    // Shared post-dedup coverage failures remain repairable as long as at least one author still has an unused repair turn.
    let repairedProtocolA = false;
    let repairedProtocolB = false;
    let repairPass = 0;
    let validated = await writeAndValidatePairOnAllDraws();
    while (!validated.ok) {
      const needA = Boolean(validated.errA);
      const needB = Boolean(validated.errB);
      const canRepairA = needA && !repairedProtocolA;
      const canRepairB = needB && !repairedProtocolB;
      const blocked = validated.sharedFailure
        ? !canRepairA && !canRepairB
        : (needA && !canRepairA) || (needB && !canRepairB) || (!canRepairA && !canRepairB);
      if (blocked) {
        const combined = [validated.errA, validated.errB].filter(Boolean).join("\n");
        return stopKeyProtocolFailed(`Phase 4b protocol validation failed after author repair:\n${combined}`);
      }
      repairPass += 1;
      const repaired = await runProtocolRepairForAuthors({
        errA: canRepairA ? validated.errA : undefined,
        errB: canRepairB ? validated.errB : undefined,
        generatorOnly: false,
        phaseTag: `protocol-${repairPass}`,
      });
      if (repaired.repairedA) {
        authorA = repaired.repairedA;
        repairedProtocolA = true;
      }
      if (repaired.repairedB) {
        authorB = repaired.repairedB;
        repairedProtocolB = true;
      }
      validated = await writeAndValidatePairOnAllDraws();
    }

    wrapperPath = validated.wrapperPath;
    let oracleA = validated.oracleA;
    let oracleB = validated.oracleB;
    const { merged, rawStdoutA, rawStdoutB } = validated;

    const initialDisagreements = await crossCheckOracleOutputsWithPython({
      casesJson: merged.casesJson,
      oracleAStdout: rawStdoutA,
      oracleBStdout: rawStdoutB,
      modelA: keyWriterA.model,
      modelB: keyWriterB.model,
    });
    if (initialDisagreements.length > 0) {
      // Step 1: 1 independent isolated author repair turn per author (never showing peer outputs/code).
      const repaired = await repairOracleAuthorsForDisagreements({
        ...params,
        requestPath,
        journalPath,
        oraclesDir,
        lockedSpec: {
          gradeMode: lockedGradeMode,
          entryPoint: lockedEntryPoint,
          rules: lockedRules,
          publicFixtures: lockedPublicFixtures,
        },
        disagreements: initialDisagreements,
        validationCases: lockedPublicFixtures,
        validationPayloadJson: merged.runnerPayloadJson,
        validationExpectedCount: merged.caseCount,
        existingOracleA: oracleA,
        existingOracleB: oracleB,
        briefIdPrefix: `key-oracle-repair-${params.baseSha.slice(0, 12)}${briefSuffix}`,
        cidPrefix: `fullsend:${params.runId}:key:oracle-disagreement-repair:${params.baseSha}${cidSuffix}`,
        ...(requirePythonOracle ? { preserveExistingLanguage: true } : {}),
        ...(ownerClarificationSection ? { ownerClarificationSection } : {}),
      });
      oracleA = repaired.oracleA;
      oracleB = repaired.oracleB;
      const finalRawStdoutA = repaired.rawStdoutA ?? rawStdoutA;
      const finalRawStdoutB = repaired.rawStdoutB ?? rawStdoutB;

      // Step 2: Re-check via Python keytool-parity comparator and route any remaining disagreements to per-case third-family arbiter.
      const remainingDisagreements = await crossCheckOracleOutputsWithPython({
        casesJson: merged.casesJson,
        oracleAStdout: finalRawStdoutA,
        oracleBStdout: finalRawStdoutB,
        modelA: keyWriterA.model,
        modelB: keyWriterB.model,
      });
      if (remainingDisagreements.length > 0) {
        const arbRes = await resolveOracleDisagreementsWithArbiter({
          ...params,
          requestPath,
          journalPath,
          oraclesDir,
          journalStage: "key",
          phase: "key",
          entryPoint: lockedEntryPoint,
          rules: lockedRules,
          modelA: keyWriterA.model,
          modelB: keyWriterB.model,
          disagreements: remainingDisagreements,
          briefId: `key-oracle-arbiter-${params.baseSha.slice(0, 12)}${briefSuffix}`,
          clientRequestId: `fullsend:${params.runId}:key:oracle-arbiter:${params.baseSha}${cidSuffix}`,
          transitionId: `${params.runId}:key:oracle-disagreements-resolved${cidSuffix}`,
          oracleACommand: oracleA.command,
          oracleBCommand: oracleB.command,
          oracleFiles: [oracleA.path, oracleB.path],
          ...(ownerClarificationSection ? { ownerClarificationSection } : {}),
        });
        if (arbRes.status === "ambiguous") {
          return stopKeyOracleAmbiguous(
            arbRes.reason,
            arbRes.ambiguousRulings.map((r) => r.id),
          );
        }
        resolutionsPath = arbRes.resolutionsPath;
        oracleResolutions = arbRes.mergedResolutions;
      }
    }

    oracleACommand = oracleA.command;
    oracleBCommand = oracleB.command;
    oracleFiles = [oracleA.path, oracleB.path];
  } else {
    let authorA = await runKeyOracleAuthor(
      "key_writer_a",
      params,
      requestPath,
      journalPath,
      oraclePhaseInstructions,
      true,
      attempt,
    );
    const writeAndValidateGenOnly = async () => {
      const genAPath = writeOracleFile(`gen_a.${extFor(authorA.language)}`, authorA.input_gen_source);
      const nextWrapperPath = writeOracleFile(
        "input-gen-wrapper.py",
        buildInputGenWrapperSource([{ runtime: authorA.language, scriptPath: genAPath }], lockedRules),
        0o700,
      );
      const genCheck = await validateSingleInputGenerator(authorA.language, genAPath, "smoke:g0", 1);
      if (!genCheck.ok) {
        return { ok: false as const, wrapperPath: nextWrapperPath, error: genCheck.reason };
      }
      const wrapperCheck = await drawSeededInputCases(nextWrapperPath, "smoke", 1, lockedRules);
      if (!wrapperCheck.ok) {
        return { ok: false as const, wrapperPath: nextWrapperPath, error: wrapperCheck.reason };
      }
      return { ok: true as const, wrapperPath: nextWrapperPath };
    };

    let genVal = await writeAndValidateGenOnly();
    if (!genVal.ok) {
      const repaired = await runProtocolRepairForAuthors({
        errA: `gen_a failed input-generator protocol check: ${genVal.error}`,
        generatorOnly: true,
        phaseTag: "gen-only",
      });
      if (repaired.repairedA) {
        authorA = repaired.repairedA;
      }
      genVal = await writeAndValidateGenOnly();
      if (!genVal.ok) {
        return stopKeyProtocolFailed(`Phase 4b input generator protocol validation failed after author repair:\n${genVal.error}`);
      }
    }
    wrapperPath = genVal.wrapperPath;
    oracleACommand = null;
    oracleBCommand = null;
  }

  const inputGenCommand = formatScriptCommand("python3", wrapperPath);

  keyWriterA = { ...keyWriterA, oracleCommand: oracleACommand, rules: lockedRules };
  keyWriterB = { ...keyWriterB, oracleCommand: oracleBCommand, rules: lockedRules };

  const lockedSpec: LockedKeySpecRecord = {
    gradeMode: lockedGradeMode,
    entryPoint: lockedEntryPoint,
    rules: lockedRules,
    publicFixtures: lockedPublicFixtures,
    ...(lockedBaseRunner ? { baseRunner: lockedBaseRunner } : {}),
    inputGenCommand,
    ...(oracleFiles ? { oracleFiles } : {}),
    ...(resolutionsPath ? { resolutionsPath } : {}),
    ...(oracleResolutions ? { oracleResolutions } : {}),
    ...(arbitrated ? { arbitrated } : {}),
    ...(arbitrationReason ? { arbitrationReason } : {}),
  };

  appendJournalEvent(journalPath, {
    runId: params.runId,
    type: "key_stage_decided",
    stage: "key",
    transitionId: decidedTransitionId,
    payload: {
      decision: finalDecision,
      baseSha: params.baseSha,
      requestSha256: params.expectedRequestSha256,
      keyWriterA,
      keyWriterB,
      lockedSpec,
    },
  });

  return buildKeyStageResult(
    finalDecision,
    params.baseSha,
    params.expectedRequestSha256,
    keyWriterA,
    keyWriterB,
    false,
    lockedSpec,
  );
}

function formatBuilderReplyPrompt(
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
  const outOfScopeIds = reviewOutput.findings.filter((f) => f.in_scope === false).map((f) => `\`${f.id}\``);
  if (outOfScopeIds.length > 0) {
    lines.splice(
      lines.length - 1,
      0,
      `- Out of scope (${outOfScopeIds.join(", ")}): these never block, whatever their severity, and may be declined with a reason (they become follow-ups in the PR) unless the fix is trivial.`,
    );
  }
  if (generalRuleInstruction?.trim()) {
    lines.push(`**Required general rule:** ${generalRuleInstruction.trim()}`, "");
  }
  for (const f of reviewOutput.findings) {
    const loc = f.line !== null ? `${f.file}:${f.line}` : f.file;
    lines.push(`- [${f.id}] (${f.severity}, category=${f.category}) ${loc}: ${f.summary}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function requestBuilderReplyViaT3(params: RequestBuilderReplyViaT3Params): Promise<unknown> {
  const attempt = params.attempt ?? 1;
  const clientRequestId =
    params.clientRequestId?.trim() ||
    `fullsend:${params.runId}:builder-reply:round-${params.round}:${params.headSha}:attempt-${attempt}`;
  const totalTimeoutMs = params.timeoutMs ?? 600_000;
  const stage = `review:round-${params.round}:builder-reply`;
  const turn = await runAgentTurn({
    client: params.client,
    stage,
    dispatch: async () => {
      const sent = await createT3Port(params.client).sendThread({
        threadId: params.threadId,
        mode: "queue",
        clientRequestId,
        outputSchema: getBuilderReplyOutputSchema(params.reviewOutput.findings),
        message: formatBuilderReplyPrompt(
          params.round,
          params.headSha,
          params.reviewOutput,
          params.generalRuleInstruction,
        ),
        ...(params.resolvedRoute !== undefined ? { resolvedRoute: params.resolvedRoute } : {}),
      });
      return { threadId: params.threadId, threadRunId: sent.runId };
    },
    wait: ({ threadRunId }) => ({
      timeoutMs: totalTimeoutMs,
      pollCapMs: params.waitPollTimeoutMs ?? Math.min(30_000, totalTimeoutMs),
      stage,
      timeoutMessage: `Builder reply timed out on round ${params.round} (threadId=${params.threadId}, runId=${threadRunId ?? "latest"}).`,
    }),
    validate: (waited) => {
      if (waited.status && waited.status !== "completed") {
        if (TERMINAL_FAILED_RUN_STATUSES.has(waited.status)) {
          throw new BuilderReplyTerminalError(params.threadId, waited.status);
        }
        throw new Error(
          `Builder reply thread '${params.threadId}' ended with non-completed status '${waited.status}'.`,
        );
      }
      return { ok: true, value: waited.output };
    },
  });
  return turn.value;
}

function reconstructValidatedReviewerOutput(roundRec: ReviewRoundRecord, expectedBaseSha: string): ReviewerOutput {
  const validated = validateCheckerOutput("reviewer", {
    verdict: roundRec.verdict,
    reviewed_base: roundRec.baseSha,
    reviewed_head: roundRec.headSha,
    findings: roundRec.findings,
  });
  if (validated.reviewed_base !== expectedBaseSha) {
    throw new Error(
      `Journaled review round ${roundRec.round} baseSha '${validated.reviewed_base}' disagrees with expected '${expectedBaseSha}'.`,
    );
  }
  return validated;
}

function recordStageStop(
  journalPath: string,
  runId: string,
  reason: string,
  roundsUsed: number,
  headSha: string,
  openFindings: ReadonlyArray<ReviewerFinding>,
  details?: Readonly<Record<string, unknown>>,
  decisionsMade?: ReadonlyArray<RecordedDecisionRecord>,
): RunReviewLoopResult {
  appendJournalEvent(journalPath, {
    runId,
    type: "stage_stopped",
    stage: "review",
    transitionId: `${runId}:review:stopped:${roundsUsed}`,
    payload: {
      reason,
      roundsUsed,
      headSha,
      openFindings,
      ...(details ? { details } : {}),
    },
  });
  return {
    status: "stopped",
    reason,
    roundsUsed,
    headSha,
    openFindings,
    ...(details ? { details } : {}),
    ...(decisionsMade && decisionsMade.length > 0 ? { decisionsMade } : {}),
    replayed: false,
  };
}

function verifiedSettledDismissalsForBrief(
  state: ReplayedRunState | undefined,
  lock: LockFile,
): ReadonlyArray<ArbiterRulingRecord> {
  if (!state) return [];
  return state.settledDismissals.filter((r) => isVerifiedSettledDismissal(r, lock, state.checkers));
}

function priorSettledDismissalsForRound(
  state: ReplayedRunState | undefined,
  round: number,
  roundStartedSeq: number | undefined,
  lock: LockFile,
): ReadonlyArray<ArbiterRulingRecord> {
  if (!state) return [];
  return state.settledDismissals.filter(
    (r) =>
      isVerifiedSettledDismissal(r, lock, state.checkers) &&
      (r.round < round || (roundStartedSeq !== undefined && r.recordedSeq < roundStartedSeq)),
  );
}

function toPersistedReviewContext(ctx: ReviewRoundContext): PersistedReviewContext {
  const out: Record<string, unknown> = {};
  if (ctx.diffCommand !== undefined) out.diffCommand = ctx.diffCommand;
  if (ctx.proofSummary !== undefined) out.proofSummary = ctx.proofSummary;
  if (ctx.sweepGroups !== undefined) out.sweepGroups = [...ctx.sweepGroups];
  if (ctx.integrityRulings !== undefined) out.integrityRulings = [...ctx.integrityRulings];
  if (ctx.builderClaims !== undefined) {
    out.builderClaims = Array.isArray(ctx.builderClaims) ? [...ctx.builderClaims] : ctx.builderClaims;
  }
  if (ctx.extraInstructions !== undefined) out.extraInstructions = ctx.extraInstructions;
  return out as PersistedReviewContext;
}

/** R-P24: hard cap on review rounds when the in-scope blocker count keeps dropping. */
export const REVIEW_PROGRESS_HARD_CAP_ROUNDS = 5;

/**
 * R-P24: the review round limit, decided from journaled findings. Below the base limit another round
 * is always allowed; from the base limit up to the hard cap, only while the in-scope blocker count is
 * strictly lower than the round before.
 */
export function reviewRoundLimitReached(params: {
  readonly round: number;
  readonly baseMaxRounds: number;
  readonly hardCapRounds: number;
  readonly findingsByRound: ReadonlyMap<number, ReadonlyArray<ReviewerFinding>>;
}): boolean {
  if (params.round >= params.hardCapRounds) return true;
  if (params.round < params.baseMaxRounds) return false;
  const current = params.findingsByRound.get(params.round);
  const previous = params.findingsByRound.get(params.round - 1);
  if (!current || !previous) return true;
  return current.filter(isBlockingFinding).length >= previous.filter(isBlockingFinding).length;
}

export async function runReviewLoop(params: RunReviewLoopParams): Promise<RunReviewLoopResult> {
  if (!FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex commit SHA).`);
  }
  if (!FULL_SHA_RE.test(params.headSha)) {
    throw new Error(`Invalid headSha '${params.headSha}' (expected 40-hex commit SHA).`);
  }
  if (params.enableArbiter && params.onDispute) {
    throw new Error("Cannot specify both enableArbiter=true and a custom onDispute handler.");
  }
  assertCrossFamilyReviewerAndBuilder(params.lock);
  if (params.enableArbiter) {
    assertThirdFamilyArbiter(params.lock);
  }
  const extraMaxRounds = params.extraMaxRounds ?? 0;
  if (!Number.isInteger(extraMaxRounds) || extraMaxRounds < 0) {
    throw new Error(`Invalid extraMaxRounds '${String(extraMaxRounds)}' (expected non-negative integer).`);
  }
  const maxRounds = resolveReviewerMaxRounds(params.lock) + extraMaxRounds;

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");

  const replayed = replayJournalIfPresent(journalPath);
  const existingLoop = replayed?.reviewLoop;
  // A loop journaled before R-P24 has no hard cap recorded and keeps the fixed limit.
  const hardCapRounds =
    existingLoop && existingLoop.rounds.length > 0
      ? Math.max(existingLoop.hardCapRounds ?? maxRounds, maxRounds)
      : Math.max(REVIEW_PROGRESS_HARD_CAP_ROUNDS, maxRounds);
  const effectiveFindingsForRound = (
    state: ReplayedRunState | undefined,
    r: ReviewRoundRecord,
  ): ReadonlyArray<ReviewerFinding> => {
    const raw = r.findings ?? [];
    if (!state || raw.length === 0) return raw;
    // Apply the exact same anchor-aware settled-dismissal filter used during the review round itself,
    // so a re-raised finding on a modified file is NOT falsely excluded.
    const priorSettled = priorSettledDismissalsForRound(state, r.round, r.startedSeq, params.lock);
    const { activeFindings: unsettled } = filterSettledDismissals(raw, priorSettled, params.lock, state.checkers, {
      repoRoot: params.repoRoot,
      headSha: r.headSha,
    });
    const downgradedIds = new Set<string>();
    for (const dg of state.downgradedFindings) {
      if (dg.round === r.round) downgradedIds.add(dg.findingId);
    }
    const dismissedIdsThisRound = new Set<string>();
    for (const ar of state.arbiterRulings) {
      if (ar.round === r.round && (ar.ruling === "dismiss" || ar.agreesWith === "builder")) {
        dismissedIdsThisRound.add(ar.findingId);
      }
    }
    for (const dm of state.decisionsMade) {
      if (dm.round === r.round && dm.agreesWith === "builder") {
        dismissedIdsThisRound.add(dm.findingId);
      }
    }
    return unsettled
      .filter((f) => !dismissedIdsThisRound.has(f.id))
      .map((f) => (downgradedIds.has(f.id) ? { ...f, severity: "nit" as const } : f));
  };

  const limitReached = (round: number): boolean => {
    const state = replayJournalIfPresent(journalPath);
    const rounds = state?.reviewLoop?.rounds ?? [];
    const findingsByRound = new Map<number, ReadonlyArray<ReviewerFinding>>();
    for (const r of rounds) {
      if (r.status === "completed" && r.findings) {
        findingsByRound.set(r.round, effectiveFindingsForRound(state, r));
      }
    }
    return reviewRoundLimitReached({ round, baseMaxRounds: maxRounds, hardCapRounds, findingsByRound });
  };

  let startRound = 1;
  let currentHeadSha = params.headSha;
  let resumingRound: ReviewRoundRecord | undefined;
  let latestFixContext: ReviewRoundContext | undefined;

  if (existingLoop) {
    if (existingLoop.maxRounds !== undefined && existingLoop.maxRounds !== maxRounds) {
      throw new Error(
        `Journaled review loop maxRounds (${existingLoop.maxRounds}) disagrees with lock maxRounds (${maxRounds}).`,
      );
    }
    const assertAncestorBase = (priorBaseSha: string): void => {
      const anc = Bun.spawnSync(
        ["git", "-C", params.repoRoot, "merge-base", "--is-ancestor", priorBaseSha, params.baseSha],
        { stdout: "pipe", stderr: "pipe" },
      );
      if (anc.exitCode !== 0) {
        throw new Error(
          `Requested review baseSha '${params.baseSha}' is not a descendant of journaled review baseSha '${priorBaseSha}'.`,
        );
      }
    };
    if (existingLoop.baseSha && existingLoop.baseSha !== params.baseSha) {
      if (!params.allowBaseShaAdvance) {
        throw new Error(
          `Journaled review loop baseSha '${existingLoop.baseSha}' disagrees with requested '${params.baseSha}'.`,
        );
      }
      assertAncestorBase(existingLoop.baseSha);
    }
    for (const r of existingLoop.rounds) {
      if (!r.baseSha || r.baseSha === params.baseSha) continue;
      if (!params.allowBaseShaAdvance) {
        if (r.headSha === params.headSha) {
          throw new Error(
            `Journaled review loop baseSha '${r.baseSha}' for head '${params.headSha}' disagrees with requested '${params.baseSha}'.`,
          );
        }
        continue;
      }
      assertAncestorBase(r.baseSha);
    }
    if (existingLoop.stopped) {
      const stop = existingLoop.stopped;
      const completedCount = existingLoop.rounds.filter((r) => r.status === "completed").length;
      const decisionsMade = replayed?.decisionsMade ?? [];
      return {
        status: "stopped",
        reason: stop.reason,
        roundsUsed: stop.roundsUsed ?? completedCount,
        headSha: stop.headSha ?? existingLoop.currentHeadSha ?? params.headSha,
        openFindings: stop.openFindings ?? [],
        ...(stop.details ? { details: stop.details } : {}),
        ...(decisionsMade.length > 0 ? { decisionsMade } : {}),
        replayed: true,
      };
    }
    const approvedRoundForCheck = existingLoop.approved
      ? existingLoop.rounds.find((r) => r.round === existingLoop.approved!.round)
      : undefined;
    const approvedBaseSha = approvedRoundForCheck?.baseSha ?? existingLoop.baseSha;
    const approvedBaseMatches = !approvedBaseSha || approvedBaseSha === params.baseSha;
    const isApprovedForRequestedHead =
      Boolean(existingLoop.approved) &&
      approvedBaseMatches &&
      (existingLoop.approved!.headSha === params.headSha ||
        existingLoop.rounds.some(
          (r) =>
            r.headSha === params.headSha &&
            r.status === "completed" &&
            r.round < existingLoop.approved!.round,
        ));

    if (existingLoop.approved && isApprovedForRequestedHead) {
      const approvedRound = existingLoop.rounds.find((r) => r.round === existingLoop.approved!.round);
      if (!approvedRound || approvedRound.status !== "completed" || !approvedRound.briefSha256) {
        throw new Error("Journaled approved review state is missing its completed round record.");
      }
      const reviewOutput = reconstructValidatedReviewerOutput(approvedRound, params.baseSha);
      const decisionsMade = replayed?.decisionsMade ?? [];
      if (existingLoop.approved.clearedBySettledDismissals) {
        if (
          approvedRound.headSha !== existingLoop.approved.headSha ||
          approvedRound.briefSha256 !== existingLoop.approved.briefSha256
        ) {
          throw new Error("Journaled settled-dismissal approval disagrees with its completed review round.");
        }
        const priorSettled = priorSettledDismissalsForRound(
          replayed,
          approvedRound.round,
          approvedRound.startedSeq,
          params.lock,
        );
        const { activeFindings, settledFindings } = filterSettledDismissals(
          reviewOutput.findings,
          priorSettled,
          params.lock,
          replayed?.checkers,
          { repoRoot: params.repoRoot, headSha: approvedRound.headSha },
        );
        if (activeFindings.length > 0) {
          throw new Error(
            "Journaled settled-dismissal approval has unsettled findings or unverified arbiter rulings.",
          );
        }
        return {
          status: "approved",
          roundsUsed: approvedRound.round,
          headSha: approvedRound.headSha,
          reviewOutput,
          briefSha256: approvedRound.briefSha256,
          settledFindings: settledFindings.map((s) => s.finding),
          ...(decisionsMade.length > 0 ? { decisionsMade } : {}),
          replayed: true,
        };
      }
      if (existingLoop.approved.clearedByCategoryDowngrade) {
        if (
          approvedRound.headSha !== existingLoop.approved.headSha ||
          approvedRound.briefSha256 !== existingLoop.approved.briefSha256
        ) {
          throw new Error("Journaled category-downgrade approval disagrees with its completed review round.");
        }
        const priorSettled = priorSettledDismissalsForRound(
          replayed,
          approvedRound.round,
          approvedRound.startedSeq,
          params.lock,
        );
        const { activeFindings, settledFindings } = filterSettledDismissals(
          reviewOutput.findings,
          priorSettled,
          params.lock,
          replayed?.checkers,
          { repoRoot: params.repoRoot, headSha: approvedRound.headSha },
        );
        const priorCat = computeCategoryStateBeforeSeq(journalPath, approvedRound.completedSeq);
        const policy = applyCategoryGeneralRulePolicy({
          priorCounts: priorCat.counts,
          alreadyTriggered: priorCat.triggeredCategories,
          items: activeFindings.filter((f) => f.in_scope !== false).map((f) => ({
            id: f.id,
            category: f.category,
            blocking: f.severity !== "nit",
            originalSeverity: f.severity,
          })),
        });
        const downgradedIds = new Set(policy.downgraded.map((d) => d.findingId));
        const effectiveFindings = activeFindings.map((f) =>
          downgradedIds.has(f.id) ? { ...f, severity: "nit" as const } : f,
        );
        if (
          policy.downgraded.length === 0 ||
          policy.newlyTriggered.length > 0 ||
          effectiveFindings.some(blocksApproval)
        ) {
          throw new Error("Journaled category-downgrade approval still has blocking findings.");
        }
        return {
          status: "approved",
          roundsUsed: approvedRound.round,
          headSha: approvedRound.headSha,
          reviewOutput,
          briefSha256: approvedRound.briefSha256,
          ...(settledFindings.length > 0 ? { settledFindings: settledFindings.map((s) => s.finding) } : {}),
          downgradedFindings: effectiveFindings.filter((f) => downgradedIds.has(f.id)),
          ...(decisionsMade.length > 0 ? { decisionsMade } : {}),
          replayed: true,
        };
      }
      if (reviewOutput.verdict !== "APPROVE") {
        throw new Error("Journaled approved review round does not have verdict 'APPROVE'.");
      }
      const approveReplayPrior = computeCategoryStateBeforeSeq(journalPath, approvedRound.completedSeq);
      // S1: Match journal.ts category eligibility — only count findings that actually stored a
      // category string in the completed round entry (never synthesized legacy 'uncategorized' defaults).
      const storedCompletedEntry =
        approvedRound.completedSeq !== undefined && existsSync(journalPath)
          ? parseJournalFile(journalPath).entries.find((e) => e.seq === approvedRound.completedSeq)
          : undefined;
      const storedRawFindings =
        storedCompletedEntry?.type === "review_round_completed" && Array.isArray(storedCompletedEntry.payload.findings)
          ? (storedCompletedEntry.payload.findings as ReadonlyArray<unknown>)
          : undefined;
      const eligibleApproveItems = storedRawFindings
        ? storedRawFindings.flatMap((raw, idx) => {
            if (!isRecord(raw) || raw.in_scope === false) return [];
            const category = readString(raw.category);
            if (category === undefined) return [];
            const sev = readString(raw.severity) ?? "nit";
            const id = readString(raw.id) ?? `f-${idx}`;
            return [{ id, category, blocking: sev !== "nit", originalSeverity: sev }];
          })
        : reviewOutput.findings.filter((f) => f.in_scope !== false).map((f) => ({
            id: f.id,
            category: f.category,
            blocking: f.severity !== "nit",
            originalSeverity: f.severity,
          }));
      const approveReplayPolicy = applyCategoryGeneralRulePolicy({
        priorCounts: approveReplayPrior.counts,
        alreadyTriggered: approveReplayPrior.triggeredCategories,
        items: eligibleApproveItems,
      });
      if (approveReplayPolicy.newlyTriggered.length > 0) {
        throw new Error(
          `Journaled APPROVE review round ${approvedRound.round} newly triggered general-rule category (${approveReplayPolicy.newlyTriggered.map((t) => t.category).join(", ")}) without builder fix and verification.`,
        );
      }
      return {
        status: "approved",
        roundsUsed: approvedRound.round,
        headSha: approvedRound.headSha,
        reviewOutput,
        briefSha256: approvedRound.briefSha256,
        ...(decisionsMade.length > 0 ? { decisionsMade } : {}),
        replayed: true,
      };
    }

    const lastRoundAfterApproved = existingLoop.rounds.at(-1);
    const hasPostApprovalRound = Boolean(
      existingLoop.approved && lastRoundAfterApproved && lastRoundAfterApproved.round > existingLoop.approved.round,
    );
    if (!isApprovedForRequestedHead && existingLoop.approved && !hasPostApprovalRound) {
      // A newer commit (e.g., a post-CI fix) or advanced merge-base supersedes an earlier approval:
      // start a fresh review round within maxRounds.
      const lastRoundNum = lastRoundAfterApproved?.round ?? existingLoop.approved.round;
      if (limitReached(lastRoundNum)) {
        return recordStageStop(
          journalPath,
          params.runId,
          "review_round_limit_reached",
          lastRoundNum,
          params.headSha,
          [],
          { reason: "New commit or updated merge-base requires review after reaching maxRounds." },
          replayed?.decisionsMade,
        );
      }
      startRound = lastRoundNum + 1;
      currentHeadSha = params.headSha;
    } else {

    const maxedOutRound = existingLoop.rounds.find((r) => {
      if (r.status !== "completed" || r.verdict !== "CHANGES" || !limitReached(r.round)) return false;
      const prior = priorSettledDismissalsForRound(replayed, r.round, r.startedSeq, params.lock);
      const { activeFindings } = filterSettledDismissals(
        r.findings ?? [],
        prior,
        params.lock,
        replayed?.checkers,
        { repoRoot: params.repoRoot, headSha: r.headSha },
      );
      if (activeFindings.length === 0) return false;
      const priorCat = computeCategoryStateBeforeSeq(journalPath, r.completedSeq);
      const policy = applyCategoryGeneralRulePolicy({
        priorCounts: priorCat.counts,
        alreadyTriggered: priorCat.triggeredCategories,
        items: activeFindings.filter((f) => f.in_scope !== false).map((f) => ({
          id: f.id,
          category: f.category,
          blocking: f.severity !== "nit",
          originalSeverity: f.severity,
        })),
      });
      const downgradedIds = new Set(policy.downgraded.map((d) => d.findingId));
      const effective = activeFindings.map((f) => (downgradedIds.has(f.id) ? { ...f, severity: "nit" as const } : f));
      return !(
        policy.downgraded.length > 0 &&
        policy.newlyTriggered.length === 0 &&
        !effective.some(blocksApproval)
      );
    });
    if (maxedOutRound) {
      const prior = priorSettledDismissalsForRound(replayed, maxedOutRound.round, maxedOutRound.startedSeq, params.lock);
      const { activeFindings } = filterSettledDismissals(
        maxedOutRound.findings ?? [],
        prior,
        params.lock,
        replayed?.checkers,
        { repoRoot: params.repoRoot, headSha: maxedOutRound.headSha },
      );
      return recordStageStop(
        journalPath,
        params.runId,
        "review_round_limit_reached",
        maxedOutRound.round,
        maxedOutRound.headSha,
        activeFindings,
        undefined,
        replayed?.decisionsMade,
      );
    }

    const lastRound = existingLoop.rounds.at(-1);
    if (lastRound) {
      const resumedReviewAfterLastRound = (replayed?.stopResumptions ?? []).some(
        (r) =>
          r.stage === "review" &&
          (lastRound.startedSeq === undefined || r.recordedSeq > lastRound.startedSeq),
      );
      const isEarlierRoundHead = existingLoop.rounds.some(
        (r) => r.round < lastRound.round && r.headSha === params.headSha,
      );
      const advancedPastLastRound =
        (lastRound.status === "completed" &&
          (params.headSha !== lastRound.headSha ||
            (Boolean(lastRound.baseSha) && lastRound.baseSha !== params.baseSha)) &&
          (!lastRound.fix || params.headSha !== lastRound.fix.newHeadSha || resumedReviewAfterLastRound)) ||
        (lastRound.status === "started" &&
          ((params.headSha !== lastRound.headSha && !isEarlierRoundHead) ||
            (Boolean(lastRound.baseSha) && lastRound.baseSha !== params.baseSha)));
      if (advancedPastLastRound) {
        if (limitReached(lastRound.round)) {
          return recordStageStop(
            journalPath,
            params.runId,
            "review_round_limit_reached",
            lastRound.round,
            params.headSha,
            [],
            { reason: "New commit requires review after reaching maxRounds." },
            replayed?.decisionsMade,
          );
        }
        startRound = lastRound.round + 1;
        currentHeadSha = params.headSha;
      } else if (lastRound.fix && !lastRound.fix.proofPassed && !resumedReviewAfterLastRound) {
        const failureReason = lastRound.fix.failureReason ?? "fix proof failed";
        return recordStageStop(
          journalPath,
          params.runId,
          "fix_proof_failed",
          lastRound.round,
          lastRound.fix.newHeadSha,
          lastRound.findings ?? [],
          { failureReason },
          replayed?.decisionsMade,
        );
      } else if (lastRound.fix?.proofPassed || (lastRound.fix && !lastRound.fix.proofPassed && resumedReviewAfterLastRound)) {
        if (limitReached(lastRound.round)) {
          return recordStageStop(
            journalPath,
            params.runId,
            "review_round_limit_reached",
            lastRound.round,
            params.headSha,
            lastRound.findings ?? [],
            undefined,
            replayed?.decisionsMade,
          );
        }
        startRound = lastRound.round + 1;
        currentHeadSha = lastRound.fix.proofPassed ? lastRound.fix.newHeadSha : params.headSha;
        latestFixContext = lastRound.fix.proofPassed ? lastRound.fix.reviewContext : undefined;
      } else {
        startRound = lastRound.round;
        currentHeadSha = lastRound.headSha;
        resumingRound = lastRound;
        const prevRound = existingLoop.rounds.find((r) => r.round === lastRound.round - 1);
        latestFixContext = prevRound?.fix?.reviewContext;
      }
    }
    }
  }

  for (let round = startRound; round <= hardCapRounds; round += 1) {
    const activeResume = resumingRound && resumingRound.round === round ? resumingRound : undefined;
    resumingRound = undefined;
    let roundStartedSeq: number | undefined = activeResume?.startedSeq;
    let roundContext: ReviewRoundContext = activeResume?.reviewContext ?? latestFixContext ?? {
      diffCommand: params.diffCommand,
      proofSummary: params.proofSummary,
      sweepGroups: params.sweepGroups,
      integrityRulings: params.integrityRulings,
      builderClaims: params.builderClaims,
      extraInstructions: params.extraInstructions,
    };

    let reviewOutput: ReviewerOutput;
    let briefSha256: string;
    let roundCompletedSeq: number | undefined;
    const driverRequiredFiles = params.getDriverRequiredFiles?.({ round, headSha: currentHeadSha }) ?? [];

    if (activeResume?.status === "completed") {
      if (!activeResume.briefSha256) {
        throw new Error(`Journaled completed review round ${round} is missing briefSha256.`);
      }
      reviewOutput = reconstructValidatedReviewerOutput(activeResume, params.baseSha);
      briefSha256 = activeResume.briefSha256;
      roundCompletedSeq = activeResume.completedSeq;
    } else {
      let briefRef: {
        readonly briefId: string;
        readonly briefPath: string;
        readonly briefSha256: string;
        readonly requestSha256: string;
      };

      if (activeResume?.briefId && activeResume.briefSha256) {
        const recordedBriefPath = join(params.runDir, "briefs", `${activeResume.briefId}.md`);
        const verified = verifyBriefIntegrity({
          briefPath: recordedBriefPath,
          expectedBriefSha256: activeResume.briefSha256,
          requestPath,
          expectedRequestSha256: params.expectedRequestSha256,
          role: "reviewer",
        });
        if (verified.baseSha !== params.baseSha || verified.headSha !== currentHeadSha) {
          throw new Error(
            `Recorded brief '${activeResume.briefId}' SHAs (${verified.baseSha}/${verified.headSha ?? "none"}) disagree with resumed round ${round} (${params.baseSha}/${currentHeadSha}).`,
          );
        }
        briefRef = {
          briefId: activeResume.briefId,
          briefPath: recordedBriefPath,
          briefSha256: activeResume.briefSha256,
          requestSha256: verified.requestSha256,
        };
      } else {
        const dynamicCtx = await params.getRoundContext?.({ round, headSha: currentHeadSha });
        const effectiveCtx: ReviewRoundContext = dynamicCtx ?? roundContext;
        roundContext = effectiveCtx;

        const preRoundState = replayJournalIfPresent(journalPath);
        const verifiedSettledForBrief = verifiedSettledDismissalsForBrief(preRoundState, params.lock);
        const verifiedDecisionsForBrief = preRoundState?.decisionsMade ?? [];
        const generalRuleCategoriesForBrief = preRoundState?.generalRuleCategories ?? [];

        const briefId = `review-round-${round}-${currentHeadSha.slice(0, 12)}`;
        const brief = assembleBrief({
          runDir: params.runDir,
          requestPath,
          expectedRequestSha256: params.expectedRequestSha256,
          role: "reviewer",
          briefId,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          diffCommand: effectiveCtx.diffCommand,
          proofSummary: effectiveCtx.proofSummary,
          sweepGroups: effectiveCtx.sweepGroups,
          integrityRulings: effectiveCtx.integrityRulings,
          ...(driverRequiredFiles.length > 0 ? { driverRequiredFiles } : {}),
          ...(verifiedSettledForBrief.length > 0
            ? { settledDismissals: verifiedSettledForBrief.map(formatSettledDismissalForBrief) }
            : {}),
          ...(verifiedDecisionsForBrief.length > 0
            ? { decisionsMade: verifiedDecisionsForBrief.map(formatDecisionMadeForYou) }
            : {}),
          ...(generalRuleCategoriesForBrief.length > 0
            ? { generalRuleCategories: generalRuleCategoriesForBrief }
            : {}),
          builderClaims: effectiveCtx.builderClaims,
          extraInstructions: effectiveCtx.extraInstructions,
        });

        if (!activeResume) {
          const startedEntry = appendJournalEvent(journalPath, {
            runId: params.runId,
            type: "review_round_started",
            stage: "review",
            transitionId: `${params.runId}:review:round-${round}:started`,
            payload: {
              round,
              maxRounds,
              hardCapRounds,
              baseSha: params.baseSha,
              headSha: currentHeadSha,
              briefId: brief.briefId,
              briefSha256: brief.briefSha256,
              reviewContext: toPersistedReviewContext(effectiveCtx),
            },
          });
          roundStartedSeq = startedEntry.seq;
        }

        briefRef = {
          briefId: brief.briefId,
          briefPath: brief.briefPath,
          briefSha256: brief.briefSha256,
          requestSha256: brief.requestSha256,
        };
      }

      const checked = await runChecker({
        runId: params.runId,
        runDir: params.runDir,
        requestPath,
        journalPath,
        repoRoot: params.repoRoot,
        workRoot: params.workRoot,
        role: "reviewer",
        commitSha: currentHeadSha,
        baseSha: params.baseSha,
        brief: briefRef,
        lock: params.lock,
        capabilities: params.capabilities,
        client: params.client,
        clientRequestId: `fullsend:${params.runId}:review:round-${round}:${currentHeadSha}`,
        timeoutMs: params.timeoutMs,
        waitPollTimeoutMs: params.waitPollTimeoutMs,
        noProgressTimeoutMs: params.noProgressTimeoutMs,
        wallTimeoutMs: params.wallTimeoutMs,
        now: params.now,
        sleep: params.sleep,
        runtimeMode: params.runtimeMode,
      });

      reviewOutput = checked.output;
      briefSha256 = briefRef.briefSha256;

      const completedEntry = appendJournalEvent(journalPath, {
        runId: params.runId,
        type: "review_round_completed",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:completed`,
        payload: {
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          briefId: briefRef.briefId,
          briefSha256,
          verdict: reviewOutput.verdict,
          findings: reviewOutput.findings,
        },
      });
      roundCompletedSeq = completedEntry.seq;
    }

    const postReviewState = replayJournalIfPresent(journalPath);
    const verifiedDecisions = postReviewState?.decisionsMade ?? [];

    if (reviewOutput.verdict === "APPROVE") {
      // S1: Evaluate category threshold BEFORE approving even when verdict is APPROVE (e.g. 3 nits in one category).
      const approvePriorCat = computeCategoryStateBeforeSeq(journalPath, roundCompletedSeq);
      const approveCatPolicy = applyCategoryGeneralRulePolicy({
        priorCounts: approvePriorCat.counts,
        alreadyTriggered: approvePriorCat.triggeredCategories,
        items: reviewOutput.findings.filter((f) => f.in_scope !== false).map((f) => ({
          id: f.id,
          category: f.category,
          blocking: f.severity !== "nit",
          originalSeverity: f.severity,
        })),
      });
      if (approveCatPolicy.newlyTriggered.length === 0) {
        return {
          status: "approved",
          roundsUsed: round,
          headSha: currentHeadSha,
          reviewOutput,
          briefSha256,
          ...(verifiedDecisions.length > 0 ? { decisionsMade: verifiedDecisions } : {}),
          replayed: false,
        };
      }
    }

    // Carry forward verified journaled settled dismissals BEFORE round-limit checks or invoking builder/arbiter.
    const currentAnchorCtx = { repoRoot: params.repoRoot, headSha: currentHeadSha };
    const priorSettled = priorSettledDismissalsForRound(postReviewState, round, roundStartedSeq, params.lock);
    const { activeFindings: unsettledFindings, settledFindings } = filterSettledDismissals(
      reviewOutput.findings,
      priorSettled,
      params.lock,
      postReviewState?.checkers,
      currentAnchorCtx,
    );
    if (unsettledFindings.length === 0) {
      appendJournalEvent(journalPath, {
        runId: params.runId,
        type: "review_loop_approved",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:approved`,
        payload: {
          round,
          headSha: currentHeadSha,
          briefSha256,
          clearedBySettledDismissals: true,
          settledFindingKeys: settledFindings.map((s) => s.ruling.findingKey),
        },
      });
      return {
        status: "approved",
        roundsUsed: round,
        headSha: currentHeadSha,
        reviewOutput,
        briefSha256,
        settledFindings: settledFindings.map((s) => s.finding),
        ...(verifiedDecisions.length > 0 ? { decisionsMade: verifiedDecisions } : {}),
        replayed: false,
      };
    }

    // Fix G ("same outcome, one rule"): count findings per normalized category across all rounds.
    // At 3 in one category: trigger fixed general-rule instruction to builder; later findings (> 3)
    // in that category are automatically downgraded to non-blocking nits and recorded in the journal.
    const priorCategoryState = computeCategoryStateBeforeSeq(journalPath, roundCompletedSeq);
    const categoryPolicy = applyCategoryGeneralRulePolicy({
      priorCounts: priorCategoryState.counts,
      alreadyTriggered: priorCategoryState.triggeredCategories,
      items: unsettledFindings.filter((f) => f.in_scope !== false).map((f) => ({
        id: f.id,
        category: f.category,
        blocking: f.severity !== "nit",
        originalSeverity: f.severity,
      })),
    });
    const existingTransitions = new Set(
      existsSync(journalPath) ? parseJournalFile(journalPath).entries.map((e) => e.transitionId) : [],
    );
    for (const trig of categoryPolicy.newlyTriggered) {
      const tid = `${params.runId}:category-rule:${trig.category}`;
      if (!existingTransitions.has(tid)) {
        appendJournalEvent(journalPath, {
          runId: params.runId,
          type: "category_general_rule_triggered",
          stage: "review",
          transitionId: tid,
          payload: {
            category: trig.category,
            count: trig.count,
            round,
            headSha: currentHeadSha,
          },
        });
        existingTransitions.add(tid);
      }
    }
    for (const dg of categoryPolicy.downgraded) {
      const tid = `${params.runId}:review:round-${round}:downgrade:${dg.findingId}`;
      if (!existingTransitions.has(tid)) {
        appendJournalEvent(journalPath, {
          runId: params.runId,
          type: "finding_category_downgraded",
          stage: "review",
          transitionId: tid,
          payload: {
            category: dg.category,
            count: dg.count,
            round,
            headSha: currentHeadSha,
            findingId: dg.findingId,
            originalSeverity: dg.originalSeverity,
            downgradedSeverity: "nit",
          },
        });
        existingTransitions.add(tid);
      }
    }
    const downgradedIdSet = new Set(categoryPolicy.downgraded.map((d) => d.findingId));
    const activeFindings: ReadonlyArray<ReviewerFinding> =
      downgradedIdSet.size > 0
        ? unsettledFindings.map((f) => (downgradedIdSet.has(f.id) ? { ...f, severity: "nit" as const } : f))
        : unsettledFindings;

    // Downgraded nits never block: if downgrades leave zero blocking/should findings AND no
    // general-rule requirement was newly triggered in this round (which still requires builder
    // implementation + next-review verification), approve the round.
    if (
      categoryPolicy.downgraded.length > 0 &&
      categoryPolicy.newlyTriggered.length === 0 &&
      !activeFindings.some(blocksApproval)
    ) {
      appendJournalEvent(journalPath, {
        runId: params.runId,
        type: "review_loop_approved",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:approved`,
        payload: {
          round,
          headSha: currentHeadSha,
          briefSha256,
          clearedByCategoryDowngrade: true,
          downgradedFindingIds: categoryPolicy.downgraded.map((d) => d.findingId),
        },
      });
      return {
        status: "approved",
        roundsUsed: round,
        headSha: currentHeadSha,
        reviewOutput,
        briefSha256,
        ...(settledFindings.length > 0 ? { settledFindings: settledFindings.map((s) => s.finding) } : {}),
        downgradedFindings: activeFindings.filter((f) => downgradedIdSet.has(f.id)),
        ...(verifiedDecisions.length > 0 ? { decisionsMade: verifiedDecisions } : {}),
        replayed: false,
      };
    }

    const generalRuleInstruction =
      categoryPolicy.newlyTriggered.length > 0
        ? buildGeneralRuleBuilderInstruction(categoryPolicy.newlyTriggered.map((t) => t.category))
        : undefined;

    // Round limit enforced by code from the journal (R-P24 progress rule, hard cap).
    if (limitReached(round)) {
      return recordStageStop(
        journalPath,
        params.runId,
        "review_round_limit_reached",
        round,
        currentHeadSha,
        activeFindings,
        generalRuleInstruction ? { generalRuleInstruction } : undefined,
        verifiedDecisions,
      );
    }

    const activeReviewOutput: ReviewerOutput =
      settledFindings.length > 0 || downgradedIdSet.size > 0
        ? { ...reviewOutput, findings: activeFindings }
        : reviewOutput;

    let responses: ReadonlyArray<BuilderFindingResponse>;
    if (activeResume?.builderReply) {
      responses = validateBuilderReply({ responses: activeResume.builderReply }, activeFindings).responses;
    } else {
      let pendingAttempt: { readonly attempt: number; readonly clientRequestId: string } | undefined;
      let rawReply: unknown;
      if (params.requestBuilderReply) {
        rawReply = await params.requestBuilderReply({
          runId: params.runId,
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          reviewOutput: activeReviewOutput,
          briefSha256,
          outputSchema: getBuilderReplyOutputSchema(activeReviewOutput.findings),
          ...(generalRuleInstruction ? { generalRuleInstruction } : {}),
        });
      } else if (params.builderThreadId) {
        const existingPending = activeResume?.pendingBuilderReply;
        if (existingPending) {
          if (existingPending.threadId && existingPending.threadId !== params.builderThreadId) {
            throw new Error(
              `Pending builder reply for round ${round} is bound to thread '${existingPending.threadId}', not '${params.builderThreadId}'.`,
            );
          }
          pendingAttempt = {
            attempt: existingPending.attempt,
            clientRequestId: existingPending.clientRequestId,
          };
        } else {
          const attempt = (activeResume?.builderReplyAttemptCount ?? 0) + 1;
          const clientRequestId = `fullsend:${params.runId}:builder-reply:round-${round}:${currentHeadSha}:attempt-${attempt}`;
          appendJournalEvent(journalPath, {
            runId: params.runId,
            type: "builder_reply_requested",
            stage: "review",
            transitionId: `${params.runId}:review:round-${round}:builder-reply-req:${attempt}`,
            payload: {
              round,
              headSha: currentHeadSha,
              attempt,
              clientRequestId,
              threadId: params.builderThreadId,
            },
          });
          pendingAttempt = { attempt, clientRequestId };
        }
        try {
          const latestStateForReply = replayJournalIfPresent(journalPath);
          const builderRole =
            (latestStateForReply ? effectiveAssignment(latestStateForReply, "builder", params.lock) : undefined) ??
            requireSlotConfig(params.lock, "builder");
          const effectiveBuilderThread =
            (latestStateForReply ? effectiveThread(latestStateForReply, "builder", params.lock)?.threadId : undefined) ??
            params.builderThreadId;
          const builderResolvedRoute = "resolvedRoute" in builderRole ? builderRole.resolvedRoute : undefined;
          rawReply = await requestBuilderReplyViaT3({
            client: params.client,
            threadId: effectiveBuilderThread,
            runId: params.runId,
            round,
            headSha: currentHeadSha,
            reviewOutput: activeReviewOutput,
            attempt: pendingAttempt.attempt,
            clientRequestId: pendingAttempt.clientRequestId,
            timeoutMs: params.timeoutMs ?? builderRole.timeoutMs,
            waitPollTimeoutMs: params.waitPollTimeoutMs,
            ...(builderResolvedRoute !== undefined ? { resolvedRoute: builderResolvedRoute } : {}),
            ...(generalRuleInstruction ? { generalRuleInstruction } : {}),
          });
        } catch (err) {
          if (err instanceof BuilderReplyTerminalError) {
            appendJournalEvent(journalPath, {
              runId: params.runId,
              type: "builder_reply_rejected",
              stage: "review",
              transitionId: `${params.runId}:review:round-${round}:builder-reply-rej:${pendingAttempt.attempt}`,
              payload: {
                round,
                headSha: currentHeadSha,
                attempt: pendingAttempt.attempt,
                clientRequestId: pendingAttempt.clientRequestId,
                errors: [err.message],
                terminalStatus: err.status,
              },
            });
          }
          throw err;
        }
      } else {
        throw new Error(
          `Cannot request builder reply for review round ${round}: provide requestBuilderReply or builderThreadId.`,
        );
      }

      let validatedReply: BuilderReplyOutput;
      try {
        validatedReply = validateBuilderReply(rawReply, activeFindings);
      } catch (err) {
        if (err instanceof BuilderReplyValidationError && pendingAttempt) {
          appendJournalEvent(journalPath, {
            runId: params.runId,
            type: "builder_reply_rejected",
            stage: "review",
            transitionId: `${params.runId}:review:round-${round}:builder-reply-rej:${pendingAttempt.attempt}`,
            payload: {
              round,
              headSha: currentHeadSha,
              attempt: pendingAttempt.attempt,
              clientRequestId: pendingAttempt.clientRequestId,
              errors: err.errors,
            },
          });
        }
        throw err;
      }

      // Reject any attempt to re-dispute a finding already upheld by the arbiter on this head.
      const activeFindingById = new Map(activeFindings.map((f) => [f.id, f] as const));
      for (const resp of validatedReply.responses) {
        if (resp.action !== "dispute") continue;
        const finding = activeFindingById.get(resp.finding_id);
        if (!finding) continue;
        const priorUpheld = findUpheldRulingOnHead(
          finding,
          currentHeadSha,
          postReviewState?.arbiterRulings ?? [],
          postReviewState?.downgradedFindings,
        );
        if (priorUpheld) {
          const err = new UpheldBlockerRedisputeError(
            finding.id,
            computeFindingKey(finding),
            currentHeadSha,
          );
          if (pendingAttempt) {
            appendJournalEvent(journalPath, {
              runId: params.runId,
              type: "builder_reply_rejected",
              stage: "review",
              transitionId: `${params.runId}:review:round-${round}:builder-reply-rej:${pendingAttempt.attempt}`,
              payload: {
                round,
                headSha: currentHeadSha,
                attempt: pendingAttempt.attempt,
                clientRequestId: pendingAttempt.clientRequestId,
                errors: [err.message],
              },
            });
          }
          throw err;
        }
      }

      responses = validatedReply.responses;

      appendJournalEvent(journalPath, {
        runId: params.runId,
        type: "builder_reply_recorded",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:builder-reply`,
        payload: {
          round,
          headSha: currentHeadSha,
          responses,
        },
      });
    }

    const findingById = new Map(activeFindings.map((f) => [f.id, f] as const));
    const disputedBlockers: DisputedBlocker[] = [];
    let hasAnyFix = false;

    for (const resp of responses) {
      const finding = findingById.get(resp.finding_id)!;
      if (resp.action === "fix") hasAnyFix = true;
      // R-P19: every dispute goes to the arbiter, whatever the finding's severity; out-of-scope findings never do (follow-ups).
      if (resp.action === "dispute" && finding.in_scope !== false) {
        disputedBlockers.push({ finding, response: resp });
      }
    }

    let effectiveGeneralRuleInstruction = generalRuleInstruction;
    let disputeResolution: DisputeHandlerResult | undefined;
    if (disputedBlockers.length > 0) {
      if (params.onDispute) {
        disputeResolution = await params.onDispute({
          runId: params.runId,
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          reviewOutput: activeReviewOutput,
          briefSha256,
          disputedBlockers,
          responses,
        });
        if (disputeResolution.action === "stop") {
          return recordStageStop(
            journalPath,
            params.runId,
            disputeResolution.reason,
            round,
            currentHeadSha,
            activeFindings,
            disputeResolution.details,
            verifiedDecisions,
          );
        }
        if (disputeResolution.action !== "fix") {
          throw new Error(
            `Unsupported dispute resolution action '${String((disputeResolution as { action?: unknown }).action)}' in PR 4a; expected 'fix' or 'stop'.`,
          );
        }
      } else if (params.enableArbiter) {
        const arbiterRes = await resolveDisputesWithArbiter({
          runId: params.runId,
          runDir: params.runDir,
          requestPath,
          journalPath,
          repoRoot: params.repoRoot,
          workRoot: params.workRoot,
          round,
          baseSha: params.baseSha,
          headSha: currentHeadSha,
          expectedRequestSha256: params.expectedRequestSha256,
          disputedBlockers,
          diffCommand: roundContext.diffCommand,
          proofSummary: roundContext.proofSummary,
          sweepGroups: roundContext.sweepGroups,
          integrityRulings: roundContext.integrityRulings,
          ...(driverRequiredFiles.length > 0 ? { driverRequiredFiles } : {}),
          lock: params.lock,
          capabilities: params.capabilities,
          client: params.client,
          timeoutMs: params.timeoutMs,
          waitPollTimeoutMs: params.waitPollTimeoutMs,
          runtimeMode: params.runtimeMode,
        });
        if (arbiterRes.generalRuleInstruction) {
          effectiveGeneralRuleInstruction = effectiveGeneralRuleInstruction
            ? `${effectiveGeneralRuleInstruction}\n${arbiterRes.generalRuleInstruction}`
            : arbiterRes.generalRuleInstruction;
        }
        const postArbiterDecisions = replayJournalIfPresent(journalPath)?.decisionsMade ?? verifiedDecisions;
        if (arbiterRes.action === "stop") {
          return recordStageStop(
            journalPath,
            params.runId,
            arbiterRes.reason,
            round,
            currentHeadSha,
            activeFindings,
            arbiterRes.details,
            postArbiterDecisions,
          );
        }
        if (arbiterRes.action === "dismissed_all") {
          if (!hasAnyFix && !effectiveGeneralRuleInstruction) {
            // Design §2: Dispute -> Review with verified settled dismissals carried forward in the next round's brief.
            continue;
          }
          disputeResolution = {
            action: "fix",
            fixFindingIds: [],
            rulings: arbiterRes.rulings,
            decisions: arbiterRes.decisions,
          };
        } else {
          disputeResolution = {
            action: "fix",
            fixFindingIds: arbiterRes.fixFindingIds,
            rulings: arbiterRes.rulings,
            decisions: arbiterRes.decisions,
          };
        }
      } else {
        return {
          status: "dispute_required",
          round,
          headSha: currentHeadSha,
          reviewOutput: activeReviewOutput,
          briefSha256,
          disputedBlockers,
          responses,
        };
      }
    } else if (!hasAnyFix && !effectiveGeneralRuleInstruction) {
      return recordStageStop(
        journalPath,
        params.runId,
        "no_fixes_for_changes_verdict",
        round,
        currentHeadSha,
        activeFindings,
        undefined,
        verifiedDecisions,
      );
    }

    if (!params.onFix) {
      throw new Error(`Review round ${round} requires fixes, but no onFix handler was provided.`);
    }
    const preFixState = replayJournalIfPresent(journalPath);
    const earlierFindings = (preFixState?.reviewLoop?.rounds ?? [])
      .filter((r) => r.round < round && r.status === "completed")
      .flatMap((r) =>
        effectiveFindingsForRound(preFixState, r)
          .filter((f) => f.in_scope !== false && f.severity !== "nit")
          .map((finding) => ({ round: r.round, finding })),
      );
    const fixResult = await params.onFix({
      runId: params.runId,
      round,
      baseSha: params.baseSha,
      headSha: currentHeadSha,
      reviewOutput: activeReviewOutput,
      responses,
      ...(earlierFindings.length > 0 ? { earlierFindings } : {}),
      ...(disputeResolution ? { disputeResolution } : {}),
      ...(effectiveGeneralRuleInstruction ? { generalRuleInstruction: effectiveGeneralRuleInstruction } : {}),
    });
    if (!fixResult || fixResult.proofPassed !== true) {
      const failedHeadSha = fixResult?.headSha && FULL_SHA_RE.test(fixResult.headSha) ? fixResult.headSha : currentHeadSha;
      const failureReason = readTrimmed(fixResult?.failureReason) ?? "fix proof failed";
      appendJournalEvent(journalPath, {
        runId: params.runId,
        type: "fix_completed",
        stage: "review",
        transitionId: `${params.runId}:review:round-${round}:fix`,
        payload: {
          round,
          previousHeadSha: currentHeadSha,
          newHeadSha: failedHeadSha,
          proofPassed: false,
          failureReason,
        },
      });
      const postFixDecisions = replayJournalIfPresent(journalPath)?.decisionsMade ?? verifiedDecisions;
      return recordStageStop(
        journalPath,
        params.runId,
        "fix_proof_failed",
        round,
        failedHeadSha,
        reviewOutput.findings,
        { failureReason },
        postFixDecisions,
      );
    }

    if (!fixResult.headSha || !FULL_SHA_RE.test(fixResult.headSha)) {
      throw new Error(
        `Fix handler for round ${round} returned proofPassed=true with invalid headSha '${String(fixResult.headSha)}'.`,
      );
    }
    if (fixResult.headSha === currentHeadSha) {
      throw new Error(
        `Fix handler for round ${round} returned proofPassed=true without advancing headSha from '${currentHeadSha}'.`,
      );
    }

    const nextFixContext: ReviewRoundContext = {
      diffCommand: fixResult.diffCommand,
      proofSummary: fixResult.proofSummary ?? params.proofSummary,
      sweepGroups: fixResult.sweepGroups ?? params.sweepGroups,
      integrityRulings: fixResult.integrityRulings ?? params.integrityRulings,
      builderClaims: fixResult.builderClaims ?? params.builderClaims,
      extraInstructions: fixResult.extraInstructions ?? params.extraInstructions,
    };
    const persistedReviewContext = toPersistedReviewContext(nextFixContext);

    appendJournalEvent(journalPath, {
      runId: params.runId,
      type: "fix_completed",
      stage: "review",
      transitionId: `${params.runId}:review:round-${round}:fix`,
      payload: {
        round,
        previousHeadSha: currentHeadSha,
        newHeadSha: fixResult.headSha,
        proofPassed: true,
        reviewContext: persistedReviewContext,
      },
    });

    currentHeadSha = fixResult.headSha;
    latestFixContext = persistedReviewContext;
  }

  // Defensive fallback — unreachable because the round limit stops inside the loop.
  return recordStageStop(
    journalPath,
    params.runId,
    "review_round_limit_reached",
    hardCapRounds,
    currentHeadSha,
    [],
    undefined,
    replayJournalIfPresent(journalPath)?.decisionsMade,
  );
}
