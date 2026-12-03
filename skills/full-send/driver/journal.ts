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
import {
  type ArbiterAgreesWith,
  type ArbiterPrecedentCitation,
  type BuilderFindingResponse,
  parseArbiterPrecedentCitation,
  type ReviewerFinding,
} from "./schemas.ts";
import type { ModelSelection } from "./t3.ts";

export const SKELETON_STAGES = ["intake", "issue", "preflight", "ready"] as const;
export const JOURNAL_STAGES = [...SKELETON_STAGES, "checker", "key", "review", "arbiter"] as const;
export type JournalStage = (typeof JOURNAL_STAGES)[number];

export type JournalEventType =
  | "run_created"
  | "worker_started"
  | "transition_started"
  | "transition_progress"
  | "transition_completed"
  | "transition_failed"
  | "checker_prepared"
  | "checker_started"
  | "checker_completed"
  | "checker_failed"
  | "checker_cleaned_up"
  | "key_stage_decided"
  | "review_round_started"
  | "review_round_completed"
  | "review_loop_approved"
  | "builder_reply_requested"
  | "builder_reply_rejected"
  | "builder_reply_recorded"
  | "arbiter_ruling_recorded"
  | "decision_recorded"
  | "fix_completed"
  | "stage_stopped"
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

export interface RunLockHandle {
  readonly fd: number;
  readonly lockPath: string;
  release(): void;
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

export interface CheckerRunRecord {
  readonly role: string;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly requestSha256?: string;
  readonly baseSha?: string;
  readonly commitSha: string;
  readonly clientRequestId: string;
  readonly projectId?: string;
  readonly checkoutDir?: string;
  readonly threadId?: string;
  readonly threadRunId?: string;
  readonly modelSelection?: ModelSelection;
  readonly provider?: string;
  readonly model?: string;
  readonly status: "prepared" | "started" | "completed" | "failed";
  readonly cleanedUp: boolean;
  readonly startedSeq: number;
  readonly completedSeq?: number;
  readonly output?: unknown;
  readonly error?: string;
}

export type KeyStageDecision = "skipped_no_contract" | "contract_required" | "key_writer_disagreement";

export interface KeyWriterDecisionSummary {
  readonly role: "key_writer_a" | "key_writer_b";
  readonly family: string;
  readonly provider: string;
  readonly model: string;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly status: "contract" | "no_contract";
  readonly oracleCommand: string | null;
  readonly rules: ReadonlyArray<string>;
  readonly reason: string;
}

export interface KeyStageRecord {
  readonly decision: KeyStageDecision;
  readonly baseSha: string;
  readonly requestSha256: string;
  readonly keyWriterA: KeyWriterDecisionSummary;
  readonly keyWriterB: KeyWriterDecisionSummary;
  readonly decidedSeq: number;
  readonly decidedAt: string;
}

export interface PersistedReviewContext {
  readonly diffCommand?: string;
  readonly proofSummary?: string;
  readonly sweepGroups?: ReadonlyArray<string>;
  readonly integrityRulings?: ReadonlyArray<string>;
  readonly builderClaims?: string | ReadonlyArray<string>;
  readonly extraInstructions?: string;
}

export interface ReviewFixRecord {
  readonly previousHeadSha: string;
  readonly newHeadSha: string;
  readonly proofPassed: boolean;
  readonly failureReason?: string;
  readonly reviewContext?: PersistedReviewContext;
}

export interface PendingBuilderReplyRecord {
  readonly attempt: number;
  readonly clientRequestId: string;
  readonly threadId?: string;
}

export interface ReviewRoundRecord {
  readonly round: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly briefId?: string;
  readonly briefSha256?: string;
  readonly reviewContext?: PersistedReviewContext;
  readonly status: "started" | "completed";
  readonly verdict?: "APPROVE" | "CHANGES";
  readonly findings?: ReadonlyArray<ReviewerFinding>;
  readonly pendingBuilderReply?: PendingBuilderReplyRecord;
  readonly builderReplyAttemptCount?: number;
  readonly builderReply?: ReadonlyArray<BuilderFindingResponse>;
  readonly fix?: ReviewFixRecord;
  readonly startedSeq: number;
  readonly completedSeq?: number;
}

export interface StageStopRecord {
  readonly stage: JournalStage;
  readonly reason: string;
  readonly roundsUsed?: number;
  readonly headSha?: string;
  readonly openFindings?: ReadonlyArray<ReviewerFinding>;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly stoppedSeq: number;
  readonly stoppedAt: string;
}

export type ArbiterRulingOutcome =
  | "upheld"
  | "dismissed"
  | "decided_for_builder"
  | "decided_for_reviewer"
  | "stopped_ambiguous";

export interface ArbiterRulingRecord {
  readonly round: number;
  readonly headSha: string;
  readonly findingId: string;
  readonly findingKey: string;
  readonly finding: ReviewerFinding;
  readonly builderReason: string;
  readonly arbiterProvider: string;
  readonly arbiterModel: string;
  readonly arbiterFamily: string;
  readonly builderFamily: string;
  readonly reviewerFamily: string;
  readonly briefId: string;
  readonly briefSha256: string;
  readonly clientRequestId: string;
  readonly ruling: "uphold" | "dismiss" | "ambiguous";
  readonly agreesWith: ArbiterAgreesWith;
  readonly precedentEstablishesReading: boolean;
  readonly precedentCited: ArbiterPrecedentCitation | null;
  readonly reversible: boolean;
  readonly decision: string;
  readonly reason: string;
  readonly outcome: ArbiterRulingOutcome;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface RecordedDecisionRecord {
  readonly round: number;
  readonly headSha: string;
  readonly findingId: string;
  readonly findingKey: string;
  readonly decision: string;
  readonly precedentCited: ArbiterPrecedentCitation;
  readonly reversible: true;
  readonly agreesWith: "builder" | "reviewer";
  readonly agreeingFamilies: readonly [string, string];
  readonly arbiterModel: string;
  readonly reason: string;
  readonly recordedSeq: number;
  readonly recordedAt: string;
}

export interface ReviewLoopRecord {
  readonly maxRounds?: number;
  readonly baseSha?: string;
  readonly currentHeadSha?: string;
  readonly rounds: ReadonlyArray<ReviewRoundRecord>;
  readonly approved?: {
    readonly round: number;
    readonly headSha: string;
    readonly briefSha256: string;
    readonly clearedBySettledDismissals?: boolean;
  };
  readonly stopped?: StageStopRecord;
}

export interface ReplayedRunState {
  readonly runId: string;
  readonly status: "running" | "completed" | "failed";
  readonly currentStage: JournalStage;
  readonly completedStages: ReadonlyArray<JournalStage>;
  readonly repoRoot?: string;
  readonly repoSlug?: string;
  readonly baseSha?: string;
  readonly projectId?: string;
  readonly lockPath?: string;
  readonly mcpUrl?: string;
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
  readonly checkers: Readonly<Record<string, CheckerRunRecord>>;
  readonly keyStage?: KeyStageRecord;
  readonly reviewLoop?: ReviewLoopRecord;
  readonly arbiterRulings: ReadonlyArray<ArbiterRulingRecord>;
  readonly settledDismissals: ReadonlyArray<ArbiterRulingRecord>;
  readonly decisionsMade: ReadonlyArray<RecordedDecisionRecord>;
  readonly stopped?: StageStopRecord;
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

const VALID_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const VALID_STAGES = new Set<string>(JOURNAL_STAGES);
const VALID_EVENT_TYPES = new Set<string>([
  "run_created",
  "worker_started",
  "transition_started",
  "transition_progress",
  "transition_completed",
  "transition_failed",
  "checker_prepared",
  "checker_started",
  "checker_completed",
  "checker_failed",
  "checker_cleaned_up",
  "key_stage_decided",
  "review_round_started",
  "review_round_completed",
  "review_loop_approved",
  "builder_reply_requested",
  "builder_reply_rejected",
  "builder_reply_recorded",
  "arbiter_ruling_recorded",
  "decision_recorded",
  "fix_completed",
  "stage_stopped",
  "run_completed",
  "run_failed",
]);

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

export function reserveRunDir(runPaths: RunPaths): void {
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

export function appendNextJournalEntry(
  journalPath: string,
  entry: Omit<JournalEntry, "seq" | "ts"> & { readonly ts?: string },
): JournalEntry {
  let nextSeq = 1;
  if (existsSync(journalPath)) {
    repairJournalTail(journalPath);
    const parsed = parseJournalFile(journalPath);
    nextSeq = (parsed.entries.at(-1)?.seq ?? 0) + 1;
  }
  const full: JournalEntry = {
    seq: nextSeq,
    ts: entry.ts ?? new Date().toISOString(),
    runId: entry.runId,
    type: entry.type,
    stage: entry.stage,
    transitionId: entry.transitionId,
    payload: entry.payload,
  };
  appendJournalEntry(journalPath, full);
  return full;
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

function parseStoredModelSelection(raw: unknown): ModelSelection | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.provider !== "string" || typeof obj.model !== "string") return undefined;
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  if (Array.isArray(obj.options)) {
    for (const opt of obj.options) {
      if (
        typeof opt === "object" &&
        opt !== null &&
        typeof (opt as Record<string, unknown>).id === "string" &&
        (typeof (opt as Record<string, unknown>).value === "string" ||
          typeof (opt as Record<string, unknown>).value === "boolean")
      ) {
        const o = opt as { id: string; value: string | boolean };
        options.push({ id: o.id, value: o.value });
      }
    }
  }
  return {
    provider: obj.provider,
    model: obj.model,
    ...(options.length > 0 ? { options } : {}),
  };
}

function mergeCheckerRecord(
  prev: CheckerRunRecord | undefined,
  entry: JournalEntry,
): CheckerRunRecord {
  const p = entry.payload;
  const str = (key: string, fallback?: string): string | undefined =>
    typeof p[key] === "string" ? (p[key] as string) : fallback;
  const clientRequestId = str("clientRequestId", entry.transitionId)!;
  const requestSha256 = str("requestSha256", prev?.requestSha256);
  const baseSha = str("baseSha", prev?.baseSha);
  const projectId = str("projectId", prev?.projectId);
  const checkoutDir = str("checkoutDir", prev?.checkoutDir);
  const threadId = str("threadId", prev?.threadId);
  const threadRunId = str("threadRunId", prev?.threadRunId);
  const modelSelection = parseStoredModelSelection(p.modelSelection) ?? prev?.modelSelection;
  const provider = str("provider", modelSelection?.provider ?? prev?.provider);
  const model = str("model", modelSelection?.model ?? prev?.model);

  if (entry.type === "checker_cleaned_up") {
    return {
      role: str("role", prev?.role ?? "")!,
      briefId: str("briefId", prev?.briefId ?? "")!,
      briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
      ...(requestSha256 ? { requestSha256 } : {}),
      ...(baseSha ? { baseSha } : {}),
      commitSha: str("commitSha", prev?.commitSha ?? "")!,
      clientRequestId,
      ...(projectId ? { projectId } : {}),
      ...(checkoutDir ? { checkoutDir } : {}),
      ...(threadId ? { threadId } : {}),
      ...(threadRunId ? { threadRunId } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      status: prev?.status ?? "completed",
      cleanedUp: true,
      startedSeq: prev?.startedSeq ?? entry.seq,
      ...(prev?.completedSeq !== undefined ? { completedSeq: prev.completedSeq } : {}),
      ...(prev?.output !== undefined ? { output: prev.output } : {}),
      ...(prev?.error !== undefined ? { error: prev.error } : {}),
    };
  }

  const status: CheckerRunRecord["status"] =
    entry.type === "checker_prepared"
      ? "prepared"
      : entry.type === "checker_started"
        ? "started"
        : entry.type === "checker_completed"
          ? "completed"
          : "failed";
  const isTerminal = status === "completed" || status === "failed";
  return {
    role: str("role", prev?.role ?? "")!,
    briefId: str("briefId", prev?.briefId ?? "")!,
    briefSha256: str("briefSha256", prev?.briefSha256 ?? "")!,
    ...(requestSha256 ? { requestSha256 } : {}),
    ...(baseSha ? { baseSha } : {}),
    commitSha: str("commitSha", prev?.commitSha ?? "")!,
    clientRequestId,
    ...(projectId ? { projectId } : {}),
    ...(checkoutDir ? { checkoutDir } : {}),
    ...(threadId ? { threadId } : {}),
    ...(threadRunId ? { threadRunId } : {}),
    ...(modelSelection ? { modelSelection } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    status,
    cleanedUp: prev?.cleanedUp ?? false,
    startedSeq: prev?.startedSeq ?? entry.seq,
    ...(isTerminal ? { completedSeq: entry.seq } : {}),
    ...(status === "completed" ? { output: p.output } : {}),
    ...(status === "failed" ? { error: str("error", "checker failed") } : {}),
  };
}

function parseKeyWriterSummary(
  raw: unknown,
  expectedRole: "key_writer_a" | "key_writer_b",
): KeyWriterDecisionSummary | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (
    o.role !== expectedRole ||
    typeof o.family !== "string" ||
    typeof o.provider !== "string" ||
    typeof o.model !== "string" ||
    typeof o.briefId !== "string" ||
    typeof o.briefSha256 !== "string" ||
    (o.status !== "contract" && o.status !== "no_contract") ||
    (o.oracleCommand !== null && typeof o.oracleCommand !== "string") ||
    !Array.isArray(o.rules) ||
    !o.rules.every((r) => typeof r === "string") ||
    typeof o.reason !== "string"
  ) {
    return undefined;
  }
  return {
    role: expectedRole,
    family: o.family,
    provider: o.provider,
    model: o.model,
    briefId: o.briefId,
    briefSha256: o.briefSha256,
    status: o.status,
    oracleCommand: o.oracleCommand,
    rules: [...(o.rules as string[])],
    reason: o.reason,
  };
}

function parsePersistedReviewContext(raw: unknown): PersistedReviewContext | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const ctx: Record<string, unknown> = {};
  if (typeof o.diffCommand === "string") ctx.diffCommand = o.diffCommand;
  if (typeof o.proofSummary === "string") ctx.proofSummary = o.proofSummary;
  if (Array.isArray(o.sweepGroups) && o.sweepGroups.every((s) => typeof s === "string")) {
    ctx.sweepGroups = [...(o.sweepGroups as string[])];
  }
  if (Array.isArray(o.integrityRulings) && o.integrityRulings.every((s) => typeof s === "string")) {
    ctx.integrityRulings = [...(o.integrityRulings as string[])];
  }
  if (
    typeof o.builderClaims === "string" ||
    (Array.isArray(o.builderClaims) && o.builderClaims.every((s) => typeof s === "string"))
  ) {
    ctx.builderClaims = Array.isArray(o.builderClaims) ? [...(o.builderClaims as string[])] : o.builderClaims;
  }
  if (typeof o.extraInstructions === "string") ctx.extraInstructions = o.extraInstructions;
  return ctx as PersistedReviewContext;
}

function parseReviewerFinding(raw: unknown): ReviewerFinding | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.id !== "string" ||
    o.id.trim().length === 0 ||
    (o.severity !== "blocker" && o.severity !== "should" && o.severity !== "nit") ||
    typeof o.file !== "string" ||
    o.file.trim().length === 0 ||
    (o.line !== null && (typeof o.line !== "number" || !Number.isInteger(o.line) || o.line < 1)) ||
    typeof o.summary !== "string" ||
    o.summary.trim().length === 0 ||
    (o.claim_challenged !== null && typeof o.claim_challenged !== "string")
  ) {
    return undefined;
  }
  return {
    id: o.id,
    severity: o.severity,
    file: o.file,
    line: o.line,
    summary: o.summary,
    claim_challenged: o.claim_challenged,
  };
}

function expectedOutcomeForArbiterRuling(
  ruling: "uphold" | "dismiss" | "ambiguous",
  agreesWith: ArbiterAgreesWith,
  precedentEstablishesReading: boolean,
  precedentCited: ArbiterPrecedentCitation | null,
  reversible: boolean,
): ArbiterRulingOutcome | null {
  if (precedentEstablishesReading && precedentCited === null) return null;
  if (ruling === "uphold") return agreesWith === "reviewer" ? "upheld" : null;
  if (ruling === "dismiss") return agreesWith === "builder" ? "dismissed" : null;
  const hasPrecedent = precedentEstablishesReading && precedentCited !== null;
  if (hasPrecedent && reversible && agreesWith === "builder") return "decided_for_builder";
  if (hasPrecedent && reversible && agreesWith === "reviewer") return "decided_for_reviewer";
  return "stopped_ambiguous";
}

function parseArbiterRulingRecord(entry: JournalEntry): ArbiterRulingRecord | undefined {
  const p = entry.payload;
  const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
  const finding = parseReviewerFinding(p.finding);
  const ruling = p.ruling === "uphold" || p.ruling === "dismiss" || p.ruling === "ambiguous" ? p.ruling : undefined;
  const agreesWith =
    p.agreesWith === "builder" || p.agreesWith === "reviewer" || p.agreesWith === "neither"
      ? p.agreesWith
      : undefined;
  const precedentEstablishesReading =
    typeof p.precedentEstablishesReading === "boolean" ? p.precedentEstablishesReading : undefined;
  const precedentCited = parseArbiterPrecedentCitation(p.precedentCited);
  if (
    round === undefined ||
    !finding ||
    !ruling ||
    !agreesWith ||
    precedentEstablishesReading === undefined ||
    precedentCited === undefined ||
    typeof p.headSha !== "string" ||
    typeof p.findingId !== "string" ||
    p.findingId !== finding.id ||
    typeof p.findingKey !== "string" ||
    p.findingKey.trim().length === 0 ||
    typeof p.builderReason !== "string" ||
    typeof p.arbiterProvider !== "string" ||
    typeof p.arbiterModel !== "string" ||
    typeof p.arbiterFamily !== "string" ||
    typeof p.builderFamily !== "string" ||
    typeof p.reviewerFamily !== "string" ||
    typeof p.briefId !== "string" ||
    typeof p.briefSha256 !== "string" ||
    typeof p.clientRequestId !== "string" ||
    typeof p.reversible !== "boolean" ||
    typeof p.decision !== "string" ||
    p.decision.trim().length === 0 ||
    typeof p.reason !== "string" ||
    p.reason.trim().length === 0 ||
    typeof p.outcome !== "string"
  ) {
    return undefined;
  }
  if (p.arbiterFamily === p.builderFamily || p.arbiterFamily === p.reviewerFamily) {
    return undefined;
  }
  const expectedOutcome = expectedOutcomeForArbiterRuling(
    ruling,
    agreesWith,
    precedentEstablishesReading,
    precedentCited,
    p.reversible,
  );
  if (expectedOutcome === null || p.outcome !== expectedOutcome) {
    return undefined;
  }
  return {
    round,
    headSha: p.headSha,
    findingId: p.findingId,
    findingKey: p.findingKey,
    finding,
    builderReason: p.builderReason,
    arbiterProvider: p.arbiterProvider,
    arbiterModel: p.arbiterModel,
    arbiterFamily: p.arbiterFamily,
    builderFamily: p.builderFamily,
    reviewerFamily: p.reviewerFamily,
    briefId: p.briefId,
    briefSha256: p.briefSha256,
    clientRequestId: p.clientRequestId,
    ruling,
    agreesWith,
    precedentEstablishesReading,
    precedentCited,
    reversible: p.reversible,
    decision: p.decision,
    reason: p.reason,
    outcome: expectedOutcome,
    recordedSeq: entry.seq,
    recordedAt: entry.ts,
  };
}

function parseRecordedDecisionRecord(entry: JournalEntry): RecordedDecisionRecord | undefined {
  const p = entry.payload;
  const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
  const precedentCited = parseArbiterPrecedentCitation(p.precedentCited);
  if (
    round === undefined ||
    typeof p.headSha !== "string" ||
    typeof p.findingId !== "string" ||
    typeof p.findingKey !== "string" ||
    typeof p.decision !== "string" ||
    p.decision.trim().length === 0 ||
    precedentCited === null ||
    precedentCited === undefined ||
    p.reversible !== true ||
    (p.agreesWith !== "builder" && p.agreesWith !== "reviewer") ||
    !Array.isArray(p.agreeingFamilies) ||
    p.agreeingFamilies.length !== 2 ||
    typeof p.agreeingFamilies[0] !== "string" ||
    typeof p.agreeingFamilies[1] !== "string" ||
    p.agreeingFamilies[0].trim().length === 0 ||
    p.agreeingFamilies[1].trim().length === 0 ||
    p.agreeingFamilies[0] === p.agreeingFamilies[1] ||
    typeof p.arbiterModel !== "string" ||
    typeof p.reason !== "string"
  ) {
    return undefined;
  }
  return {
    round,
    headSha: p.headSha,
    findingId: p.findingId,
    findingKey: p.findingKey,
    decision: p.decision,
    precedentCited,
    reversible: true,
    agreesWith: p.agreesWith,
    agreeingFamilies: [p.agreeingFamilies[0], p.agreeingFamilies[1]] as const,
    arbiterModel: p.arbiterModel,
    reason: p.reason,
    recordedSeq: entry.seq,
    recordedAt: entry.ts,
  };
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
  const stageProgress = new Map<JournalStage, Record<string, unknown>>();
  const transitions: Record<string, TransitionRecord> = {};
  const checkers: Record<string, CheckerRunRecord> = {};
  let inFlightTransition: InFlightTransition | undefined;

  let repoRoot: string | undefined;
  let repoSlug: string | undefined;
  let baseSha: string | undefined;
  let projectId: string | undefined;
  let lockPath: string | undefined;
  let mcpUrl: string | undefined;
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
  let keyStage: KeyStageRecord | undefined;
  let stopped: StageStopRecord | undefined;
  let reviewMaxRounds: number | undefined;
  let reviewBaseSha: string | undefined;
  let reviewCurrentHeadSha: string | undefined;
  let reviewApproved: ReviewLoopRecord["approved"];
  let reviewStopped: StageStopRecord | undefined;
  const reviewRounds = new Map<number, ReviewRoundRecord>();
  const arbiterRulings: ArbiterRulingRecord[] = [];
  const decisionsMade: RecordedDecisionRecord[] = [];

  for (const entry of parsed.entries) {
    const p = entry.payload;
    switch (entry.type) {
      case "run_created": {
        createdAt = entry.ts;
        if (typeof p.repoRoot === "string") repoRoot = p.repoRoot;
        if (typeof p.repoSlug === "string") repoSlug = p.repoSlug;
        if (typeof p.baseSha === "string") baseSha = p.baseSha;
        if (typeof p.projectId === "string" && p.projectId) projectId = p.projectId;
        if (typeof p.lockPath === "string" && p.lockPath) lockPath = p.lockPath;
        if (typeof p.mcpUrl === "string" && p.mcpUrl) mcpUrl = p.mcpUrl;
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
        const carriedProgress = stageProgress.get(entry.stage);
        inFlightTransition = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId,
          startedSeq: entry.seq,
          attempt,
          ...(carriedProgress ? { progress: { ...carriedProgress } } : {}),
        };
        transitions[entry.transitionId] = {
          transitionId: entry.transitionId,
          stage: entry.stage,
          clientRequestId,
          attempt,
          status: "started",
          startedSeq: entry.seq,
          ...(carriedProgress ? { progress: { ...carriedProgress } } : {}),
        };
        break;
      }
      case "transition_progress": {
        const merged = { ...(stageProgress.get(entry.stage) ?? {}), ...p };
        stageProgress.set(entry.stage, merged);
        if (inFlightTransition && inFlightTransition.transitionId === entry.transitionId) {
          inFlightTransition = {
            ...inFlightTransition,
            progress: { ...merged },
          };
        }
        const existing = transitions[entry.transitionId];
        if (existing) {
          transitions[entry.transitionId] = {
            ...existing,
            progress: { ...merged },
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
          if (typeof p.projectId === "string" && p.projectId) projectId = p.projectId;
          if (typeof p.requestSha256 === "string") requestSha256 = p.requestSha256;
          if (typeof p.requestBytesLength === "number") requestBytesLength = p.requestBytesLength;
        } else if (entry.stage === "issue" && typeof p.issue === "object" && p.issue !== null) {
          issue = p.issue as FiledIssueSummary;
        } else if (entry.stage === "preflight") {
          preflight = p;
          if (typeof p.bunPath === "string") bunPath = p.bunPath;
          if (typeof p.lockPath === "string" && p.lockPath) lockPath = p.lockPath;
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
      case "checker_prepared":
      case "checker_started":
      case "checker_completed":
      case "checker_failed":
      case "checker_cleaned_up": {
        const clientRequestId = typeof p.clientRequestId === "string" ? p.clientRequestId : entry.transitionId;
        checkers[clientRequestId] = mergeCheckerRecord(checkers[clientRequestId], entry);
        break;
      }
      case "key_stage_decided": {
        const decision = p.decision;
        const writerA = parseKeyWriterSummary(p.keyWriterA, "key_writer_a");
        const writerB = parseKeyWriterSummary(p.keyWriterB, "key_writer_b");
        if (
          (decision === "skipped_no_contract" ||
            decision === "contract_required" ||
            decision === "key_writer_disagreement") &&
          typeof p.baseSha === "string" &&
          typeof p.requestSha256 === "string" &&
          writerA &&
          writerB
        ) {
          keyStage = {
            decision,
            baseSha: p.baseSha,
            requestSha256: p.requestSha256,
            keyWriterA: writerA,
            keyWriterB: writerB,
            decidedSeq: entry.seq,
            decidedAt: entry.ts,
          };
        }
        break;
      }
      case "review_round_started": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (round !== undefined) {
          if (typeof p.maxRounds === "number" && Number.isInteger(p.maxRounds) && p.maxRounds >= 1) {
            reviewMaxRounds = p.maxRounds;
          }
          const rBase = typeof p.baseSha === "string" ? p.baseSha : (reviewBaseSha ?? baseSha ?? "");
          const rHead = typeof p.headSha === "string" ? p.headSha : (reviewCurrentHeadSha ?? "");
          if (rBase) reviewBaseSha = rBase;
          if (rHead) reviewCurrentHeadSha = rHead;
          const prev = reviewRounds.get(round);
          const reviewContext = parsePersistedReviewContext(p.reviewContext) ?? prev?.reviewContext;
          reviewRounds.set(round, {
            round,
            baseSha: rBase,
            headSha: rHead,
            ...(typeof p.briefId === "string" ? { briefId: p.briefId } : prev?.briefId ? { briefId: prev.briefId } : {}),
            ...(typeof p.briefSha256 === "string"
              ? { briefSha256: p.briefSha256 }
              : prev?.briefSha256
                ? { briefSha256: prev.briefSha256 }
                : {}),
            ...(reviewContext ? { reviewContext } : {}),
            status: prev?.status ?? "started",
            ...(prev?.verdict ? { verdict: prev.verdict } : {}),
            ...(prev?.findings ? { findings: prev.findings } : {}),
            ...(prev?.builderReply ? { builderReply: prev.builderReply } : {}),
            ...(prev?.fix ? { fix: prev.fix } : {}),
            startedSeq: prev?.startedSeq ?? entry.seq,
            ...(prev?.completedSeq !== undefined ? { completedSeq: prev.completedSeq } : {}),
          });
        }
        break;
      }
      case "review_round_completed": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (round !== undefined) {
          const prev = reviewRounds.get(round);
          const rBase = typeof p.baseSha === "string" ? p.baseSha : (prev?.baseSha ?? reviewBaseSha ?? baseSha ?? "");
          const rHead = typeof p.headSha === "string" ? p.headSha : (prev?.headSha ?? reviewCurrentHeadSha ?? "");
          const verdict = p.verdict === "APPROVE" || p.verdict === "CHANGES" ? p.verdict : undefined;
          const briefId = typeof p.briefId === "string" ? p.briefId : prev?.briefId;
          const briefSha256 = typeof p.briefSha256 === "string" ? p.briefSha256 : prev?.briefSha256;
          const findings = Array.isArray(p.findings) ? (p.findings as ReadonlyArray<ReviewerFinding>) : prev?.findings;
          if (rBase) reviewBaseSha = rBase;
          if (rHead) reviewCurrentHeadSha = rHead;
          reviewRounds.set(round, {
            round,
            baseSha: rBase,
            headSha: rHead,
            ...(briefId ? { briefId } : {}),
            ...(briefSha256 ? { briefSha256 } : {}),
            ...(prev?.reviewContext ? { reviewContext: prev.reviewContext } : {}),
            status: "completed",
            ...(verdict ? { verdict } : {}),
            ...(findings ? { findings } : {}),
            ...(prev?.pendingBuilderReply ? { pendingBuilderReply: prev.pendingBuilderReply } : {}),
            ...(prev?.builderReplyAttemptCount !== undefined
              ? { builderReplyAttemptCount: prev.builderReplyAttemptCount }
              : {}),
            ...(prev?.builderReply ? { builderReply: prev.builderReply } : {}),
            ...(prev?.fix ? { fix: prev.fix } : {}),
            startedSeq: prev?.startedSeq ?? entry.seq,
            completedSeq: entry.seq,
          });
          if (verdict === "APPROVE" && rHead && briefSha256) {
            reviewApproved = { round, headSha: rHead, briefSha256 };
          }
        }
        break;
      }
      case "review_loop_approved": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (
          round !== undefined &&
          typeof p.headSha === "string" &&
          p.headSha.length > 0 &&
          typeof p.briefSha256 === "string" &&
          p.briefSha256.length > 0
        ) {
          reviewApproved = {
            round,
            headSha: p.headSha,
            briefSha256: p.briefSha256,
            ...(p.clearedBySettledDismissals === true ? { clearedBySettledDismissals: true } : {}),
          };
        }
        break;
      }
      case "arbiter_ruling_recorded": {
        const rec = parseArbiterRulingRecord(entry);
        if (rec) {
          arbiterRulings.push(rec);
        }
        break;
      }
      case "decision_recorded": {
        const rec = parseRecordedDecisionRecord(entry);
        if (rec) {
          decisionsMade.push(rec);
        }
        break;
      }
      case "builder_reply_requested": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        const attempt =
          typeof p.attempt === "number" && Number.isInteger(p.attempt) && p.attempt >= 1 ? p.attempt : undefined;
        const clientRequestId = typeof p.clientRequestId === "string" && p.clientRequestId ? p.clientRequestId : undefined;
        if (round !== undefined && attempt !== undefined && clientRequestId) {
          const prev = reviewRounds.get(round);
          if (prev) {
            reviewRounds.set(round, {
              ...prev,
              pendingBuilderReply: {
                attempt,
                clientRequestId,
                ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
              },
              builderReplyAttemptCount: Math.max(prev.builderReplyAttemptCount ?? 0, attempt),
            });
          }
        }
        break;
      }
      case "builder_reply_rejected": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        const attempt =
          typeof p.attempt === "number" && Number.isInteger(p.attempt) && p.attempt >= 1 ? p.attempt : undefined;
        if (round !== undefined) {
          const prev = reviewRounds.get(round);
          if (prev) {
            const { pendingBuilderReply: _cleared, ...rest } = prev;
            reviewRounds.set(round, {
              ...rest,
              builderReplyAttemptCount: Math.max(prev.builderReplyAttemptCount ?? 0, attempt ?? 0),
            });
          }
        }
        break;
      }
      case "builder_reply_recorded": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (round !== undefined && Array.isArray(p.responses)) {
          const prev = reviewRounds.get(round);
          if (prev) {
            const { pendingBuilderReply: _cleared, ...rest } = prev;
            reviewRounds.set(round, {
              ...rest,
              builderReply: p.responses as ReadonlyArray<BuilderFindingResponse>,
            });
          }
        }
        break;
      }
      case "fix_completed": {
        const round = typeof p.round === "number" && Number.isInteger(p.round) && p.round >= 1 ? p.round : undefined;
        if (
          round !== undefined &&
          typeof p.previousHeadSha === "string" &&
          typeof p.newHeadSha === "string" &&
          typeof p.proofPassed === "boolean"
        ) {
          const prev = reviewRounds.get(round);
          const reviewContext = parsePersistedReviewContext(p.reviewContext);
          const fix: ReviewFixRecord = {
            previousHeadSha: p.previousHeadSha,
            newHeadSha: p.newHeadSha,
            proofPassed: p.proofPassed,
            ...(typeof p.failureReason === "string" ? { failureReason: p.failureReason } : {}),
            ...(reviewContext ? { reviewContext } : {}),
          };
          if (prev) {
            reviewRounds.set(round, { ...prev, fix });
          }
          if (fix.proofPassed && fix.newHeadSha) {
            reviewCurrentHeadSha = fix.newHeadSha;
          }
        }
        break;
      }
      case "stage_stopped": {
        if (typeof p.reason === "string" && p.reason.length > 0) {
          const stopRec: StageStopRecord = {
            stage: entry.stage,
            reason: p.reason,
            ...(typeof p.roundsUsed === "number" ? { roundsUsed: p.roundsUsed } : {}),
            ...(typeof p.headSha === "string" ? { headSha: p.headSha } : {}),
            ...(Array.isArray(p.openFindings) ? { openFindings: p.openFindings as ReadonlyArray<ReviewerFinding> } : {}),
            ...(typeof p.details === "object" && p.details !== null && !Array.isArray(p.details)
              ? { details: p.details as Readonly<Record<string, unknown>> }
              : {}),
            stoppedSeq: entry.seq,
            stoppedAt: entry.ts,
          };
          stopped = stopRec;
          if (entry.stage === "review") {
            reviewStopped = stopRec;
          }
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
      const priorProgress = stageProgress.get(pendingStage);
      nextAction = {
        kind: "run_stage",
        stage: pendingStage,
        transitionId: `${first.runId}:${pendingStage}:${attempt}`,
        clientRequestId: clientRequestIdForStage(first.runId, pendingStage),
        attempt,
        recovering: priorAttempts > 0,
        ...(priorProgress ? { progress: { ...priorProgress } } : {}),
      };
    } else {
      nextAction = { kind: "finalize_run", transitionId: `${first.runId}:complete` };
    }
  }

  const orderedReviewRounds = [...reviewRounds.values()].sort((a, b) => a.round - b.round);
  const reviewLoop: ReviewLoopRecord | undefined =
    orderedReviewRounds.length > 0 || reviewStopped !== undefined || reviewApproved !== undefined
      ? {
          ...(reviewMaxRounds !== undefined ? { maxRounds: reviewMaxRounds } : {}),
          ...(reviewBaseSha ? { baseSha: reviewBaseSha } : {}),
          ...(reviewCurrentHeadSha ? { currentHeadSha: reviewCurrentHeadSha } : {}),
          rounds: orderedReviewRounds,
          ...(reviewApproved ? { approved: reviewApproved } : {}),
          ...(reviewStopped ? { stopped: reviewStopped } : {}),
        }
      : undefined;

  const settledDismissals = arbiterRulings.filter(
    (r) => r.outcome === "dismissed" || r.outcome === "decided_for_builder",
  );

  return {
    state: {
      runId: first.runId,
      status,
      currentStage,
      completedStages: orderedCompleted,
      repoRoot,
      repoSlug,
      baseSha,
      projectId,
      lockPath,
      mcpUrl,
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
      checkers,
      ...(keyStage ? { keyStage } : {}),
      ...(reviewLoop ? { reviewLoop } : {}),
      arbiterRulings,
      settledDismissals,
      decisionsMade,
      ...(stopped ? { stopped } : {}),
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
