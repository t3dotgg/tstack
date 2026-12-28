// Runs the checks that apply to one file.

import { readFileSync, statSync } from 'node:fs';
import type { Baselines } from './baselines.ts';
import { isIncompatible, isMapping, taggedVersion, type Mapping } from './checks/data.ts';
import { checkDocument, isCompared, readDocument } from './checks/document.ts';
import { checkManifest } from './checks/manifest.ts';
import { checkStandaloneRecord } from './checks/record.ts';
import { checkReport } from './checks/report.ts';
import { ToolError } from './errors.ts';
import { isMarkdown, parseDocument } from './grammar.ts';
import { locate, type Location, type ResolvedRoots } from './location.ts';
import { readTag, validateSchema } from './schemas.ts';
import type { CheckResult, DocumentResult, Kind, Violation } from './types.ts';
import { readJsonFile, readYaml, readYamlFile, type YamlResult } from './yaml.ts';

export interface ValidateOptions {
  evaluationDate: string;
  kind: Kind | null; // null: the schema tag says
  roots: ResolvedRoots;
  baselines: (() => Baselines | null) | null; // null without a user root
  manifest: Mapping | null; // of the skill whose run reports are checked
}

export const isKind = (value: string): value is Kind =>
  ['skill-manifest', 'contract', 'baseline', 'decision-record', 'run-report'].includes(value);

function readFrontMatter(bytes: Uint8Array): YamlResult {
  const { frontMatter, grammarViolations } = parseDocument(bytes);
  // Without front matter, the grammar says why there is nothing to read.
  return frontMatter
    ? readYaml(frontMatter.text, frontMatter.line)
    : { data: null, violations: grammarViolations };
}

/** For a file whose kind does not settle how it is read: a record, or a kind still unknown. */
const readByExtension = (path: string, bytes: Uint8Array): YamlResult =>
  isMarkdown(path) ? readFrontMatter(bytes) : readYamlFile(bytes);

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
    `"${path}" is tagged "${tag.kind}", a kind this tool does not handle`,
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

/** Judging a report against the manifest of another skill would give a wrong answer. */
function refuseOtherSkill(path: string, report: unknown, manifest: Mapping): void {
  const skill = isMapping(report) ? report['skill'] : null;
  if (!isMapping(skill)) return;
  for (const key of ['id', 'version']) {
    const [ran, given] = [skill[key], manifest[key]];
    // A value of another type is the schema's problem.
    if (typeof ran !== 'string' || ran === given) continue;
    throw new ToolError(
      'manifest-mismatch',
      `"${path}" is of a skill with the ${key} "${ran}", and the manifest has "${String(given)}"`,
    );
  }
}

function check(
  kind: Kind,
  path: string,
  bytes: Uint8Array,
  place: Location | null,
  { evaluationDate, baselines, manifest }: ValidateOptions,
): Checked {
  if (kind === 'contract' || kind === 'baseline') {
    const document = readDocument(kind, bytes);
    // Loaded only where CHK-030 applies: a broken baseline must not hide what is wrong with it.
    const compared = isCompared({ ...document, location: place });
    const checks = checkDocument({
      ...document,
      evaluationDate,
      location: place,
      baselines: compared ? (baselines?.() ?? null) : null,
    });
    return { ...document, checks };
  }
  if (kind === 'run-report') {
    const { data, violations } = readJsonFile(bytes);
    if (manifest) refuseOtherSkill(path, data, manifest);
    const schema = validateSchema(kind, data);
    const checks = checkReport(data, violations, schema, manifest);
    return { data, yaml: violations, schema, checks };
  }
  const { data, violations } =
    kind === 'skill-manifest' ? readYamlFile(bytes) : readByExtension(path, bytes);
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
