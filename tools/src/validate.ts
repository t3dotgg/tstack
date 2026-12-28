// Runs the checks that apply to one file.

import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { Baselines } from './baselines.ts';
import { isIncompatible, taggedVersion } from './checks/data.ts';
import { checkDocument, readDocument } from './checks/document.ts';
import { checkManifest } from './checks/manifest.ts';
import { checkStandaloneRecord } from './checks/record.ts';
import { ToolError } from './errors.ts';
import { parseDocument } from './grammar.ts';
import { locate, type Location, type ResolvedRoots } from './location.ts';
import { readTag, validateSchema } from './schemas.ts';
import type { CheckResult, DocumentResult, Kind, Violation } from './types.ts';
import { readYaml, type YamlResult } from './yaml.ts';

export interface ValidateOptions {
  evaluationDate: string;
  kind: Kind | null; // null: the schema tag says
  roots: ResolvedRoots;
  baselines: (() => Baselines | null) | null; // null without a user root
}

export const isKind = (value: string): value is Kind =>
  ['skill-manifest', 'contract', 'baseline', 'decision-record'].includes(value);

function readWhole(bytes: Uint8Array): YamlResult {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const message = 'the file is not valid UTF-8';
    return {
      data: null,
      violations: [{ assertion: 'encoding', message, line: null, pointer: null }],
    };
  }
  return readYaml(text);
}

function readFrontMatter(bytes: Uint8Array): YamlResult {
  const { frontMatter, grammarViolations } = parseDocument(bytes);
  // Without front matter, the grammar says why there is nothing to read.
  return frontMatter
    ? readYaml(frontMatter.text, frontMatter.line)
    : { data: null, violations: grammarViolations };
}

/** For a file whose kind does not settle how it is read: a record, or a kind still unknown. */
const readByExtension = (path: string, bytes: Uint8Array): YamlResult =>
  extname(path) === '.md' ? readFrontMatter(bytes) : readWhole(bytes);

function inferKind(path: string, bytes: Uint8Array): Kind {
  const tag = readTag(readByExtension(path, bytes).data);
  if (!tag) {
    throw new ToolError(
      'unknown-kind',
      `"${path}" has no readable "patstack" tag; name its kind with --kind`,
    );
  }
  if (isKind(tag.kind)) return tag.kind;
  throw new ToolError(
    'unsupported-kind',
    tag.kind === 'run-report'
      ? `"${path}" is a run report, and run reports are not supported yet`
      : `"${path}" is tagged "${tag.kind}", a kind this tool does not handle`,
  );
}

/** The bytes of the file and its place under the roots. */
function open(path: string, roots: ResolvedRoots): { bytes: Uint8Array; place: Location | null } {
  let reason = 'it is not a file';
  try {
    if (statSync(path).isFile()) {
      return { bytes: readFileSync(path), place: locate(path, roots) };
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  throw new ToolError('usage', `"${path}" cannot be read: ${reason}`);
}

interface Checked {
  data: unknown;
  yaml: Violation[];
  schema: Violation[];
  checks: CheckResult[];
}

function check(
  kind: Kind,
  path: string,
  bytes: Uint8Array,
  place: Location | null,
  { evaluationDate, baselines }: ValidateOptions,
): Checked {
  if (kind === 'contract' || kind === 'baseline') {
    const document = readDocument(kind, bytes);
    // Loaded only where CHK-030 applies: a broken baseline must not hide what is wrong with it.
    const compared = kind === 'contract' && place?.scope !== 'user';
    const checks = checkDocument({
      ...document,
      evaluationDate,
      location: place,
      baselines: compared ? (baselines?.() ?? null) : null,
    });
    return { ...document, checks };
  }
  const { data, violations } =
    kind === 'skill-manifest' ? readWhole(bytes) : readByExtension(path, bytes);
  const schema = validateSchema(kind, data);
  const run = kind === 'skill-manifest' ? checkManifest : checkStandaloneRecord;
  return { data, yaml: violations, schema, checks: run(data, violations, schema) };
}

export function validateFile(path: string, options: ValidateOptions): DocumentResult {
  const { bytes, place } = open(path, options.roots);
  const kind = options.kind ?? inferKind(path, bytes);
  const { data, yaml, schema, checks } = check(kind, path, bytes, place, options);

  // The schema of this version does not judge a document written for an incompatible one.
  let schemaValid: boolean | null = false;
  if (!yaml.length) {
    schemaValid = isIncompatible(taggedVersion(data, kind)) ? null : !schema.length;
  }
  return { path, source: place?.token ?? null, kind, schema_valid: schemaValid, checks };
}
