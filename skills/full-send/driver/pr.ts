import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatDecisionMadeForYou } from "./arbiter.ts";
import { omitUndefined } from "./codec.ts";
import { GitHubAppAuthError, type GitHubAppTokenProvider, type HttpRequestFn } from "./github_app.ts";
import { type GhRunner } from "./issue.ts";
import type { CiCheckItemRecord, ReplayedRunState } from "./journal.ts";
import { FULL_SHA_RE } from "./schemas.ts";
import { type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";

export const OWNER_DECISION_SCOPE_NOTE = "owner decision 2026-12-03: isolation and anti-tamper deferred" as const;
export const DEFAULT_EMPTY_CHECKS_GRACE_MS = 60_000;

export class GitHubApiError extends Error {
  readonly status?: number | null;
  constructor(message: string, status?: number | null) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

export interface RequiredStatusCheck {
  readonly context: string;
  readonly integrationId?: number | null;
}

export interface RepoChecksPolicy {
  readonly requiredChecks: ReadonlyArray<RequiredStatusCheck>;
  readonly requiredPolicyResolved: boolean;
  readonly requiredWorkflowCount?: number;
  readonly actionsEnabled?: boolean;
  readonly activeWorkflowCount?: number;
  readonly diagnostic?: string;
}

export type PullRequestState = "OPEN" | "CLOSED" | "MERGED";
export type MergeMethod = "merge" | "squash" | "rebase";

export interface PullRequestInfo {
  readonly number: number;
  readonly url: string;
  readonly state: PullRequestState;
  readonly headSha: string;
  readonly mergeCommitSha?: string;
  readonly headRefName?: string;
  readonly baseRefName?: string;
  readonly headRepoOwner?: string;
  readonly headRepoName?: string;
  readonly body?: string;
}

export interface GateCheckItem {
  readonly name: string;
  readonly status: "PASS" | "FAIL";
  readonly detail: string;
}

export interface FetchBaseResult {
  readonly attempted: boolean;
  readonly ok: boolean;
  readonly detail: string;
}

function normalizeBaseBranchRef(baseBranch: string): string {
  const trimmed = baseBranch.trim();
  const stripped = trimmed.replace(/^refs\/heads\//u, "").replace(/^origin\//u, "");
  if (!stripped || stripped.startsWith("-") || /\s/u.test(stripped)) {
    throw new Error(`Invalid base branch '${baseBranch}' for git fetch.`);
  }
  return stripped;
}

function hasRemoteTrackingRef(
  repoRoot: string,
  cleanBase: string,
  spawnEnv: Record<string, string | undefined>,
): boolean {
  const refName = `refs/remotes/origin/${cleanBase}`;
  const dotGit = join(repoRoot, ".git");
  try {
    if (statSync(dotGit).isDirectory()) {
      if (existsSync(join(dotGit, refName))) return true;
      const packedPath = join(dotGit, "packed-refs");
      if (!existsSync(packedPath)) return false;
      if (!readFileSync(packedPath, "utf8").includes(refName)) return false;
    }
  } catch {
    // Fall through to `git rev-parse` for worktrees, submodules, or custom git dirs.
  }
  const trackingCheck = Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "--verify", "--quiet", refName], {
    stdout: "pipe",
    stderr: "pipe",
    env: spawnEnv,
  });
  return trackingCheck.exitCode === 0;
}

/**
 * Fetches `origin/<baseBranch>` into the local checkout's object store and remote-tracking ref
 * so `scripts/gate` can resolve GitHub's live `baseRefOid` even after other PRs merge into base.
 * Skips cleanly when the repo has no `origin` remote or (unless `force` is set) when no
 * `refs/remotes/origin/<baseBranch>` tracking ref exists yet (e.g. local-only synthetic repos).
 */
export function fetchOriginBaseBranch(
  repoRoot: string,
  baseBranch: string,
  env?: Record<string, string | undefined>,
  opts?: { readonly force?: boolean },
): FetchBaseResult {
  const cleanBase = normalizeBaseBranchRef(baseBranch);
  const spawnEnv = env ? { ...process.env, ...env } : process.env;
  if (!opts?.force && !hasRemoteTrackingRef(repoRoot, cleanBase, spawnEnv)) {
    return { attempted: false, ok: true, detail: `no origin/${cleanBase} tracking ref configured` };
  }
  const remoteCheck = Bun.spawnSync(["git", "-C", repoRoot, "remote", "get-url", "origin"], {
    stdout: "pipe",
    stderr: "pipe",
    env: spawnEnv,
  });
  if (remoteCheck.exitCode !== 0) {
    return { attempted: false, ok: true, detail: "no origin remote configured" };
  }

  let lastDetail = "";
  const refspec = `+refs/heads/${cleanBase}:refs/remotes/origin/${cleanBase}`;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const proc = Bun.spawnSync(["git", "-C", repoRoot, "fetch", "--no-tags", "origin", refspec], {
      stdout: "pipe",
      stderr: "pipe",
      env: spawnEnv,
    });
    if (proc.exitCode === 0) {
      return { attempted: true, ok: true, detail: `fetched origin/${cleanBase}` };
    }
    lastDetail = (proc.stderr.toString("utf8") || proc.stdout.toString("utf8")).trim() || `exit ${proc.exitCode}`;
  }
  return { attempted: true, ok: false, detail: `git fetch origin ${cleanBase} failed: ${lastDetail}` };
}

/**
 * Resolves `git merge-base <headSha> origin/<baseBranch>` when available locally, falling back to
 * `fallbackBaseSha`. After a builder merges updated `origin/<baseBranch>` into the feature branch,
 * this matches the exact PR merge-base `scripts/gate`'s `pr_scope_base` computes.
 */
export function resolveEffectiveDiffBase(
  repoRoot: string,
  baseBranch: string,
  headSha: string,
  fallbackBaseSha: string,
  env?: Record<string, string | undefined>,
): string {
  const cleanBase = baseBranch.trim().replace(/^refs\/heads\//u, "").replace(/^origin\//u, "");
  if (!cleanBase || cleanBase.startsWith("-") || !FULL_SHA_RE.test(headSha)) {
    return fallbackBaseSha;
  }
  const spawnEnv = env ? { ...process.env, ...env } : process.env;
  if (!hasRemoteTrackingRef(repoRoot, cleanBase, spawnEnv)) {
    return fallbackBaseSha;
  }
  const proc = Bun.spawnSync(
    ["git", "-C", repoRoot, "merge-base", headSha, `refs/remotes/origin/${cleanBase}`],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: spawnEnv,
    },
  );
  if (proc.exitCode === 0) {
    const mb = proc.stdout.toString("utf8").trim();
    if (FULL_SHA_RE.test(mb)) {
      return mb;
    }
  }
  return fallbackBaseSha;
}

export class MergeOwnerActionError extends Error {
  readonly stopReason: string;
  readonly question: string;
  readonly prNumber: number;
  readonly prUrl?: string;
  readonly failedChecks?: ReadonlyArray<GateCheckItem>;

  constructor(params: {
    readonly stopReason: string;
    readonly question: string;
    readonly prNumber: number;
    readonly prUrl?: string;
    readonly failedChecks?: ReadonlyArray<GateCheckItem>;
  }) {
    super(params.question);
    this.name = "MergeOwnerActionError";
    this.stopReason = params.stopReason;
    this.question = params.question;
    this.prNumber = params.prNumber;
    this.prUrl = params.prUrl;
    this.failedChecks = params.failedChecks;
  }

  [TO_STOP_OUTCOME](): StopOutcome {
    return {
      stage: "merge", stopReason: this.stopReason, question: this.question,
      extra: omitUndefined({ prNumber: this.prNumber, prUrl: this.prUrl || undefined, failedChecks: this.failedChecks?.length ? this.failedChecks : undefined }),
    };
  }
}

export class MergeBaseFetchRequiredError extends Error {
  readonly prNumber: number;
  readonly detail: string;
  readonly failedChecks: ReadonlyArray<GateCheckItem>;
  readonly prUrl?: string;

  constructor(
    prNumber: number,
    detail: string,
    failedChecks: ReadonlyArray<GateCheckItem> = [],
    prUrl?: string,
  ) {
    super(`gate check refused PR #${prNumber} because PR base commit must be fetched: ${detail}`);
    this.name = "MergeBaseFetchRequiredError";
    this.prNumber = prNumber;
    this.detail = detail;
    this.failedChecks = failedChecks;
    this.prUrl = prUrl;
  }
}

export class MergeBaseUpdateRequiredError extends Error {
  readonly prNumber: number;
  readonly mergeState: "BEHIND" | "DIRTY";
  readonly detail: string;
  readonly failedChecks: ReadonlyArray<GateCheckItem>;
  readonly prUrl?: string;

  constructor(
    prNumber: number,
    mergeState: "BEHIND" | "DIRTY",
    detail: string,
    failedChecks: ReadonlyArray<GateCheckItem> = [],
    prUrl?: string,
  ) {
    super(`gate check refused PR #${prNumber} because mergeStateStatus is ${mergeState}: ${detail}`);
    this.name = "MergeBaseUpdateRequiredError";
    this.prNumber = prNumber;
    this.mergeState = mergeState;
    this.detail = detail;
    this.failedChecks = failedChecks;
    this.prUrl = prUrl;
  }
}

export class MergeChecksNotReadyError extends Error {
  readonly prNumber: number;
  readonly detail: string;
  readonly checksLine: string;
  readonly isDefinitiveFailure: boolean;
  readonly failedChecks?: ReadonlyArray<GateCheckItem>;
  readonly prUrl?: string;

