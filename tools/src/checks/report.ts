// The checks of a run report (core/CONFORMANCE.md section 2.4). They judge whether the report
// agrees with itself, not whether it is true (RUN-REPORT section 1).

import type { CheckResult, Violation } from '../types.ts';
import {
  coreVersionCheck,
  impossibleDates,
  isIncompatible,
  isMapping,
  syntaxCheck,
  taggedVersion,
  type Mapping,
} from './data.ts';
import { checkBlockingBasis, checkSeverities, hasDomainFindings } from './report-findings.ts';
import {
  checkQuestions,
  checkQuestionStages,
  checkResolvedTopics,
  checkSources,
  checkTaskAnswers,
  checkWrites,
  hasWrites,
  resolvedTopicGaps,
  taskAnswerGaps,
} from './report-knowledge.ts';
import {
  checkEffects,
  checkMode,
  checkOutcome,
  checkStages,
  checkUnattended,
  modeGaps,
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
  const version = taggedVersion(data, 'run-report');
  const incompatible = isIncompatible(version);
  const run = (check: string, violations: () => Violation[], gaps: string[] = []) =>
    incompatible ? notApplicable(check) : result(check, violations(), gaps);

  return [
    run('CHK-040', () => checkStages(report)),
    run('CHK-041', () => checkMode(report, manifest), modeGaps(report, manifest)),
    run('CHK-042', () => checkResolvedTopics(report), resolvedTopicGaps(report)),
    run('CHK-043', () => checkQuestions(report)),
    run('CHK-044', () => checkQuestionStages(report)),
    run('CHK-045', () => checkWrites(report), hasWrites(report) ? ['items-shown'] : []),
    run('CHK-046', () => checkTaskAnswers(report), taskAnswerGaps(report)),
    run('CHK-047', () => checkOutcome(report, manifest), outcomeGaps(report, manifest)),
    run('CHK-048', () => checkEffects(report, manifest), manifest ? [] : ['declared-effects']),
    run('CHK-049', () => checkUnattended(report)),
    run('CHK-050', () => checkSources(report), ['free-text-paths']),
    run('CHK-051', () => checkBlockingBasis(report)),
    run(
      'CHK-052',
      () => checkSeverities(report),
      hasDomainFindings(report) ? ['domain-severity'] : [],
    ),
    result('CHK-053', [
      ...syntaxCheck('CHK-053', yaml, schema, incompatible, impossibleDates(report)).violations,
      // No other check would say so, and a report that nothing judged must not pass.
      ...coreVersionCheck('CHK-053', version).violations,
    ]),
  ];
}
