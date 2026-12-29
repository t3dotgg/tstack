// Static checks of an information contract or baseline on its own (core/CONFORMANCE.md
// section 2.3).

import { basename } from 'node:path/posix';
import type { Baselines } from '../baselines.ts';
import { parseDocument, type ParsedDocument, type RecordBlock } from '../grammar.ts';
import type { Location } from '../location.ts';
import { RESERVED_CONTRACT_TYPES, RESERVED_ITEM_PREFIX, validateSchema } from '../schemas.ts';
import type { CheckResult, Violation } from '../types.ts';
import { readYaml } from '../yaml.ts';
import {
  coreVersionCheck,
  duplicates,
  entries,
  field,
  impossibleDates,
  isIncompatible,
  isMapping,
  list,
  prefixOf,
  relabel,
  syntaxCheck,
  taggedVersion,
  violation,
  type Mapping,
} from './data.ts';
import { checkOptions } from './record.ts';
import { notApplicable, result } from './result.ts';

export interface DocumentInput {
  kind: 'contract' | 'baseline';
  parsed: ParsedDocument;
  data: unknown; // the front matter
  yaml: Violation[];
  schema: Violation[];
  evaluationDate: string;
  location: Location | null; // null when the file is under no root
  baselines: Baselines | null; // null without a user root or an organization baseline, or unused
}

type ReadInput = Pick<DocumentInput, 'kind' | 'parsed' | 'data' | 'yaml' | 'schema'>;

/** Reads a file and validates its front matter: the part of the input that the bytes decide. */
export function readDocument(kind: DocumentInput['kind'], bytes: Uint8Array): ReadInput {
  const parsed = parseDocument(bytes);
  const front = parsed.frontMatter;
  const { data, violations } = front
    ? readYaml(front.text, front.line)
    : { data: null, violations: [] };
  return { kind, parsed, data, yaml: violations, schema: validateSchema(kind, data) };
}

/** A decision block whose content could be read as a mapping. */
interface EmbeddedRecord {
  value: Mapping;
  line: number;
}

export function readRecord({ text, line }: RecordBlock): {
  record: EmbeddedRecord | null;
  violations: Violation[];
} {
  const { data, violations } = readYaml(text, line);
  const record = isMapping(data) ? { value: data, line } : null;
  // Schema violations of something that did not parse would only repeat the YAML ones.
  const unreadable = !record || violations.some((v) => v.assertion === 'yaml-syntax');
  const schema = unreadable
    ? []
    : validateSchema('decision-record', data).map((v) => ({ ...v, line }));
  // The document carries the tag (DECISION-RECORDS section 1).
  const tag =
    record && Object.hasOwn(record.value, 'patstack')
      ? [violation('embedded-tag', '/patstack', 'an embedded record has no schema tag', line)]
      : [];
  return {
    record,
    violations: [
      ...relabel([...violations, ...schema], 'record-schema'),
      ...tag,
      ...impossibleDates(data, line),
    ],
  };
}

function checkHeadings({ kind, parsed, data }: DocumentInput): Violation[] {
  const required = ['Applicability', 'Rules', ...(kind === 'contract' ? ['Decisions'] : [])];
  const missing = required
    .filter((name) => !parsed.headings.some((h) => h.level === 2 && h.text === name))
    .map((name) => violation('heading', null, `no "## ${name}" heading`));

  const approved = kind === 'contract' && isMapping(data) && data['status'] === 'approved';
  if (!approved) return missing;
  const placeholders = [parsed.frontMatter, parsed.body].flatMap((part) =>
    (part?.text.split('\n') ?? []).flatMap((content, index) =>
      part && content.includes('{{')
        ? [violation('placeholder', null, 'placeholder in an approved contract', part.line + index)]
        : [],
    ),
  );
  return [...missing, ...placeholders];
}

/** An id as its prefix and number, so that REV-003 and REV-0003 are one. */
function itemKey(id: string): string {
  const [, prefix, number] = /^(.*)-(\d+)$/s.exec(id) ?? [];
  return prefix === undefined || number === undefined ? id : `${prefix}-${String(BigInt(number))}`;
}

function checkItemIds({ rules }: ParsedDocument, records: EmbeddedRecord[]): Violation[] {
  const items = [
    ...rules.map(({ id, line }) => ({ id, line })),
    ...records.flatMap(({ value, line }) =>
      typeof value['id'] === 'string' ? [{ id: value['id'], line }] : [],
    ),
  ].sort((a, b) => a.line - b.line);
  const seen = new Set<string>();
  return items.flatMap(({ id, line }) => {
    const found: Violation[] = [];
    if (RESERVED_ITEM_PREFIX.test(id)) {
      found.push(violation('reserved-prefix', null, `"${id}" uses a reserved prefix`, line));
    }
    const key = itemKey(id);
    if (seen.has(key)) {
      found.push(violation('duplicate-id', null, `"${id}" is already used`, line));
    }
    seen.add(key);
    return found;
  });
}