  constructor(
    prNumber: number,
    detail: string,
    failedChecks?: ReadonlyArray<GateCheckItem>,
    prUrl?: string,
  ) {
    const checksLine =
      detail
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.startsWith("FAIL checks:")) ?? detail;
    super(`gate merge refused PR #${prNumber} because CI checks are not ready: ${checksLine}`);
    this.name = "MergeChecksNotReadyError";
    this.prNumber = prNumber;
    this.detail = detail;
    this.checksLine = checksLine;
    this.isDefinitiveFailure = /\bfailing:|required but skipped:/u.test(checksLine);
    this.failedChecks = failedChecks;
    this.prUrl = prUrl;
  }

  [TO_STOP_OUTCOME](_stage: unknown, runId: string): StopOutcome {
    return {
      stage: "merge", stopReason: "merge_checks_not_ready",
      question: `PR #${this.prNumber}${this.prUrl ? ` (${this.prUrl})` : ""} cannot merge because CI checks are not ready: ${this.checksLine}. Resume with \`fullsend resume ${runId}\` once CI is ready or to fix the failing checks.`,
      extra: omitUndefined({
        prNumber: this.prNumber, prUrl: this.prUrl || undefined, error: this.message, errorName: this.name,
        checksLine: this.checksLine, failedChecks: this.failedChecks?.length ? this.failedChecks : undefined,
      }),
    };
  }
}

export class MergePrecheckRefusedError extends Error {
  readonly prNumber: number;
  readonly detail: string;
  readonly failedChecks?: ReadonlyArray<GateCheckItem>;
  readonly prUrl?: string;

  constructor(
    prNumber: number,
    detail: string,
    failedChecks?: ReadonlyArray<GateCheckItem>,
    prUrl?: string,
  ) {
    super(`gate merge refused PR #${prNumber} before invoking GitHub merge: ${detail}`);
    this.name = "MergePrecheckRefusedError";
    this.prNumber = prNumber;
    this.detail = detail;
    this.failedChecks = failedChecks;
    this.prUrl = prUrl;
  }

  [TO_STOP_OUTCOME](_stage: unknown, runId: string): StopOutcome {
    return {
      stage: "merge", stopReason: "merge_precheck_refused",
      question: `PR #${this.prNumber}${this.prUrl ? ` (${this.prUrl})` : ""} was refused by \`gate merge\` (${this.detail}). Resolve the failing gate check(s), then run \`fullsend resume ${runId}\`.`,
      extra: omitUndefined({
        prNumber: this.prNumber, prUrl: this.prUrl || undefined, error: this.message, errorName: this.name,
        failedChecks: this.failedChecks?.length ? this.failedChecks : undefined,
      }),
    };
  }
}

export function parseGateCheckJson(stdout: string): ReadonlyArray<GateCheckItem> | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const checks = (parsed as { checks?: unknown }).checks;
  if (!Array.isArray(checks)) return undefined;
  const out: GateCheckItem[] = [];
  for (const item of checks) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.name === "string" &&
      (obj.status === "PASS" || obj.status === "FAIL") &&
      typeof obj.detail === "string"
    ) {
      out.push({ name: obj.name, status: obj.status, detail: obj.detail });
    }
  }
  return out.length > 0 ? out : undefined;
}

export function parseGateCheckText(output: string): ReadonlyArray<GateCheckItem> {
  const out: GateCheckItem[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    const match = /^(PASS|FAIL)\s+([a-z0-9_]+):\s*(.*)$/u.exec(rawLine.trim());
    if (match) {
      out.push({
        status: match[1] as "PASS" | "FAIL",
        name: match[2]!,
        detail: match[3]!.trim(),
      });
    }
  }
  return out;
}

function formatFailedGateChecks(failed: ReadonlyArray<GateCheckItem>, fallback: string): string {
  if (failed.length === 0) return fallback.trim() || "gate refused merge";
  return failed.map((c) => `${c.name}: ${c.detail}`).join("; ");
}

/**
 * Single classification rule for every `gate merge` / `gate check --json` refusal.
 * Routes strictly by structured check `name` so no gate refusal ever escapes to
 * `unclassified_stage_error`.
 */
export function classifyGateRefusal(params: {
  readonly checks: ReadonlyArray<GateCheckItem>;
  readonly rawDetail: string;
  readonly prNumber: number;
  readonly prUrl?: string;
  readonly method: MergeMethod;
}): Error {
  const { checks, rawDetail, prNumber, prUrl, method } = params;
  const failed = checks.filter((c) => c.status === "FAIL");
  const summary = formatFailedGateChecks(failed, rawDetail);
  const prLabel = prUrl ? `PR #${prNumber} (${prUrl})` : `PR #${prNumber}`;
  const byName = new Map(failed.map((c) => [c.name, c]));

  // 1. Missing PR base commit locally on sweep / integrity / review -> fetch base and retry once.
  const fetchCheck = (["sweep", "integrity", "review"] as const)
    .map((name) => byName.get(name))
    .find((c) => c !== undefined && c.detail.includes("fetch the PR base"));
  if (fetchCheck) {
    return new MergeBaseFetchRequiredError(prNumber, summary, failed, prUrl);
  }

  // 2. Owner-blocking PR state: requested changes first (GitHub also sets reviewDecision=CHANGES_REQUESTED
  // on merge_state), then missing approval, then unresolved review threads.
  const reviewsFail = byName.get("reviews");
  if (reviewsFail) {
    return new MergeOwnerActionError({
      stopReason: "merge_blocked_reviews",
      prNumber,
      prUrl,
      failedChecks: failed,
      question:
        `${prLabel} cannot merge because GitHub reviews request changes (${reviewsFail.detail}). ` +
        `Resolve or dismiss the requested changes on GitHub, then run \`fullsend resume <run-id>\`.`,
    });
  }

  const mergeState = byName.get("merge_state");
  if (mergeState && mergeState.detail.includes("a required approval is missing")) {
    return new MergeOwnerActionError({
      stopReason: "approval_required",
      prNumber,
      prUrl,
      failedChecks: failed,
      question:
        `${prLabel} is blocked on a required GitHub approval before \`gate merge\` can proceed (${mergeState.detail}). ` +
        `Approve the PR on GitHub, then run \`fullsend resume <run-id>\`.`,
    });
  }

  const threadsFail = byName.get("threads");
  if (threadsFail) {
    return new MergeOwnerActionError({
      stopReason: "merge_unresolved_threads",
      prNumber,
      prUrl,
      failedChecks: failed,
      question:
        `${prLabel} cannot merge because review threads are unresolved (${threadsFail.detail}). ` +
        `Resolve the open review thread(s) on GitHub, then run \`fullsend resume <run-id>\`.`,
    });
  }

  // 3. Base drift / merge conflict -> hand off to builder to merge base and re-verify/re-review.
  if (mergeState) {
    const stateMatch = /^mergeStateStatus\s+(BEHIND|DIRTY)\b/u.exec(mergeState.detail);
    if (stateMatch) {
      return new MergeBaseUpdateRequiredError(
        prNumber,
        stateMatch[1] as "BEHIND" | "DIRTY",
        summary,
        failed,
        prUrl,
      );
    }
  }

  // 4. CI checks not ready or failing -> route back through CI wait / failure stop.
  const checksFail = byName.get("checks");
  if (checksFail) {
    return new MergeChecksNotReadyError(prNumber, `FAIL checks: ${checksFail.detail}`, failed, prUrl);
  }

  // 5. Disallowed merge method when `gate check` passed and `gh pr merge` rejected `--method`.
  if (
    failed.length === 0 &&
    /merge commits? (?:are|is) not allowed|squash merges? (?:are|is) not allowed|rebase merges? (?:are|is) not allowed|method is not allowed|not allowed on this repository/iu.test(
      rawDetail,
    )
  ) {
    return new MergeOwnerActionError({
      stopReason: "merge_method_not_allowed",
      prNumber,
      prUrl,
      failedChecks: failed,
      question:
        `${prLabel} cannot merge with \`--method ${method}\` because the repository disallows that merge method (${rawDetail.trim()}). ` +
        `Enable the merge method in repository settings or merge manually, then run \`fullsend resume <run-id>\`.`,
    });
  }

  // 6. General fallback: every remaining gate/merge refusal becomes a named owner-action stop.
  return new MergeOwnerActionError({
    stopReason: "merge_precheck_refused",
    prNumber,
    prUrl,
    failedChecks: failed,
    question:
      `${prLabel} was refused by \`gate merge\` (${summary}). ` +
      `Resolve the failing gate check(s), then run \`fullsend resume <run-id>\`.`,
  });
}

export const PR_READY_MERGE_STATES = new Set(["CLEAN", "UNSTABLE", "HAS_HOOKS"]);

export interface PrChecksSnapshot {
  readonly headSha: string;
  readonly state: "pending" | "green" | "failed";
  readonly checks: ReadonlyArray<CiCheckItemRecord>;
  readonly failingChecks: ReadonlyArray<string>;
  readonly missingRequiredChecks?: ReadonlyArray<string>;
  readonly headObserved?: boolean;
  readonly mergeStateStatus?: string;
  readonly mergeable?: string;
  readonly reviewDecision?: string;
  readonly summary: string;
}

export function isPrMergeStateReady(
  snap: PrChecksSnapshot,
  opts: {
    readonly locked: boolean;
    readonly requiredPolicyResolved?: boolean;
    readonly requiredWorkflowCount?: number;
  },
): boolean {
  if (snap.mergeStateStatus !== undefined && PR_READY_MERGE_STATES.has(snap.mergeStateStatus)) {
    return true;
  }
  if (!opts.locked) {
    return false;
  }
  if (snap.mergeStateStatus !== "BLOCKED") {
    return false;
  }
  if (opts.requiredPolicyResolved !== true) {
    return false;
  }
  if (opts.requiredWorkflowCount !== 0) {
    return false;
  }
  if (snap.mergeable !== "MERGEABLE") {
    return false;
  }
  if (snap.reviewDecision === "REVIEW_REQUIRED" || snap.reviewDecision === "CHANGES_REQUESTED") {
    return false;
  }
  return snap.state === "green";
}

