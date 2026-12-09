import { dlopen, FFIType } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord, omitUndefined } from "./codec.ts";
import {
  JOURNAL_EVENT_TYPES,
  JOURNAL_SCHEMA_VERSION,
  JOURNAL_STAGES,
  type JournalEntry,
  type JournalEntryOf,
  type JournalEventPayloadMap,
  type JournalEventType,
  type NewJournalEntryInput,
  type ParsedJournalFile,
  type ReplayedRunState,
  type ReplayResult,
  type RunLockHandle,
  type RunPaths,
} from "./journal_events.ts";
import { reduceJournalEntries } from "./journal_reducers/index.ts";
import {
  CATEGORY_GENERAL_RULE_THRESHOLD,
  MISSING_GENERAL_RULE_CATEGORY,
  normalizeCategorySlug,
} from "./schemas.ts";

export * from "./journal_events.ts";
export {
  allHistoricalFamilies,
  effectiveAssignment,
  effectiveLockForState,
  effectiveThread,
  isDynamicLock,
  nonFinishedSlotsForState,
  slotHistory,
  type SlotHistorySummary,
} from "./routing_state.ts";

export class PipelineInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PipelineInvariantError";
  }
}

const VALID_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const VALID_LOOKUP_RUN_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const VALID_STAGES = new Set<string>(JOURNAL_STAGES);
const VALID_EVENT_TYPES = new Set<string>(JOURNAL_EVENT_TYPES);

const FLOCK_LOCK_EX = 2;
const FLOCK_LOCK_NB = 4;
const FLOCK_LOCK_UN = 8;

let flockFn: ((fd: number, operation: number) => number) | undefined;

function getFlock(): (fd: number, operation: number) => number {
  if (!flockFn) {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const lib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    flockFn = lib.symbols.flock;
  }
  return flockFn;
}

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

export function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(cursor.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
}

