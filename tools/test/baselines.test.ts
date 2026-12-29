import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadBaselines, type Baselines } from '../src/baselines.ts';
import { checkDocument, readDocument } from '../src/checks/document.ts';
import { locate, resolveRoots, type Location } from '../src/location.ts';
import type { CheckResult } from '../src/types.ts';
import { validateFile } from '../src/validate.ts';
import { notApplicable } from '../src/checks/result.ts';
import { baseline, contract, link, record, toolError, tree } from './tree.ts';

const DATE = '2026-12-03';
const PATH = 'profiles/organization/acme/REVIEW.md';
const RULE = 'Every change is reviewed by a second engineer.';
const APPROVED = ['status: approved', 'force: must'];

const loadFrom = (userRoot: string, repoRoot: string | null = null): Baselines | null =>
  loadBaselines(resolveRoots({ repoRoot, userRoot }), DATE);
const load = (files: Record<string, string>): Baselines | null => loadFrom(tree(files));

function read(baselines: Baselines | null): Baselines {
  if (!baselines) throw new Error('no baseline was read');
  return baselines;
}

describe('loadBaselines', () => {
  it('collects the mandatory items and rules of the organization profiles', () => {
    const rules = [
      `- [SEC-001] MUST: ${RULE}`,
      '- [SEC-002] MUST NOT: x',
      '- [SEC-003] SHOULD: y',
      '',
    ].join('\n');
    const decisions = [
      record('SEC-004', APPROVED),
      record('SEC-005', ['status: approved', 'force: should']),
      record('SEC-006', ['status: revoked', 'force: must']),
      record('SEC-007', [...APPROVED, 'expires: "2026-12-02"']),
    ]
      .map((block, index) => block.replace('review.style', `review.t${String(index)}`))
      .join('');
    const loaded = read(
      load({
        [PATH]: baseline('acme', rules, decisions),
        'profiles/team/web/REVIEW.md': baseline('web', '- [WEB-001] MUST: team rule\n'),
      }),
    );
    expect([...loaded.mustItems]).toEqual(
      ['SEC-001', 'SEC-002', 'SEC-004'].map((id) => `org/acme:REVIEW.md#${id}`),
    );
    expect([...loaded.mustRules]).toEqual([`MUST: ${RULE}`, 'MUST NOT: x']);
  });

  it.each<[string, Record<string, string>]>([
    ['an empty user root', {}],
    ['only team profiles', { 'profiles/team/web/REVIEW.md': 'not a baseline' }],
    ['a file where profiles belongs', { profiles: 'x' }],
    [
      'an organization profile without a baseline file',
      {
        'profiles/organization/.git/REVIEW.md': 'x',
        'profiles/organization/acme/README.md': 'x',
        'profiles/organization/acme/License.markdown': 'x',
        'profiles/organization/acme/.draft.md': 'x',
        'profiles/organization/acme/notes.txt': 'x',
        'profiles/organization/acme/old.md/REVIEW.md': 'x',
      },
    ],
  ])('reads none with %s', (_, files) => {
    expect(load(files)).toBeNull();
  });

  it('tells a baseline without mandatory items from none', () => {
    const loaded = load({ [PATH]: baseline('acme', '- [SEC-001] SHOULD: x\n') });
    expect(loaded).toEqual({ mustItems: new Set(), mustRules: new Set() });
  });

  // KNOWLEDGE-RESOLUTION section 3.2 rule 6.
  it.each(['REVIEW.md', 'review.MD', 'Tech Stack.markdown'])(
    'rejects %s outside every profile directory, without reading it',
    (name) => {
      for (const others of [{}, { [PATH]: baseline('acme') }]) {
        const files = { ...others, [`profiles/organization/${name}`]: 'never read' };
        const error = toolError(() => load(files));
        expect(error.code).toBe('invalid-baseline');
        expect(error.message).toContain(`user:profiles/organization/${name.replace(' ', '_')}`);
        expect(error.message).not.toContain('CHK-');
      }
    },
  );

  it('counts a misplaced link to a file', () => {
    const user = tree();
    link(join(tree({ x: '' }), 'x'), user, 'profiles/organization/REVIEW.md');
    expect(toolError(() => loadFrom(user)).code).toBe('invalid-baseline');
  });

  it('names a misplaced file together with the other invalid baselines', () => {
    const { message } = toolError(() =>
      load({ 'profiles/organization/REVIEW.md': 'x', [PATH]: 'x' }),
    );
    expect(message).toContain('user:profiles/organization/REVIEW.md');
    expect(message).toContain('org/acme:REVIEW.md');
  });

  it('reports nothing else found beside the profile directories', () => {
    const files = {
      'profiles/organization/README.md': 'x',
      'profiles/organization/Changelog.MARKDOWN': 'x',
      'profiles/organization/.REVIEW.md': 'x',
      'profiles/organization/REVIEW.txt': 'x',
      'profiles/organization/REVIEW': 'x',
      'profiles/organization/acme.md/notes.txt': 'x',
      'profiles/team/REVIEW.md': 'x',
    };
    expect(load(files)).toBeNull();
  });

  it('follows a profile directory that is a symbolic link', () => {
    const elsewhere = tree({ 'REVIEW.md': baseline('acme', `- [SEC-001] MUST: ${RULE}\n`) });
    const user = tree({ 'profiles/organization/x': '' });
    symlinkSync(elsewhere, join(user, 'profiles/organization/acme'));
    expect([...read(loadFrom(user)).mustItems]).toEqual(['org/acme:REVIEW.md#SEC-001']);
  });

  it.each<[string, string, string]>([
    ['REVIEW.md', baseline('other'), 'CHK-032'],
    ['REVIEW.md', baseline('acme').replace('version: 1.0.0', 'version: 1'), 'CHK-020'],
    ['REVIEW.md', 'just notes\n', 'CHK-019'],
    ['notes.md', 'just notes\n', 'CHK-019'],
    ['review.md', baseline('acme'), 'CHK-021'],
    ['REVIEW.MD', baseline('acme'), 'CHK-021'],
    ['REVIEW.markdown', baseline('acme'), 'CHK-021'],
  ])('rejects %s, naming it and the failing check (%#)', (name, source, check) => {
    const error = toolError(() => load({ [`profiles/organization/acme/${name}`]: source }));
    expect(error.code).toBe('invalid-baseline');
    expect(error.message).toContain(`org/acme:${name}`);
    expect(error.message).toContain(check);
  });

  it('names every invalid baseline, and one that cannot be read', () => {
    const user = tree({ 'profiles/organization/acme/REVIEW.md': 'x' });
    symlinkSync(join(user, 'gone'), join(user, 'profiles/organization/acme/SECURITY.md'));
    const { message } = toolError(() => loadFrom(user));
    expect(message).toContain('org/acme:REVIEW.md');
    expect(message).toContain('org/acme:SECURITY.md');
  });

  it('rejects a user root that does not exist', () => {
    expect(toolError(() => loadFrom(join(tree(), 'gone'))).code).toBe('usage');
  });
});

