import { spawn as spawnProcess, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixturesDir } from './expectations.ts';
import { baseline, contract, tree } from './tree.ts';

const toolsDir = resolve(import.meta.dirname, '..');
const repoDir = resolve(toolsDir, '..');
const cli = join(toolsDir, 'src/cli.ts');

const DATE = ['--evaluation-date', '2026-12-28'];
const VALID = join(fixturesDir, 'valid/contract/001-approved-review.md');
const INVALID = join(fixturesDir, 'invalid/contract/009-bad-rule-line.md');
const NO_TAG = join(fixturesDir, 'invalid/contract/001-no-front-matter.md');
const RUN_REPORT = join(fixturesDir, 'valid/run-report/001-contract-execution-no-questions.json');
const MANIFEST = join(fixturesDir, 'valid/skill-manifest/002-code-review.yaml');

interface Output {
  tool: string;
  core?: string;
  evaluation_date?: string;
  documents?: {
    path: string;
    source: string | null;
    kind: string;
    schema_valid: boolean | null;
    checks: {
      check: string;
      status: string;
      violations: { assertion: string; message: string; line: number | null }[];
      not_checked: string[];
    }[];
  }[];
  not_implemented?: string[];
  summary?: { documents: number; failed: number };
  error?: { code: string; message: string };
}

function spawn(args: string[], cwd = toolsDir, script = cli) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
  });
  expect(stderr).toBe('');
  return { status, stdout, output: JSON.parse(stdout) as Output };
}

const validate = (...args: string[]) => spawn(['validate', ...args]);

const failing = (output: Output, index = 0): string[] =>
  (output.documents?.[index]?.checks ?? []).filter((c) => c.status === 'fail').map((c) => c.check);

const result = (output: Output, check: string) =>
  output.documents?.[0]?.checks.find((c) => c.check === check);

const DOCUMENT_GAPS = ['CHK-029', 'CHK-031', 'CHK-033'];
const MANIFEST_GAPS = ['001', '003', '007', '008', '010', '012', '015'].map((n) => `CHK-${n}`);

