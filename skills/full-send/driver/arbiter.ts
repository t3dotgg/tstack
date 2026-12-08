import { existsSync } from "node:fs";
import { join } from "node:path";
import { assembleBrief, verifyBriefIntegrity } from "./brief.ts";
import { runChecker } from "./checker.ts";
import {
  allHistoricalFamilies,
  appendJournalEvent,
  applyCategoryGeneralRulePolicy,
  type ArbiterRulingRecord,
  type CheckerRunRecord,
  computeCategoryStateBeforeSeq,
  type DowngradedFindingRecord,
  effectiveAssignment,
  effectiveLockForState,
  isDynamicLock,
  parseJournalFile,
  type RecordedDecisionRecord,
  type ReplayedRunState,
  replayJournalIfPresent,
  sha256Bytes,
} from "./journal.ts";
import { arbiterCheckEdgesForStage, edgesForSlots, evaluateDistinctFamilyEdges, type SlotName } from "./graph.ts";
import { getSlotConfig, type LockFile, requireSlotConfig, verifySlotFamily } from "./lock.ts";
import {
  type ArbiterOutput,
  type ArbiterPrecedentCitation,
  type BuilderFindingResponse,
  buildGeneralRuleBuilderInstruction,
  formatPrecedentCitation,
  FULL_SHA_RE,
  MISSING_GENERAL_RULE_CATEGORY,
  normalizeCategorySlug,
  type ReviewerFinding,
  validateCheckerOutput,
} from "./schemas.ts";
import type { McpToolCaller, OrchestratorCapabilities } from "./t3.ts";

export const AMBIGUOUS_STOP_REASON = "ambiguous_requires_owner" as const;

export class ThirdFamilyViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThirdFamilyViolationError";
  }
}

export class UpheldBlockerRedisputeError extends Error {
  readonly findingId: string;
  readonly findingKey: string;
  readonly headSha: string;

  constructor(findingId: string, findingKey: string, headSha: string) {
    super(
      `Cannot re-dispute already-upheld blocker '${findingId}' (${findingKey}) on head '${headSha}'; builder must fix it and pass proof to advance headSha.`,
    );
    this.name = "UpheldBlockerRedisputeError";
    this.findingId = findingId;
    this.findingKey = findingKey;
    this.headSha = headSha;
  }
}

export interface ThreeFamilyTuple {
  readonly builderFamily: string;
  readonly reviewerFamily: string;
  readonly arbiterFamily: string;
}

function resolveVerifiedRoleFamily(
  slot: "builder" | "fix_builder" | "reviewer" | "review_arbiter",
  lock: LockFile,
): string {
  return verifySlotFamily(lock, slot, (message) => new ThirdFamilyViolationError(message));
}

/**
 * Enforces Design §5: the review arbiter MUST belong to a strictly third model family,
 * distinct from BOTH builder and reviewer (and builder != reviewer), plus fix_builder edges on Lock v2.
 */
export function assertThirdFamilyArbiter(lock: LockFile, state?: ReplayedRunState): ThreeFamilyTuple {
  const effectiveLock = state ? effectiveLockForState(lock, state) : lock;
  const builderFamily = resolveVerifiedRoleFamily("builder", effectiveLock);
  const reviewerFamily = resolveVerifiedRoleFamily("reviewer", effectiveLock);
  const arbiterFamily = resolveVerifiedRoleFamily("review_arbiter", effectiveLock);
  const fixBuilderFamily = effectiveLock.version === 2 ? resolveVerifiedRoleFamily("fix_builder", effectiveLock) : undefined;

  const current: Partial<Record<SlotName, string>> = {
    builder: builderFamily,
    reviewer: reviewerFamily,
    review_arbiter: arbiterFamily,
    ...(fixBuilderFamily !== undefined ? { fix_builder: fixBuilderFamily } : {}),
  };
  const violations = evaluateDistinctFamilyEdges({
    current,
    ...(state && isDynamicLock(effectiveLock) ? { history: allHistoricalFamilies(state) } : {}),
    edges: arbiterCheckEdgesForStage("review", effectiveLock.version),
  });
  if (violations.length > 0) {
    const builderCfg = requireSlotConfig(effectiveLock, "builder");
    const reviewerCfg = requireSlotConfig(effectiveLock, "reviewer");
    const arbiterCfg = requireSlotConfig(effectiveLock, "review_arbiter");
    const byPair = new Map(violations.map((v) => [`${v.pair[0]}:${v.pair[1]}`, v]));

    if (byPair.has("builder:review_arbiter")) {
      throw new ThirdFamilyViolationError(
        `Third-family violation: arbiter (${arbiterCfg.model}, family '${arbiterFamily}') shares family with builder (${builderCfg.model}, family '${builderFamily}').`,
      );
    }
    if (byPair.has("review_arbiter:reviewer")) {
      throw new ThirdFamilyViolationError(
        `Third-family violation: arbiter (${arbiterCfg.model}, family '${arbiterFamily}') shares family with reviewer (${reviewerCfg.model}, family '${reviewerFamily}').`,
      );
    }
    if (byPair.has("builder:reviewer")) {
      throw new ThirdFamilyViolationError(
        `Cross-family violation: builder (${builderCfg.model}, family '${builderFamily}') and reviewer (${reviewerCfg.model}, family '${reviewerFamily}') share family '${builderFamily}'.`,
      );
    }
    const first = violations[0]!;
    const leftCfg = requireSlotConfig(effectiveLock, first.pair[0]);
    const rightCfg = requireSlotConfig(effectiveLock, first.pair[1]);
    throw new ThirdFamilyViolationError(
      `Third-family violation: ${first.pair[0]} (${leftCfg.model}, family '${first.family}') shares family with ${first.pair[1]} (${rightCfg.model}, family '${first.family}').`,
    );
  }
  return { builderFamily, reviewerFamily, arbiterFamily };
}