export interface PrClient {
  findExistingPr(query: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly runId: string;
  }): Promise<PullRequestInfo | null>;
  listOpenPrsForBranch?(query: {
    readonly repo: string;
    readonly branch: string;
  }): Promise<ReadonlyArray<PullRequestInfo>>;
  createPr(input: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequestInfo>;
  updatePr(input: {
    readonly repo: string;
    readonly number: number;
    readonly title?: string;
    readonly body: string;
  }): Promise<PullRequestInfo>;
  getPr(query: { readonly repo: string; readonly number: number }): Promise<PullRequestInfo>;
  getCheckRuns(query: {
    readonly repo: string;
    readonly number: number;
    readonly headSha: string;
    readonly requiredChecks?: ReadonlyArray<RequiredStatusCheck>;
  }): Promise<PrChecksSnapshot>;
  getChecksPolicy?(query: {
    readonly repo: string;
    readonly baseBranch: string;
    readonly headSha: string;
  }): Promise<RepoChecksPolicy>;
}

export interface MergePrInput {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseBranch?: string;
  readonly method?: MergeMethod;
  readonly repoRoot: string;
  readonly priorMergeDispatched?: boolean;
  readonly onBeforeGateInvoke?: () => Promise<void> | void;
}

export interface MergePrResult {
  readonly merged: boolean;
  readonly mergeCommitSha: string;
  readonly method: MergeMethod | "external";
  readonly alreadyMerged: boolean;
  readonly externalMerge?: boolean;
}

export interface MergeRunner {
  mergePr(input: MergePrInput): Promise<MergePrResult>;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandExec = (cmd: ReadonlyArray<string>, cwd: string) => Promise<CommandResult> | CommandResult;

const PENDING_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"]);
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILING_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
  "ERROR",
]);

export function runIdPrMarker(runId: string): string {
  return `<!-- fullsend-run-id: ${runId} -->`;
}