/** Whether a record is in force at the date, whatever paths it applies to. Dates are strings. */
export function isEffective({ status, expires }: Mapping, date: string): boolean {
  if (status !== 'approved') return false;
  return expires === undefined || (typeof expires === 'string' && expires >= date);
}

function checkRecordTopics(
  records: EmbeddedRecord[],
  contract: unknown,
  date: string,
): Violation[] {
  const decided = new Set<string>();
  return records.flatMap(({ value, line }) => {
    const { topic } = value;
    if (typeof topic !== 'string') return [];
    const found: Violation[] = [];
    if (typeof contract === 'string' && prefixOf(topic) !== contract) {
      found.push(
        violation('topic-prefix', '/topic', `"${topic}" is not a "${contract}" topic`, line),
      );
    }
    if (isEffective(value, date)) {
      if (decided.has(topic)) {
        found.push(
          violation('duplicate-topic', '/topic', `a second effective record on "${topic}"`, line),
        );
      }
      decided.add(topic);
    }
    return found;
  });
}

/** Whether `supersedes` or `superseded_by` of a record names the id. */
const names = (value: unknown, id: unknown): boolean =>
  Array.isArray(value) ? value.includes(id) : value === id;

// A proposed record's supersession is pending, and a rejected one's never happened.
const TOOK_EFFECT: readonly unknown[] = ['approved', 'superseded', 'revoked'];
const WITHOUT_EFFECT: readonly unknown[] = ['proposed', 'rejected'];

/** CHK-028, for records that share one id space. */
export function checkSupersession(records: EmbeddedRecord[]): Violation[] {
  const byId = new Map(records.map(({ value }) => [value['id'], value]));
  return records.flatMap(({ value, line }) => {
    const { id, status, supersedes, superseded_by: successor } = value;
    const references = [
      ...list(supersedes).map((target) => ({
        target,
        pointer: '/supersedes',
        back: 'superseded_by',
        settled: TOOK_EFFECT.includes(status),
      })),
      { target: successor, pointer: '/superseded_by', back: 'supersedes', settled: true },
    ];
    return references.flatMap(({ target, pointer, back, settled }) => {
      if (typeof target !== 'string') return [];
      const other = byId.get(target);
      if (!other) {
        return [violation('unresolved', pointer, `no record "${target}" in the document`, line)];
      }
      const found: Violation[] = [];
      if (settled && typeof id === 'string' && !names(other[back], id)) {
        found.push(
          violation('not-reciprocal', pointer, `"${target}" does not name "${id}" back`, line),
        );
      }
      if (pointer === '/superseded_by' && WITHOUT_EFFECT.includes(other['status'])) {
        found.push(
          violation('not-in-effect', pointer, `"${target}" is ${String(other['status'])}`, line),
        );
      }
      return found;
    });
  });
}

function checkForce(records: EmbeddedRecord[]): Violation[] {
  return records
    .filter(({ value }) => value['force'] === undefined)
    .map(({ line }) =>
      violation('missing-force', null, 'a baseline record states its force', line),
    );
}

function checkPlace(
  kind: DocumentInput['kind'],
  contract: unknown,
  { scope, relative }: Location,
): Violation[] {
  const found: Violation[] = [];
  if (typeof contract === 'string') {
    // Only ASCII letters change case (INFORMATION-CONTRACTS section 4).
    const expected = `${contract.replace(/[a-z]/g, (letter) => letter.toUpperCase())}.md`;
    if (basename(relative) !== expected) {
      found.push(violation('filename', null, `the file of "${contract}" is named ${expected}`));
    }
  }
  const scopes = kind === 'contract' ? ['repository', 'user'] : ['organization', 'team'];
  if (!scopes.includes(scope) || relative.includes('/')) {
    const where = kind === 'contract' ? 'the repository or user root' : 'a profile directory';
    found.push(violation('placement', null, `a ${kind} sits directly in ${where}`));
  }
  return found;
}

/** A record that is history, being decided against or past its date, copies nothing. */
function isCurrent({ status, expires }: Mapping, date: string): boolean {
  if (status !== 'proposed' && status !== 'approved') return false;
  return !(typeof expires === 'string' && expires < date);
}

