import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_VERSION, readTag, RESERVED_CONTRACT_TYPES, validateSchema } from '../src/schemas.ts';
import { readYaml } from '../src/yaml.ts';
import { expectations, fixturesDir } from './expectations.ts';
import { readDocument } from '../src/checks/document.ts';
import type { Kind } from '../src/types.ts';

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

  // YAML has numbers that JSON does not, and the schema library accepts them as "any value".
  it.each(['.nan', '-.inf', '1e999'])('rejects %s, which JSON cannot hold', (number) => {
    const { data, violations } = readYaml(`
patstack: decision-record/0.1
id: REV-001
kind: choice
topic: review.max-nits
status: approved
origin: authored
statement: The limit.
value: {limits: [1, ${number}]}
approved_by: Jane Doe
approved_on: "2026-11-20"
`);
    expect(violations).toEqual([]);
    expect(validateSchema('decision-record', data)).toMatchObject([
      { assertion: 'schema', pointer: '/value/limits/1' },
    ]);
  });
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

const messages = (data: unknown): string[] =>
  validateSchema('contract', data).map((v) => v.message);

describe('schema messages', () => {
  it('lists the values an enumeration allows', () => {
    expect(messages({ ...proposed, status: 'accepted' })).toContain(
      '/status must be one of "proposed", "approved"',
    );
  });

  it('shows what is forbidden, and where the schema says so', () => {
    expect(messages({ ...proposed, approved_by: 'Jane Doe' })).toEqual([
      'the document must not match {"anyOf":[{"required":["approved_by"]},' +
        '{"required":["approved_on"]}]} (schema #/else/not)',
    ]);
  });

  it('says of two YAML documents what their author can do', () => {
    expect(readYaml('a: 1\n...\nb: 2\n').violations.map((v) => v.message)).toEqual([
      'there is more than one YAML document here; only one is allowed',
    ]);
  });
});

// Dropping the "if" errors must never leave a broken document without a violation.
const rejected = expectations.filter((e) => e.expected_error && e.schema !== 'run-report');

it.each(rejected)('still names what the schema rejects in $path', ({ path, schema }) => {
  const bytes = readFileSync(join(fixturesDir, path));
  const found =
    schema === 'contract' || schema === 'baseline'
      ? readDocument(schema, bytes).schema
      : validateSchema(schema as Kind, readYaml(bytes.toString('utf8')).data);
  expect(found).not.toEqual([]);
  expect(found.filter((v) => /"(if|then|else)" schema/.test(v.message))).toEqual([]);
});
