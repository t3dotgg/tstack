/**
 * Blind differential harness against base.
 *
 * Key stage: key writer A writes a seeded scenario harness plus `allowed.json` (the observations the
 * request may change), hidden from the builder like the oracles. Base runs twice and must match.
 * Key writer B reviews the allowed list; code diffs the two lists and only disagreeing rows go to the
 * arbiter. A "not_applicable" answer stands only when the arbiter agrees.
 *
 * Verify stage: after every build or fix commit, before review, code runs the harness on base (cached)
 * and the candidate, masks allowed changes, groups the rest into signatures (op class + observation)
 * and sends them back to the builder as a fix turn that never spends a review round.
 */

import { type ExecFileException, execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { assembleBrief } from "./brief.ts";
import { runChecker } from "./checker.ts";
import { isRecord } from "./codec.ts";
import type { JournalEntry, ReplayedRunState } from "./journal_events.ts";
import { parseJournalFile, sha256Bytes, writeFileAtomic } from "./journal.ts";
import { checkLockArbiterIndependence, getSlotConfig, type LockFile } from "./lock.ts";
import { assertThirdFamilyKeyArbiter } from "./stages.ts";
import type { McpToolCaller, OrchestratorCapabilities } from "./t3.ts";

export const HARNESS_MAX_FIX_ATTEMPTS = 3;
const HARNESS_RUN_TIMEOUT_MS = 15 * 60_000;
const ABSENT = "<absent>";

// --- Pure comparison -------------------------------------------------------------------------

export interface HarnessLine {
  readonly seed: number;
  readonly step: number;
  readonly op: string;
  /** Step command/arguments/input (any JSON value). Optional only for legacy harnesses written before #113. */
  readonly input?: unknown;
  readonly obs: Readonly<Record<string, unknown>>;
}

export interface AllowedRow {
  readonly obs: string;
  readonly when_op: ReadonlyArray<string> | "always";
}

/** One exact difference: op class, step input (when recorded), observation, base value and candidate value. The unit an arbiter rules on. */
export interface HarnessVariant {
  readonly key: string;
  readonly signature: string;
  readonly op: string;
  readonly obs: string;
  readonly input?: unknown;
  readonly base: unknown;
  readonly candidate: unknown;
  /** The (seed, step) keys where this variant differs unmasked on this head. */
  readonly steps: ReadonlyArray<string>;
  /** Whether the observation exists on each side; `base`/`candidate` show a missing one as "<absent>". */
  readonly basePresent: boolean;
  readonly candidatePresent: boolean;
  /** When this difference is a carried-state transition failure, the previous step's values on each side. */
  readonly basePrevPresent?: boolean;
  readonly basePrev?: unknown;
  readonly candidatePrevPresent?: boolean;
  readonly candidatePrev?: unknown;
}

/** A signature with more distinct output transitions (base -> candidate) than this is never exemptible; it goes to the builder. */
export const HARNESS_MAX_RULED_VARIANTS = 5;
/** Maximum variants sent in a single arbiter call; larger unruled sets are split into batches. */
export const HARNESS_ARBITER_BATCH_SIZE = 20;
/** A variant whose input, base, candidate or carried previous value is longer than this (canonical JSON) is never exemptible. */
export const HARNESS_MAX_RULED_VALUE_CHARS = 8000;

export interface HarnessSignature {
  readonly signature: string;
  readonly op: string;
  readonly obs: string;
  /** True only for harness-level structural mismatches (<step>, <op>, <input>), never for ordinary observations in obs. */
  readonly structural: boolean;
  readonly count: number;
  /** Distinct unmasked variants (all of them for non-structural signatures within HARNESS_MAX_RULED_VARIANTS output transitions). */
  readonly variants: ReadonlyArray<HarnessVariant>;
  /** Distinct variants (including input), including ones masked by an arbiter's exemption. */
  readonly variantCount: number;
  /** Distinct output transitions (base -> candidate), including ones masked by an arbiter's exemption. */
  readonly outputVariantCount: number;
  readonly example: {
    readonly seed: number;
    readonly step: number;
    readonly ops: ReadonlyArray<string>;
    readonly input?: unknown;
    readonly base: unknown;
    readonly candidate: unknown;
    readonly basePrev?: unknown;
    readonly candidatePrev?: unknown;
  };
}

export interface HarnessComparison {
  readonly diffCount: number;
  readonly maskedCount: number;
  readonly signatures: ReadonlyArray<HarnessSignature>;
}

function canonical(value: unknown): string {
  if (value === undefined) return ABSENT;
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Normalize a finite decimal JSON number literal to canonical `(neg, digits, exp10)` to detect IEEE-754 rounding. */
function normalizeDecimalLiteral(raw: string): string | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(raw);
  if (!m) return null;
  const neg = m[1] === "-";
  const intPart = m[2]!;
  const fracPart = m[3] ?? "";
  let digits = `${intPart}${fracPart}`.replace(/^0+/u, "");
  if (!digits) return "0";
  const exp = m[4] ? Number.parseInt(m[4], 10) : 0;
  if (!Number.isSafeInteger(exp)) return null;
  const trailing = /0+$/u.exec(digits)?.[0].length ?? 0;
  digits = digits.slice(0, digits.length - trailing);
  const exp10 = exp - fracPart.length + trailing;
  return `${neg ? "-" : ""}${digits}e${exp10}`;
}

function isLossyJsonNumber(source: string | undefined, value: number): boolean {
  if (!Number.isFinite(value)) return true;
  if (Object.is(value, -0)) return true;
  // Integers outside the safe IEEE-754 range (including 2^53 = 9007199254740992) cannot keep adjacent integers distinct.
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return true;
  if (source === undefined) return false;
  const srcNorm = normalizeDecimalLiteral(source);
  const valNorm = normalizeDecimalLiteral(String(value));
  return srcNorm === null || valNorm === null || srcNorm !== valNorm;
}

type JsonReviverWithSource = (this: unknown, key: string, value: unknown, context?: { readonly source?: string }) => unknown;

export function parseHarnessOutput(stdout: string, opts: { readonly requireInput?: boolean } = {}): HarnessLine[] {
  const lines: HarnessLine[] = [];
  const seen = new Set<string>();
  stdout.split("\n").forEach((raw, idx) => {
    const text = raw.trim();
    if (!text) return;
    const lossyProps = new WeakMap<object, Set<string>>();
    const markLossy = (holder: unknown, key: string) => {
      if (holder === null || typeof holder !== "object") return;
      let set = lossyProps.get(holder);
      if (!set) {
        set = new Set();
        lossyProps.set(holder, set);
      }
      set.add(key);
    };
    const reviver: JsonReviverWithSource = function (key, value, context) {
      if (typeof value === "number" && isLossyJsonNumber(context?.source, value)) {
        markLossy(this, key);
      } else if (value !== null && typeof value === "object" && lossyProps.has(value)) {
        markLossy(this, key);
      }
      return value;
    };
    let parsed: unknown;
    try {
      parsed = (JSON.parse as (input: string, reviver: JsonReviverWithSource) => unknown)(text, reviver);
    } catch {
      throw new Error(`harness output line ${idx + 1} is not JSON: ${text.slice(0, 120)}`);
    }
    if (
      !isRecord(parsed) ||
      !Number.isInteger(parsed.seed) ||
      !Number.isInteger(parsed.step) ||
      typeof parsed.op !== "string" ||
      !parsed.op ||
      !isRecord(parsed.obs)
    ) {
      throw new Error(`harness output line ${idx + 1} must be {"seed":int,"step":int,"op":string,"input":<json>,"obs":object}`);
    }
    const hasInput = Object.hasOwn(parsed, "input");
    if (opts.requireInput && !hasInput) {
      throw new Error(`harness output line ${idx + 1} must include "input" (the step's command/arguments/input): {"seed":int,"step":int,"op":string,"input":<json>,"obs":object}`);
    }
    if (hasInput && lossyProps.get(parsed)?.has("input")) {
      throw new Error(`harness output line ${idx + 1} input contains a number that loses precision or signed zero (-0) in JSON; encode large integers and signed zeros as strings`);
    }
    const key = `${parsed.seed}:${parsed.step}`;
    if (seen.has(key)) throw new Error(`harness output repeats seed ${parsed.seed} step ${parsed.step}`);
    seen.add(key);
    lines.push({
      seed: parsed.seed as number,
      step: parsed.step as number,
      op: parsed.op,
      ...(hasInput ? { input: parsed.input } : {}),
      obs: parsed.obs,
    });
  });
  if (lines.length === 0) throw new Error("harness printed no JSONL observations");
  return lines;
}

function isAllowed(allowed: ReadonlyArray<AllowedRow>, obs: string, op: string): boolean {
  return allowed.some((r) => r.obs === obs && (r.when_op === "always" || r.when_op.includes(op)));
}

/** Observations named with this prefix are persistent state (e.g. `state.tally`), not a per-command result. */
export const HARNESS_STATE_PREFIX = "state.";

/**
 * Compare per (seed, step); unmasked differences are grouped by op class + observation name.
 * Scenarios are stateful: once a persistent-state observation (`state.*`) differs in an allowed way, later steps of
 * the same seed carry that allowance until candidate and base match again, checking each step's state transition
 * (`prev -> curr`) against base instead of blindly masking it. Per-command observations (exit codes, output) are
 * never carried forward.
 */
function harnessVariantKey(
  op: string,
  obs: string,
  input: unknown,
  base: unknown,
  candidate: unknown,
  prev?: { readonly base: unknown; readonly cand: unknown },
): string {
  return canonical({
    op,
    obs,
    ...(input !== undefined ? { input: canonical(input) } : {}),
    ...(prev ? { basePrev: canonical(prev.base), candidatePrev: canonical(prev.cand) } : {}),
    base: canonical(base),
    candidate: canonical(candidate),
  });
}

/** An observation is present only as an own property; an inherited name such as `constructor` is absent. */
function ownObs(obs: Readonly<Record<string, unknown>>, name: string): unknown {
  return Object.hasOwn(obs, name) ? obs[name] : undefined;
}

interface JsonObjectRep {
  readonly rep: "object" | "json_string";
  readonly obj: Readonly<Record<string, unknown>>;
}

function asJsonObject(value: unknown): JsonObjectRep | undefined {
  if (isRecord(value)) return { rep: "object", obj: value };
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? { rep: "json_string", obj: parsed } : undefined;
  } catch {
    return undefined;
  }
}

