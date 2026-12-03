import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const SKELETON_STAGES = ["intake", "issue", "preflight", "ready"] as const;
export type JournalStage = (typeof SKELETON_STAGES)[number];

export type JournalEventType =
  | "run_created"
  | "worker_started"
  | "transition_started"
  | "transition_progress"
  | "transition_completed"
  | "transition_failed"
  | "run_completed"
  | "run_failed";

export interface JournalEntry {
  readonly seq: number;
  readonly ts: string;
  readonly runId: string;
  readonly type: JournalEventType;
  readonly stage: JournalStage;
  readonly transitionId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RunPaths {
  readonly stateDir: string;
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath: string;
  readonly journalPath: string;
  readonly workerMetaPath: string;
  readonly workerLogPath: string;
  readonly lockPath: string;
}

export interface InFlightTransition {
  readonly transitionId: string;
  readonly stage: JournalStage;
  readonly clientRequestId: string;
  readonly startedSeq: number;
  readonly attempt: number;
  readonly progress?: Readonly<Record<string, unknown>>;
}

export interface TransitionRecord {
  readonly transitionId: string;
  readonly stage: JournalStage;
  readonly clientRequestId: string;
  readonly attempt: number;
  readonly status: "started" | "completed" | "failed";
  readonly startedSeq: number;
  readonly completedSeq?: number;
  readonly progress?: Readonly<Record<string, unknown>>;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

export interface FiledIssueSummary {
  readonly number: number;
  readonly url: string;
  readonly createdAt: string;
  readonly repo: string;
  readonly bodySha256: string;
}

export interface ReplayedRunState {
  readonly runId: string;
  readonly status: "running" | "completed" | "failed";
  readonly currentStage: JournalStage;
  readonly completedStages: ReadonlyArray<JournalStage>;
  readonly repoRoot?: string;
  readonly repoSlug?: string;
  readonly baseSha?: string;
  readonly requestPath?: string;
  readonly requestSha256?: string;
  readonly requestBytesLength?: number;
  readonly bunPath?: string;
  readonly lockSha256?: string;
  readonly issue?: FiledIssueSummary;
  readonly preflight?: Readonly<Record<string, unknown>>;
  readonly ready?: Readonly<Record<string, unknown>>;
  readonly workerPid?: number;
  readonly workerStartedAt?: string;
  readonly lastSeq: number;
  readonly createdAt?: string;
  readonly completedAt?: string;
  readonly failedStage?: JournalStage;
  readonly lastError?: string;
  readonly inFlightTransition?: InFlightTransition;
  readonly transitions: Readonly<Record<string, TransitionRecord>>;
}

export type NextAction =
  | { readonly kind: "done" }
  | {
      readonly kind: "run_stage";
      readonly stage: JournalStage;
      readonly transitionId: string;
      readonly clientRequestId: string;
      readonly attempt: number;
      readonly recovering: boolean;
      readonly progress?: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "finalize_run"; readonly transitionId: string };

export interface ParsedJournalFile {
  readonly entries: ReadonlyArray<JournalEntry>;
  readonly truncatedTail: boolean;
  readonly truncatedText?: string;
  readonly validByteOffset: number;
  readonly needsNewlineBeforeAppend: boolean;
}

export interface ReplayResult {
  readonly state: ReplayedRunState;
  readonly nextAction: NextAction;
  readonly truncatedTail: boolean;
  readonly truncatedText?: string;
  readonly validByteOffset: number;
  readonly entries: ReadonlyArray<JournalEntry>;
}

const VALID_RUN_ID = /^[a-zA-Z0-9._-]{1,128}$/u;
const VALID_STAGES = new Set<string>(SKELETON_STAGES);
const VALID_EVENT_TYPES = new Set<string>([
  "run_created",
  "worker_started",
  "transition_started",
  "transition_progress",
  "transition_completed",
  "transition_failed",
  "run_completed",
  "run_failed",
]);

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function generateRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.]/gu, "").replace("T", "-").slice(0, 15);
  return `fs-${stamp}-${randomBytes(4).toString("hex")}`;
}

export function resolveStateDir(
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = stateDir?.trim() || env.FULLSEND_STATE_DIR?.trim();
  if (explicit) return resolve(explicit);
  return join(env.HOME?.trim() || homedir(), ".local", "state", "tstack-fullsend");
}

export function assertStateDirOutsideRepo(stateDir: string, repoRoot: string): void {
  const absState = resolve(stateDir);
  const absRepo = resolve(repoRoot);
  const rel = relative(absRepo, absState);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error(`State dir '${absState}' must live outside target repo '${absRepo}'.`);
  }
}

