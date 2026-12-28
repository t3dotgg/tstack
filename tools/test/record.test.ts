import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkOptions, checkStandaloneRecord } from '../src/checks/record.ts';
import { failedChecks, notApplicable } from '../src/checks/result.ts';
import { validateSchema } from '../src/schemas.ts';
import type { CheckResult, Violation } from '../src/types.ts';
import { readYaml } from '../src/yaml.ts';
import { expectations, fixturesDir } from './expectations.ts';

const IDS = ['CHK-013', 'CHK-025', 'CHK-027'];

function check(data: unknown, yaml: Violation[] = []): CheckResult[] {
  return checkStandaloneRecord(data, yaml, validateSchema('decision-record', data));
}

const assertions = (violations: Violation[]): string[] => violations.map((v) => v.assertion);

const byId = (checks: CheckResult[], id: string): CheckResult => {
  const found = checks.find((c) => c.check === id);
  if (!found) throw new Error(`no result for ${id}`);
  return found;
};

const records = expectations.filter((e) => e.schema === 'decision-record');

it('has the 24 decision record fixtures', () => {
  expect(records).toHaveLength(24);
});

describe.each(records)('$path', ({ path, schema_valid, failed_checks }) => {
  it('fails exactly the listed checks', () => {
    const { data, violations } = readYaml(readFileSync(join(fixturesDir, path), 'utf8'));
    const schema = validateSchema('decision-record', data);
    expect(violations.length + schema.length === 0).toBe(schema_valid);
    const checks = checkStandaloneRecord(data, violations, schema);
    expect(checks.map((c) => c.check)).toEqual(IDS);
    expect(failedChecks(checks)).toEqual(failed_checks);
  });
});

describe('checkOptions', () => {
  const choice = (fields: Record<string, unknown>) => ({
    kind: 'choice',
    options: [
      { id: 'one', label: 'One' },
      { id: 'list', label: 'List', value: ['a', { b: 1 }] },
      { id: 'none', label: 'None', value: null },
    ],
    ...fields,
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ['other with any value', { selected: 'other', other: 'x', value: 7 }, []],
    ['a selected that names no option', { selected: 'two', value: 'two' }, ['selected-option']],
    ['a recommended that names no option', { recommended: 'two' }, ['recommended-option']],
    ['other as recommended', { recommended: 'other' }, ['recommended-option']],
    ['the id of an option without a value', { selected: 'one', value: 'one' }, []],
    ['a list value equal to the option', { selected: 'list', value: ['a', { b: 1 }] }, []],
    ['another list value', { selected: 'list', value: ['a'] }, ['option-value']],
    ['a null option value', { selected: 'none', value: null }, []],
    ['the id where the option has a value', { selected: 'none', value: 'none' }, ['option-value']],
    ['selected without value', { selected: 'one' }, ['option-value']],
    ['other without a value', { selected: 'other', other: 'x' }, ['option-value']],
    ['other with a null value', { selected: 'other', other: 'x', value: null }, []],
    ['selected without options', { options: undefined, selected: 'one' }, ['selected-option']],
  ])('judges %s', (_, fields, expected) => {
    expect(assertions(checkOptions(choice(fields), 4))).toEqual(expected);
  });

  it('rejects two options with one id, whatever is selected', () => {
    const options = [
      { id: 'one', label: 'One', value: 1 },
      { id: 'one', label: 'Two', value: 2 },
    ];
    expect(checkOptions(choice({ options, selected: 'one', value: 1 }), 4)).toMatchObject([
      { assertion: 'duplicate-option', line: 4, pointer: '/options/1/id' },
    ]);
    expect(assertions(checkOptions(choice({ options }), null))).toEqual(['duplicate-option']);
  });

  it('reports the line it is given', () => {
    expect(checkOptions(choice({ recommended: 'two' }), 4)).toMatchObject([
      { line: 4, pointer: '/recommended' },
    ]);
  });

  it.each([
    null,
    'text',
    [],
    { options: 'x', selected: 'one', recommended: 'one' },
    { kind: 'choice', options: [null, 1], selected: 2, recommended: {} },
  ])('does not throw for %j', (record) => {
    expect(checkOptions(record, null)).toEqual([]);
  });
});

describe('checkStandaloneRecord', () => {
  const valid = () =>
    readYaml(
      readFileSync(join(fixturesDir, 'valid/decision-record/001-choice-approved.yaml'), 'utf8'),
    ).data as Record<string, unknown>;

  it.each([undefined, 'contract/0.1', 1])('rejects the tag %j', (patstack) => {
    const checks = check({ ...valid(), patstack });
    expect(byId(checks, 'CHK-013')).toEqual(notApplicable('CHK-013'));
    expect(assertions(byId(checks, 'CHK-025').violations)).toContain('schema-tag');
    expect(failedChecks(checks)).toEqual(['CHK-025']);
  });

  it('runs only CHK-013 against another core version', () => {
    const checks = check({ ...valid(), patstack: 'decision-record/0.2' });
    expect(assertions(byId(checks, 'CHK-013').violations)).toEqual(['core-version']);
    expect(checks.slice(1)).toEqual(['CHK-025', 'CHK-027'].map(notApplicable));
  });

  it('still reports YAML violations, and no others, against another core version', () => {
    const { data, violations } = readYaml('patstack: decision-record/0.2\nid: &a x\n');
    const checks = check(data, violations);
    expect(byId(checks, 'CHK-025').violations).toEqual(
      violations.map((v) => ({ ...v, assertion: 'schema' })),
    );
    expect(failedChecks(checks)).toEqual(['CHK-013']);
  });

  it.each([null, [], 'text', { supersedes: 5, topic: [], options: 'x' }])(
    'does not throw for %j',
    (data) => {
      expect(check(data).map((c) => c.check)).toEqual(IDS);
    },
  );
});