type StateKind =
  | { readonly kind: "absent" }
  | { readonly kind: "obj"; readonly rep: "object" | "json_string"; readonly obj: Readonly<Record<string, unknown>> }
  | { readonly kind: "opaque" };

function classifyState(value: unknown): StateKind {
  if (value === undefined) return { kind: "absent" };
  const parsed = asJsonObject(value);
  if (parsed) return { kind: "obj", rep: parsed.rep, obj: parsed.obj };
  return { kind: "opaque" };
}

function numericDelta(prev: unknown, curr: unknown): number | undefined {
  const pNum = typeof prev === "number" && Number.isFinite(prev);
  const cNum = typeof curr === "number" && Number.isFinite(curr);
  if (pNum && cNum) {
    const d = curr - prev;
    return Number.isFinite(d) ? d : undefined;
  }
  if (prev === undefined && cNum) return curr;
  if (pNum && curr === undefined) return -prev;
  return undefined;
}

function deltasEqual(a: number, b: number): boolean {
  if (a === b) return true;
  if (Number.isInteger(a) && Number.isInteger(b)) return false;
  if ((a > 0 && b < 0) || (a < 0 && b > 0)) return false;
  return Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
}

type ArrayTransitionOp =
  | { readonly op: "append" | "prepend"; readonly items: ReadonlyArray<string> }
  | { readonly op: "pop" | "shift"; readonly count: number }
  | { readonly op: "reverse" };

function arrayTransitionOp(prev: unknown, curr: unknown): ReadonlyArray<ArrayTransitionOp> | undefined {
  if (prev !== undefined && !Array.isArray(prev)) return undefined;
  if (curr !== undefined && !Array.isArray(curr)) return undefined;
  if (prev === undefined && curr === undefined) return undefined;
  const p = (prev ?? []).map(canonical);
  const c = (curr ?? []).map(canonical);
  const ops: ArrayTransitionOp[] = [];
  if (c.length > p.length) {
    if (p.every((v, i) => c[i] === v)) {
      ops.push({ op: "append", items: c.slice(p.length) });
    }
    const offset = c.length - p.length;
    if (p.every((v, i) => c[offset + i] === v)) {
      ops.push({ op: "prepend", items: c.slice(0, offset) });
    }
  } else if (p.length > c.length) {
    const count = p.length - c.length;
    if (c.every((v, i) => p[i] === v)) {
      ops.push({ op: "pop", count });
    }
    if (c.every((v, i) => p[count + i] === v)) {
      ops.push({ op: "shift", count });
    }
  } else if (p.length > 0 && p.some((v, i) => c[i] !== v) && p.every((v, i) => c[p.length - 1 - i] === v)) {
    ops.push({ op: "reverse" });
  }
  return ops.length > 0 ? ops : undefined;
}

function objectTransitionsMatch(
  bPrev: Readonly<Record<string, unknown>>,
  bCurr: Readonly<Record<string, unknown>>,
  cPrev: Readonly<Record<string, unknown>>,
  cCurr: Readonly<Record<string, unknown>>,
): boolean {
  const keys = new Set([
    ...Object.keys(bPrev),
    ...Object.keys(bCurr),
    ...Object.keys(cPrev),
    ...Object.keys(cCurr),
  ]);
  for (const key of keys) {
    const bp = ownObs(bPrev, key);
    const bc = ownObs(bCurr, key);
    const cp = ownObs(cPrev, key);
    const cc = ownObs(cCurr, key);
    const bpCanon = canonical(bp);
    const bcCanon = canonical(bc);
    const cpCanon = canonical(cp);
    const ccCanon = canonical(cc);
    const bChanged = bpCanon !== bcCanon;
    const cChanged = cpCanon !== ccCanon;
    if (!bChanged && !cChanged) continue;
    if (!bChanged) return false;
    if (!cChanged) {
      if (bcCanon === ccCanon && (bc === undefined || bc === "" || bc === null)) continue;
      return false;
    }
    if (bpCanon === cpCanon && bcCanon === ccCanon) continue;

    if (isRecord(bc) && isRecord(cc) && (bp === undefined || isRecord(bp)) && (cp === undefined || isRecord(cp))) {
      if (objectTransitionsMatch(bp ?? {}, bc, cp ?? {}, cc)) continue;
      return false;
    }

    if (typeof bp === "number" || typeof bc === "number" || typeof cp === "number" || typeof cc === "number") {
      const bDelta = numericDelta(bp, bc);
      const cDelta = numericDelta(cp, cc);
      if (bDelta !== undefined && cDelta !== undefined) {
        if (bDelta !== 0 && cDelta !== 0 && deltasEqual(bDelta, cDelta)) continue;
        return false;
      }
    }

    if (
      (Array.isArray(bp) || Array.isArray(bc) || Array.isArray(cp) || Array.isArray(cc)) &&
      (bp === undefined || Array.isArray(bp)) &&
      (bc === undefined || Array.isArray(bc)) &&
      (cp === undefined || Array.isArray(cp)) &&
      (cc === undefined || Array.isArray(cc))
    ) {
      const bArr = arrayTransitionOp(bp, bc);
      const cArr = arrayTransitionOp(cp, cc);
      if (bArr && cArr) {
        const cSet = new Set(cArr.map(canonical));
        if (bArr.some((op) => cSet.has(canonical(op)))) continue;
      }
      return false;
    }

    if (bcCanon === ccCanon) continue;
    return false;
  }
  return true;
}

/**
 * Compare a step's state transition (`prev -> curr`) while an allowed `state.*` difference is carried.
 * Plain JSON objects (direct or JSON-encoded strings, treating absent as `{}`) are compared key-by-key;
 * opaque values compare whether the step changed the state at all.
 */
function stateTransitionMatches(bPrev: unknown, bCurr: unknown, cPrev: unknown, cCurr: unknown): boolean {
  const bChanged = canonical(bCurr) !== canonical(bPrev);
  const cChanged = canonical(cCurr) !== canonical(cPrev);
  if (!bChanged && !cChanged) return true;
  if (!bChanged) return false;
  const states = [bPrev, bCurr, cPrev, cCurr].map(classifyState);
  if (states.some((s) => s.kind === "obj")) {
    if (states.some((s) => s.kind === "opaque")) return false;
    let rep: "object" | "json_string" | undefined;
    for (const s of states) {
      if (s.kind !== "obj") continue;
      if (rep === undefined) rep = s.rep;
      else if (rep !== s.rep) return false;
    }
    const [bpo, bco, cpo, cco] = states.map((s) => (s.kind === "obj" ? s.obj : {}));
    return objectTransitionsMatch(bpo!, bco!, cpo!, cco!);
  }
  if (cChanged) return true;
  return canonical(bCurr) === canonical(cCurr) && (bCurr === "" || bCurr === undefined);
}

/**
 * `exempt` maps each variant key an arbiter allowed to the (seed, step) keys it covered on the ruled head. Only that
 * variant at those steps is masked, and only in a signature that is not structural and has at most
 * HARNESS_MAX_RULED_VARIANTS distinct output transitions (base -> candidate). The same variant at any other step stays a difference.
 */