export function resolveRunPaths(stateDir: string, runId: string): RunPaths {
  if (!VALID_RUN_ID.test(runId)) {
    throw new Error(`Invalid run ID '${runId}'.`);
  }
  const absState = resolve(stateDir);
  const runDir = join(absState, "runs", runId);
  return {
    stateDir: absState,
    runId,
    runDir,
    requestPath: join(runDir, "request.txt"),
    journalPath: join(runDir, "journal.jsonl"),
    workerMetaPath: join(runDir, "worker.json"),
    workerLogPath: join(runDir, "worker.log"),
    lockPath: join(runDir, "run.lock"),
  };
}

export function writeFileAtomic(filePath: string, data: Uint8Array | string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
  try {
    writeSync(fd, buf);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
}

export function ensureRunDir(runPaths: RunPaths): void {
  mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
  chmodSync(runPaths.runDir, 0o700);
}

export function captureRequestVerbatim(
  runPaths: RunPaths,
  requestBytes: Uint8Array,
): { readonly requestPath: string; readonly requestSha256: string; readonly bytesLength: number } {
  ensureRunDir(runPaths);
  const requestSha256 = sha256Bytes(requestBytes);
  writeFileAtomic(runPaths.requestPath, requestBytes, 0o600);
  return {
    requestPath: runPaths.requestPath,
    requestSha256,
    bytesLength: requestBytes.byteLength,
  };
}

export function appendJournalEntry(journalPath: string, entry: JournalEntry): void {
  mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
  const line = `${JSON.stringify(entry)}\n`;
  const fd = openSync(journalPath, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, line, null, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(journalPath, 0o600);
}

function isValidJournalEntry(raw: unknown, expectedSeq: number): raw is JournalEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.seq === expectedSeq &&
    typeof obj.ts === "string" &&
    obj.ts.length > 0 &&
    typeof obj.runId === "string" &&
    obj.runId.length > 0 &&
    typeof obj.type === "string" &&
    VALID_EVENT_TYPES.has(obj.type) &&
    typeof obj.stage === "string" &&
    VALID_STAGES.has(obj.stage) &&
    typeof obj.transitionId === "string" &&
    obj.transitionId.length > 0 &&
    typeof obj.payload === "object" &&
    obj.payload !== null &&
    !Array.isArray(obj.payload)
  );
}

export function parseJournalFile(journalPath: string): ParsedJournalFile {
  const rawBuf = readFileSync(journalPath);
  const entries: JournalEntry[] = [];
  let offset = 0;
  let validByteOffset = 0;
  let truncatedTail = false;
  let truncatedText: string | undefined;
  let needsNewlineBeforeAppend = false;

  while (offset < rawBuf.length) {
    const nlIdx = rawBuf.indexOf(0x0a, offset);
    const hasNewline = nlIdx !== -1;
    const lineEnd = hasNewline ? nlIdx : rawBuf.length;
    const nextOffset = hasNewline ? nlIdx + 1 : rawBuf.length;
    const isFinalLine = nextOffset >= rawBuf.length;
    const lineBuf = rawBuf.subarray(offset, lineEnd);
    const lineText = lineBuf.toString("utf8");

    if (lineText.trim().length === 0) {
      offset = nextOffset;
      if (hasNewline) validByteOffset = nextOffset;
      continue;
    }

    const expectedSeq = entries.length + 1;
    let parsed: unknown;
    let parseOk = false;
    try {
      parsed = JSON.parse(lineText);
      parseOk = isValidJournalEntry(parsed, expectedSeq);
    } catch {
      parseOk = false;
    }

    if (parseOk) {
      entries.push(parsed as JournalEntry);
      validByteOffset = nextOffset;
      if (!hasNewline) needsNewlineBeforeAppend = true;
      offset = nextOffset;
      continue;
    }

    if (isFinalLine) {
      truncatedTail = true;
      truncatedText = lineText;
      break;
    }

    throw new Error(`Corrupt interior journal entry at seq ${expectedSeq} in ${journalPath}.`);
  }

  return {
    entries,
    truncatedTail,
    truncatedText,
    validByteOffset,
    needsNewlineBeforeAppend,
  };
}

