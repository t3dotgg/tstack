// The installed organization baselines: what a repository must not copy (PS-CNT-009).

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, parse } from 'node:path';
import { checkDocument, isEffective, readDocument, readRecord } from './checks/document.ts';
import { ToolError } from './errors.ts';
import { location, resolveRoot } from './location.ts';
import { RESERVED_CONTRACT_TYPES } from './schemas.ts';

export interface Baselines {
  mustItems: ReadonlySet<string>; // item references, such as org/acme-eng:REVIEW.md#SEC-001
  mustRules: ReadonlySet<string>; // "<keyword>: <text>" of each MUST and MUST NOT rule
}

const isMust = (keyword: string): boolean => keyword === 'MUST' || keyword === 'MUST NOT';

// Missing, or a broken link, is no directory. Anything else that stops the look is an error.
const isDirectory = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The names in a directory, sorted, without hidden ones. */
const visible = (dir: string): string[] =>
  readdirSync(dir)
    .filter((name) => !name.startsWith('.'))
    .sort();

function isBaselineName(name: string): boolean {
  const { name: stem, ext } = parse(name);
  return (
    ['.md', '.markdown'].includes(ext.toLowerCase()) &&
    !RESERVED_CONTRACT_TYPES.has(stem.toLowerCase())
  );
}

/**
 * Reads the baselines of every organization profile under the user root. Any that fails a check
 * is an `invalid-baseline` error, which names all of them (PS-KNR-053).
 */
export function loadBaselines(userRoot: string, evaluationDate: string): Baselines {
  const organization = join(resolveRoot(userRoot), 'profiles', 'organization');
  const mustItems = new Set<string>();
  const mustRules = new Set<string>();
  const invalid: string[] = [];
  const profiles = isDirectory(organization)
    ? visible(organization).filter((name) => isDirectory(join(organization, name)))
    : [];

  for (const profile of profiles) {
    const dir = join(organization, profile);
    for (const name of visible(dir).filter(isBaselineName)) {
      const path = join(dir, name);
      if (isDirectory(path)) continue;
      // Built from where it is installed: a linked profile resolves outside the user root.
      const place = location('organization', profile, name);
      let bytes: Uint8Array;
      try {
        bytes = readFileSync(path);
      } catch {
        invalid.push(`${place.token} cannot be read`);
        continue;
      }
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
  return { mustItems, mustRules };
}