function splitRepoSlug(repo: string): { readonly owner: string; readonly name: string } {
  const parts = repo.trim().split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository slug '${repo}' (expected 'owner/name').`);
  }
  return { owner: parts[0], name: parts[1] };
}

function defaultGhRunner(ghBin: string): GhRunner {
  return (args, stdin) => {
    const proc = Bun.spawnSync([ghBin, ...args], {
      stdin: stdin ? Buffer.from(stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString("utf8"),
      stderr: proc.stderr.toString("utf8"),
    };
  };
}

function defaultCommandExec(cmd: ReadonlyArray<string>, cwd: string): CommandResult {
  const proc = Bun.spawnSync([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function parsePrNumberFromUrl(url: string): number {
  const match = url.trim().match(/\/pull\/(\d+)(?:[/?#]|$)/u);
  if (!match) throw new Error(`Could not parse PR number from URL '${url}'.`);
  return Number.parseInt(match[1]!, 10);
}

interface ParsedPrDetails extends PullRequestInfo {
  readonly headRefName?: string;
  readonly baseRefName?: string;
  readonly headRepoOwner?: string;
  readonly headRepoName?: string;
  readonly body?: string;
}

function parsePullRequestJson(raw: unknown): ParsedPrDetails {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("gh pr view/list returned non-object PR payload.");
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.number !== "number" ||
    typeof obj.url !== "string" ||
    (obj.state !== "OPEN" && obj.state !== "CLOSED" && obj.state !== "MERGED") ||
    typeof obj.headRefOid !== "string"
  ) {
    throw new Error(`gh PR payload missing required fields: ${JSON.stringify(raw).slice(0, 200)}`);
  }
  const mergeObj =
    typeof obj.mergeCommit === "object" && obj.mergeCommit !== null && !Array.isArray(obj.mergeCommit)
      ? (obj.mergeCommit as Record<string, unknown>)
      : undefined;
  const mergeCommitSha =
    typeof mergeObj?.oid === "string" && FULL_SHA_RE.test(mergeObj.oid) ? mergeObj.oid : undefined;
  const headRepoObj =
    typeof obj.headRepository === "object" && obj.headRepository !== null && !Array.isArray(obj.headRepository)
      ? (obj.headRepository as Record<string, unknown>)
      : undefined;
  const headRepoOwnerObj =
    typeof obj.headRepositoryOwner === "object" &&
    obj.headRepositoryOwner !== null &&
    !Array.isArray(obj.headRepositoryOwner)
      ? (obj.headRepositoryOwner as Record<string, unknown>)
      : undefined;

  return {
    number: obj.number,
    url: obj.url,
    state: obj.state,
    headSha: obj.headRefOid,
    ...(mergeCommitSha ? { mergeCommitSha } : {}),
    ...(typeof obj.headRefName === "string" ? { headRefName: obj.headRefName } : {}),
    ...(typeof obj.baseRefName === "string" ? { baseRefName: obj.baseRefName } : {}),
    ...(typeof headRepoOwnerObj?.login === "string" ? { headRepoOwner: headRepoOwnerObj.login } : {}),
    ...(typeof headRepoObj?.name === "string" ? { headRepoName: headRepoObj.name } : {}),
    ...(typeof obj.body === "string" ? { body: obj.body } : {}),
  };
}

function extractItemAppId(item: Record<string, unknown>): number | null {
  if (typeof item.integrationId === "number" && Number.isInteger(item.integrationId)) return item.integrationId;
  if (typeof item.appId === "number" && Number.isInteger(item.appId)) return item.appId;
  if (typeof item.app === "object" && item.app !== null && !Array.isArray(item.app)) {
    const app = item.app as Record<string, unknown>;
    if (typeof app.id === "number" && Number.isInteger(app.id)) return app.id;
    if (typeof app.databaseId === "number" && Number.isInteger(app.databaseId)) return app.databaseId;
  }
  if (typeof item.checkSuite === "object" && item.checkSuite !== null && !Array.isArray(item.checkSuite)) {
    const cs = item.checkSuite as Record<string, unknown>;
    if (typeof cs.app === "object" && cs.app !== null && !Array.isArray(cs.app)) {
      const app = cs.app as Record<string, unknown>;
      if (typeof app.databaseId === "number" && Number.isInteger(app.databaseId)) return app.databaseId;
      if (typeof app.id === "number" && Number.isInteger(app.id)) return app.id;
    }
  }
  return null;
}

export interface EvaluatedCheckRunWithApp {
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string | null;
  readonly appId: number | null;
  readonly isRequired?: boolean;
  readonly kind?: "check_run" | "status_context";
}

export function evaluateStatusCheckRollup(
  rollupRaw: unknown,
  expectedHeadSha: string,
  observedHeadSha?: string,
  opts?: {
    readonly requiredChecks?: ReadonlyArray<RequiredStatusCheck>;
    readonly checkRunsWithApp?: ReadonlyArray<EvaluatedCheckRunWithApp>;
    readonly mergeStateStatus?: string;
  },
): PrChecksSnapshot {
  const mergeStateStatus =
    typeof opts?.mergeStateStatus === "string" && opts.mergeStateStatus.trim()
      ? opts.mergeStateStatus.trim().toUpperCase()
      : undefined;
  if (!observedHeadSha || !FULL_SHA_RE.test(observedHeadSha)) {
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks: [],
      failingChecks: [],
      headObserved: false,
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      summary: `Waiting for PR headRefOid to report expected commit ${expectedHeadSha.slice(0, 12)}.`,
    };
  }
  if (observedHeadSha !== expectedHeadSha) {
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks: [],
      failingChecks: [],
      headObserved: false,
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      summary: `Waiting for PR head to advance from ${observedHeadSha.slice(0, 12)} to ${expectedHeadSha.slice(0, 12)}.`,
    };
  }
  if (!Array.isArray(rollupRaw)) {
    throw new Error("gh pr view returned malformed non-array statusCheckRollup.");
  }
  const checks: CiCheckItemRecord[] = [];
  const checkEntries: Array<{
    readonly name: string;
    readonly status: string;
    readonly conclusion?: string | null;
    readonly appId: number | null;
    readonly isRequired?: boolean;
    readonly kind: "check_run" | "status_context";
  }> = [];
  const failingChecks: string[] = [];
  let hasPending = false;

  for (const raw of rollupRaw) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("gh pr view statusCheckRollup contains a non-object entry.");
    }
    const item = raw as Record<string, unknown>;
    const kind: "check_run" | "status_context" =
      item.__typename === "StatusContext" || (typeof item.context === "string" && typeof item.name !== "string")
        ? "status_context"
        : "check_run";
    const name =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item.context === "string" && item.context.trim()
          ? item.context.trim()
          : "unnamed-check";
    const rawStatus =
      typeof item.status === "string"
        ? item.status.toUpperCase()
        : typeof item.state === "string"
          ? item.state.toUpperCase()
          : "PENDING";
    const rawConclusion =
      typeof item.conclusion === "string" && item.conclusion.trim()
        ? item.conclusion.toUpperCase()
        : item.conclusion === null
          ? null
          : undefined;
    const url =
      typeof item.detailsUrl === "string"
        ? item.detailsUrl
        : typeof item.targetUrl === "string"
          ? item.targetUrl
          : undefined;
    const appId = extractItemAppId(item);
    const isRequired = typeof item.isRequired === "boolean" ? item.isRequired : undefined;

    checks.push({
      name,
      status: rawStatus,
      ...(rawConclusion !== undefined ? { conclusion: rawConclusion } : {}),
      ...(url ? { url } : {}),
    });
    checkEntries.push({
      name,
      status: rawStatus,
      ...(rawConclusion !== undefined ? { conclusion: rawConclusion } : {}),
      appId,
      ...(isRequired !== undefined ? { isRequired } : {}),
      kind,
    });

    if (PENDING_STATUSES.has(rawStatus)) {
      hasPending = true;
    } else if (rawStatus === "COMPLETED") {
      if (!rawConclusion || PENDING_STATUSES.has(rawConclusion)) {
        hasPending = true;
      } else if (FAILING_CONCLUSIONS.has(rawConclusion)) {
        failingChecks.push(`${name} (${rawConclusion})`);
      } else if (!PASSING_CONCLUSIONS.has(rawConclusion)) {
        failingChecks.push(`${name} (${rawConclusion})`);
      }
    } else if (FAILING_CONCLUSIONS.has(rawStatus)) {
      failingChecks.push(`${name} (${rawStatus})`);
    } else if (!PASSING_CONCLUSIONS.has(rawStatus)) {
      hasPending = true;
    }
  }

  const requiredChecks = opts?.requiredChecks ?? [];
  const missingRequiredChecks: string[] = [];
  const normalizedAppRuns = (opts?.checkRunsWithApp ?? []).map((r) => ({
    name: r.name.trim(),
    status: r.status.toUpperCase(),
    conclusion:
      typeof r.conclusion === "string" && r.conclusion.trim() ? r.conclusion.toUpperCase() : r.conclusion ?? null,
    appId: r.appId,
    isRequired: r.isRequired,
    kind: r.kind ?? "check_run",
  }));
  const allEntries = [...checkEntries, ...normalizedAppRuns];
  const consumedStatusContextIndices = new Set<number>();

  const reqKeysByContext = new Map<string, Set<string>>();
  for (const req of requiredChecks) {
    const ctx = req.context.trim();
    if (!ctx) continue;
    const key =
      typeof req.integrationId === "number" && Number.isInteger(req.integrationId)
        ? String(req.integrationId)
        : "*";
    let set = reqKeysByContext.get(ctx);
    if (!set) {
      set = new Set<string>();
      reqKeysByContext.set(ctx, set);
    }
    set.add(key);
  }
  const prMergeStateReady =
    mergeStateStatus !== undefined && PR_READY_MERGE_STATES.has(mergeStateStatus);

  // Match exact-appId and unpinned requirements first so app-pinned StatusContext fallback
  // consumes each distinct StatusContext entry at most once. When >1 distinct source rules
  // require the same context name (e.g., two apps, or an app rule plus an unpinned rule),
  // StatusContext.isRequired cannot distinguish which rule it satisfied, so only allow the
  // StatusContext fallback if GitHub's PR mergeStateStatus confirms readiness.
  const orderedRequired = [
    ...requiredChecks.filter((r) => typeof r.integrationId === "number" && Number.isInteger(r.integrationId)),
    ...requiredChecks.filter((r) => typeof r.integrationId !== "number" || !Number.isInteger(r.integrationId)),
  ];

  for (const req of orderedRequired) {
    const context = req.context.trim();
    if (!context) continue;
    const requiresApp = typeof req.integrationId === "number" && Number.isInteger(req.integrationId);
    const label = requiresApp ? `${context} (app ${req.integrationId})` : context;
    let matchingEntries: Array<(typeof allEntries)[number]>;
    if (!requiresApp) {
      matchingEntries = allEntries.filter((c) => c.name === context);
    } else {
      const exactAppMatches = allEntries.filter((c) => c.name === context && c.appId === req.integrationId);
      if (exactAppMatches.length > 0) {
        matchingEntries = exactAppMatches;
      } else if ((reqKeysByContext.get(context)?.size ?? 0) === 1 || prMergeStateReady) {
        const idx = allEntries.findIndex(
          (c, i) =>
            !consumedStatusContextIndices.has(i) &&
            c.name === context &&
            c.kind === "status_context" &&
            c.isRequired === true,
        );
        if (idx >= 0) {
          consumedStatusContextIndices.add(idx);
          matchingEntries = [allEntries[idx]!];
        } else {
          matchingEntries = [];
        }
      } else {
        matchingEntries = [];
      }
    }

    if (matchingEntries.length === 0) {
      missingRequiredChecks.push(label);
      continue;
    }

    const anyPending = matchingEntries.some(
      (c) =>
        PENDING_STATUSES.has(c.status) ||
        (c.status === "COMPLETED" && (!c.conclusion || PENDING_STATUSES.has(c.conclusion))),
    );
    const anyFailing = matchingEntries.some(
      (c) =>
        FAILING_CONCLUSIONS.has(c.status) ||
        (c.status === "COMPLETED" &&
          c.conclusion !== null &&
          c.conclusion !== undefined &&
          (FAILING_CONCLUSIONS.has(c.conclusion) || !PASSING_CONCLUSIONS.has(c.conclusion))),
    );
    if (anyPending) {
      hasPending = true;
    } else if (anyFailing) {
      const failMsg = `${label} (REQUIRED_FAILED)`;
      if (!failingChecks.some((f) => f.startsWith(`${context} (`))) {
        failingChecks.push(failMsg);
      }
    }
  }

  if (checks.length === 0) {
    if (hasPending) {
      const missingSuffix =
        missingRequiredChecks.length > 0
          ? `; waiting for required check(s): ${missingRequiredChecks.join(", ")}`
          : "";
      return {
        headSha: expectedHeadSha,
        state: "pending",
        checks: [],
        failingChecks,
        ...(missingRequiredChecks.length > 0 ? { missingRequiredChecks } : {}),
        headObserved: true,
        ...(mergeStateStatus ? { mergeStateStatus } : {}),
        summary: `Required check(s) pending completion on ${expectedHeadSha.slice(0, 12)}${missingSuffix}.`,
      };
    }
    if (failingChecks.length > 0) {
      return {
        headSha: expectedHeadSha,
        state: "failed",
        checks: [],
        failingChecks,
        ...(missingRequiredChecks.length > 0 ? { missingRequiredChecks } : {}),
        headObserved: true,
        ...(mergeStateStatus ? { mergeStateStatus } : {}),
        summary: `${failingChecks.length} required check(s) failed: ${failingChecks.join(", ")}`,
      };
    }
    if (missingRequiredChecks.length > 0) {
      return {
        headSha: expectedHeadSha,
        state: "pending",
        checks: [],
        failingChecks: [],
        missingRequiredChecks,
        headObserved: true,
        ...(mergeStateStatus ? { mergeStateStatus } : {}),
        summary: `Waiting for required status check(s) on ${expectedHeadSha.slice(0, 12)}: ${missingRequiredChecks.join(", ")}.`,
      };
    }
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks: [],
      failingChecks: [],
      headObserved: true,
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      summary: `Waiting for status checks to register on ${expectedHeadSha.slice(0, 12)}.`,
    };
  }
  if (hasPending) {
    const missingSuffix =
      missingRequiredChecks.length > 0
        ? `; waiting for required check(s): ${missingRequiredChecks.join(", ")}`
        : "";
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks,
      failingChecks,
      ...(missingRequiredChecks.length > 0 ? { missingRequiredChecks } : {}),
      headObserved: true,
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      summary: `${checks.length} check(s), pending completion${missingSuffix}.`,
    };
  }
  if (failingChecks.length > 0) {
    return {
      headSha: expectedHeadSha,
      state: "failed",
      checks,
      failingChecks,
      ...(missingRequiredChecks.length > 0 ? { missingRequiredChecks } : {}),
      headObserved: true,
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      summary: `${failingChecks.length}/${checks.length} check(s) failed: ${failingChecks.join(", ")}`,
    };
  }
  if (missingRequiredChecks.length > 0) {
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks,
      failingChecks: [],
      missingRequiredChecks,
      headObserved: true,
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      summary: `${checks.length} check(s), pending completion; waiting for required check(s): ${missingRequiredChecks.join(", ")}.`,
    };
  }
  return {
    headSha: expectedHeadSha,
    state: "green",
    checks,
    failingChecks: [],
    headObserved: true,
    ...(mergeStateStatus ? { mergeStateStatus } : {}),
    summary: `All ${checks.length} check(s) green.`,
  };
}

const PR_IDENTITY_JSON_FIELDS =
  "number,url,state,headRefOid,headRefName,baseRefName,headRepository,headRepositoryOwner,body,mergeCommit";

/**
 * Verifies that a pull request matches the exact origin repository, head branch,
 * target base branch, and durable `fullsend-run-id` marker.
 * Rejects incomplete metadata (never treats missing fields as matching).
 */
export function prMatchesIdentity(
  pr: PullRequestInfo,
  expected: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly runId: string;
  },
): boolean {
  const { owner, name } = splitRepoSlug(expected.repo);
  const marker = runIdPrMarker(expected.runId);
  if (pr.headRefName !== expected.branch) return false;
  if (pr.baseRefName !== expected.baseBranch) return false;
  if (!pr.headRepoOwner || pr.headRepoOwner.toLowerCase() !== owner.toLowerCase()) return false;
  if (!pr.headRepoName || pr.headRepoName.toLowerCase() !== name.toLowerCase()) return false;
  if (!pr.body || !pr.body.includes(marker)) return false;
  return true;
}

export function assertPullRequestIdentity(
  pr: PullRequestInfo,
  expected: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly runId: string;
  },
  context: string,
): void {
  const { owner, name } = splitRepoSlug(expected.repo);
  const marker = runIdPrMarker(expected.runId);
  const failures: string[] = [];
  if (pr.headRefName !== expected.branch) {
    failures.push(`headRefName='${pr.headRefName ?? "<missing>"}' != '${expected.branch}'`);
  }
  if (pr.baseRefName !== expected.baseBranch) {
    failures.push(`baseRefName='${pr.baseRefName ?? "<missing>"}' != '${expected.baseBranch}'`);
  }
  if (!pr.headRepoOwner || pr.headRepoOwner.toLowerCase() !== owner.toLowerCase()) {
    failures.push(`headRepoOwner='${pr.headRepoOwner ?? "<missing>"}' != '${owner}'`);
  }
  if (!pr.headRepoName || pr.headRepoName.toLowerCase() !== name.toLowerCase()) {
    failures.push(`headRepoName='${pr.headRepoName ?? "<missing>"}' != '${name}'`);
  }
  if (!pr.body || !pr.body.includes(marker)) {
    failures.push(`body missing run marker '${marker}'`);
  }
  if (failures.length > 0) {
    throw new Error(
      `${context}: PR #${pr.number} (${pr.url}) failed identity verification (${failures.join("; ")}).`,
    );
  }
}

interface ParsedGhApiResponse {
  readonly status: number | null;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: unknown;
  readonly bodyText: string;
}

const DEFINITIVE_NO_PROTECTION_MESSAGES = new Set([
  "branch not protected",
  "required status checks not enabled",
]);

