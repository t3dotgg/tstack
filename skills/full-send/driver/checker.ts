import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { verifyBriefIntegrity } from "./brief.ts";
import {
  appendJournalEntry,
  assertStateDirOutsideRepo,
  parseJournalFile,
  repairJournalTail,
  replayJournal,
  type CheckerRunRecord,
} from "./journal.ts";
import type { LockFile } from "./lock.ts";
import {
  type CheckerOutputByRole,
  type CheckerRole,
  FULL_SHA_RE,
  getCheckerOutputSchema,
  isCheckerRole,
  type ReviewerOutput,
  validateCheckerOutput,
} from "./schemas.ts";
import {
  createProject,
  deleteProject,
  launchGuardedThread,
  type McpToolCaller,
  type OrchestratorCapabilities,
  validateModelSelection,
} from "./t3.ts";

export interface IsolatedCheckout {
  readonly checkoutDir: string;
  readonly commitSha: string;
}

export interface CheckerBriefRef {
  readonly briefId: string;
  readonly briefPath: string;
  readonly briefSha256: string;
  readonly requestSha256: string;
}

export interface RunCheckerParams<R extends CheckerRole = CheckerRole> {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath?: string;
  readonly journalPath?: string;
  readonly repoRoot: string;
  readonly workRoot?: string;
  readonly role: R;
  readonly commitSha: string;
  readonly baseSha?: string;
  readonly brief: CheckerBriefRef;
  readonly lock: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly clientRequestId?: string;
  readonly timeoutMs?: number;
  readonly waitPollTimeoutMs?: number;
  readonly runtimeMode?: "approval-required" | "auto";
}

export interface RunCheckerResult<R extends CheckerRole = CheckerRole> {
  readonly role: R;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly requestSha256: string;
  readonly commitSha: string;
  readonly clientRequestId: string;
  readonly projectId?: string;
  readonly threadId: string;
  readonly threadRunId?: string;
  readonly provider: string;
  readonly model: string;
  readonly reattached: boolean;
  readonly output: CheckerOutputByRole[R];
}

function runGit(args: ReadonlyArray<string>, cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

export function createIsolatedCheckout(
  repoRoot: string,
  commitSha: string,
  workRoot: string,
): IsolatedCheckout {
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  assertStateDirOutsideRepo(workRoot, repoRoot);

  const verifiedSha = runGit(["-C", repoRoot, "rev-parse", "--verify", `${commitSha}^{commit}`]);
  if (verifiedSha !== commitSha) {
    throw new Error(`Commit '${commitSha}' not found in '${repoRoot}' (resolved '${verifiedSha}').`);
  }

  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const checkoutDir = mkdtempSync(join(workRoot, "checker-"));
  chmodSync(checkoutDir, 0o700);

  try {
    runGit(["clone", "--quiet", "--no-hardlinks", "--no-checkout", repoRoot, checkoutDir]);
    runGit(["-C", checkoutDir, "checkout", "--quiet", "--detach", commitSha]);

    const remotes = runGit(["-C", checkoutDir, "remote"])
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const remote of remotes) {
      runGit(["-C", checkoutDir, "remote", "remove", remote]);
    }

    const remainingRemotes = runGit(["-C", checkoutDir, "remote"]);
    if (remainingRemotes !== "") {
      throw new Error(`Isolated checkout still has remotes: ${remainingRemotes}`);
    }

    const actualHead = runGit(["-C", checkoutDir, "rev-parse", "HEAD"]);
    if (actualHead !== commitSha) {
      throw new Error(`Isolated checkout HEAD mismatch: expected ${commitSha}, observed ${actualHead}.`);
    }

    const status = runGit(["-C", checkoutDir, "status", "--porcelain"]);
    if (status !== "") {
      throw new Error(`Isolated checkout is not clean: ${status}`);
    }

    return { checkoutDir, commitSha };
  } catch (err) {
    rmSync(checkoutDir, { recursive: true, force: true });
    throw err;
  }
}

function appendNextCheckerJournal(
  journalPath: string,
  runId: string,
  type: "checker_started" | "checker_completed" | "checker_failed",
  transitionId: string,
  payload: Readonly<Record<string, unknown>>,
): void {
  let nextSeq = 1;
  if (existsSync(journalPath)) {
    repairJournalTail(journalPath);
    const parsed = parseJournalFile(journalPath);
    nextSeq = (parsed.entries.at(-1)?.seq ?? 0) + 1;
  }
  appendJournalEntry(journalPath, {
    seq: nextSeq,
    ts: new Date().toISOString(),
    runId,
    type,
    stage: "checker",
    transitionId,
    payload,
  });
}

