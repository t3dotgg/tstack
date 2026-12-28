# Document Validator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `patstack validate`, which runs core 0.1's static checks on manifests, contracts, baselines and decision records.

**Architecture:** One private TypeScript package in `tools/`: parsers (`yaml.ts`, `grammar.ts`), schema validation (`schemas.ts`), one check module per subject, and a thin command. Every check returns a `CheckResult`; the fixtures in `schemas/fixtures/EXPECTATIONS.json` are the acceptance test.

**Tech Stack:** Node 26 (runs TypeScript directly), pnpm, Ajv (2020-12 class), `yaml`, Vitest, ESLint, Prettier.

**Spec:** [design](../specs/2026-12-28-document-validator-design.md). The authority for each check is [CONFORMANCE section 2](../../../core/CONFORMANCE.md) and, for the grammar, [INFORMATION-CONTRACTS section 2](../../../core/INFORMATION-CONTRACTS.md). Read both before Task 3.

## Global Constraints

- Node `>=26`; relative imports end in `.ts`; only erasable TypeScript syntax (no enums, namespaces or parameter properties).
- Exact versions, no ranges: `ajv` 8.21.0, `yaml` 2.9.1; dev `typescript` 6.0.3, `typescript-eslint` 8.77.0, `eslint` 10.17.0, `@eslint/js` 10.0.1, `prettier` 3.10.3, `vitest` 5.1.2, `@types/node` 26.6.12; `packageManager` `pnpm@11.25.0`.
- Run pnpm from inside `tools/`. From the repository root, Corepack picks a pnpm that does not start on this machine.
- Tools emit JSON, exit `0`, `1` or `2`, take the evaluation date as an input, and never read the clock or the network (PS-EXE-011).
- The files in `schemas/` are the only source of enumerations and patterns. Do not copy one into code; read reserved contract types from `common.schema.json`.
- Do not change any fixture or `EXPECTATIONS.json`. If a fixture and the code disagree, the code is wrong until the core text proves otherwise.
- Checks never throw on malformed data. A value of the wrong type is the schema's problem; other checks skip it.
- Commit messages end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. A schema-invalid document whose fields have the wrong type (`topics: none`, `supersedes: 5`): reported as violations, never a crash. Task 4, Task 5.
2. A `patstack-decision` block that is empty, a list or broken YAML: CHK-025 fails at the block's line and the other records are still checked. Task 5.
3. A file that is not a Pat Stack document, such as `README.md` caught by a shell glob: exit 2 naming the file, not a silent pass. Task 7.
4. A root reached through a symbolic link (`/tmp` on macOS): the file is still found inside it. Task 6.
5. The command run from another directory: schemas still load. Task 7.

## Shared types

Created in Task 1 as `tools/src/types.ts`; every task uses them.

```ts
export type Kind = 'skill-manifest' | 'contract' | 'baseline' | 'decision-record';
export interface Violation {
  assertion: string; // 'schema' means "already reported by schema_valid"
  message: string;
  line: number | null; // 1-based line in the file
  pointer: string | null; // JSON Pointer into the data
}
export interface CheckResult {
  check: string;
  status: 'pass' | 'fail' | 'not-applicable';
  violations: Violation[];
  not_checked: string[];
}
export interface DocumentResult {
  path: string;
  source: string | null;
  kind: Kind;
  schema_valid: boolean | null;
  checks: CheckResult[];
}
```

---

### Task 1: Package and YAML subset reader

**Files:**
- Create: `tools/package.json`, `tools/tsconfig.json`, `tools/eslint.config.js`, `tools/.gitignore` (`node_modules/`), `tools/.prettierrc.json` (`{"singleQuote": true, "printWidth": 100}`), `tools/.prettierignore` (`pnpm-lock.yaml`), `tools/pnpm-lock.yaml`
- Create: `tools/src/types.ts`, `tools/src/yaml.ts`
- Test: `tools/test/yaml.test.ts`

