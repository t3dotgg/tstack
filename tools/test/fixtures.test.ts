// The conforming-validator test (core/CONFORMANCE.md section 3.3).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadBaselines } from '../src/baselines.ts';
import { isMapping } from '../src/checks/data.ts';
import { checkSupersession } from '../src/checks/document.ts';
import { failedChecks } from '../src/checks/result.ts';
import { parseDocument } from '../src/grammar.ts';
import { resolveRoots } from '../src/location.ts';
import { loadManifest } from '../src/manifest.ts';
import type { DocumentResult, Kind } from '../src/types.ts';
import { validateFile } from '../src/validate.ts';
import { readYaml } from '../src/yaml.ts';
import { expectations, fixturesDir, type Expectation } from './expectations.ts';
import { toolError } from './tree.ts';

// Too broken to say what they are: the command needs `--kind` for these.
const WITHOUT_A_TAG = [
  'invalid/contract/001-no-front-matter.md',
  'invalid/contract/012-byte-order-mark.md',
  'invalid/contract/013-unclosed-front-matter.md',
  'invalid/skill-manifest/003-patstack-tag-number.yaml',
];

function validate({ path, context, evaluation_date }: Expectation, kind: Kind | null) {
  // A context holds a user root, or the manifest of the skill that ran.
  const within = (path: string): string | null => {
    const found = context === null ? null : join(fixturesDir, 'context', context, path);
    return found !== null && existsSync(found) ? found : null;
  };
  const userRoot = within('user');
  const manifest = within('manifest/patstack.yaml');
  const roots = resolveRoots({ repoRoot: null, userRoot });
  return validateFile(join(fixturesDir, path), {
    evaluationDate: evaluation_date,
    kind,
    roots,
    baselines: userRoot === null ? null : () => loadBaselines(roots, evaluation_date),
    manifest: manifest === null ? null : loadManifest(manifest),
  });
}

const outcome = ({ schema_valid, checks }: DocumentResult) => ({
  schema_valid,
  failed_checks: failedChecks(checks),
});

it('has 134 fixtures', () => {
  expect(expectations).toHaveLength(134);
});

describe.each(expectations)('$path', (entry) => {
  const expected = { schema_valid: entry.schema_valid, failed_checks: entry.failed_checks };

  it('gives the expected result', () => {
    expect(outcome(validate(entry, entry.schema as Kind))).toEqual(expected);
  });

  if (WITHOUT_A_TAG.includes(entry.path)) {
    it('cannot have its kind inferred', () => {
      expect(toolError(() => validate(entry, null)).code).toBe('unknown-kind');
    });
  } else {
    it('gives it with the kind inferred', () => {
      const found = validate(entry, null);
      expect(found.kind).toBe(entry.schema);
      expect(outcome(found)).toEqual(expected);
    });
  }
});

it('has one entry for each fixture, and every context an entry names (CHK-063)', () => {
  const files = ['valid', 'invalid'].flatMap((top) =>
    readdirSync(join(fixturesDir, top), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => join(entry.parentPath, entry.name).slice(fixturesDir.length + 1)),
  );
  expect(expectations.map((e) => e.path).sort()).toEqual(files.sort());
  for (const { context } of expectations) {
    if (context !== null) expect(existsSync(join(fixturesDir, 'context', context))).toBe(true);
  }
});

const adrDir = resolve(import.meta.dirname, '../../docs/adr');
const adrs = readdirSync(adrDir).filter((name) => /^(?!0000)\d{4}-.*\.md$/.test(name));

it('has the 25 decision records of this repository', () => {
  expect(adrs).toHaveLength(25);
});

it('finds the supersessions among them settled on both sides (CHK-064)', () => {
  const records = adrs.map((name) => {
    const { frontMatter } = parseDocument(readFileSync(join(adrDir, name)));
    const { data } = readYaml(frontMatter?.text ?? '');
    if (!isMapping(data)) throw new Error(`${name} has no record`);
    return { value: data, line: 2 };
  });
  expect(checkSupersession(records)).toEqual([]);
});

it.each(adrs)('finds no violation in %s', (name) => {
  const found = validateFile(join(adrDir, name), {
    evaluationDate: '2026-12-28',
    kind: null,
    roots: resolveRoots({ repoRoot: null, userRoot: null }),
    baselines: null,
    manifest: null,
  });
  expect(found).toMatchObject({ kind: 'decision-record', schema_valid: true });
  expect(found.checks.flatMap((c) => c.violations)).toEqual([]);
});