export function resolveGitTopLevel(dir: string): string {
  const abs = resolve(dir);
  const proc = Bun.spawnSync(["git", "-C", abs, "rev-parse", "--show-toplevel"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode === 0) {
    const top = proc.stdout.toString("utf8").trim();
    if (top) return canonicalizePath(top);
  }
  return canonicalizePath(abs);
}

export function assertStateDirOutsideRepo(stateDir: string, repoRoot: string): void {
  const absState = resolve(stateDir);
  const canonicalState = canonicalizePath(stateDir);
  const canonicalRepo = resolveGitTopLevel(repoRoot);
  const rel = relative(canonicalRepo, canonicalState);
  const isOutside = isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
  if (!isOutside) {
    throw new Error(`State dir '${absState}' must live outside target repo '${canonicalRepo}'.`);
  }
}

export function isValidRunId(runId: string, mode: "create" | "lookup" = "create"): boolean {
  if (mode === "create") return VALID_RUN_ID.test(runId);
  return runId !== "." && runId !== ".." && VALID_LOOKUP_RUN_ID.test(runId);
}

export function resolveRunPaths(
  stateDir: string,
  runId: string,
  opts?: { readonly mode?: "create" | "lookup" },
): RunPaths {
  const mode = opts?.mode ?? "lookup";
  if (!isValidRunId(runId, mode)) {
    throw new Error(`Invalid run ID '${runId}'.`);
  }
  const absState = resolve(stateDir);
  const runDir = join(absState, "runs", runId);
  return {
    stateDir: absState,
    runId,
    runDir,
    requestPath: join(runDir, "request.txt"),
    lockSnapshotPath: join(runDir, "lock.json"),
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

export function reserveRunDir(runPaths: RunPaths): void {
  if (!isValidRunId(runPaths.runId, "create")) {
    throw new Error(`Invalid run ID '${runPaths.runId}'.`);
  }
  const runsRoot = dirname(runPaths.runDir);
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(runPaths.runDir, { recursive: false, mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new Error(`Run '${runPaths.runId}' already exists at '${runPaths.runDir}'.`);
    }
    throw err;
  }
  chmodSync(runPaths.runDir, 0o700);
}

export function captureRequestVerbatim(
  runPaths: RunPaths,
  requestBytes: Uint8Array,
): { readonly requestPath: string; readonly requestSha256: string; readonly bytesLength: number } {
  const requestSha256 = sha256Bytes(requestBytes);
  writeFileAtomic(runPaths.requestPath, requestBytes, 0o600);
  return {
    requestPath: runPaths.requestPath,
    requestSha256,
    bytesLength: requestBytes.byteLength,
  };
}

export function appendJournalEntry<T extends JournalEventType>(
  journalPath: string,
  entry: JournalEntryOf<T>,
): void {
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

export function appendJournalEvent<T extends JournalEventType>(
  journalPath: string,
  entry: NewJournalEntryInput<T>,
): JournalEntryOf<T> {
  let nextSeq = 1;
  if (existsSync(journalPath)) {
    repairJournalTail(journalPath);
    const parsed = parseJournalFile(journalPath);
    nextSeq = (parsed.entries.at(-1)?.seq ?? 0) + 1;
  }
  const full: JournalEntryOf<T> = {
    seq: nextSeq,
    ts: entry.ts ?? new Date().toISOString(),
    runId: entry.runId,
    type: entry.type,
    stage: entry.stage,
    transitionId: entry.transitionId,
    payload: omitUndefined(entry.payload as Record<string, unknown>) as JournalEventPayloadMap[T],
  };
  appendJournalEntry(journalPath, full);
  return full;
}

export function appendNextJournalEntry<T extends JournalEventType>(
  journalPath: string,
  entry: NewJournalEntryInput<T>,
): JournalEntryOf<T>;
export function appendNextJournalEntry(
  journalPath: string,
  entry: {
    readonly runId: string;
    readonly type: JournalEventType;
    readonly stage: JournalEntry["stage"];
    readonly transitionId: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly ts?: string;
  },
): JournalEntry;
export function appendNextJournalEntry(
  journalPath: string,
  entry: {
    readonly runId: string;
    readonly type: JournalEventType;
    readonly stage: JournalEntry["stage"];
    readonly transitionId: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly ts?: string;
  },
): JournalEntry {
  return appendJournalEvent(
    journalPath,
    entry as unknown as NewJournalEntryInput<JournalEventType>,
  ) as JournalEntry;
}

function isValidJournalEntry(raw: unknown, expectedSeq: number): raw is JournalEntry {
  if (!isRecord(raw)) return false;
  return (
    raw.seq === expectedSeq &&
    typeof raw.ts === "string" &&
    raw.ts.length > 0 &&
    typeof raw.runId === "string" &&
    raw.runId.length > 0 &&
    typeof raw.type === "string" &&
    VALID_EVENT_TYPES.has(raw.type) &&
    typeof raw.stage === "string" &&
    VALID_STAGES.has(raw.stage) &&
    typeof raw.transitionId === "string" &&
    raw.transitionId.length > 0 &&
    isRecord(raw.payload)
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
      const entry = parsed as JournalEntry;
      if (entry.seq === 1 && entry.type === "run_created") {
        const rawPayload = entry.payload as unknown as Record<string, unknown>;
        if (rawPayload.pipelineMode !== "full") {
          const modeLabel =
            typeof rawPayload.pipelineMode === "string" ? rawPayload.pipelineMode : "skeleton (legacy default)";
          throw new Error(
            `Run '${entry.runId}' uses legacy ${modeLabel} mode (removed in DL-1); start a new run instead (existing journal preserved untouched at '${journalPath}').`,
          );
        }
        if (rawPayload.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
          const verLabel =
            rawPayload.schemaVersion === undefined ? "unversioned (v1)" : String(rawPayload.schemaVersion);
          throw new Error(
            `Run '${entry.runId}' uses unsupported journal schemaVersion ${verLabel} (expected ${JOURNAL_SCHEMA_VERSION}); start a new run instead (existing journal preserved untouched at '${journalPath}').`,
          );
        }
      }
      entries.push(entry);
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

export function replayJournal(journalPath: string): ReplayResult {
  const parsed = parseJournalFile(journalPath);
  if (parsed.entries.length === 0) {
    throw new Error(`Journal '${journalPath}' contains no committed entries.`);
  }
  return {
    state: reduceJournalEntries(parsed.entries),
    truncatedTail: parsed.truncatedTail,
    truncatedText: parsed.truncatedText,
    validByteOffset: parsed.validByteOffset,
    entries: parsed.entries,
  };
}

export function replayJournalIfPresent(journalPath: string): ReplayedRunState | undefined {
  if (!existsSync(journalPath)) return undefined;
  const parsed = repairJournalTail(journalPath);
  return parsed.entries.length > 0 ? reduceJournalEntries(parsed.entries) : undefined;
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

export function writeWorkerMeta(
  workerMetaPath: string,
  meta: { readonly pid: number; readonly startedAt: string },
): void {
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

export function acquireRunLock(lockPath: string, pid = process.pid): RunLockHandle {
  const dir = dirname(lockPath);
  if (!existsSync(dir)) {
    throw new Error(`Run directory '${dir}' does not exist.`);
  }
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600);
  chmodSync(lockPath, 0o600);
  const flock = getFlock();
  const rc = flock(fd, FLOCK_LOCK_EX | FLOCK_LOCK_NB);
  if (rc !== 0) {
    closeSync(fd);
    throw new Error(`Run lock '${lockPath}' is held by an active worker.`);
  }
  const payload = Buffer.from(`${JSON.stringify({ pid, acquiredAt: new Date().toISOString() })}\n`, "utf8");
  ftruncateSync(fd, 0);
  writeSync(fd, payload, 0, payload.length, 0);
  fsyncSync(fd);

  let released = false;
  return {
    fd,
    lockPath,
    release() {
      if (released) return;
      released = true;
      try {
        flock(fd, FLOCK_LOCK_UN);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export function isRunLockHeld(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  const fd = openSync(lockPath, constants.O_RDWR, 0o600);
  const flock = getFlock();
  try {
    const rc = flock(fd, FLOCK_LOCK_EX | FLOCK_LOCK_NB);
    if (rc !== 0) return true;
    flock(fd, FLOCK_LOCK_UN);
    return false;
  } finally {
    closeSync(fd);
  }
}

export class SharedCheckoutBuilderLockError extends Error {
  readonly checkoutPath: string;
  readonly lockPath: string;
  readonly holderRunId?: string;
  readonly holderPid?: number;

  constructor(params: {
    readonly checkoutPath: string;
    readonly lockPath: string;
    readonly holderRunId?: string;
    readonly holderPid?: number;
  }) {
    const holderDesc = params.holderRunId
      ? `run '${params.holderRunId}'${params.holderPid ? ` (pid ${params.holderPid})` : ""}`
      : params.holderPid
        ? `pid ${params.holderPid}`
        : "another active run";
    super(
      `Shared checkout '${params.checkoutPath}' already has an active builder lock held by ${holderDesc}; refusing to clobber HEAD. Ensure T3 worktree isolation is enabled or wait for the other run's builder turn to finish.`,
    );
    this.name = "SharedCheckoutBuilderLockError";
    this.checkoutPath = params.checkoutPath;
    this.lockPath = params.lockPath;
    this.holderRunId = params.holderRunId;
    this.holderPid = params.holderPid;
  }
}

export function resolveSharedCheckoutLockPath(stateDir: string, checkoutPath: string): string {
  const canonical = canonicalizePath(checkoutPath);
  const digest = sha256Bytes(Buffer.from(canonical, "utf8")).slice(0, 32);
  return join(resolve(stateDir), "checkout-locks", `${digest}.lock`);
}

/**
 * Defense-in-depth exclusive flock for a shared checkout when a builder/fix turn falls back to
 * `repoRoot` instead of an isolated git worktree. Fails fast if another run holds the lock.
 */
export function acquireSharedCheckoutBuilderLock(
  stateDir: string,
  checkoutPath: string,
  runId: string,
  pid = process.pid,
): RunLockHandle {
  const canonicalCheckout = canonicalizePath(checkoutPath);
  const lockPath = resolveSharedCheckoutLockPath(stateDir, canonicalCheckout);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600);
  chmodSync(lockPath, 0o600);
  const flock = getFlock();
  const rc = flock(fd, FLOCK_LOCK_EX | FLOCK_LOCK_NB);
  if (rc !== 0) {
    let holderRunId: string | undefined;
    let holderPid: number | undefined;
    try {
      const raw = readFileSync(lockPath, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(raw) as { runId?: unknown; pid?: unknown };
        if (typeof parsed.runId === "string" && parsed.runId.trim()) holderRunId = parsed.runId.trim();
        if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid)) holderPid = parsed.pid;
      }
    } catch {
      // Best-effort holder metadata read.
    }
    closeSync(fd);
    throw new SharedCheckoutBuilderLockError({
      checkoutPath: canonicalCheckout,
      lockPath,
      holderRunId,
      holderPid,
    });
  }
  const payload = Buffer.from(
    `${JSON.stringify({ runId, pid, checkoutPath: canonicalCheckout, acquiredAt: new Date().toISOString() })}\n`,
    "utf8",
  );
  ftruncateSync(fd, 0);
  writeSync(fd, payload, 0, payload.length, 0);
  fsyncSync(fd);

  let released = false;
  return {
    fd,
    lockPath,
    release() {
      if (released) return;
      released = true;
      try {
        flock(fd, FLOCK_LOCK_UN);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export interface CategoryFindingPolicyItem {
  readonly id: string;
  readonly category: string;
  readonly blocking: boolean;
  readonly originalSeverity: string;
}

export interface CategoryFindingPolicyResult {
  readonly counts: Readonly<Record<string, number>>;
  readonly newlyTriggered: ReadonlyArray<{ readonly category: string; readonly count: number }>;
  readonly downgraded: ReadonlyArray<{
    readonly findingId: string;
    readonly category: string;
    readonly count: number;
    readonly originalSeverity: string;
  }>;
  readonly triggeredCategories: ReadonlyArray<string>;
}

export function applyCategoryGeneralRulePolicy(params: {
  readonly priorCounts: Readonly<Record<string, number>>;
  readonly alreadyTriggered: ReadonlyArray<string>;
  readonly items: ReadonlyArray<CategoryFindingPolicyItem>;
}): CategoryFindingPolicyResult {
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [k, v] of Object.entries(params.priorCounts)) {
    counts[k] = v;
  }
  const triggered = new Set(
    params.alreadyTriggered
      .map(normalizeCategorySlug)
      .filter((s) => s.length > 0 && s !== MISSING_GENERAL_RULE_CATEGORY),
  );
  const newlyTriggered: Array<{ readonly category: string; readonly count: number }> = [];
  const downgraded: Array<{
    readonly findingId: string;
    readonly category: string;
    readonly count: number;
    readonly originalSeverity: string;
  }> = [];

  for (const item of params.items) {
    const slug = normalizeCategorySlug(item.category);
    // Exempt general-rule verification failures ('missing-general-rule') so builders can never skip them.
    if (!slug || slug === MISSING_GENERAL_RULE_CATEGORY) continue;
    const nextCount = (counts[slug] ?? 0) + 1;
    counts[slug] = nextCount;
    if (nextCount === CATEGORY_GENERAL_RULE_THRESHOLD && !triggered.has(slug)) {
      triggered.add(slug);
      newlyTriggered.push({ category: slug, count: nextCount });
    } else if (nextCount > CATEGORY_GENERAL_RULE_THRESHOLD && item.blocking) {
      triggered.add(slug);
      downgraded.push({
        findingId: item.id,
        category: slug,
        count: nextCount,
        originalSeverity: item.originalSeverity,
      });
    }
  }

  return {
    counts,
    newlyTriggered,
    downgraded,
    triggeredCategories: [...triggered].sort(),
  };
}

export function computeCategoryStateBeforeSeq(
  journalPath: string,
  beforeSeq?: number,
): { readonly counts: Readonly<Record<string, number>>; readonly triggeredCategories: ReadonlyArray<string> } {
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  if (!existsSync(journalPath)) {
    return { counts, triggeredCategories: [] };
  }
  const { entries } = replayJournal(journalPath);
  const triggered = new Set<string>();
  const bump = (rawCategory: unknown): void => {
    if (typeof rawCategory !== "string") return;
    const slug = normalizeCategorySlug(rawCategory);
    if (!slug || slug === MISSING_GENERAL_RULE_CATEGORY) return;
    const next = (counts[slug] ?? 0) + 1;
    counts[slug] = next;
    if (next >= CATEGORY_GENERAL_RULE_THRESHOLD) {
      triggered.add(slug);
    }
  };
  for (const entry of entries) {
    if (beforeSeq !== undefined && entry.seq >= beforeSeq) break;
    const p = entry.payload as unknown as Record<string, unknown>;
    if (entry.type === "review_round_completed" && Array.isArray(p.findings)) {
      for (const item of p.findings) {
        // Out-of-scope review findings never block, so they never count toward a category's general rule.
        if (isRecord(item) && item.in_scope !== false) bump(item.category);
      }
    } else if (entry.type === "integrity_recorded" && Array.isArray(p.rulings)) {
      for (const item of p.rulings) {
        if (!isRecord(item)) continue;
        if (
          item.ruling === "REPLACE" ||
          item.ruling === "REVERT" ||
          item.originalRuling === "REPLACE" ||
          item.originalRuling === "REVERT"
        ) {
          bump(item.category);
        }
      }
    } else if (entry.type === "arbiter_ruling_recorded") {
      const cat = typeof p.category === "string" ? normalizeCategorySlug(p.category) : "";
      const findingCat =
        isRecord(p.finding) && typeof p.finding.category === "string"
          ? normalizeCategorySlug(p.finding.category)
          : "";
      if (cat && cat !== findingCat && findingCat !== MISSING_GENERAL_RULE_CATEGORY) {
        bump(cat);
      }
    } else if (entry.type === "category_general_rule_triggered" || entry.type === "finding_category_downgraded") {
      if (typeof p.category === "string") {
        const slug = normalizeCategorySlug(p.category);
        if (slug && slug !== MISSING_GENERAL_RULE_CATEGORY) triggered.add(slug);
      }
    }
  }
  return { counts, triggeredCategories: [...triggered].sort() };
}
