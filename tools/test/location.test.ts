import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDocument, readDocument } from '../src/checks/document.ts';
import { locate, resolveRoots, type Location, type Roots } from '../src/location.ts';
import type { CheckResult } from '../src/types.ts';
import { baseline, contract, link, toolError, tree } from './tree.ts';

const PATH = 'profiles/organization/acme/REVIEW.md';
const repoOnly = (repoRoot: string): Roots => ({ repoRoot, userRoot: null });
const userOnly = (userRoot: string): Roots => ({ repoRoot: null, userRoot });

const place = (file: string, roots: Roots): Location | null => locate(file, resolveRoots(roots));

describe('locate', () => {
  it('places a file of the repository', () => {
    const repo = tree({ 'REVIEW.md': '', 'docs/REVIEW.md': '' });
    expect(place(join(repo, 'REVIEW.md'), repoOnly(repo))).toEqual({
      scope: 'repository',
      profile: null,
      relative: 'REVIEW.md',
      token: 'repo:REVIEW.md',
    });
    expect(place(join(repo, 'docs/REVIEW.md'), repoOnly(repo))?.token).toBe('repo:docs/REVIEW.md');
  });

  it.each([
    ['REVIEW.md', 'user', null, 'REVIEW.md', 'user:REVIEW.md'],
    [
      'profiles/organization/acme/REVIEW.md',
      'organization',
      'acme',
      'REVIEW.md',
      'org/acme:REVIEW.md',
    ],
    ['profiles/team/web/a/REVIEW.md', 'team', 'web', 'a/REVIEW.md', 'team/web:a/REVIEW.md'],
    [
      'profiles/organization/REVIEW.md',
      'user',
      null,
      'profiles/organization/REVIEW.md',
      'user:profiles/organization/REVIEW.md',
    ],
  ])('places %s of the user root', (path, scope, profile, relative, token) => {
    const user = tree({ [path]: '' });
    expect(place(join(user, path), userOnly(user))).toEqual({ scope, profile, relative, token });
  });

  it('places nothing outside both roots', () => {
    const outside = tree({ 'REVIEW.md': '' });
    const roots = { repoRoot: tree(), userRoot: tree() };
    expect(place(join(outside, 'REVIEW.md'), roots)).toBeNull();
    expect(place(join(outside, 'REVIEW.md'), { repoRoot: null, userRoot: null })).toBeNull();
  });

  it('resolves symbolic links in the roots and the file', () => {
    const repo = tree({ 'REVIEW.md': '' });
    const link = join(tree(), 'link');
    symlinkSync(repo, link);
    const expected = place(join(repo, 'REVIEW.md'), repoOnly(repo));
    expect(place(join(repo, 'REVIEW.md'), repoOnly(link))).toEqual(expected);
    expect(place(join(link, 'REVIEW.md'), repoOnly(repo))).toEqual(expected);
  });

  it('gives the letter case on disk', (context) => {
    const repo = tree({ 'review.md': '' });
    context.skip(!existsSync(join(repo, 'REVIEW.md')), 'a case-sensitive file system');
    expect(place(join(repo, 'REVIEW.md'), repoOnly(repo))?.relative).toBe('review.md');
  });

  it('gives a file of a repository inside the user root to the repository', () => {
    const user = tree({ 'work/REVIEW.md': '' });
    const roots = { repoRoot: join(user, 'work'), userRoot: user };
    expect(place(join(user, 'work/REVIEW.md'), roots)?.token).toBe('repo:REVIEW.md');
  });

  it.each(['.', 'home'])('rejects the user root at %s of the repository', (inner) => {
    const repo = tree({ 'REVIEW.md': '', 'home/x': '' });
    const link = join(tree(), 'link');
    symlinkSync(join(repo, inner), link);
    for (const userRoot of [join(repo, inner), link]) {
      const roots = { repoRoot: repo, userRoot };
      expect(toolError(() => place(join(repo, 'REVIEW.md'), roots)).code).toBe(
        'context-in-repository',
      );
    }
  });

  it.each(['missing', 'file'])('rejects a root that is %s', (name) => {
    const dir = tree({ file: '' });
    const root = join(dir, name);
    for (const roots of [repoOnly(root), userOnly(root)]) {
      const error = toolError(() => place(join(dir, 'file'), roots));
      expect(error.code).toBe('usage');
      expect(error.message).toContain(root);
    }
  });
});

describe('the token of a file with an awkward name', () => {
  const { $defs } = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../schemas/common.schema.json'), 'utf8'),
  ) as { $defs: { 'path-token': { pattern: string } } };
  const pattern = new RegExp($defs['path-token'].pattern, 'u');

  it.each([
    ['my docs/patstack.yaml', 'repo:my_docs/patstack.yaml'],
    ['-draft/a+b (1).md', 'repo:_draft/a_b__1_.md'],
    ['caf\u00e9/\u{1f600}#:.md', 'repo:caf_/___.md'],
    ['.github/A-b_c.md', 'repo:.github/A-b_c.md'],
  ])('writes %j as %s', (path, token) => {
    const repo = tree({ [path]: '' });
    const found = place(join(repo, path), repoOnly(repo));
    expect(found).toMatchObject({ token, relative: path });
    expect(found?.token).toMatch(pattern);
  });
});

