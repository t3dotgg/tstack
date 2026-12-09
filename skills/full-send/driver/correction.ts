import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isRecord } from "./codec.ts";
import {
  type CorrectionCandidate,
  type CorrectionCandidateAction,
  type CorrectionCandidateResult,
  type CorrectionCandidateScope,
  type CorrectionEvidenceItem,
  type ReplayedRunState,
  replayJournal,
} from "./journal.ts";
import {
  CATEGORY_GENERAL_RULE_THRESHOLD,
  MISSING_GENERAL_RULE_CATEGORY,
  normalizeCategorySlug,
} from "./schemas.ts";

export const CORRECTION_CATEGORY_THRESHOLD = CATEGORY_GENERAL_RULE_THRESHOLD;
export const DEFAULT_MAX_CORRECTION_CANDIDATES = 3;
const MAX_EVIDENCE_PER_CANDIDATE = 12;

export const CORRECTION_CANDIDATE_ACTIONS = [
  "pr_opened",
  "already_covered",
  "listed_only",
  "skipped",
] as const satisfies ReadonlyArray<CorrectionCandidateAction>;

export const CORRECTION_CANDIDATE_SCOPES = [
  "project",
  "universal",
  "both",
  "none",
] as const satisfies ReadonlyArray<CorrectionCandidateScope>;

export interface CorrectionLoopOutput {
  readonly results: ReadonlyArray<CorrectionCandidateResult>;
  readonly summary: string;
}

export interface DetectCorrectionCandidatesOptions {
  readonly state: ReplayedRunState;
  readonly stateDir?: string;
  readonly priorStates?: ReadonlyArray<ReplayedRunState>;
  readonly threshold?: number;
  readonly maxCandidates?: number;
}

export interface CorrectionDetectionResult {
  readonly candidates: ReadonlyArray<CorrectionCandidate>;
  readonly dedupedKeys: ReadonlyArray<string>;
  readonly cappedKeys: ReadonlyArray<string>;
  readonly scannedPriorRuns: number;
}

function runSortKey(state: ReplayedRunState): string {
  return `${state.createdAt ?? ""}\u0000${state.runId}`;
}

function dismissedFindingKeys(state: ReplayedRunState): Set<string> {
  const dismissed = new Set<string>();
  for (const r of state.settledDismissals) {
    dismissed.add(`${r.round}:${r.findingId}`);
  }
  return dismissed;
}

interface ExtractedOccurrence {
  readonly runId: string;
  readonly prNumber?: number;
  readonly source: "integrity_revert" | "integrity" | "review";
  readonly category: string;
  readonly summary: string;
  readonly headSha?: string;
  readonly findingId?: string;
  readonly flagId?: string;
  readonly rule?: string;
  readonly severity?: "blocker" | "should" | "nit";
  readonly file?: string;
  readonly line?: number | null;
}