**Interfaces:**
- Produces: `readYaml(text: string, firstLine?: number): YamlResult` with `interface YamlResult { data: unknown; violations: Violation[] }`. `firstLine` (default 1) is the file line of the text's first line. `data` is the best available reading even when there are violations, or `null`; it lets the caller find the schema tag of a broken document.

- [ ] **Step 1: Create the package files**

`package.json`: name `@patstack/tools`, version `0.1.0`, `private`, `type: module`, `license` as in the root `LICENSE`, `bin.patstack: ./src/cli.ts`, the versions above, and these scripts: `typecheck` = `tsc --noEmit`, `lint` = `eslint .`, `format:check` = `prettier --check .`, `test` = `vitest run`, `verify` = `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test`.

`tsconfig.json` compiler options (tested with these versions):

```json
{
  "compilerOptions": {
    "target": "ES2024", "lib": ["ES2024"], "types": ["node"],
    "module": "NodeNext", "moduleResolution": "NodeNext",
    "strict": true, "noUncheckedIndexedAccess": true, "exactOptionalPropertyTypes": true,
    "erasableSyntaxOnly": true, "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true, "noEmit": true, "skipLibCheck": true
  },
  "include": ["src", "test"]
}
```

`eslint.config.js`: `js.configs.recommended`, `tseslint.configs.strictTypeChecked`, `projectService: true`, and `disableTypeChecked` for `**/*.js`.

Run: `cd tools && pnpm install`
Expected: succeeds and does not create a `minimumReleaseAgeExclude` list.

- [ ] **Step 2: Write the failing tests**

```ts
const rejects = (text: string) => readYaml(text).violations.map((v) => v.assertion);

it('reads YAML 1.2 core-schema values', () => {
  expect(readYaml('a: 2026-11-20\nb: no\nc: 1.0\nd: ~')).toEqual({
    data: { a: '2026-11-20', b: 'no', c: 1, d: null },
    violations: [],
  });
});
it.each([
  ['a: 1\na: 2', 'yaml-syntax'],
  ['a: &x 1', 'yaml-anchor'],
  ['a: &x 1\nb: *x', 'yaml-alias'],
  ['a: !!str 1', 'yaml-tag'],
  ['a: !foo 1', 'yaml-tag'],
  ['<<: {a: 1}', 'yaml-merge-key'],
  ['1: a', 'yaml-key'],
  ['~: a', 'yaml-key'],
  ['? [a]\n: b', 'yaml-key'],
  ['a: 1\n---\nb: 2', 'yaml-syntax'],
  ['a:\n\t- b', 'yaml-syntax'],
])('rejects %j', (text, assertion) => {
  expect(rejects(text)).toContain(assertion);
});
it.each(['', '- a', 'text'])('rejects %j because it is not a mapping', (text) => {
  expect(rejects(text)).toEqual(['yaml-mapping']);
});
it('keeps the data of a document with an anchor, for finding its schema tag', () => {
  expect(readYaml('patstack: contract/0.1\na: &x 1').data).toMatchObject({ patstack: 'contract/0.1' });
});
it('reports file lines', () => {
  expect(readYaml('a: 1\nb: &x 2', 10).violations[0]?.line).toBe(11);
});
```

- [ ] **Step 3: Run them:** `pnpm test`. Expected: FAIL, `yaml.ts` not found.

- [ ] **Step 4: Implement `readYaml`**

Use `parseDocument(text, {version: '1.2', schema: 'core', uniqueKeys: true, merge: false})`, then `visit` the nodes. The parser reports duplicate keys, tabs and multiple documents in `errors`. It reports none of the following, so the visitor has to: anchors, aliases, any node with an explicit tag, an unquoted `<<` key, and a key that is not a string scalar. Do not pass `stringKeys: true`; it silently turns the key `1` into `"1"`. Guard `toJS()`, which can throw on heavily aliased input; `data` is then `null`.

- [ ] **Step 5: Run** `pnpm verify`. Expected: PASS.

- [ ] **Step 6: Commit** `feat(tools): add the tools package and the YAML subset reader`

---

### Task 2: Schema validation

**Files:**
- Create: `tools/src/schemas.ts`
- Test: `tools/test/schemas.test.ts`