// Permissions do not bind the superuser.
it.skipIf(process.getuid?.() === 0)('lists no directory when there is no root', () => {
  const dir = tree({ 'closed/REVIEW.md': '' });
  chmodSync(join(dir, 'closed'), 0o100);
  try {
    expect(place(join(dir, 'closed/REVIEW.md'), { repoRoot: null, userRoot: null })).toBeNull();
  } finally {
    chmodSync(join(dir, 'closed'), 0o700);
  }
});

describe('resolveRoots', () => {
  it('lists the profiles by their real paths, and nothing that is absent', () => {
    const elsewhere = tree({ x: '' });
    const user = tree({ 'profiles/organization/.git/x': '', 'profiles/organization/notes': '' });
    link(elsewhere, user, 'profiles/team/web');
    expect(resolveRoots(userOnly(user)).profiles).toEqual([
      { scope: 'team', id: 'web', path: realpathSync.native(elsewhere) },
    ]);
    expect(resolveRoots(userOnly(tree())).profiles).toEqual([]);
    expect(resolveRoots({ repoRoot: null, userRoot: null })).toEqual({
      repo: null,
      user: null,
      profiles: [],
    });
  });

  it.each([
    'profiles',
    'profiles/organization',
    'profiles/team',
    'profiles/organization/acme',
    'profiles/team/web',
  ])('rejects a dead link at %s, or a loop', (path) => {
    for (const target of [join(tree(), 'gone'), basename(path)]) {
      const user = tree();
      link(target, user, path);
      const error = toolError(() => resolveRoots(userOnly(user)));
      expect(error.code).toBe('invalid-baseline');
      expect(error.message).toContain(path);
    }
  });

  it('ignores a hidden dead link', () => {
    const user = tree();
    link('gone', user, 'profiles/organization/.old');
    expect(resolveRoots(userOnly(user)).profiles).toEqual([]);
  });

  it.each(['organization', 'team'])('rejects a %s profile linked into the repository', (level) => {
    const repo = tree({ 'policy/REVIEW.md': '' });
    for (const target of [repo, join(repo, 'policy')]) {
      const user = tree();
      link(target, user, `profiles/${level}/acme`);
      const error = toolError(() => resolveRoots({ repoRoot: repo, userRoot: user }));
      expect(error.code).toBe('context-in-repository');
      expect(error.message).toContain(`profiles/${level}/acme`);
    }
  });
});

describe('a link inside the repository', () => {
  // The repository decides where it leads, even when that is outside.
  const chain = () => {
    const policy = tree({ 'REVIEW.md': baseline('acme') });
    const repo = tree();
    link(policy, repo, 'shared/policy');
    return { policy, repo };
  };

  it.each(['organization', 'team'])('cannot stand between a %s profile and its place', (level) => {
    const { repo } = chain();
    const user = tree();
    link(join(repo, 'shared/policy'), user, `profiles/${level}/acme`);
    const error = toolError(() => resolveRoots({ repoRoot: repo, userRoot: user }));
    expect(error.code).toBe('context-in-repository');
    expect(error.message).toContain('shared/policy');
  });

  // Leaving the target again by ".." is still following the link.
  it.each(['', '/.', '/home/..'])('cannot give the user root, followed by "%s"', (rest) => {
    const { policy, repo } = chain();
    mkdirSync(join(policy, 'home'));
    const roots = { repoRoot: repo, userRoot: `${repo}/shared/policy${rest}` };
    expect(toolError(() => resolveRoots(roots)).code).toBe('context-in-repository');
  });

  it('is found through a relative link and a link above it', () => {
    const { repo } = chain();
    const outer = tree();
    link(join(repo, 'shared'), outer, 'shared');
    link('../shared/policy', outer, 'home/root');
    const roots = { repoRoot: repo, userRoot: join(outer, 'home/root') };
    expect(toolError(() => resolveRoots(roots)).code).toBe('context-in-repository');
  });

  it('is found in another letter case', (context) => {
    const { repo } = chain();
    const typed = join(repo, 'SHARED/policy');
    context.skip(!existsSync(typed), 'a case-sensitive file system');
    const user = tree();
    link(typed, user, 'profiles/team/acme');
    const error = toolError(() => resolveRoots({ repoRoot: repo, userRoot: user }));
    expect(error.code).toBe('context-in-repository');
  });

  it('does no harm where the user root does not pass through it', () => {
    const { policy, repo } = chain();
    const outer = tree();
    link(policy, outer, 'one');
    link('one', outer, 'two');
    const user = tree();
    link(join(outer, 'two'), user, 'profiles/team/acme');
    expect(resolveRoots({ repoRoot: repo, userRoot: user }).profiles).toEqual([
      { scope: 'team', id: 'acme', path: realpathSync.native(policy) },
    ]);
  });
});