export function normalizeFindingFile(file: string): string {
  return file.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function normalizeFindingSummary(summary: string): string {
  return summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

export interface FindingAnchorContext {
  readonly repoRoot: string;
  readonly headSha: string;
}

const REGULAR_FILE_BLOB_MODES = new Set(["100644", "100755"]);
const LS_TREE_ENTRY_RE = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40})\t([\s\S]+)$/u;

interface GitBlobEntry {
  readonly mode: string;
  readonly oid: string;
}

function readGitBlobEntry(repoRoot: string, commitSha: string, normalizedFile: string): GitBlobEntry | null {
  if (!FULL_SHA_RE.test(commitSha) || normalizedFile.length === 0 || normalizedFile.includes("\0")) {
    return null;
  }
  const proc = Bun.spawnSync(
    ["git", "--literal-pathspecs", "-C", repoRoot, "ls-tree", "-z", commitSha, "--", normalizedFile],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) return null;
  const raw = proc.stdout.toString("utf8");
  if (!raw.endsWith("\0")) return null;
  const records = raw.slice(0, -1).split("\0");
  if (records.length !== 1) return null;
  const match = records[0]!.match(LS_TREE_ENTRY_RE);
  if (!match) return null;
  const [, mode, objectType, oid, entryPath] = match;
  if (objectType !== "blob" || !REGULAR_FILE_BLOB_MODES.has(mode!) || entryPath !== normalizedFile) {
    return null;
  }
  return { mode: mode!, oid: oid! };
}

/**
 * Returns true ONLY when `file` exists in both commits as a single regular-file `blob` entry
 * with identical git mode and identical blob OID (byte-for-byte unchanged).
 */
function isFileUnchangedAcrossCommits(
  repoRoot: string,
  oldHeadSha: string,
  newHeadSha: string,
  file: string,
): boolean {
  const normalized = normalizeFindingFile(file);
  const oldEntry = readGitBlobEntry(repoRoot, oldHeadSha, normalized);
  if (!oldEntry) return false;
  if (oldHeadSha === newHeadSha) return true;
  const newEntry = readGitBlobEntry(repoRoot, newHeadSha, normalized);
  if (!newEntry) return false;
  return oldEntry.mode === newEntry.mode && oldEntry.oid === newEntry.oid;
}

export function computeFindingKey(finding: Pick<ReviewerFinding, "file" | "line" | "summary">): string {
  const anchor = finding.line !== null ? `line:${finding.line}` : "file";
  const canonical = `${normalizeFindingFile(finding.file)}\0${anchor}\0${normalizeFindingSummary(finding.summary)}`;
  return `fk-${sha256Bytes(Buffer.from(canonical, "utf8")).slice(0, 16)}`;
}

function findingIdSlug(findingId: string): string {
  const safe = findingId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 24);
  const hash = sha256Bytes(Buffer.from(findingId, "utf8")).slice(0, 8);
  return `${safe || "f"}-${hash}`;
}

export type EvaluatedArbiterOutcome =
  | {
      readonly outcome: "upheld";
      readonly mustFix: true;
      readonly settledDismissal: false;
      readonly recordDecision: false;
      readonly stopForOwner: false;
    }
  | {
      readonly outcome: "dismissed";
      readonly mustFix: false;
      readonly settledDismissal: true;
      readonly recordDecision: false;
      readonly stopForOwner: false;
    }
  | {
      readonly outcome: "decided_for_builder";
      readonly mustFix: false;
      readonly settledDismissal: true;
      readonly recordDecision: true;
      readonly precedent: ArbiterPrecedentCitation;
      readonly agreeingFamilies: readonly [string, string];
      readonly stopForOwner: false;
    }
  | {
      readonly outcome: "decided_for_reviewer";
      readonly mustFix: true;
      readonly settledDismissal: false;
      readonly recordDecision: true;
      readonly precedent: ArbiterPrecedentCitation;
      readonly agreeingFamilies: readonly [string, string];
      readonly stopForOwner: false;
    }
  | {
      readonly outcome: "stopped_ambiguous";
      readonly mustFix: false;
      readonly settledDismissal: false;
      readonly recordDecision: false;
      readonly stopForOwner: true;
      readonly stopReasons: ReadonlyArray<"no_precedent_cited" | "irreversible" | "no_two_family_agreement">;
    };

/**
 * Pure Design §9 ambiguity & ruling evaluator.
 * For `ruling: "ambiguous"`, auto-decide is permitted ONLY when ALL THREE hold:
 *   1. `precedent_establishes_reading === true` AND `precedent_cited` is a valid structured citation, AND
 *   2. `reversible === true`, AND
 *   3. Two strictly distinct model families agree (`agrees_with` is `"builder"` or `"reviewer"`).
 * Otherwise it MUST Stop (`ambiguous_requires_owner`).
 */