export function compareHarnessRuns(
  base: ReadonlyArray<HarnessLine>,
  candidate: ReadonlyArray<HarnessLine>,
  allowed: ReadonlyArray<AllowedRow>,
  exempt: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): HarnessComparison {
  const order = (a: HarnessLine, b: HarnessLine) => a.seed - b.seed || a.step - b.step;
  const baseSorted = [...base].sort(order);
  const candByKey = new Map(candidate.map((l) => [`${l.seed}:${l.step}`, l]));
  const baseKeys = new Set(baseSorted.map((l) => `${l.seed}:${l.step}`));
  const opsBySeed = new Map<number, string[]>();
  const sigs = new Map<string, { signature: string; op: string; obs: string; structural: boolean; count: number; variants: Map<string, HarnessVariant & { steps: string[] }>; example: HarnessSignature["example"] }>();
  let maskedCount = 0;
  const carriedBySeed = new Map<number, Map<string, { readonly base: unknown; readonly cand: unknown }>>();
  // Differences are collected first: whether an exemption applies depends on the signature's total output-transition count.
  const pending: Array<{
    stepKey: string;
    op: string;
    obs: string;
    structural: boolean;
    seed: number;
    step: number;
    opsLen: number;
    input: unknown;
    b: unknown;
    c: unknown;
    prev?: { readonly base: unknown; readonly cand: unknown };
    key: string;
  }> = [];
  const variantsBySig = new Map<string, Set<string>>();
  const outputVariantsBySig = new Map<string, Set<string>>();

  // Signatures are grouped by (op, obs, structural); the joined string is only for display, since an op or obs may contain " -> " or match a structural label like "<input>".
  const sigId = (op: string, obs: string, structural: boolean) => JSON.stringify([op, obs, structural]);
  const record = (
    stepKey: string,
    op: string,
    obs: string,
    seed: number,
    step: number,
    input: unknown,
    b: unknown,
    c: unknown,
    structural: boolean,
    prev?: { readonly base: unknown; readonly cand: unknown },
  ) => {
    const key = harnessVariantKey(op, obs, input, b, c, prev);
    const outputKey = canonical({
      ...(prev ? { basePrev: canonical(prev.base), candidatePrev: canonical(prev.cand) } : {}),
      base: canonical(b),
      candidate: canonical(c),
    });
    const id = sigId(op, obs, structural);
    const keys = variantsBySig.get(id);
    if (keys) keys.add(key);
    else variantsBySig.set(id, new Set([key]));
    const outKeys = outputVariantsBySig.get(id);
    if (outKeys) outKeys.add(outputKey);
    else outputVariantsBySig.set(id, new Set([outputKey]));
    pending.push({
      stepKey, op, obs, structural, seed, step, opsLen: opsBySeed.get(seed)?.length ?? 0,
      input, b, c, ...(prev ? { prev } : {}), key,
    });
  };

  for (const b of baseSorted) {
    const seedOps = opsBySeed.get(b.seed) ?? [];
    seedOps.push(b.op);
    opsBySeed.set(b.seed, seedOps);
    const stepKey = `${b.seed}:${b.step}`;
    const c = candByKey.get(stepKey);
    if (!c) {
      record(stepKey, b.op, "<step>", b.seed, b.step, b.input, "present", undefined, true);
      continue;
    }
    if (c.op !== b.op) {
      record(stepKey, b.op, "<op>", b.seed, b.step, b.input, b.op, c.op, true);
      continue;
    }
    if (canonical(b.input) !== canonical(c.input)) {
      record(stepKey, b.op, "<input>", b.seed, b.step, b.input, b.input, c.input, true);
      continue;
    }
    const initialCarried = carriedBySeed.get(b.seed);
    const obsNames = new Set([
      ...Object.keys(b.obs),
      ...Object.keys(c.obs),
      ...(initialCarried ? initialCarried.keys() : []),
    ]);
    for (const name of obsNames) {
      const carried = carriedBySeed.get(b.seed);
      const bv = ownObs(b.obs, name);
      const cv = ownObs(c.obs, name);
      if (canonical(bv) === canonical(cv)) {
        if (carried?.has(name) && !isAllowed(allowed, name, b.op)) {
          const prev = carried.get(name)!;
          carried.delete(name);
          if (!stateTransitionMatches(prev.base, bv, prev.cand, cv)) {
            record(stepKey, b.op, name, b.seed, b.step, b.input, bv, cv, false, prev);
          } else {
            maskedCount++;
          }
          continue;
        }
        carried?.delete(name); // states converged again: a later divergence is new
        continue;
      }
      if (isAllowed(allowed, name, b.op)) {
        maskedCount++;
        if (name.startsWith(HARNESS_STATE_PREFIX)) {
          if (carried) carried.set(name, { base: bv, cand: cv });
          else carriedBySeed.set(b.seed, new Map([[name, { base: bv, cand: cv }]]));
        }
        continue;
      }
      let prevCarried: { readonly base: unknown; readonly cand: unknown } | undefined;
      if (carried) {
        const prev = carried.get(name);
        if (prev) {
          carried.set(name, { base: bv, cand: cv });
          if (stateTransitionMatches(prev.base, bv, prev.cand, cv)) {
            maskedCount++;
            continue;
          }
          prevCarried = prev;
        }
      }
      record(stepKey, b.op, name, b.seed, b.step, b.input, bv, cv, false, prevCarried);
    }
  }
  for (const c of [...candidate].sort(order)) {
    const stepKey = `${c.seed}:${c.step}`;
    if (baseKeys.has(stepKey)) continue;
    record(`cand:${stepKey}`, c.op, "<step>", c.seed, c.step, c.input, undefined, "present", true);
  }

  const differingSteps = new Set<string>();
  for (const d of pending) {
    const signature = `${d.op} -> ${d.obs}`;
    const id = sigId(d.op, d.obs, d.structural);
    const outputVariantCount = outputVariantsBySig.get(id)!.size;
    if (!d.structural && outputVariantCount <= HARNESS_MAX_RULED_VARIANTS && exempt.get(d.key)?.has(d.stepKey)) {
      maskedCount++;
      continue;
    }
    differingSteps.add(d.stepKey);
    const base = d.b === undefined ? ABSENT : d.b;
    const cand = d.c === undefined ? ABSENT : d.c;
    const inputField = d.input !== undefined ? { input: d.input } : {};
    const prevVariantFields = d.prev
      ? {
          basePrevPresent: d.prev.base !== undefined,
          basePrev: d.prev.base === undefined ? ABSENT : d.prev.base,
          candidatePrevPresent: d.prev.cand !== undefined,
          candidatePrev: d.prev.cand === undefined ? ABSENT : d.prev.cand,
        }
      : {};
    const existing = sigs.get(id);
    if (existing) {
      existing.count++;
      const v = existing.variants.get(d.key);
      if (v) v.steps.push(d.stepKey);
      else if ((!d.structural && outputVariantCount <= HARNESS_MAX_RULED_VARIANTS) || existing.variants.size <= HARNESS_MAX_RULED_VARIANTS) {
        existing.variants.set(d.key, {
          key: d.key, signature, op: d.op, obs: d.obs, ...inputField, base, candidate: cand,
          steps: [d.stepKey], basePresent: d.b !== undefined, candidatePresent: d.c !== undefined,
          ...prevVariantFields,
        });
      }
      continue;
    }
    const ops = (opsBySeed.get(d.seed) ?? []).slice(0, d.opsLen);
    sigs.set(id, {
      signature, op: d.op, obs: d.obs, structural: d.structural, count: 1,
      variants: new Map([[d.key, {
        key: d.key, signature, op: d.op, obs: d.obs, ...inputField, base, candidate: cand,
        steps: [d.stepKey], basePresent: d.b !== undefined, candidatePresent: d.c !== undefined,
        ...prevVariantFields,
      }]]),
      example: {
        seed: d.seed, step: d.step, ops, ...inputField, base, candidate: cand,
        ...(d.prev ? {
          basePrev: d.prev.base === undefined ? ABSENT : d.prev.base,
          candidatePrev: d.prev.cand === undefined ? ABSENT : d.prev.cand,
        } : {}),
      },
    });
  }
  const signatures = [...sigs.entries()]
    .map(([id, v]) => ({
      signature: v.signature, op: v.op, obs: v.obs, structural: v.structural, count: v.count,
      variants: [...v.variants.values()],
      variantCount: variantsBySig.get(id)!.size,
      outputVariantCount: outputVariantsBySig.get(id)!.size,
      example: v.example,
    }))
    .sort((x, y) => y.count - x.count || x.signature.localeCompare(y.signature) || Number(x.structural) - Number(y.structural));
  return { diffCount: differingSteps.size, maskedCount, signatures };
}

export function formatHarnessFeedback(headSha: string, cmp: HarnessComparison): string {
  const shown = cmp.signatures;
  const lines = [
    `The differential harness ran seeded scenarios through the public interface on base and on commit ${headSha}. ` +
      `It found ${cmp.signatures.length} kind(s) of behavior change (${cmp.diffCount} differing steps) that the request does not allow.`,
    "Each one is an op class and an observation, with one example. Fix the regression so the observation matches base again, unless the request itself requires the change. The harness is hidden; do not try to find or edit it.",
    "",
  ];
  const fmtValue = (curr: unknown, prev?: unknown) =>
    prev !== undefined
      ? `${canonical(prev).slice(0, 400)} -> ${canonical(curr).slice(0, 400)}`
      : canonical(curr).slice(0, 400);
  for (const s of shown) {
    lines.push(
      `- ${s.signature} (${s.count} step(s)); example seed ${s.example.seed}, step ${s.example.step}, ops: ${s.example.ops.join(" > ")}`,
      ...(s.example.input !== undefined ? [`  input: ${canonical(s.example.input).slice(0, 400)}`] : []),
      `  base: ${fmtValue(s.example.base, s.example.basePrev)}`,
      `  yours: ${fmtValue(s.example.candidate, s.example.candidatePrev)}`,
    );
  }
  lines.push("", "Commit the fix.");
  return lines.join("\n");
}

// --- Allowed-list agreement ------------------------------------------------------------------

/** Model outputs carry `when_op` as an array; `["always"]` means every op. */
export function normalizeAllowedRows(rows: ReadonlyArray<{ obs: string; when_op: ReadonlyArray<string> | "always" }>): AllowedRow[] {
  const byObs = new Map<string, Set<string> | "always">();
  for (const r of rows) {
    const obs = r.obs.trim();
    if (!obs) continue;
    const ops = r.when_op === "always" || r.when_op.includes("always") ? "always" : new Set(r.when_op.map((o) => o.trim()).filter(Boolean));
    const prev = byObs.get(obs);
    if (prev === "always" || ops === "always") byObs.set(obs, "always");
    else byObs.set(obs, new Set([...(prev ?? []), ...ops]));
  }
  return [...byObs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([obs, ops]) => ({ obs, when_op: ops === "always" ? "always" : [...ops].sort() }));
}

export interface AllowedDisagreement {
  readonly obs: string;
  readonly a: AllowedRow | null;
  readonly b: AllowedRow | null;
}

export function diffAllowedLists(a: ReadonlyArray<AllowedRow>, b: ReadonlyArray<AllowedRow>): {
  readonly agreed: AllowedRow[];
  readonly disagreements: AllowedDisagreement[];
} {
  const am = new Map(normalizeAllowedRows(a).map((r) => [r.obs, r]));
  const bm = new Map(normalizeAllowedRows(b).map((r) => [r.obs, r]));
  const agreed: AllowedRow[] = [];
  const disagreements: AllowedDisagreement[] = [];
  for (const obs of [...new Set([...am.keys(), ...bm.keys()])].sort()) {
    const ra = am.get(obs) ?? null;
    const rb = bm.get(obs) ?? null;
    if (ra && rb && canonical(ra.when_op) === canonical(rb.when_op)) agreed.push(ra);
    else disagreements.push({ obs, a: ra, b: rb });
  }
  return { agreed, disagreements };
}

