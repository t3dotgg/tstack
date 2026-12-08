import {
  type ArbiterCheckStage,
  DEFAULT_CHECKER_CAPS,
  DEFAULT_SOFT_CAP_MAX_MS,
  DEFAULT_SOFT_CAP_RATIO,
  type EdgeScope,
  evaluateGraphConstraints,
  GRAPH_SLOTS,
  type LockV1EdgeEnforcement,
  SLOT_SPECS,
  type SlotEvalRequirement,
  type SlotName,
  sortedDistinctFamilyEdges,
  sortedGraphSlots,
} from "./graph.ts";
import {
  type CheckerCapsConfig,
  checkLockArbiterIndependence,
  getSlotConfig,
  OPTIONAL_ROLES,
  REQUIRED_ROLES,
  type ResolvedRouteValue,
  type RoleLockConfig,
  type RoleLockConfigV2,
  validateLockFile,
} from "./lock.ts";
import { type PreflightRoleSummary, summarizeRoles } from "./preflight.ts";

export type LockGraphContractInput =
  | { readonly op: "inspect_graph" }
  | { readonly op: "inspect_slot"; readonly slot: SlotName; readonly field: "requiresEvals" | "defaults" }
  | {
      readonly op: "evaluate_graph";
      readonly current?: Partial<Record<SlotName, string>>;
      readonly history?: Partial<Record<SlotName, ReadonlyArray<string>>>;
    }
  | { readonly op: "validate_lock"; readonly raw: unknown }
  | { readonly op: "lookup_slot"; readonly raw: unknown; readonly slot: SlotName }
  | { readonly op: "check_arbiter"; readonly stage: ArbiterCheckStage; readonly raw: unknown }
  | { readonly op: "summarize_roles"; readonly raw: unknown };

export interface ContractNormalizedRole {
  readonly provider: string;
  readonly model: string;
  readonly family: string;
  readonly options: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
  readonly timeoutMs: number;
  readonly maxRounds: number;
  readonly softCapRatio: number;
  readonly softCapMaxMs: number;
  readonly canonicalModel: string | null;
  readonly resolvedRoute: ResolvedRouteValue | null;
  readonly auxiliaryModels: ReadonlyArray<string> | null;
}

export interface ContractViolation {
  readonly pair: readonly [SlotName, SlotName];
  readonly family: string;
}

export type LockGraphContractOutput =
  | {
      readonly slots: ReadonlyArray<SlotName>;
      readonly edges: ReadonlyArray<{
        readonly pair: readonly [SlotName, SlotName];
        readonly scope: EdgeScope;
        readonly v1: LockV1EdgeEnforcement;
      }>;
    }
  | {
      readonly slot: SlotName;
      readonly requiresEvals: ReadonlyArray<SlotEvalRequirement>;
    }
  | {
      readonly slot: SlotName;
      readonly timeoutMs: number;
      readonly maxRounds: number;
      readonly softCapRatio: number;
      readonly softCapMaxMs: number;
      readonly checkerCaps: CheckerCapsConfig;
    }
  | {
      readonly ok: boolean;
      readonly violations: ReadonlyArray<ContractViolation>;
    }
  | {
      readonly ok: true;
      readonly version: 1 | 2;
      readonly snapshotId: string | null;
      readonly checkerCaps: CheckerCapsConfig;
      readonly roles: Readonly<Record<string, ContractNormalizedRole>>;
    }
  | {
      readonly ok: false;
      readonly version: 1 | 2 | null;
      readonly errors: ReadonlyArray<string> | null;
    }
  | {
      readonly ok: boolean;
      readonly found: boolean;
      readonly role: ContractNormalizedRole | null;
    }
  | {
      readonly loaded: boolean;
      readonly ok: boolean;
      readonly slot: "key_arbiter" | "review_arbiter" | null;
      readonly arbiter: PreflightRoleSummary | null;
      readonly violations: ReadonlyArray<ContractViolation>;
    }
  | {
      readonly ok: boolean;
      readonly roles: Readonly<Record<string, PreflightRoleSummary>> | null;
    };

function normalizeRoleForContract(version: 1 | 2, role: RoleLockConfig): ContractNormalizedRole {
  const isV2 = version === 2;
  const v2 = role as RoleLockConfigV2;
  return {
    provider: role.provider,
    model: role.model,
    family: role.family,
    options: role.options ? role.options.map((o) => ({ id: o.id, value: o.value })) : [],
    timeoutMs: role.timeoutMs,
    maxRounds: role.maxRounds,
    softCapRatio: role.softCapRatio ?? DEFAULT_SOFT_CAP_RATIO,
    softCapMaxMs: role.softCapMaxMs ?? DEFAULT_SOFT_CAP_MAX_MS,
    canonicalModel: isV2 ? v2.canonicalModel : null,
    resolvedRoute: isV2 ? v2.resolvedRoute : null,
    auxiliaryModels: isV2 ? [...(v2.auxiliaryModels ?? [])] : null,
  };
}

