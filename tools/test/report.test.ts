import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isMapping, type Mapping } from '../src/checks/data.ts';
import { checkReport } from '../src/checks/report.ts';
import { validateSchema } from '../src/schemas.ts';
import type { CheckResult } from '../src/types.ts';
import { readYaml } from '../src/yaml.ts';
import { expectations, fixturesDir } from './expectations.ts';

type Loose<Key extends string> = Partial<Record<Key, unknown>>;
type Stage = Loose<'stage' | 'status' | 'reason'>;
type Source = Loose<
  'path' | 'trust' | 'valid' | 'loaded_in' | 'kind' | 'contract' | 'status' | 'version'
>;
type Question = Loose<
  'id' | 'stage' | 'kind' | 'topic' | 'reason' | 'target' | 'persistence_offer'
> & {
  answer: Loose<'source' | 'selected' | 'text' | 'scope' | 'excluded'>;
};

type Write = Loose<'path' | 'scope' | 'items' | 'approval'>;
type Check = Loose<'check' | 'required' | 'status' | 'source' | 'approval' | 'evidence'>;

/** The shape of the valid fixtures, loose enough for the mutations to break it. */
interface Report {
  patstack: unknown;
  interactive: unknown;
  mode: unknown;
  stages: [Stage, Stage, Stage, Stage, Stage, Stage, ...Stage[]];
  sources: [Source, Source, Source, Source, Source, ...Source[]];
  instructions: unknown[];
  resolved: [
    Loose<'topic' | 'source' | 'applies_to'>,
    ...Loose<'topic' | 'source' | 'applies_to'>[],
  ];
  overridden: [unknown];
  questions: [Question, Question, ...Question[]];
  writes: [Write, ...Write[]];
  findings: unknown[];
  verification: [Check, ...Check[]];
  blocked_actions: [Loose<'finding'>];
  effects: Loose<'declared' | 'observed' | 'escalation_approved'>;
  outcome: unknown;
}
type Mutation = (report: Report) => unknown;
type Found = [string, string | null][];

const readFixture = (path: string): unknown =>
  readYaml(readFileSync(join(fixturesDir, path), 'utf8')).data;

const manifest = (): Mapping => {
  const data = readFixture('valid/skill-manifest/002-code-review.yaml');
  if (!isMapping(data)) throw new Error('the manifest fixture is not a mapping');
  return data;
};

function reportPath(number: string): string {
  return known(expectations.find((e) => e.path.startsWith(`valid/run-report/${number}-`))).path;
}

function check(
  number: string,
  mutate: Mutation,
  skill: Mapping | null = manifest(),
): CheckResult[] {
  const report = readFixture(reportPath(number)) as Report;
  mutate(report);
  return checkReport(report, [], validateSchema('run-report', report), skill);
}

/** What a fixture is known to have. */
function known<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture lacks what this test changes');
  return value;
}

function byId(checks: CheckResult[], id: string): CheckResult {
  return known(checks.find((c) => c.check === id));
}

const violations = (checks: CheckResult[], id: string): Found =>
  byId(checks, id).violations.map((v) => [v.assertion, v.pointer]);

/** Cases of one check: a valid fixture, what is changed in it, and what the check then finds. */
function cases(id: string, table: [string, string, Mutation, Found][]): void {
  it.each(table)(`${id}: %s`, (_, fixture, mutate, expected) => {
    expect(violations(check(fixture, mutate), id)).toEqual(expected);
  });
}

const sourceAt = (r: Report, path: string): Source => known(r.sources.find((s) => s.path === path));
const skipped = (stage: unknown, reason: string) => ({ stage, status: 'skipped', reason });
const completed = (stage: string) => ({ stage, status: 'completed' });
const blockedFrom =
  (index: number): Mutation =>
  (r) => {
    for (const [i, { stage }] of r.stages.slice(0, 5).entries()) {
      if (i === index) r.stages[i] = { stage, status: 'blocked' };
      if (i > index) r.stages[i] = skipped(stage, 'upstream-blocked');
    }
  };
/** A mid-execution re-entry, whose persist entry is the given one. */
const reentry =
  (persist: object): Mutation =>
  (r) =>
    r.stages.splice(5, 0, completed('resolve'), persist, completed('execute'));

const decision = (fields: object = {}) => ({
  id: 'Q-009',
  stage: 'resolve',
  kind: 'decision',
  topic: 'task.extent',
  reason: 'missing',
  prompt: 'What to review?',
  options: [
    { id: 'all', label: 'All', summary: 'Everything.' },
    { id: 'staged', label: 'Staged', summary: 'Staged changes only.' },
  ],
  recommended: 'all',
  rationale: 'The request names no limit.',
  answer: { source: 'human', selected: 'all' },
  ...fields,
});
const approval = (fields: object = {}) => ({
  id: 'Q-009',
  stage: 'execute',
  kind: 'approval',
  target: ['make', 'docs'],
  prompt: 'Run make docs.',
  answer: { source: 'human', selected: 'approve' },
  ...fields,
});
const escalation = (level: string, fields: object = {}) =>
  approval({ target: `effects:${level}`, ...fields });
const OFFER = { scopes: ['task', 'repository'], recommended: 'repository' };

const ids = Array.from({ length: 14 }, (_, n) => `CHK-${String(40 + n).padStart(3, '0')}`);

describe('all checks', () => {
  it('gives one result for each, in order', () => {
    expect(check('001', () => undefined).map((c) => c.check)).toEqual(ids);
  });

  it('judges nothing in a report of another core version, and does not pass it', () => {
    const checks = check('001', (r) => (r.patstack = 'run-report/0.2'));
    expect(violations(checks, 'CHK-053')).toEqual([['core-version', '/patstack']]);
    expect(new Set(checks.slice(0, -1).map((c) => c.status))).toEqual(new Set(['not-applicable']));
  });

  it.each([null, [], 'x', {}, { stages: 'x', questions: [1], writes: [{}], findings: [null] }])(
    'survives %j',
    (data) => {
      const checks = checkReport(data, [], validateSchema('run-report', data), null);
      expect(checks.map((c) => c.check)).toEqual(ids);
      expect(byId(checks, 'CHK-053').status).toBe('fail');
    },
  );

  /** Every copy of a value in which one part, at any depth, is replaced. */
  function* broken(value: unknown): Generator {
    yield* [null, 1, 'constructor', [], [null], [[]], [{}], {}];
    if (typeof value !== 'object' || value === null) return;
    for (const [key, part] of Object.entries(value)) {
      for (const other of broken(part)) {
        yield Array.isArray(value) ? value.with(Number(key), other) : { ...value, [key]: other };
      }
    }
  }

  it.each(['002', '005', '006'])('survives any part of %s with a wrong value', (number) => {
    const skill = manifest();
    for (const data of broken(readFixture(reportPath(number)))) {
      expect(checkReport(data, [], [], skill).map((c) => c.check)).toEqual(ids);
    }
  });
});