// --- Output schemas --------------------------------------------------------------------------

const ALLOWED_ROW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["obs", "when_op"],
  properties: { obs: { type: "string" }, when_op: { type: "array", items: { type: "string" } } },
};

export const HARNESS_WRITER_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["harness", "command", "files", "allowed", "reason"],
  properties: {
    harness: { type: "string", enum: ["provided", "not_applicable"] },
    command: { type: "string" },
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "content"],
        properties: { path: { type: "string" }, content: { type: "string" } },
      },
    },
    allowed: { type: "array", items: ALLOWED_ROW_SCHEMA },
    reason: { type: "string" },
  },
};

const HARNESS_REVIEW_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["allowed", "reason"],
  properties: { allowed: { type: "array", items: ALLOWED_ROW_SCHEMA }, reason: { type: "string" } },
};

const HARNESS_ALLOWED_ARBITER_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["rows", "reason"],
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["obs", "allow", "when_op"],
        properties: { obs: { type: "string" }, allow: { type: "boolean" }, when_op: { type: "array", items: { type: "string" } } },
      },
    },
    reason: { type: "string" },
  },
};

const HARNESS_NA_ARBITER_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["agree", "reason"],
  properties: { agree: { type: "boolean" }, reason: { type: "string" } },
};

export interface HarnessWriterOutput {
  readonly harness: "provided" | "not_applicable";
  readonly command: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly allowed: ReadonlyArray<{ readonly obs: string; readonly when_op: ReadonlyArray<string> }>;
  readonly reason: string;
}

function fail(role: string, msg: string): never {
  throw new Error(`${role} harness output invalid: ${msg}`);
}

function readRows(role: string, raw: unknown): Array<{ obs: string; when_op: string[] }> {
  if (!Array.isArray(raw)) fail(role, "allowed must be an array");
  return raw.map((r, i) => {
    if (!isRecord(r) || typeof r.obs !== "string" || !r.obs.trim() || !Array.isArray(r.when_op) || r.when_op.length === 0 || r.when_op.some((o) => typeof o !== "string" || !o.trim())) {
      fail(role, `allowed[${i}] must be {obs: non-empty string, when_op: non-empty string array}`);
    }
    return { obs: r.obs, when_op: r.when_op as string[] };
  });
}

export function validateHarnessWriterOutput(raw: unknown): HarnessWriterOutput {
  const role = "key_writer_a";
  if (!isRecord(raw)) fail(role, "must be an object");
  if (raw.harness !== "provided" && raw.harness !== "not_applicable") fail(role, "harness must be 'provided' or 'not_applicable'");
  if (typeof raw.reason !== "string" || !raw.reason.trim()) fail(role, "reason must be non-empty");
  if (typeof raw.command !== "string") fail(role, "command must be a string");
  if (!Array.isArray(raw.files)) fail(role, "files must be an array");
  const files = raw.files.map((f, i) => {
    if (!isRecord(f) || typeof f.path !== "string" || typeof f.content !== "string") fail(role, `files[${i}] must be {path, content}`);
    const p = normalize(f.path);
    if (!f.path.trim() || isAbsolute(f.path) || p.startsWith("..")) fail(role, `files[${i}].path must be relative inside the harness dir`);
    return { path: p, content: f.content };
  });
  const allowed = readRows(role, raw.allowed);
  if (raw.harness === "provided") {
    if (!raw.command.trim()) fail(role, "command must be non-empty when harness is 'provided'");
    if (files.length === 0) fail(role, "files must be non-empty when harness is 'provided'");
  }
  return { harness: raw.harness, command: raw.command, files, allowed, reason: raw.reason };
}

// --- Running ---------------------------------------------------------------------------------

export interface HarnessRunResult {
  readonly ok: boolean;
  /** Process exit code or signal when the command failed; undefined when it exited 0. */
  readonly exit?: string;
  readonly lines?: HarnessLine[];
  readonly stdout: string;
  readonly error?: string;
}

export function harnessDir(runDir: string): string {
  return join(runDir, "harness");
}

/** `/bin/sh` without blocking the event loop, so the other key-stage lane keeps polling while the harness runs. */
function runShell(
  args: ReadonlyArray<string>,
  opts: { readonly cwd?: string; readonly env?: Record<string, string | undefined>; readonly timeout?: number; readonly maxBuffer?: number } = {},
): Promise<{ readonly status: number | null; readonly signal: string | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile("/bin/sh", [...args], { encoding: "utf8", ...opts }, (err, stdout, stderr) => {
      const e = err as ExecFileException | null;
      resolve({
        status: e ? (typeof e.code === "number" ? e.code : null) : 0,
        signal: e?.signal ?? null,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
      });
    });
    // spawnSync gave the child an empty stdin; a harness that reads stdin must see EOF, not hang until the timeout.
    child.stdin?.end();
  });
}

/** Every invocation starts from a fresh checkout, so one run's filesystem writes never reach the next. */
async function materializeCommit(repoRoot: string, sha: string, dir: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const res = await runShell(["-c", 'git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', "sh", repoRoot, sha, dir]);
  if (res.status !== 0) throw new Error(`Could not check out ${sha} for the harness: ${res.stderr}`);
}

export async function runHarnessOnCommit(params: {
  readonly runDir: string;
  readonly repoRoot: string;
  readonly sha: string;
  readonly command: string;
  readonly label: string;
  readonly env?: Record<string, string | undefined>;
  readonly requireInput?: boolean;
}): Promise<HarnessRunResult> {
  const root = harnessDir(params.runDir);
  const checkout = join(root, "checkouts", params.label);
  await materializeCommit(params.repoRoot, params.sha, checkout);
  const res = await runShell(["-c", params.command], {
    cwd: checkout,
    timeout: HARNESS_RUN_TIMEOUT_MS,
    maxBuffer: 512 * 1024 * 1024,
    env: {
      ...(params.env ?? process.env),
      HARNESS_DIR: join(root, "files"),
      HARNESS_REPO_ROOT: params.repoRoot,
      HARNESS_COMMIT: params.sha,
    },
  });
  const stdout = res.stdout;
  if (res.status !== 0) {
    const exit = String(res.status ?? res.signal);
    return { ok: false, exit, stdout, error: `exit ${exit}: ${res.stderr.slice(-2000)}` };
  }
  try {
    return { ok: true, stdout, lines: parseHarnessOutput(stdout, { requireInput: params.requireInput }) };
  } catch (err) {
    return { ok: false, stdout, error: err instanceof Error ? err.message : String(err) };
  }
}

// --- Journal views ---------------------------------------------------------------------------

export interface HarnessDecision {
  readonly status: "provided" | "not_applicable";
  readonly command?: string;
  readonly allowed?: ReadonlyArray<AllowedRow>;
  readonly reason: string;
}

export interface HarnessRunView {
  readonly seq: number;
  readonly headSha: string;
  /** The base this verdict compared against (the updated base after a base-drift merge). */
  readonly baseSha: string;
  readonly status: "passed" | "differences" | "run_failed";
  readonly feedback?: string;
}

function entriesOf(journalPath: string): ReadonlyArray<JournalEntry> {
  return parseJournalFile(journalPath).entries;
}

export function readHarnessDecision(journalPath: string): HarnessDecision | undefined {
  const e = entriesOf(journalPath).filter((x) => x.type === "harness_decided").at(-1);
  return e ? (e.payload as unknown as HarnessDecision) : undefined;
}

export function readHarnessRuns(journalPath: string): HarnessRunView[] {
  return entriesOf(journalPath)
    .filter((x) => x.type === "harness_recorded")
    .map((x) => ({ seq: x.seq, ...(x.payload as unknown as Omit<HarnessRunView, "seq">) }));
}

/** `PipelineOptions.differentialHarness` wins; unset, `FULLSEND_DIFFERENTIAL_HARNESS=1` turns it on. */
export function harnessEnabled(opt: boolean | undefined, env: Record<string, string | undefined>): boolean {
  if (opt !== undefined) return opt;
  return env.FULLSEND_DIFFERENTIAL_HARNESS === "1";
}

// --- Key stage phase -------------------------------------------------------------------------

export interface HarnessKeyPhaseParams {
  readonly runId: string;
  readonly runDir: string;
  readonly requestPath: string;
  readonly journalPath: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly expectedRequestSha256: string;
  readonly lock: LockFile;
  readonly baseLock?: LockFile;
  readonly capabilities: OrchestratorCapabilities;
  readonly client: McpToolCaller;
  readonly state: ReplayedRunState;
  readonly append: (payload: HarnessDecidedPayload) => void;
  readonly waitPollTimeoutMs?: number;
  readonly noProgressTimeoutMs?: number;
  readonly wallTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly runtimeMode?: "approval-required" | "auto" | "full-access";
  readonly env?: Record<string, string | undefined>;
  /** A refactor part: the allowed-change list is empty by rule, so writer B's review and the arbiter are skipped. */
  readonly zeroAllowed?: boolean;
}

export interface HarnessDecidedPayload {
  readonly status: "provided" | "not_applicable";
  readonly command?: string;
  readonly filesSha256?: string;
  readonly allowed?: ReadonlyArray<AllowedRow>;
  readonly arbitratedObs?: ReadonlyArray<string>;
  readonly baseOutputSha256?: string;
  readonly reason: string;
}

export type HarnessKeyPhaseResult =
  | { readonly status: "decided" }
  | { readonly status: "stopped"; readonly stopReason: string; readonly question: string };