function throwIfTransientGitHubError(
  label: string,
  raw: { readonly exitCode: number; readonly stderr: string },
  parsed: ParsedGhApiResponse,
): void {
  const bodyMsg =
    typeof parsed.body === "object" &&
    parsed.body !== null &&
    !Array.isArray(parsed.body) &&
    typeof (parsed.body as Record<string, unknown>).message === "string"
      ? ((parsed.body as Record<string, unknown>).message as string)
      : "";
  const hasGqlErrors =
    typeof parsed.body === "object" &&
    parsed.body !== null &&
    !Array.isArray(parsed.body) &&
    Array.isArray((parsed.body as Record<string, unknown>).errors) &&
    ((parsed.body as Record<string, unknown>).errors as ReadonlyArray<unknown>).length > 0;
  const isRateLimit =
    parsed.status === 429 ||
    (parsed.status === 403 && /\brate limit\b|\babuse\b/iu.test(`${bodyMsg} ${raw.stderr}`));
  const isServerOrTransportError =
    (parsed.status !== null && parsed.status >= 500) || (raw.exitCode !== 0 && parsed.status === null);
  if (isRateLimit || isServerOrTransportError || hasGqlErrors) {
    const detail = (bodyMsg || raw.stderr || parsed.bodyText || `HTTP ${parsed.status ?? "unknown"}`).trim();
    throw new GitHubApiError(`GitHub API error during ${label}: ${detail.slice(0, 200)}`, parsed.status);
  }
}

export function parseGhApiResponse(res: {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): ParsedGhApiResponse {
  const raw = res.stdout ?? "";
  const headers = new Map<string, string>();
  let status: number | null = null;
  let bodyText = raw;

  if (/^HTTP\/\d(?:\.\d)?\s+\d{3}/u.test(raw)) {
    const splitMatch = raw.match(/\r?\n\r?\n/u);
    const headerBlock = splitMatch ? raw.slice(0, splitMatch.index) : raw;
    bodyText = splitMatch ? raw.slice((splitMatch.index ?? 0) + splitMatch[0].length) : "";
    const lines = headerBlock.split(/\r?\n/u);
    const statusMatch = lines[0]?.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/u);
    if (statusMatch?.[1]) {
      status = Number.parseInt(statusMatch[1], 10);
    }
    for (let i = 1; i < lines.length; i += 1) {
      const idx = lines[i]!.indexOf(":");
      if (idx > 0) {
        const key = lines[i]!.slice(0, idx).trim().toLowerCase();
        const val = lines[i]!.slice(idx + 1).trim();
        headers.set(key, val);
      }
    }
  } else {
    const stderrStatus = res.stderr.match(/HTTP\s+(\d{3})/u);
    if (stderrStatus?.[1]) {
      status = Number.parseInt(stderrStatus[1], 10);
    } else if (res.exitCode === 0) {
      status = 200;
    }
  }

  let body: unknown = undefined;
  const trimmedBody = bodyText.trim();
  if (trimmedBody.length > 0) {
    try {
      body = JSON.parse(trimmedBody);
    } catch {
      body = undefined;
    }
  }
  return { status, headers, body, bodyText: trimmedBody };
}

