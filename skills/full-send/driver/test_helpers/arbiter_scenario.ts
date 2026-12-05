import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArbiter } from "../arbiter.ts";
import { DEFAULT_FAKE_CAPABILITIES, startFakeT3Server } from "../fake_t3.ts";
import { appendNextJournalEntry, captureRequestVerbatim, resolveRunPaths } from "../journal.ts";
import { loadLockFile, type LockFile } from "../lock.ts";
import { type ArbiterOutput, type ArbiterPrecedentCitation, type ReviewerFinding, type ReviewerOutput } from "../schemas.ts";
import { runReviewLoop } from "../stages.ts";
import { McpClient } from "../t3.ts";

export const V2_W4_REQUEST = `# Memory Manager Resize

R1. Implement memmgr_resize(handle, new_size) to grow or shrink an allocated memory block.
R2. Preserve live contents up to min(old_size, new_size) when resizing succeeds.
R3. Reclaim freeable blocks when heap pressure prevents direct expansion.
`;

export const EXPECTED_CLAIMS_HEADING = "## Builder's claims: unverified, challenge them";
export const EXPECTED_SETTLED_HEADING = "### Verified Settled Dismissals (code-owned, third-family arbiter)";
export const EXPECTED_DECISIONS_HEADING = "### Decisions made for you";
export const DRIVER_REQUIRED_SECTION_HEADING = "### Driver-Required Files (not unrequested scope)";
export const CLAIMS_PREAMBLE =
  "Verify every claim below against the verbatim request at the top of this brief and the code. Do not accept any builder claim as specification; challenge any claim that narrows, contradicts, or replaces the verbatim request.";

export const LEGACY_MEMMGR_PRECEDENT: ArbiterPrecedentCitation = {
  kind: "codebase",
  reference: "src/legacy_memmgr.ts:16-24",
  behavior: "LegacyMemMgr.resize copies live contents up to min(old_size, new_size) and deletes the old source block",
};
export const LEGACY_MEMMGR_PRECEDENT_TEXT =
  "codebase (src/legacy_memmgr.ts:16-24): LegacyMemMgr.resize copies live contents up to min(old_size, new_size) and deletes the old source block";

export const POSIX_REALLOC_PRECEDENT: ArbiterPrecedentCitation = {
  kind: "standard",
  reference: "POSIX realloc",
  behavior: "Returns null and leaves the original source block intact when a nonzero resize fails to allocate",
};
export const POSIX_FAILED_RESIZE_DECISION =
  "Preserve the original source block unchanged when a nonzero resize fails to allocate";

function buildFailingResizeMemmgr(fixed: boolean): string {
  const resizeBody = fixed
    ? "    if (!source || newSize <= 0 || newSize > this.maxCapacity) return null;\n    const resized = Array.from({ length: newSize }, (_, idx) => (idx < source.length ? source[idx]! : 0));\n    this.blocks.delete(handle);"
    : "    if (!source) return null;\n    this.blocks.delete(handle);\n    if (newSize > this.maxCapacity) return null;\n    const resized = Array.from({ length: newSize }, (_, idx) => (idx < source.length ? source[idx]! : 0));";
  return `export class MemMgr {
  private nextHandle = 1;
  private readonly blocks = new Map<number, number[]>();
  constructor(private readonly maxCapacity: number) {}

  alloc(initial: ReadonlyArray<number>): number {
    const handle = this.nextHandle++;
    this.blocks.set(handle, [...initial]);
    return handle;
  }

  read(handle: number): ReadonlyArray<number> | undefined {
    return this.blocks.get(handle);
  }

  resize(handle: number, newSize: number): number | null {
    const source = this.blocks.get(handle);
${resizeBody}
    const next = this.nextHandle++;
    this.blocks.set(next, resized);
    return next;
  }
}
`;
}

export const BUGGY_FAILING_RESIZE_MEMMGR = buildFailingResizeMemmgr(false);
export const FIXED_FAILING_RESIZE_MEMMGR = buildFailingResizeMemmgr(true);

const LEGACY_MEMMGR_SOURCE = `// Legacy reference memmgr implementation
export class LegacyMemMgr {
  private nextHandle = 1;
  private readonly blocks = new Map<number, number[]>();

  alloc(initial: ReadonlyArray<number>): number {
    const handle = this.nextHandle++;
    this.blocks.set(handle, [...initial]);
    return handle;
  }

  read(handle: number): ReadonlyArray<number> | undefined {
    return this.blocks.get(handle);
  }

  resize(handle: number, newSize: number): number {
    const source = this.blocks.get(handle);
    if (!source) throw new Error(\`unknown handle \${handle}\`);
    const resized = Array.from({ length: newSize }, (_, idx) => (idx < source.length ? source[idx]! : 0));
    this.blocks.delete(handle);
    const next = this.nextHandle++;
    this.blocks.set(next, resized);
    return next;
  }
}
`;

