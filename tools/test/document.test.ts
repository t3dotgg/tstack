import { describe, expect, it } from 'vitest';
import { checkDocument, readDocument, type DocumentInput } from '../src/checks/document.ts';
import { failedChecks, notApplicable } from '../src/checks/result.ts';
import type { CheckResult } from '../src/types.ts';

type Kind = DocumentInput['kind'];

const IDS = [13, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 30, 32, 34].map(
  (n) => `CHK-${String(n).padStart(3, '0')}`,
);
const DATE = '2026-12-03';

const input = (kind: Kind, bytes: Uint8Array, evaluationDate = DATE): DocumentInput => ({
  ...readDocument(kind, bytes),
  evaluationDate,
  location: null,
  baselines: null,
});

const run = (kind: Kind, source: string): CheckResult[] =>
  checkDocument(input(kind, new TextEncoder().encode(source)));

function byId(checks: CheckResult[], id: string): CheckResult {
  const found = checks.find((c) => c.check === id);
  if (!found) throw new Error(`no result for ${id}`);
  return found;
}

const assertions = (checks: CheckResult[], id: string): string[] =>
  byId(checks, id).violations.map((v) => v.assertion);

const front = (lines: string[]): string => ['---', ...lines, '---', ''].join('\n');

const proposed = front(['patstack: contract/0.1', 'contract: review', 'status: proposed']);
const approved = front([
  'patstack: contract/0.1',
  'contract: review',
  'status: approved',
  'approved_by: Jane Doe',
  'approved_on: "2026-11-20"',
]);
const baseline = front([
  'patstack: baseline/0.1',
  'contract: review',
  'profile: acme',
  'version: 1.0.0',
]);

const body = (rules = '', decisions = ''): string =>
  `## Applicability\n\n## Rules\n\n${rules}\n## Decisions\n\n${decisions}`;

const block = (content: string): string => `\`\`\`patstack-decision\n${content}\n\`\`\`\n`;

const record = (id: string, fields: string[] = []): string =>
  block(
    [
      `id: ${id}`,
      'kind: choice',
      'status: approved',
      'origin: authored',
      'topic: review.style',
      'statement: s',
      'value: v',
      'approved_by: Jane Doe',
      'approved_on: "2026-11-20"',
      ...fields,
    ].join('\n'),
  );

const contract = (rules = '', decisions = ''): string => proposed + body(rules, decisions);

