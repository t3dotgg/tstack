import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkManifest } from '../src/checks/manifest.ts';
import { failedChecks, notApplicable, result } from '../src/checks/result.ts';
import { validateSchema } from '../src/schemas.ts';
import type { CheckResult, Violation } from '../src/types.ts';
import { readYaml } from '../src/yaml.ts';
import { expectations, fixturesDir } from './expectations.ts';

const IDS = [2, 4, 5, 6, 9, 11, 14, 16].map((n) => `CHK-${String(n).padStart(3, '0')}`);

const readFixture = (path: string) => readYaml(readFileSync(join(fixturesDir, path), 'utf8'));

function check(data: unknown, yaml: Violation[] = []): CheckResult[] {
  return checkManifest(data, yaml, validateSchema('skill-manifest', data));
}

type Mapping = Record<string, unknown>;

/** The valid fixture's shape, loose enough for the mutations to break it. */
interface Manifest {
  patstack: unknown;
  lifecycle: { execute: Mapping; validate: Mapping };
  contracts: [Mapping, Mapping];
  topics: [Mapping, Mapping & { options: [Mapping, Mapping] }, ...Mapping[]];
  reference_standards: unknown[];
  tools: [Mapping];
  verification: [Mapping, ...Mapping[]];
}

function mutated(mutate: (manifest: Manifest) => void): CheckResult[] {
  const { data } = readFixture('valid/skill-manifest/002-code-review.yaml');
  mutate(data as Manifest);
  return check(data);
}

function byId(checks: CheckResult[], id: string): CheckResult {
  const found = checks.find((c) => c.check === id);
  if (!found) throw new Error(`no result for ${id}`);
  return found;
}

const found = (checks: CheckResult[], id: string): [string, string | null][] =>
  byId(checks, id).violations.map((v) => [v.assertion, v.pointer]);

describe('check results', () => {
  const violation = (assertion: string): Violation => ({
    assertion,
    message: 'm',
    line: null,
    pointer: null,
  });

  it('passes without violations and fails with them', () => {
    expect(result('CHK-001', [], ['x'])).toEqual({
      check: 'CHK-001',
      status: 'pass',
      violations: [],
      not_checked: ['x'],
    });
    expect(result('CHK-001', [violation('a')]).status).toBe('fail');
    expect(notApplicable('CHK-001')).toEqual({
      check: 'CHK-001',
      status: 'not-applicable',
      violations: [],
      not_checked: [],
    });
  });

  it('leaves checks that only repeat the schema out of failed_checks', () => {
    const checks = [
      result('CHK-001', [violation('schema')]),
      result('CHK-002', [violation('schema'), violation('a')]),
      result('CHK-003', []),
      notApplicable('CHK-004'),
    ];
    expect(failedChecks(checks)).toEqual(['CHK-002']);
  });
});

const manifests = expectations.filter((e) => e.schema === 'skill-manifest');

it('has the 19 manifest fixtures', () => {
  expect(manifests).toHaveLength(19);
});

describe.each(manifests)('$path', ({ path, failed_checks }) => {
  it('fails exactly the listed checks', () => {
    const { data, violations } = readFixture(path);
    const checks = check(data, violations);
    expect(checks.map((c) => c.check)).toEqual(IDS);
    expect(failedChecks(checks)).toEqual(failed_checks);
  });
});

