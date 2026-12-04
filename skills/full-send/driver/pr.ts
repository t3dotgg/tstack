import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatDecisionMadeForYou } from "./arbiter.ts";
import { type GhRunner } from "./issue.ts";
import type { CiCheckItemRecord, ReplayedRunState } from "./journal.ts";
import { FULL_SHA_RE } from "./schemas.ts";

export const OWNER_DECISION_SCOPE_NOTE = "owner decision 2026-12-03: isolation and anti-tamper deferred" as const;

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

export class MergeOwnerActionError extends Error {
  readonly stopReason: string;
  readonly question: string;
  readonly prNumber: number;
  readonly prUrl?: string;

  constructor(params: {
    readonly stopReason: string;
    readonly question: string;
    readonly prNumber: number;
    readonly prUrl?: string;
  }) {
    super(params.question);
    this.name = "MergeOwnerActionError";
    this.stopReason = params.stopReason;
    this.question = params.question;
    this.prNumber = params.prNumber;
    this.prUrl = params.prUrl;
  }
}

export class MergeChecksNotReadyError extends Error {
  readonly prNumber: number;
  readonly detail: string;
  readonly checksLine: string;
  readonly isDefinitiveFailure: boolean;

  constructor(prNumber: number, detail: string) {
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
  }
}

export class MergePrecheckRefusedError extends Error {
  readonly prNumber: number;
  readonly detail: string;

  constructor(prNumber: number, detail: string) {
    super(`gate merge refused PR #${prNumber} before invoking GitHub merge: ${detail}`);
    this.name = "MergePrecheckRefusedError";
    this.prNumber = prNumber;
    this.detail = detail;
  }
}

export interface PrChecksSnapshot {
  readonly headSha: string;
  readonly state: "pending" | "green" | "failed";
  readonly checks: ReadonlyArray<CiCheckItemRecord>;
  readonly failingChecks: ReadonlyArray<string>;
  readonly summary: string;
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
  }): Promise<PrChecksSnapshot>;
}

export interface MergePrInput {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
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

export function evaluateStatusCheckRollup(
  rollupRaw: unknown,
  expectedHeadSha: string,
  observedHeadSha?: string,
  opts?: { readonly allowEmptyChecks?: boolean },
): PrChecksSnapshot {
  if (!observedHeadSha || !FULL_SHA_RE.test(observedHeadSha)) {
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks: [],
      failingChecks: [],
      summary: `Waiting for PR headRefOid to report expected commit ${expectedHeadSha.slice(0, 12)}.`,
    };
  }
  if (observedHeadSha !== expectedHeadSha) {
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks: [],
      failingChecks: [],
      summary: `Waiting for PR head to advance from ${observedHeadSha.slice(0, 12)} to ${expectedHeadSha.slice(0, 12)}.`,
    };
  }
  if (!Array.isArray(rollupRaw)) {
    throw new Error("gh pr view returned malformed non-array statusCheckRollup.");
  }
  const checks: CiCheckItemRecord[] = [];
  const failingChecks: string[] = [];
  let hasPending = false;

  for (const raw of rollupRaw) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("gh pr view statusCheckRollup contains a non-object entry.");
    }
    const item = raw as Record<string, unknown>;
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

    checks.push({
      name,
      status: rawStatus,
      ...(rawConclusion !== undefined ? { conclusion: rawConclusion } : {}),
      ...(url ? { url } : {}),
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

  if (checks.length === 0) {
    if (opts?.allowEmptyChecks === true) {
      return {
        headSha: expectedHeadSha,
        state: "green",
        checks: [],
        failingChecks: [],
        summary: "No status checks reported (explicitly allowed).",
      };
    }
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks: [],
      failingChecks: [],
      summary: `Waiting for status checks to register on ${expectedHeadSha.slice(0, 12)}.`,
    };
  }
  if (hasPending) {
    return {
      headSha: expectedHeadSha,
      state: "pending",
      checks,
      failingChecks,
      summary: `${checks.length} check(s), pending completion.`,
    };
  }
  if (failingChecks.length > 0) {
    return {
      headSha: expectedHeadSha,
      state: "failed",
      checks,
      failingChecks,
      summary: `${failingChecks.length}/${checks.length} check(s) failed: ${failingChecks.join(", ")}`,
    };
  }
  return {
    headSha: expectedHeadSha,
    state: "green",
    checks,
    failingChecks: [],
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

export class GhPrClient implements PrClient {
  private readonly runGh: GhRunner;
  private readonly allowEmptyChecks: boolean;

  constructor(opts?: {
    readonly ghBin?: string;
    readonly runGh?: GhRunner;
    readonly allowEmptyChecks?: boolean;
  }) {
    const ghBin = opts?.ghBin?.trim() || process.env.TSTACK_GH?.trim() || "gh";
    this.runGh = opts?.runGh ?? defaultGhRunner(ghBin);
    this.allowEmptyChecks = opts?.allowEmptyChecks ?? false;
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
      throw new Error(
        `gh pr view #${query.number} failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    return parsePullRequestJson(JSON.parse(res.stdout));
  }

  async getCheckRuns(query: {
    readonly repo: string;
    readonly number: number;
    readonly headSha: string;
  }): Promise<PrChecksSnapshot> {
    const res = this.runGh([
      "pr",
      "view",
      String(query.number),
      "--repo",
      query.repo,
      "--json",
      "headRefOid,statusCheckRollup",
    ]);
    if (res.exitCode !== 0) {
      throw new Error(
        `gh pr view #${query.number} checks failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    const parsed = JSON.parse(res.stdout) as { headRefOid?: unknown; statusCheckRollup?: unknown };
    const observedHead = typeof parsed.headRefOid === "string" ? parsed.headRefOid : undefined;
    return evaluateStatusCheckRollup(parsed.statusCheckRollup, query.headSha, observedHead, {
      allowEmptyChecks: this.allowEmptyChecks,
    });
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
export class GateMergeRunner implements MergeRunner {
  private readonly prClient: PrClient;
  private readonly gatePath: string;
  private readonly pythonBin: string;
  private readonly execCmd: CommandExec;

  constructor(opts: {
    readonly prClient: PrClient;
    readonly gatePath?: string;
    readonly pythonBin?: string;
    readonly execCmd?: CommandExec;
  }) {
    this.prClient = opts.prClient;
    this.gatePath = opts.gatePath?.trim() || defaultGatePath();
    this.pythonBin = opts.pythonBin?.trim() || "python3";
    this.execCmd = opts.execCmd ?? defaultCommandExec;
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
    await input.onBeforeGateInvoke?.();
    const res = await this.execCmd(cmd, input.repoRoot);
    if (res.exitCode !== 0) {
      const detail = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join("\n");
      if (detail.includes("a required approval is missing")) {
        throw new MergeOwnerActionError({
          stopReason: "approval_required",
          prNumber: input.prNumber,
          prUrl: before.url,
          question:
            `PR #${input.prNumber} (${before.url}) is blocked on a required GitHub approval before \`gate merge\` can proceed. ` +
            `Approve the PR on GitHub, then run \`fullsend resume <run-id>\`.`,
        });
      }
      if (/^FAIL checks:/mu.test(detail)) {
        throw new MergeChecksNotReadyError(input.prNumber, detail);
      }
      if (detail.includes("gate: not merging") || /^GATE FAIL$/mu.test(detail)) {
        throw new MergePrecheckRefusedError(input.prNumber, detail);
      }
      throw new Error(
        `gate merge failed for PR #${input.prNumber} (exit ${res.exitCode}): ${detail}`,
      );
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

  return `${lines.join("\n")}\n`;
}
