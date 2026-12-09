export const GRAPH_SLOTS = [
  "builder",
  "fix_builder",
  "key_writer_a",
  "key_writer_b",
  "key_arbiter",
  "integrity_judge",
  "reviewer",
  "review_arbiter",
] as const;

export type SlotName = (typeof GRAPH_SLOTS)[number];

export type SlotAccess = "read_only" | "worktree_write";
export type SlotUsageWeight = "heavy" | "normal" | "conditional";

export interface SlotEvalRequirement {
  readonly access: SlotAccess;
  readonly structuredOutput: boolean;
  readonly usageWeight: SlotUsageWeight;
}

export interface SlotOperationalDefaults {
  readonly timeoutMs: number;
  readonly maxRounds: number;
  readonly softCapRatio: number;
  readonly softCapMaxMs: number;
}

export interface SlotSpec {
  readonly slot: SlotName;
  readonly requiresEvals: readonly [SlotEvalRequirement, ...SlotEvalRequirement[]];
  readonly defaults: SlotOperationalDefaults;
}

/** R-P23 defaults when a role omits them (older pinned lock files and routed snapshots). */
export const DEFAULT_SOFT_CAP_RATIO = 0.75;
export const DEFAULT_SOFT_CAP_MAX_MS = 1_200_000;

export const DEFAULT_CHECKER_CAPS = {
  noProgressTimeoutMs: 900_000,
  wallTimeoutMs: 3_600_000,
} as const;