describe('checkManifest', () => {
  it('passes the unchanged manifest and lists what it does not check', () => {
    const checks = mutated(() => {});
    expect(checks.map((c) => c.status)).toEqual(IDS.map(() => 'pass'));
    expect(Object.fromEntries(checks.map((c) => [c.check, c.not_checked]))).toEqual({
      'CHK-002': [],
      'CHK-004': ['carried-core-block'],
      'CHK-005': ['path-exists', 'steps-anchor'],
      'CHK-006': [],
      'CHK-009': [],
      'CHK-011': ['other-package-files'],
      'CHK-014': ['template-records'],
      'CHK-016': ['steps-sections'],
    });
  });

  it.each<[string, (m: Manifest) => void, string, string, string]>([
    [
      'a tool path with ".."',
      (m) => (m.tools[0].path = 'scripts/../x'),
      'CHK-005',
      'path-segment',
      '/tools/0/path',
    ],
    [
      'a steps path with ".."',
      (m) => (m.lifecycle.execute.steps = '../SKILL.md#x'),
      'CHK-005',
      'path-segment',
      '/lifecycle/execute/steps',
    ],
    [
      'a tool path that hides ".." behind "#"',
      (m) => (m.tools[0].path = 'a#/../../x'),
      'CHK-005',
      'path-segment',
      '/tools/0/path',
    ],
    [
      'an absolute template path',
      (m) => (m.contracts[0].template = '/etc/REVIEW.md'),
      'CHK-005',
      'path-segment',
      '/contracts/0/template',
    ],
    [
      'a reference standard with ".."',
      (m) => (m.reference_standards[0] = 'references/..'),
      'CHK-005',
      'path-segment',
      '/reference_standards/0',
    ],
    [
      'a second primary',
      (m) => Object.assign(m.contracts[1], { role: 'primary', template: 'T.md' }),
      'CHK-006',
      'one-primary',
      '/contracts/1/role',
    ],
    [
      'a primary without a template',
      (m) => delete m.contracts[0].template,
      'CHK-006',
      'primary-template',
      '/contracts/0',
    ],
    [
      'two verification entries with one id',
      (m) => m.verification.push({ ...m.verification[0], required: false }),
      'CHK-009',
      'duplicate-id',
      '/verification/1/id',
    ],
    [
      'an undeclared tool',
      (m) => {
        delete m.verification[0].command_topic;
        m.verification[0].tool = 'missing';
      },
      'CHK-009',
      'undeclared-tool',
      '/verification/0/tool',
    ],
    [
      'a command_topic of kind choice',
      (m) => (m.verification[0].command_topic = 'review.max-nits'),
      'CHK-009',
      'command-topic-kind',
      '/verification/0/command_topic',
    ],
    [
      'an unknown key in a contract',
      (m) => (m.contracts[0].path = 'REVIEW.md'),
      'CHK-011',
      'unknown-key',
      '/contracts/0/path',
    ],
    [
      'the same topic twice',
      (m) => m.topics.push({ topic: 'review.verify-command', kind: 'command' }),
      'CHK-014',
      'duplicate-topic',
      '/topics/2/topic',
    ],
    [
      'a topic of an undeclared contract type',
      (m) => m.topics.push({ topic: 'deploy.target', kind: 'information' }),
      'CHK-014',
      'topic-prefix',
      '/topics/2/topic',
    ],
    [
      'a family of an undeclared contract type',
      (m) => m.topics.push({ topic: 'deploy.*', kind: 'information' }),
      'CHK-014',
      'topic-prefix',
      '/topics/2/topic',
    ],
    [
      'a patstack topic',
      (m) => m.topics.push({ topic: 'patstack.provisional', kind: 'choice' }),
      'CHK-014',
      'reserved-prefix',
      '/topics/2/topic',
    ],
    [
      'a command family',
      (m) => m.topics.push({ topic: 'review.*', kind: 'command' }),
      'CHK-014',
      'family-kind',
      '/topics/2/kind',
    ],
    [
      'a family with options',
      (m) => m.topics.push({ topic: 'review.*', kind: 'choice', options: m.topics[1].options }),
      'CHK-014',
      'family-options',
      '/topics/2/options',
    ],
    [
      'options on a command topic',
      (m) => (m.topics[0].options = m.topics[1].options),
      'CHK-014',
      'options-kind',
      '/topics/0/options',
    ],
    [
      'two options with one id',
      (m) => (m.topics[1].options[1].id = 'three'),
      'CHK-014',
      'duplicate-option',
      '/topics/1/options/1/id',
    ],
    [
      'an undeclared command_topic',
      (m) => (m.verification[0].command_topic = 'review.other'),
      'CHK-014',
      'undeclared-topic',
      '/verification/0/command_topic',
    ],
    [
      'a repo: steps path',
      (m) => (m.lifecycle.validate.steps = 'repo:docs/check.md'),
      'CHK-016',
      'repo-reference',
      '/lifecycle/validate/steps',
    ],
    [
      'a repo: tool path',
      (m) => (m.tools[0].path = 'repo:scripts/x'),
      'CHK-016',
      'repo-reference',
      '/tools/0/path',
    ],
  ])('rejects %s', (_, mutate, id, assertion, pointer) => {
    const checks = mutated(mutate);
    expect(found(checks, id)).toContainEqual([assertion, pointer]);
    expect(byId(checks, id).violations.every((v) => v.line === null)).toBe(true);
  });

  it('counts a command_topic covered only by a family as declared but not a command', () => {
    const checks = mutated((m) => {
      m.topics[0] = { topic: 'review.*', kind: 'information' };
    });
    expect(found(checks, 'CHK-009')).toEqual([
      ['command-topic-kind', '/verification/0/command_topic'],
    ]);
    expect(byId(checks, 'CHK-014').status).toBe('pass');
  });

  it('runs only CHK-004 against another core version', () => {
    const checks = mutated((m) => (m.patstack = 'skill-manifest/0.2'));
    expect(found(checks, 'CHK-004')).toEqual([['core-version', '/patstack']]);
    expect(checks.filter((c) => c.check !== 'CHK-004')).toEqual(
      IDS.filter((id) => id !== 'CHK-004').map(notApplicable),
    );
  });

  it('still reports YAML violations against another core version', () => {
    const { data, violations } = readYaml('patstack: skill-manifest/0.2\nid: &a x\n');
    const checks = check(data, violations);
    expect(violations).toHaveLength(1);
    expect(byId(checks, 'CHK-002')).toEqual(
      result(
        'CHK-002',
        violations.map((v) => ({ ...v, assertion: 'schema' })),
      ),
    );
    expect(byId(checks, 'CHK-005')).toEqual(notApplicable('CHK-005'));
    expect(failedChecks(checks)).toEqual(['CHK-004']);
  });

  it.each([undefined, 'contract/0.2', 1])('cannot judge the core version of tag %j', (tag) => {
    const checks = mutated((m) => (m.patstack = tag));
    expect(byId(checks, 'CHK-004')).toEqual(notApplicable('CHK-004'));
    expect(byId(checks, 'CHK-005').status).toBe('pass');
  });

  it('carries YAML violations in CHK-002 as schema failures', () => {
    const { data, violations } = readYaml('id: &a x\n');
    const checks = check(data, violations);
    expect(byId(checks, 'CHK-002').violations).toContainEqual({
      ...violations[0],
      assertion: 'schema',
    });
    expect(failedChecks(checks)).toEqual([]);
  });

  const nones = ['contracts', 'topics', 'tools', 'verification', 'lifecycle'];
  it.each([
    null,
    [],
    'text',
    Object.fromEntries(nones.map((key) => [key, 'none'])),
    { contracts: [null, 1], topics: [null, { topic: 1, options: 'none' }], tools: [null] },
    { verification: [null, { id: 1, tool: [], command_topic: {} }], lifecycle: { execute: null } },
    { topics: [{ topic: 'review.x', options: [null, { id: 1 }] }], reference_standards: [1] },
  ])('does not throw for %j', (data) => {
    expect(check(data).map((c) => c.check)).toEqual(IDS);
  });
});
