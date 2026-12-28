import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';
import type { Kind, Violation } from './types.ts';

const schemasDir = resolve(import.meta.dirname, '../../schemas');

interface SchemaFile {
  $id: string;
  $defs?: Record<
    string,
    {
      allOf?: { not?: { enum?: string[] } }[];
      not?: { pattern?: string };
      properties?: { topic?: { not?: { pattern?: string } } };
    }
  >;
}

const load = (name: string): SchemaFile =>
  JSON.parse(readFileSync(join(schemasDir, `${name}.schema.json`), 'utf8')) as SchemaFile;

const common = load('common');

export const CORE_VERSION: string = common.$id.slice(common.$id.lastIndexOf(':') + 1);

function reservedContractTypes(): ReadonlySet<string> {
  const reserved = common.$defs?.['contract-type']?.allOf?.find((entry) => entry.not?.enum)?.not
    ?.enum;
  if (!reserved?.length) {
    throw new Error('common.schema.json: no reserved values in $defs["contract-type"]');
  }
  return new Set(reserved);
}

export const RESERVED_CONTRACT_TYPES = reservedContractTypes();

function reservedItemPrefix(): RegExp {
  const pattern = common.$defs?.['item-id']?.not?.pattern;
  if (!pattern) {
    throw new Error('common.schema.json: no reserved prefix in $defs["item-id"]');
  }
  return new RegExp(pattern, 'u');
}

/** Matches the item ids no document uses. */
export const RESERVED_ITEM_PREFIX = reservedItemPrefix();

function reservedTopicPrefix(): RegExp {
  const { $defs } = load('skill-manifest');
  const pattern = $defs?.['topic-declaration']?.properties?.topic?.not?.pattern;
  if (!pattern) {
    throw new Error('skill-manifest.schema.json: no reserved topic prefixes');
  }
  return new RegExp(pattern, 'u');
}

/** Matches the topics no manifest declares. */
export const RESERVED_TOPIC_PREFIX = reservedTopicPrefix();

// `verbose` puts the failing part of the schema on each error.
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, verbose: true });
ajv.addSchema([
  common,
  ...['baseline', 'contract', 'decision-record', 'run-report', 'skill-manifest'].map(load),
]);

function compiled(kind: Kind): ValidateFunction {
  const validate = ajv.getSchema(`urn:patstack:schema:${kind}:${CORE_VERSION}`);
  if (!validate) throw new Error(`no schema for ${kind} ${CORE_VERSION}`);
  return validate;
}

const validators: Record<Kind, ValidateFunction> = {
  'skill-manifest': compiled('skill-manifest'),
  contract: compiled('contract'),
  baseline: compiled('baseline'),
  'decision-record': compiled('decision-record'),
  'run-report': compiled('run-report'),
};

/** Whether a value has the form that a name of `common.schema.json` stands for. */
export function hasForm(name: string, value: unknown): boolean {
  const validate = ajv.getSchema(`${common.$id}#/$defs/${name}`);
  if (!validate) throw new Error(`common.schema.json: no $defs[${JSON.stringify(name)}]`);
  return validate(value) === true;
}

export const escapeSegment = (key: string): string =>
  key.replaceAll('~', '~0').replaceAll('/', '~1');

/** What is wrong with the value, where the library's own words would not say. */
function explain({ keyword, params, message, schema, schemaPath }: ErrorObject): string {
  if (keyword === 'enum') {
    const allowed = params['allowedValues'] as unknown[];
    return `must be one of ${allowed.map((value) => JSON.stringify(value)).join(', ')}`;
  }
  if (keyword === 'not') {
    return `must not match ${JSON.stringify(schema)} (schema ${schemaPath})`;
  }
  return message ?? `fails ${keyword}`;
}

function toViolation(error: ErrorObject): Violation {
  const { keyword, instancePath, params } = error;
  const unknownKey = keyword === 'additionalProperties';
  const pointer = unknownKey
    ? `${instancePath}/${escapeSegment(String(params['additionalProperty']))}`
    : instancePath;
  return {
    assertion: unknownKey ? 'unknown-key' : 'schema',
    message: unknownKey
      ? `unknown key ${pointer}`
      : `${pointer || 'the document'} ${explain(error)}`,
    line: null,
    pointer,
  };
}

/** YAML numbers that JSON does not have. The library accepts them where any value is allowed. */
function notJson(value: unknown, pointer: string): Violation[] {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    const message = `${pointer || 'the document'} is ${String(value)}, which is not a JSON value`;
    return [{ assertion: 'schema', message, line: null, pointer }];
  }
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    notJson(item, `${pointer}/${escapeSegment(key)}`),
  );
}

/** Validates parsed data against the core schema of its kind. An empty result means valid. */
export function validateSchema(kind: Kind, data: unknown): Violation[] {
  const validate = validators[kind];
  validate(data);
  // An "if" error only says that a branch failed; the errors of the branch say how.
  const errors = (validate.errors ?? []).filter((error) => error.keyword !== 'if');
  return [...errors.map(toViolation), ...notJson(data, '')];
}

/** The `patstack: <kind>/<MAJOR.MINOR>` tag as written, or `null`. The kind may be unsupported. */
export function readTag(data: unknown): { kind: string; version: string } | null {
  if (typeof data !== 'object' || data === null || !('patstack' in data)) return null;
  if (typeof data.patstack !== 'string') return null;
  const [, kind, version] = /^([^/]+)\/(\d+\.\d+)$/.exec(data.patstack) ?? [];
  return kind && version ? { kind, version } : null;
}