export function evaluateArbiterRuling(
  output: ArbiterOutput,
  families: ThreeFamilyTuple,
): EvaluatedArbiterOutcome {
  if (output.ruling === "uphold") {
    return {
      outcome: "upheld",
      mustFix: true,
      settledDismissal: false,
      recordDecision: false,
      stopForOwner: false,
    };
  }
  if (output.ruling === "dismiss") {
    return {
      outcome: "dismissed",
      mustFix: false,
      settledDismissal: true,
      recordDecision: false,
      stopForOwner: false,
    };
  }

  const precedent = output.precedent_cited;
  const normalizedPrecedent: ArbiterPrecedentCitation | null =
    output.precedent_establishes_reading === true &&
    precedent !== null &&
    (precedent.kind === "codebase" || precedent.kind === "standard") &&
    precedent.reference.trim().length > 0 &&
    precedent.behavior.trim().length > 0
      ? {
          kind: precedent.kind,
          reference: precedent.reference.trim(),
          behavior: precedent.behavior.trim(),
        }
      : null;

  const stopReasons: Array<"no_precedent_cited" | "irreversible" | "no_two_family_agreement"> = [];
  if (normalizedPrecedent === null) {
    stopReasons.push("no_precedent_cited");
  }
  if (output.reversible !== true) {
    stopReasons.push("irreversible");
  }

  let agreeingFamilies: readonly [string, string] | null = null;
  if (
    output.agrees_with === "builder" &&
    evaluateDistinctFamilyEdges({
      current: { review_arbiter: families.arbiterFamily, builder: families.builderFamily },
      edges: edgesForSlots(["review_arbiter", "builder"]),
    }).length === 0
  ) {
    agreeingFamilies = [families.arbiterFamily, families.builderFamily];
  } else if (
    output.agrees_with === "reviewer" &&
    evaluateDistinctFamilyEdges({
      current: { review_arbiter: families.arbiterFamily, reviewer: families.reviewerFamily },
      edges: edgesForSlots(["review_arbiter", "reviewer"]),
    }).length === 0
  ) {
    agreeingFamilies = [families.arbiterFamily, families.reviewerFamily];
  } else {
    stopReasons.push("no_two_family_agreement");
  }

  if (stopReasons.length > 0 || agreeingFamilies === null || normalizedPrecedent === null) {
    return {
      outcome: "stopped_ambiguous",
      mustFix: false,
      settledDismissal: false,
      recordDecision: false,
      stopForOwner: true,
      stopReasons,
    };
  }

  if (output.agrees_with === "builder") {
    return {
      outcome: "decided_for_builder",
      mustFix: false,
      settledDismissal: true,
      recordDecision: true,
      precedent: normalizedPrecedent,
      agreeingFamilies,
      stopForOwner: false,
    };
  }
  return {
    outcome: "decided_for_reviewer",
    mustFix: true,
    settledDismissal: false,
    recordDecision: true,
    precedent: normalizedPrecedent,
    agreeingFamilies,
    stopForOwner: false,
  };
}

function precedentCitationsEqual(
  a: ArbiterPrecedentCitation | null,
  b: ArbiterPrecedentCitation | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.reference === b.reference && a.behavior === b.behavior;
}

function rulingMatchesCompletedChecker(
  ruling: ArbiterRulingRecord,
  checker: CheckerRunRecord | undefined,
): boolean {
  if (!checker || checker.role !== "arbiter" || checker.status !== "completed") {
    return false;
  }
  if (checker.briefSha256 !== ruling.briefSha256 || checker.commitSha !== ruling.headSha) {
    return false;
  }
  if (
    checker.provider !== ruling.arbiterProvider ||
    checker.model !== ruling.arbiterModel
  ) {
    return false;
  }
  try {
    const validated = validateCheckerOutput("arbiter", checker.output);
    if (ruling.category !== undefined && validated.category !== ruling.category) {
      return false;
    }
    return (
      validated.ruling === ruling.ruling &&
      validated.agrees_with === ruling.agreesWith &&
      validated.precedent_establishes_reading === ruling.precedentEstablishesReading &&
      precedentCitationsEqual(validated.precedent_cited, ruling.precedentCited) &&
      validated.reversible === ruling.reversible &&
      validated.decision === ruling.decision &&
      validated.reason === ruling.reason
    );
  } catch {
    return false;
  }
}

export function isVerifiedSettledDismissal(
  ruling: ArbiterRulingRecord,
  lock: LockFile,
  checkers?: Readonly<Record<string, CheckerRunRecord>>,
): boolean {
  if (ruling.outcome !== "dismissed" && ruling.outcome !== "decided_for_builder") return false;
  const rulingArbiterEdges = arbiterCheckEdgesForStage("review", 1).filter(
    (e) => e.left === "review_arbiter" || e.right === "review_arbiter",
  );
  const rulingViolations = evaluateDistinctFamilyEdges({
    current: {
      review_arbiter: ruling.arbiterFamily,
      builder: ruling.builderFamily,
      reviewer: ruling.reviewerFamily,
    },
    edges: rulingArbiterEdges,
  });
  if (rulingViolations.length > 0) return false;
  const lockedArbiter = getSlotConfig(lock, "review_arbiter");
  if (!lockedArbiter) return false;
  if (
    ruling.arbiterProvider !== lockedArbiter.provider ||
    ruling.arbiterModel !== lockedArbiter.model ||
    ruling.arbiterFamily !== lockedArbiter.family
  ) {
    return false;
  }
  if (ruling.ruling === "ambiguous") {
    if (
      ruling.precedentEstablishesReading !== true ||
      ruling.precedentCited === null ||
      ruling.precedentCited.reference.trim().length === 0 ||
      ruling.precedentCited.behavior.trim().length === 0 ||
      !ruling.reversible ||
      ruling.agreesWith !== "builder"
    ) {
      return false;
    }
  } else if (ruling.ruling !== "dismiss" || ruling.agreesWith !== "builder") {
    return false;
  }
  if (checkers && !rulingMatchesCompletedChecker(ruling, checkers[ruling.clientRequestId])) {
    return false;
  }
  return true;
}

/**
 * A ruling covers a finding only at the severity it was made for. Before R-P19 only blockers were arbitrated,
 * so journals written then replay exactly as before: a finding re-raised at another severity stays open.
 */
