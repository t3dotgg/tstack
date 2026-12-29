// Where a file sits among the roots a run reads (core/KNOWLEDGE-RESOLUTION.md section 3).

import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { ToolError } from './errors.ts';

export interface Roots {
  repoRoot: string | null;
  userRoot: string | null;
}

export interface Profile {
  scope: 'organization' | 'team';
  id: string;
  path: string; // the real path
}

export interface ResolvedRoots {
  repo: string | null;
  user: string | null;
  profiles: Profile[]; // organization first, each level sorted by id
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
  // A character a path token cannot hold is written as `_` (KNOWLEDGE-RESOLUTION 3.2 rule 7).
  const written = path.replace(/[^A-Za-z0-9._/-]|^-/gu, '_');
  return { scope, profile, relative: path, token: `${root}:${written}` };
}

/** The real path of a root, with the letter case on disk. */
function resolveRoot(root: string): string {
  try {
    const real = realpathSync.native(root);
    if (statSync(real).isDirectory()) return real;
  } catch {
    // reported below
  }
  throw new ToolError('usage', `the root "${root}" is not a directory`);
}

/** The segments of `path` under `root`, or `null` when it is not inside. */
export function inside(root: string, path: string): string[] | null {
  const rest = relative(root, path);
  if (rest === '') return [];
  const parts = rest.split(sep);
  return parts[0] === '..' || isAbsolute(rest) ? null : parts;
}

/** Where each symbolic link stands that resolving an existing path follows. */
function linksFollowed(path: string): string[] {
  const links: string[] = [];
  const split = (part: string): string[] => part.split(sep === '/' ? '/' : /[\\/]/);
  // Not `resolve`: it would drop a "link/.." without following the link.
  const start = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  let at = parse(start).root;
  const pending = split(start.slice(at.length));
  for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    if (!lstatSync(next).isSymbolicLink()) {
      at = next;
      continue;
    }
    // With the letter case on disk, as the repository root has it.
    links.push(join(realpathSync.native(at), part));
    const target = readlinkSync(next);
    const { root } = parse(target);
    if (isAbsolute(target)) at = root;
    pending.unshift(...split(target.slice(root.length)));
  }
  return links;
}

/**
 * A repository must not be able to supply the user root, a profile or a baseline (PS-KNR-014):
 * neither the place that `path` leads to nor a link on the way there may be inside it.
 */
export function keepOutside(
  repo: string | null,
  real: string,
  path: string,
  name = `"${path}"`,
): void {
  if (repo === null) return;
  const found = [real, ...linksFollowed(path)].find((place) => inside(repo, place));
  if (found !== undefined) {
    throw new ToolError(
      'context-in-repository',
      `${name} leads to "${found}", inside the repository "${repo}"`,
    );
  }
}

/**
 * The real path of a directory the user root leads to, or `null` for anything else or nothing.
 * What it leads to is kept outside the repository, whatever it is; a dead link is an error.
 */
function directory(path: string, repo: string | null): string | null {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return null;
  let real: string;
  try {
    // Throws where a link leads nowhere, or round in a loop.
    real = realpathSync.native(path);
  } catch (error) {
    if (!entry.isSymbolicLink()) throw error;
    throw new ToolError('invalid-baseline', `"${path}" is a link that leads nowhere`);
  }
  keepOutside(repo, real, path);
  return statSync(real).isDirectory() ? real : null;
}

function installedProfiles(user: string, repo: string | null): Profile[] {
  if (directory(join(user, 'profiles'), repo) === null) return [];
  return (['organization', 'team'] as const).flatMap((scope) => {
    const level = join(user, 'profiles', scope);
    if (directory(level, repo) === null) return [];
    return readdirSync(level)
      .filter((id) => !id.startsWith('.'))
      .sort()
      .flatMap((id) => {
        const path = directory(join(level, id), repo);
        return path === null ? [] : [{ scope, id, path }];
      });
  });
}

/** Resolves the roots and the installed profiles, and checks what has to hold before a run. */
export function resolveRoots(roots: Roots): ResolvedRoots {
  const repo = roots.repoRoot === null ? null : resolveRoot(roots.repoRoot);
  const user = roots.userRoot === null ? null : resolveRoot(roots.userRoot);
  if (user === null) return { repo, user, profiles: [] };
  keepOutside(repo, user, roots.userRoot ?? user);
  return { repo, user, profiles: installedProfiles(user, repo) };
}

/** The name of a file as its directory lists it, whatever case it was typed in. */
function storedName(dir: string, typed: string): string {
  const wanted = lstatSync(join(dir, typed));
  const names = readdirSync(dir);
  if (names.includes(typed)) return typed;
  const same = names.find((name) => {
    const { dev, ino } = lstatSync(join(dir, name));
    return dev === wanted.dev && ino === wanted.ino;
  });
  return same ?? typed;
}

/**
 * The place where an existing file is installed, not where a link leads, or `null` when that is
 * under no root.
 */
export function locate(file: string, { repo, user, profiles }: ResolvedRoots): Location | null {
  // Without a root there is no place, and no reason to list the file's directory.
  if (repo === null && user === null) return null;
  const dir = realpathSync.native(dirname(file));
  const name = storedName(dir, basename(file));
  const under = (root: string): string | null => {
    const parts = inside(root, dir);
    return parts && [...parts, name].join('/');
  };

  const inRepo = repo === null ? null : under(repo);
  if (inRepo !== null) return location('repository', null, inRepo);
  // One profile may be linked into another's directory: the deepest one holding the file wins.
  const [profile] = profiles
    .filter(({ path }) => under(path) !== null)
    .sort((a, b) => b.path.length - a.path.length);
  if (profile) return location(profile.scope, profile.id, under(profile.path) ?? name);
  const inUser = user === null ? null : under(user);
  return inUser === null ? null : location('user', null, inUser);
}