export function repairJournalTail(journalPath: string): ParsedJournalFile {
  const parsed = parseJournalFile(journalPath);
  if (parsed.truncatedTail) {
    truncateSync(journalPath, parsed.validByteOffset);
  } else if (parsed.needsNewlineBeforeAppend) {
    const fd = openSync(journalPath, constants.O_APPEND | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, "\n", null, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  return parsed;
}

export function clientRequestIdForStage(runId: string, stage: JournalStage): string {
  return `fullsend:${runId}:${stage}`;
}

export function replayJournal(journalPath: string): ReplayResult {
  const parsed = parseJournalFile(journalPath);
  if (parsed.entries.length === 0) {
    throw new Error(`Journal '${journalPath}' contains no committed entries.`);
  }

  const first = parsed.entries[0]!;
  let status: "running" | "completed" | "failed" = "running";
  let currentStage: JournalStage = first.stage;
  const completedStages = new Set<JournalStage>();
  const stageAttempts = new Map<JournalStage, number>();
  const transitions: Record<string, TransitionRecord> = {};
  let inFlightTransition: InFlightTransition | undefined;

  let repoRoot: string | undefined;
  let repoSlug: string | undefined;
  let baseSha: string | undefined;
  let requestPath: string | undefined;
  let requestSha256: string | undefined;
  let requestBytesLength: number | undefined;
  let bunPath: string | undefined;
  let lockSha256: string | undefined;
  let issue: FiledIssueSummary | undefined;
  let preflight: Readonly<Record<string, unknown>> | undefined;
  let ready: Readonly<Record<string, unknown>> | undefined;
  let workerPid: number | undefined;
  let workerStartedAt: string | undefined;
  let createdAt: string | undefined;
  let completedAt: string | undefined;
  let failedStage: JournalStage | undefined;
  let lastError: string | undefined;

  for (const entry of parsed.entries) {
    const p = entry.payload;
    switch (entry.type) {
      case "run_created": {
        createdAt = entry.ts;
        if (typeof p.repoRoot === "string") repoRoot = p.repoRoot;
        if (typeof p.repoSlug === "string") repoSlug = p.repoSlug;
        if (typeof p.baseSha === "string") baseSha = p.baseSha;
        if (typeof p.requestPath === "string") requestPath = p.requestPath;
        if (typeof p.requestSha256 === "string") requestSha256 = p.requestSha256;
        if (typeof p.requestBytesLength === "number") requestBytesLength = p.requestBytesLength;
        break;
      }
      case "worker_started": {
        if (typeof p.pid === "number") workerPid = p.pid;
        workerStartedAt = entry.ts;
        break;
      }
      case "transition_started": {
        status = "running";
        currentStage = entry.stage;
        const attempt = typeof p.attempt === "number" ? p.attempt : (stageAttempts.get(entry.stage) ?? 0) + 1;
        stageAttempts.set(entry.stage, Math.max(stageAttempts.get(entry.stage) ?? 0, attempt));
        const clientRequestId =
          typeof p.clientRequestId === "string"
            ? p.clientRequestId
            : clientRequestIdForStage(entry.runId, entry.stage);
        inFlightTransition = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId,
          startedSeq: entry.seq,
          attempt,
        };
        transitions[entry.transitionId] = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId,
          attempt,
          status: "started",
          startedSeq: entry.seq,
        };
        break;
      }
      case "transition_progress": {
        if (inFlightTransition && inFlightTransition.transitionId === entry.transitionId) {
          inFlightTransition = {
            ...inFlightTransition,
            progress: { ...(inFlightTransition.progress ?? {}), ...p },
          };
        }
        const existing = transitions[entry.transitionId];
        if (existing) {
          transitions[entry.transitionId] = {
            ...existing,
            progress: { ...(existing.progress ?? {}), ...p },
          };
        }
        break;
      }
      case "transition_completed": {
        currentStage = entry.stage;
        completedStages.add(entry.stage);
        const existing = transitions[entry.transitionId];
        transitions[entry.transitionId] = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId: existing?.clientRequestId ?? clientRequestIdForStage(entry.runId, entry.stage),
          attempt: existing?.attempt ?? (stageAttempts.get(entry.stage) ?? 1),
          status: "completed",
          startedSeq: existing?.startedSeq ?? entry.seq,
          completedSeq: entry.seq,
          ...(existing?.progress ? { progress: existing.progress } : {}),
          payload: p,
        };
        if (inFlightTransition?.transitionId === entry.transitionId) {
          inFlightTransition = undefined;
        }
        if (entry.stage === "intake") {
          if (typeof p.repoRoot === "string") repoRoot = p.repoRoot;
          if (typeof p.repoSlug === "string") repoSlug = p.repoSlug;
          if (typeof p.baseSha === "string") baseSha = p.baseSha;
          if (typeof p.requestSha256 === "string") requestSha256 = p.requestSha256;
          if (typeof p.requestBytesLength === "number") requestBytesLength = p.requestBytesLength;
        } else if (entry.stage === "issue" && typeof p.issue === "object" && p.issue !== null) {
          issue = p.issue as FiledIssueSummary;
        } else if (entry.stage === "preflight") {
          preflight = p;
          if (typeof p.bunPath === "string") bunPath = p.bunPath;
          if (typeof p.lockSha256 === "string") lockSha256 = p.lockSha256;
        } else if (entry.stage === "ready") {
          ready = p;
        }
        if (failedStage === entry.stage) {
          failedStage = undefined;
          lastError = undefined;
        }
        break;
      }
      case "transition_failed": {
        currentStage = entry.stage;
        failedStage = entry.stage;
        lastError = typeof p.error === "string" ? p.error : "transition failed";
        const existing = transitions[entry.transitionId];
        transitions[entry.transitionId] = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId: existing?.clientRequestId ?? clientRequestIdForStage(entry.runId, entry.stage),
          attempt: existing?.attempt ?? (stageAttempts.get(entry.stage) ?? 1),
          status: "failed",
          startedSeq: existing?.startedSeq ?? entry.seq,
          completedSeq: entry.seq,
          ...(existing?.progress ? { progress: existing.progress } : {}),
          error: lastError,
        };
        if (inFlightTransition?.transitionId === entry.transitionId) {
          inFlightTransition = undefined;
        }
        break;
      }
      case "run_completed": {
        status = "completed";
        completedAt = entry.ts;
        inFlightTransition = undefined;
        break;
      }
      case "run_failed": {
        status = "failed";
        failedStage = entry.stage;
        if (typeof p.error === "string") lastError = p.error;
        inFlightTransition = undefined;
        break;
      }
    }
  }

  const orderedCompleted = SKELETON_STAGES.filter((s) => completedStages.has(s));
  let nextAction: NextAction;
  if (status === "completed") {
    nextAction = { kind: "done" };
  } else if (inFlightTransition) {
    nextAction = {
      kind: "run_stage",
      stage: inFlightTransition.stage,
      transitionId: inFlightTransition.transitionId,
      clientRequestId: inFlightTransition.clientRequestId,
      attempt: inFlightTransition.attempt,
      recovering: true,
      ...(inFlightTransition.progress ? { progress: inFlightTransition.progress } : {}),
    };
  } else {
    const pendingStage = SKELETON_STAGES.find((s) => !completedStages.has(s));
    if (pendingStage) {
      const priorAttempts = stageAttempts.get(pendingStage) ?? 0;
      const attempt = priorAttempts + 1;
      nextAction = {
        kind: "run_stage",
        stage: pendingStage,
        transitionId: `${first.runId}:${pendingStage}:${attempt}`,
        clientRequestId: clientRequestIdForStage(first.runId, pendingStage),
        attempt,
        recovering: priorAttempts > 0,
      };
    } else {
      nextAction = { kind: "finalize_run", transitionId: `${first.runId}:complete` };
    }
  }

  return {
    state: {
      runId: first.runId,
      status,
      currentStage,
      completedStages: orderedCompleted,
      repoRoot,
      repoSlug,
      baseSha,
      requestPath,
      requestSha256,
      requestBytesLength,
      bunPath,
      lockSha256,
      issue,
      preflight,
      ready,
      workerPid,
      workerStartedAt,
      lastSeq: parsed.entries.at(-1)!.seq,
      createdAt,
      completedAt,
      failedStage,
      lastError,
      inFlightTransition,
      transitions,
    },
    nextAction,
    truncatedTail: parsed.truncatedTail,
    truncatedText: parsed.truncatedText,
    validByteOffset: parsed.validByteOffset,
    entries: parsed.entries,
  };
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function writeWorkerMeta(workerMetaPath: string, meta: { readonly pid: number; readonly startedAt: string }): void {
  writeFileAtomic(workerMetaPath, `${JSON.stringify(meta, null, 2)}\n`, 0o600);
}

export function readWorkerMeta(workerMetaPath: string): { readonly pid: number; readonly startedAt?: string } | null {
  if (!existsSync(workerMetaPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(workerMetaPath, "utf8")) as { pid?: unknown; startedAt?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return { pid: parsed.pid, startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : undefined };
    }
    return null;
  } catch {
    return null;
  }
}

export function acquireRunLock(lockPath: string, pid = process.pid): void {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ pid, acquiredAt: new Date().toISOString() }) + "\n";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeSync(fd, payload, null, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      let existingPid = 0;
      try {
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
        if (typeof parsed.pid === "number") existingPid = parsed.pid;
      } catch {
        // Treat unreadable lock file as stale.
      }
      if (existingPid > 0 && existingPid !== pid && isPidAlive(existingPid)) {
        throw new Error(`Run lock '${lockPath}' is held by live PID ${existingPid}.`);
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Another process may have already removed it.
      }
    }
  }
  throw new Error(`Failed to acquire run lock '${lockPath}'.`);
}

export function releaseRunLock(lockPath: string, pid = process.pid): void {
  if (!existsSync(lockPath)) return;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
    if (parsed.pid === pid) unlinkSync(lockPath);
  } catch {
    // Ignore cleanup race.
  }
}