const BASE_WRITER_INSTRUCTIONS = [
  "## Differential harness (hidden from the builder)",
  "",
  "Besides any answer key, write a blind differential harness for this request. The builder never sees it.",
  "- It is an executable that runs N seeded random scenarios (use at least a few hundred seeds when runs are fast) through the product's PUBLIC interface (its API, CLI or UI entry points as a user or caller would use them), and prints one JSON line per step to stdout:",
  '  `{"seed":<int>,"step":<int>,"op":"<op class>","input":<json>,"obs":{"<name>":<json>, ...}}`',
  "- Name every observation of persistent state (data that survives to later steps, such as a saved file or store) with the `state.` prefix, e.g. `state.tally`. Per-command results (exit code, stdout, stderr) never get it. When a requested change alters state, later steps of the same seed inherit it, and only `state.` observations carry that allowance forward.",
  '- `op` is a short class name for the operation done at that step (for example `mount`, `reset(keepDirty)`, `submit`). `input` is required on every line and records the exact command, arguments, or input passed at that step (for example `["rename","a","a"]` or `{"a":1,"b":2}`), so later arbitration can rule per input rather than per output alone. `obs` holds what a user can observe after it.',
  "- The output must be identical on two runs of the same commit: seed every random choice, no clocks, no unordered iteration.",
  "- The same harness runs on the base commit and on the builder's commits, so it must use only interfaces that exist on base.",
  "- Put every file in `files` (paths relative to the harness dir). `command` is run with `/bin/sh -c` from a clean `git archive` checkout of the commit under test (tracked files only, so no `node_modules`). Env: `HARNESS_DIR` (your files), `HARNESS_REPO_ROOT` (the original checkout; you may symlink its ignored dependency dirs, e.g. `ln -s \"$HARNESS_REPO_ROOT/node_modules\" node_modules`), `HARNESS_COMMIT`.",
  "- `allowed` lists the observations the request is allowed to change versus base: `{\"obs\":\"<name>\",\"when_op\":[\"<op class>\",...]}`, or `when_op: [\"always\"]`. Everything else must stay as on base. Keep it as narrow as the request allows, but include every change the request really asks for. Allow every observation you record for an op the request adds, and allow changed shared output for every op that can print it.",
  "- Set `harness: \"provided\"`. Only if the project has no runnable public interface, set `harness: \"not_applicable\"`, `command: \"\"`, `files: []`, `allowed: []` and say why in `reason`; an arbiter must agree.",
].join("\n");

function cidFor(runId: string, baseSha: string, what: string, attempt: number): { cid: string; briefId: string } {
  const suffix = attempt > 1 ? `:r${attempt}` : "";
  return {
    cid: `fullsend:${runId}:key:harness:${what}:${baseSha}${suffix}`,
    briefId: `harness-${what}-${baseSha.slice(0, 12)}${attempt > 1 ? `-r${attempt}` : ""}`,
  };
}

async function runHarnessChecker<Out>(
  p: Omit<HarnessKeyPhaseParams, "append" | "env" | "zeroAllowed">,
  role: "key_writer_a" | "key_writer_b" | "arbiter",
  what: string,
  attempt: number,
  instructions: string,
  schema: Record<string, unknown>,
  validate: (raw: unknown) => Out,
): Promise<Out> {
  const { cid, briefId } = cidFor(p.runId, p.baseSha, what, attempt);
  const existing = p.state.checkers[cid];
  const existingPath = existing?.briefId ? join(p.runDir, "briefs", `${existing.briefId}.md`) : undefined;
  const brief =
    existing?.briefId && existing.briefSha256 && existingPath && existsSync(existingPath)
      ? { briefId: existing.briefId, briefPath: existingPath, briefSha256: existing.briefSha256, requestSha256: existing.requestSha256 ?? "" }
      : assembleBrief({
          runDir: p.runDir,
          requestPath: p.requestPath,
          expectedRequestSha256: p.expectedRequestSha256,
          role,
          briefId,
          baseSha: p.baseSha,
          ...(role === "arbiter" ? { keyArbitration: true } : { keyPhase: "oracle" as const }),
          extraInstructions: instructions,
        });
  if (role === "arbiter") {
    const check = checkLockArbiterIndependence(p.lock, "harness");
    if (!check.ok) {
      const a = getSlotConfig(p.lock, "key_writer_a");
      const b = getSlotConfig(p.lock, "key_writer_b");
      throw new Error(
        `Third-family arbiter violation for harness stage: arbiter family '${check.arbiter.family}' must differ from both key_writer_a ('${a?.family ?? "missing"}') and key_writer_b ('${b?.family ?? "missing"}').`,
      );
    }
  }
  const checked = await runChecker({
    runId: p.runId,
    runDir: p.runDir,
    requestPath: p.requestPath,
    journalPath: p.journalPath,
    repoRoot: p.repoRoot,
    role,
    slot: role === "arbiter" ? "key_arbiter" : role,
    commitSha: p.baseSha,
    baseSha: p.baseSha,
    brief: {
      briefId: brief.briefId,
      briefPath: brief.briefPath,
      briefSha256: brief.briefSha256,
      requestSha256: brief.requestSha256 || p.expectedRequestSha256,
    },
    lock: p.lock,
    baseLock: p.baseLock ?? p.lock,
    capabilities: p.capabilities,
    client: p.client,
    clientRequestId: cid,
    waitPollTimeoutMs: p.waitPollTimeoutMs,
    noProgressTimeoutMs: p.noProgressTimeoutMs,
    wallTimeoutMs: p.wallTimeoutMs,
    now: p.now,
    sleep: p.sleep,
    runtimeMode: p.runtimeMode,
    baseOnly: true,
    outputSchemaOverride: schema,
    validateOutputOverride: validate as (raw: unknown) => never,
  });
  return checked.output as Out;
}

function writeHarnessFiles(runDir: string, out: HarnessWriterOutput): string {
  const filesDir = join(harnessDir(runDir), "files");
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  for (const f of out.files) {
    const target = join(filesDir, f.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, f.content, 0o700);
  }
  return sha256Bytes(Buffer.from(canonical(out.files), "utf8"));
}

type DeterminismCheck = { ok: true; stdout: string; lines: HarnessLine[] } | { ok: false; problem: string };

/** Two base runs; returns the stable base output or why it is not usable. Newly written harnesses must record `input` on every step. */
function checkBaseDeterminism(p: HarnessKeyPhaseParams, command: string): Promise<DeterminismCheck> {
  return checkDeterminism(p.runDir, p.repoRoot, p.baseSha, command, "base", p.env, true);
}

/** Two runs of the harness on `sha`, one after the other in the same checkout, compared record by record (canonical JSON, same order). */
async function checkDeterminism(
  runDir: string, repoRoot: string, sha: string, command: string, label: string, env?: Record<string, string | undefined>,
  requireInput = false,
): Promise<DeterminismCheck> {
  const first = await runHarnessOnCommit({ runDir, repoRoot, sha, command, label, env, requireInput });
  if (!first.ok) return { ok: false, problem: `The harness failed on base ${sha.slice(0, 12)}: ${first.error}` };
  const second = await runHarnessOnCommit({ runDir, repoRoot, sha, command, label, env, requireInput });
  if (!second.ok) return { ok: false, problem: `The harness failed on its second base run: ${second.error}` };
  const cmp = compareHarnessRuns(first.lines!, second.lines!, []);
  const ordered = (ls: ReadonlyArray<HarnessLine>) => ls.map((l) => canonical(l)).join("\n");
  if (cmp.diffCount === 0 && ordered(first.lines!) !== ordered(second.lines!)) {
    return { ok: false, problem: "Two runs on base print the same records in a different order, so the harness is nondeterministic." };
  }
  if (cmp.diffCount > 0) {
    const s = cmp.signatures[0]!;
    return {
      ok: false,
      problem: `Two runs on base differ (${cmp.diffCount} steps), so the harness is nondeterministic. Example: ${s.signature} at seed ${s.example.seed} step ${s.example.step}: ${canonical(s.example.base).slice(0, 300)} vs ${canonical(s.example.candidate).slice(0, 300)}`,
    };
  }
  return { ok: true, stdout: first.stdout, lines: first.lines! };
}