/**
 * Pure, synchronous grading adapter over driver/graph.ts, driver/lock.ts, and preflight role summary.
 */
export function evaluateLockGraphContract(input: LockGraphContractInput): LockGraphContractOutput {
  switch (input.op) {
    case "inspect_graph":
      return {
        slots: sortedGraphSlots(),
        edges: sortedDistinctFamilyEdges().map((edge) => ({
          pair: [edge.pair[0], edge.pair[1]] as const,
          scope: edge.scope,
          v1: edge.v1,
        })),
      };

    case "inspect_slot": {
      const spec = SLOT_SPECS[input.slot];
      if (input.field === "requiresEvals") {
        return {
          slot: input.slot,
          requiresEvals: spec.requiresEvals.map((req) => ({
            access: req.access,
            structuredOutput: req.structuredOutput,
            usageWeight: req.usageWeight,
          })),
        };
      }
      return {
        slot: input.slot,
        timeoutMs: spec.defaults.timeoutMs,
        maxRounds: spec.defaults.maxRounds,
        softCapRatio: spec.defaults.softCapRatio,
        softCapMaxMs: spec.defaults.softCapMaxMs,
        checkerCaps: {
          noProgressTimeoutMs: DEFAULT_CHECKER_CAPS.noProgressTimeoutMs,
          wallTimeoutMs: DEFAULT_CHECKER_CAPS.wallTimeoutMs,
        },
      };
    }

    case "evaluate_graph": {
      const evaluated = evaluateGraphConstraints({
        current: input.current,
        history: input.history,
      });
      return {
        ok: evaluated.ok,
        violations: evaluated.violations.map((v) => ({
          pair: [v.pair[0], v.pair[1]] as const,
          family: v.family,
        })),
      };
    }

    case "validate_lock": {
      const verdict = validateLockFile(input.raw);
      if (!verdict.ok) {
        const rawObj =
          typeof input.raw === "object" && input.raw !== null && !Array.isArray(input.raw)
            ? (input.raw as Record<string, unknown>)
            : null;
        const version = rawObj?.version === 1 ? 1 : rawObj?.version === 2 ? 2 : null;
        return {
          ok: false,
          version,
          errors: version === 1 ? [...verdict.errors] : null,
        };
      }
      const roles: Record<string, ContractNormalizedRole> = {};
      if (verdict.lock.version === 2) {
        for (const slot of GRAPH_SLOTS) {
          roles[slot] = normalizeRoleForContract(2, verdict.lock.roles[slot]);
        }
      } else {
        for (const roleName of REQUIRED_ROLES) {
          roles[roleName] = normalizeRoleForContract(1, verdict.lock.roles[roleName]);
        }
        for (const roleName of OPTIONAL_ROLES) {
          const opt = verdict.lock.roles[roleName];
          if (opt) {
            roles[roleName] = normalizeRoleForContract(1, opt);
          }
        }
      }
      return {
        ok: true,
        version: verdict.lock.version,
        snapshotId: verdict.lock.version === 2 ? verdict.lock.snapshotId : null,
        checkerCaps: {
          noProgressTimeoutMs: verdict.lock.checkerCaps.noProgressTimeoutMs,
          wallTimeoutMs: verdict.lock.checkerCaps.wallTimeoutMs,
        },
        roles,
      };
    }

    case "lookup_slot": {
      const verdict = validateLockFile(input.raw);
      if (!verdict.ok) {
        return { ok: false, found: false, role: null };
      }
      const found = getSlotConfig(verdict.lock, input.slot);
      if (!found) {
        return { ok: true, found: false, role: null };
      }
      return {
        ok: true,
        found: true,
        role: normalizeRoleForContract(verdict.lock.version, found),
      };
    }

    case "check_arbiter": {
      const verdict = validateLockFile(input.raw);
      if (!verdict.ok) {
        return {
          loaded: false,
          ok: false,
          slot: null,
          arbiter: null,
          violations: [],
        };
      }
      const check = checkLockArbiterIndependence(verdict.lock, input.stage);
      return {
        loaded: true,
        ok: check.ok,
        slot: check.slot,
        arbiter: {
          provider: check.arbiter.provider,
          model: check.arbiter.model,
          family: check.arbiter.family,
        },
        violations: check.violations.map((v) => ({
          pair: [v.pair[0], v.pair[1]] as const,
          family: v.family,
        })),
      };
    }

    case "summarize_roles": {
      const verdict = validateLockFile(input.raw);
      if (!verdict.ok) {
        return { ok: false, roles: null };
      }
      return {
        ok: true,
        roles: summarizeRoles(verdict.lock),
      };
    }
  }
}