function extractRunOccurrences(state: ReplayedRunState): {
  readonly reverts: ReadonlyArray<ExtractedOccurrence>;
  readonly categoryFindings: ReadonlyArray<ExtractedOccurrence>;
} {
  const prNumber = state.merge?.prNumber ?? state.pr?.number;
  const reverts: ExtractedOccurrence[] = [];
  const categoryFindings: ExtractedOccurrence[] = [];
  const seenRevertIds = new Set<string>();
  const seenIntegrityIds = new Set<string>();

  for (const ir of state.integrityRuns) {
    for (const r of ir.rulings) {
      const wasRevert = r.ruling === "REVERT" || r.originalRuling === "REVERT";
      const isBlockingOrDowngraded =
        r.ruling === "REPLACE" || r.ruling === "REVERT" || r.originalRuling !== undefined;
      const slug = normalizeCategorySlug(r.category ?? "");

      if (wasRevert) {
        const dedupeId = `${ir.headSha}:${r.flagId}`;
        if (!seenRevertIds.has(dedupeId)) {
          seenRevertIds.add(dedupeId);
          reverts.push({
            runId: state.runId,
            ...(prNumber !== undefined ? { prNumber } : {}),
            source: "integrity_revert",
            category: slug || normalizeCategorySlug(r.rule ?? "") || "integrity-revert",
            summary: r.reason,
            headSha: ir.headSha,
            flagId: r.flagId,
            ...(r.rule ? { rule: r.rule } : {}),
          });
        }
      }

      if (isBlockingOrDowngraded && slug && slug !== MISSING_GENERAL_RULE_CATEGORY) {
        const dedupeId = `${ir.headSha}:${r.flagId}:${slug}`;
        if (!seenIntegrityIds.has(dedupeId)) {
          seenIntegrityIds.add(dedupeId);
          categoryFindings.push({
            runId: state.runId,
            ...(prNumber !== undefined ? { prNumber } : {}),
            source: wasRevert ? "integrity_revert" : "integrity",
            category: slug,
            summary: r.reason,
            headSha: ir.headSha,
            flagId: r.flagId,
            ...(r.rule ? { rule: r.rule } : {}),
          });
        }
      }
    }
  }

  const dismissed = dismissedFindingKeys(state);
  const seenReviewIds = new Set<string>();
  for (const round of state.reviewLoop?.rounds ?? []) {
    for (const f of round.findings ?? []) {
      if (f.in_scope === false) continue;
      if (dismissed.has(`${round.round}:${f.id}`)) continue;
      const slug = normalizeCategorySlug(f.category);
      if (!slug || slug === MISSING_GENERAL_RULE_CATEGORY) continue;
      const dedupeId = `${round.round}:${f.id}`;
      if (seenReviewIds.has(dedupeId)) continue;
      seenReviewIds.add(dedupeId);
      categoryFindings.push({
        runId: state.runId,
        ...(prNumber !== undefined ? { prNumber } : {}),
        source: "review",
        category: slug,
        summary: f.summary,
        headSha: round.headSha,
        findingId: f.id,
        severity: f.severity,
        file: f.file,
        line: f.line,
      });
    }
  }

  return { reverts, categoryFindings };
}

function toEvidenceItem(occ: ExtractedOccurrence): CorrectionEvidenceItem {
  return {
    runId: occ.runId,
    ...(occ.prNumber !== undefined ? { prNumber: occ.prNumber } : {}),
    source: occ.source,
    category: occ.category,
    summary: occ.summary,
    ...(occ.headSha ? { headSha: occ.headSha } : {}),
    ...(occ.findingId ? { findingId: occ.findingId } : {}),
    ...(occ.flagId ? { flagId: occ.flagId } : {}),
    ...(occ.rule ? { rule: occ.rule } : {}),
    ...(occ.severity ? { severity: occ.severity } : {}),
    ...(occ.file ? { file: occ.file } : {}),
    ...(occ.line !== undefined ? { line: occ.line } : {}),
  };
}

/**
 * Loads prior run states from `<stateDir>/runs/<run-id>/journal.jsonl` matching `repoSlug`.
 * Defensively skips unreadable or corrupt journals so post-merge detection never crashes.
 */
export function loadPriorRepoStates(
  stateDir: string,
  currentRunId: string,
  repoSlug?: string,
): ReadonlyArray<ReplayedRunState> {
  if (!repoSlug?.trim()) return [];
  const runsRoot = resolve(stateDir, "runs");
  if (!existsSync(runsRoot)) return [];

  let entries: string[];
  try {
    entries = readdirSync(runsRoot);
  } catch {
    return [];
  }

  const states: ReplayedRunState[] = [];
  for (const name of entries) {
    if (name === currentRunId) continue;
    const journalPath = join(runsRoot, name, "journal.jsonl");
    if (!existsSync(journalPath)) continue;
    try {
      const replayed = replayJournal(journalPath).state;
      if (replayed.repoSlug === repoSlug) {
        states.push(replayed);
      }
    } catch {
      // Ignore corrupt or partially-initialized sibling runs.
    }
  }
  return states.sort((a, b) => runSortKey(a).localeCompare(runSortKey(b)));
}

/**
 * Detects outer correction-loop candidates from the current run and prior runs for the same repo:
 *   1. Integrity `REVERT` rulings in the current run (`integrity_revert`).
 *   2. Repeated same-category findings (`>= threshold`, default 3) across the current run and
 *      eligible prior runs for the same `repoSlug`, provided the current run contributed >= 1 finding.
 *
 * Dedupes against prior routed correction-loop handoffs and caps candidates per run.
 */