describe('patstack validate', () => {
  it('exits 0 for a valid contract', () => {
    const { status, stdout, output } = validate(VALID, ...DATE);
    expect(status).toBe(0);
    expect(output).toMatchObject({
      tool: 'patstack validate',
      core: '0.1',
      evaluation_date: '2026-12-28',
      documents: [{ path: VALID, source: null, kind: 'contract', schema_valid: true }],
      not_implemented: DOCUMENT_GAPS,
      summary: { documents: 1, failed: 0 },
    });
    expect(stdout).toBe(`${JSON.stringify(output, null, 2)}\n`);
  });

  it('exits 1 with the documents in argument order', () => {
    const { status, output } = validate(INVALID, VALID, ...DATE);
    expect(status).toBe(1);
    expect(output.documents?.map((d) => d.path)).toEqual([INVALID, VALID]);
    expect(output.summary).toEqual({ documents: 2, failed: 1 });
  });

  it('names what is not implemented for the kinds it checked', () => {
    expect(validate(MANIFEST, ...DATE).output.not_implemented).toEqual(MANIFEST_GAPS);
    expect(validate(MANIFEST, VALID, ...DATE).output.not_implemented).toEqual(
      [...MANIFEST_GAPS, ...DOCUMENT_GAPS].sort(),
    );
  });

  it('gives the place of a file under a root', () => {
    const repo = tree({ 'REVIEW.md': contract() });
    const { output } = validate(join(repo, 'REVIEW.md'), '--repo-root', repo, ...DATE);
    expect(output.documents?.[0]?.source).toBe('repo:REVIEW.md');
  });

  it.each([
    ['no evaluation date', [VALID]],
    ['a date that does not exist', [VALID, '--evaluation-date', '2026-02-30']],
    ['a month that does not exist', [VALID, '--evaluation-date', '2026-13-01']],
    ['a word for a date', [VALID, '--evaluation-date', 'today']],
    ['a date without a value', [VALID, '--evaluation-date']],
    ['an unknown option', [VALID, ...DATE, '--fix']],
    ['an unknown kind', [VALID, ...DATE, '--kind', 'skill']],
    ['no files', DATE],
  ])('exits 2 for %s', (_, args) => {
    const { status, output } = validate(...args);
    expect(status).toBe(2);
    expect(output).toEqual({
      tool: 'patstack validate',
      error: { code: 'usage', message: expect.any(String) as string },
    });
  });

  it.each(['--evaluation-date', '--kind', '--repo-root', '--user-root', '--manifest'])(
    'refuses %s given twice, and names it',
    (option) => {
      const value = { '--evaluation-date': '2026-12-28', '--kind': 'contract' }[option] ?? tree();
      const base = option === '--evaluation-date' ? [] : DATE;
      const { status, output } = validate(VALID, ...base, option, value, `${option}=${value}`);
      expect(status).toBe(2);
      expect(output.error?.code).toBe('usage');
      expect(output.error?.message).toContain(`${option} is given more than once`);
    },
  );

  it('exits 2 without a word when its output is closed', async () => {
    const child = spawnProcess(process.execPath, [cli, 'validate', INVALID, ...DATE]);
    child.stdout.destroy();
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const status = await new Promise((done) => child.on('close', done));
    expect({ status, stderr }).toEqual({ status: 2, stderr: '' });
  });

  it('accepts 29 February of a leap year only', () => {
    expect(validate(VALID, '--evaluation-date', '2028-02-29').status).toBe(0);
    expect(validate(VALID, '--evaluation-date', '2027-02-29').status).toBe(2);
  });

  it.each([[[]], [['check', VALID, ...DATE]]])('shows the usage line for %j', (args) => {
    const { status, output } = spawn(args);
    expect(status).toBe(2);
    expect(output.error?.code).toBe('usage');
    expect(output.error?.message).toContain('patstack validate <file>...');
  });

  it.each([
    ['a directory', fixturesDir],
    ['a missing file', join(fixturesDir, 'missing.md')],
  ])('names %s', (_, path) => {
    const { status, output } = validate(VALID, path, ...DATE);
    expect(status).toBe(2);
    expect(output.error?.code).toBe('usage');
    expect(output.error?.message).toContain(path);
    expect(output.documents).toBeUndefined();
  });

  it('refuses a file that does not say what it is, never skipping it', () => {
    const readme = join(repoDir, 'README.md');
    const { status, output } = validate(readme, VALID, ...DATE);
    expect(status).toBe(2);
    expect(output.error?.code).toBe('unknown-kind');
    expect(output.error?.message).toContain('README.md');
    expect(output.documents).toBeUndefined();
  });

  it('takes --kind for such a file', () => {
    expect(validate(NO_TAG, ...DATE)).toMatchObject({
      status: 2,
      output: { error: { code: 'unknown-kind' } },
    });
    expect(validate(NO_TAG, ...DATE, '--kind', 'contract').status).toBe(1);
  });

  it('says that it does not handle another kind', () => {
    const dir = tree({ 'x.yaml': 'patstack: scenario/0.1\n' });
    const { status, output } = validate(join(dir, 'x.yaml'), ...DATE);
    expect(status).toBe(2);
    expect(output.error?.code).toBe('unsupported-kind');
    expect(output.error?.message).toContain('"scenario"');
  });

  it('names every file it cannot take', () => {
    const missing = join(fixturesDir, 'missing.md');
    const other = join(tree({ 'x.yaml': 'patstack: scenario/0.1\n' }), 'x.yaml');
    const { output } = validate(NO_TAG, VALID, other, missing, ...DATE);
    for (const path of [NO_TAG, other, missing]) {
      expect(output.error?.message).toContain(path);
    }
  });

  it('lets --kind overrule the tag', () => {
    const { status, output } = validate(VALID, ...DATE, '--kind', 'baseline');
    expect(status).toBe(1);
    expect(output.documents?.[0]).toMatchObject({ kind: 'baseline', schema_valid: false });
    expect(failing(output)).toContain('CHK-020');
    const chk020 = output.documents?.[0]?.checks.find((c) => c.check === 'CHK-020');
    expect(chk020?.violations.map((v) => v.assertion)).toContain('schema');
  });

  it.each([
    ['contract', 'REVIEW.md', 'CHK-020'],
    ['skill-manifest', 'patstack.yaml', 'CHK-002'],
    ['decision-record', 'record.yaml', 'CHK-025'],
    ['decision-record', 'record.md', 'CHK-025'],
  ])('reports bytes that are not UTF-8 in a %s named %s', (kind, name, check) => {
    const dir = tree();
    const path = join(dir, name);
    // Latin-1 writes the one byte 0xFF, which no UTF-8 text holds.
    writeFileSync(path, '\u00ff', 'latin1');
    const { status, output } = validate(path, '--kind', kind, ...DATE);
    expect(status).toBe(1);
    expect(output.documents?.[0]?.schema_valid).toBe(false);
    expect(failing(output)).toContain(check);
  });

  it.each([
    ['null without YAML violations', 'patstack: skill-manifest/0.2\n', null],
    ['false with one', 'patstack: skill-manifest/0.2\nx-a: &a 1\n', false],
  ])('gives a schema_valid of %s for another core version', (_, text, expected) => {
    const dir = tree({ 'patstack.yaml': text });
    const { output } = validate(join(dir, 'patstack.yaml'), ...DATE);
    expect(output.documents?.[0]?.schema_valid).toBe(expected);
  });

  it.each(['.MD', '.markdown', '.Markdown'])(
    'reads a record named *%s by its front matter',
    (ext) => {
      const source = readFileSync(join(repoDir, 'docs/adr/0001-licence.md'), 'utf8');
      const dir = tree({ [`record${ext}`]: source });
      const { status, output } = validate(join(dir, `record${ext}`), ...DATE);
      expect(status).toBe(0);
      expect(output.documents?.[0]?.kind).toBe('decision-record');
    },
  );

  it('shows what is wrong with a broken baseline, and compares nothing with it', () => {
    const user = tree({
      'profiles/organization/acme/REVIEW.md': baseline('acme', '- [SEC-1] MUST: x'),
    });
    const broken = join(user, 'profiles/organization/acme/REVIEW.md');
    const own = validate(broken, '--user-root', user, ...DATE);
    expect(own.status).toBe(1);
    expect(own.output.documents?.[0]?.source).toBe('org/acme:REVIEW.md');
    expect(failing(own.output)).toEqual(['CHK-023']);

    const repo = tree({ 'REVIEW.md': contract() });
    const other = validate(join(repo, 'REVIEW.md'), '--user-root', user, ...DATE);
    expect(other.status).toBe(2);
    expect(other.output.error?.code).toBe('invalid-baseline');
    expect(other.output.error?.message).toContain('CHK-023');
  });

  it('validates a broken baseline that is tagged a contract', () => {
    const user = tree({ 'profiles/organization/acme/REVIEW.md': contract('- [SEC-1] MUST: x') });
    const broken = join(user, 'profiles/organization/acme/REVIEW.md');
    const { status, output } = validate(broken, '--user-root', user, ...DATE);
    expect(status).toBe(1);
    expect(failing(output)).toEqual(['CHK-021', 'CHK-023']);
  });

  // Permissions do not bind the superuser.
  it.skipIf(process.getuid?.() === 0)('names a directory that cannot be listed', () => {
    const user = tree({ 'profiles/organization/acme/REVIEW.md': '' });
    const level = join(user, 'profiles/organization');
    chmodSync(level, 0o000);
    try {
      const { status, output } = validate(VALID, '--user-root', user, ...DATE);
      expect(status).toBe(2);
      expect(output.error?.code).toBe('usage');
      expect(output.error?.message).toContain('profiles/organization');
    } finally {
      chmodSync(level, 0o700);
    }
  });

  const COPIED = join(fixturesDir, 'invalid/contract/010-copied-mandatory.md');

  it('fails a copied mandatory rule against its context', () => {
    const user = join(fixturesDir, 'context/org-acme-eng/user');
    const { status, output } = validate(COPIED, '--user-root', user, ...DATE);
    expect(status).toBe(1);
    expect(failing(output)).toEqual(['CHK-030']);
  });

  it('does not pass a comparison with no organization baseline', () => {
    const { status, output } = validate(COPIED, '--user-root', tree(), ...DATE);
    expect(status).toBe(0);
    const found = output.documents?.[0]?.checks.find((c) => c.check === 'CHK-030');
    expect(found?.status).toBe('not-applicable');
  });

  it('stops at a baseline outside every profile directory', () => {
    const user = tree({ 'profiles/organization/REVIEW.md': baseline('acme') });
    const { status, output } = validate(COPIED, '--user-root', user, ...DATE);
    expect(status).toBe(2);
    expect(output.error?.code).toBe('invalid-baseline');
    expect(output.error?.message).toContain('user:profiles/organization/REVIEW.md');
  });

  it('gives the same output from another working directory', () => {
    const args = ['validate', VALID, INVALID, ...DATE];
    expect(spawn(args, '/').stdout).toBe(spawn(args).stdout);
  });

  it('gives byte-identical output for the same command', () => {
    expect(validate(INVALID, ...DATE).stdout).toBe(validate(INVALID, ...DATE).stdout);
  });

  it('exits 2 with code internal when the tool itself fails', () => {
    // A copy with no schemas beside it cannot load them.
    const dir = tree();
    cpSync(join(toolsDir, 'src'), join(dir, 'tools/src'), { recursive: true });
    const { status, output } = spawn(
      ['validate', VALID, ...DATE],
      dir,
      join(dir, 'tools/src/cli.ts'),
    );
    expect(status).toBe(2);
    expect(output.error?.code).toBe('internal');
  });

  it('is executable', () => {
    expect(readFileSync(cli, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(statSync(cli).mode & 0o111).not.toBe(0);
  });
});

describe('patstack validate, for a run report', () => {
  const REFUSED = join(fixturesDir, 'invalid/run-report/006-asked-resolved-topic.json');
  const report = readFileSync(RUN_REPORT, 'utf8');
  const written = (text: string, name = 'report.json') => join(tree({ [name]: text }), name);

  it('exits 0 for a valid one', () => {
    const { status, output } = validate(RUN_REPORT, '--manifest', MANIFEST, ...DATE);
    expect(status).toBe(0);
    expect(output.documents?.[0]).toMatchObject({ kind: 'run-report', schema_valid: true });
    expect(output.documents?.[0]?.checks).toHaveLength(14);
    expect(output.not_implemented).toEqual([]);
    expect(result(output, 'CHK-041')?.not_checked).toEqual([]);
  });

  it('exits 1 for one that contradicts itself', () => {
    const { status, output } = validate(REFUSED, '--manifest', MANIFEST, ...DATE);
    expect(status).toBe(1);
    expect(failing(output)).toEqual(['CHK-042']);
  });

  it('exits 1 for one of another core version, which it cannot judge', () => {
    const other = written(report.replace('run-report/0.1', 'run-report/0.2'));
    const { status, output } = validate(other, '--manifest', MANIFEST, ...DATE);
    expect(status).toBe(1);
    expect(output.documents?.[0]?.schema_valid).toBeNull();
    expect(failing(output)).toEqual(['CHK-053']);
  });

  it('says what it cannot check without a manifest', () => {
    const { status, output } = validate(RUN_REPORT, ...DATE, '--kind', 'run-report');
    expect(status).toBe(0);
    const gaps = ['CHK-041', 'CHK-047', 'CHK-048'].map((id) => result(output, id)?.not_checked);
    expect(gaps).toEqual([['mode-table'], ['declared-checks'], ['declared-effects']]);
  });

  it.each([
    ['a trailing comma', report.replace(/\}\s*$/, ',}'), report.trimEnd().split('\n').length],
    ['a key without quotes', report.replace('"mode"', 'mode'), 11],
    ['a comment', report.replace('{', '{ # x'), 1],
    ['a key given twice', report.replace('"mode"', '"interactive": false, "mode"'), 11],
  ])('reports %s, which YAML would accept or hide, with its line', (_, text, line) => {
    const { status, output } = validate(written(text), '--manifest', MANIFEST, ...DATE);
    expect(status).toBe(1);
    expect(output.documents?.[0]).toMatchObject({ kind: 'run-report', schema_valid: false });
    const [first] = result(output, 'CHK-053')?.violations ?? [];
    expect(first).toMatchObject({ assertion: 'schema', line });
  });

  it('reports a file that is not JSON at all', () => {
    const { status, output } = validate(written(''), '--kind', 'run-report', ...DATE);
    expect(status).toBe(1);
    expect(failing(output)).toEqual(['CHK-053']);
  });

  it('refuses a manifest that cannot be read', () => {
    const missing = join(fixturesDir, 'missing.yaml');
    const { status, output } = validate(RUN_REPORT, '--manifest', missing, ...DATE);
    expect(status).toBe(2);
    expect(output.error?.code).toBe('usage');
    expect(output.error?.message).toContain(missing);
  });

  it('refuses an invalid manifest, and says which checks it fails', () => {
    const invalid = join(fixturesDir, 'invalid/skill-manifest/003-patstack-tag-number.yaml');
    const { status, output } = validate(RUN_REPORT, '--manifest', invalid, ...DATE);
    expect(status).toBe(2);
    expect(output.error?.code).toBe('invalid-manifest');
    expect(output.error?.message).toContain('CHK-002');
  });

  it('refuses the manifest of another skill or version, naming every report', () => {
    const skill = written(report.replace('"id": "code-review"', '"id": "code-audit"'));
    const version = written(report.replace('"version": "0.1.0"', '"version": "0.2.0"'));
    const { status, output } = validate(
      skill,
      version,
      RUN_REPORT,
      '--manifest',
      MANIFEST,
      ...DATE,
    );
    expect(status).toBe(2);
    expect(output.error?.code).toBe('manifest-mismatch');
    for (const part of [skill, 'code-audit', version, '0.2.0']) {
      expect(output.error?.message).toContain(part);
    }
    expect(output.error?.message).not.toContain(RUN_REPORT);
  });

  it('checks a report that does not name its skill', () => {
    const unnamed = written(report.replace('"skill"', '"x-skill"'));
    const { status, output } = validate(unnamed, '--manifest', MANIFEST, ...DATE);
    expect(status).toBe(1);
    expect(failing(output)).toEqual(['CHK-053']);
  });
});