**Interfaces:**
- Consumes: `Violation`, `Kind`, `readYaml`.
- Produces:
  - `CORE_VERSION: string`, read from the `$id` of `common.schema.json`
  - `RESERVED_CONTRACT_TYPES: ReadonlySet<string>`, read from `$defs["contract-type"]` of the same file
  - `validateSchema(kind: Kind, data: unknown): Violation[]`, with assertion `'schema'`, or `'unknown-key'` for an `additionalProperties` error; `pointer` includes the unknown key
  - `readTag(data: unknown): { kind: string; version: string } | null`

- [ ] **Step 1: Write the failing tests**

```ts
it('takes the core version from the schemas', () => expect(CORE_VERSION).toBe('0.1'));
it('knows the reserved contract types', () => {
  expect([...RESERVED_CONTRACT_TYPES].sort()).toEqual([
    'agents', 'changelog', 'claude', 'codeowners', 'contributing', 'gemini',
    'licence', 'license', 'patstack', 'readme', 'task',
  ]);
});
it('applies draft 2020-12 across files', () => {
  const contract = { patstack: 'contract/0.1', contract: 'review', status: 'approved' };
  expect(validateSchema('contract', contract).map((v) => v.assertion)).toContain('schema');
  expect(validateSchema('contract', { ...contract, status: 'proposed' })).toEqual([]);
});
it('names unknown keys', () => {
  const data = { patstack: 'contract/0.1', contract: 'review', status: 'proposed', scope: 'user' };
  expect(validateSchema('contract', data)).toMatchObject([{ assertion: 'unknown-key', pointer: '/scope' }]);
});
it('reads a schema tag', () => {
  expect(readTag({ patstack: 'contract/0.2' })).toEqual({ kind: 'contract', version: '0.2' });
  expect(readTag({ patstack: 0.1 })).toBeNull();
  expect(readTag(null)).toBeNull();
});
```

Also add a loop over the `.yaml` and `.json` fixtures of kinds `skill-manifest` and `decision-record`, asserting that `schema_valid` equals "no `readYaml` violations and no `validateSchema` violations". `readYaml` reads the JSON fixtures too, since JSON is valid YAML 1.2.

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement.** Import `{ Ajv2020 } from 'ajv/dist/2020.js'` (the default Ajv class targets an older draft) with `{allErrors: true, strict: true, strictRequired: false}`. Register all six schemas before compiling. Resolve `schemas/` from `import.meta.dirname`, never from the working directory.

- [ ] **Step 4: Run** `pnpm verify`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(tools): validate data against the core schemas`

---

### Task 3: Markdown grammar

**Files:**
- Create: `tools/src/grammar.ts`
- Test: `tools/test/grammar.test.ts`

**Interfaces:**
- Consumes: `Violation`.
- Produces: `parseDocument(bytes: Uint8Array): ParsedDocument`

```ts
export interface Heading { level: number; text: string; line: number }
export interface Rule { id: string; keyword: string; text: string; line: number }
export interface RecordBlock { text: string; line: number } // line of the first content line
export interface ParsedDocument {
  frontMatter: { text: string; line: number } | null; // null when it cannot be located
  body: { text: string; line: number } | null;
  headings: Heading[];
  rules: Rule[];
  records: RecordBlock[];
  grammarViolations: Violation[]; // CHK-019
  labelViolations: Violation[]; // CHK-023
}
```

- [ ] **Step 1: Write the failing tests**

Use a helper `doc(body)` that prepends valid front matter, and `ids(body)` that returns the parsed rule ids.

| Test | Input | Assertion |
|---|---|---|
| byte order mark | file starting `EF BB BF` | `frontMatter` null; grammar violation `byte-order-mark` |
| invalid UTF-8 | a `0xFF` byte | `frontMatter` null; `encoding` |
| no front matter; unclosed; `--- ` with a trailing space | | `frontMatter` null; `front-matter` |
| CRLF and lone CR | | same result as LF |
| record found | a column 0 block | one record; `line` is the file line of its first content line |
| longer fence | opened with 4 backticks, containing a line of 3 | one record that includes that line |
| misplaced record | indented; after `- `; after `> `; after `> - `; opened with `~~~`; a space before the info string | one `decision-fence` violation each, no record |
| example inside an opaque fence | a record inside a 4-backtick `markdown` block | no record, no violation |
| unclosed fence, decision or opaque | | `unclosed-fence` at the opening line |
| record content is not scanned | a record under `## Rules` containing `- REV-001` | no rule, no label violation |
| all list markers | `-`, `*`, `+`, `1.`, `2)` with valid labels | five rules |
| wrapped rule | `- [REV-001] MUST: a` then `  b` | text `a b` |
| nested label | the body of `valid/contract/013-nested-rules.md` | three rules |
| nested plain bullets | the same fixture | they join the text of `REV-002` |
| guidance | `- Prefer x.`, `- [link](u)`, `- [ ] todo`, `- Tests MUST be fast.` | no rule, no violation |
| bad labels | `- [REV-002] MUTS: x`, `- MUST: x`, `- **[REV-002]** MUST: x`, `- [REV-1] MUST: x` | one `rule-label` violation each, at the item's line |
| outside `## Rules` | a rule line under `## Decisions` | no rule, no violation |
| second `## Rules` section | | its rules are read too |
| `### Sub` inside `## Rules` | | rules after it are read |

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement** by following INFORMATION-CONTRACTS section 2 literally, in one pass over the lines with fence state. Take both regular expressions in section 2.4 (rules 5 and 6) verbatim. A line that is not a valid opening but matches this pattern is a misplaced record:

