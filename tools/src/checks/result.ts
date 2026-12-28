import type { CheckResult, Violation } from '../types.ts';

export function result(
  check: string,
  violations: Violation[],
  notChecked: string[] = [],
): CheckResult {
  return {
    check,
    status: violations.length ? 'fail' : 'pass',
    violations,
    not_checked: notChecked,
  };
}

export function notApplicable(check: string): CheckResult {
  return { check, status: 'not-applicable', violations: [], not_checked: [] };
}

/**
 * The `failed_checks` of CONFORMANCE section 3.3: every failing check, except one whose only
 * failing assertion is the schema validation already reported by `schema_valid`.
 */
export function failedChecks(checks: CheckResult[]): string[] {
  return checks
    .filter((c) => c.status === 'fail' && c.violations.some((v) => v.assertion !== 'schema'))
    .map((c) => c.check);
}
