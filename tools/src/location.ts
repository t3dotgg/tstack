// Where a file sits among the roots a run reads (core/KNOWLEDGE-RESOLUTION.md section 3).

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { ToolError } from './errors.ts';

export interface Roots {
  repoRoot: string | null;
  userRoot: string | null;
}

export interface Location {
  scope: 'repository' | 'user' | 'organization' | 'team';
  profile: string | null;
  relative: string; // the path within the scope, with "/" separators
  token: string;
}

const TOKEN_ROOTS = { repository: 'repo', user: 'user', organization: 'org', team: 'team' };

export function location(scope: Location['scope'], profile: string | null, path: string): Location {
  const root = profile === null ? TOKEN_ROOTS[scope] : `${TOKEN_ROOTS[scope]}/${profile}`;
  return { scope, profile, relative: path, token: `${root}:${path}` };
}

/** The real path of a root, with the letter case on disk. */
export function resolveRoot(root: string): string {
  try {
    const real = realpathSync.native(root);
    if (statSync(real).isDirectory()) return real;
  } catch {
    // reported below
  }
  throw new ToolError('usage', `the root "${root}" is not a directory`);
}

/** The segments of `path` under `root`, or `null` when it is not inside. */
function inside(root: string, path: string): string[] | null {
  const rest = relative(root, path);
  if (rest === '') return [];
  const parts = rest.split(sep);
  return parts[0] === '..' || isAbsolute(rest) ? null : parts;
}

function inUserRoot(parts: string[]): Location {
  const [profiles, level, profile, ...rest] = parts;
  return profiles === 'profiles' &&
    (level === 'organization' || level === 'team') &&
    profile !== undefined &&
    rest.length
    ? location(level, profile, rest.join('/'))
    : location('user', null, parts.join('/'));
}

/** The place of an existing file under the roots, or `null` when it is under neither. */
export function locate(file: string, roots: Roots): Location | null {
  const repo = roots.repoRoot === null ? null : resolveRoot(roots.repoRoot);
  const user = roots.userRoot === null ? null : resolveRoot(roots.userRoot);
  // A repository must not be able to supply the user root (PS-KNR-014).
  if (repo !== null && user !== null && inside(repo, user)) {
    throw new ToolError(
      'context-in-repository',
      `the user root "${user}" is inside the repository "${repo}"`,
    );
  }
  const real = realpathSync.native(file);
  const inRepo = repo === null ? null : inside(repo, real);
  if (inRepo) return location('repository', null, inRepo.join('/'));
  const inUser = user === null ? null : inside(user, real);
  return inUser ? inUserRoot(inUser) : null;
}