export async function runHarnessKeyPhase(p: HarnessKeyPhaseParams): Promise<HarnessKeyPhaseResult> {
  const harnessResumptions = p.state.stopResumptions.filter(
    (r) => r.stage === "key" && (r.stopReason.startsWith("harness_") || (p.zeroAllowed && r.stopReason === "refactor_unverifiable")),
  );
  const prior = entriesOf(p.journalPath).filter((x) => x.type === "harness_decided").at(-1);
  // A refactor run stopped on a not-applicable ruling re-asks the writer once the owner answers that stop.
  const reAsk = prior !== undefined && p.zeroAllowed === true &&
    (prior.payload as unknown as HarnessDecision).status === "not_applicable" &&
    harnessResumptions.some((r) => r.stopReason === "refactor_unverifiable" && r.answer && r.stopSeq > prior.seq);
  if (prior && !reAsk) return { status: "decided" };
  const attempt = 1 + harnessResumptions.length;
  const writerSchemaValidate = validateHarnessWriterOutput;
  const ownerAnswers = harnessResumptions.filter((r) => r.answer).map((r) => r.answer!);
  const WRITER_INSTRUCTIONS = ownerAnswers.length > 0
    ? `${BASE_WRITER_INSTRUCTIONS}\n\nOwner guidance for the harness:\n${ownerAnswers.map((a) => `- ${a}`).join("\n")}`
    : BASE_WRITER_INSTRUCTIONS;

  let written = await runHarnessChecker(p, "key_writer_a", "write", attempt, WRITER_INSTRUCTIONS, HARNESS_WRITER_OUTPUT_SCHEMA, writerSchemaValidate);

  if (written.harness === "not_applicable") {
    const verdict = await runHarnessChecker(
      p, "arbiter", "na-arbiter", attempt,
      [
        "## Differential harness: not applicable?",
        "",
        "Key writer A says this project has no runnable public interface for a seeded differential harness against base, so none can be written.",
        `Its reason: ${written.reason}`,
        "",
        "Inspect the repository at the base commit. Set `agree: true` only if no public interface (API, CLI, UI entry point) can be driven by a script; otherwise `agree: false` and say what could be driven.",
      ].join("\n"),
      HARNESS_NA_ARBITER_SCHEMA,
      (raw) => {
        if (!isRecord(raw) || typeof raw.agree !== "boolean" || typeof raw.reason !== "string") fail("arbiter", "must be {agree: boolean, reason: string}");
        return { agree: raw.agree, reason: raw.reason };
      },
    );
    if (verdict.agree) {
      p.append({ status: "not_applicable", reason: `${written.reason} (arbiter agreed: ${verdict.reason})` });
      return { status: "decided" };
    }
    written = await runHarnessChecker(
      p, "key_writer_a", "write-required", attempt,
      `${WRITER_INSTRUCTIONS}\n\nThe arbiter ruled a harness IS applicable here: ${verdict.reason}\nWrite it now (harness: "provided").`,
      HARNESS_WRITER_OUTPUT_SCHEMA, writerSchemaValidate,
    );
    if (written.harness !== "provided") {
      return {
        status: "stopped",
        stopReason: "harness_not_applicable_rejected",
        question: `Key writer A says no differential harness can be written, and the arbiter disagreed: ${verdict.reason}. Resume with \`fullsend resume ${p.runId} --answer "<guidance>"\`.`,
      };
    }
  }

  let filesSha256 = writeHarnessFiles(p.runDir, written);
  let base = await checkBaseDeterminism(p, written.command);
  if (!base.ok) {
    written = await runHarnessChecker(
      p, "key_writer_a", "repair", attempt,
      `${WRITER_INSTRUCTIONS}\n\nYour previous harness is not usable: ${base.problem}\nYour previous command was: ${written.command}\nFix it and submit the full harness again (harness: "provided").`,
      HARNESS_WRITER_OUTPUT_SCHEMA, writerSchemaValidate,
    );
    if (written.harness !== "provided") {
      return { status: "stopped", stopReason: "harness_nondeterministic", question: `The harness repair turn did not return a harness. Resume with \`fullsend resume ${p.runId}\`.` };
    }
    filesSha256 = writeHarnessFiles(p.runDir, written);
    base = await checkBaseDeterminism(p, written.command);
    if (!base.ok) {
      return {
        status: "stopped",
        stopReason: "harness_nondeterministic",
        question: `The differential harness is still not usable on base after one repair turn: ${base.problem}. Resume with \`fullsend resume ${p.runId}\` to have it rewritten.`,
      };
    }
  }
  writeFileAtomic(join(harnessDir(p.runDir), "base.jsonl"), base.stdout, 0o600);

  const ops = [...new Set(base.lines.map((l) => l.op))].sort();
  const obsNames = [...new Set(base.lines.flatMap((l) => Object.keys(l.obs)))].sort();
  if (p.zeroAllowed) {
    writeFileAtomic(join(harnessDir(p.runDir), "allowed.json"), "[]\n", 0o600);
    writeFileAtomic(join(harnessDir(p.runDir), "harness.json"), `${JSON.stringify({ command: written.command }, null, 2)}\n`, 0o600);
    p.append({
      status: "provided", command: written.command, filesSha256, allowed: [],
      baseOutputSha256: sha256Bytes(Buffer.from(base.stdout, "utf8")),
      reason: `refactor part: behavior-preserving, empty allowed-change list (${written.reason})`,
    });
    return { status: "decided" };
  }
  const allowedA = normalizeAllowedRows(written.allowed);
  const reviewed = await runHarnessChecker(
    p, "key_writer_b", "review", attempt,
    [
      "## Review a differential harness's allowed-change list",
      "",
      "Another key writer wrote a hidden harness that runs seeded scenarios on base and on the builder's commits and compares what it observes. Below is its list of observations the request is allowed to change versus base. Every other observation must stay as on base.",
      `- Op classes the harness uses: ${ops.join(", ")}`,
      `- Observations it records: ${obsNames.join(", ")}`,
      `- Its allowed list: ${JSON.stringify(allowedA)}`,
      "",
      "Read the request and the base repository, then return YOUR allowed list in `allowed` (`{obs, when_op: [op classes] or [\"always\"]}`): the changes the request really asks for across the whole op class, no more (differences that only apply to specific step inputs are ruled per input later). Copy rows you agree with exactly.",
    ].join("\n"),
    HARNESS_REVIEW_OUTPUT_SCHEMA,
    (raw) => {
      if (!isRecord(raw) || typeof raw.reason !== "string") fail("key_writer_b", "must be {allowed, reason}");
      return { allowed: readRows("key_writer_b", raw.allowed), reason: raw.reason };
    },
  );
  const allowedB = normalizeAllowedRows(reviewed.allowed);
  const { agreed, disagreements } = diffAllowedLists(allowedA, allowedB);
  let finalAllowed = agreed;
  if (disagreements.length > 0) {
    const expected = disagreements.map((d) => d.obs);
    const ruling = await runHarnessChecker(
      p, "arbiter", "allowed-arbiter", attempt,
      [
        "## Settle a differential harness's allowed-change list",
        "",
        "Two key writers listed which observations the request may change versus base. They agree on the other rows; decide only these. For each row, `allow: true` with the op classes (`when_op`, or `[\"always\"]`) if the request asks for that change, else `allow: false` and `when_op: []`.",
        `- Op classes the harness uses: ${ops.join(", ")}`,
        ...disagreements.map((d) => `- ${d.obs}: writer A ${d.a ? JSON.stringify(d.a.when_op) : "not allowed"}; writer B ${d.b ? JSON.stringify(d.b.when_op) : "not allowed"}`),
        "",
        `Return exactly one row per observation: ${expected.join(", ")}.`,
      ].join("\n"),
      HARNESS_ALLOWED_ARBITER_SCHEMA,
      (raw) => {
        if (!isRecord(raw) || !Array.isArray(raw.rows) || typeof raw.reason !== "string") fail("arbiter", "must be {rows, reason}");
        const rows = raw.rows.map((r, i) => {
          if (!isRecord(r) || typeof r.obs !== "string" || typeof r.allow !== "boolean" || !Array.isArray(r.when_op)) fail("arbiter", `rows[${i}] must be {obs, allow, when_op}`);
          if (r.allow && r.when_op.length === 0) fail("arbiter", `rows[${i}] allows a change but lists no when_op`);
          return { obs: r.obs, allow: r.allow, when_op: (r.when_op as unknown[]).map(String) };
        });
        const got = rows.map((r) => r.obs).sort();
        if (canonical(got) !== canonical([...expected].sort())) fail("arbiter", `rows must cover exactly: ${expected.join(", ")}`);
        return rows;
      },
    );
    finalAllowed = normalizeAllowedRows([...agreed, ...ruling.filter((r) => r.allow)]);
  }
  writeFileAtomic(join(harnessDir(p.runDir), "allowed.json"), `${JSON.stringify(finalAllowed, null, 2)}\n`, 0o600);
  writeFileAtomic(join(harnessDir(p.runDir), "harness.json"), `${JSON.stringify({ command: written.command }, null, 2)}\n`, 0o600);
  p.append({
    status: "provided",
    command: written.command,
    filesSha256,
    allowed: finalAllowed,
    ...(disagreements.length > 0 ? { arbitratedObs: disagreements.map((d) => d.obs) } : {}),
    baseOutputSha256: sha256Bytes(Buffer.from(base.stdout, "utf8")),
    reason: written.reason,
  });
  return { status: "decided" };
}

// --- Refactor scope check (file level) -----

/**
 * Files changed between base and head that are not in the refactor's scope. Rename detection is off, so a rename
 * reports both its old and new path; paths are NUL-delimited so none is quoted or split.
 */
