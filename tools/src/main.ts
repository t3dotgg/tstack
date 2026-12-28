// The arguments, the output and the exit code of `patstack validate` (PS-EXE-011).

import { parseArgs } from 'node:util';
import { loadBaselines, type Baselines } from './baselines.ts';
import { ToolError } from './errors.ts';
import { resolveRoots, type Roots } from './location.ts';
import { loadManifest } from './manifest.ts';
import { CORE_VERSION } from './schemas.ts';
import type { DocumentResult, Kind } from './types.ts';
import { isKind, validateFile, type ValidateOptions } from './validate.ts';

const TOOL = 'patstack validate';
const USAGE =
  'usage: patstack validate <file>... --evaluation-date YYYY-MM-DD ' +
  '[--kind <kind>] [--repo-root <dir>] [--user-root <dir>] [--manifest <file>]';

const DOCUMENT_GAPS = ['CHK-029', 'CHK-031', 'CHK-033'];
const MANIFEST_GAPS = ['CHK-001', 'CHK-003', 'CHK-007', 'CHK-008', 'CHK-010', 'CHK-012', 'CHK-015'];

// What is wrong with one file, so that every such file can be named at once.
const FILE_PROBLEMS = new Set(['usage', 'unknown-kind', 'unsupported-kind', 'manifest-mismatch']);

export interface Outcome {
  exitCode: 0 | 1 | 2;
  output: unknown;
}

interface Arguments {
  files: string[];
  evaluationDate: string;
  kind: Kind | null;
  roots: Roots;
  manifest: string | null;
}

const usage = (message: string): ToolError => new ToolError('usage', `${message}; ${USAGE}`);

// Arithmetic on a date that was given: the clock is never read.
function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(date.getTime()) &&
    date.toISOString().startsWith(value)
  );
}

function parse(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      tokens: true,
      allowPositionals: true,
      options: {
        'evaluation-date': { type: 'string' },
        kind: { type: 'string' },
        'repo-root': { type: 'string' },
        'user-root': { type: 'string' },
        manifest: { type: 'string' },
      },
    });
  } catch (error) {
    throw usage(error instanceof Error ? error.message : String(error));
  }
  // The last value would win in silence, and could turn a failure into a pass.
  const names = parsed.tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []));
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) throw usage(`--${repeated} is given more than once`);
  return parsed;
}

function readArguments(argv: string[]): Arguments {
  const { values, positionals } = parse(argv);
  const [command, ...files] = positionals;
  if (command !== 'validate') {
    throw usage(command === undefined ? 'no command' : `unknown command "${command}"`);
  }
  if (!files.length) throw usage('no files');

  const evaluationDate = values['evaluation-date'];
  if (evaluationDate === undefined) throw usage('--evaluation-date is required');
  if (!isCalendarDate(evaluationDate)) throw usage(`"${evaluationDate}" is not a date`);

  const { kind = null } = values;
  if (kind !== null && !isKind(kind)) {
    throw usage(`"${kind}" is not a kind this tool handles`);
  }
  const roots = { repoRoot: values['repo-root'] ?? null, userRoot: values['user-root'] ?? null };
  return { files, evaluationDate, kind, roots, manifest: values.manifest ?? null };
}

function validateAll(files: string[], options: ValidateOptions): DocumentResult[] {
  const documents: DocumentResult[] = [];
  const problems: ToolError[] = [];
  for (const file of files) {
    try {
      documents.push(validateFile(file, options));
    } catch (error) {
      if (!(error instanceof ToolError) || !FILE_PROBLEMS.has(error.code)) throw error;
      problems.push(error);
    }
  }
  const [first] = problems;
  if (first) throw new ToolError(first.code, problems.map((p) => p.message).join('; '));
  return documents;
}

function notImplemented(documents: DocumentResult[]): string[] {
  const kinds = new Set(documents.map((d) => d.kind));
  const hasDocuments = (['contract', 'baseline', 'decision-record'] as const).some((kind) =>
    kinds.has(kind),
  );
  return [
    ...(kinds.has('skill-manifest') ? MANIFEST_GAPS : []),
    ...(hasDocuments ? DOCUMENT_GAPS : []),
  ].sort();
}

function validate(argv: string[]): Outcome {
  const { files, evaluationDate, kind, roots: given, manifest: named } = readArguments(argv);
  const roots = resolveRoots(given);
  // Wrapped, so that finding none is remembered too.
  let loaded: { found: Baselines | null } | undefined;
  const baselines =
    roots.user === null
      ? null
      : () => (loaded ??= { found: loadBaselines(roots, evaluationDate) }).found;

  const manifest = named === null ? null : loadManifest(named);

  const documents = validateAll(files, { evaluationDate, kind, roots, baselines, manifest });
  const failed = documents.filter((d) => d.checks.some((c) => c.status === 'fail')).length;
  return {
    exitCode: failed ? 1 : 0,
    output: {
      tool: TOOL,
      core: CORE_VERSION,
      evaluation_date: evaluationDate,
      documents,
      not_implemented: notImplemented(documents),
      summary: { documents: documents.length, failed },
    },
  };
}

/** The outcome for anything that stops the tool before it has a result. */
function failure(error: unknown): Outcome {
  const message = error instanceof Error ? error.message : String(error);
  let code = 'internal';
  if (error instanceof ToolError) code = error.code;
  // A file system refusal, such as a directory that may not be listed. Node names the path.
  else if (error instanceof Error && 'syscall' in error) code = 'usage';
  return { exitCode: 2, output: { tool: TOOL, error: { code, message } } };
}

export function main(argv: string[]): Outcome {
  try {
    return validate(argv);
  } catch (error) {
    return failure(error);
  }
}