describe('stages', () => {
  it('CHK-040: says whether "upstream-blocked" is missing or out of place', () => {
    const messages = (mutate: Mutation) =>
      byId(check('001', mutate), 'CHK-040').violations.map((v) => v.message);
    expect(messages((r) => (r.stages[4] = skipped('execute', 'upstream-blocked')))).toEqual([
      '/stages/4: no earlier entry is blocked or failed',
    ]);
    const late: Mutation = (r) => {
      blockedFrom(2)(r);
      r.stages.push(skipped('persist', 'nothing-to-persist'));
    };
    expect(messages(late)).toEqual([
      '/stages/6: the reason is "upstream-blocked" after a blocked or failed entry',
    ]);
  });

  cases('CHK-040', [
    [
      'accepts a final persist skipped after a blocked stage',
      '001',
      (r) => {
        blockedFrom(2)(r);
        r.stages.push(skipped('persist', 'upstream-blocked'));
      },
      [],
    ],
    ['leaves a status of the wrong type to the schema', '001', (r) => (r.stages[4].status = 1), []],
    ['accepts a mid-execution re-entry', '001', reentry(completed('persist')), []],
    [
      'accepts a deferred write',
      '001',
      (r) => {
        reentry(skipped('persist', 'deferred'))(r);
        r.stages.push(completed('persist'));
      },
      [],
    ],
    [
      'accepts a deferred write that a failed stage prevented',
      '001',
      (r) => {
        reentry(skipped('persist', 'deferred'))(r);
        r.stages[7] = { stage: 'execute', status: 'failed' };
      },
      [],
    ],
    [
      'rejects a deferred write when the final persist had nothing to write',
      '001',
      (r) => {
        reentry(skipped('persist', 'deferred'))(r);
        r.stages.push(skipped('persist', 'nothing-to-persist'));
      },
      [['skip-reason', '/stages/6']],
    ],
    [
      'rejects a deferred write that nothing followed',
      '001',
      reentry(skipped('persist', 'deferred')),
      [['skip-reason', '/stages/6']],
    ],
    [
      'rejects another reason for the final persist after a blocked stage',
      '001',
      (r) => {
        blockedFrom(2)(r);
        r.stages.push(skipped('persist', 'nothing-to-persist'));
      },
      [['skip-reason', '/stages/6']],
    ],
    [
      'rejects a skipped stage of an unknown name',
      '001',
      (r) => (r.stages[1].stage = 'constructor'),
      [
        ['stage-sequence', '/stages'],
        ['skip-reason', '/stages/1'],
      ],
    ],
    ['accepts a final persist', '001', (r) => r.stages.push(completed('persist')), []],
    ['accepts a cancelled run', '001', (r) => (r.stages[4] = skipped('execute', 'cancelled')), []],
    [
      'rejects a missing stage',
      '001',
      (r) => r.stages.splice(1, 1),
      [['stage-sequence', '/stages']],
    ],
    [
      'rejects two final persists',
      '001',
      (r) => r.stages.push(completed('persist'), completed('persist')),
      [['stage-sequence', '/stages']],
    ],
    [
      'rejects a skipped validate',
      '001',
      (r) => (r.stages[5] = skipped('validate', 'cancelled')),
      [['skip-reason', '/stages/5']],
    ],
    [
      'rejects a skip without a reason',
      '001',
      (r) => delete r.stages[1].reason,
      [['skip-reason', '/stages/1']],
    ],
    [
      'rejects a reason without a skip',
      '001',
      (r) => (r.stages[2].reason = 'cancelled'),
      [['skip-reason', '/stages/2']],
    ],
    [
      'rejects a reason of another stage',
      '001',
      (r) => (r.stages[2] = skipped('resolve', 'nothing-to-persist')),
      [['skip-reason', '/stages/2']],
    ],
    [
      'rejects "deferred" on the first persist',
      '001',
      (r) => (r.stages[3].reason = 'deferred'),
      [['skip-reason', '/stages/3']],
    ],
    [
      'rejects "deferred" on the final persist',
      '001',
      (r) => r.stages.push(skipped('persist', 'deferred')),
      [['skip-reason', '/stages/6']],
    ],
    [
      'rejects "non-interactive" in an interactive run',
      '001',
      (r) => (r.stages[3].reason = 'non-interactive'),
      [['skip-reason', '/stages/3']],
    ],
    [
      'rejects a persist that ran in a non-interactive run',
      '004',
      (r) => (r.stages[3] = completed('persist')),
      [['skip-reason', '/stages/3']],
    ],
    [
      'rejects another reason in a non-interactive run',
      '004',
      (r) => (r.stages[3].reason = 'nothing-to-persist'),
      [['skip-reason', '/stages/3']],
    ],
    [
      'rejects "upstream-blocked" when nothing was blocked',
      '001',
      (r) => (r.stages[4] = skipped('execute', 'upstream-blocked')),
      [['skip-reason', '/stages/4']],
    ],
    [
      'rejects "cancelled" in a non-interactive run',
      '004',
      (r) => (r.stages[4] = skipped('execute', 'cancelled')),
      [['skip-reason', '/stages/4']],
    ],
    [
      'rejects a bootstrap skipped for the reason of a persist',
      '001',
      (r) => (r.stages[1].reason = 'non-interactive'),
      [['skip-reason', '/stages/1']],
    ],
    ['accepts a blocked stage that stops the rest', '001', blockedFrom(2), []],
    [
      'rejects a stage that runs after a failed one',
      '001',
      (r) => (r.stages[2].status = 'failed'),
      [
        ['upstream-blocked', '/stages/3'],
        ['upstream-blocked', '/stages/4'],
      ],
    ],
    [
      'rejects a blocked action that names no finding',
      '005',
      (r) => (r.blocked_actions[0].finding = 'F-009'),
      [['blocked-finding', '/blocked_actions/0/finding']],
    ],
  ]);
});