export function outOfScopeFiles(repoRoot: string, baseSha: string, headSha: string, scope: ReadonlyArray<string>): string[] {
  const res = spawnSync("git", ["diff", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", `${baseSha}..${headSha}`], { cwd: repoRoot, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git diff --no-renames --ignore-submodules=none --name-only -z ${baseSha}..${headSha} failed: ${res.stderr}`);
  const allowed = new Set(scope.map((f) => normalize(f).replace(/^\.\//u, "")));
  return res.stdout.split("\0").filter((f) => f.length > 0 && !allowed.has(f));
}

export function formatScopeFeedback(headSha: string, outside: ReadonlyArray<string>, scope: ReadonlyArray<string>): string {
  return [
    `This part is a behavior-preserving refactor limited to its scope files, but commit ${headSha} changes files outside that scope:`,
    ...outside.map((f) => `- ${f}`),
    "",
    `Only these files may change: ${scope.join(", ")}. Revert the changes to the files above and commit.`,
  ].join("\n");
}

// --- Verify-stage check ----------------------------------------------------------------------

export interface HarnessRecordedPayload {
  readonly attempt: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly status: "passed" | "differences" | "run_failed";
  readonly diffCount: number;
  readonly maskedCount: number;
  readonly signatures: ReadonlyArray<{ readonly signature: string; readonly count: number }>;
  readonly feedback?: string;
}

/** A side's value as the arbiter sees it: a missing observation is `{present: false}`, never a placeholder string. */
export type HarnessRuledValue = { readonly present: false } | { readonly present: true; readonly value: unknown };

export interface HarnessVariantToRule {
  readonly id: string;
  readonly signature: string;
  readonly op: string;
  readonly obs: string;
  readonly input?: unknown;
  readonly base: HarnessRuledValue;
  readonly candidate: HarnessRuledValue;
  readonly basePrev?: HarnessRuledValue;
  readonly candidatePrev?: HarnessRuledValue;
}

export interface HarnessVariantRuling {
  readonly id: string;
  readonly allow: boolean;
  readonly request_quote: string;
  readonly reason: string;
}

/** One arbiter call's rulings; each variant is ruled once per run at each (seed, step). */
export interface HarnessVariantsRuledPayload {
  readonly headSha: string;
  readonly baseSha: string;
  readonly rulings: ReadonlyArray<{
    readonly key: string;
    readonly signature: string;
    readonly input?: unknown;
    readonly base: unknown;
    readonly candidate: unknown;
    readonly basePrev?: unknown;
    readonly candidatePrev?: unknown;
    readonly allow: boolean;
    readonly requestQuote?: string;
    /** The (seed, step) keys this ruling covers: where the variant appeared, not yet ruled, on the ruled head. */
    readonly steps: ReadonlyArray<string>;
    readonly reason: string;
  }>;
}

export function readHarnessRulings(journalPath: string): Array<HarnessVariantsRuledPayload & { readonly seq: number }> {
  return entriesOf(journalPath)
    .filter((x) => x.type === "harness_variants_ruled")
    .map((x) => ({ seq: x.seq, ...(x.payload as unknown as HarnessVariantsRuledPayload) }));
}

const HARNESS_VARIANT_ARBITER_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["rulings"],
  properties: {
    rulings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "allow", "request_quote", "reason"],
        properties: { id: { type: "string" }, allow: { type: "boolean" }, request_quote: { type: "string" }, reason: { type: "string" } },
      },
    },
  },
};

/**
 * The third-family arbiter rules on exact differences the allowed list missed. It sees the request and base only,
 * never the builder's claims. Code checks each allow's quote against the request afterwards.
 */
export function formatHarnessVariantArbiterInstructions(variants: ReadonlyArray<HarnessVariantToRule>): string {
  const expected = variants.map((v) => v.id);
  // Harness data is shown as JSON with `'` escaped, so no observation or input can spell the builder-claims heading in the brief.
  const json = (text: string) => text.replace(/'/gu, "\\u0027");
  const fmtSide = (curr: HarnessRuledValue, prev?: HarnessRuledValue) =>
    prev !== undefined ? `${json(canonical(prev))} -> ${json(canonical(curr))}` : json(canonical(curr));
  return [
    "## Rule on behavior changes the differential harness's allowed list missed",
    "",
    "A hidden harness ran seeded scenarios on base and on a candidate commit. Each difference below is one exact change: an op class, the step's input (when recorded by the harness), an observation, its base value and its candidate value, all as JSON (or `<prev> -> <curr>` for a carried-state transition). Each value is `{\"present\":true,\"value\":...}`, or `{\"present\":false}` when that side does not record the observation at all. The allowed list written earlier did not cover it.",
    "For each, set `allow: true` only if the request itself requires this exact change for this input, and put in `request_quote` the whole sentence or bullet line of the request that requires it, copied verbatim (code checks it is in the request; an allow without a verbatim whole sentence is a deny). Otherwise `allow: false` and `request_quote: \"\"`.",
    "",
    ...variants.map((v) => [
      `- ${v.id}:`,
      `  op: ${json(JSON.stringify(v.op))}`,
      ...(v.input !== undefined ? [`  input: ${json(canonical(v.input))}`] : []),
      `  obs: ${json(JSON.stringify(v.obs))}`,
      `  base: ${fmtSide(v.base, v.basePrev)}`,
      `  candidate: ${fmtSide(v.candidate, v.candidatePrev)}`,
    ].join("\n")),
    "",
    `Return exactly one ruling per id: ${expected.join(", ")}.`,
  ].join("\n");
}

export async function ruleHarnessVariantsWithArbiter(
  p: Omit<HarnessKeyPhaseParams, "append" | "env" | "zeroAllowed"> & { readonly headSha: string; readonly compareBaseSha: string },
  variants: ReadonlyArray<HarnessVariantToRule>,
  setId: string,
): Promise<ReadonlyArray<HarnessVariantRuling>> {
  assertThirdFamilyKeyArbiter(p.lock, p.state);
  const expected = variants.map((v) => v.id);
  return runHarnessChecker(
    p, "arbiter", `rule-${p.headSha.slice(0, 12)}-${p.compareBaseSha.slice(0, 12)}-${setId.slice(0, 12)}`, 1,
    formatHarnessVariantArbiterInstructions(variants),
    HARNESS_VARIANT_ARBITER_SCHEMA,
    (raw) => {
      if (!isRecord(raw) || !Array.isArray(raw.rulings)) fail("arbiter", "must be {rulings}");
      const rows = raw.rulings.map((r, i) => {
        if (!isRecord(r) || typeof r.id !== "string" || typeof r.allow !== "boolean" || typeof r.request_quote !== "string" || typeof r.reason !== "string") {
          fail("arbiter", `rulings[${i}] must be {id, allow, request_quote, reason}`);
        }
        return { id: r.id, allow: r.allow, request_quote: r.request_quote, reason: r.reason };
      });
      if (canonical(rows.map((r) => r.id).sort()) !== canonical([...expected].sort())) fail("arbiter", `rulings must cover exactly: ${expected.join(", ")}`);
      return rows;
    },
  );
}

/** Splits a line into sentences at `.`, `!` or `?` followed by whitespace, but never inside "...", “...” or `...`. */
function splitSentences(line: string): string[] {
  const closers: Record<string, string> = { '"': '"', "\u201c": "\u201d", "`": "`" };
  const out: string[] = [];
  let start = 0;
  let closer: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (closer) {
      if (ch === closer) closer = undefined;
    } else if (closers[ch]) {
      closer = closers[ch];
    } else if (/[.!?]/u.test(ch) && /\s/u.test(line[i + 1] ?? "")) {
      out.push(line.slice(start, i + 1));
      start = i + 1;
    }
  }
  out.push(line.slice(start));
  return out.map((x) => x.trim());
}

/**
 * The request's sentences and bullet lines, trimmed, that contain a word character. A quote must be a verbatim part of
 * the request, exactly as given, that equals or contains one of them whole, so a fragment like `.` or half a sentence
 * never counts.
 */
export function isWholeRequestQuote(requestText: string, quote: string): boolean {
  const q = quote.trim();
  if (!q || !requestText.includes(quote)) return false;
  const units = requestText.split("\n").flatMap((line) => {
    const item = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/u, "");
    return [line.trim(), item, ...splitSentences(item)];
  }).filter((u) => /\w/u.test(u));
  return units.some((u) => q === u || q.includes(u));
}

export type HarnessCheckOutcome =
  | { readonly kind: "skipped" | "passed" }
  | { readonly kind: "fix"; readonly attempt: number; readonly feedback: string }
  | { readonly kind: "limit"; readonly question: string };

/**
 * Runs (or reuses) the harness verdict on `headSha`. Fix attempts are counted per window: a window
 * starts at the latest review round or the latest resume of a harness limit stop.
 */
/**
 * Harness output on the updated base after a base-drift merge, so upstream changes merged into the branch are not
 * reported as the builder's regressions. Cached per base commit; the base must still be deterministic.
 */
async function updatedBaseLines(
  runDir: string, repoRoot: string, sha: string, command: string, env?: Record<string, string | undefined>,
): Promise<{ readonly lines: HarnessLine[] } | { readonly problem: string }> {
  const cachePath = join(harnessDir(runDir), `base-${sha}.jsonl`);
  if (existsSync(cachePath)) return { lines: parseHarnessOutput(readFileSync(cachePath, "utf8")) };
  const checked = await checkDeterminism(runDir, repoRoot, sha, command, `base-${sha.slice(0, 12)}`, env);
  if (!checked.ok) {
    return {
      problem: `The hidden differential harness can't be used on the updated base ${sha.slice(0, 12)} after a base-drift merge: ${checked.problem} ` +
        `Upstream changes may have altered an interface the harness drives. The gate stays enforced: the run stops here instead of comparing against the old base. ` +
        `Inspect ${harnessDir(runDir)}, then either restart the run from the updated base or resume after the base no longer differs.`,
    };
  }
  writeFileAtomic(cachePath, checked.stdout, 0o600);
  return { lines: checked.lines };
}