export function detectCorrectionCandidates(
  opts: DetectCorrectionCandidatesOptions,
): CorrectionDetectionResult {
  const threshold = Math.max(1, opts.threshold ?? CORRECTION_CATEGORY_THRESHOLD);
  const maxCandidates = Math.max(1, opts.maxCandidates ?? DEFAULT_MAX_CORRECTION_CANDIDATES);
  const current = opts.state;

  const priorStates = (
    opts.priorStates
      ? opts.priorStates.filter((s) => s.runId !== current.runId && (!current.repoSlug || s.repoSlug === current.repoSlug))
      : opts.stateDir
        ? loadPriorRepoStates(opts.stateDir, current.runId, current.repoSlug)
        : []
  ).slice().sort((a, b) => runSortKey(a).localeCompare(runSortKey(b)));

  // Track prior routed evidence independently of run creation order:
  // - For `category:<slug>`, record every `runId` already consumed by a prior routed handoff
  //   (from `candidate.runIds` plus the routing run itself), so overlapping runs with reversed
  //   start/routing order never double-count already-consumed findings.
  // - For `revert:<slug>`, remember keys that already opened a PR or were ruled already_covered.
  const consumedRunsByCategoryKey = new Map<string, Set<string>>();
  const priorSettledRevertKeys = new Set<string>();

  for (const prior of priorStates) {
    const cl = prior.correctionLoop;
    if (!cl || cl.status !== "routed") continue;
    const routedKeys = new Set(cl.results.map((r) => r.candidate_key));
    for (const res of cl.results) {
      if (res.candidate_key.startsWith("category:")) {
        let consumed = consumedRunsByCategoryKey.get(res.candidate_key);
        if (!consumed) {
          consumed = new Set<string>();
          consumedRunsByCategoryKey.set(res.candidate_key, consumed);
        }
        consumed.add(prior.runId);
      } else if (
        res.candidate_key.startsWith("revert:") &&
        (res.action === "pr_opened" || res.action === "already_covered")
      ) {
        priorSettledRevertKeys.add(res.candidate_key);
      }
    }
    for (const cand of cl.candidates) {
      if (!cand.key.startsWith("category:") || !routedKeys.has(cand.key)) continue;
      let consumed = consumedRunsByCategoryKey.get(cand.key);
      if (!consumed) {
        consumed = new Set<string>();
        consumedRunsByCategoryKey.set(cand.key, consumed);
      }
      for (const rid of cand.runIds) {
        consumed.add(rid);
      }
      for (const ev of cand.evidence) {
        consumed.add(ev.runId);
      }
    }
  }

  const currentExtracted = extractRunOccurrences(current);
  const dedupedKeys: string[] = [];

  // 1. Integrity REVERT candidates from the current run
  const revertByKey = new Map<string, ExtractedOccurrence[]>();
  for (const occ of currentExtracted.reverts) {
    const key = `revert:${occ.category}`;
    const list = revertByKey.get(key) ?? [];
    list.push(occ);
    revertByKey.set(key, list);
  }

  const activeRevertCategories = new Set<string>();
  const revertCandidates: CorrectionCandidate[] = [];
  for (const [key, occs] of [...revertByKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (priorSettledRevertKeys.has(key)) {
      dedupedKeys.push(key);
      continue;
    }
    const category = occs[0]!.category;
    activeRevertCategories.add(category);
    const runIds = [...new Set(occs.map((o) => o.runId))];
    const prNumbers = [...new Set(occs.map((o) => o.prNumber).filter((n): n is number => n !== undefined))];
    revertCandidates.push({
      key,
      trigger: "integrity_revert",
      category,
      count: occs.length,
      runIds,
      prNumbers,
      evidence: occs.slice(0, MAX_EVIDENCE_PER_CANDIDATE).map(toEvidenceItem),
    });
  }

  // 2. Repeated same-category findings across current run + eligible prior runs
  // Exclude current-run findings already consumed by a sibling run that routed earlier.
  const dedupedCategoryKeys = new Set<string>();
  const unconsumedCurrentCategoryFindings: ExtractedOccurrence[] = [];
  for (const occ of currentExtracted.categoryFindings) {
    const key = `category:${occ.category}`;
    if (consumedRunsByCategoryKey.get(key)?.has(current.runId)) {
      dedupedCategoryKeys.add(key);
      continue;
    }
    unconsumedCurrentCategoryFindings.push(occ);
  }
  for (const key of dedupedCategoryKeys) {
    dedupedKeys.push(key);
  }

  const currentCategoriesPresent = new Set(unconsumedCurrentCategoryFindings.map((o) => o.category));
  const occurrencesByCategory = new Map<string, ExtractedOccurrence[]>();

  for (const prior of priorStates) {
    const extracted = extractRunOccurrences(prior);
    for (const occ of extracted.categoryFindings) {
      if (!currentCategoriesPresent.has(occ.category)) continue;
      const key = `category:${occ.category}`;
      if (consumedRunsByCategoryKey.get(key)?.has(prior.runId)) continue;
      const list = occurrencesByCategory.get(occ.category) ?? [];
      list.push(occ);
      occurrencesByCategory.set(occ.category, list);
    }
  }

  for (const occ of unconsumedCurrentCategoryFindings) {
    const list = occurrencesByCategory.get(occ.category) ?? [];
    list.push(occ);
    occurrencesByCategory.set(occ.category, list);
  }

  const categoryCandidates: CorrectionCandidate[] = [];
  for (const [category, occs] of [...occurrencesByCategory.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (occs.length < threshold) continue;
    // If an integrity_revert candidate for this exact category is already active and every
    // occurrence in this category is solely from those REVERT rulings, do not double-emit.
    if (activeRevertCategories.has(category) && occs.every((o) => o.source === "integrity_revert")) {
      continue;
    }
    const runIds = [...new Set(occs.map((o) => o.runId))];
    const prNumbers = [...new Set(occs.map((o) => o.prNumber).filter((n): n is number => n !== undefined))];
    categoryCandidates.push({
      key: `category:${category}`,
      trigger: "repeated_category",
      category,
      count: occs.length,
      runIds,
      prNumbers,
      evidence: occs.slice(-MAX_EVIDENCE_PER_CANDIDATE).map(toEvidenceItem),
    });
  }

  const sortCandidates = (list: CorrectionCandidate[]): CorrectionCandidate[] =>
    list.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const all = [...sortCandidates(revertCandidates), ...sortCandidates(categoryCandidates)];
  const selected = all.slice(0, maxCandidates);
  const cappedKeys = all.slice(maxCandidates).map((c) => c.key);

  return {
    candidates: selected,
    dedupedKeys: dedupedKeys.sort(),
    cappedKeys,
    scannedPriorRuns: priorStates.length,
  };
}

export const CORRECTION_LOOP_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["results", "summary"],
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "candidate_key",
          "action",
          "scope",
          "rule_id",
          "pr_url",
          "bstack_pr_url",
          "reason",
        ],
        properties: {
          candidate_key: { type: "string", minLength: 1 },
          action: { type: "string", enum: [...CORRECTION_CANDIDATE_ACTIONS] },
          scope: { type: "string", enum: [...CORRECTION_CANDIDATE_SCOPES] },
          rule_id: { type: ["string", "null"] },
          pr_url: { type: ["string", "null"] },
          bstack_pr_url: { type: ["string", "null"] },
          reason: { type: "string", minLength: 1 },
        },
      },
    },
    summary: { type: "string", minLength: 1 },
  },
};