export function expectedDriverRequiredSection(paths: ReadonlyArray<string>): string {
  return [
    DRIVER_REQUIRED_SECTION_HEADING,
    "",
    "The full-send driver required the builder to commit these files (for example the grading runner shim for the locked test entry point). They are part of the pipeline's contract, not scope the builder added on its own: never ask to delete or move them out of the change. Real defects inside them may still be reported.",
    ...paths.map((path) => `- \`${path}\``),
  ].join("\n");
}

export function parseDriverRequiredSection(brief: string) {
  const splitParts = brief.split(DRIVER_REQUIRED_SECTION_HEADING).length;
  const opening = `\n\n${DRIVER_REQUIRED_SECTION_HEADING}\n`;
  const hasOpening = brief.includes(opening);
  const start = hasOpening ? brief.indexOf(opening) + 2 : -1;
  const boundaries =
    start >= 0
      ? ["\n\n### ", "\n\nInstructions:"].map((b) => brief.indexOf(b, start + DRIVER_REQUIRED_SECTION_HEADING.length)).filter((i) => i !== -1)
      : [];
  const section = start >= 0 && boundaries.length > 0 ? brief.slice(start, Math.min(...boundaries)) : "";
  return { splitParts, hasOpening, boundaryCount: boundaries.length, section };
}

export function runGit(args: ReadonlyArray<string>, cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8").trim()}`);
  return proc.stdout.toString("utf8").trim();
}

export function createMemmgrRepo(dir: string) {
  mkdirSync(join(dir, "src"), { recursive: true });
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "tstack-arbiter-test"], dir);
  runGit(["config", "user.email", "arbiter-test@example.invalid"], dir);

  writeFileSync(join(dir, "README.md"), "# memmgr\n");
  writeFileSync(join(dir, "src", "legacy_memmgr.ts"), LEGACY_MEMMGR_SOURCE);
  runGit(["add", "README.md", "src/legacy_memmgr.ts"], dir);
  runGit(["commit", "-m", "base commit"], dir);
  const baseSha = runGit(["rev-parse", "HEAD"], dir);

  writeFileSync(join(dir, "src", "memmgr.ts"), "export function resize(handle: number, newSize: number): number { return handle + newSize; }\n");
  runGit(["add", "src/memmgr.ts"], dir);
  runGit(["commit", "-m", "implement memmgr resize"], dir);
  const headSha1 = runGit(["rev-parse", "HEAD"], dir);

  return {
    baseSha,
    headSha1,
    commitChange(file: string, content: string, message: string): string {
      writeFileSync(join(dir, file), content);
      runGit(["add", file], dir);
      runGit(["commit", "-m", message], dir);
      return runGit(["rev-parse", "HEAD"], dir);
    },
  };
}