describe('mode', () => {
  const repoContract = (r: Report) => sourceAt(r, 'repo:REVIEW.md');
  const bootstrapped =
    (mode: string): Mutation =>
    (r) => {
      r.mode = mode;
      r.stages[1] = completed('bootstrap');
    };
  const all =
    (...mutations: Mutation[]): Mutation =>
    (r) => {
      for (const mutate of mutations) mutate(r);
    };
  const teamBaseline =
    (fields: object = {}): Mutation =>
    (r) =>
      r.sources.push({
        path: 'team/platform:REVIEW.md',
        trust: 'trusted',
        valid: true,
        loaded_in: 'discover',
        kind: 'baseline',
        contract: 'review',
        version: '1.0.0',
        ...fields,
      });
  const proposed: Mutation = (r) => (repoContract(r).status = 'proposed');

  cases('CHK-041', [
    [
      'knows an invalid contract of the working tree by its path alone',
      '006',
      (r) => {
        r.sources[4] = {
          path: 'repo:REVIEW.md',
          trust: 'provisional',
          valid: false,
          loaded_in: 'discover',
        };
        r.questions[0].answer.selected = 'use-working-tree';
      },
      [['mode', '/mode']],
    ],
    ['leaves a mode of the wrong type to the schema', '001', (r) => (r.mode = 1), []],
    [
      'finds the provisional answer among other questions',
      '006',
      (r) => {
        r.sources[4].status = 'proposed';
        r.questions[0].answer.selected = 'use-working-tree';
        r.questions.push(decision());
      },
      [['mode', '/mode']],
    ],
    [
      'rejects another mode',
      '001',
      (r) => (r.mode = 'raw-bootstrap'),
      [
        ['mode', '/mode'],
        ['bootstrap-skip', '/stages/1'],
      ],
    ],
    [
      'accepts raw-bootstrap for a proposed contract',
      '001',
      all(proposed, bootstrapped('raw-bootstrap')),
      [],
    ],
    ['rejects contract-execution on a proposed contract', '001', proposed, [['mode', '/mode']]],
    [
      'rejects contract-execution on a contract of another type',
      '001',
      (r) => (repoContract(r).contract = 'architecture'),
      [['mode', '/mode']],
    ],
    [
      'rejects contract-execution on a baseline',
      '001',
      (r) => (repoContract(r).kind = 'baseline'),
      [['mode', '/mode']],
    ],
    [
      'rejects contract-execution on an invalid contract',
      '001',
      (r) => (repoContract(r).valid = false),
      [['mode', '/mode']],
    ],
    [
      'rejects contract-execution on a contract this run wrote',
      '002',
      (r) => {
        r.mode = 'contract-execution';
        r.stages[1] = skipped('bootstrap', 'contract-execution');
      },
      [['mode', '/mode']],
    ],
    [
      'accepts policy-bootstrap with a team baseline',
      '001',
      all(proposed, teamBaseline(), bootstrapped('policy-bootstrap')),
      [],
    ],
    [
      'rejects raw-bootstrap with a team baseline',
      '001',
      all(proposed, teamBaseline(), bootstrapped('raw-bootstrap')),
      [['mode', '/mode']],
    ],
    [
      'ignores an invalid baseline',
      '001',
      all(proposed, teamBaseline({ valid: false }), bootstrapped('raw-bootstrap')),
      [],
    ],
    [
      'ignores a baseline of another type',
      '001',
      all(proposed, teamBaseline({ contract: 'architecture' }), bootstrapped('raw-bootstrap')),
      [],
    ],
    ['ignores the reference standard', '002', () => undefined, []],
    [
      'rejects a bootstrap that ran in contract-execution',
      '001',
      (r) => (r.stages[1] = completed('bootstrap')),
      [['bootstrap-skip', '/stages/1']],
    ],
    [
      'rejects "no-primary-contract" with a primary contract',
      '001',
      (r) => (r.stages[1].reason = 'no-primary-contract'),
      [['bootstrap-skip', '/stages/1']],
    ],
    ['accepts a bootstrap skipped by a blocked stage', '011', () => undefined, []],
    [
      'uses the trusted revision when the operator chose it',
      '006',
      (r) => (r.sources[4].status = 'proposed'),
      [],
    ],
    [
      'uses the working tree when the operator chose it',
      '006',
      (r) => {
        r.sources[4].status = 'proposed';
        r.questions[0].answer.selected = 'use-working-tree';
      },
      [['mode', '/mode']],
    ],
    [
      'ignores provisional content that was not admitted',
      '006',
      (r) => r.sources.splice(3, 1),
      [['mode', '/mode']],
    ],
  ]);

  const without = { ...manifest(), contracts: [{ contract: 'review', role: 'consumed' }] };

  it('CHK-041: wants "no-primary-contract" from a skill without a primary contract', () => {
    const found = (mutate: Mutation) => violations(check('001', mutate, without), 'CHK-041');
    expect(found((r) => (r.stages[1].reason = 'no-primary-contract'))).toEqual([]);
    expect(found(() => undefined)).toEqual([['bootstrap-skip', '/stages/1']]);
    expect(found(bootstrapped('raw-bootstrap'))).toEqual([
      ['mode', '/mode'],
      ['bootstrap-skip', '/stages/1'],
    ]);
  });

  it('CHK-041: cannot tell a contract deleted in the working tree from an unchanged one', () => {
    const admitted: Mutation = (r) => {
      r.sources.splice(4, 1);
      r.questions[0].answer.selected = 'use-working-tree';
    };
    for (const mutate of [admitted, all(admitted, bootstrapped('raw-bootstrap'))]) {
      const found = byId(check('006', mutate), 'CHK-041');
      expect(found.violations).toEqual([]);
      expect(found.not_checked).toEqual(['working-tree-contract']);
    }
    const policy = byId(check('006', all(admitted, bootstrapped('policy-bootstrap'))), 'CHK-041');
    expect(policy.violations.map((v) => v.assertion)).toEqual(['mode']);
  });

  it('CHK-041: still compares the mode with the bootstrap entry without a manifest', () => {
    const found = byId(
      check('001', (r) => (r.mode = 'raw-bootstrap'), null),
      'CHK-041',
    );
    expect(found.violations.map((v) => v.assertion)).toEqual(['bootstrap-skip']);
    expect(found.not_checked).toEqual(['mode-table']);
    expect(
      byId(
        check('001', () => undefined),
        'CHK-041',
      ).not_checked,
    ).toEqual([]);
  });
});