function mergeRequiredChecks(
  list: ReadonlyArray<RequiredStatusCheck>,
): ReadonlyArray<RequiredStatusCheck> {
  const out: RequiredStatusCheck[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const context = item.context.trim();
    if (!context) continue;
    const integrationId =
      typeof item.integrationId === "number" && Number.isInteger(item.integrationId)
        ? item.integrationId
        : null;
    const key = `${context}\0${integrationId ?? "any"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(integrationId !== null ? { context, integrationId } : { context, integrationId: null });
  }
  return out;
}

export function parseNextLink(linkHeader: string | undefined): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/iu);
    if (match?.[1]) {
      const rawUrl = match[1].trim();
      if (rawUrl.startsWith("https://") || rawUrl.startsWith("http://")) {
        try {
          const parsed = new URL(rawUrl);
          return `${parsed.pathname.replace(/^\/+/u, "")}${parsed.search}`;
        } catch {
          return rawUrl;
        }
      }
      return rawUrl.replace(/^\/+/u, "");
    }
  }
  return null;
}

const PR_ROLLUP_CONTEXTS_GRAPHQL = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    isRequired(pullRequestNumber: $number)
                    checkSuite { app { databaseId } }
                  }
                  ... on StatusContext {
                    context
                    state
                    isRequired(pullRequestNumber: $number)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export class GhPrClient implements PrClient {
  private readonly ghBin: string;
  private readonly runGh: GhRunner;
  private readonly runGhWithEnv?: (
    args: ReadonlyArray<string>,
    envOverrides?: Record<string, string>,
  ) => ReturnType<GhRunner>;
  private readonly appTokenProvider?: GitHubAppTokenProvider;

  constructor(opts?: {
    readonly ghBin?: string;
    readonly runGh?: GhRunner;
    readonly runGhWithEnv?: (
      args: ReadonlyArray<string>,
      envOverrides?: Record<string, string>,
    ) => ReturnType<GhRunner>;
    readonly appTokenProvider?: GitHubAppTokenProvider;
  }) {
    this.ghBin = opts?.ghBin?.trim() || process.env.TSTACK_GH?.trim() || "gh";
    this.runGh = opts?.runGh ?? defaultGhRunner(this.ghBin);
    this.runGhWithEnv = opts?.runGhWithEnv;
    this.appTokenProvider = opts?.appTokenProvider;
  }

  private execGhWithEnv(args: ReadonlyArray<string>, envOverrides?: Record<string, string>): ReturnType<GhRunner> {
    if (!envOverrides) {
      return this.runGh(args);
    }
    if (this.runGhWithEnv) {
      return this.runGhWithEnv(args, envOverrides);
    }
    const proc = Bun.spawnSync([this.ghBin, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...envOverrides },
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString("utf8"),
      stderr: proc.stderr.toString("utf8"),
    };
  }

  async listOpenPrsForBranch(query: {
    readonly repo: string;
    readonly branch: string;
  }): Promise<ReadonlyArray<PullRequestInfo>> {
    // `gh pr list --head` accepts a branch name (not `owner:branch`); we filter repo owner/name locally.
    const res = this.runGh([
      "pr",
      "list",
      "--repo",
      query.repo,
      "--head",
      query.branch,
      "--state",
      "open",
      "--json",
      PR_IDENTITY_JSON_FIELDS,
      "--limit",
      "50",
    ]);
    if (res.exitCode !== 0) {
      throw new Error(
        `gh pr list failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    const items = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(items)) {
      throw new Error("gh pr list returned non-array JSON.");
    }
    return items.map(parsePullRequestJson);
  }

  async findExistingPr(query: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly runId: string;
  }): Promise<PullRequestInfo | null> {
    if (!query.runId.trim()) {
      throw new Error("findExistingPr requires a non-empty runId to match durable PR ownership markers.");
    }
    const res = this.runGh([
      "pr",
      "list",
      "--repo",
      query.repo,
      "--head",
      query.branch,
      "--base",
      query.baseBranch,
      "--state",
      "open",
      "--json",
      PR_IDENTITY_JSON_FIELDS,
      "--limit",
      "50",
    ]);
    if (res.exitCode !== 0) {
      throw new Error(
        `gh pr list failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    const items = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(items)) {
      throw new Error("gh pr list returned non-array JSON.");
    }
    const parsed = items.map(parsePullRequestJson);
    const matched = parsed.find((pr) => pr.state === "OPEN" && prMatchesIdentity(pr, query));
    return matched ?? null;
  }

  async createPr(input: {
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequestInfo> {
    const { owner } = splitRepoSlug(input.repo);
    const res = this.runGh(
      [
        "pr",
        "create",
        "--repo",
        input.repo,
        "--head",
        `${owner}:${input.branch}`,
        "--base",
        input.baseBranch,
        "--title",
        input.title,
        "--body-file",
        "-",
      ],
      Buffer.from(input.body, "utf8"),
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `gh pr create failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    const url = res.stdout
      .trim()
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1);
    if (!url) {
      throw new Error("gh pr create returned empty output.");
    }
    const number = parsePrNumberFromUrl(url);
    return this.getPr({ repo: input.repo, number });
  }

  async updatePr(input: {
    readonly repo: string;
    readonly number: number;
    readonly title?: string;
    readonly body: string;
  }): Promise<PullRequestInfo> {
    const args = ["pr", "edit", String(input.number), "--repo", input.repo, "--body-file", "-"];
    if (input.title) {
      args.push("--title", input.title);
    }
    const res = this.runGh(args, Buffer.from(input.body, "utf8"));
    if (res.exitCode !== 0) {
      throw new Error(
        `gh pr edit #${input.number} failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    return this.getPr({ repo: input.repo, number: input.number });
  }

  async getPr(query: { readonly repo: string; readonly number: number }): Promise<PullRequestInfo> {
    const res = this.runGh([
      "pr",
      "view",
      String(query.number),
      "--repo",
      query.repo,
      "--json",
      PR_IDENTITY_JSON_FIELDS,
    ]);
    if (res.exitCode !== 0) {
      throw new GitHubApiError(
        `gh pr view #${query.number} failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    return parsePullRequestJson(JSON.parse(res.stdout));
  }

  async getChecksPolicy(query: {
    readonly repo: string;
    readonly baseBranch: string;
    readonly headSha: string;
  }): Promise<RepoChecksPolicy> {
    const policyEnv = this.appTokenProvider
      ? { GH_TOKEN: await this.appTokenProvider.getInstallationToken() }
      : undefined;
    const runPolicyGh = (args: ReadonlyArray<string>) => this.execGhWithEnv(args, policyEnv);
    const encodedBase = encodeURIComponent(query.baseBranch);
    const required: RequiredStatusCheck[] = [];
    const diagnostics: string[] = [];

    // 1. Rulesets on base branch (paginate across every Link rel="next" page)
    let rulesResolved = true;
    let requiredWorkflowCount = 0;
    const seenRulesPages = new Set<string>();
    let nextRulesPath: string | null = `repos/${query.repo}/rules/branches/${encodedBase}?per_page=100`;
    while (nextRulesPath) {
      if (seenRulesPages.has(nextRulesPath)) {
        rulesResolved = false;
        diagnostics.push(`rulesets pagination loop detected at '${nextRulesPath}'`);
        break;
      }
      seenRulesPages.add(nextRulesPath);
      const rulesRaw = runPolicyGh(["api", "-i", nextRulesPath]);
      const rulesRes = parseGhApiResponse(rulesRaw);
      throwIfTransientGitHubError("rulesets lookup", rulesRaw, rulesRes);
      if (rulesRes.status === 200 && Array.isArray(rulesRes.body)) {
        for (const rule of rulesRes.body) {
          if (typeof rule !== "object" || rule === null || Array.isArray(rule)) continue;
          const r = rule as Record<string, unknown>;
          const params =
            typeof r.parameters === "object" && r.parameters !== null && !Array.isArray(r.parameters)
              ? (r.parameters as Record<string, unknown>)
              : undefined;
          if (r.type === "workflows") {
            const wfs = Array.isArray(params?.workflows) ? params.workflows : [];
            if (wfs.length > 0) {
              requiredWorkflowCount += wfs.length;
            }
            continue;
          }
          if (r.type !== "required_status_checks") continue;
          const checksArr = Array.isArray(params?.required_status_checks) ? params.required_status_checks : [];
          for (const c of checksArr) {
            if (typeof c !== "object" || c === null || Array.isArray(c)) continue;
            const co = c as Record<string, unknown>;
            if (typeof co.context === "string" && co.context.trim()) {
              const integrationId =
                typeof co.integration_id === "number" && Number.isInteger(co.integration_id)
                  ? co.integration_id
                  : null;
              required.push({ context: co.context.trim(), integrationId });
            }
          }
        }
        nextRulesPath = parseNextLink(rulesRes.headers.get("link"));
      } else {
        rulesResolved = false;
        diagnostics.push(
          `rulesets status=${rulesRes.status ?? "unknown"} (${(rulesRaw.stderr || rulesRes.bodyText).slice(0, 120)})`,
        );
        break;
      }
    }

    // 2. Classic branch protection required status checks (with branch metadata fallback for tokens lacking Administration:read)
    let protectionResolved = false;
    const protRaw = runPolicyGh([
      "api",
      "-i",
      `repos/${query.repo}/branches/${encodedBase}/protection/required_status_checks`,
    ]);
    const protRes = parseGhApiResponse(protRaw);
    throwIfTransientGitHubError("branch protection lookup", protRaw, protRes);
    if (protRes.status === 200 && typeof protRes.body === "object" && protRes.body !== null && !Array.isArray(protRes.body)) {
      protectionResolved = true;
      const protObj = protRes.body as Record<string, unknown>;
      const checksArr = Array.isArray(protObj.checks) ? protObj.checks : [];
      const contextsWithApp = new Set<string>();
      for (const c of checksArr) {
        if (typeof c !== "object" || c === null || Array.isArray(c)) continue;
        const co = c as Record<string, unknown>;
        if (typeof co.context === "string" && co.context.trim()) {
          const ctx = co.context.trim();
          const appId = typeof co.app_id === "number" && Number.isInteger(co.app_id) ? co.app_id : null;
          contextsWithApp.add(ctx);
          required.push({ context: ctx, integrationId: appId });
        }
      }
      const contextsArr = Array.isArray(protObj.contexts) ? protObj.contexts : [];
      for (const ctx of contextsArr) {
        if (typeof ctx === "string" && ctx.trim() && !contextsWithApp.has(ctx.trim())) {
          required.push({ context: ctx.trim(), integrationId: null });
        }
      }
    } else if (protRes.status === 404) {
      const msg =
        typeof protRes.body === "object" &&
        protRes.body !== null &&
        !Array.isArray(protRes.body) &&
        typeof (protRes.body as Record<string, unknown>).message === "string"
          ? ((protRes.body as Record<string, unknown>).message as string).trim().toLowerCase()
          : "";
      if (DEFINITIVE_NO_PROTECTION_MESSAGES.has(msg)) {
        protectionResolved = true;
      } else {
        diagnostics.push(`branch protection ambiguous 404 (${msg || protRaw.stderr.slice(0, 120)})`);
      }
    } else {
      diagnostics.push(
        `branch protection status=${protRes.status ?? "unknown"} (${(protRaw.stderr || protRes.bodyText).slice(0, 120)})`,
      );
    }

    // Fallback: GET /repos/{repo}/branches/{base} requires only Contents:read and reports `protected: false`
    // for unprotected branches even when the token lacks Administration:read for /protection.
    if (!protectionResolved && (protRes.status === 403 || protRes.status === 404)) {
      const branchRaw = runPolicyGh(["api", "-i", `repos/${query.repo}/branches/${encodedBase}`]);
      const branchRes = parseGhApiResponse(branchRaw);
      throwIfTransientGitHubError("branch metadata lookup", branchRaw, branchRes);
      if (
        branchRes.status === 200 &&
        typeof branchRes.body === "object" &&
        branchRes.body !== null &&
        !Array.isArray(branchRes.body)
      ) {
        const bObj = branchRes.body as Record<string, unknown>;
        if (bObj.protected === false) {
          protectionResolved = true;
        } else if (
          bObj.protected === true &&
          typeof bObj.protection === "object" &&
          bObj.protection !== null &&
          !Array.isArray(bObj.protection) &&
          (bObj.protection as Record<string, unknown>).enabled === false
        ) {
          protectionResolved = true;
        }
      }
    }

    // 3. GitHub Actions permissions & active workflows (advisory only)
    let actionsEnabled: boolean | undefined;
    let activeWorkflowCount: number | undefined;
    const permRaw = runPolicyGh(["api", "-i", `repos/${query.repo}/actions/permissions`]);
    const permRes = parseGhApiResponse(permRaw);
    throwIfTransientGitHubError("actions permissions lookup", permRaw, permRes);
    if (permRes.status === 200 && typeof permRes.body === "object" && permRes.body !== null && !Array.isArray(permRes.body)) {
      const enabled = (permRes.body as Record<string, unknown>).enabled;
      if (typeof enabled === "boolean") actionsEnabled = enabled;
    }

    if (actionsEnabled !== false) {
      const wfRaw = runPolicyGh(["api", "-i", `repos/${query.repo}/actions/workflows`]);
      const wfRes = parseGhApiResponse(wfRaw);
      throwIfTransientGitHubError("actions workflows lookup", wfRaw, wfRes);
      if (wfRes.status === 200 && typeof wfRes.body === "object" && wfRes.body !== null && !Array.isArray(wfRes.body)) {
        const wfs = (wfRes.body as Record<string, unknown>).workflows;
        if (Array.isArray(wfs)) {
          activeWorkflowCount = wfs.filter(
            (w) => typeof w === "object" && w !== null && (w as Record<string, unknown>).state === "active",
          ).length;
        }
      }
    } else {
      activeWorkflowCount = 0;
    }

    return {
      requiredChecks: mergeRequiredChecks(required),
      requiredPolicyResolved: rulesResolved && protectionResolved,
      ...(requiredWorkflowCount > 0 ? { requiredWorkflowCount } : {}),
      ...(actionsEnabled !== undefined ? { actionsEnabled } : {}),
      ...(activeWorkflowCount !== undefined ? { activeWorkflowCount } : {}),
      ...(diagnostics.length > 0 ? { diagnostic: diagnostics.join("; ") } : {}),
    };
  }

  async getCheckRuns(query: {
    readonly repo: string;
    readonly number: number;
    readonly headSha: string;
    readonly requiredChecks?: ReadonlyArray<RequiredStatusCheck>;
  }): Promise<PrChecksSnapshot> {
    const res = this.runGh([
      "pr",
      "view",
      String(query.number),
      "--repo",
      query.repo,
      "--json",
      "headRefOid,mergeStateStatus,mergeable,reviewDecision,statusCheckRollup",
    ]);
    if (res.exitCode !== 0) {
      throw new GitHubApiError(
        `gh pr view #${query.number} checks failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    const parsed = JSON.parse(res.stdout) as {
      headRefOid?: unknown;
      mergeStateStatus?: unknown;
      mergeable?: unknown;
      reviewDecision?: unknown;
      statusCheckRollup?: unknown;
    };
    const observedHead = typeof parsed.headRefOid === "string" ? parsed.headRefOid : undefined;
    const mergeStateStatus = typeof parsed.mergeStateStatus === "string" ? parsed.mergeStateStatus : undefined;
    const mergeable = typeof parsed.mergeable === "string" ? parsed.mergeable : undefined;
    const reviewDecision = typeof parsed.reviewDecision === "string" ? parsed.reviewDecision : undefined;

    let checkRunsWithApp: EvaluatedCheckRunWithApp[] | undefined;
    const requiredWithApp = (query.requiredChecks ?? []).filter(
      (r) => typeof r.integrationId === "number" && Number.isInteger(r.integrationId),
    );
    const needsAppIdentity = observedHead === query.headSha && requiredWithApp.length > 0;
    if (needsAppIdentity) {
      const collected: EvaluatedCheckRunWithApp[] = [];
      const seenPages = new Set<string>();
      let nextPath: string | null = `repos/${query.repo}/commits/${query.headSha}/check-runs?per_page=100`;
      while (nextPath) {
        if (seenPages.has(nextPath)) break;
        seenPages.add(nextPath);
        const crRaw = this.runGh(["api", "-i", nextPath]);
        const crRes = parseGhApiResponse(crRaw);
        throwIfTransientGitHubError("check-runs lookup", crRaw, crRes);
        if (crRes.status === 200 && typeof crRes.body === "object" && crRes.body !== null && !Array.isArray(crRes.body)) {
          const runs = (crRes.body as Record<string, unknown>).check_runs;
          if (Array.isArray(runs)) {
            for (const run of runs) {
              if (typeof run !== "object" || run === null || Array.isArray(run)) continue;
              const r = run as Record<string, unknown>;
              if (typeof r.name !== "string" || !r.name.trim()) continue;
              collected.push({
                name: r.name.trim(),
                status: typeof r.status === "string" ? r.status : "PENDING",
                conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
                appId: extractItemAppId(r),
                kind: "check_run",
              });
            }
          }
          nextPath = parseNextLink(crRes.headers.get("link"));
        } else {
          break;
        }
      }

      // If any app-bound required check was not satisfied by check-runs (e.g. a commit status context),
      // query GraphQL StatusContext/CheckRun with isRequired(pullRequestNumber).
      const hasUnmatchedAppCheck = requiredWithApp.some(
        (req) => !collected.some((c) => c.name === req.context.trim() && c.appId === req.integrationId),
      );
      if (hasUnmatchedAppCheck) {
        const { owner, name } = splitRepoSlug(query.repo);
        let cursor: string | null = null;
        const seenCursors = new Set<string>();
        while (true) {
          const gqlArgs = [
            "api",
            "-i",
            "graphql",
            "-f",
            `query=${PR_ROLLUP_CONTEXTS_GRAPHQL}`,
            "-f",
            `owner=${owner}`,
            "-f",
            `name=${name}`,
            "-F",
            `number=${query.number}`,
          ];
          if (cursor) gqlArgs.push("-f", `cursor=${cursor}`);
          const gqlRaw = this.runGh(gqlArgs);
          const gqlRes = parseGhApiResponse(gqlRaw);
          throwIfTransientGitHubError("GraphQL statusCheckRollup lookup", gqlRaw, gqlRes);
          if (gqlRes.status !== 200 || typeof gqlRes.body !== "object" || gqlRes.body === null) {
            break;
          }
          const commitNode = (
            (
              (
                (gqlRes.body as Record<string, unknown>).data as Record<string, unknown> | undefined
              )?.repository as Record<string, unknown> | undefined
            )?.pullRequest as Record<string, unknown> | undefined
          )?.commits as { nodes?: ReadonlyArray<{ commit?: Record<string, unknown> }> } | undefined;
          const commitObj = commitNode?.nodes?.[0]?.commit;
          if (!commitObj || commitObj.oid !== query.headSha) break;
          const contexts = (commitObj.statusCheckRollup as Record<string, unknown> | undefined)?.contexts as
            | { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: ReadonlyArray<Record<string, unknown>> }
            | undefined;
          const nodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
          for (const node of nodes) {
            if (typeof node !== "object" || node === null) continue;
            if (node.__typename === "StatusContext" && typeof node.context === "string" && node.context.trim()) {
              collected.push({
                name: node.context.trim(),
                status: typeof node.state === "string" ? node.state : "PENDING",
                appId: null,
                isRequired: node.isRequired === true,
                kind: "status_context",
              });
            } else if (node.__typename === "CheckRun" && typeof node.name === "string" && node.name.trim()) {
              collected.push({
                name: node.name.trim(),
                status: typeof node.status === "string" ? node.status : "PENDING",
                conclusion: typeof node.conclusion === "string" ? node.conclusion : null,
                appId: extractItemAppId(node),
                isRequired: node.isRequired === true,
                kind: "check_run",
              });
            }
          }
          const nextCursor =
            contexts?.pageInfo?.hasNextPage === true && typeof contexts.pageInfo.endCursor === "string"
              ? contexts.pageInfo.endCursor
              : null;
          if (!nextCursor || seenCursors.has(nextCursor)) break;
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }
      }
      if (collected.length > 0) {
        checkRunsWithApp = collected;
      }
    }

    const snap = evaluateStatusCheckRollup(parsed.statusCheckRollup, query.headSha, observedHead, {
      ...(query.requiredChecks ? { requiredChecks: query.requiredChecks } : {}),
      ...(checkRunsWithApp ? { checkRunsWithApp } : {}),
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
    });
    return {
      ...snap,
      ...(mergeable !== undefined ? { mergeable } : {}),
      ...(reviewDecision !== undefined ? { reviewDecision } : {}),
    };
  }
}

export function defaultGatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "gate");
}

/**
 * Merges a PR strictly through `skills/full-send/scripts/gate merge --repo <repo> --pr <N> --method <method>`.
 * NEVER passes `--admin`. Verifies local HEAD equals `input.headSha` before invoking `gate merge`,
 * confirms `MERGED` and exact 40-hex `mergeCommitSha` via `PrClient.getPr`, and requires matching
 * `headSha` when adopting an already-merged PR on resume.
 */
function mapMergePutFailureToGateChecks(status: number, message: string): ReadonlyArray<GateCheckItem> {
  if (
    /merge commits? (?:are|is) not allowed|squash merges? (?:are|is) not allowed|rebase merges? (?:are|is) not allowed|method is not allowed|not allowed on this repository/iu.test(
      message,
    )
  ) {
    return [];
  }
  if (/base branch was modified|out[- ]of[- ]date|behind/iu.test(message)) {
    return [{ name: "merge_state", status: "FAIL", detail: `mergeStateStatus BEHIND: ${message}` }];
  }
  if (/merge conflict|conflicting|dirty/iu.test(message)) {
    return [{ name: "merge_state", status: "FAIL", detail: `mergeStateStatus DIRTY: ${message}` }];
  }
  if (/required status check/iu.test(message)) {
    return [{ name: "checks", status: "FAIL", detail: message }];
  }
  if (/review is required|required approving review/iu.test(message)) {
    return [
      {
        name: "merge_state",
        status: "FAIL",
        detail: `mergeStateStatus BLOCKED: a required approval is missing (${message})`,
      },
    ];
  }
  return [{ name: "merge_state", status: "FAIL", detail: `HTTP ${status}: ${message}` }];
}

const defaultMergeHttpRequest: HttpRequestFn = async (url, init) => {
  const res = await fetch(url, init);
  return {
    status: res.status,
    text: () => res.text(),
  };
};

export class GateMergeRunner implements MergeRunner {
  private readonly prClient: PrClient;
  private readonly gatePath: string;
  private readonly pythonBin: string;
  private readonly execCmd: CommandExec;
  private readonly fetchBase?: (repoRoot: string, baseBranch: string) => FetchBaseResult;
  private readonly locked: boolean;
  private readonly appTokenProvider?: GitHubAppTokenProvider;
  private readonly httpRequest: HttpRequestFn;
  private readonly apiBaseUrl: string;
  readonly usesLiveFetch: boolean;

  constructor(opts: {
    readonly prClient: PrClient;
    readonly gatePath?: string;
    readonly pythonBin?: string;
    readonly execCmd?: CommandExec;
    readonly fetchBase?: (repoRoot: string, baseBranch: string) => FetchBaseResult;
    readonly locked?: boolean;
    readonly appTokenProvider?: GitHubAppTokenProvider;
    readonly httpRequest?: HttpRequestFn;
    readonly apiBaseUrl?: string;
  }) {
    this.prClient = opts.prClient;
    this.gatePath = opts.gatePath?.trim() || defaultGatePath();
    this.pythonBin = opts.pythonBin?.trim() || "python3";
    this.execCmd = opts.execCmd ?? defaultCommandExec;
    this.fetchBase = opts.fetchBase ?? (opts.execCmd ? undefined : fetchOriginBaseBranch);
    this.locked = opts.locked === true;
    this.appTokenProvider = opts.appTokenProvider;
    this.httpRequest = opts.httpRequest ?? defaultMergeHttpRequest;
    this.apiBaseUrl = (opts.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
    this.usesLiveFetch = Boolean(this.fetchBase);
  }

  async mergePr(input: MergePrInput): Promise<MergePrResult> {
    const method: MergeMethod = input.method ?? "merge";
    if (method !== "merge" && method !== "squash" && method !== "rebase") {
      throw new Error(`Unsupported merge method '${String(method)}'.`);
    }
    if (!FULL_SHA_RE.test(input.headSha)) {
      throw new Error(`Invalid expected headSha '${input.headSha}' for gate merge.`);
    }

    // Idempotent check: if PR is already merged on GitHub for this exact head, adopt its mergeCommitSha
    // and distinguish prior gate dispatch from an externally observed merge.
    const before = await this.prClient.getPr({ repo: input.repo, number: input.prNumber });
    if (before.state === "MERGED") {
      if (before.headSha !== input.headSha) {
        throw new Error(
          `PR #${input.prNumber} is already MERGED at head '${before.headSha}', not expected '${input.headSha}'; refusing to adopt unrelated merge.`,
        );
      }
      if (!before.mergeCommitSha || !FULL_SHA_RE.test(before.mergeCommitSha)) {
        throw new Error(
          `PR #${input.prNumber} is already MERGED, but GitHub returned no valid 40-hex mergeCommitSha.`,
        );
      }
      const externalMerge = input.priorMergeDispatched !== true;
      return {
        merged: true,
        mergeCommitSha: before.mergeCommitSha,
        method: externalMerge ? "external" : method,
        alreadyMerged: true,
        externalMerge,
      };
    }

    // Verify local checkout HEAD matches the journaled headSha before running `gate merge`.
    const headCheck = Bun.spawnSync(["git", "-C", input.repoRoot, "rev-parse", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (headCheck.exitCode === 0) {
      const localHead = headCheck.stdout.toString("utf8").trim();
      if (localHead !== input.headSha) {
        throw new Error(
          `Local HEAD (${localHead}) in '${input.repoRoot}' does not match expected merge headSha (${input.headSha}).`,
        );
      }
    }

    // Fetch origin/<baseBranch> before `gate merge` so GitHub's latest baseRefOid is present locally
    // when another PR merged into base after this branch was created.
    const effectiveBaseBranch = input.baseBranch?.trim() || before.baseRefName?.trim();
    if (effectiveBaseBranch && this.fetchBase) {
      this.fetchBase(input.repoRoot, effectiveBaseBranch);
    }

    await input.onBeforeGateInvoke?.();

    if (this.locked) {
      const checkCmd = [
        this.pythonBin,
        this.gatePath,
        "check",
        "--repo",
        input.repo,
        "--pr",
        String(input.prNumber),
        "--locked",
        "--json",
      ];
      const checkRes = await this.execCmd(checkCmd, input.repoRoot);
      if (checkRes.exitCode !== 0) {
        const detail = [checkRes.stderr.trim(), checkRes.stdout.trim()].filter(Boolean).join("\n");
        const jsonChecks = parseGateCheckJson(checkRes.stdout);
        const checks =
          jsonChecks && jsonChecks.some((c) => c.status === "FAIL")
            ? jsonChecks
            : parseGateCheckText(detail);
        throw classifyGateRefusal({
          checks,
          rawDetail: detail,
          prNumber: input.prNumber,
          prUrl: before.url,
          method,
        });
      }

      if (!this.appTokenProvider) {
        throw new GitHubAppAuthError(
          `Locked repository '${input.repo}' requires a fullsend-gate GitHub App token provider to merge.`,
        );
      }
      const appToken = await this.appTokenProvider.getInstallationToken();
      const mergeUrl = `${this.apiBaseUrl}/repos/${input.repo}/pulls/${input.prNumber}/merge`;
      const putRes = await this.httpRequest(mergeUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${appToken}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "tstack-fullsend-driver",
        },
        body: JSON.stringify({
          sha: input.headSha,
          merge_method: method,
        }),
      });
      const bodyText = await putRes.text();
      if (putRes.status === 405 || putRes.status === 409) {
        let message = bodyText.trim();
        try {
          const parsed = JSON.parse(bodyText) as { message?: unknown };
          if (typeof parsed.message === "string" && parsed.message.trim()) {
            message = parsed.message.trim();
          }
        } catch {
          // Use raw body text.
        }
        throw classifyGateRefusal({
          checks: mapMergePutFailureToGateChecks(putRes.status, message),
          rawDetail: message || `HTTP ${putRes.status}`,
          prNumber: input.prNumber,
          prUrl: before.url,
          method,
        });
      }
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new GitHubApiError(
          `GitHub merge PUT failed for ${input.repo}#${input.prNumber} (HTTP ${putRes.status}): ${bodyText.trim() || "no response body"}`,
          putRes.status,
        );
      }
    } else {
      const cmd = [
        this.pythonBin,
        this.gatePath,
        "merge",
        "--repo",
        input.repo,
        "--pr",
        String(input.prNumber),
        "--method",
        method,
      ];
      const res = await this.execCmd(cmd, input.repoRoot);
      if (res.exitCode !== 0) {
        const detail = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join("\n");
        const checkCmd = [
          this.pythonBin,
          this.gatePath,
          "check",
          "--repo",
          input.repo,
          "--pr",
          String(input.prNumber),
          "--json",
        ];
        let checks: ReadonlyArray<GateCheckItem> = [];
        try {
          const checkRes = await this.execCmd(checkCmd, input.repoRoot);
          const jsonChecks = parseGateCheckJson(checkRes.stdout);
          // If a transient failure (e.g. `FAIL checks: still running`) cleared between `gate merge`
          // and `gate check --json`, preserve the original `gate merge` refusal rows so it routes
          // through the matching retry/CI path instead of falling back to `merge_precheck_refused`.
          checks =
            jsonChecks && jsonChecks.some((c) => c.status === "FAIL")
              ? jsonChecks
              : parseGateCheckText(detail);
        } catch {
          checks = parseGateCheckText(detail);
        }
        throw classifyGateRefusal({
          checks,
          rawDetail: detail,
          prNumber: input.prNumber,
          prUrl: before.url,
          method,
        });
      }
    }

    const after = await this.prClient.getPr({ repo: input.repo, number: input.prNumber });
    if (after.state !== "MERGED") {
      throw new Error(
        `gate merge exited 0 for PR #${input.prNumber}, but PR state is '${after.state}' instead of 'MERGED'.`,
      );
    }
    if (!after.mergeCommitSha || !FULL_SHA_RE.test(after.mergeCommitSha)) {
      throw new Error(
        `PR #${input.prNumber} is MERGED, but GitHub returned no valid 40-hex mergeCommitSha.`,
      );
    }

    return {
      merged: true,
      mergeCommitSha: after.mergeCommitSha,
      method,
      alreadyMerged: false,
    };
  }
}

