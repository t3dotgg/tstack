// Helpers for reading parsed data of unknown shape, shared by the checks.

import { CORE_VERSION, readTag } from '../schemas.ts';
import type { CheckResult, Kind, Violation } from '../types.ts';
import { notApplicable, result } from './result.ts';

export type Mapping = Record<string, unknown>;

export interface Entry {
  value: Mapping;
  pointer: string;
}

export interface Text {
  value: string;
  pointer: string;
}

export const isMapping = (value: unknown): value is Mapping =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The mappings in a list, each with its pointer. Anything else is the schema's problem. */
export const entries = (value: unknown, pointer: string): Entry[] =>
  list(value).flatMap((item, index) =>
    isMapping(item) ? [{ value: item, pointer: `${pointer}/${String(index)}` }] : [],
  );

export const text = (value: unknown, pointer: string): Text[] =>
  typeof value === 'string' ? [{ value, pointer }] : [];

export const field = ({ value, pointer }: Entry, key: string): Text[] =>
  text(value[key], `${pointer}/${key}`);

export const violation = (
  assertion: string,
  pointer: string | null,
  message: string,
  line: number | null = null,
): Violation => ({
  assertion,
  message: pointer === null ? message : `${pointer}: ${message}`,
  line,
  pointer,
});

/** A violation for each string that an earlier one already holds. */
export function duplicates(
  assertion: string,
  strings: Text[],
  line: number | null = null,
): Violation[] {
  const seen = new Set<string>();
  return strings.flatMap(({ value, pointer }) => {
    if (!seen.has(value)) {
      seen.add(value);
      return [];
    }
    return [violation(assertion, pointer, `"${value}" is already used`, line)];
  });
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Arithmetic on a date that was given: the clock is never read.
export function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return DATE.test(value) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** A violation for each date of a document or record that no calendar has (PS-GEN-010). */
export function impossibleDates(data: unknown, line: number | null = null): Violation[] {
  if (!isMapping(data)) return [];
  // The fields that the schemas type as a date. One in another form is the schema's problem.
  return ['approved_on', 'expires', 'evaluation_date']
    .flatMap((key) => text(data[key], `/${key}`))
    .filter(({ value }) => DATE.test(value) && !isCalendarDate(value))
    .map(({ value, pointer }) =>
      violation('calendar-date', pointer, `"${value}" is not a calendar date`, line),
    );
}

/** The contract type a topic or family belongs to: what precedes its first dot. */
export const prefixOf = (topic: string): string => topic.replace(/\..*$/s, '');

export const relabel = (violations: Violation[], assertion: string): Violation[] =>
  violations.map((v) => ({ ...v, assertion }));

/** The core version a document of this kind is tagged with, or `null` without such a tag. */
export function taggedVersion(data: unknown, kind: Kind): string | null {
  const tag = readTag(data);
  return tag?.kind === kind ? tag.version : null;
}

// While the major version is 0, every other minor is incompatible (PS-PKG-008).
export const isIncompatible = (version: string | null): boolean =>
  version !== null && version !== CORE_VERSION;

export function coreVersionCheck(
  check: string,
  version: string | null,
  notChecked?: string[],
): CheckResult {
  if (version === null) return notApplicable(check);
  const found = isIncompatible(version)
    ? [violation('core-version', '/patstack', `core ${version} is not ${CORE_VERSION}`)]
    : [];
  return result(check, found, notChecked);
}

/**
 * The check that reports what reading and validating the data found. YAML is read before the
 * version is known (KNOWLEDGE-RESOLUTION section 7.1), so its violations stand under any
 * version; the schema's do not.
 */
export function syntaxCheck(
  check: string,
  yaml: Violation[],
  schema: Violation[],
  incompatible: boolean,
  further: Violation[] = [], // of the rules that no schema can express
): CheckResult {
  if (incompatible && !yaml.length) return notApplicable(check);
  if (incompatible) return result(check, relabel(yaml, 'schema'));
  return result(check, [...relabel([...yaml, ...schema], 'schema'), ...further]);
}