describe('questions', () => {
  const resolvedQuestion =
    (fields: object): Mutation =>
    (r) =>
      r.questions.push(decision({ topic: 'review.max-nits', persistence_offer: OFFER, ...fields }));
  const nits = (r: Report) => known(r.resolved.find((x) => x.topic === 'review.max-nits'));

  cases('CHK-042', [
    [
      'rejects a question on a resolved topic',
      '006',
      resolvedQuestion({}),
      [['resolved-topic', '/questions/1/topic']],
    ],
    [
      'rejects an information question too',
      '006',
      resolvedQuestion({ kind: 'information' }),
      [['resolved-topic', '/questions/1/topic']],
    ],
    [
      'accepts one that reopens the item',
      '006',
      resolvedQuestion({ reason: 'reopened', reopens: 'repo:REVIEW.md#REV-004' }),
      [],
    ],
    [
      'rejects one that reopens another item',
      '006',
      resolvedQuestion({ reason: 'reopened', reopens: 'repo:REVIEW.md#REV-001' }),
      [['resolved-topic', '/questions/1/topic']],
    ],
    [
      'rejects a citation without the reason',
      '006',
      resolvedQuestion({ reopens: 'repo:REVIEW.md#REV-004' }),
      [['resolved-topic', '/questions/1/topic']],
    ],
    [
      'accepts a topic that its own answer resolves',
      '006',
      (r) => {
        nits(r).source = 'task:Q-009';
        resolvedQuestion({})(r);
      },
      [],
    ],
    ['accepts a question whose answer was then written', '002', () => undefined, []],
    [
      'rejects a question asked after the write',
      '002',
      (r) => r.questions.reverse(),
      [['resolved-topic', '/questions/1/topic']],
    ],
    [
      'rejects a question on an item that another write holds',
      '002',
      (r) => (r.writes[0].path = 'user:REVIEW.md'),
      [['resolved-topic', '/questions/0/topic']],
    ],
    [
      'accepts a question for the paths that a scoped item leaves open',
      '006',
      (r) => {
        nits(r).applies_to = ['legacy/**'];
        r.resolved.push({ topic: 'review.max-nits', source: 'task:Q-009' });
        resolvedQuestion({})(r);
      },
      [],
    ],
    [
      'accepts such a question without an answer',
      '006',
      (r) => {
        nits(r).applies_to = ['legacy/**'];
        resolvedQuestion({ answer: { source: 'none' } })(r);
      },
      [],
    ],
    [
      'accepts a question for the paths where an exception waives the item',
      '006',
      (r) => {
        r.resolved.push({
          topic: 'review.max-nits',
          source: 'task:Q-009',
          applies_to: ['legacy/**'],
        });
        resolvedQuestion({})(r);
      },
      [],
    ],
    [
      'accepts such a question when nothing resolves the topic there',
      '006',
      (r) => {
        const { source: item } = nits(r);
        r.overridden = [{ item, by: 'repo:REVIEW.md#REV-009' }];
        resolvedQuestion({ answer: { source: 'none' } })(r);
      },
      [],
    ],
    [
      'rejects a question when only another topic is resolved in parts',
      '006',
      (r) => {
        r.resolved.push({ topic: 'review.other', source: 'task:Q-009', applies_to: ['legacy/**'] });
        resolvedQuestion({})(r);
      },
      [['resolved-topic', '/questions/1/topic']],
    ],
    [
      'rejects a second resolution that names no paths',
      '006',
      (r) => {
        r.resolved.push({ topic: 'review.max-nits', source: 'task:Q-009' });
        resolvedQuestion({})(r);
      },
      [['resolved-topic', '/questions/1/topic']],
    ],
  ]);

  it('CHK-042: says that it cannot tell which paths a question was about', () => {
    const gaps = (mutate: Mutation) => byId(check('006', mutate), 'CHK-042').not_checked;
    const inParts: Mutation = (r) => (nits(r).applies_to = ['legacy/**']);
    expect(gaps(inParts)).toEqual([]);
    expect(gaps(resolvedQuestion({}))).toEqual([]);
    expect(
      gaps((r) => {
        inParts(r);
        resolvedQuestion({})(r);
      }),
    ).toEqual(['question-paths']);
  });

  const ask =
    (fields: object): Mutation =>
    (r) =>
      r.questions.push(decision(fields));
  const option = (id: string) => ({ id, label: id, summary: id });

  cases('CHK-043', [
    [
      'accepts an information question without an offer when nobody was there to see it',
      '004',
      (r) => {
        r.questions.push({
          id: 'Q-001',
          stage: 'resolve',
          kind: 'information',
          topic: 'review.x',
          reason: 'missing',
          answer: { source: 'none' },
        });
      },
      [],
    ],
    [
      'accepts five options',
      '001',
      (r) =>
        r.questions.push(decision({ options: ['all', 'b', 'c', 'd', 'e'].map((id) => ({ id })) })),
      [],
    ],
    [
      'rejects a decision without options',
      '001',
      (r) => r.questions.push(decision({ options: undefined })),
      [
        ['option-count', '/questions/0/options'],
        ['recommended', '/questions/0/recommended'],
      ],
    ],
    [
      'leaves a topic of the wrong type to the schema',
      '001',
      (r) => r.questions.push(decision({ topic: 1 })),
      [],
    ],
    ['accepts a task question without an offer', '001', ask({}), []],
    [
      'rejects one option',
      '001',
      ask({ options: [option('all')] }),
      [['option-count', '/questions/0/options']],
    ],
    [
      'rejects six options',
      '001',
      ask({ options: ['all', 'b', 'c', 'd', 'e', 'f'].map(option) }),
      [['option-count', '/questions/0/options']],
    ],
    [
      'rejects two options with one id',
      '001',
      ask({ options: [option('all'), option('all')] }),
      [['duplicate-option', '/questions/0/options/1/id']],
    ],
    [
      'rejects a recommendation that is no option',
      '001',
      ask({ recommended: 'none' }),
      [['recommended', '/questions/0/recommended']],
    ],
    [
      'rejects an empty rationale',
      '001',
      ask({ rationale: ' ' }),
      [['rationale', '/questions/0/rationale']],
    ],
    [
      'rejects an offer on a task topic',
      '001',
      ask({ persistence_offer: OFFER }),
      [['persistence-offer', '/questions/0/persistence_offer']],
    ],
    [
      'rejects a declared topic without an offer',
      '001',
      ask({ topic: 'review.x' }),
      [['persistence-offer', '/questions/0/persistence_offer']],
    ],
    [
      'rejects an information question without an offer',
      '002',
      (r) => {
        r.questions[0].kind = 'information';
        delete r.questions[0].persistence_offer;
      },
      [['persistence-offer', '/questions/0/persistence_offer']],
    ],
    [
      'rejects an offer that recommends a scope it does not list',
      '001',
      ask({ topic: 'review.x', persistence_offer: { scopes: ['task'], recommended: 'user' } }),
      [['recommended-scope', '/questions/0/persistence_offer/recommended']],
    ],
    [
      'accepts a conflict question on its finding',
      '005',
      ask({ reason: 'conflict', topic: 'task.conflict.f-001' }),
      [],
    ],
    [
      'rejects a conflict question on another kind of finding',
      '005',
      ask({ reason: 'conflict', topic: 'task.conflict.f-002' }),
      [['finding-topic', '/questions/0/topic']],
    ],
    [
      'rejects a conflict question on another topic',
      '005',
      ask({ reason: 'conflict' }),
      [['finding-topic', '/questions/0/topic']],
    ],
    [
      'rejects a drift question without its finding',
      '005',
      ask({ reason: 'drift', topic: 'task.drift.f-009' }),
      [['finding-topic', '/questions/0/topic']],
    ],
    [
      'rejects the topic of a finding for another reason',
      '005',
      ask({ topic: 'task.conflict.f-001' }),
      [['finding-topic', '/questions/0/topic']],
    ],
    ['accepts the provisional question', '006', () => undefined, []],
  ]);

  const approve =
    (fields: object): Mutation =>
    (r) =>
      r.questions.push(approval(fields));
  const stage: Found = [['question-stage', '/questions/0/stage']];

  cases('CHK-044', [
    [
      'leaves a stage of the wrong type to the schema',
      '001',
      (r) => r.questions.push(decision({ stage: 1 })),
      [],
    ],
    ['accepts a decision in validate', '001', ask({ stage: 'validate' }), []],
    ['rejects a decision in execute', '001', ask({ stage: 'execute' }), stage],
    ['rejects a decision in bootstrap', '001', ask({ stage: 'bootstrap' }), stage],
    ['rejects another decision in discover', '001', ask({ stage: 'discover' }), stage],
    [
      'rejects an information question in persist',
      '002',
      (r) => (r.questions[0].stage = 'persist'),
      stage,
    ],
    [
      'rejects the provisional question outside discover',
      '006',
      (r) => (r.questions[0].stage = 'resolve'),
      [['provisional-question', '/questions/0/topic']],
    ],
    [
      'rejects a second provisional question',
      '006',
      (r) => r.questions.push(r.questions[0]),
      [['provisional-question', '/questions/1/topic']],
    ],
    ['accepts a command approval in execute', '001', approve({}), []],
    ['accepts a command approval in validate', '001', approve({ stage: 'validate' }), []],
    ['rejects a command approval in persist', '001', approve({ stage: 'persist' }), stage],
    ['accepts an escalation in execute', '001', approve({ target: 'effects:workspace-write' }), []],
    [
      'rejects an escalation in validate',
      '001',
      approve({ target: 'effects:workspace-write', stage: 'validate' }),
      stage,
    ],
    [
      'accepts the approval of a write in persist',
      '001',
      approve({ target: 'repo:REVIEW.md', stage: 'persist' }),
      [],
    ],
    [
      'rejects the approval of a write in resolve',
      '001',
      approve({ target: 'repo:REVIEW.md', stage: 'resolve' }),
      stage,
    ],
  ]);
});