describe('loadBaselines and links', () => {
  it('finds nothing without a user root', () => {
    const roots = resolveRoots({ repoRoot: tree(), userRoot: null });
    expect(loadBaselines(roots, DATE)).toBeNull();
  });

  it('rejects a baseline file whose link passes through the repository', () => {
    const elsewhere = tree({ 'policy.md': baseline('acme') });
    const repo = tree();
    link(join(elsewhere, 'policy.md'), repo, 'policy.md');
    const user = tree();
    link(join(repo, 'policy.md'), user, PATH);
    expect(toolError(() => loadFrom(user, repo)).code).toBe('context-in-repository');
  });

  it('rejects a baseline file linked into the repository', () => {
    const repo = tree({ 'policy.md': baseline('acme') });
    const user = tree();
    link(join(repo, 'policy.md'), user, PATH);
    const error = toolError(() => loadFrom(user, repo));
    expect(error.code).toBe('context-in-repository');
    expect(error.message).toContain('org/acme:REVIEW.md');
  });

  it.each<[string, string, string]>([
    ['profiles/organization/acme', 'file', 'a profile linked to a file'],
    [PATH, 'empty', 'a baseline linked to a directory'],
    ['profiles', 'empty', 'profiles linked to an empty directory'],
    ['profiles/organization', 'empty', 'the organization level linked to an empty directory'],
    ['profiles/organization', 'file', 'the organization level linked to a file'],
    ['profiles/organization', 'level', 'the organization level holding a link that leads out'],
    ['profiles/team', 'empty', 'the team level linked to an empty directory'],
  ])('rejects %s linked into the repository: %s (%s)', (path, target) => {
    const outside = tree({ 'REVIEW.md': baseline('acme') });
    const repo = tree({ file: '' });
    mkdirSync(join(repo, 'empty'));
    link(outside, repo, 'level/acme');
    const user = tree();
    link(join(repo, target), user, path);
    const error = toolError(() => loadFrom(user, repo));
    expect(error.code).toBe('context-in-repository');
  });

  it('counts a link loop as an invalid baseline', () => {
    const user = tree();
    link('REVIEW.md', user, PATH);
    const error = toolError(() => loadFrom(user));
    expect(error.code).toBe('invalid-baseline');
    expect(error.message).toContain('org/acme:REVIEW.md');
  });

  it('finds a rule that a repository contract copies', () => {
    const rule = `- [SEC-001] MUST: ${RULE}\n`;
    const source = contract(rule);
    const repo = tree({ 'REVIEW.md': source });
    const user = tree({ [PATH]: baseline('acme', rule) });
    const roots = resolveRoots({ repoRoot: repo, userRoot: user });
    const found = checkDocument({
      ...readDocument('contract', new TextEncoder().encode(source)),
      evaluationDate: DATE,
      location: locate(join(repo, 'REVIEW.md'), roots),
      baselines: loadBaselines(roots, DATE),
    }).find((c) => c.check === 'CHK-030');
    expect(found?.violations.map((v) => v.assertion)).toEqual(['copied-rule']);
  });
});

