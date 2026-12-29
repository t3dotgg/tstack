// Static checks of a decision record on its own (core/CONFORMANCE.md section 2.3).

import { isDeepStrictEqual } from 'node:util';
import type { CheckResult, Violation } from '../types.ts';
import {
  coreVersionCheck,
  duplicates,
  entries,
  field,
  impossibleDates,
  isIncompatible,
  isMapping,
  syntaxCheck,
  taggedVersion,
  violation,
} from './data.ts';
import { notApplicable, result } from './result.ts';

/** CHK-027: unique option ids, the options a record names, and the value a choice takes from the selected one. */
export function checkOptions(record: unknown, line: number | null): Violation[] {
  if (!isMapping(record)) return [];
  const { kind, options, recommended, selected } = record;
  // Options of the wrong type are the schema's problem; absent ones leave nothing to name.
  if (options !== undefined && !Array.isArray(options)) return [];
  const declared = entries(options, '/options');
  const named = (id: string) => declared.find((o) => o.value['id'] === id)?.value;
  const ids = declared.flatMap((o) => field(o, 'id'));
  const found = duplicates('duplicate-option', ids, line);
  const report = (assertion: string, key: string, message: string): void => {
    found.push(violation(assertion, `/${key}`, message, line));
  };

  if (typeof recommended === 'string' && !named(recommended)) {
    report('recommended-option', 'recommended', `no option "${recommended}"`);
  }
  if (typeof selected !== 'string') return found;
  // With `other` any value is the operator's own, but a choice has to hold it (PS-DEC-011).
  // The schema requires the text of `other`.
  if (selected === 'other') {
    if (kind === 'choice' && !Object.hasOwn(record, 'value')) {
      report('option-value', 'value', `no value for "other"`);
    }
    return found;
  }

  const option = named(selected);
  if (!option) {
    report('selected-option', 'selected', `no option "${selected}"`);
  } else if (kind === 'choice') {
    const expected = Object.hasOwn(option, 'value') ? option['value'] : option['id'];
    if (!Object.hasOwn(record, 'value') || !isDeepStrictEqual(record['value'], expected)) {
      report('option-value', 'value', `not the value of option "${selected}"`);
    }
  }
  return found;
}

/**
 * The checks of a record that is a file of its own, in ascending order. `yaml` and `schema` are
 * what reading and validating it reported.
 */
export function checkStandaloneRecord(
  data: unknown,
  yaml: Violation[],
  schema: Violation[],
): CheckResult[] {
  const version = taggedVersion(data, 'decision-record');
  const coreVersion = coreVersionCheck('CHK-013', version);
  if (isIncompatible(version)) {
    return [coreVersion, syntaxCheck('CHK-025', yaml, schema, true), notApplicable('CHK-027')];
  }
  // The schema leaves the tag optional, because embedded records omit it (PS-GEN-007).
  const untagged =
    version === null
      ? [violation('schema-tag', '/patstack', 'a standalone record needs a decision-record tag')]
      : [];
  return [
    coreVersion,
    syntaxCheck('CHK-025', yaml, schema, false, [...untagged, ...impossibleDates(data)]),
    result('CHK-027', checkOptions(data, null)),
  ];
}