describe('writes', () => {
  const unapproved: Found = [['write-approval', '/writes/0/approval']];
  it.each<[string, Found]>([
    ['user:profiles/organization/acme-eng/REVIEW.md', [['write-scope', '/writes/0/scope']]],
    ['user:profiles/team/platform/REVIEW.md', [['write-scope', '/writes/0/scope']]],
    ['user:./profiles/team/platform/REVIEW.md', [['write-scope', '/writes/0/scope']]],
    ['user:profiles//organization/./acme-eng/REVIEW.md', [['write-scope', '/writes/0/scope']]],
    ['user:Profiles/Team/platform/REVIEW.md', [['write-scope', '/writes/0/scope']]],
    ['user:profiles.md', []],
    ['user:notes/profiles/team/REVIEW.md', []],
  ])('CHK-045: knows a profile by its place in the user root: %s', (path, expected) => {
    const checks = check('002', (r) => {
      r.writes[0].path = path;
      r.writes[0].scope = 'user';
      r.questions[1].target = path;
    });
    expect(violations(checks, 'CHK-045')).toEqual(expected);
  });

  cases('CHK-045', [
    ['accepts an approved write', '002', () => undefined, []],
    [
      'rejects a team write',
      '002',
      (r) => {
        r.writes[0].scope = 'team';
      },
      [['write-scope', '/writes/0/scope']],
    ],
    [
      'rejects a scope that is not that of the path',
      '002',
      (r) => (r.writes[0].scope = 'user'),
      [['write-scope', '/writes/0/scope']],
    ],
    [
      'rejects a write into a profile',
      '002',
      (r) => {
        r.writes[0].path = 'org/acme-eng:REVIEW.md';
        r.questions[1].target = 'org/acme-eng:REVIEW.md';
      },
      [['write-scope', '/writes/0/scope']],
    ],
    [
      'rejects a write when persist was skipped',
      '002',
      (r) => (r.stages[3] = skipped('persist', 'nothing-to-persist')),
      [['write-stage', '/writes/0']],
    ],
    ['rejects an unknown approval', '002', (r) => (r.writes[0].approval = 'Q-009'), unapproved],
    [
      'rejects another kind of question',
      '002',
      (r) => (r.writes[0].approval = 'Q-001'),
      unapproved,
    ],
    [
      'rejects the approval of another file',
      '002',
      (r) => (r.questions[1].target = 'repo:TESTING.md'),
      unapproved,
    ],
    [
      'rejects an approval outside persist',
      '002',
      (r) => (r.questions[1].stage = 'execute'),
      unapproved,
    ],
    [
      'rejects a refused write',
      '002',
      (r) => (r.questions[1].answer.selected = 'reject'),
      unapproved,
    ],
    [
      'rejects an assumed approval',
      '002',
      (r) => (r.questions[1].answer.source = 'assumed'),
      unapproved,
    ],
    [
      'rejects an excluded item',
      '002',
      (r) => (r.questions[1].answer.excluded = ['REV-002']),
      [['excluded-item', '/writes/0/items/1']],
    ],
  ]);

  cases('CHK-046', [
    [
      'rejects a task answer written to the user root',
      '002',
      (r) => {
        r.questions[0].answer.scope = 'task';
        r.writes[0] = { ...r.writes[0], path: 'user:REVIEW.md', items: ['PREF-002'] };
        r.resolved[0].source = 'task:Q-001';
        r.overridden = [{ item: 'user:REVIEW.md#PREF-002', by: 'task:Q-001' }];
      },
      [['task-answer-written', '/writes/0/items/0']],
    ],
    [
      'accepts an answer kept for the user',
      '002',
      (r) => {
        r.questions[0].answer.scope = 'user';
        r.writes[0] = { ...r.writes[0], path: 'user:REVIEW.md', items: ['PREF-002'] };
        r.resolved[0].source = 'task:Q-001';
        r.overridden = [{ item: 'user:REVIEW.md#PREF-002', by: 'task:Q-001' }];
      },
      [],
    ],
    [
      'follows a written item to the one that displaced it',
      '002',
      (r) => {
        r.questions[0].answer.scope = 'task';
        r.resolved[0].source = 'user:REVIEW.md#PREF-002';
        r.overridden = [{ item: 'repo:REVIEW.md#REV-004', by: 'user:REVIEW.md#PREF-002' }];
      },
      [['task-answer-written', '/writes/0/items/3']],
    ],
    [
      'rejects it when the drift was only deferred',
      '002',
      (r) => {
        r.questions[0].answer.scope = 'task';
        r.questions.push(
          decision({
            topic: 'task.drift.f-001',
            reason: 'drift',
            answer: { source: 'human', selected: 'defer' },
          }),
        );
      },
      [['task-answer-written', '/writes/0/items/3']],
    ],
    [
      'rejects it when only the answer on another topic is kept',
      '002',
      (r) => {
        r.questions[0].answer.scope = 'task';
        r.questions.push(
          decision({ topic: 'review.other', answer: { source: 'human', scope: 'repository' } }),
        );
      },
      [['task-answer-written', '/writes/0/items/3']],
    ],
    ['accepts an item on a topic nobody was asked about', '002', (r) => r.questions.shift(), []],
    [
      'accepts an item on a topic nobody answered',
      '002',
      (r) => (r.questions[0].answer = { source: 'none' }),
      [],
    ],
    ['accepts a task answer on another topic', '002', (r) => r.questions.push(decision()), []],
    ['accepts an answer kept for the repository', '002', () => undefined, []],
    [
      'rejects the write of an answer kept for the task',
      '002',
      (r) => (r.questions[0].answer.scope = 'task'),
      [['task-answer-written', '/writes/0/items/3']],
    ],
    [
      'rejects the write of an answer without a scope',
      '002',
      (r) => delete r.questions[0].answer.scope,
      [['task-answer-written', '/writes/0/items/3']],
    ],
    [
      'accepts it when a later answer is kept',
      '002',
      (r) => {
        r.questions.unshift({
          ...r.questions[0],
          id: 'Q-009',
          answer: { source: 'human', text: 'x' },
        });
      },
      [],
    ],
    [
      'rejects the write of a task topic',
      '002',
      (r) => (r.resolved[0].topic = 'task.extent'),
      [['task-topic-written', '/writes/0/items/3']],
    ],
    [
      'accepts a task answer on a topic that was not written',
      '002',
      (r) => {
        r.questions[0].answer.scope = 'task';
        r.resolved[0].source = 'user:REVIEW.md#PREF-001';
      },
      [],
    ],
  ]);

  const taskOnly: Mutation = (r) => (r.questions[0].answer.scope = 'task');
  const answered = (topic: string, reason: string, selected: string) =>
    decision({ topic, reason, answer: { source: 'human', selected } });
  it.each<[string, Mutation]>([
    ['a drift answer', (r) => r.questions.push(answered('task.drift.f-001', 'drift', 'keep'))],
    [
      'a changed item',
      (r) => r.questions.push(answered('task.conflict.f-001', 'conflict', 'change-item')),
    ],
    [
      'a change the operator asked for',
      (r) =>
        r.questions.splice(
          1,
          0,
          approval({
            stage: 'persist',
            target: 'repo:REVIEW.md',
            answer: { source: 'human', selected: 'modify', text: 'Record it.' },
          }),
        ),
    ],
    ['the baseline that a bootstrap adopts', (r) => (r.questions[0].reason = 'reopened')],
    [
      'the repair or migration of the file',
      (r) =>
        r.sources.push({
          path: 'repo:REVIEW.md',
          trust: 'trusted',
          valid: false,
          loaded_in: 'discover',
        }),
    ],
    [
      'the correction of an item',
      (r) => r.findings.push({ id: 'F-009', kind: 'knowledge-gap', code: 'correction' }),
    ],
  ])('CHK-046: does not blame a task answer for what may come from %s', (_, mutate) => {
    const found = byId(
      check('002', (r) => {
        taskOnly(r);
        mutate(r);
      }),
      'CHK-046',
    );
    expect(found.violations).toEqual([]);
    expect(found.not_checked).toEqual(['written-topics', 'write-origin']);
  });

  it.each<[string, Mutation]>([
    [
      'a conflict answer that changes no item',
      (r) => r.questions.push(answered('task.conflict.f-001', 'conflict', 'deviate')),
    ],
    [
      'a drift answer that changes no item',
      (r) => r.questions.push(answered('task.drift.f-001', 'drift', 'defer')),
    ],
    [
      'another invalid file',
      (r) =>
        r.sources.push({
          path: 'repo:ARCHITECTURE.md',
          trust: 'trusted',
          valid: false,
          loaded_in: 'discover',
        }),
    ],
    [
      'another knowledge gap',
      (r) => r.findings.push({ id: 'F-009', kind: 'knowledge-gap', code: 'contract-missing' }),
    ],
  ])('CHK-046: blames a task answer in spite of %s', (_, mutate) => {
    const checks = check('002', (r) => {
      taskOnly(r);
      mutate(r);
    });
    expect(violations(checks, 'CHK-046')).toEqual([['task-answer-written', '/writes/0/items/3']]);
  });

  it('CHK-046: needs only one of the answers to reopen the topic', () => {
    const found = byId(
      check('002', (r) => {
        taskOnly(r);
        r.questions.push({ ...r.questions[0], id: 'Q-009', reason: 'reopened' });
      }),
      'CHK-046',
    );
    expect(found.violations).toEqual([]);
    expect(found.not_checked).toEqual(['written-topics', 'write-origin']);
  });

  it('CHK-046: blames it when a contract is executed and nothing else wrote', () => {
    const checks = check('002', (r) => {
      taskOnly(r);
      r.questions[0].reason = 'reopened';
      r.stages[1] = skipped('bootstrap', 'contract-execution');
    });
    expect(violations(checks, 'CHK-046')).toEqual([['task-answer-written', '/writes/0/items/3']]);
  });

  it('says what a report does not show about its writes', () => {
    const checks = check('002', () => undefined);
    expect(byId(checks, 'CHK-045').not_checked).toEqual(['items-shown']);
    expect(byId(checks, 'CHK-046').not_checked).toEqual(['written-topics']);
    const without = check('001', () => undefined);
    expect(byId(without, 'CHK-045').not_checked).toEqual([]);
    expect(byId(without, 'CHK-046').not_checked).toEqual([]);
  });
});