function checkCopies(
  { rules }: ParsedDocument,
  records: EmbeddedRecord[],
  { mustItems, mustRules }: Baselines,
  date: string,
): Violation[] {
  const items = new Set([...mustItems].map(itemKey));
  return [
    ...rules
      .filter(({ keyword, text }) => mustRules.has(`${keyword}: ${text}`))
      .map(({ id, line }) =>
        violation('copied-rule', null, `"${id}" repeats an organization rule`, line),
      ),
    ...records.flatMap(({ value, line }) => {
      const source = value['derived_from'];
      const ref = isMapping(source) ? source['ref'] : undefined;
      return typeof ref === 'string' && items.has(itemKey(ref)) && isCurrent(value, date)
        ? [violation('copied-item', '/derived_from/ref', `"${ref}" is a must item`, line)]
        : [];
    }),
  ];
}

/**
 * Whether CHK-030 applies to the document, given baselines to compare with: a contract of the
 * repository, or under no root, that can be read. They are loaded for no other.
 */
export function isCompared({
  kind,
  parsed,
  data,
  location,
}: Pick<DocumentInput, 'kind' | 'parsed' | 'data' | 'location'>): boolean {
  return (
    kind === 'contract' &&
    (location === null || location.scope === 'repository') &&
    parsed.frontMatter !== null &&
    !isIncompatible(taggedVersion(data, kind))
  );
}

/**
 * The document checks this tool implements, one result each, in ascending order. `data`, `yaml`
 * and `schema` are what reading and validating the front matter reported.
 */
export function checkDocument(input: DocumentInput): CheckResult[] {
  const { kind, parsed, yaml, schema, evaluationDate, location, baselines } = input;
  const data = isMapping(input.data) ? input.data : {};
  const version = taggedVersion(data, kind);
  const incompatible = isIncompatible(version);
  const hasFrontMatter = parsed.frontMatter !== null;

  const run = (
    check: string,
    applicable: boolean,
    violations: () => Violation[],
    notChecked?: string[],
  ) =>
    applicable && !incompatible ? result(check, violations(), notChecked) : notApplicable(check);

  // A missing front matter fails CHK-020 even if the caller had nothing to validate.
  const missing =
    hasFrontMatter || yaml.length || schema.length
      ? []
      : [violation('schema', null, 'the document has no front matter')];

  const blocks = parsed.records.map(readRecord);
  const records = blocks.flatMap(({ record }) => (record ? [record] : []));
  const contract = data['contract'];

  return [
    coreVersionCheck('CHK-013', version),
    run('CHK-019', true, () => parsed.grammarViolations),
    syntaxCheck('CHK-020', yaml, [...schema, ...missing], incompatible, [
      ...impossibleDates(data),
      ...duplicates(
        'duplicate-entry',
        entries(data['baselines'], '/baselines').flatMap((entry) => field(entry, 'source')),
      ),
    ]),
    run(
      'CHK-021',
      hasFrontMatter,
      () => [
        ...(typeof contract === 'string' && RESERVED_CONTRACT_TYPES.has(contract)
          ? [violation('reserved-type', '/contract', `"${contract}" is a reserved contract type`)]
          : []),
        ...(location ? checkPlace(kind, contract, location) : []),
      ],
      location ? [] : ['filename', 'placement'],
    ),
    run('CHK-022', hasFrontMatter, () => checkHeadings(input)),
    run('CHK-023', hasFrontMatter, () => parsed.labelViolations),
    run('CHK-024', hasFrontMatter, () => checkItemIds(parsed, records)),
    run('CHK-025', hasFrontMatter, () => blocks.flatMap((b) => b.violations)),
    run('CHK-026', hasFrontMatter, () => checkRecordTopics(records, contract, evaluationDate)),
    run('CHK-027', hasFrontMatter, () =>
      records.flatMap(({ value, line }) => checkOptions(value, line)),
    ),
    run('CHK-028', hasFrontMatter, () => checkSupersession(records)),
    run(
      'CHK-030',
      baselines !== null && isCompared(input),
      () => (baselines ? checkCopies(parsed, records, baselines, evaluationDate) : []),
      ['derived-from-resolution'],
    ),
    run(
      'CHK-032',
      hasFrontMatter && kind === 'baseline' && typeof location?.profile === 'string',
      () =>
        typeof data['profile'] === 'string' && data['profile'] !== location?.profile
          ? [violation('profile', '/profile', `"${data['profile']}" is not the directory name`)]
          : [],
    ),
    run('CHK-034', hasFrontMatter && kind === 'baseline', () => checkForce(records)),
  ];
}