```ts
/^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*(`{3,}|~{3,})[ \t]*patstack-decision[ \t]*$/
```

Decode with `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`, so that a byte order mark stays visible.

- [ ] **Step 4: Run** `pnpm verify`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(tools): parse documents with the extraction grammar`

---

### Task 4: Manifest checks

**Files:**
- Create: `tools/src/checks/result.ts`, `tools/src/checks/manifest.ts`
- Test: `tools/test/manifest.test.ts`

**Interfaces:**
- Consumes: `readYaml`, `validateSchema`, `readTag`, `CORE_VERSION`.
- Produces:
  - `result(check: string, violations: Violation[], notChecked?: string[]): CheckResult` and `notApplicable(check: string): CheckResult`
  - `failedChecks(checks: CheckResult[]): string[]`: failing checks, except those whose violations all have assertion `'schema'`. This is the `failed_checks` rule of CONFORMANCE section 3.3.
  - `checkManifest(data: unknown, yaml: Violation[], schema: Violation[]): CheckResult[]`

- [ ] **Step 1: Write the failing tests**

First, a loop over the 19 manifest fixtures: `failedChecks(...)` equals the listed `failed_checks`. Then mutations of `valid/skill-manifest/002-code-review.yaml`, each naming the failing check and assertion:

| Change | Expected |
|---|---|
| `tools[0].path: scripts/../x` | CHK-005 `path-segment` |
| `lifecycle.execute.steps: ../SKILL.md#x` | CHK-005 `path-segment` |
| two `verification` entries with one id | CHK-009 `duplicate-id` |
| `tool: missing` in place of `command_topic` | CHK-009 `undeclared-tool` |
| `command_topic` naming a `choice` topic | CHK-009 `command-topic-kind` |
| an unknown key inside `contracts[0]` | CHK-011 `unknown-key` |
| the same topic declared twice | CHK-014 `duplicate-topic` |
| a topic of an undeclared contract type | CHK-014 `topic-prefix` |
| two options with one id | CHK-014 `duplicate-option` |
| `patstack: skill-manifest/0.2` | CHK-004 `core-version`; every other check not applicable |

And Review Focus 1: `checkManifest` does not throw for `null`, `[]`, or a manifest whose `contracts`, `topics`, `tools`, `verification` and `lifecycle` are each replaced by `"none"`.

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement.** CHK-002 carries every YAML and schema violation, relabelled to assertion `'schema'` (the message keeps the detail). CHK-011 carries the `unknown-key` ones. CHK-014 also fails for a `command_topic` that no topic or family declares, as fixture 013 expects (PS-PKG-013). `not_checked` values: CHK-004 `carried-core-block`; CHK-005 `path-exists`, `steps-anchor`; CHK-014 `template-records`; CHK-016 `steps-sections`.

