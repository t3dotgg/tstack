import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_VERSION, readTag, RESERVED_CONTRACT_TYPES, validateSchema } from '../src/schemas.ts';
import { readYaml } from '../src/yaml.ts';
import { expectations, fixturesDir } from './expectations.ts';

const proposed = { patstack: 'contract/0.1', contract: 'review', status: 'proposed' };

it('takes the core version from the schemas', () => {
  expect(CORE_VERSION).toBe('0.1');
});

it('knows the reserved contract types', () => {
  expect([...RESERVED_CONTRACT_TYPES].sort()).toEqual([
    'agents',
    'changelog',
    'claude',
    'codeowners',
    'contributing',
    'gemini',
    'licence',
    'license',
    'patstack',
    'readme',
    'task',
  ]);
});

describe('validateSchema', () => {
  it('applies draft 2020-12 across files', () => {
    const approved = { ...proposed, status: 'approved' };
    expect(validateSchema('contract', approved).map((v) => v.assertion)).toContain('schema');
    expect(validateSchema('contract', proposed)).toEqual([]);
  });

  it('names unknown keys', () => {
    expect(validateSchema('contract', { ...proposed, scope: 'user' })).toMatchObject([
      { assertion: 'unknown-key', pointer: '/scope' },
    ]);
  });

  it('escapes "~" and "/" in the pointer of an unknown key', () => {
    expect(validateSchema('contract', { ...proposed, 'a/b~c': 1 })).toMatchObject([
      { pointer: '/a~1b~0c' },
    ]);
  });

  it.each([null, 'text', [], NaN, { ...proposed, status: Infinity }])(
    'reports %j instead of throwing',
    (data) => {
      expect(validateSchema('contract', data)).not.toEqual([]);
    },
  );
});

describe('readTag', () => {
  it('reads a schema tag', () => {
    expect(readTag({ patstack: 'contract/0.2' })).toEqual({ kind: 'contract', version: '0.2' });
  });

  it('returns a kind the validator does not support', () => {
    expect(readTag({ patstack: 'run-report/0.1' })).toEqual({
      kind: 'run-report',
      version: '0.1',
    });
  });

  it.each([
    null,
    'contract/0.1',
    {},
    { patstack: 0.1 },
    { patstack: 'contract' },
    { patstack: 'contract/1' },
    { patstack: 'contract/0.1.0' },
    { patstack: '/0.1' },
    { patstack: 'a/contract/0.1' },
  ])('finds no tag in %j', (data) => {
    expect(readTag(data)).toBeNull();
  });
});

const fixtures = expectations.filter(
  (e) =>
    (e.schema === 'skill-manifest' || e.schema === 'decision-record') &&
    /\.(yaml|json)$/.test(e.path),
);

describe('schema fixtures', () => {
  it('include both kinds', () => {
    expect(new Set(fixtures.map((e) => e.schema))).toEqual(
      new Set(['skill-manifest', 'decision-record']),
    );
  });

  it.each(fixtures)('$path has the expected schema_valid', (fixture) => {
    const { data, violations } = readYaml(readFileSync(join(fixturesDir, fixture.path), 'utf8'));
    const kind = fixture.schema as 'skill-manifest' | 'decision-record';
    const all = [...violations, ...validateSchema(kind, data)];
    expect(all.length === 0, JSON.stringify(all)).toBe(fixture.schema_valid);
  });
});