describe('CHK-030', () => {
  const organization = load.bind(null, {
    [PATH]: baseline('acme', `- [SEC-001] MUST: ${RULE}\n`, record('SEC-004', APPROVED)),
  });

  function check(
    source: string,
    baselines: Baselines | null = organization(),
    location: Location | null = null,
  ): CheckResult {
    const found = checkDocument({
      ...readDocument('contract', new TextEncoder().encode(source)),
      evaluationDate: DATE,
      location,
      baselines,
    }).find((c) => c.check === 'CHK-030');
    if (!found) throw new Error('no result for CHK-030');
    return found;
  }
  const assertions = (source: string): string[] => check(source).violations.map((v) => v.assertion);

  const derived = (ref: string, fields: string[] = ['status: approved']): string =>
    contract('', record('REV-001', [...fields, `derived_from: { ref: "${ref}", version: 1.0.0 }`]));
  const ITEM = 'org/acme:REVIEW.md#SEC-004';

  it.each([
    `- [REV-001] MUST: ${RULE}\n`,
    `- [REV-001] MUST: Every change is reviewed by a\n  second engineer.\n`,
  ])('finds a copied rule (%#)', (rules) => {
    expect(assertions(contract(rules))).toEqual(['copied-rule']);
  });

  it('takes the keyword as part of the rule', () => {
    expect(assertions(contract(`- [REV-001] SHOULD: ${RULE}\n`))).toEqual([]);
  });

  it.each<[string, string[], string[]]>([
    [ITEM, ['status: approved'], ['copied-item']],
    [ITEM, ['status: proposed'], ['copied-item']],
    [ITEM, ['status: approved', 'expires: "2026-12-03"'], ['copied-item']],
    [ITEM, ['status: approved', 'expires: "2026-12-02"'], []],
    [ITEM, ['status: revoked'], []],
    ['org/acme:REVIEW.md#SEC-001', ['status: approved'], ['copied-item']],
    ['org/acme:REVIEW.md#SEC-0004', ['status: approved'], ['copied-item']],
    ['org/gone:REVIEW.md#SEC-004', ['status: approved'], []],
  ])('judges a record derived from %s with %j', (ref, fields, expected) => {
    expect(assertions(derived(ref, fields))).toEqual(expected);
  });

  it('does not apply to a user contract or without baselines', () => {
    const source = contract(`- [REV-001] MUST: ${RULE}\n`);
    const user: Location = {
      scope: 'user',
      profile: null,
      relative: 'REVIEW.md',
      token: 'user:REVIEW.md',
    };
    expect(check(source, organization(), user).status).toBe('not-applicable');
    expect(check(source, null).status).toBe('not-applicable');
  });
});

describe('where CHK-030 applies', () => {
  const user = () => tree({ [PATH]: baseline('acme', `- [SEC-001] MUST: ${RULE}\n`) });
  const chk030 = (source: string, root: string, file: string) =>
    validateFile(join(root, file), {
      manifest: null,
      evaluationDate: DATE,
      kind: 'contract',
      roots: resolveRoots({ repoRoot: null, userRoot: user() }),
      baselines: () => {
        throw new Error('the baselines were loaded');
      },
    }).checks.find((c) => c.check === 'CHK-030');

  it('reports the references it never resolves', () => {
    const roots = resolveRoots({ repoRoot: null, userRoot: user() });
    const derived = record('REV-001', [
      'status: approved',
      'derived_from: { ref: "org/ghost:REVIEW.md#SEC-009", version: 1.0.0 }',
    ]);
    const found = checkDocument({
      ...readDocument('contract', new TextEncoder().encode(contract('', derived))),
      evaluationDate: DATE,
      location: null,
      baselines: loadBaselines(roots, DATE),
    }).find((c) => c.check === 'CHK-030');
    expect(found).toMatchObject({ status: 'pass', not_checked: ['derived-from-resolution'] });
  });

  it.each([
    ['without front matter', '## Rules\n'],
    ['of another core version', contract().replace('contract/0.1', 'contract/0.2')],
  ])('loads no baseline for a contract %s', (_, source) => {
    const root = tree({ 'REVIEW.md': source });
    expect(chk030(source, root, 'REVIEW.md')?.status).toBe('not-applicable');
  });

  it.each(['profiles/organization/acme/REVIEW.md', 'profiles/team/web/REVIEW.md', 'REVIEW.md'])(
    'loads no baseline for a contract at %s of the user root',
    (path) => {
      const root = tree({ [path]: contract() });
      const roots = resolveRoots({ repoRoot: null, userRoot: root });
      const found = validateFile(join(root, path), {
        manifest: null,
        evaluationDate: DATE,
        kind: null,
        roots,
        baselines: () => {
          throw new Error('the baselines were loaded');
        },
      });
      expect(found.checks.find((c) => c.check === 'CHK-030')).toEqual(notApplicable('CHK-030'));
    },
  );
});