- [ ] **Step 4: Run** `pnpm verify`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(tools): check skill manifests`

---

### Task 5: Record and document checks

**Files:**
- Create: `tools/src/checks/record.ts`, `tools/src/checks/document.ts`
- Test: `tools/test/record.test.ts`, `tools/test/document.test.ts`

**Interfaces:**
- Consumes: `ParsedDocument`, `readYaml`, `validateSchema`, `RESERVED_CONTRACT_TYPES`, `result`, `notApplicable`, `failedChecks`.
- Produces:
  - `checkOptions(record: unknown, line: number | null): Violation[]` for CHK-027
  - `checkStandaloneRecord(data: unknown, yaml: Violation[], schema: Violation[]): CheckResult[]` for CHK-013, 025 and 027
  - `interface DocumentInput { kind: 'contract' | 'baseline'; parsed: ParsedDocument; data: unknown; yaml: Violation[]; schema: Violation[]; evaluationDate: string }`
  - `checkDocument(input: DocumentInput): CheckResult[]` for CHK-013, 019 to 028 and 034

- [ ] **Step 1: Write the failing tests**

Loops over the 24 decision record fixtures and the 42 contract and baseline fixtures, comparing `failedChecks`. In this task, leave out CHK-030 from the expected list; Task 6 adds it. Then:

| Case | Expected |
|---|---|
| `selected: other` with any `value` | CHK-027 passes |
| `selected` naming no option | CHK-027 `selected-option` |
| option without `value`, record `value` equal to its id | CHK-027 passes |
| option `value` that is a list equal to the record's | CHK-027 passes (deep equality) |
| rule `REV-003` and record `REV-0003` | CHK-024 `duplicate-id` (same number) |
| `- [PS-001] MUST: x` | CHK-024 `reserved-prefix` |
| two approved records on one topic, no `expires` | CHK-026 `duplicate-topic` |
| the same, one with `expires` the day before the evaluation date | CHK-026 passes |
| the same, one with `expires` equal to the evaluation date | CHK-026 `duplicate-topic` (still effective) |
| `supersedes` naming a missing id, even in a `proposed` record | CHK-028 `unresolved` |
| `{{name}}` in an approved contract; in a proposed one | CHK-022 `placeholder`; passes |
| `## Rules (current)` as the only rules heading | CHK-022 `heading` |
| `contract/0.2` | CHK-013 `core-version`; every other check not applicable |
| front matter not found | CHK-019 fails; CHK-021 to 028 and 034 not applicable |
| an embedded record that breaks its schema | CHK-025 with assertion `record-schema`, so `failedChecks` lists it |
| Review Focus 2: an empty block, `- a`, and `a: [` next to a valid record | CHK-025 fails once per bad block at its line; the valid record is still checked |
| Review Focus 1: `supersedes: 5`, `topic: []`, `options: x` | no throw |

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement.** CHK-020 carries every YAML and schema violation, relabelled to assertion `'schema'`, unknown keys included. CHK-025 does the same for a standalone record; for an embedded record it uses `'record-schema'`, because `schema_valid` does not cover embedded records. CHK-021 compares only the reserved types here, with `not_checked: ['filename']`. CHK-034 is not applicable to contracts. CHK-028 and CHK-026 are not applicable to standalone records and are left out of their results. Compare dates as strings.