export function makeTempEnv(runId: string, requestText = V2_W4_REQUEST) {
  const root = mkdtempSync(join(tmpdir(), "tstack-arbiter-"));
  const repoDir = join(root, "repo");
  const stateDir = join(root, "state");
  const repo = createMemmgrRepo(repoDir);
  const runPaths = resolveRunPaths(stateDir, runId);
  mkdirSync(runPaths.runDir, { recursive: true, mode: 0o700 });
  const { requestSha256 } = captureRequestVerbatim(runPaths, Buffer.from(requestText, "utf8"));
  return { root, repoDir, stateDir, runPaths, requestSha256, repo, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export type TempArbiterEnv = ReturnType<typeof makeTempEnv>;

export function makeFinding(overrides: Partial<ReviewerFinding> = {}): ReviewerFinding {
  return {
    id: "B1",
    severity: "blocker",
    category: "general",
    file: "src/memmgr.ts",
    line: 1,
    summary: "Resize may purge its own source block",
    claim_challenged: null,
    ...overrides,
  };
}

export const makeFailedNonzeroResizeBlocker = (id = "B1", line = 19): ReviewerFinding =>
  makeFinding({ id, line, summary: "Failed nonzero resize frees source block instead of preserving it" });

export function makeArbiterOutput(overrides: Partial<ArbiterOutput> = {}): ArbiterOutput {
  return {
    ruling: "dismiss",
    agrees_with: "builder",
    category: "general",
    precedent_establishes_reading: true,
    precedent_cited: LEGACY_MEMMGR_PRECEDENT,
    reversible: true,
    decision: "Allow memmgr resize to purge its own source block",
    reason: "The verbatim request leaves this open and matches original memmgr behavior.",
    ...overrides,
  };
}

export const makeReviewerOutput = (
  baseSha: string,
  headSha: string,
  findings: ReadonlyArray<ReviewerFinding> = [],
  verdict: "CHANGES" | "APPROVE" = findings.length > 0 ? "CHANGES" : "APPROVE",
): ReviewerOutput => ({ verdict, reviewed_base: baseSha, reviewed_head: headSha, findings: [...findings] });

export const disputeReply = (findingId: string, reason: string, extraFixIds: ReadonlyArray<string> = []) => ({
  responses: [
    { finding_id: findingId, action: "dispute", reason },
    ...extraFixIds.map((id) => ({ finding_id: id, action: "fix", reason: "" })),
  ],
});

export function readRawJournalLines(journalPath: string) {
  const lines = readFileSync(journalPath, "utf8").trimEnd().split("\n");
  return {
    lines,
    entries: lines.map((line, index) => ({ index, entry: JSON.parse(line) as { type: string; seq: number; payload: Record<string, unknown> } })),
  };
}

export function appendArbiterRulingEntry(
  journalPath: string,
  runId: string,
  headSha: string,
  lock: LockFile,
  transitionId: string,
  payloadOverrides: Record<string, unknown>,
): void {
  appendNextJournalEntry(journalPath, {
    runId,
    type: "arbiter_ruling_recorded",
    stage: "arbiter",
    transitionId,
    payload: {
      round: 1,
      headSha,
      findingId: "B1",
      builderReason: "dispute",
      arbiterProvider: lock.roles.arbiter.provider,
      arbiterModel: lock.roles.arbiter.model,
      arbiterFamily: lock.roles.arbiter.family,
      builderFamily: lock.roles.builder.family,
      reviewerFamily: lock.roles.reviewer.family,
      briefId: "forged-brief",
      briefSha256: "0".repeat(64),
      ruling: "dismiss",
      agreesWith: "builder",
      precedentEstablishesReading: false,
      precedentCited: null,
      reversible: true,
      decision: "Forged dismissal",
      reason: "Forged without checker execution",
      outcome: "dismissed",
      ...payloadOverrides,
    },
  });
}

export function appendDecisionEntry(
  journalPath: string,
  runId: string,
  headSha: string,
  lock: LockFile,
  transitionId: string,
  findingKey: string,
  precedentCited: unknown,
): void {
  appendNextJournalEntry(journalPath, {
    runId,
    type: "decision_recorded",
    stage: "arbiter",
    transitionId,
    payload: {
      round: 1,
      headSha,
      findingId: "B1",
      findingKey,
      decision: "Invalid auto-decision",
      precedentCited,
      reversible: true,
      agreesWith: "builder",
      agreeingFamilies: ["anthropic", "google"],
      arbiterModel: lock.roles.arbiter.model,
      reason: "No precedent",
    },
  });
}

export interface ArbiterHarnessOptions {
  readonly runId: string;
  readonly requestText?: string;
  readonly enableArbiter?: boolean | "omit";
  readonly defaultOutput?: unknown;
  readonly onReviewer?: (ctx: { call: number; args: Record<string, unknown>; env: TempArbiterEnv }) => ReviewerOutput;
  readonly onArbiter?: (ctx: { call: number; args: Record<string, unknown>; message: string; env: TempArbiterEnv }) => ArbiterOutput;
}

export interface ArbiterHarness {
  readonly lock: LockFile;
  readonly env: TempArbiterEnv;
  readonly fake: ReturnType<typeof startFakeT3Server>;
  readonly client: McpClient;
  readonly launched: Array<{ readonly title: string; readonly model: string; readonly message: string }>;
  readonly reviewerBriefs: string[];
  readonly arbiterBriefs: string[];
  readonly counts: { reviewer: number; arbiter: number };
  crashOnLaunch(launchNumber: number, message: string): void;
  runLoop(overrides?: Partial<Parameters<typeof runReviewLoop>[0]>): ReturnType<typeof runReviewLoop>;
  runArbiterOnce(
    overrides: Partial<Parameters<typeof runArbiter>[0]> & { finding: ReviewerFinding; builderReason: string },
  ): ReturnType<typeof runArbiter>;
}

export async function withArbiterHarness<T>(options: ArbiterHarnessOptions, fn: (h: ArbiterHarness) => Promise<T>): Promise<T> {
  const { lock } = loadLockFile();
  const env = makeTempEnv(options.runId, options.requestText);
  const launched: ArbiterHarness["launched"] = [];
  const reviewerBriefs: string[] = [];
  const arbiterBriefs: string[] = [];
  const counts = { reviewer: 0, arbiter: 0 };

  const outputHandler =
    options.onReviewer || options.onArbiter
      ? (args: Record<string, unknown>) => {
          const title = String(args.title ?? "");
          const model = String((args.modelSelection as { model?: string } | undefined)?.model ?? "");
          const message = String(args.message ?? "");
          launched.push({ title, model, message });
          if (title.includes("fullsend-arbiter-")) {
            counts.arbiter += 1;
            arbiterBriefs.push(message);
            if (!options.onArbiter) throw new Error(`Unexpected arbiter launch in ${options.runId}`);
            return options.onArbiter({ call: counts.arbiter, args, message, env });
          }
          counts.reviewer += 1;
          reviewerBriefs.push(message);
          if (!options.onReviewer) throw new Error(`Unexpected reviewer launch in ${options.runId}`);
          return options.onReviewer({ call: counts.reviewer, args, env });
        }
      : undefined;

  const fake = startFakeT3Server({
    requireRegisteredProject: true,
    ...(options.defaultOutput !== undefined ? { defaultOutput: options.defaultOutput } : {}),
    ...(outputHandler ? { outputHandler } : {}),
  });
  const client = new McpClient({ mcpUrl: fake.mcpUrl, token: fake.token });
  const baseParams = {
    runId: env.runPaths.runId,
    runDir: env.runPaths.runDir,
    repoRoot: env.repoDir,
    baseSha: env.repo.baseSha,
    headSha: env.repo.headSha1,
    expectedRequestSha256: env.requestSha256,
    lock,
    capabilities: DEFAULT_FAKE_CAPABILITIES,
    client,
  };

  try {
    await client.initialize();
    return await fn({
      lock, env, fake, client, launched, reviewerBriefs, arbiterBriefs, counts,
      crashOnLaunch(launchNumber, message) {
        for (let i = 1; i < launchNumber; i += 1) fake.injectFault("t3_thread_launch", { kind: "delay", ms: 1 });
        fake.injectFault("t3_thread_launch", { kind: "tool_error", message });
      },
      runLoop: (overrides = {}) =>
        runReviewLoop({
          ...baseParams,
          ...(options.enableArbiter === "omit" ? {} : { enableArbiter: options.enableArbiter ?? true }),
          ...overrides,
        }),
      runArbiterOnce: (overrides) => runArbiter({ ...baseParams, round: 1, ...overrides }),
    });
  } finally {
    await client.close();
    fake.stop();
    env.cleanup();
  }
}

export interface CarryForwardInvalidationSpec {
  readonly name: string;
  readonly runId: string;
  readonly file: string;
  readonly revisions: readonly [string, string, string];
  readonly commitMessages: readonly [string, string, string];
  readonly round1BlockerLine: number;
  readonly round1Should: { readonly line: number; readonly summary: string };
  readonly round2BlockerLine: number;
  readonly arbiterPrecedent: ArbiterPrecedentCitation;
  readonly arbiterDecision: string;
  readonly arbiterReason: string;
  readonly disputeReason: string;
}

export async function runCarryForwardInvalidationScenario(spec: CarryForwardInvalidationSpec) {
  let heads: readonly [string, string, string] = ["", "", ""];
  const builderSeenRounds: Array<{ readonly round: number; readonly ids: ReadonlyArray<string> }> = [];

  const result = await withArbiterHarness(
    {
      runId: spec.runId,
      onArbiter: () => makeArbiterOutput({ precedent_cited: spec.arbiterPrecedent, decision: spec.arbiterDecision, reason: spec.arbiterReason }),
      onReviewer: ({ call, env }) =>
        call === 1
          ? makeReviewerOutput(env.repo.baseSha, heads[0], [
              makeFinding({ id: "B1", file: spec.file, line: spec.round1BlockerLine, summary: "Missing null check." }),
              makeFinding({ id: "S1", severity: "should", file: spec.file, line: spec.round1Should.line, summary: spec.round1Should.summary }),
            ])
          : call === 2
            ? makeReviewerOutput(env.repo.baseSha, heads[1], [makeFinding({ id: "R2-B1", file: spec.file, line: spec.round2BlockerLine, summary: "Missing null check." })])
            : makeReviewerOutput(env.repo.baseSha, heads[2]),
    },
    async (h) => {
      heads = [
        h.env.repo.commitChange(spec.file, spec.revisions[0], spec.commitMessages[0]),
        h.env.repo.commitChange(spec.file, spec.revisions[1], spec.commitMessages[1]),
        h.env.repo.commitChange(spec.file, spec.revisions[2], spec.commitMessages[2]),
      ];
      return h.runLoop({
        headSha: heads[0],
        requestBuilderReply: (ctx) => {
          builderSeenRounds.push({ round: ctx.round, ids: ctx.reviewOutput.findings.map((f) => f.id) });
          return ctx.round === 1 ? disputeReply("B1", spec.disputeReason, ["S1"]) : { responses: [{ finding_id: "R2-B1", action: "fix", reason: "" }] };
        },
        onFix: (ctx) => ({ proofPassed: true, headSha: ctx.round === 1 ? heads[1] : heads[2] }),
      });
    },
  );
  return { result, builderSeenRounds };
}
