// The installed organization baselines: what a repository must not copy (PS-CNT-009).

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, parse } from 'node:path';
import { checkDocument, isEffective, readDocument, readRecord } from './checks/document.ts';
import { ToolError } from './errors.ts';
import { inside, location, type ResolvedRoots } from './location.ts';
import { RESERVED_CONTRACT_TYPES } from './schemas.ts';

export interface Baselines {
  mustItems: ReadonlySet<string>; // item references, such as org/acme-eng:REVIEW.md#SEC-001
  mustRules: ReadonlySet<string>; // "<keyword>: <text>" of each MUST and MUST NOT rule
}

const isMust = (keyword: string): boolean => keyword === 'MUST' || keyword === 'MUST NOT';

function isBaselineName(name: string): boolean {
  const { name: stem, ext } = parse(name);
  return (
    ['.md', '.markdown'].includes(ext.toLowerCase()) &&
    !RESERVED_CONTRACT_TYPES.has(stem.toLowerCase())
  );
}

/** The `user:` tokens of the files outside every profile (KNOWLEDGE-RESOLUTION 3.2 rule 6). */
function misplacedBaselines(user: string | null): string[] {
  if (user === null) return [];
  const level = join(user, 'profiles', 'organization');
  if (!statSync(level, { throwIfNoEntry: false })?.isDirectory()) return [];
  // Resolving the roots has refused dead links and links into the repository here.
  return readdirSync(level)
    .filter((name) => !name.startsWith('.') && isBaselineName(name))
    .filter((name) => !statSync(join(level, name)).isDirectory())
    .sort()
    .map((name) => location('user', null, `profiles/organization/${name}`).token);
}

/**
 * Reads the baselines of every installed organization profile, or `null` when there is none to
 * read. Any that fails a check or is misplaced is an `invalid-baseline` error, which names all of
 * them (PS-KNR-053).
 */
export function loadBaselines(
  { repo, user, profiles }: ResolvedRoots,
  evaluationDate: string,
): Baselines | null {
  const mustItems = new Set<string>();
  const mustRules = new Set<string>();
  const invalid = misplacedBaselines(user).map((token) => `${token} is outside every profile`);
  let read = 0;

  for (const { id, path: dir } of profiles.filter((p) => p.scope === 'organization')) {
    const names = readdirSync(dir).filter((name) => !name.startsWith('.'));
    for (const name of names.filter(isBaselineName).sort()) {
      // Built from where it is installed, wherever a link leads.
      const place = location('organization', id, name);
      const unreadable = `${place.token} cannot be read`;
      let real: string;
      try {
        real = realpathSync.native(join(dir, name));
      } catch {
        invalid.push(unreadable);
        continue;
      }
      // A repository must not supply the rules it is checked against (PS-KNR-014).
      if (repo !== null && inside(repo, real)) {
        throw new ToolError('context-in-repository', `${place.token} is inside the repository`);
      }
      let bytes: Uint8Array;
      try {
        if (statSync(real).isDirectory()) continue;
        bytes = readFileSync(real);
      } catch {
        invalid.push(unreadable);
        continue;
      }
      read += 1;
      const document = readDocument('baseline', bytes);
      const failed = checkDocument({
        ...document,
        evaluationDate,
        location: place,
        baselines: null,
      }).filter((c) => c.status === 'fail');
      if (failed.length) {
        invalid.push(`${place.token} fails ${failed.map((c) => c.check).join(', ')}`);
        continue;
      }
      for (const { id, keyword, text } of document.parsed.rules) {
        if (!isMust(keyword)) continue;
        mustItems.add(`${place.token}#${id}`);
        mustRules.add(`${keyword}: ${text}`);
      }
      for (const block of document.parsed.records) {
        const value = readRecord(block).record?.value;
        if (value?.['force'] === 'must' && isEffective(value, evaluationDate)) {
          mustItems.add(`${place.token}#${String(value['id'])}`);
        }
      }
    }
  }

  if (invalid.length) throw new ToolError('invalid-baseline', invalid.join('; '));
  return read ? { mustItems, mustRules } : null;
}
