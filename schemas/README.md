# Pat Stack schemas

- Status: Draft
- Normative: no
- Core version: 0.1

This directory holds the JSON Schemas of Pat Stack core 0.1 and the fixtures that pin their behaviour. The schemas are part of the core (they are released with `core/` under one core version, PS-GEN-006), but this README is informative: it explains how the schemas are organized, what they enforce, and how the fixtures were built and verified. The schemas are a draft, like the rest of core 0.1, and a proposal except where they encode the document representation decided by ADR-0006 and the manifest format decided by ADR-0008. Only ADR-0001 to ADR-0006, ADR-0008 and ADR-0025 are decisions; every design choice the schemas encode that depends on a proposed ADR is named below and in each schema's `$comment`.

## Contents

- [The schemas](#the-schemas)
- [Identifiers and cross-file references](#identifiers-and-cross-file-references)
- [Serialization neutrality and YAML input](#serialization-neutrality-and-yaml-input)
- [Conventions every schema follows](#conventions-every-schema-follows)
- [What the schemas enforce and what the static checks enforce](#what-the-schemas-enforce-and-what-the-static-checks-enforce)
- [Fixtures](#fixtures)
- [EXPECTATIONS.json](#expectationsjson)
- [How the expected results were established](#how-the-expected-results-were-established)
- [Validating a Markdown document](#validating-a-markdown-document)
- [How the fixtures were verified in this phase](#how-the-fixtures-were-verified-in-this-phase)
- [Changing a schema](#changing-a-schema)

## The schemas

| File | `$id` | Schema tag (`patstack`) | Validates | Semantics owned by | Proposed in |
|---|---|---|---|---|---|
| `common.schema.json` | `urn:patstack:schema:common:0.1` | (none) | Nothing by itself: `$defs` only | `core/GLOSSARY.md` lists the same values in prose (PS-GEN-005) | ADR-0015 (`$id` scheme) |
| `skill-manifest.schema.json` | `urn:patstack:schema:skill-manifest:0.1` | `skill-manifest/0.1` | A skill manifest (`patstack.yaml`) | `core/SKILL-PACKAGE.md` (PS-PKG-002) | ADR-0015 |
| `contract.schema.json` | `urn:patstack:schema:contract:0.1` | `contract/0.1` | The front matter of an information contract | `core/INFORMATION-CONTRACTS.md` (PS-CNT-001) | ADR-0015 |
| `baseline.schema.json` | `urn:patstack:schema:baseline:0.1` | `baseline/0.1` | The front matter of a baseline (profile baseline or reference standard) | `core/INFORMATION-CONTRACTS.md` (PS-CNT-008) | ADR-0013, ADR-0015 |
| `decision-record.schema.json` | `urn:patstack:schema:decision-record:0.1` | `decision-record/0.1` (standalone records only) | One decision record: a `patstack-decision` block, a standalone record, or ADR front matter | `core/DECISION-RECORDS.md` (PS-DEC-001) | ADR-0007, ADR-0012, ADR-0015 |
| `run-report.schema.json` | `urn:patstack:schema:run-report:0.1` | `run-report/0.1` | The run report of one run | `core/RUN-REPORT.md` (PS-RPT-001) | ADR-0015, ADR-0019, ADR-0023 |

`common.schema.json` is the only machine definition of each enumeration and identifier pattern: the 30 machine enumerations of the glossary (stage, mode, scope, authority, trust, force, statuses, kinds, codes, severities, outcomes and the rest, each with its values in canonical order) and the identifier patterns (`kebab-id`, `contract-type`, `baseline-source`, `topic`, `item-id`, `path-token`, `item-ref`, `task-token`, `proposal-item-ref`, `core-version`, `semver`, `date`, `rel-path`, `steps-path`, the run-local ids, the requirement, check, scenario and rubric ids, and the domain finding code), plus `argv`, `option` and the five schema tags. No other schema repeats a common enumeration; they reference it. Where a schema needs a subset of one (the binding authority levels used by run report invariant I12, the two writable scopes of a write, the stages a source can be loaded in), it intersects the common enumeration with the subset and cites the requirement that defines the subset. The run report has one small list of its own that is not a glossary enumeration: the kinds a source can have.

The schema tag selects the schema: a standalone data document carries `patstack: <kind>/<core-version>` and the kind names the schema (PS-GEN-007). The tag patterns accept any `MAJOR.MINOR`; whether a version is compatible with the core in force is a static check (CHK-004, CHK-013), not a schema rule, so a document of another core version is reported as incompatible rather than as malformed (PS-KNR-019).

## Identifiers and cross-file references

Every `$id` is a URN of the form `urn:patstack:schema:<stem>:<core-version>`, where the stem is the file name without `.schema.json` (scheme proposed in ADR-0015, which also records the alternative of a URL namespace). Cross-file references use the full URN, for example:

```json
{ "$ref": "urn:patstack:schema:common:0.1#/$defs/topic" }
```

A URN is not retrievable, so a validator preloads all six schemas into its registry before validating anything. No schema depends on network retrieval, and no `$ref` uses a relative file path. References inside one schema use plain fragments (`#/$defs/...`).

## Serialization neutrality and YAML input

The schemas validate the data model, not a file format, so an instance with the same data validates identically whether it was authored in YAML or JSON. Manifests are YAML (ADR-0008, approved), and contract, baseline and standalone record metadata is YAML front matter (ADR-0006, approved). Run reports are JSON, which is still a proposal (ADR-0019, ADR-0023). Two valid fixtures exist only to prove neutrality: `valid/skill-manifest/004-json-form.json` and `valid/decision-record/007-json-form.json` carry the same data as their YAML siblings.

YAML input is read under the Pat Stack YAML subset with YAML 1.2 core-schema results (PS-GEN-008, ADR-0006). Because the schemas type versions and dates as strings, the difference between YAML 1.2 and YAML 1.1 parsers is visible at validation time. These fixtures pin the YAML 1.2 result:

| Fixture | YAML text | YAML 1.2 core-schema result | Expected |
|---|---|---|---|
| `valid/contract/008-unquoted-date-yaml12.md` | `approved_on: 2026-11-20` | the string `"2026-11-20"` | valid |
| `valid/decision-record/010-unquoted-date-yaml12.yaml` | `approved_on: 2026-11-20` | the string `"2026-11-20"` | valid |
| `invalid/skill-manifest/015-required-no-yaml12.yaml` | `required: no` | the string `"no"`, not a boolean | schema-invalid |
| `invalid/contract/021-unquoted-version-yaml12.md` | `version: 1.0` | the number `1.0` | schema-invalid |
| `invalid/decision-record/014-unquoted-version-yaml12.yaml` | `version: 1.0` | the number `1.0` | schema-invalid |
| `invalid/contract/006-yaml-anchor.md` | an anchor and an alias | outside the subset | not parsed, schema-invalid |

A YAML 1.1 parser would turn the unquoted dates into timestamps and `no` into `false`, and would give the opposite result on the first three rows; that is why such a parser does not conform. Quoting versions and dates keeps documents portable to those parsers.

## Conventions every schema follows

- Draft 2020-12 (`"$schema": "https://json-schema.org/draft/2020-12/schema"`) for every schema.
- Objects are closed with `additionalProperties: false` (PS-GEN-009). Extension keys matching `^x-` are admitted through `patternProperties` at the top level of each kind (manifest, contract front matter, baseline front matter, decision record, run report) and nowhere else. Extensions never affect authority, trust, scope, status or any core invariant (PS-GEN-013).
- Every constraint on an identifier, version, date or path is a `pattern`, an `enum` or a `const`. `format` is an annotation in draft 2020-12 and no schema relies on it (PS-GEN-010). One consequence: the `date` pattern accepts `2026-02-30`; calendar validity is left to tools.
- No schema has a field for a core invariant (PS-SKL-010). Question structure, approval before writes, authority derivation and evidence before success cannot be configured, so there is no `interaction` block, no `validation` switch, and no `authority`, `scope`, `trust` or `mandatory` field anywhere (PS-CNT-007, PS-DEC-008).
- Every property carries a `$comment` citing the requirement IDs that own its meaning, and each schema's top-level `$comment` names the static checks that cover the rules JSON Schema cannot express. When a requirement and a `$comment` disagree, the requirement is right and the `$comment` is a defect.
- Conditional rules use `if`/`then`/`else`, grouped in an `allOf` where a schema has several (for example the decision record's rules keyed on `kind`, `status`, `options` and `selected`).

## What the schemas enforce and what the static checks enforce

JSON Schema decides the shape of one instance. Rules that compare items with each other, compare a document with its filename or location, compare two revisions, or need another document (a profile, a manifest) are static checks in `core/CONFORMANCE.md`. The split per schema:

| Schema | Enforced by the schema | Enforced by static checks |
|---|---|---|
| Skill manifest | Required fields; the six lifecycle keys, with `resolve` and `persist` fixed to `core` and `execute` in object form (PS-PKG-014); at most one primary contract (`contains` with `maxContains: 1`) and a template exactly when the role is `primary`; reserved contract types; `task.` and `patstack.` topics never declared; topic families `<contract-type>.*` only of kind `choice` or `information` and without options; options only on `choice` topics, 2 to 5 of them; `tool` and `command_topic` mutually exclusive | Paths free of `..` and inside the package, `steps` anchors resolving to headings (CHK-005); template and reference standard validity (CHK-007, CHK-008); verification ids unique and references declared (CHK-009); extension discipline (CHK-011); unique topics and families with declared prefixes and unique option ids (CHK-014); declarations of another skill's contract type copied from that owner's manifest (CHK-015); no `repo:` references (CHK-016) |
| Contract front matter | Required fields; `approved_by` and `approved_on` present exactly when `status` is `approved`; reserved contract types; `baselines[]` entries with a baseline source and a SemVer version | Extraction grammar (CHK-019); filename and reserved type (CHK-021); required headings and no placeholders once approved (CHK-022); rule labels (CHK-023); unique item ids (CHK-024); embedded records (CHK-025); one effective record per topic and matching topic prefix (CHK-026); option membership and canonical values (CHK-027); supersession (CHK-028); history (CHK-029); copied mandatory items (CHK-030); exceptions (CHK-031); secrets scan (CHK-033) |
| Baseline front matter | Required fields including the baseline's own `version`; no `status` and no `scope`; `exception_approvers` as unique non-empty names | As for contracts where applicable, plus `profile` equal to the directory name (CHK-032) and explicit `force` on every record (CHK-034) |
| Decision record | Kind-specific fields (topic, argv value, exception fields); `value` once a choice is approved; `recommended` and `rationale` with options; `selected` once answered; `other` exactly when `selected` is `other`; approver fields for approved, superseded and revoked records; `superseded_by` exactly when superseded; `waives` rooted at `org/` with an item id; `applies_to` globs relative and free of `..` segments (PS-GEN-011) | Option membership and value agreement (CHK-027); reciprocal supersession (CHK-028); status transitions across revisions (CHK-029); `derived_from` resolution (CHK-030); exception validity (CHK-031); `force` in baselines (CHK-034); ADR title and field rules (CHK-064) |
| Run report | Every field present and typed; path fields as path tokens (PS-RPT-004); `reason` exactly on skipped stages; invariant I4 (decision question structure and the persistence offer); invariant I10 (non-interactive runs neither write nor record a human answer); invariant I12 (a blocking finding with a basis rests on a binding `must` item, and a blocking `domain` finding has a basis); invariant I13 (severity fixed per code, or per resolution for a conflict); the part of invariant I8 that a single instance decides (a failed stage or a failed or errored required check rules out every outcome except `failed` and `cancelled`; a blocked stage, a blocked action or a required `not-run` check rules out `succeeded`); exit codes consistent with verification status | Invariants I1 to I13 as CHK-040 to CHK-052, including the stage grammar, mode consistency with the manifest, questions on resolved topics, question placement, write approval and exclusions, outcome derivation, effects, and references to sources (CHK-041 and CHK-047 need the manifest) |

Two kinds of rule cannot be expressed in JSON Schema at all and are listed so nobody looks for them in the schemas: uniqueness of array entries by one key (`uniqueItems` only rejects identical entries, so `contracts[]` unique by `contract`, `tools[]` unique by `id` and `baselines[]` unique by `source` are cross-item rules), and anything that depends on the evaluation date.

## Fixtures

The fixture layout, the contexts and the expectations format are defined in [CONFORMANCE section 3](../core/CONFORMANCE.md#3-fixtures-contexts-and-expectationsjson); this section describes the fixtures this directory actually holds. Layout:

```
fixtures/
  EXPECTATIONS.json
  valid/<schema-stem>/<NNN>-<slug>.<ext>
  invalid/<schema-stem>/<NNN>-<slug>.<ext>
  context/<name>/
```

Extensions: `.yaml` for manifests and standalone records; `.md` for contracts and baselines, as whole documents, because front matter delimiters, decision blocks and rule lines are under test; `.json` for run reports and the two serialization-neutrality fixtures. A fixture's file name is not its Pat Stack filename, so a contract fixture is named `001-approved-review.md`, not `REVIEW.md`.

Every valid fixture is schema-valid and fails no check. Every invalid fixture tests one mechanism: either the schema rejects it, or it is schema-valid and a named static check rejects it. Invalid fixtures exist per mechanism, not per forbidden field: one self-declared authority field stands for all of them.

| Schema | Valid | Invalid | Highlights |
|---|---|---|---|
| `skill-manifest` | 4 | 15 | The `code-review` manifest (`valid/skill-manifest/002-code-review.yaml`, the manifest every run report fixture is checked against); an `interaction` block (PS-SKL-010); `persist` with steps (PS-PKG-014); two schema-valid manifests that fail CHK-005 and CHK-009 with CHK-014 |
| `contract` | 14 | 22 | A pending supersession, and derived records kept as history (valid); a settled supersession without its back-reference (CHK-028); CRLF line endings, `###` subheadings in `## Rules` a withdrawn rule, a wrapped rule, mixed list markers, nested rules, and a contract holding only guidance (valid); five extraction-grammar violations (BOM, unclosed front matter, tilde fence, decision block in a list or a blockquote) failing CHK-019; three malformed rule labels failing CHK-023; self-declared authority and scope; the banned status `accepted` |
| `baseline` | 2 | 4 | An organization baseline with `exception_approvers` and a reference standard; a record without `force` (CHK-034) |
| `decision-record` | 10 | 14 | Proposed and approved ADR front matter, copied from ADR-0015 and ADR-0001; an option with a canonical `value`; a shell-string command; two schema-valid records that fail CHK-027 |
| `run-report` | 11 | 11 | Partial blocking, a run blocked in `discover` by an invalid organization baseline, the single `patstack.provisional` question in `discover`, an approval with `answer.excluded`, a repository command approved in `validate`, a bootstrap proposal accepted `task-only`, and a blocking finding based on one of its items; five schema-valid reports that fail CHK-040, CHK-042, CHK-044 or CHK-045 |

The names and people in fixtures (`acme-eng`, Jane Doe, Alex Martin) are invented, except in the two ADR fixtures: `valid/decision-record/006-adr-proposed.yaml` and `valid/decision-record/008-adr-approved.yaml` are copies of the front matter of [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) and [ADR-0001](../docs/adr/0001-licence.md). When either ADR's front matter changes, its fixture changes with it.

### Contexts

A fixture whose expected result depends on more than its own file names a context directory under `context/`. A context holds what the checks need: `user/` (a user root, with `profiles/organization/<id>/` and `profiles/team/<id>/`), `manifest/patstack.yaml`, and `context.json` (the `evaluation_date` and any `PATSTACK_*` values the check reads).

| Context | Contents | Used by |
|---|---|---|
| `org-acme-eng` | `user/profiles/organization/acme-eng/REVIEW.md`: an organization `review` baseline, version `2.3.0`, with three rules, two `must` records and `exception_approvers: [Alex Martin]`; `context.json` with evaluation date `2026-12-03` | `valid/contract/004-with-exception.md` (CHK-031), `invalid/contract/010-copied-mandatory.md` (CHK-030) |
| `team-platform` | `user/profiles/team/platform/REVIEW.md`: a team `review` baseline, version `1.5.0`, with one `should` record; `context.json` with evaluation date `2026-12-03` | `valid/contract/010-derived-record-history.md` (CHK-030) |
| `code-review-manifest` | `manifest/patstack.yaml`: the manifest of `valid/skill-manifest/002-code-review.yaml`; `context.json` with evaluation date `2026-12-03` | Every run report fixture (CHK-041 and CHK-047 compare the report with the manifest) |

## EXPECTATIONS.json

`fixtures/EXPECTATIONS.json` is a JSON array with one entry per fixture file, in the one-to-one correspondence CHK-063 verifies (PS-CNF-003). Its fields, which of them are asserted, and the definitions of `schema_valid` and `failed_checks` are owned by [CONFORMANCE section 3.3](../core/CONFORMANCE.md#33-expectationsjson). An entry of this fixture set:

```json
{
  "path": "invalid/contract/004-authority-field.md",
  "schema": "contract",
  "context": null,
  "schema_valid": false,
  "failed_checks": [],
  "requirements": ["PS-CNT-007", "PS-AUT-002"],
  "evaluation_date": "2026-12-03",
  "expected_error": {"pointer": "", "keyword": "additionalProperties", "informative": true},
  "description": "The front matter declares its own authority."
}
```

Two conventions of this fixture set sit on top of that format, and neither is asserted:

- `expected_error` is present on every fixture whose data was extracted and parsed but failed schema validation, and absent otherwise: on schema-valid fixtures, and on the four Markdown fixtures whose front matter cannot be extracted or parsed (`invalid/contract/001`, `006`, `012` and `013`), where no validator reports a keyword.
- `description` is one sentence on what the fixture tests, for reviewers. It is not part of the format, and validators ignore it.

## How the expected results were established

`schema_valid` and `failed_checks` mean what [CONFORMANCE section 3.3](../core/CONFORMANCE.md#33-expectationsjson) says. Applied to this fixture set, that gives three consequences:

- For a `.md` fixture, the data is the front matter located by the extraction grammar ([INFORMATION-CONTRACTS section 2](../core/INFORMATION-CONTRACTS.md#2-extraction-grammar)). When the grammar cannot locate it, or it falls outside the YAML subset, `schema_valid` is `false`, and the extraction failure is reported by CHK-019 where that check names it (byte order mark, missing or unclosed delimiters).
- Records inside `patstack-decision` blocks are not part of `schema_valid`; they are validated against `decision-record.schema.json` by CHK-025.
- CHK-002, CHK-020, CHK-053, and CHK-025 for a standalone record, assert nothing beyond what `schema_valid` reports for these fixtures, so they never appear in `failed_checks`. A check that asserts something else is listed whenever it fails, even if the schema also rejects the fixture: an `interaction` block fails CHK-011 as well as the schema, and a run report whose outcome contradicts a failed required check fails CHK-047 as well as the schema.

Checks are evaluated only where a single fixture and its context decide them:

| Fixture kind | Checks evaluated | Not evaluated, and why |
|---|---|---|
| Skill manifest | CHK-005 (relative paths and `..` segments only), CHK-006, CHK-009, CHK-011, CHK-014 (except the clause on the template's records), CHK-016 | CHK-001, CHK-003, CHK-004, CHK-007, CHK-008, CHK-010, CHK-012, CHK-013: a lone manifest has no package around it, so there is no directory name, `SKILL.md`, template, reference standard or core instruction block to compare with; CHK-015 needs the manifests of the skills that own the declared contract types, as a context |
| Contract, baseline | CHK-019, CHK-021 (reserved type only), CHK-022, CHK-023, CHK-024, CHK-025, CHK-026, CHK-027, CHK-028, CHK-034; CHK-030 and CHK-031 when a context is named | CHK-021 filename and location: fixture names follow the fixture layout; CHK-029: needs revision history; CHK-032: a fixture is not inside a profile directory; CHK-033: warning only |
| Decision record | CHK-027, the front matter part of CHK-064 for `ADR-` ids; CHK-030 and CHK-031 when a context is named | CHK-028: its references point into a containing document that a standalone record does not have |
| Run report | CHK-040 to CHK-052, with the `code-review-manifest` context | None |

The extraction grammar and the rule-line grammar meet in two checks. Following their assertions, CHK-023 is used for a list item in `## Rules` that attempts a label and gets it wrong (`invalid/contract/009`, `024` and `025`), and CHK-019 for every other violation of the grammar. The numbers `017` to `019` are not reused: they pinned continuation lines, `*` bullets and nested rules, which are valid since ADR-0006 was decided (`valid/contract/011` to `013`).

## Validating a Markdown document

A contract, baseline, template or reference standard is not a JSON or YAML document, so a JSON Schema validator cannot read it directly. Validating one takes three steps, all defined by the extraction grammar in [INFORMATION-CONTRACTS section 2](../core/INFORMATION-CONTRACTS.md#2-extraction-grammar), which is the only authority on where front matter and records begin and end:

1. Apply the grammar's encoding, line-ending and delimiter rules to find the front matter, and parse it under the YAML subset (PS-GEN-008).
2. Validate the front matter against `contract.schema.json` or `baseline.schema.json`, chosen by the kind in its schema tag (PS-GEN-007).
3. Extract each `patstack-decision` block the grammar recognizes, parse it under the YAML subset, and validate it against `decision-record.schema.json`.

The checks on the body (headings, rule lines, item ids, topics) are the document checks CHK-019 to CHK-034 in [CONFORMANCE section 2.3](../core/CONFORMANCE.md#23-document-checks); no schema covers them.

## How the fixtures were verified in this phase

ADR-0003 forbids committing tooling in this phase, not using it, so the fixtures were verified with off-the-shelf software that stays outside the repository:

1. Every schema was checked against the draft 2020-12 metaschema, and every `$ref` was resolved through a registry preloaded with the six URNs.
2. YAML fixtures and front matter were parsed with a YAML 1.2 core-schema parser configured to reject duplicate keys, with anchors, aliases, tags, merge keys, multi-document streams and non-string keys rejected on top. Markdown fixtures were split by a throwaway implementation of the extraction grammar.
3. Every fixture was validated with a Python draft 2020-12 validator, and the schema results were cross-checked with a second, JavaScript draft 2020-12 validator compiling every pattern as a Unicode ECMA-262 regular expression; the two agreed on every fixture.
4. The checks in the table above were run by a throwaway script on every fixture, and both `schema_valid` and `failed_checks` matched `EXPECTATIONS.json` for the initial 99 fixtures. The script was itself tested by mutating valid fixtures and confirming that the expected checks fail. For the four fixtures added in review (`valid/contract/009` and `010`, `invalid/contract/023`, `valid/run-report/010`), `schema_valid` was confirmed the same way, a throwaway script ran CHK-024, CHK-025, CHK-026, CHK-028 and CHK-030 on the contracts, and the remaining checks were established by inspection. For the six fixtures added with the decision of ADR-0006 (`valid/contract/011` to `014`, `invalid/contract/024` and `025`), `schema_valid` was confirmed the same way, and CHK-023 was run on every contract and baseline fixture by a throwaway implementation of the rule-line grammar. For `valid/run-report/011`, added with ADR-0025, `schema_valid` was confirmed the same way and the checks were established by inspection. For the six fixtures of ADR-0006, CHK-019, CHK-022, CHK-025 and CHK-027 were also established by inspection.

The exact commands, tool versions and output summary are recorded in the pull request description that introduced the fixtures. None of this is a Pat Stack validator: no skill can claim core 0.1 conformance until a validator and a behavioural harness exist (PS-CNF-001, ADR-0003).

## Changing a schema

- Change an enumeration or identifier pattern only in `common.schema.json`, and change `core/GLOSSARY.md` in the same pull request (CHK-060).
- Add one fixture per new mechanism, valid or invalid, and its `EXPECTATIONS.json` entry; never rename an existing fixture, because other documents cite fixtures by path.
- Keep every new property's `$comment` citing the requirement that owns it, and name any new rule JSON Schema cannot express in the schema's top-level `$comment` with its check.
- A change of shape is a change of the core version, and every `$id` and schema tag moves together (PS-GEN-006, proposed in ADR-0015).