- [ ] **Step 4: Run** `pnpm verify`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(tools): check contracts, baselines and decision records`

---

### Task 6: Locations and installed baselines

**Files:**
- Create: `tools/src/location.ts`, `tools/src/baselines.ts`, `tools/src/errors.ts`
- Modify: `tools/src/checks/document.ts`
- Test: `tools/test/location.test.ts`, `tools/test/baselines.test.ts`

**Interfaces:**
- Produces:
  - `class ToolError extends Error { readonly code: string }`: anything that ends in exit code 2
  - `interface Roots { repoRoot: string | null; userRoot: string | null }`
  - `locate(file: string, roots: Roots): Location | null` with `interface Location { scope: 'repository' | 'user' | 'organization' | 'team'; profile: string | null; relative: string; token: string }`; `relative` is the path within that scope
  - `loadBaselines(userRoot: string, evaluationDate: string): Baselines` with `interface Baselines { mustItems: ReadonlySet<string>; mustRules: ReadonlySet<string> }`, for organization profiles: item references such as `org/acme-eng:REVIEW.md#SEC-001`, and `<keyword>: <text>` of `MUST` and `MUST NOT` rules
  - `DocumentInput` gains `location: Location | null` and `baselines: Baselines | null`

- [ ] **Step 1: Write the failing tests** (temporary directories for locations)

| Case | Expected |
|---|---|
| `<repo>/REVIEW.md` | token `repo:REVIEW.md` |
| `<user>/profiles/organization/acme/REVIEW.md` | scope `organization`, token `org/acme:REVIEW.md` |
| file outside both roots | `null` |
| Review Focus 4: root given through a symbolic link | same as the real path |
| the user root inside the repository root | `ToolError` `context-in-repository` (PS-KNR-014) |
| contract `review` at `<repo>/review.md`; at `<repo>/docs/REVIEW.md` | CHK-021 `filename`; `placement` |
| baseline with `profile: other` in `acme/` | CHK-032 `profile` |
| a baseline at the repository root | CHK-021 `placement` |
| `invalid/contract/010` with context `org-acme-eng` | CHK-030 `copied-rule` |
| the same rule wrapped over two lines | CHK-030 `copied-rule` |
| an approved record with `derived_from` naming an organization `must` item; the same record `revoked` | CHK-030 `copied-item`; passes |
| `derived_from` naming a baseline that is not installed | CHK-030 passes (it is drift) |
| a contract located in the user root | CHK-030 not applicable |
| no `--user-root` | CHK-030 not applicable |
| an organization baseline that fails a check, or a Markdown file there that is not a baseline | `ToolError` `invalid-baseline` naming its token |
| `README.md` or a hidden file in a profile | ignored |

The document fixture loop now passes `context/<name>/user` as the user root and stops leaving out CHK-030.

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement.** Resolve both the file and the roots with `realpathSync`. `loadBaselines` reads `.md` and `.markdown` files (any letter case) directly in each `profiles/organization/<id>/`, skipping hidden files and stems in `RESERVED_CONTRACT_TYPES`, and runs `checkDocument` on each. A baseline record counts as a `must` item when it is `approved`, unexpired and has `force: must`. CHK-032 is not applicable without a profile location.

- [ ] **Step 4: Run** `pnpm verify`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(tools): check locations and copied organization rules`

---

### Task 7: The command

**Files:**
- Create: `tools/src/validate.ts`, `tools/src/main.ts`, `tools/src/cli.ts` (executable, `#!/usr/bin/env node`), `tools/README.md`
- Test: `tools/test/fixtures.test.ts`, `tools/test/cli.test.ts`

**Interfaces:**
- Produces:
  - `validateFile(path: string, options: ValidateOptions): DocumentResult` with `interface ValidateOptions { evaluationDate: string; kind: Kind | null; roots: Roots; baselines: Baselines | null }`
  - `main(argv: string[]): { exitCode: 0 | 1 | 2; output: unknown }`; `cli.ts` only prints `output` and sets the exit code

- [ ] **Step 1: Write the failing tests**

`fixtures.test.ts` is the conforming-validator test. For each of the 85 non-run-report entries, `validateFile` gives the listed `schema_valid` and exactly the listed `failed_checks`. It also covers the rest of CHK-063: entries and files correspond one to one, and every named context exists. A second test validates `docs/adr/0001-*.md` to `0025-*.md` and expects no violations.

`cli.test.ts` runs `node src/cli.ts` as a child process and parses its output:

