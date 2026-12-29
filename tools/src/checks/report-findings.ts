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

const each = (severity: string, kind: string, codes: string[]): [string, string][] =>
  codes.map((code) => [`${kind}/${code}`, severity]);

// RUN-REPORT section 6, by kind and code, or resolution. A test compares it with the schema.
const SEVERITIES = new Map([
  ...each('warning', 'drift', [
    'baseline-updated',
    'baseline-older',
    'baseline-unavailable',
    'derived-item-changed',
    'expired',
  ]),
  ...each('blocking', 'drift', ['version-incompatible']),
  ...each('warning', 'authority', [
    'untrusted-instruction',
    'exception-invalid',
    'provisional-unconfirmed',
  ]),
  ...each('blocking', 'authority', [
    'no-trusted-revision',
    'effects-exceeded',
    'context-in-repository',
    'organization-baseline-invalid',
  ]),
  ...each('warning', 'invalid-source', [
    'schema-invalid',
    'yaml-invalid',
    'syntax-invalid',
    'duplicate-id',
    'duplicate-topic',
    'unresolved-reference',
    'version-incompatible',
  ]),
  ...each('info', 'knowledge-gap', ['contract-missing', 'decision-missing', 'correction']),
  ...each('blocking', 'conflict', ['blocked']),
  ...each('info', 'conflict', ['answered', 'deviation']),
]);

/** The one severity a finding can have, or `undefined` where no table fixes it. */
function severityOf(finding: Mapping): string | undefined {
  const { kind, code, resolution } = finding;
  if (kind === 'drift' && code === 'practice-divergence') {
    const { basis_authority: authority, basis_force: force } = finding;
    return BINDING.includes(String(authority)) && force === 'must' ? 'blocking' : 'warning';
  }
  return SEVERITIES.get(`${String(kind)}/${String(kind === 'conflict' ? resolution : code)}`);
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