describe('a linked profile or baseline', () => {
  it.each(['organization', 'team'])('is located where the %s profile is installed', (level) => {
    const elsewhere = tree({ 'REVIEW.md': '' });
    const user = tree();
    link(elsewhere, user, `profiles/${level}/acme`);
    const installed = join(user, `profiles/${level}/acme/REVIEW.md`);
    for (const file of [installed, join(elsewhere, 'REVIEW.md')]) {
      expect(place(file, userOnly(user))).toMatchObject({
        scope: level,
        profile: 'acme',
        relative: 'REVIEW.md',
      });
    }
  });

  it('is located where the linked file is installed', () => {
    const elsewhere = tree({ 'policy.md': '' });
    const user = tree();
    link(join(elsewhere, 'policy.md'), user, PATH);
    expect(place(join(user, PATH), userOnly(user))?.token).toBe('org/acme:REVIEW.md');
  });

  it('belongs to the deepest profile that holds it', () => {
    const shared = tree({ 'teams/web/REVIEW.md': '' });
    const user = tree();
    link(shared, user, 'profiles/organization/acme');
    link(join(shared, 'teams/web'), user, 'profiles/team/web');
    const file = join(user, 'profiles/team/web/REVIEW.md');
    expect(place(file, userOnly(user))?.token).toBe('team/web:REVIEW.md');
  });

  it.each<[string, string, string, string]>([
    ['REVIEW.md', 'other', 'CHK-032', 'profile'],
    ['notes.md', 'acme', 'CHK-021', 'filename'],
  ])('is checked: %s with profile %s fails %s', (name, profile, id, assertion) => {
    const elsewhere = tree({ [name]: baseline(profile) });
    const user = tree();
    link(elsewhere, user, 'profiles/organization/acme');
    const file = join(user, 'profiles/organization/acme', name);
    const found = checkDocument({
      ...readDocument('baseline', new TextEncoder().encode(baseline(profile))),
      evaluationDate: '2026-12-03',
      location: place(file, userOnly(user)),
      baselines: null,
    }).find((c) => c.check === id);
    expect(found?.violations.map((v) => v.assertion)).toEqual([assertion]);
  });
});

describe('the checks of a located document', () => {
  function check(path: string, source: string, id: string): CheckResult {
    const root = tree({ [path]: source });
    const roots = path.startsWith('profiles/') ? userOnly(root) : repoOnly(root);
    const kind = source.includes('baseline/') ? 'baseline' : 'contract';
    const checks = checkDocument({
      ...readDocument(kind, new TextEncoder().encode(source)),
      evaluationDate: '2026-12-03',
      location: place(join(root, path), roots),
      baselines: null,
    });
    const found = checks.find((c) => c.check === id);
    if (!found) throw new Error(`no result for ${id}`);
    return found;
  }
  const assertions = (path: string, source: string, id: string): string[] =>
    check(path, source, id).violations.map((v) => v.assertion);

  it.each<[string, string, string[]]>([
    ['REVIEW.md', contract(), []],
    ['review.md', contract(), ['filename']],
    ['docs/REVIEW.md', contract(), ['placement']],
    ['profiles/organization/acme/REVIEW.md', contract(), ['placement']],
    ['profiles/organization/acme/REVIEW.md', baseline('acme'), []],
    ['profiles/team/web/REVIEW.md', baseline('web'), []],
    ['profiles/organization/acme/a/REVIEW.md', baseline('acme'), ['placement']],
    ['profiles/organization/REVIEW.md', baseline('acme'), ['placement']],
    ['REVIEW.md', baseline('acme'), ['placement']],
  ])('judges where %s sits (%#)', (path, source, expected) => {
    expect(assertions(path, source, 'CHK-021')).toEqual(expected);
    expect(check(path, source, 'CHK-021').not_checked).toEqual([]);
  });

  it('upper-cases only ASCII letters and keeps hyphens', () => {
    const source = contract().replace('contract: review', 'contract: tech-stack');
    expect(assertions('TECH-STACK.md', source, 'CHK-021')).toEqual([]);
  });

  it('requires the profile to be the directory name', () => {
    const path = 'profiles/organization/acme/REVIEW.md';
    expect(assertions(path, baseline('other'), 'CHK-032')).toEqual(['profile']);
    expect(check(path, baseline('acme'), 'CHK-032').status).toBe('pass');
  });

  it.each<[string, string]>([
    ['REVIEW.md', baseline('acme')],
    ['profiles/organization/acme/REVIEW.md', contract()],
  ])('judges no profile of %s (%#)', (path, source) => {
    expect(check(path, source, 'CHK-032').status).toBe('not-applicable');
  });
});
