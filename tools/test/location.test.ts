import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDocument, readDocument } from '../src/checks/document.ts';
import { locate, type Roots } from '../src/location.ts';
import type { CheckResult } from '../src/types.ts';
import { baseline, contract, toolError, tree } from './tree.ts';

const repoOnly = (repoRoot: string): Roots => ({ repoRoot, userRoot: null });
const userOnly = (userRoot: string): Roots => ({ repoRoot: null, userRoot });

describe('locate', () => {
  it('places a file of the repository', () => {
    const repo = tree({ 'REVIEW.md': '', 'docs/REVIEW.md': '' });
    expect(locate(join(repo, 'REVIEW.md'), repoOnly(repo))).toEqual({
      scope: 'repository',
      profile: null,
      relative: 'REVIEW.md',
      token: 'repo:REVIEW.md',
    });
    expect(locate(join(repo, 'docs/REVIEW.md'), repoOnly(repo))?.token).toBe('repo:docs/REVIEW.md');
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
    expect(locate(join(user, path), userOnly(user))).toEqual({ scope, profile, relative, token });
  });

  it('places nothing outside both roots', () => {
    const outside = tree({ 'REVIEW.md': '' });
    const roots = { repoRoot: tree(), userRoot: tree() };
    expect(locate(join(outside, 'REVIEW.md'), roots)).toBeNull();
    expect(locate(join(outside, 'REVIEW.md'), { repoRoot: null, userRoot: null })).toBeNull();
  });

  it('resolves symbolic links in the roots and the file', () => {
    const repo = tree({ 'REVIEW.md': '' });
    const link = join(tree(), 'link');
    symlinkSync(repo, link);
    const expected = locate(join(repo, 'REVIEW.md'), repoOnly(repo));
    expect(locate(join(repo, 'REVIEW.md'), repoOnly(link))).toEqual(expected);
    expect(locate(join(link, 'REVIEW.md'), repoOnly(repo))).toEqual(expected);
  });

  it('gives the letter case on disk', (context) => {
    const repo = tree({ 'review.md': '' });
    context.skip(!existsSync(join(repo, 'REVIEW.md')), 'a case-sensitive file system');
    expect(locate(join(repo, 'REVIEW.md'), repoOnly(repo))?.relative).toBe('review.md');
  });

  it('gives a file of a repository inside the user root to the repository', () => {
    const user = tree({ 'work/REVIEW.md': '' });
    const roots = { repoRoot: join(user, 'work'), userRoot: user };
    expect(locate(join(user, 'work/REVIEW.md'), roots)?.token).toBe('repo:REVIEW.md');
  });

  it.each(['.', 'home'])('rejects the user root at %s of the repository', (inner) => {
    const repo = tree({ 'REVIEW.md': '', 'home/x': '' });
    const link = join(tree(), 'link');
    symlinkSync(join(repo, inner), link);
    for (const userRoot of [join(repo, inner), link]) {
      const roots = { repoRoot: repo, userRoot };
      expect(toolError(() => locate(join(repo, 'REVIEW.md'), roots)).code).toBe(
        'context-in-repository',
      );
    }
  });

  it.each(['missing', 'file'])('rejects a root that is %s', (name) => {
    const dir = tree({ file: '' });
    const root = join(dir, name);
    for (const roots of [repoOnly(root), userOnly(root)]) {
      const error = toolError(() => locate(join(dir, 'file'), roots));
      expect(error.code).toBe('usage');
      expect(error.message).toContain(root);
    }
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
      location: locate(join(root, path), roots),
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