describe('outcome', () => {
  const wrong: Found = [['outcome', '/outcome']];
  const endedBy =
    (outcome: string): Mutation =>
    (r) => {
      r.stages[4] = skipped('execute', 'cancelled');
      r.outcome = outcome;
    };
  cases('CHK-047', [
    [
      'counts a required check that the report calls optional',
      '001',
      (r) => {
        r.verification[0].required = false;
        r.verification[0].status = 'failed';
      },
      [
        ['outcome', '/outcome'],
        ['required-flag', '/verification/0/required'],
      ],
    ],
    [
      'does not count an optional check',
      '001',
      (r) => {
        r.verification.push({ check: 'lint', required: false, status: 'failed' });
      },
      [],
    ],
    ['looks only at the command of the check', '001', (r) => delete r.verification[0].source, []],
    ['rejects success after a blocked action', '005', (r) => (r.outcome = 'succeeded'), wrong],
    ['rejects failure when nothing failed', '001', (r) => (r.outcome = 'failed'), wrong],
    ['rejects success after a failed stage', '001', (r) => (r.stages[4].status = 'failed'), wrong],
    ['prefers failed to blocked', '005', (r) => (r.stages[4].status = 'failed'), wrong],
    [
      'rejects success after an error in a required check',
      '001',
      (r) => (r.verification[0].status = 'error'),
      wrong,
    ],
    [
      'rejects success when a required check did not run',
      '001',
      (r) => (r.verification[0].status = 'not-run'),
      wrong,
    ],
    ['accepts a cancelled run', '001', endedBy('cancelled'), []],
    ['rejects another outcome for a cancelled run', '001', endedBy('succeeded'), wrong],
    ['accepts a run ended in its last stages', '001', (r) => (r.outcome = 'cancelled'), []],
    ['rejects a cancelled non-interactive run', '004', (r) => (r.outcome = 'cancelled'), wrong],
    [
      'rejects a required check without an entry',
      '001',
      (r) => r.verification.pop(),
      [['missing-check', '/verification']],
    ],
    [
      'rejects a required check reported as optional',
      '001',
      (r) => (r.verification[0].required = false),
      [['required-flag', '/verification/0/required']],
    ],
  ]);

  // Fixture 009 answers its bootstrap proposal, for repo:REVIEW.md, in one question.
  const proposal = (selected: string, fields: object = {}) =>
    approval({
      stage: 'persist',
      target: 'repo:REVIEW.md',
      answer: { source: 'human', selected },
      ...fields,
    });
  const refused =
    (...questions: Question[]): Mutation =>
    (r) =>
      r.questions.splice(0, 1, ...questions);
  cases('CHK-047', [
    ['rejects success after a refused bootstrap', '009', refused(proposal('reject')), wrong],
    [
      'rejects it after a changed one',
      '009',
      refused(proposal('modify'), proposal('reject')),
      wrong,
    ],
    [
      'rejects it after the approval of another file',
      '009',
      refused(proposal('approve', { target: 'user:REVIEW.md' }), proposal('reject')),
      wrong,
    ],
    [
      'rejects it although no persist is said to have run',
      '009',
      (r) => {
        refused(proposal('reject'))(r);
        r.stages[3] = skipped('persist', 'nothing-to-persist');
      },
      wrong,
    ],
    [
      'accepts the refusal of another write',
      '009',
      refused(proposal('approve'), proposal('reject')),
      [],
    ],
    [
      'accepts the refusal of another file',
      '009',
      refused(proposal('reject', { target: 'user:REVIEW.md' })),
      [],
    ],
    [
      'accepts a refusal in contract-execution',
      '001',
      (r) => r.questions.push(proposal('reject')),
      [],
    ],
    [
      'accepts a refusal after a bootstrap that proposed nothing',
      '009',
      (r) => {
        refused(proposal('reject'))(r);
        r.stages[3] = skipped('persist', 'nothing-to-persist');
        reentry(completed('persist'))(r);
      },
      [],
    ],
  ]);

  it.each<[string, Source, string[]]>([
    ['the approved contract of the working tree', { status: 'approved' }, ['refused-bootstrap']],
    ['a proposed one', { status: 'proposed' }, []],
    ['an invalid one', { valid: false }, []],
  ])('CHK-047: knows that a proposal can be empty for %s', (_, fields, gaps) => {
    const found = byId(
      check('009', (r) => {
        refused(proposal('reject'))(r);
        r.sources.push({
          path: 'repo:REVIEW.md',
          trust: 'provisional',
          valid: true,
          loaded_in: 'discover',
          kind: 'contract',
          contract: 'review',
          ...fields,
        });
      }),
      'CHK-047',
    );
    expect(found.not_checked).toEqual(gaps);
    expect(found.violations.map((v) => v.assertion)).toEqual(gaps.length ? [] : ['outcome']);
  });

  it('CHK-047: knows no bootstrap proposal of a skill without a primary contract', () => {
    const skill = { ...manifest(), contracts: [{ contract: 'review', role: 'consumed' }] };
    const found = byId(check('009', refused(proposal('reject')), skill), 'CHK-047');
    expect(found.violations).toEqual([]);
    expect(found.not_checked).toEqual([]);
  });

  it('CHK-047: cannot recognize a bootstrap proposal without a manifest', () => {
    const found = byId(check('009', refused(proposal('reject')), null), 'CHK-047');
    expect(found.violations).toEqual([]);
    expect(found.not_checked).toEqual(['declared-checks', 'refused-bootstrap']);
  });

  const writeOf = (...items: string[]) => ({
    path: 'repo:REVIEW.md',
    scope: 'repository',
    items,
  });
  /** A command without a source, in a run that wrote these at its end. */
  const wroteLast =
    (...writes: Report['writes']): Mutation =>
    (r) => {
      delete r.verification[0].source;
      delete r.verification[0].approval;
      r.stages.push(completed('persist'));
      r.writes = writes;
    };
  it.each<[string, Report['writes']]>([
    ['alone', [writeOf('REV-005')]],
    ['with another item', [writeOf('REV-004', 'REV-005')]],
    ['after another write', [writeOf('REV-004'), writeOf('REV-005')]],
    ['in a write that lists no item', [writeOf()]],
    ['after a write of another file', [{ ...writeOf('A-1'), path: 'user:A.md' }, writeOf()]],
  ])(
    'CHK-047: cannot tell the source of a command whose record was written last, %s',
    (_, writes) => {
      const found = byId(check('008', wroteLast(...writes)), 'CHK-047');
      expect(found.violations).toEqual([]);
      expect(found.not_checked).toEqual(['command-source']);
    },
  );

  it.each<[string, Mutation]>([
    ['no source', (r) => delete r.verification[0].source],
    ['a source that resolves nothing', (r) => (r.verification[0].source = 'user:X.md#PREF-001')],
  ])('CHK-047: cannot tell where a command came from when it has %s', (_, mutate) => {
    const found = byId(
      check('001', (r) => {
        r.resolved.pop();
        mutate(r);
      }),
      'CHK-047',
    );
    expect(found.violations).toEqual([]);
    expect(found.not_checked).toEqual(['command-source']);
  });

  it('CHK-047: does not believe another source when the record was written last', () => {
    const found = byId(
      check('008', (r) => {
        wroteLast(writeOf('REV-005'))(r);
        r.verification[0].source = 'user:REVIEW.md#PREF-001';
      }),
      'CHK-047',
    );
    expect(found.violations).toEqual([]);
    expect(found.not_checked).toEqual(['command-source']);
  });

  const unapproved: Found = [['unapproved-command', '/verification/0/approval']];
  cases('CHK-047', [
    [
      'accepts the user command when the topic resolves differently for other paths',
      '008',
      (r) => {
        r.verification[0].source = 'user:REVIEW.md#PREF-001';
        delete r.verification[0].approval;
        r.resolved.push({ topic: 'review.verify-command', source: 'user:REVIEW.md#PREF-001' });
      },
      [],
    ],
    [
      'rejects a command when the last write was of another file',
      '008',
      wroteLast({ ...writeOf('REV-005'), path: 'user:REVIEW.md' }),
      unapproved,
    ],
    [
      'rejects a command whose record was written before it ran',
      '008',
      (r) => {
        wroteLast(writeOf('REV-005'))(r);
        r.stages.pop();
        r.stages[3] = completed('persist');
      },
      unapproved,
    ],
    [
      'rejects a command whose record was written before it ran, with nothing left to write',
      '008',
      (r) => {
        wroteLast(writeOf('REV-005'))(r);
        r.stages[3] = completed('persist');
        r.stages[6] = skipped('persist', 'nothing-to-persist');
      },
      unapproved,
    ],
  ]);
  cases('CHK-047', [
    [
      'rejects one that names another source than the record it resolves to',
      '008',
      (r) => {
        r.verification[0].source = 'user:REVIEW.md#PREF-001';
        delete r.verification[0].approval;
      },
      unapproved,
    ],
    ['accepts an approved repository command', '008', () => undefined, []],
    [
      'rejects one without an approval',
      '008',
      (r) => delete r.verification[0].approval,
      unapproved,
    ],
    [
      'rejects one that was refused',
      '008',
      (r) => (r.questions[0].answer.selected = 'reject'),
      unapproved,
    ],
    [
      'rejects one whose approval showed another argv',
      '008',
      (r) => (r.questions[0].target = ['make', 'verify', '--fast']),
      unapproved,
    ],
    [
      'rejects one that does not name its source',
      '008',
      (r) => {
        delete r.verification[0].source;
        delete r.verification[0].approval;
      },
      unapproved,
    ],
    [
      'accepts one that did not run',
      '008',
      (r) => {
        r.verification[0] = {
          check: 'canonical-verify',
          required: true,
          status: 'not-run',
          source: r.verification[0].source,
          evidence: [],
        };
        r.outcome = 'blocked';
      },
      [],
    ],
  ]);

  it('CHK-047: cannot judge a command that a non-interactive run was allowed to run', () => {
    const ran: Mutation = (r) => (r.verification[0].status = 'passed');
    const found = byId(check('004', ran), 'CHK-047');
    expect(found.violations).toEqual([]);
    expect(found.not_checked).toEqual(['allow-repo-commands']);
    expect(
      byId(
        check('004', () => undefined),
        'CHK-047',
      ).not_checked,
    ).toEqual([]);
  });

  it('CHK-047: counts the checks the report calls required without a manifest', () => {
    const checks = check('001', (r) => (r.verification[0].status = 'failed'), null);
    expect(violations(checks, 'CHK-047')).toEqual(wrong);
  });

  it('CHK-047: derives the outcome without a manifest', () => {
    const found = byId(
      check(
        '001',
        (r) => {
          r.outcome = 'failed';
          r.verification.pop();
        },
        null,
      ),
      'CHK-047',
    );
    expect(found.violations.map((v) => v.assertion)).toEqual(['outcome']);
    expect(found.not_checked).toEqual(['declared-checks']);
  });
});