const VALID_ACTIONS = new Set<string>(CORRECTION_CANDIDATE_ACTIONS);
const VALID_SCOPES = new Set<string>(CORRECTION_CANDIDATE_SCOPES);

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Extracts a canonical PR identity (`host/owner/repo/pull/N`) so trailing slashes,
 * subpaths (`/files`, `/commits`), query strings, fragments, and host/repo case
 * cannot disguise the already-merged PR URL.
 */
export function canonicalPrIdentity(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    const host = u.host.toLowerCase();
    const parts = u.pathname.replace(/\/+$/u, "").split("/").filter(Boolean);
    if (parts.length >= 4 && parts[2]?.toLowerCase() === "pull" && /^\d+$/u.test(parts[3]!)) {
      return `${host}/${parts[0]!.toLowerCase()}/${parts[1]!.toLowerCase()}/pull/${parts[3]!}`;
    }
    return `${host}${u.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return undefined;
  }
}

function isSamePullRequestUrl(candidateUrl: string | null, mergedPrUrl: string | undefined): boolean {
  if (!candidateUrl || !mergedPrUrl) return false;
  const candId = canonicalPrIdentity(candidateUrl);
  const mergedId = canonicalPrIdentity(mergedPrUrl);
  if (candId && mergedId) return candId === mergedId;
  return candidateUrl.trim() === mergedPrUrl.trim();
}

export function validateCorrectionLoopOutput(
  raw: unknown,
  expectedKeys: ReadonlyArray<string>,
  mergedPrUrl?: string,
): { readonly ok: true; readonly value: CorrectionLoopOutput } | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ["Correction-loop output must be a JSON object."] };
  }
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!summary) {
    errors.push("summary must be a non-empty string.");
  }
  if (!Array.isArray(raw.results)) {
    errors.push("results must be an array.");
    return { ok: false, errors };
  }

  const expectedSet = new Set(expectedKeys);
  const seenKeys = new Set<string>();
  const results: CorrectionCandidateResult[] = [];

  for (let i = 0; i < raw.results.length; i += 1) {
    const item = raw.results[i];
    if (!isRecord(item)) {
      errors.push(`results[${i}] must be an object.`);
      continue;
    }
    const candidateKey = typeof item.candidate_key === "string" ? item.candidate_key.trim() : "";
    const action = typeof item.action === "string" ? item.action : "";
    const scope = typeof item.scope === "string" ? item.scope : "";
    const reason = typeof item.reason === "string" ? item.reason.trim() : "";
    const ruleId = item.rule_id === null ? null : typeof item.rule_id === "string" ? item.rule_id.trim() || null : undefined;
    const prUrl = item.pr_url === null ? null : typeof item.pr_url === "string" ? item.pr_url.trim() || null : undefined;
    const bstackPrUrl =
      item.bstack_pr_url === null ? null : typeof item.bstack_pr_url === "string" ? item.bstack_pr_url.trim() || null : undefined;

    if (!candidateKey) {
      errors.push(`results[${i}].candidate_key must be non-empty.`);
    } else if (!expectedSet.has(candidateKey)) {
      errors.push(`results[${i}].candidate_key '${candidateKey}' is not in the detected candidate list.`);
    } else if (seenKeys.has(candidateKey)) {
      errors.push(`results[${i}].candidate_key '${candidateKey}' is duplicated.`);
    } else {
      seenKeys.add(candidateKey);
    }

    if (!VALID_ACTIONS.has(action)) {
      errors.push(`results[${i}].action '${action}' must be one of ${CORRECTION_CANDIDATE_ACTIONS.join(", ")}.`);
    }
    if (!VALID_SCOPES.has(scope)) {
      errors.push(`results[${i}].scope '${scope}' must be one of ${CORRECTION_CANDIDATE_SCOPES.join(", ")}.`);
    }
    if (!reason) {
      errors.push(`results[${i}].reason must be non-empty.`);
    }
    if (ruleId === undefined) {
      errors.push(`results[${i}].rule_id must be a string or null.`);
    }
    if (prUrl === undefined || (prUrl !== null && !isHttpUrl(prUrl))) {
      errors.push(`results[${i}].pr_url must be an http(s) URL or null.`);
    }
    if (bstackPrUrl === undefined || (bstackPrUrl !== null && !isHttpUrl(bstackPrUrl))) {
      errors.push(`results[${i}].bstack_pr_url must be an http(s) URL or null.`);
    }
    if (isSamePullRequestUrl(prUrl ?? null, mergedPrUrl) || isSamePullRequestUrl(bstackPrUrl ?? null, mergedPrUrl)) {
      errors.push(`results[${i}] must not reference the already-merged PR (${mergedPrUrl}).`);
    }
    if (action === "pr_opened" && !prUrl && !bstackPrUrl) {
      errors.push(`results[${i}] has action='pr_opened' but both pr_url and bstack_pr_url are null.`);
    }

    if (
      candidateKey &&
      VALID_ACTIONS.has(action) &&
      VALID_SCOPES.has(scope) &&
      reason &&
      ruleId !== undefined &&
      prUrl !== undefined &&
      bstackPrUrl !== undefined
    ) {
      results.push({
        candidate_key: candidateKey,
        action: action as CorrectionCandidateAction,
        scope: scope as CorrectionCandidateScope,
        rule_id: ruleId,
        pr_url: prUrl,
        bstack_pr_url: bstackPrUrl,
        reason,
      });
    }
  }

  for (const expectedKey of expectedKeys) {
    if (!seenKeys.has(expectedKey)) {
      errors.push(`Missing result for candidate_key '${expectedKey}'.`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: { results, summary } };
}

export interface CorrectionLoopPaths {
  readonly skillPath?: string;
  readonly bstackRepoRoot?: string;
}

export function resolveCorrectionLoopPaths(
  repoRoot: string,
  env: Record<string, string | undefined> = process.env,
): CorrectionLoopPaths {
  const home = env.HOME?.trim() || homedir();
  const explicitSkill = env.TSTACK_CORRECTION_LOOP_SKILL?.trim();
  const explicitBstack = env.BSTACK_REPO_ROOT?.trim();

  const bstackCandidates = [
    explicitBstack,
    resolve(repoRoot, "..", "b-stack"),
    join(home, "Code", "b-stack"),
  ].filter((p): p is string => Boolean(p));

  const bstackRepoRoot = bstackCandidates.find((dir) => existsSync(join(dir, "skills", "correction-loop", "SKILL.md")));

  const skillCandidates = [
    explicitSkill,
    bstackRepoRoot ? join(bstackRepoRoot, "skills", "correction-loop", "SKILL.md") : undefined,
    join(home, ".agents", "skills", "correction-loop", "SKILL.md"),
    join(home, ".claude", "skills", "correction-loop", "SKILL.md"),
  ].filter((p): p is string => Boolean(p));

  const skillPath = skillCandidates.find((p) => existsSync(p));
  return {
    ...(skillPath ? { skillPath } : {}),
    ...(bstackRepoRoot ? { bstackRepoRoot } : {}),
  };
}

export interface CorrectionLoopBriefInput {
  readonly runId: string;
  readonly repoRoot: string;
  readonly repoSlug: string;
  readonly mergedPrNumber?: number;
  readonly mergedPrUrl?: string;
  readonly mergeCommitSha?: string;
  readonly candidates: ReadonlyArray<CorrectionCandidate>;
  readonly paths: CorrectionLoopPaths;
}

export function buildCorrectionLoopBrief(input: CorrectionLoopBriefInput): string {
  const lines: string[] = [
    `# Post-Merge Correction Loop Handoff (\`${input.runId}\`)`,
    "",
    "The full-send driver has already merged the feature PR and automatically detected repeated-mistake rule candidate(s) from the run journal(s).",
    "Follow the `correction-loop` skill (`Called from another skill` section) to route each candidate below.",
    "",
    "## Context",
    `- Target repository: \`${input.repoSlug}\` at \`${input.repoRoot}\``,
    ...(input.mergedPrUrl
      ? [`- Merged PR: ${input.mergedPrUrl}${input.mergedPrNumber !== undefined ? ` (#${input.mergedPrNumber})` : ""}`]
      : []),
    ...(input.mergeCommitSha ? [`- Merge commit: \`${input.mergeCommitSha}\``] : []),
    ...(input.paths.skillPath ? [`- \`correction-loop\` skill: \`${input.paths.skillPath}\` (read this file first)`] : []),
    ...(input.paths.bstackRepoRoot ? [`- \`b-stack\` repository: \`${input.paths.bstackRepoRoot}\``] : []),
    "",
    "## Non-Negotiable Rules",
    "1. **Merge NONE of these PRs.** A rule changes future work or every future project, so the owner approves and merges rule PRs.",
    "2. **Never modify or add to the PR that just merged.** Open any project rule PR from a fresh branch on `origin/main` (and any universal `b-stack` rule PR from a fresh worktree on `origin/main`).",
    "3. **Route each candidate first:**",
    "   - One-off preference, no supported correct path exists, or required verification cannot run on this machine -> `action: \"listed_only\"`, open no PR, explain why.",
    "   - Already covered by an existing rule in `b-stack` or this repo -> if the project doesn't enforce it yet, open a project PR (`action: \"pr_opened\"`, `scope: \"project\"`); if already enforced or an open rule PR already exists, return `action: \"already_covered\"`.",
    "   - Project-specific rule -> add a lint, type, or test check in this project repo and open a PR (`action: \"pr_opened\"`, `scope: \"project\"`).",
    "   - Universal rule (or applies to `b-stack` itself) -> add the rule + fail/pass cases in `b-stack`, verify with `python3 scripts/test_rules.py --rule <rule-id>` and `python3 scripts/check_repo.py`, open a `b-stack` PR (and optional project PR if applicable), and return `action: \"pr_opened\"`.",
    "4. Cover **every** `candidate_key` below exactly once via `t3_submit_output`.",
    "",
    "## Detected Candidates",
    "```json",
    JSON.stringify(input.candidates, null, 2),
    "```",
  ];
  return `${lines.join("\n")}\n`;
}
