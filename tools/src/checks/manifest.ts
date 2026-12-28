// Static checks of a skill manifest on its own (core/CONFORMANCE.md section 2.2).

import { CORE_VERSION, escapeSegment, readTag, RESERVED_TOPIC_PREFIX } from '../schemas.ts';
import type { CheckResult, Violation } from '../types.ts';
import { notApplicable, result } from './result.ts';

type Mapping = Record<string, unknown>;

interface Entry {
  value: Mapping;
  pointer: string;
}

interface Text {
  value: string;
  pointer: string;
}

const isMapping = (value: unknown): value is Mapping =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The mappings in a list, each with its pointer. Anything else is the schema's problem. */
const entries = (value: unknown, pointer: string): Entry[] =>
  list(value).flatMap((item, index) =>
    isMapping(item) ? [{ value: item, pointer: `${pointer}/${String(index)}` }] : [],
  );

const text = (value: unknown, pointer: string): Text[] =>
  typeof value === 'string' ? [{ value, pointer }] : [];

const field = ({ value, pointer }: Entry, key: string): Text[] =>
  text(value[key], `${pointer}/${key}`);

const violation = (assertion: string, pointer: string, message: string): Violation => ({
  assertion,
  message: `${pointer}: ${message}`,
  line: null,
  pointer,
});

/** A violation for each string that an earlier one already holds. */
function duplicates(assertion: string, strings: Text[]): Violation[] {
  const seen = new Set<string>();
  return strings.flatMap(({ value, pointer }) => {
    if (!seen.has(value)) {
      seen.add(value);
      return [];
    }
    return [violation(assertion, pointer, `"${value}" is already used`)];
  });
}

/** Every string of the manifest that names a file, as written. */
function paths(manifest: Mapping): Text[] {
  const lifecycle = isMapping(manifest['lifecycle']) ? manifest['lifecycle'] : {};
  return [
    ...entries(manifest['contracts'], '/contracts').flatMap((c) => field(c, 'template')),
    ...Object.entries(lifecycle).flatMap(([stage, value]) =>
      isMapping(value) ? text(value['steps'], `/lifecycle/${escapeSegment(stage)}/steps`) : [],
    ),
    ...list(manifest['reference_standards']).flatMap((value, index) =>
      text(value, `/reference_standards/${String(index)}`),
    ),
    ...entries(manifest['tools'], '/tools').flatMap((t) => field(t, 'path')),
  ];
}

function checkPaths(manifest: Mapping): Violation[] {
  return paths(manifest).flatMap(({ value, pointer }) => {
    // Only a `steps` path has a fragment; elsewhere "#" is part of the path.
    const path = pointer.startsWith('/lifecycle/') ? (value.split('#', 1)[0] ?? '') : value;
    return path.startsWith('/') || path.split('/').includes('..')
      ? [violation('path-segment', pointer, `"${value}" must stay inside the package`)]
      : [];
  });
}

function checkRepoReferences(manifest: Mapping): Violation[] {
  return paths(manifest)
    .filter(({ value }) => value.startsWith('repo:'))
    .map(({ value, pointer }) =>
      violation('repo-reference', pointer, `"${value}" points into the repository`),
    );
}

function checkPrimary(manifest: Mapping): Violation[] {
  const primaries = entries(manifest['contracts'], '/contracts').filter(
    (c) => c.value['role'] === 'primary',
  );
  return [
    ...primaries
      .slice(1)
      .map((c) => violation('one-primary', `${c.pointer}/role`, 'a second primary contract')),
    ...primaries
      .filter((c) => c.value['template'] === undefined)
      .map((c) => violation('primary-template', c.pointer, 'a primary contract needs a template')),
  ];
}

/** The contract type a topic or family belongs to: what precedes its first dot. */
const prefixOf = (topic: string): string => topic.replace(/\..*$/s, '');

/** The declaration that covers a topic: its own, or else its family's. */
function declarationOf(manifest: Mapping, topic: string): Mapping | undefined {
  const declared = entries(manifest['topics'], '/topics');
  const named = (name: string) => declared.find((d) => d.value['topic'] === name)?.value;
  return named(topic) ?? named(`${prefixOf(topic)}.*`);
}