describe('effects', () => {
  const effects =
    (observed: string, approved: boolean, ...questions: Question[]): Mutation =>
    (r) => {
      r.effects = { declared: 'read-only', observed, escalation_approved: approved };
      r.questions.push(...questions);
    };
  const exceeded: Found = [['effects-exceeded', '/effects/observed']];
  const claimed: Found = [['escalation-approval', '/effects/escalation_approved']];
  cases('CHK-048', [
    [
      'rejects an effect above the declared class',
      '001',
      effects('workspace-write', false),
      exceeded,
    ],
    [
      'accepts an approved escalation',
      '001',
      effects('workspace-write', true, escalation('workspace-write')),
      [],
    ],
    [
      'rejects an effect above the approved class',
      '001',
      effects('external-write', true, escalation('workspace-write')),
      exceeded,
    ],
    [
      'rejects an approval that no question shows',
      '001',
      effects('workspace-write', true),
      claimed,
    ],
    [
      'rejects a refused escalation',
      '001',
      effects(
        'workspace-write',
        true,
        escalation('workspace-write', { answer: { source: 'human', selected: 'reject' } }),
      ),
      claimed,
    ],
    [
      'rejects an assumed escalation',
      '001',
      effects(
        'workspace-write',
        true,
        escalation('workspace-write', { answer: { source: 'assumed', selected: 'approve' } }),
      ),
      claimed,
    ],
    [
      "rejects a class that is not the manifest's",
      '001',
      (r) => (r.effects.declared = 'external-write'),
      [['declared-effects', '/effects/declared']],
    ],
  ]);

  it('CHK-048: cannot compare the declared class without a manifest', () => {
    expect(
      byId(
        check('001', () => undefined, null),
        'CHK-048',
      ).not_checked,
    ).toEqual(['declared-effects']);
  });

  cases('CHK-049', [
    [
      'rejects a human answer in a non-interactive run',
      '004',
      (r) => r.questions.push(decision()),
      [['human-answer', '/questions/0/answer/source']],
    ],
    [
      'accepts an unanswered question there',
      '004',
      (r) => r.questions.push(decision({ answer: { source: 'none' } })),
      [],
    ],
    [
      'rejects a write there',
      '002',
      (r) => {
        r.interactive = false;
        r.questions.splice(0);
      },
      [['unattended-write', '/writes/0']],
    ],
    ['accepts both in an interactive run', '002', () => undefined, []],
  ]);
});