function rulingMatchesSeverity(ruling: ArbiterRulingRecord, finding: Pick<ReviewerFinding, "severity">): boolean {
  return ruling.finding.severity === finding.severity;
}

export function matchesSettledDismissal(
  finding: ReviewerFinding,
  settled: ArbiterRulingRecord,
  lock: LockFile,
  checkers?: Readonly<Record<string, CheckerRunRecord>>,
  anchorCtx?: FindingAnchorContext,
): boolean {
  if (!rulingMatchesSeverity(settled, finding)) return false;
  if (!isVerifiedSettledDismissal(settled, lock, checkers)) return false;
  if (normalizeFindingFile(finding.file) !== normalizeFindingFile(settled.finding.file)) return false;
  if (normalizeFindingSummary(finding.summary) !== normalizeFindingSummary(settled.finding.summary)) return false;
  if (finding.line !== settled.finding.line) return false;
  if (!anchorCtx) return false;

  return isFileUnchangedAcrossCommits(anchorCtx.repoRoot, settled.headSha, anchorCtx.headSha, finding.file);
}

export function filterSettledDismissals(
  findings: ReadonlyArray<ReviewerFinding>,
  settledDismissals: ReadonlyArray<ArbiterRulingRecord>,
  lock: LockFile,
  checkers?: Readonly<Record<string, CheckerRunRecord>>,
  anchorCtx?: FindingAnchorContext,
): {
  readonly activeFindings: ReadonlyArray<ReviewerFinding>;
  readonly settledFindings: ReadonlyArray<{ readonly finding: ReviewerFinding; readonly ruling: ArbiterRulingRecord }>;
} {
  const activeFindings: ReviewerFinding[] = [];
  const settledFindings: Array<{ readonly finding: ReviewerFinding; readonly ruling: ArbiterRulingRecord }> = [];
  for (const finding of findings) {
    const match = settledDismissals.find((s) => matchesSettledDismissal(finding, s, lock, checkers, anchorCtx));
    if (match) {
      settledFindings.push({ finding, ruling: match });
    } else {
      activeFindings.push(finding);
    }
  }
  return { activeFindings, settledFindings };
}

export function isArbiterRulingDowngraded(
  ruling: Pick<ArbiterRulingRecord, "round" | "findingId">,
  downgradedFindings?: ReadonlyArray<DowngradedFindingRecord>,
): boolean {
  return Boolean(
    downgradedFindings?.some(
      (d) => d.stage === "arbiter" && d.round === ruling.round && d.findingId === ruling.findingId,
    ),
  );
}

export function findUpheldRulingOnHead(
  finding: Pick<ReviewerFinding, "id" | "file" | "line" | "summary" | "severity">,
  headSha: string,
  arbiterRulings: ReadonlyArray<ArbiterRulingRecord>,
  downgradedFindings?: ReadonlyArray<DowngradedFindingRecord>,
): ArbiterRulingRecord | undefined {
  const key = computeFindingKey(finding);
  return arbiterRulings.find(
    (r) =>
      r.headSha === headSha &&
      (r.outcome === "upheld" || r.outcome === "decided_for_reviewer") &&
      r.findingKey === key &&
      rulingMatchesSeverity(r, finding) &&
      !isArbiterRulingDowngraded(r, downgradedFindings),
  );
}

export function formatSettledDismissalForBrief(ruling: ArbiterRulingRecord): string {
  const loc = ruling.finding.line !== null ? `${ruling.finding.file}:${ruling.finding.line}` : ruling.finding.file;
  const disposition = ruling.outcome === "dismissed" ? "dismissed" : "decided for builder (precedent)";
  return `[${ruling.findingKey}] ${loc} — "${ruling.finding.summary}" (${disposition} by ${ruling.arbiterModel}/${ruling.arbiterFamily}: ${ruling.decision})`;
}

export function formatDecisionMadeForYou(decision: RecordedDecisionRecord): string {
  return `[${decision.findingKey}] ${decision.decision} (precedent: ${formatPrecedentCitation(decision.precedentCited)}; reversible: yes; agreed by ${decision.agreeingFamilies[0]} + ${decision.agreeingFamilies[1]})`;
}

function formatDisputedFindingContext(finding: ReviewerFinding, findingKey: string, round: number): string {
  const loc = finding.line !== null ? `${finding.file}:${finding.line}` : finding.file;
  const lines = [
    `Disputed reviewer finding from review round ${round}:`,
    `- Finding ID: \`${finding.id}\``,
    `- Canonical finding key: \`${findingKey}\``,
    `- Severity: \`${finding.severity}\``,
    `- Category: \`${finding.category}\``,
    `- Location: \`${loc}\``,
    `- Reviewer summary: ${finding.summary}`,
  ];
  if (finding.claim_challenged) {
    lines.push(`- Builder claim challenged by reviewer: ${finding.claim_challenged}`);
  }
  return lines.join("\n");
}

function buildArbiterExtraInstructions(): string {
  return [
    "Arbiter decision rules:",
    "- You are the independent third-family arbiter. Judge strictly against the verbatim user request at the top of this brief and the checked-out repository.",
    "- `ruling: \"uphold\"` (requires `agrees_with: \"reviewer\"`): the finding is valid and the builder must fix it.",
    "- `ruling: \"dismiss\"` (requires `agrees_with: \"builder\"`): the finding does not violate the request and is settled as dismissed.",
    "- `ruling: \"ambiguous\"`: the request genuinely leaves this behavior open. Set `agrees_with` to `\"builder\"`, `\"reviewer\"`, or `\"neither\"`, set `precedent_establishes_reading: true` ONLY when `precedent_cited` (`{ kind: \"codebase\" | \"standard\", reference, behavior }`) actually establishes the chosen reading (otherwise `precedent_establishes_reading: false`, and `precedent_cited: null` when none exists), and set `reversible` (`true` only if easily reversible, `false` for irreversible choices).",
  ].join("\n");
}