export function formatPullRequestTitle(runId: string, requestBytes?: Uint8Array): string {
  if (!requestBytes || requestBytes.byteLength === 0) {
    return `[fullsend:${runId}] Automated change`;
  }
  const text = Buffer.from(requestBytes).toString("utf8");
  const firstLine =
    text
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "Automated change";
  const summary = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
  return summary;
}

/**
 * Deterministic journal-built PR description.
 * Reconstructed strictly from `ReplayedRunState` — never from builder free-text.
 */
export function buildPullRequestBody(
  state: ReplayedRunState,
  opts?: { readonly headSha?: string; readonly baseBranch?: string },
): string {
  const headSha = opts?.headSha ?? state.headSha ?? state.build?.headSha ?? "unknown";
  const baseBranch = opts?.baseBranch ?? state.baseBranch ?? "main";
  const latestProof = state.proofs.filter((p) => p.headSha === headSha).at(-1) ?? state.proofs.at(-1);
  const latestGrade = state.grades.filter((g) => g.headSha === headSha).at(-1) ?? state.grades.at(-1);
  const latestSweep = state.sweeps.filter((s) => s.headSha === headSha).at(-1) ?? state.sweeps.at(-1);
  const latestIntegrity =
    state.integrityRuns.filter((i) => i.headSha === headSha).at(-1) ?? state.integrityRuns.at(-1);
  const reviewApprovedForHead =
    state.reviewLoop?.approved && state.reviewLoop.approved.headSha === headSha
      ? state.reviewLoop.approved
      : undefined;

  const lines: string[] = [
    runIdPrMarker(state.runId),
    "",
    "## Summary",
    "",
    `- **Run ID:** \`${state.runId}\``,
    `- **Request Issue:** ${state.issue ? `${state.issue.url} (#${state.issue.number})` : "not filed"}`,
    `- **Verbatim Request SHA-256:** \`${state.requestSha256 ?? "unknown"}\``,
    `- **Base Commit:** \`${state.baseSha ?? "unknown"}\` (target branch: \`${baseBranch}\`)`,
    `- **Head Commit:** \`${headSha}\``,
    `- **Scope Note:** ${OWNER_DECISION_SCOPE_NOTE} (filed via local \`gh\` login; intended to merge via \`skills/full-send/scripts/gate merge --method merge\`).`,
    "",
    "## Verification Summary (Journal-Built)",
    "",
    `- **Answer Key:** ${
      state.keyStage
        ? `${state.keyStage.decision} (${state.keyStage.keyWriterA.model}/${state.keyStage.keyWriterA.family}: ${state.keyStage.keyWriterA.status}, ${state.keyStage.keyWriterB.model}/${state.keyStage.keyWriterB.family}: ${state.keyStage.keyWriterB.status})`
        : "not recorded"
    }`,
    `- **Proof:** ${
      latestProof
        ? `${latestProof.passed ? "PASS" : "FAIL"} (attempt ${latestProof.attempt}, commit \`${latestProof.headSha.slice(0, 12)}\`): ${latestProof.summary}`
        : "not recorded"
    }`,
    `- **Grade:** ${
      latestGrade
        ? latestGrade.status === "skipped_no_contract"
          ? "skipped (two independent cross-family key writers returned no_contract)"
          : `${latestGrade.status.toUpperCase()} (backend=${latestGrade.backend ?? "local"}, key=\`${latestGrade.keySha256?.slice(0, 12) ?? "n/a"}\`, failed_rules=${latestGrade.failedRuleIds.length})`
        : "not recorded"
    }`,
    `- **Sweep:** ${
      latestSweep ? `${latestSweep.status.toUpperCase()} (${latestSweep.reason})` : "not recorded"
    }`,
    `- **Test Integrity:** ${
      latestIntegrity
        ? `${latestIntegrity.status.toUpperCase()} (flags=${latestIntegrity.flags.length}${latestIntegrity.judgeModel ? `, judge=${latestIntegrity.judgeModel}` : ""})`
        : "not recorded"
    }`,
    `- **Review:** ${
      reviewApprovedForHead
        ? `APPROVED (round ${reviewApprovedForHead.round}, head \`${reviewApprovedForHead.headSha.slice(0, 12)}\`${reviewApprovedForHead.clearedBySettledDismissals ? ", cleared by verified settled dismissals" : ""})`
        : state.reviewLoop
          ? `${state.reviewLoop.rounds.length} round(s), not approved for current head \`${headSha.slice(0, 12)}\``
          : "not recorded"
    }`,
    `- **Arbiter Rulings:** ${state.arbiterRulings.length} (${state.settledDismissals.length} settled dismissal(s))`,
  ];

  if (state.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const w of state.warnings) {
      lines.push(`- ${w}`);
    }
  }

  lines.push("", "## Decisions made for you", "");
  if (state.decisionsMade.length === 0) {
    lines.push("None.");
  } else {
    for (const dec of state.decisionsMade) {
      lines.push(`- ${formatDecisionMadeForYou(dec)}`);
    }
  }

  // Findings that never block are listed as follow-ups: out-of-scope findings from any round, and the approving
  // round's `should` findings (a CHANGES round sends in-scope `should` findings to the builder instead).
  const followUps = new Map<string, string>();
  const approvedRound = state.reviewLoop?.approved?.round;
  for (const round of state.reviewLoop?.rounds ?? []) {
    for (const f of round.findings ?? []) {
      if (f.in_scope !== false && !(round.round === approvedRound && f.severity === "should")) continue;
      const where = f.line === null ? f.file : `${f.file}:${f.line}`;
      followUps.set(`${where}\u0000${f.summary}`, `- \`${where}\` (${f.severity}, round ${round.round}): ${f.summary.replace(/\r?\n/gu, " ")}`);
    }
  }
  if (followUps.size > 0) {
    lines.push("", "## Follow-ups (not blocking)", "", ...followUps.values());
  }

  return `${lines.join("\n")}\n`;
}