describe('checkDocument', () => {
  it('passes a sound document and lists what it does not check', () => {
    const checks = run('contract', contract('- [REV-001] MUST: x\n', record('REV-002')));
    expect(checks.map((c) => c.status)).toEqual(
      IDS.map((id) => (['CHK-030', 'CHK-032', 'CHK-034'].includes(id) ? 'not-applicable' : 'pass')),
    );
    expect(byId(checks, 'CHK-021').not_checked).toEqual(['filename', 'placement']);
  });

  it('matches item ids by prefix and number', () => {
    const checks = run('contract', contract('- [REV-003] MUST: x\n', record('REV-0003')));
    expect(assertions(checks, 'CHK-024')).toEqual(['duplicate-id']);
  });

  it('tells apart item numbers that no double holds', () => {
    const rules = '- [REV-9007199254740992] MUST: x\n- [REV-9007199254740993] MUST: y\n';
    expect(byId(run('contract', contract(rules)), 'CHK-024').status).toBe('pass');
  });

  it('rejects the reserved prefix', () => {
    const checks = run('contract', contract('- [PS-001] MUST: x\n'));
    expect(assertions(checks, 'CHK-024')).toEqual(['reserved-prefix']);
  });

  it.each<[string, string[], string[]]>([
    ['without expires', [], ['duplicate-topic']],
    ['expired the day before', ['expires: "2026-12-02"'], []],
    ['expiring on the evaluation date', ['expires: "2026-12-03"'], ['duplicate-topic']],
    ['with an expires that is no date string', ['expires: 5'], []],
  ])('counts a second record on a topic %s', (_, fields, expected) => {
    const decisions = record('REV-001') + record('REV-002', fields);
    expect(assertions(run('contract', contract('', decisions)), 'CHK-026')).toEqual(expected);
  });

  it('requires topics under the contract type', () => {
    const decisions = record('REV-001').replace('review.style', 'deploy.style');
    const checks = run('contract', contract('', decisions));
    expect(assertions(checks, 'CHK-026')).toEqual(['topic-prefix']);
  });

  it('skips the topic prefix when the contract type is unusable', () => {
    const source = contract('', record('REV-001')).replace('contract: review', 'contract: 1');
    const checks = run('contract', source);
    expect(byId(checks, 'CHK-021').status).toBe('pass');
    expect(byId(checks, 'CHK-026').status).toBe('pass');
  });

  it.each<[string, string, string[]]>([
    ['a missing id, even while proposed', 'supersedes: [REV-009]', ['unresolved']],
    ['a rule', 'supersedes: [REV-005]', ['unresolved']],
    ['a missing successor', 'superseded_by: REV-009', ['unresolved']],
    ['a successor that does not name it', 'superseded_by: REV-001', ['not-reciprocal']],
  ])('judges a supersession of %s', (_, field, expected) => {
    const second = block(`id: REV-002\nstatus: proposed\n${field}`);
    const source = contract('- [REV-005] MUST: x\n', record('REV-001') + second);
    expect(assertions(run('contract', source), 'CHK-028')).toEqual(expected);
  });

  it.each<[string, string, string[]]>([
    ['proposed', '', []],
    ['rejected', '', []],
    ['approved', '', ['not-reciprocal']],
    ['revoked', '', ['not-reciprocal']],
    ['superseded', '\nsuperseded_by: REV-001', ['not-reciprocal', 'not-reciprocal']],
  ])(
    'needs the supersedes of a %s record answered only once it took effect',
    (status, more, expected) => {
      const second = block(`id: REV-002\nstatus: ${status}\nsupersedes: [REV-001]${more}`);
      const checks = run('contract', contract('', record('REV-001') + second));
      expect(assertions(checks, 'CHK-028')).toEqual(expected);
    },
  );

  it.each<[string, string[]]>([
    ['proposed', ['not-in-effect']],
    ['rejected', ['not-in-effect']],
    ['approved', []],
    ['revoked', []],
  ])('judges a superseded_by that names a %s record', (status, expected) => {
    const first = block('id: REV-001\nstatus: superseded\nsuperseded_by: REV-002');
    const second = block(`id: REV-002\nstatus: ${status}\nsupersedes: [REV-001]`);
    const checks = run('contract', contract('', first + second));
    expect(assertions(checks, 'CHK-028')).toEqual(expected);
  });

  it('rejects dates that no calendar has, and leaves other forms to the schema', () => {
    const decisions = ['2027-02-29', '2028-02-29', '2027-04-31', 'soon'].map((date, index) =>
      record(`REV-00${String(index + 1)}`, [`expires: "${date}"`]),
    );
    const found = byId(run('contract', contract('', decisions.join(''))), 'CHK-025').violations;
    expect(found.filter((v) => v.assertion === 'calendar-date')).toMatchObject([
      { pointer: '/expires', message: expect.stringContaining('2027-02-29') as string },
      { pointer: '/expires', message: expect.stringContaining('2027-04-31') as string },
    ]);
  });

  it('forbids placeholders in the front matter of an approved contract', () => {
    const source = approved.replace('Jane Doe', '"{{maintainer}}"') + body();
    expect(byId(run('contract', source), 'CHK-022').violations).toMatchObject([
      { assertion: 'placeholder', line: 5 },
    ]);
  });

  it('forbids placeholders in an approved contract only, fenced or not', () => {
    const rules = '```\n{{name}}\n```\n';
    const checks = run('contract', approved + body(rules));
    expect(byId(checks, 'CHK-022').violations).toMatchObject([
      { assertion: 'placeholder', line: 13 },
    ]);
    expect(byId(run('contract', proposed + body(rules)), 'CHK-022').status).toBe('pass');
  });

  it('does not take another heading for a required one', () => {
    const source = contract().replace('## Rules', '## Rules (current)');
    expect(assertions(run('contract', source), 'CHK-022')).toEqual(['heading']);
  });

  it('asks no Decisions heading or placeholder rule of a baseline', () => {
    const checks = run('baseline', `${baseline}## Applicability\n\n## Rules\n\n{{x}}\n`);
    expect(byId(checks, 'CHK-022').status).toBe('pass');
  });

  it('requires force in every record of a baseline', () => {
    const decisions = record('REV-001', ['force: must']) + record('REV-002');
    const checks = run('baseline', baseline + body('', decisions));
    expect(assertions(checks, 'CHK-034')).toEqual(['missing-force']);
  });

  it('runs only CHK-013 against another core version', () => {
    const checks = run('contract', contract().replace('contract/0.1', 'contract/0.2'));
    expect(assertions(checks, 'CHK-013')).toEqual(['core-version']);
    expect(checks.slice(1)).toEqual(IDS.slice(1).map(notApplicable));
  });

  it('still reports YAML violations, and no others, against another core version', () => {
    const source = front(['patstack: contract/0.2', 'contract: &a review']);
    const checks = run('contract', source);
    expect(assertions(checks, 'CHK-020')).toEqual(['schema']);
    expect(failedChecks(checks)).toEqual(['CHK-013']);
  });

  it.each(['baseline/0.1', '1'])('cannot judge the core version of tag %s', (tag) => {
    const checks = run('contract', contract().replace('contract/0.1', tag));
    expect(byId(checks, 'CHK-013')).toEqual(notApplicable('CHK-013'));
    expect(byId(checks, 'CHK-022').status).toBe('pass');
  });

  it('judges only the grammar and the front matter when there is none', () => {
    const given = input('contract', new TextEncoder().encode('## Rules\n'));
    for (const schema of [given.schema, []]) {
      const checks = checkDocument({ ...given, schema });
      expect(byId(checks, 'CHK-019').status).toBe('fail');
      expect(byId(checks, 'CHK-020').status).toBe('fail');
      expect(failedChecks(checks)).toEqual(['CHK-019']);
      expect(checks.filter((c) => c.status === 'not-applicable').map((c) => c.check)).toEqual(
        IDS.filter((id) => !['CHK-019', 'CHK-020'].includes(id)),
      );
    }
  });

  it('runs the body checks when the front matter breaks the YAML subset', () => {
    const source = contract('- [PS-001] MUST: x\n').replace('review', '&a review');
    const checks = run('contract', source);
    expect(byId(checks, 'CHK-020').status).toBe('fail');
    expect(assertions(checks, 'CHK-024')).toEqual(['reserved-prefix']);
  });

  it('lists CHK-025 for an embedded record that breaks its schema', () => {
    const source = contract('', record('REV-001', ['scope: user']));
    const checks = run('contract', source);
    expect(byId(checks, 'CHK-025').violations).toMatchObject([
      { assertion: 'record-schema', line: 14, pointer: '/scope' },
    ]);
    expect(failedChecks(checks)).toEqual(['CHK-025']);
  });

  it('rejects two options with one id in an embedded record', () => {
    const options = 'options: [{ id: v, label: A, summary: a }, { id: v, label: B, summary: b }]';
    const checks = run(
      'contract',
      contract('', record('REV-001', [options, 'selected: v', 'recommended: v', 'rationale: r'])),
    );
    expect(byId(checks, 'CHK-027').violations).toMatchObject([
      { assertion: 'duplicate-option', line: 14, pointer: '/options/1/id' },
    ]);
    expect(failedChecks(checks)).toEqual(['CHK-027']);
  });

  it('keeps the file line of a YAML violation in a record', () => {
    const checks = run('contract', contract('', record('REV-001', ['x-a: &a 1'])));
    expect(byId(checks, 'CHK-025').violations).toMatchObject([
      { assertion: 'record-schema', line: 23 },
    ]);
  });

  it('fails once for each unreadable block and still checks the next record', () => {
    const decisions = ['', '- a', 'a: ['].map(block).join('') + record('PS-001');
    const source = contract('', decisions);
    const starts = source
      .split('\n')
      .flatMap((line, index) => (line === '```patstack-decision' ? [index + 2] : []));
    const checks = run('contract', source);
    expect(byId(checks, 'CHK-025').violations.map((v) => v.line)).toEqual([
      ...starts.slice(0, 3),
      starts[3],
    ]);
    expect(assertions(checks, 'CHK-024')).toEqual(['reserved-prefix']);
    for (const id of ['CHK-026', 'CHK-027', 'CHK-028']) {
      expect(byId(checks, id).status).toBe('pass');
    }
  });

  it.each(['supersedes: 5', 'topic: []', 'options: x', 'id: 5\nsuperseded_by: {}', 'x-a: .nan'])(
    'does not throw for a record with %j',
    (content) => {
      const checks = run('baseline', baseline + body('', block(content)));
      expect(checks.map((c) => c.check)).toEqual(IDS);
    },
  );
});