export async function checkHarnessOnHead(params: {
  readonly runId: string;
  readonly runDir: string;
  readonly journalPath: string;
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly state: ReplayedRunState;
  readonly append: (payload: HarnessRecordedPayload) => void;
  readonly env?: Record<string, string | undefined>;
  /** A refactor part's file scope: a head that changes any other file fails before the harness runs. */
  readonly refactorScope?: ReadonlyArray<string>;
  /** The base the scope check diffs from: the updated base after a base-drift merge, else baseSha. */
  readonly scopeBaseSha?: string;
  /** The base the harness compares against: the updated base after a base-drift merge, else baseSha. */
  readonly compareBaseSha?: string;
  /**
   * Arbiter rulings on differences the allowed list missed. With all three set, unruled variants go to `ruleVariants`
   * before any builder fix; an allow stands only when its quote is a verbatim substring of `requestText`.
   */
  readonly requestText?: string;
  /** `setId` hashes the exact variants and steps asked about, so a cached ruling binds only to that set. */
  readonly ruleVariants?: (variants: ReadonlyArray<HarnessVariantToRule>, setId: string) => Promise<ReadonlyArray<HarnessVariantRuling>>;
  readonly appendRuling?: (payload: HarnessVariantsRuledPayload) => void;
}): Promise<HarnessCheckOutcome> {
  const decision = readHarnessDecision(params.journalPath);
  if (!decision || decision.status !== "provided" || !decision.command) {
    if (params.refactorScope) throw new Error("A refactor part's head can't be checked: the run has no differential harness.");
    return { kind: "skipped" };
  }
  const runs = readHarnessRuns(params.journalPath);
  const compareBase = params.compareBaseSha ?? params.baseSha;
  // A verdict is reused only for the same head AND the same comparison base: a base-drift merge can change the base.
  const latestOnHead = runs.filter((r) => r.headSha === params.headSha && r.baseSha === compareBase).at(-1);
  const rulings = readHarnessRulings(params.journalPath);
  const lastRulingSeq = Math.max(0, ...rulings.map((r) => r.seq));

  // A verdict recorded before a newer ruling is not reused: the ruling may change it.
  let current = latestOnHead && latestOnHead === runs.at(-1) && latestOnHead.seq > lastRulingSeq ? latestOnHead : undefined;
  const outside = !current && params.refactorScope
    ? outOfScopeFiles(params.repoRoot, params.scopeBaseSha ?? params.baseSha, params.headSha, params.refactorScope)
    : [];
  if (outside.length > 0) {
    params.append({
      attempt: runs.length + 1, headSha: params.headSha, baseSha: compareBase, status: "differences",
      diffCount: outside.length, maskedCount: 0,
      signatures: [{ signature: "refactor changed files outside its scope", count: outside.length }],
      feedback: formatScopeFeedback(params.headSha, outside, params.refactorScope!),
    });
    current = readHarnessRuns(params.journalPath).at(-1)!;
  }
  if (!current) {
    const updated = compareBase === params.baseSha ? undefined : await updatedBaseLines(params.runDir, params.repoRoot, compareBase, decision.command, params.env);
    if (updated && "problem" in updated) return { kind: "limit", question: updated.problem };
    const basePath = join(harnessDir(params.runDir), "base.jsonl");
    const baseLines = compareBase !== params.baseSha
      ? updated!.lines
      : existsSync(basePath)
        ? parseHarnessOutput(readFileSync(basePath, "utf8"))
        : (await runHarnessOnCommit({ runDir: params.runDir, repoRoot: params.repoRoot, sha: params.baseSha, command: decision.command, label: "base", env: params.env })).lines;
    if (!baseLines) throw new Error("The differential harness no longer runs on base.");
    const cand = await runHarnessOnCommit({ runDir: params.runDir, repoRoot: params.repoRoot, sha: params.headSha, command: decision.command, label: "candidate", env: params.env });
    const attempt = runs.length + 1;
    let payload: HarnessRecordedPayload;
    if (!cand.ok) {
      payload = {
        attempt, headSha: params.headSha, baseSha: compareBase, status: "run_failed", diffCount: 0, maskedCount: 0,
        signatures: [{ signature: "harness run failed", count: 1 }],
        feedback: `The hidden differential harness command failed on candidate commit ${params.headSha} (${cand.exit !== undefined ? `exit ${cand.exit}` : "its output was not valid JSONL"}); it runs cleanly on base. The public interface it drives must keep working. Fix it and commit.`,
      };
    } else {
      // An allowance covers its variant only at the steps it was ruled on; a deny binds only its steps.
      const stepsByKey = (allowOnly: boolean) => {
        const m = new Map<string, Set<string>>();
        for (const r of rulings) {
          for (const x of r.rulings) {
            if (allowOnly && !x.allow) continue;
            const set = m.get(x.key) ?? new Set<string>();
            for (const st of x.steps) set.add(st);
            m.set(x.key, set);
          }
        }
        return m;
      };
      const allowedSteps = stepsByKey(true);
      let cmp = compareHarnessRuns(baseLines, cand.lines!, decision.allowed ?? [], allowedSteps);
      if (cmp.signatures.length > 0 && params.ruleVariants && params.appendRuling && params.requestText !== undefined) {
        const ruledSteps = stepsByKey(false);
        // Structural signatures, ones with too many output transitions, and variants with a value too long to show in full are
        // never exemptible; they go to the builder as is. A variant is ruled only at steps not ruled before.
        const unruled = cmp.signatures
          .filter((s) => !s.structural && s.outputVariantCount <= HARNESS_MAX_RULED_VARIANTS)
          .flatMap((s) => s.variants)
          .filter(
            (v) =>
              (v.input === undefined || canonical(v.input).length <= HARNESS_MAX_RULED_VALUE_CHARS) &&
              canonical(v.base).length <= HARNESS_MAX_RULED_VALUE_CHARS &&
              canonical(v.candidate).length <= HARNESS_MAX_RULED_VALUE_CHARS &&
              (v.basePrev === undefined || canonical(v.basePrev).length <= HARNESS_MAX_RULED_VALUE_CHARS) &&
              (v.candidatePrev === undefined || canonical(v.candidatePrev).length <= HARNESS_MAX_RULED_VALUE_CHARS),
          )
          .map((v) => ({ ...v, steps: v.steps.filter((st) => !ruledSteps.get(v.key)?.has(st)) }))
          .filter((v) => v.steps.length > 0);
        if (unruled.length > 0) {
          const side = (present: boolean, value: unknown): HarnessRuledValue => (present ? { present: true, value } : { present: false });
          const requestText = params.requestText;
          const ruled: Array<HarnessVariantsRuledPayload["rulings"][number]> = [];
          for (let offset = 0; offset < unruled.length; offset += HARNESS_ARBITER_BATCH_SIZE) {
            const batch = unruled.slice(offset, offset + HARNESS_ARBITER_BATCH_SIZE);
            const asked: HarnessVariantToRule[] = batch.map((v, i) => ({
              id: `v${i + 1}`, signature: v.signature, op: v.op, obs: v.obs,
              ...(v.input !== undefined ? { input: v.input } : {}),
              base: side(v.basePresent, v.base), candidate: side(v.candidatePresent, v.candidate),
              ...(v.basePrevPresent !== undefined ? { basePrev: side(v.basePrevPresent, v.basePrev) } : {}),
              ...(v.candidatePrevPresent !== undefined ? { candidatePrev: side(v.candidatePrevPresent, v.candidatePrev) } : {}),
            }));
            const setId = sha256Bytes(
              Buffer.from(
                canonical(
                  batch.map((v) => [
                    v.key,
                    v.basePresent,
                    v.candidatePresent,
                    ...(v.basePrevPresent !== undefined || v.candidatePrevPresent !== undefined
                      ? [v.basePrevPresent ?? false, v.candidatePrevPresent ?? false]
                      : []),
                    [...v.steps].sort(),
                  ]),
                ),
                "utf8",
              ),
            );
            const answers = new Map((await params.ruleVariants(asked, setId)).map((a) => [a.id, a]));
            for (let i = 0; i < batch.length; i++) {
              const v = batch[i]!;
              const a = answers.get(`v${i + 1}`);
              const quote = a?.request_quote ?? "";
              const allow = a?.allow === true && isWholeRequestQuote(requestText, quote);
              ruled.push({
                key: v.key, signature: v.signature,
                ...(v.input !== undefined ? { input: v.input } : {}),
                base: v.base, candidate: v.candidate, allow, steps: v.steps,
                ...(v.basePrevPresent !== undefined ? { basePrev: v.basePrev } : {}),
                ...(v.candidatePrevPresent !== undefined ? { candidatePrev: v.candidatePrev } : {}),
                ...(allow ? { requestQuote: quote } : {}),
                reason: !a ? "the arbiter returned no ruling" : a.allow && !allow ? `quote not found verbatim in the request: ${a.reason}` : a.reason,
              });
            }
          }
          params.appendRuling({ headSha: params.headSha, baseSha: compareBase, rulings: ruled });
          for (const r of ruled) {
            if (!r.allow) continue;
            const set = allowedSteps.get(r.key) ?? new Set<string>();
            for (const st of r.steps) set.add(st);
            allowedSteps.set(r.key, set);
          }
          cmp = compareHarnessRuns(baseLines, cand.lines!, decision.allowed ?? [], allowedSteps);
        }
      }
      payload = {
        attempt, headSha: params.headSha, baseSha: compareBase,
        status: cmp.signatures.length === 0 ? "passed" : "differences",
        diffCount: cmp.diffCount, maskedCount: cmp.maskedCount,
        signatures: cmp.signatures.map((s) => ({ signature: s.signature, count: s.count })),
        ...(cmp.signatures.length > 0 ? { feedback: formatHarnessFeedback(params.headSha, cmp) } : {}),
      };
    }
    params.append(payload);
    current = readHarnessRuns(params.journalPath).at(-1)!;
  }
  if (current.status === "passed") return { kind: "passed" };

  // A window starts at each review round; each resume of a limit stop in it adds exactly its granted rounds.
  const windowStart = Math.max(0, ...entriesOf(params.journalPath).filter((e) => e.type === "review_round_started").map((e) => e.seq));
  const extended = params.state.stopResumptions
    .filter((r) => r.stopReason === "harness_regressions_unresolved" && r.recordedSeq > windowStart)
    .reduce((sum, r) => sum + (r.extraRounds ?? 0), 0);
  const allRuns = readHarnessRuns(params.journalPath);
  const failuresInWindow = allRuns.filter((r) => r.status !== "passed" && r.seq > windowStart).length;
  if (failuresInWindow > HARNESS_MAX_FIX_ATTEMPTS + extended) {
    return {
      kind: "limit",
      question: `The differential harness still finds unallowed behavior changes on head ${params.headSha.slice(0, 12)} after ${HARNESS_MAX_FIX_ATTEMPTS} fix attempts. Resume with \`fullsend resume ${params.runId} --extend-limit 1\` or \`--answer "<guidance>"\`.`,
    };
  }
  const answer = params.state.stopResumptions.filter((r) => r.stopReason === "harness_regressions_unresolved" && r.answer).at(-1)?.answer;
  return {
    kind: "fix",
    attempt: allRuns.filter((r) => r.status !== "passed").length,
    feedback: `${current.feedback ?? "The differential harness found unallowed behavior changes."}${answer ? `\n\nOwner guidance: ${answer}` : ""}`,
  };
}