function checkVerification(manifest: Mapping): Violation[] {
  const checks = entries(manifest['verification'], '/verification');
  const tools = new Set(entries(manifest['tools'], '/tools').map((t) => t.value['id']));
  return [
    ...duplicates(
      'duplicate-id',
      checks.flatMap((c) => field(c, 'id')),
    ),
    ...checks
      .flatMap((c) => field(c, 'tool'))
      .filter(({ value }) => !tools.has(value))
      .map(({ value, pointer }) =>
        violation('undeclared-tool', pointer, `no tool "${value}" is declared`),
      ),
    ...checks
      .flatMap((c) => field(c, 'command_topic'))
      .flatMap(({ value, pointer }) => {
        const declaration = declarationOf(manifest, value);
        if (!declaration) {
          return [violation('undeclared-topic', pointer, `no topic "${value}" is declared`)];
        }
        const { topic, kind } = declaration;
        // A family is never of kind `command`, whatever it says (PS-PKG-013).
        const isCommand = topic === value && (kind === 'command' || typeof kind !== 'string');
        return isCommand
          ? []
          : [violation('command-topic-kind', pointer, `"${value}" is not of kind command`)];
      }),
  ];
}

function checkDeclaration(entry: Entry, contractTypes: ReadonlySet<unknown>): Violation[] {
  const { value, pointer } = entry;
  const { topic, kind, options } = value;
  const found: Violation[] = [];
  const isFamily = typeof topic === 'string' && topic.endsWith('.*');

  if (typeof topic === 'string') {
    const prefix = prefixOf(topic);
    if (RESERVED_TOPIC_PREFIX.test(topic)) {
      found.push(violation('reserved-prefix', `${pointer}/topic`, `"${topic}" is never declared`));
    } else if (!contractTypes.has(prefix)) {
      found.push(
        violation(
          'topic-prefix',
          `${pointer}/topic`,
          `"${prefix}" is not a declared contract type`,
        ),
      );
    }
  }
  if (isFamily && typeof kind === 'string' && kind !== 'choice' && kind !== 'information') {
    found.push(violation('family-kind', `${pointer}/kind`, `a family cannot be of kind ${kind}`));
  }
  if (options !== undefined) {
    if (isFamily) {
      found.push(violation('family-options', `${pointer}/options`, 'a family has no options'));
    } else if (typeof kind === 'string' && kind !== 'choice') {
      found.push(
        violation('options-kind', `${pointer}/options`, 'only choice topics have options'),
      );
    }
  }
  const ids = entries(options, `${pointer}/options`).flatMap((o) => field(o, 'id'));
  return [...found, ...duplicates('duplicate-option', ids)];
}

function checkTopics(manifest: Mapping): Violation[] {
  const declared = entries(manifest['topics'], '/topics');
  const contractTypes = new Set(
    entries(manifest['contracts'], '/contracts').map((c) => c.value['contract']),
  );
  return [
    ...duplicates(
      'duplicate-topic',
      declared.flatMap((d) => field(d, 'topic')),
    ),
    ...declared.flatMap((d) => checkDeclaration(d, contractTypes)),
    ...entries(manifest['verification'], '/verification')
      .flatMap((c) => field(c, 'command_topic'))
      .filter(({ value }) => !declarationOf(manifest, value))
      .map(({ value, pointer }) =>
        violation('undeclared-topic', pointer, `no topic or family declares "${value}"`),
      ),
  ];
}

/**
 * The manifest checks this tool implements, one result each, in ascending order. `yaml` and
 * `schema` are what reading and validating the manifest reported.
 */
export function checkManifest(
  data: unknown,
  yaml: Violation[],
  schema: Violation[],
): CheckResult[] {
  const manifest = isMapping(data) ? data : {};
  const tag = readTag(data);
  const version = tag?.kind === 'skill-manifest' ? tag.version : null;
  // While the major version is 0, every other minor is incompatible (PS-PKG-008).
  const incompatible = version !== null && version !== CORE_VERSION;

  const coreVersion =
    version === null
      ? notApplicable('CHK-004')
      : result(
          'CHK-004',
          incompatible
            ? [violation('core-version', '/patstack', `core ${version} is not ${CORE_VERSION}`)]
            : [],
          ['carried-core-block'],
        );

  const run = (check: string, violations: () => Violation[], notChecked?: string[]) =>
    incompatible ? notApplicable(check) : result(check, violations(), notChecked);

  // YAML is read before the version is known (KNOWLEDGE-RESOLUTION section 7.1), so its
  // violations stand under any version; the schema's do not.
  const syntax =
    incompatible && !yaml.length
      ? notApplicable('CHK-002')
      : result(
          'CHK-002',
          [...yaml, ...(incompatible ? [] : schema)].map((v) => ({ ...v, assertion: 'schema' })),
        );

  return [
    syntax,
    coreVersion,
    run('CHK-005', () => checkPaths(manifest), ['path-exists', 'steps-anchor']),
    run('CHK-006', () => checkPrimary(manifest)),
    run('CHK-009', () => checkVerification(manifest)),
    run('CHK-011', () => schema.filter((v) => v.assertion === 'unknown-key')),
    run('CHK-014', () => checkTopics(manifest), ['template-records']),
    run('CHK-016', () => checkRepoReferences(manifest), ['steps-sections']),
  ];
}