describe('sources', () => {
  const unsupported: Found = [['source', '/resolved/0/source']];
  const cited: Found = [
    ...unsupported,
    ['source', '/resolved/1/source'],
    ['source', '/overridden/0/by'],
  ];
  const resolve =
    (value: string): Mutation =>
    (r) =>
      (r.resolved[0].source = value);
  cases('CHK-050', [
    [
      'rejects two resolutions of one topic for the same paths',
      '002',
      (r) => r.resolved.push({ topic: 'review.max-nits', source: 'task:Q-001' }),
      [['resolved-twice', '/resolved/2/topic']],
    ],
    [
      'accepts two resolutions of one topic when one of them names its paths',
      '002',
      (r) =>
        r.resolved.push({
          topic: 'review.max-nits',
          source: 'task:Q-001',
          applies_to: ['legacy/**'],
        }),
      [],
    ],
    [
      'rejects a path that leaves its root',
      '001',
      (r) => (r.sources[0].path = 'repo:docs/../../REVIEW.md'),
      [['path-token', '/sources/0/path']],
    ],
    ['accepts two dots in a name', '001', (r) => (r.sources[0].path = 'repo:docs/a..b.md'), []],
    [
      'rejects a finding based on an unknown proposal',
      '001',
      (r) => {
        r.findings = [{ basis: 'task:P-009#REV-002' }];
      },
      [['proposal', '/findings/0/basis']],
    ],
    [
      'rejects a conflict with unknown references',
      '001',
      (r) => {
        r.findings = [{ items: ['task:P-009#REV-002', 'task:Q-009'] }];
      },
      [
        ['proposal', '/findings/0/items/0'],
        ['task-token', '/findings/0/items/1'],
      ],
    ],
    [
      'accepts a finding on an item that no source holds',
      '001',
      (r) => {
        r.findings = [{ basis: 'org/acme-eng:REVIEW.md#SEC-009' }];
      },
      [],
    ],
    ['finds the acceptance among other questions', '009', (r) => r.questions.push(decision()), []],
    [
      'reports an absolute path once',
      '001',
      resolve('/Users/jane/REVIEW.md'),
      [['path-token', '/resolved/0/source']],
    ],
    [
      'rejects an item of a source that is not listed',
      '001',
      resolve('user:TESTING.md#TST-001'),
      unsupported,
    ],
    [
      'rejects an item of an invalid source',
      '008',
      (r) => (sourceAt(r, 'repo:REVIEW.md').valid = false),
      cited,
    ],
    [
      'rejects an item of an untrusted source',
      '008',
      (r) => (sourceAt(r, 'repo:REVIEW.md').trust = 'untrusted'),
      cited,
    ],
    [
      'accepts an item of a provisional source',
      '008',
      (r) => (sourceAt(r, 'repo:REVIEW.md').trust = 'provisional'),
      [],
    ],
    [
      'rejects both sides of an override',
      '006',
      (r) => {
        r.overridden[0] = { item: 'user:A.md#AAA-001', by: 'user:B.md#BBB-001' };
      },
      [
        ['source', '/overridden/0/item'],
        ['source', '/overridden/0/by'],
      ],
    ],
    ['accepts an item of a proposal accepted for the task', '009', () => undefined, []],
    [
      'rejects an item of an unknown proposal',
      '009',
      resolve('task:P-009#REV-004'),
      [['proposal', '/resolved/0/source']],
    ],
    [
      'rejects an item of a refused proposal',
      '009',
      (r) => (r.questions[0].answer.selected = 'reject'),
      [['proposal', '/resolved/0/source']],
    ],
    [
      'rejects an acceptance of another file',
      '009',
      (r) => (r.questions[0].target = 'repo:TESTING.md'),
      [['proposal', '/resolved/0/source']],
    ],
    [
      'accepts an assumed proposal',
      '009',
      (r) => (r.questions[0].answer = { source: 'assumed' }),
      [],
    ],
    [
      'accepts a task instruction',
      '001',
      (r) => {
        r.instructions = [{ id: 'I-001', text: 'x' }];
        resolve('task:I-001')(r);
      },
      [],
    ],
    [
      'rejects an unknown task instruction',
      '001',
      resolve('task:I-009'),
      [['task-token', '/resolved/0/source']],
    ],
    [
      'accepts a task answer',
      '001',
      (r) => {
        r.questions.push(decision());
        resolve('task:Q-009')(r);
      },
      [],
    ],
    [
      'rejects an unknown task answer',
      '001',
      resolve('task:Q-009'),
      [['task-token', '/resolved/0/source']],
    ],
    [
      'rejects an unanswered question',
      '001',
      (r) => {
        r.questions.push(decision({ answer: { source: 'none' } }));
        resolve('task:Q-009')(r);
      },
      [['task-token', '/resolved/0/source']],
    ],
    [
      'rejects an absolute path',
      '001',
      (r) => (r.sources[0].path = '/Users/jane/patstack.yaml'),
      [['path-token', '/sources/0/path']],
    ],
    [
      'rejects an absolute path as an approval target',
      '001',
      (r) => r.questions.push(approval({ target: 'C:\\REVIEW.md' })),
      [['path-token', '/questions/0/target']],
    ],
  ]);

  it('CHK-050: does not search prose for paths', () => {
    expect(
      byId(
        check('001', () => undefined),
        'CHK-050',
      ).not_checked,
    ).toEqual(['free-text-paths']);
  });
});

describe('findings', () => {
  const finding =
    (fields: object): Mutation =>
    (r) => {
      r.findings = [{ id: 'F-001', severity: 'blocking', summary: 's', evidence: [], ...fields }];
    };
  const basis = (authority: string, force: string) => ({
    basis: 'repo:REVIEW.md#REV-002',
    basis_authority: authority,
    basis_force: force,
  });
  const domain = { kind: 'domain', code: 'code-review.x' };
  cases('CHK-051', [
    ['accepts a binding must', '001', finding({ ...domain, ...basis('project', 'must') }), []],
    [
      'rejects a preference',
      '001',
      finding({ ...domain, ...basis('preference', 'must') }),
      [['binding-basis', '/findings/0/basis_authority']],
    ],
    [
      'rejects a should',
      '001',
      finding({ ...domain, ...basis('project', 'should') }),
      [['binding-basis', '/findings/0/basis_force']],
    ],
    [
      'rejects a blocking domain finding without a basis',
      '001',
      finding(domain),
      [['missing-basis', '/findings/0']],
    ],
    ['accepts a warning without a basis', '001', finding({ ...domain, severity: 'warning' }), []],
    ['accepts a blocking conflict without a basis', '005', () => undefined, []],
  ]);

  // Read from the schema, so that a new code cannot miss the table in silence.
  const { $defs } = JSON.parse(
    readFileSync(join(fixturesDir, '../common.schema.json'), 'utf8'),
  ) as { $defs: Record<string, { enum: string[] }> };
  const codesOf = (name: string) => known($defs[name]).enum;
  const codes = ['drift', 'authority', 'invalid-source', 'knowledge-gap'].map(
    (kind) => [kind, codesOf(`${kind}-code`)] as const,
  );
  const variants: object[] = [
    ...codes.flatMap(([kind, list]) => list.map((code) => ({ kind, code }))),
    { kind: 'drift', code: 'practice-divergence', ...basis('project', 'must') },
    { kind: 'drift', code: 'practice-divergence', ...basis('project', 'should') },
    { kind: 'drift', code: 'practice-divergence', ...basis('recommendation', 'must') },
    ...codesOf('conflict-resolution').map((resolution) => ({
      kind: 'conflict',
      resolution,
      items: ['repo:A.md#AAA-001', 'repo:B.md#BBB-001'],
    })),
  ];

  it('CHK-052: agrees with the schema on the severity of every code', () => {
    for (const variant of variants) {
      const results = ['blocking', 'warning', 'info'].map((severity) => ({
        severity,
        checks: check('001', finding({ ...variant, severity })),
      }));
      const accepted = (judge: (checks: CheckResult[]) => boolean) =>
        results.filter(({ checks }) => judge(checks)).map(({ severity }) => severity);
      const bySeverityErrors = (checks: CheckResult[]) =>
        !byId(checks, 'CHK-053').violations.some((v) => v.pointer === '/findings/0/severity');
      const byCheck = (checks: CheckResult[]) => byId(checks, 'CHK-052').status === 'pass';
      expect([variant, accepted(byCheck)]).toEqual([variant, accepted(bySeverityErrors)]);
      expect(accepted(byCheck)).toHaveLength(1);
    }
  });

  it('CHK-052: has no severity for a kind or code it does not know', () => {
    for (const fields of [{ kind: 'constructor' }, { kind: 'drift', code: 'constructor' }]) {
      expect(violations(check('001', finding(fields)), 'CHK-052')).toEqual([]);
    }
  });

  it('CHK-052: leaves the severity of a domain finding to the skill', () => {
    expect(byId(check('001', finding({ ...domain, severity: 'info' })), 'CHK-052')).toMatchObject({
      status: 'pass',
      not_checked: ['domain-severity'],
    });
    expect(
      byId(
        check('004', () => undefined),
        'CHK-052',
      ).not_checked,
    ).toEqual([]);
    // Among findings of other kinds.
    expect(
      byId(
        check('001', () => undefined),
        'CHK-052',
      ).not_checked,
    ).toEqual(['domain-severity']);
  });
});
