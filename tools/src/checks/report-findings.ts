// The findings of a run report (core/CONFORMANCE.md section 2.4).

import type { Violation } from '../types.ts';
import { entries, violation, type Mapping } from './data.ts';

const BINDING = ['mandatory', 'project', 'instruction'];

/** CHK-051, invariant I12. */
export function checkBlockingBasis(report: Mapping): Violation[] {
  return entries(report['findings'], '/findings').flatMap(({ value, pointer }) => {
    const { kind, severity, basis } = value;
    if (severity !== 'blocking') return [];
    if (basis === undefined) {
      const message = 'a blocking domain finding names the item that is violated';
      return kind === 'domain' ? [violation('missing-basis', pointer, message)] : [];
    }
    const found: Violation[] = [];
    if (!BINDING.includes(String(value['basis_authority']))) {
      const message = 'only a binding item can make a finding blocking';
      found.push(violation('binding-basis', `${pointer}/basis_authority`, message));
    }
    if (value['basis_force'] !== 'must') {
      const message = 'only an item with force "must" can make a finding blocking';
      found.push(violation('binding-basis', `${pointer}/basis_force`, message));
    }
    return found;
  });
}

const each = (severity: string, codes: string[]): Record<string, string> =>
  Object.fromEntries(codes.map((code) => [code, severity]));

// RUN-REPORT section 6. A test compares it with the schema.
const SEVERITIES: Record<string, Record<string, string>> = {
  drift: {
    ...each('warning', [
      'baseline-updated',
      'baseline-older',
      'baseline-unavailable',
      'derived-item-changed',
      'expired',
    ]),
    ...each('blocking', ['version-incompatible']),
  },
  authority: {
    ...each('warning', ['untrusted-instruction', 'exception-invalid', 'provisional-unconfirmed']),
    ...each('blocking', [
      'no-trusted-revision',
      'effects-exceeded',
      'context-in-repository',
      'organization-baseline-invalid',
    ]),
  },
  'invalid-source': each('warning', [
    'schema-invalid',
    'yaml-invalid',
    'syntax-invalid',
    'duplicate-id',
    'duplicate-topic',
    'unresolved-reference',
    'version-incompatible',
  ]),
  'knowledge-gap': each('info', ['contract-missing', 'decision-missing', 'correction']),
};
const CONFLICTS = { ...each('blocking', ['blocked']), ...each('info', ['answered', 'deviation']) };

/** The one severity a finding can have, or `undefined` where no table fixes it. */
function severityOf(finding: Mapping): string | undefined {
  const { kind, code, resolution } = finding;
  if (kind === 'conflict') return CONFLICTS[String(resolution)];
  if (kind === 'drift' && code === 'practice-divergence') {
    const { basis_authority: authority, basis_force: force } = finding;
    return BINDING.includes(String(authority)) && force === 'must' ? 'blocking' : 'warning';
  }
  return SEVERITIES[String(kind)]?.[String(code)];
}

/** CHK-052, invariant I13. */
export function checkSeverities(report: Mapping): Violation[] {
  return entries(report['findings'], '/findings').flatMap(({ value, pointer }) => {
    const { severity } = value;
    const expected = severityOf(value);
    if (typeof severity !== 'string' || expected === undefined || severity === expected) return [];
    const message = `this finding has the severity "${expected}", not "${severity}"`;
    return [violation('severity', `${pointer}/severity`, message)];
  });
}

export const hasDomainFindings = (report: Mapping): boolean =>
  entries(report['findings'], '/findings').some(({ value }) => value['kind'] === 'domain');