export interface RunArbiterParams {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly expectedRequestSha256: string;
  readonly finding: ReviewerFinding;
  readonly builderReason: string;
  readonly diffCommand?: string;
  readonly proofSummary?: string;
  readonly sweepGroups?: ReadonlyArray<string>;
  readonly integrityRulings?: ReadonlyArray<string>;
  readonly driverRequiredFiles?: ReadonlyArray<string>;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly runtimeMode?: "approval-required" | "auto" | "full-access";
}

export interface RunArbiterResult {
  readonly rulingRecord: ArbiterRulingRecord;
  readonly decisionRecord?: RecordedDecisionRecord;
  readonly evaluated: EvaluatedArbiterOutcome;
  readonly briefSha256: string;
  readonly replayed: boolean;
}

export async function runArbiter(params: RunArbiterParams): Promise<RunArbiterResult> {
  if (!FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex commit SHA).`);
  }
  if (!FULL_SHA_RE.test(params.headSha)) {
    throw new Error(`Invalid headSha '${params.headSha}' (expected 40-hex commit SHA).`);
  }
  if (!Number.isInteger(params.round) || params.round < 1) {
    throw new Error(`Invalid round '${String(params.round)}' (expected integer >= 1).`);
  }
  const builderReason = params.builderReason.trim();
  if (builderReason.length === 0) {
    throw new Error(`Cannot invoke arbiter for '${params.finding.id}' without a non-empty builder dispute reason.`);
  }

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");
  const findingKey = computeFindingKey(params.finding);
  const idSlug = findingIdSlug(params.finding.id);

  const existingState = replayJournalIfPresent(journalPath);
  // Strict third-family lock BEFORE creating any brief, clone, project, or thread.
  const families = assertThirdFamilyArbiter(params.lock, existingState);
  if (existingState) {
    const priorUpheld = findUpheldRulingOnHead(
      params.finding,
      params.headSha,
      existingState.arbiterRulings,
      existingState.downgradedFindings,
    );
    if (priorUpheld) {
      throw new UpheldBlockerRedisputeError(params.finding.id, findingKey, params.headSha);
    }
  }

  const clientRequestId = `fullsend:${params.runId}:arbiter:round-${params.round}:${idSlug}:${params.headSha}`;
  const briefId = `arbiter-r${params.round}-${idSlug}-${params.headSha.slice(0, 12)}`;
  const existingChecker =
    existingState?.checkers[clientRequestId] ??
    Object.values(existingState?.checkers ?? {}).find(
      (c) =>
        c.role === "arbiter" &&
        c.status === "completed" &&
        (c.clientRequestId === clientRequestId || c.clientRequestId.startsWith(`${clientRequestId}:`)),
    );
  let briefRef: {
    readonly briefId: string;
    readonly briefPath: string;
    readonly briefSha256: string;
    readonly requestSha256: string;
  };
  if (
    existingChecker?.role === "arbiter" &&
    existingChecker.briefId &&
    existingChecker.briefSha256 &&
    existsSync(join(params.runDir, "briefs", `${existingChecker.briefId}.md`))
  ) {
    const recordedBriefPath = join(params.runDir, "briefs", `${existingChecker.briefId}.md`);
    const verified = verifyBriefIntegrity({
      briefPath: recordedBriefPath,
      expectedBriefSha256: existingChecker.briefSha256,
      requestPath,
      expectedRequestSha256: params.expectedRequestSha256,
      role: "arbiter",
    });
    if (verified.baseSha !== params.baseSha || verified.headSha !== params.headSha) {
      throw new Error(
        `Recorded arbiter brief '${existingChecker.briefId}' SHAs (${verified.baseSha}/${verified.headSha ?? "none"}) disagree with requested (${params.baseSha}/${params.headSha}).`,
      );
    }
    briefRef = {
      briefId: existingChecker.briefId,
      briefPath: recordedBriefPath,
      briefSha256: existingChecker.briefSha256,
      requestSha256: verified.requestSha256,
    };
  } else {
    const assembled = assembleBrief({
      runDir: params.runDir,
      requestPath,
      expectedRequestSha256: params.expectedRequestSha256,
      role: "arbiter",
      briefId,
      baseSha: params.baseSha,
      headSha: params.headSha,
      diffCommand: params.diffCommand,
      proofSummary: params.proofSummary,
      sweepGroups: params.sweepGroups,
      integrityRulings: params.integrityRulings,
      ...(params.driverRequiredFiles?.length ? { driverRequiredFiles: params.driverRequiredFiles } : {}),
      findingContext: formatDisputedFindingContext(params.finding, findingKey, params.round),
      // Builder's dispute reason goes STRICTLY under "## Builder's claims: unverified, challenge them".
      builderClaims: `Builder dispute for finding [${params.finding.id}] (${findingKey}): ${builderReason}`,
      extraInstructions: buildArbiterExtraInstructions(),
    });
    briefRef = {
      briefId: assembled.briefId,
      briefPath: assembled.briefPath,
      briefSha256: assembled.briefSha256,
      requestSha256: assembled.requestSha256,
    };
  }

  const checked = await runChecker({
    runId: params.runId,
    runDir: params.runDir,
    requestPath,
    journalPath,
    repoRoot: params.repoRoot,
    workRoot: params.workRoot,
    role: "arbiter",
    slot: "review_arbiter",
    commitSha: params.headSha,
    baseSha: params.baseSha,
    brief: briefRef,
    lock: params.lock,
    capabilities: params.capabilities,
    client: params.client,
    clientRequestId,
    timeoutMs: params.timeoutMs,
    waitPollTimeoutMs: params.waitPollTimeoutMs,
    noProgressTimeoutMs: params.noProgressTimeoutMs,
    wallTimeoutMs: params.wallTimeoutMs,
    now: params.now,
    sleep: params.sleep,
    runtimeMode: params.runtimeMode,
  });

  const evaluated = evaluateArbiterRuling(checked.output, families);
  const rulingEntry = appendJournalEvent(journalPath, {
    runId: params.runId,
    type: "arbiter_ruling_recorded",
    stage: "arbiter",
    transitionId: `${params.runId}:arbiter:round-${params.round}:${idSlug}:ruling`,
    payload: {
      round: params.round,
      headSha: params.headSha,
      findingId: params.finding.id,
      findingKey,
      finding: params.finding,
      builderReason,
      arbiterProvider: checked.provider,
      arbiterModel: checked.model,
      arbiterFamily: families.arbiterFamily,
      builderFamily: families.builderFamily,
      reviewerFamily: families.reviewerFamily,
      briefId: briefRef.briefId,
      briefSha256: briefRef.briefSha256,
      clientRequestId: checked.clientRequestId,
      ruling: checked.output.ruling,
      agreesWith: checked.output.agrees_with,
      category: checked.output.category,
      precedentEstablishesReading: checked.output.precedent_establishes_reading,
      precedentCited: checked.output.precedent_cited,
      reversible: checked.output.reversible,
      decision: checked.output.decision,
      reason: checked.output.reason,
      outcome: evaluated.outcome,
    },
  });

  const rulingRecord: ArbiterRulingRecord = {
    round: params.round,
    headSha: params.headSha,
    findingId: params.finding.id,
    findingKey,
    finding: params.finding,
    builderReason,
    arbiterProvider: checked.provider,
    arbiterModel: checked.model,
    arbiterFamily: families.arbiterFamily,
    builderFamily: families.builderFamily,
    reviewerFamily: families.reviewerFamily,
    briefId: briefRef.briefId,
    briefSha256: briefRef.briefSha256,
    clientRequestId: checked.clientRequestId,
    ruling: checked.output.ruling,
    agreesWith: checked.output.agrees_with,
    category: checked.output.category,
    precedentEstablishesReading: checked.output.precedent_establishes_reading,
    precedentCited: checked.output.precedent_cited,
    reversible: checked.output.reversible,
    decision: checked.output.decision,
    reason: checked.output.reason,
    outcome: evaluated.outcome,
    recordedSeq: rulingEntry.seq,
    recordedAt: rulingEntry.ts,
  };

  let decisionRecord: RecordedDecisionRecord | undefined;
  if (evaluated.recordDecision) {
    decisionRecord = recordAmbiguityDecision(journalPath, params.runId, rulingRecord, evaluated);
  }

  return {
    rulingRecord,
    ...(decisionRecord ? { decisionRecord } : {}),
    evaluated,
    briefSha256: briefRef.briefSha256,
    replayed: false,
  };
}

function recordAmbiguityDecision(
  journalPath: string,
  runId: string,
  ruling: ArbiterRulingRecord,
  evaluated: Extract<EvaluatedArbiterOutcome, { readonly recordDecision: true }>,
): RecordedDecisionRecord {
  const agreesWith: "builder" | "reviewer" = evaluated.outcome === "decided_for_builder" ? "builder" : "reviewer";
  const entry = appendJournalEvent(journalPath, {
    runId,
    type: "decision_recorded",
    stage: "arbiter",
    transitionId: `${runId}:arbiter:round-${ruling.round}:${findingIdSlug(ruling.findingId)}:decision`,
    payload: {
      round: ruling.round,
      headSha: ruling.headSha,
      findingId: ruling.findingId,
      findingKey: ruling.findingKey,
      decision: ruling.decision,
      precedentCited: evaluated.precedent,
      reversible: true,
      agreesWith,
      agreeingFamilies: evaluated.agreeingFamilies,
      arbiterModel: ruling.arbiterModel,
      reason: ruling.reason,
    },
  });
  return {
    round: ruling.round,
    headSha: ruling.headSha,
    findingId: ruling.findingId,
    findingKey: ruling.findingKey,
    decision: ruling.decision,
    precedentCited: evaluated.precedent,
    reversible: true,
    agreesWith,
    agreeingFamilies: evaluated.agreeingFamilies,
    arbiterModel: ruling.arbiterModel,
    reason: ruling.reason,
    recordedSeq: entry.seq,
    recordedAt: entry.ts,
  };
}

function buildOwnerQuestion(ruling: ArbiterRulingRecord, stopReasons: ReadonlyArray<string>): string {
  const loc = ruling.finding.line !== null ? `${ruling.finding.file}:${ruling.finding.line}` : ruling.finding.file;
  return (
    `Owner decision required for ambiguous blocker [${ruling.findingId}] at ${loc} ("${ruling.finding.summary}"): ` +
    `cannot auto-decide (${stopReasons.join(", ")}). Arbiter (${ruling.arbiterModel}): ${ruling.reason}`
  );
}

export interface ResolveDisputesParams {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly expectedRequestSha256: string;
  readonly disputedBlockers: ReadonlyArray<{
    readonly finding: ReviewerFinding;
    readonly response: BuilderFindingResponse;
  }>;
  readonly diffCommand?: string;
  readonly proofSummary?: string;
  readonly sweepGroups?: ReadonlyArray<string>;
  readonly integrityRulings?: ReadonlyArray<string>;
  readonly driverRequiredFiles?: ReadonlyArray<string>;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly runtimeMode?: "approval-required" | "auto" | "full-access";
}

export type ResolveDisputesResult =
  | {
      readonly action: "fix";
      readonly fixFindingIds: ReadonlyArray<string>;
      readonly rulings: ReadonlyArray<ArbiterRulingRecord>;
      readonly decisions: ReadonlyArray<RecordedDecisionRecord>;
      readonly generalRuleInstruction?: string;
    }
  | {
      readonly action: "dismissed_all";
      readonly rulings: ReadonlyArray<ArbiterRulingRecord>;
      readonly decisions: ReadonlyArray<RecordedDecisionRecord>;
      readonly generalRuleInstruction?: string;
    }
  | {
      readonly action: "stop";
      readonly reason: typeof AMBIGUOUS_STOP_REASON;
      readonly details: Readonly<Record<string, unknown>>;
      readonly rulings: ReadonlyArray<ArbiterRulingRecord>;
      readonly decisions: ReadonlyArray<RecordedDecisionRecord>;
      readonly generalRuleInstruction?: string;
    };

export async function resolveDisputesWithArbiter(params: ResolveDisputesParams): Promise<ResolveDisputesResult> {
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");
  const initialState = replayJournalIfPresent(journalPath);
  const families = assertThirdFamilyArbiter(params.lock, initialState);
  const existingRulings = initialState?.arbiterRulings ?? [];
  const existingDecisions = initialState?.decisionsMade ?? [];
  const existingDowngrades = initialState?.downgradedFindings ?? [];

  // Reject any attempt to re-dispute a blocker that was already upheld (and not downgraded) on this head in an earlier round.
  for (const item of params.disputedBlockers) {
    const key = computeFindingKey(item.finding);
    const earlierUpheld = existingRulings.find(
      (r) =>
        r.round < params.round &&
        r.headSha === params.headSha &&
        (r.outcome === "upheld" || r.outcome === "decided_for_reviewer") &&
        r.findingKey === key &&
        rulingMatchesSeverity(r, item.finding) &&
        !isArbiterRulingDowngraded(r, existingDowngrades),
    );
    if (earlierUpheld) {
      throw new UpheldBlockerRedisputeError(item.finding.id, key, params.headSha);
    }
  }

  const rulings: ArbiterRulingRecord[] = [];
  const decisions: RecordedDecisionRecord[] = [];
  const upheldFindingIds: string[] = [];
  const newlyTriggeredCategories = new Set<string>();

  for (const item of params.disputedBlockers) {
    const replayedRuling = existingRulings.find(
      (r) => r.round === params.round && r.headSha === params.headSha && r.findingId === item.finding.id,
    );

    let rulingRecord: ArbiterRulingRecord;
    let evaluated: EvaluatedArbiterOutcome;
    let decisionRecord: RecordedDecisionRecord | undefined;

    if (replayedRuling) {
      const lockedArbiter =
        (initialState ? effectiveAssignment(initialState, "review_arbiter", params.lock) : undefined) ??
        requireSlotConfig(params.lock, "review_arbiter");
      const checkerRec = initialState?.checkers[replayedRuling.clientRequestId];
      const matchesCurrentArbiter =
        replayedRuling.arbiterProvider === lockedArbiter.provider &&
        replayedRuling.arbiterModel === lockedArbiter.model &&
        replayedRuling.arbiterFamily === families.arbiterFamily;
      const matchesHistoricalDynamicArbiter =
        isDynamicLock(params.lock) &&
        Boolean(
          initialState?.routing?.acceptedHistory.review_arbiter?.some(
            (h) =>
              h.provider === replayedRuling.arbiterProvider &&
              h.model === replayedRuling.arbiterModel &&
              h.family === replayedRuling.arbiterFamily,
          ),
        );
      if ((!matchesCurrentArbiter && !matchesHistoricalDynamicArbiter) || !rulingMatchesCompletedChecker(replayedRuling, checkerRec)) {
        throw new Error(
          `Journaled arbiter ruling '${replayedRuling.clientRequestId}' disagrees with locked third-family arbiter or completed checker output.`,
        );
      }
      rulingRecord = replayedRuling;
      evaluated = evaluateArbiterRuling(
        {
          ruling: replayedRuling.ruling,
          agrees_with: replayedRuling.agreesWith,
          category: replayedRuling.category ?? "uncategorized",
          precedent_establishes_reading: replayedRuling.precedentEstablishesReading,
          precedent_cited: replayedRuling.precedentCited,
          reversible: replayedRuling.reversible,
          decision: replayedRuling.decision,
          reason: replayedRuling.reason,
        },
        families,
      );
      if (evaluated.recordDecision) {
        const existingDec = existingDecisions.find(
          (d) => d.round === params.round && d.headSha === params.headSha && d.findingId === item.finding.id,
        );
        decisionRecord = existingDec ?? recordAmbiguityDecision(journalPath, params.runId, replayedRuling, evaluated);
      }
    } else {
      const ran = await runArbiter({
        runId: params.runId,
        runDir: params.runDir,
        requestPath: params.requestPath,
        journalPath,
        repoRoot: params.repoRoot,
        workRoot: params.workRoot,
        round: params.round,
        baseSha: params.baseSha,
        headSha: params.headSha,
        expectedRequestSha256: params.expectedRequestSha256,
        finding: item.finding,
        builderReason: item.response.reason,
        diffCommand: params.diffCommand,
        proofSummary: params.proofSummary,
        sweepGroups: params.sweepGroups,
        integrityRulings: params.integrityRulings,
        ...(params.driverRequiredFiles?.length ? { driverRequiredFiles: params.driverRequiredFiles } : {}),
        lock: params.lock,
        capabilities: params.capabilities,
        client: params.client,
        timeoutMs: params.timeoutMs,
        waitPollTimeoutMs: params.waitPollTimeoutMs,
        noProgressTimeoutMs: params.noProgressTimeoutMs,
        wallTimeoutMs: params.wallTimeoutMs,
        now: params.now,
        sleep: params.sleep,
        runtimeMode: params.runtimeMode,
      });
      rulingRecord = ran.rulingRecord;
      evaluated = ran.evaluated;
      decisionRecord = ran.decisionRecord;
    }

    rulings.push(rulingRecord);
    if (decisionRecord) decisions.push(decisionRecord);

    // S2 + S3: Apply category threshold policy to counted arbiter rulings whose category differs from
    // the underlying reviewer finding, EXCEPT when the underlying finding is 'missing-general-rule' (never
    // downgraded). Mandatory owner stops (stopForOwner) are ALWAYS preserved independently of category count.
    let downgradedByCategory = false;
    const arbiterCategory = rulingRecord.category ? normalizeCategorySlug(rulingRecord.category) : "";
    const findingCategory = normalizeCategorySlug(rulingRecord.finding.category);
    if (
      arbiterCategory &&
      arbiterCategory !== findingCategory &&
      findingCategory !== MISSING_GENERAL_RULE_CATEGORY
    ) {
      const priorCat = computeCategoryStateBeforeSeq(journalPath, rulingRecord.recordedSeq);
      const policy = applyCategoryGeneralRulePolicy({
        priorCounts: priorCat.counts,
        alreadyTriggered: priorCat.triggeredCategories,
        items: [
          {
            id: rulingRecord.findingId,
            category: arbiterCategory,
            blocking: evaluated.mustFix && !evaluated.stopForOwner,
            originalSeverity: rulingRecord.ruling,
          },
        ],
      });
      const existingTids = new Set(
        existsSync(journalPath) ? parseJournalFile(journalPath).entries.map((e) => e.transitionId) : [],
      );
      for (const trig of policy.newlyTriggered) {
        newlyTriggeredCategories.add(trig.category);
        const tid = `${params.runId}:category-rule:${trig.category}`;
        if (!existingTids.has(tid)) {
          appendJournalEvent(journalPath, {
            runId: params.runId,
            type: "category_general_rule_triggered",
            stage: "arbiter",
            transitionId: tid,
            payload: {
              category: trig.category,
              count: trig.count,
              round: params.round,
              headSha: params.headSha,
            },
          });
          existingTids.add(tid);
        }
      }
      for (const dg of policy.downgraded) {
        downgradedByCategory = true;
        const tid = `${params.runId}:arbiter:round-${params.round}:downgrade:${dg.findingId}`;
        if (!existingTids.has(tid)) {
          appendJournalEvent(journalPath, {
            runId: params.runId,
            type: "finding_category_downgraded",
            stage: "arbiter",
            transitionId: tid,
            payload: {
              category: dg.category,
              count: dg.count,
              round: params.round,
              headSha: params.headSha,
              findingId: dg.findingId,
              originalSeverity: dg.originalSeverity,
              downgradedSeverity: "nit",
            },
          });
          existingTids.add(tid);
        }
      }
    }

    const arbiterGeneralRuleInstruction =
      newlyTriggeredCategories.size > 0
        ? buildGeneralRuleBuilderInstruction([...newlyTriggeredCategories])
        : undefined;

    if (evaluated.stopForOwner) {
      return {
        action: "stop",
        reason: AMBIGUOUS_STOP_REASON,
        details: {
          finding: rulingRecord.finding,
          findingId: rulingRecord.findingId,
          findingKey: rulingRecord.findingKey,
          arbiterModel: rulingRecord.arbiterModel,
          arbiterFamily: rulingRecord.arbiterFamily,
          ruling: rulingRecord.ruling,
          agreesWith: rulingRecord.agreesWith,
          precedentEstablishesReading: rulingRecord.precedentEstablishesReading,
          precedentCited: rulingRecord.precedentCited,
          reversible: rulingRecord.reversible,
          decision: rulingRecord.decision,
          reason: rulingRecord.reason,
          stopReasons: evaluated.stopReasons,
          ownerQuestion: buildOwnerQuestion(rulingRecord, evaluated.stopReasons),
          ...(arbiterGeneralRuleInstruction ? { generalRuleInstruction: arbiterGeneralRuleInstruction } : {}),
        },
        rulings,
        decisions,
        ...(arbiterGeneralRuleInstruction ? { generalRuleInstruction: arbiterGeneralRuleInstruction } : {}),
      };
    }

    if (downgradedByCategory) {
      continue;
    }

    if (evaluated.mustFix) {
      upheldFindingIds.push(item.finding.id);
    }
  }

  const finalGeneralRuleInstruction =
    newlyTriggeredCategories.size > 0
      ? buildGeneralRuleBuilderInstruction([...newlyTriggeredCategories])
      : undefined;

  if (upheldFindingIds.length > 0) {
    return {
      action: "fix",
      fixFindingIds: upheldFindingIds,
      rulings,
      decisions,
      ...(finalGeneralRuleInstruction ? { generalRuleInstruction: finalGeneralRuleInstruction } : {}),
    };
  }
  return {
    action: "dismissed_all",
    rulings,
    decisions,
    ...(finalGeneralRuleInstruction ? { generalRuleInstruction: finalGeneralRuleInstruction } : {}),
  };
}