function lookupExistingChecker(journalPath: string, clientRequestId: string): CheckerRunRecord | undefined {
  if (!existsSync(journalPath)) return undefined;
  repairJournalTail(journalPath);
  const parsed = parseJournalFile(journalPath);
  if (parsed.entries.length === 0) return undefined;
  return replayJournal(journalPath).state.checkers[clientRequestId];
}

function assertCheckerRecordMatches(
  existing: CheckerRunRecord,
  role: CheckerRole,
  briefSha256: string,
  commitSha: string,
): void {
  if (existing.role !== role || existing.briefSha256 !== briefSha256 || existing.commitSha !== commitSha) {
    throw new Error(
      `Journaled checker '${existing.clientRequestId}' disagrees with requested run (role=${existing.role}/${role}, briefSha256=${existing.briefSha256}/${briefSha256}, commitSha=${existing.commitSha}/${commitSha}).`,
    );
  }
}

export async function runChecker<R extends CheckerRole>(
  params: RunCheckerParams<R>,
): Promise<RunCheckerResult<R>> {
  const { role, commitSha, brief, lock, capabilities, client } = params;
  if (!isCheckerRole(role)) {
    throw new Error(`Role '${String(role)}' is not a valid checker role.`);
  }
  if (!FULL_SHA_RE.test(commitSha)) {
    throw new Error(`Invalid commitSha '${commitSha}' (expected 40-hex SHA).`);
  }
  if (params.baseSha !== undefined && !FULL_SHA_RE.test(params.baseSha)) {
    throw new Error(`Invalid baseSha '${params.baseSha}' (expected 40-hex SHA).`);
  }

  const roleConfig = lock.roles[role];
  if (!roleConfig) {
    throw new Error(`Lock file is missing configuration for checker role '${role}'.`);
  }
  const modelCheck = validateModelSelection(roleConfig, capabilities);
  if (!modelCheck.ok) {
    throw new Error(`Lock check rejected checker '${role}': ${modelCheck.reason}`);
  }

  const requestPath = params.requestPath ?? join(params.runDir, "request.txt");
  const journalPath = params.journalPath ?? join(params.runDir, "journal.jsonl");
  const workRoot = params.workRoot ?? join(params.runDir, "checkouts");
  const clientRequestId = params.clientRequestId?.trim() || `fullsend:${params.runId}:checker:${role}:${brief.briefId}`;

  // Verify brief integrity BEFORE creating any clone, project, or thread.
  const verified = verifyBriefIntegrity({
    briefPath: brief.briefPath,
    expectedBriefSha256: brief.briefSha256,
    requestPath,
    expectedRequestSha256: brief.requestSha256,
    role,
  });

  const existing = lookupExistingChecker(journalPath, clientRequestId);
  if (existing) {
    assertCheckerRecordMatches(existing, role, brief.briefSha256, commitSha);
    if (existing.status === "failed") {
      throw new Error(
        `Checker '${clientRequestId}' already failed (${existing.error ?? "unknown error"}); start a new attempt with a fresh clientRequestId.`,
      );
    }
    if (existing.status === "completed") {
      const validated = validateCheckerOutput(role, existing.output);
      return {
        role,
        briefId: brief.briefId,
        briefSha256: brief.briefSha256,
        requestSha256: brief.requestSha256,
        commitSha,
        clientRequestId,
        projectId: existing.projectId,
        threadId: existing.threadId,
        threadRunId: existing.threadRunId,
        provider: existing.provider ?? roleConfig.provider,
        model: existing.model ?? roleConfig.model,
        reattached: true,
        output: validated,
      };
    }
  }

  let checkoutDir: string | undefined = existing?.checkoutDir;
  let projectId: string | undefined = existing?.projectId;
  let threadId: string | undefined = existing?.threadId || undefined;
  let threadRunId: string | undefined = existing?.threadRunId;
  const reattached = Boolean(threadId);
  let startedJournaled = reattached;
  let retainForResume = false;
  let primaryError: unknown;

  try {
    if (!threadId) {
      const checkout = createIsolatedCheckout(params.repoRoot, commitSha, workRoot);
      checkoutDir = checkout.checkoutDir;

      const created = await createProject(client, {
        title: `fullsend-checker-${params.runId}-${brief.briefId}`,
        workspaceRoot: checkoutDir,
      });
      projectId = created.id;

      const launched = await launchGuardedThread(client, capabilities, {
        projectId,
        title: `fullsend-${role}-${brief.briefId}`,
        modelSelection: {
          provider: roleConfig.provider,
          model: roleConfig.model,
          ...(roleConfig.options ? { options: roleConfig.options } : {}),
        },
        runtimeMode: params.runtimeMode ?? "auto",
        workspaceStrategy: { type: "root" },
        clientRequestId,
        outputSchema: getCheckerOutputSchema(role),
        message: verified.briefText,
      });
      threadId = typeof launched.threadId === "string" && launched.threadId.trim() ? launched.threadId.trim() : "";
      if (!threadId) {
        throw new Error(`t3_thread_launch for checker '${role}' returned no threadId.`);
      }
      threadRunId = typeof launched.runId === "string" && launched.runId.trim() ? launched.runId.trim() : undefined;

      appendNextCheckerJournal(journalPath, params.runId, "checker_started", clientRequestId, {
        role,
        briefId: brief.briefId,
        briefSha256: brief.briefSha256,
        requestSha256: brief.requestSha256,
        commitSha,
        clientRequestId,
        projectId,
        checkoutDir,
        threadId,
        ...(threadRunId ? { threadRunId } : {}),
        provider: roleConfig.provider,
        model: roleConfig.model,
      });
      startedJournaled = true;
    }

    const totalTimeoutMs = params.timeoutMs ?? roleConfig.timeoutMs;
    const pollCapMs = params.waitPollTimeoutMs ?? Math.min(30_000, totalTimeoutMs);
    const deadline = Date.now() + totalTimeoutMs;
    let waited: Record<string, unknown> | undefined;

    while (true) {
      const remainingMs = Math.max(1, deadline - Date.now());
      const sliceMs = Math.min(pollCapMs, remainingMs);
      const waitStarted = Date.now();
      waited = await client.callTool("t3_thread_wait", {
        threadId,
        ...(threadRunId ? { runId: threadRunId } : {}),
        untilOutput: true,
        timeoutMs: sliceMs,
      });
      if (waited.timedOut !== true) break;
      const elapsedMs = Date.now() - waitStarted;
      if (Date.now() >= deadline || elapsedMs < sliceMs * 0.5) {
        retainForResume = true;
        throw new Error(
          `Checker '${role}' timed out waiting for output (threadId=${threadId}, clientRequestId=${clientRequestId}); temporary project retained for resume.`,
        );
      }
    }

    if (typeof waited.status === "string" && waited.status !== "completed") {
      throw new Error(`Checker '${role}' thread '${threadId}' ended with non-completed status '${waited.status}'.`);
    }
    if (waited.output === undefined || waited.output === null) {
      throw new Error(`Checker '${role}' thread '${threadId}' completed with no structured output.`);
    }

    const validated = validateCheckerOutput(role, waited.output);
    if (role === "reviewer") {
      const rev = validated as ReviewerOutput;
      if (rev.reviewed_head !== commitSha) {
        throw new Error(
          `Reviewer reported reviewed_head='${rev.reviewed_head}', expected locked commitSha='${commitSha}'.`,
        );
      }
      if (params.baseSha && rev.reviewed_base !== params.baseSha) {
        throw new Error(
          `Reviewer reported reviewed_base='${rev.reviewed_base}', expected baseSha='${params.baseSha}'.`,
        );
      }
    }

    // Post-run belt-and-suspenders check that brief and request remained untouched on disk.
    verifyBriefIntegrity({
      briefPath: brief.briefPath,
      expectedBriefSha256: brief.briefSha256,
      requestPath,
      expectedRequestSha256: brief.requestSha256,
      role,
    });

    appendNextCheckerJournal(journalPath, params.runId, "checker_completed", clientRequestId, {
      role,
      briefId: brief.briefId,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256,
      commitSha,
      clientRequestId,
      ...(projectId ? { projectId } : {}),
      threadId,
      ...(threadRunId ? { threadRunId } : {}),
      provider: roleConfig.provider,
      model: roleConfig.model,
      output: validated,
    });

    return {
      role,
      briefId: brief.briefId,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256,
      commitSha,
      clientRequestId,
      projectId,
      threadId,
      threadRunId,
      provider: roleConfig.provider,
      model: roleConfig.model,
      reattached,
      output: validated,
    };
  } catch (err) {
    primaryError = err;
    if (startedJournaled && !retainForResume) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      try {
        appendNextCheckerJournal(journalPath, params.runId, "checker_failed", clientRequestId, {
          role,
          briefId: brief.briefId,
          briefSha256: brief.briefSha256,
          requestSha256: brief.requestSha256,
          commitSha,
          clientRequestId,
          ...(projectId ? { projectId } : {}),
          ...(threadId ? { threadId } : {}),
          ...(threadRunId ? { threadRunId } : {}),
          provider: roleConfig.provider,
          model: roleConfig.model,
          error: errorMsg,
        });
      } catch {
        // Do not mask primary error if journal write fails.
      }
    }
    throw err;
  } finally {
    if (!retainForResume) {
      let cleanupError: unknown;
      try {
        if (projectId) {
          await deleteProject(client, projectId, true);
        }
      } catch (err) {
        cleanupError = err;
      } finally {
        if (checkoutDir && existsSync(checkoutDir)) {
          rmSync(checkoutDir, { recursive: true, force: true });
        }
      }
      if (cleanupError && primaryError === undefined) {
        throw cleanupError;
      }
    }
  }
}