| Arguments | Expected |
|---|---|
| a valid contract | exit 0; `summary` `{documents: 1, failed: 0}`; `core` `0.1` |
| a valid and an invalid contract | exit 1; two documents in argument order |
| no `--evaluation-date`; `2026-02-30`; `today` | exit 2, code `usage` |
| no files; a directory; a missing file | exit 2 naming the path |
| Review Focus 3: root `README.md` with a valid contract | exit 2, code `unknown-kind`, naming `README.md` |
| `invalid/contract/001` without, then with `--kind contract` | exit 2; exit 1 |
| a run report | exit 2, message says run reports are not supported yet |
| `--kind baseline` on a file tagged `contract` | exit 1, a `schema` violation |
| Review Focus 5: working directory `/` | same output as from `tools/` with the same absolute paths |
| the same command twice | byte-identical output |

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement** with `parseArgs` from `node:util`. A `.md` file tagged `decision-record` has its front matter checked as a standalone record (this is how ADRs validate). Turn any unexpected exception into exit 2, code `internal`. `not_implemented` is `["CHK-029", "CHK-031", "CHK-033"]` when a contract, baseline or decision record was checked, plus `["CHK-001", "CHK-003", "CHK-007", "CHK-008", "CHK-010", "CHK-012", "CHK-015"]` when a manifest was, sorted.

`tools/README.md`: what the command does, one example with its output, the options, the exit codes, what is not checked, and `pnpm verify`.

- [ ] **Step 4: Run** `pnpm verify`. Expected: PASS, with all 85 fixtures and 25 ADRs.

- [ ] **Step 5: Prove that the tests can fail.** Temporarily make CHK-028 always pass and run `pnpm test`. Expected: `invalid/contract/023` fails. Restore the check.

- [ ] **Step 6: Commit** `feat(tools): add the patstack validate command`

---

### Task 8: Update the core text and guides

**Files (all Modify):** `README.md` (lines 19 to 22, the layout tree, 110, 131), `core/README.md` (27, 44), `core/CONFORMANCE.md` (13, the CHK-014 row, 3.5, 11), `core/EXECUTION-PRINCIPLES.md` (83, 197, 201), `core/GLOSSARY.md` only if it says no tool exists, `docs/AUTHORING-GUIDE.md` (14, 265), `schemas/README.md` (the verification section), `skills/README.md` (3)

- [ ] **Step 1: Edit the text** so that it says:

- The specification-only phase of ADR-0003 is over, and INTENT Phase 2 has begun. `tools/` holds the document validator. The run report checks, discovery, the resolver and the harness do not exist yet.
- **No skill can claim conformance**, unchanged, because no harness exists and the validator is partial.
- CONFORMANCE 3.5: `pnpm verify` in `tools/` checks every fixture except run reports, which keep the manual procedure until slice 2. Keep the heading's anchor or update every link to it.
- CONFORMANCE section 11: list what is still missing, and which checks the validator does not implement. CHK-067 now applies.
- CHK-014: "every topic used by the template's records, and every `command_topic`, is declared, singly or through a family".
- EXECUTION-PRINCIPLES 83: remove the claim that the reference-skill sequencing is an open question. ADR-0005 decided that those skills wait.
- Root README: replace the "do not commit executable tooling" rule with "run `cd tools && pnpm verify` before opening a pull request".

Do not edit any ADR.

- [ ] **Step 2: Check for leftovers**

Run: `grep -rnEi "no validator|no pat stack tool|until a validator|commit(s|ted)? (no |executable )?tooling" README.md core docs/AUTHORING-GUIDE.md schemas/README.md skills`
Expected: only sentences that are still true, such as PS-CNF-001.

- [ ] **Step 3: Check links, requirement IDs, ADR markers and traceability** across `core/`, `docs/`, `schemas/` and `README.md`, with uncommitted scripts as in earlier pull requests. Expected: 188 requirements, 0 marker mismatches, 0 broken links.

- [ ] **Step 4: Run** `cd tools && pnpm verify`. Expected: PASS.

- [ ] **Step 5: Commit** `docs: record the document validator and the end of the specification-only phase`