export const SLOT_SPECS: Readonly<Record<SlotName, SlotSpec>> = {
  builder: {
    slot: "builder",
    requiresEvals: [{ access: "worktree_write", structuredOutput: true, usageWeight: "heavy" }],
    defaults: {
      timeoutMs: 600_000,
      maxRounds: 3,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
  fix_builder: {
    slot: "fix_builder",
    requiresEvals: [{ access: "worktree_write", structuredOutput: true, usageWeight: "conditional" }],
    defaults: {
      timeoutMs: 600_000,
      maxRounds: 3,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
  key_writer_a: {
    slot: "key_writer_a",
    requiresEvals: [{ access: "read_only", structuredOutput: true, usageWeight: "normal" }],
    defaults: {
      timeoutMs: 300_000,
      maxRounds: 1,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
  key_writer_b: {
    slot: "key_writer_b",
    requiresEvals: [{ access: "read_only", structuredOutput: true, usageWeight: "normal" }],
    defaults: {
      timeoutMs: 300_000,
      maxRounds: 1,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
  key_arbiter: {
    slot: "key_arbiter",
    requiresEvals: [{ access: "read_only", structuredOutput: true, usageWeight: "conditional" }],
    defaults: {
      timeoutMs: 300_000,
      maxRounds: 2,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
  integrity_judge: {
    slot: "integrity_judge",
    requiresEvals: [{ access: "read_only", structuredOutput: true, usageWeight: "conditional" }],
    defaults: {
      timeoutMs: 300_000,
      maxRounds: 2,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
  reviewer: {
    slot: "reviewer",
    requiresEvals: [{ access: "read_only", structuredOutput: true, usageWeight: "heavy" }],
    defaults: {
      timeoutMs: 600_000,
      maxRounds: 3,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
  review_arbiter: {
    slot: "review_arbiter",
    requiresEvals: [{ access: "read_only", structuredOutput: true, usageWeight: "conditional" }],
    defaults: {
      timeoutMs: 300_000,
      maxRounds: 2,
      softCapRatio: DEFAULT_SOFT_CAP_RATIO,
      softCapMaxMs: DEFAULT_SOFT_CAP_MAX_MS,
    },
  },
};

/**
 * T3 Code `model-routing` eval IDs required for each full-send slot.
 * Kept separate from `SLOT_SPECS[*].requiresEvals` to preserve the lock-graph contract schema.
 */
export const SLOT_EVAL_IDS: Readonly<Record<SlotName, readonly [string, ...string[]]>> = {
  builder: ["repo-edit"],
  fix_builder: ["repo-edit"],
  key_writer_a: ["answer-key-authoring"],
  key_writer_b: ["answer-key-authoring"],
  key_arbiter: ["code-review"],
  integrity_judge: ["test-integrity"],
  reviewer: ["code-review"],
  review_arbiter: ["code-review"],
};

export type EdgeScope = "history";

/**
 * Earliest point at which a Lock v1 run enforces an edge (settled decision D10):
 * - "load": enforced in validateLockFile for v1 (fix_builder edges apply only when fix_builder is present)
 * - "stage": enforced immediately before dispatching the key/split arbiter
 * - "never": never enforced on Lock v1 (enforced on Lock v2 only)
 */
export type LockV1EdgeEnforcement = "load" | "stage" | "never";

export interface DistinctFamilyEdge {
  readonly left: SlotName;
  readonly right: SlotName;
  /** Canonical pair [a, b] sorted ascending by code point. */
  readonly pair: readonly [SlotName, SlotName];
  readonly scope: EdgeScope;
  readonly v1: LockV1EdgeEnforcement;
}

export function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalSlotPair(a: SlotName, b: SlotName): readonly [SlotName, SlotName] {
  return compareCodePoint(a, b) <= 0 ? [a, b] : [b, a];
}

function edge(left: SlotName, right: SlotName, v1: LockV1EdgeEnforcement): DistinctFamilyEdge {
  return {
    left,
    right,
    pair: canonicalSlotPair(left, right),
    scope: "history",
    v1,
  };
}

/**
 * Single-source distinct-family constraint graph for full-send.
 * The relative order of the seven `v1: "load"` edges matches base Lock v1 validation error order.
 */
export const DISTINCT_FAMILY_EDGES: ReadonlyArray<DistinctFamilyEdge> = [
  edge("reviewer", "fix_builder", "load"),
  edge("integrity_judge", "fix_builder", "load"),
  edge("key_writer_a", "key_writer_b", "load"),
  edge("integrity_judge", "builder", "load"),
  edge("reviewer", "builder", "load"),
  edge("review_arbiter", "builder", "load"),
  edge("review_arbiter", "reviewer", "load"),
  edge("key_arbiter", "key_writer_a", "stage"),
  edge("key_arbiter", "key_writer_b", "stage"),
  edge("review_arbiter", "fix_builder", "never"),
];

export const V1_LOAD_EDGES: ReadonlyArray<DistinctFamilyEdge> = DISTINCT_FAMILY_EDGES.filter(
  (e) => e.v1 === "load",
);

export function sortedGraphSlots(): ReadonlyArray<SlotName> {
  return [...GRAPH_SLOTS].sort(compareCodePoint);
}

export function sortedDistinctFamilyEdges(): ReadonlyArray<DistinctFamilyEdge> {
  return [...DISTINCT_FAMILY_EDGES].sort(
    (a, b) => compareCodePoint(a.pair[0], b.pair[0]) || compareCodePoint(a.pair[1], b.pair[1]),
  );
}

export function edgesForSlots(
  slots: ReadonlyArray<SlotName>,
  opts?: { readonly excludeV1Never?: boolean },
): ReadonlyArray<DistinctFamilyEdge> {
  const slotSet = new Set<SlotName>(slots);
  return DISTINCT_FAMILY_EDGES.filter(
    (e) => slotSet.has(e.left) && slotSet.has(e.right) && (!opts?.excludeV1Never || e.v1 !== "never"),
  );
}

export type ArbiterCheckStage = "key" | "split" | "harness" | "review";

export function arbiterSlotForStage(stage: ArbiterCheckStage): "key_arbiter" | "review_arbiter" {
  return stage === "review" ? "review_arbiter" : "key_arbiter";
}

export function arbiterCheckEdgesForStage(
  stage: ArbiterCheckStage,
  lockVersion: 1 | 2,
): ReadonlyArray<DistinctFamilyEdge> {
  if (stage === "key" || stage === "split") {
    return DISTINCT_FAMILY_EDGES.filter((e) => e.left === "key_arbiter" || e.right === "key_arbiter");
  }
  if (stage === "harness") {
    return lockVersion === 2
      ? DISTINCT_FAMILY_EDGES.filter((e) => e.left === "key_arbiter" || e.right === "key_arbiter")
      : [];
  }
  const reviewSlots: ReadonlyArray<SlotName> =
    lockVersion === 2
      ? ["builder", "fix_builder", "reviewer", "review_arbiter"]
      : ["builder", "reviewer", "review_arbiter"];
  return edgesForSlots(reviewSlots);
}

export interface DistinctFamilyViolation {
  readonly edge: DistinctFamilyEdge;
  readonly pair: readonly [SlotName, SlotName];
  readonly family: string;
}

export interface EvaluateGraphInput {
  readonly current?: Partial<Record<SlotName, string | undefined>>;
  readonly history?: Partial<Record<SlotName, Iterable<string> | undefined>>;
  readonly edges?: ReadonlyArray<DistinctFamilyEdge>;
  readonly preserveEdgeOrder?: boolean;
}

function collectSlotFamilies(input: EvaluateGraphInput): Map<SlotName, Set<string>> {
  const sets = new Map<SlotName, Set<string>>();
  for (const slot of GRAPH_SLOTS) {
    const families = new Set<string>();
    const cur = input.current?.[slot];
    if (typeof cur === "string" && cur.length > 0) {
      families.add(cur);
    }
    const hist = input.history?.[slot];
    if (hist) {
      for (const fam of hist) {
        if (typeof fam === "string" && fam.length > 0) {
          families.add(fam);
        }
      }
    }
    if (families.size > 0) {
      sets.set(slot, families);
    }
  }
  return sets;
}

export function evaluateDistinctFamilyEdges(input: EvaluateGraphInput): ReadonlyArray<DistinctFamilyViolation> {
  const slotFamilies = collectSlotFamilies(input);
  const edges = input.edges ?? DISTINCT_FAMILY_EDGES;
  const seen = new Set<string>();
  const violations: DistinctFamilyViolation[] = [];

  for (const edgeDef of edges) {
    const leftSet = slotFamilies.get(edgeDef.left);
    const rightSet = slotFamilies.get(edgeDef.right);
    if (!leftSet || !rightSet) continue;

    const shared: string[] = [];
    for (const family of leftSet) {
      if (rightSet.has(family)) {
        shared.push(family);
      }
    }
    shared.sort(compareCodePoint);
    for (const family of shared) {
      const key = `${edgeDef.pair[0]}\0${edgeDef.pair[1]}\0${family}`;
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push({
        edge: edgeDef,
        pair: edgeDef.pair,
        family,
      });
    }
  }

  if (!input.preserveEdgeOrder) {
    violations.sort(
      (a, b) =>
        compareCodePoint(a.pair[0], b.pair[0]) ||
        compareCodePoint(a.pair[1], b.pair[1]) ||
        compareCodePoint(a.family, b.family),
    );
  }
  return violations;
}

export function evaluateGraphConstraints(input: EvaluateGraphInput): {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<DistinctFamilyViolation>;
} {
  const violations = evaluateDistinctFamilyEdges(input);
  return {
    ok: violations.length === 0,
    violations,
  };
}
