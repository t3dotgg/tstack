import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';
import { ToolError } from '../src/errors.ts';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh temporary directory holding the given files, removed after the test. */
export function tree(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'patstack-'));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

/** A symbolic link at `path` under `root`, with the directories above it. */
export function link(target: string, root: string, path: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(target, join(root, path));
}

export function toolError(run: () => unknown): ToolError {
  try {
    run();
  } catch (error) {
    if (error instanceof ToolError) return error;
    throw error;
  }
  throw new Error('no ToolError was thrown');
}

export const document = (front: string[], rules = '', decisions = ''): string =>
  ['---', ...front, '---', '## Applicability', '## Rules', rules, '## Decisions', decisions].join(
    '\n',
  );

export const contract = (rules = '', decisions = ''): string =>
  document(['patstack: contract/0.1', 'contract: review', 'status: proposed'], rules, decisions);

export const baseline = (profile: string, rules = '', decisions = ''): string =>
  document(
    ['patstack: baseline/0.1', 'contract: review', `profile: ${profile}`, 'version: 1.0.0'],
    rules,
    decisions,
  );

export const record = (id: string, fields: string[]): string =>
  [
    '```patstack-decision',
    `id: ${id}`,
    'kind: choice',
    'origin: authored',
    'topic: review.style',
    'statement: s',
    'value: v',
    'approved_by: Jane Doe',
    'approved_on: "2026-11-20"',
    ...fields,
    '```',
    '',
  ].join('\n');
