// The checks of a run report (core/CONFORMANCE.md section 2.4). They judge whether the report
// agrees with itself, not whether it is true (RUN-REPORT section 1).

import type { CheckResult, Violation } from '../types.ts';
import { isIncompatible, isMapping, syntaxCheck, taggedVersion, type Mapping } from './data.ts';
import { checkBlockingBasis, checkSeverities, hasDomainFindings } from './report-findings.ts';
import {
  checkQuestions,
  checkQuestionStages,
  checkResolvedTopics,
  checkSources,
  checkTaskAnswers,
  checkWrites,
  hasWrites,
} from './report-knowledge.ts';
import {
  checkEffects,
  checkMode,
  checkOutcome,
  checkStages,
  checkUnattended,
  outcomeGaps,
} from './report-lifecycle.ts';
import { notApplicable, result } from './result.ts';

/**
 * The run report checks, one result each, in ascending order. `yaml` and `schema` are what
 * reading and validating the report found. `manifest` is that of the skill that ran, if known.
 */
export function checkReport(
  data: unknown,
  yaml: Violation[],
  schema: Violation[],
  manifest: Mapping | null,
): CheckResult[] {
  const report = isMapping(data) ? data : {};
  const incompatible = isIncompatible(taggedVersion(data, 'run-report'));
  const run = (check: string, violations: () => Violation[], gaps: string[] = []) =>
    incompatible ? notApplicable(check) : result(check, violations(), gaps);
  const without = (gap: string) => (manifest ? [] : [gap]);

  return [
    run('CHK-040', () => checkStages(report)),
    run('CHK-041', () => checkMode(report, manifest), without('mode-table')),
    run('CHK-042', () => checkResolvedTopics(report)),
    run('CHK-043', () => checkQuestions(report)),
    run('CHK-044', () => checkQuestionStages(report)),
    run('CHK-045', () => checkWrites(report), hasWrites(report) ? ['items-shown'] : []),
    run('CHK-046', () => checkTaskAnswers(report), hasWrites(report) ? ['written-topics'] : []),
    run('CHK-047', () => checkOutcome(report, manifest), outcomeGaps(report, manifest)),
    run('CHK-048', () => checkEffects(report, manifest), without('declared-effects')),
    run('CHK-049', () => checkUnattended(report)),
    run('CHK-050', () => checkSources(report), ['free-text-paths']),
    run('CHK-051', () => checkBlockingBasis(report)),
    run(
      'CHK-052',
      () => checkSeverities(report),
      hasDomainFindings(report) ? ['domain-severity'] : [],
    ),
    syntaxCheck('CHK-053', yaml, schema, incompatible),
  ];
}
