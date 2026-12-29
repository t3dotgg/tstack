# Pat Stack Core

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-GEN
- Depends on proposed ADRs: ADR-0015, ADR-0019, ADR-0023

## Purpose

*Informative.* This document explains how to read and cite the Pat Stack core: which documents make it up, how their requirements are written, identified, tagged and marked, and which data conventions every schema, fixture and data document follows. It is the first document to read before any other file under `core/`; the terms it uses are defined in [GLOSSARY](GLOSSARY.md).

## Scope

This document owns:

- the conventions of the core: normative language, requirement IDs and areas, verification tags, proposed markers, the status block and the document skeleton (section [Conventions](#conventions));
- the data conventions shared by every schema and data document (section [Data conventions](#data-conventions));
- the schema tag rule (section [Schema tags](#schema-tags));
- the single core version (section [Core versioning](#core-versioning)).

It cites, and never restates:

- the compatibility rule and the core in force (PS-PKG-008, [SKILL-PACKAGE](SKILL-PACKAGE.md));
- the recognition of Pat Stack documents by their schema tag (PS-KNR-002, [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md));
- the evaluation date and the run context (PS-KNR-013);
- the conventions of Pat Stack tools (PS-EXE-011, [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md)).

## Status

Core 0.1 as a whole is a draft. Apart from what ADR-0006 decides about document representation, ADR-0008 about the skill manifest and ADR-0025 about invalid organization baselines, it is a proposal: its normative text states what the core would require if the proposed architecture decision records (ADRs) it depends on were approved. Only eight ADRs record decisions:

| ADR | Decision |
|---|---|
| [ADR-0001](../docs/adr/0001-licence.md) | The project is distributed under the MIT licence with a dual copyright notice. |
| [ADR-0002](../docs/adr/0002-quarantine-tstack-prior-art.md) | The forked tstack skills are quarantined, untouched, under `reference/tstack/` as non-conforming prior art; `skills/` is reserved for conforming skills. |
| [ADR-0003](../docs/adr/0003-specification-only-foundation.md) | The foundation phase ships specifications, JSON Schemas and example fixtures only, with no committed executable tooling. That phase is over. |
| [ADR-0004](../docs/adr/0004-repository-layout.md) | The repository contains only directories with content; each later directory is added by the phase that needs it. |
| [ADR-0005](../docs/adr/0005-tooling-language.md) | Pat Stack's tools are written in TypeScript on Node LTS, and the shared runtime is built before the reference skills. |
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Information contracts and baselines are Markdown with YAML-subset front matter; in `## Rules`, plain bullets are guidance and labelled ones are rules. |
| [ADR-0008](../docs/adr/0008-manifest-format.md) | A skill declares its manifest in `patstack.yaml`, with its topics declared and the `resolve` and `persist` stages fixed to the core procedure. |
| [ADR-0025](../docs/adr/0025-invalid-organization-baselines.md) | An invalid organization baseline blocks the run in `discover`. |

Every other ADR is proposed. No behavioural harness exists yet, and the validator in `tools/` is partial, so no skill can claim conformance to core 0.1 (PS-CNF-001, [CONFORMANCE](CONFORMANCE.md) section 11). The core version stays `0.x` while any ADR the core depends on is proposed.

## Conventions

Every normative core document links to this section instead of repeating it.

### Normative language

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY" and "OPTIONAL" in the documents under `core/` are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119), [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals, as shown here.

Normative documents never write the keywords "MUST" and "SHOULD" in lowercase, so that a search for the capitalized forms finds every requirement; where plain English needs the idea, the text says "needs to" or is restructured. Other lowercase words such as "may", "optional" or "recommended" carry their ordinary English meaning and never state a requirement. A requirement names its subject explicitly: "The agent MUST", "The skill MUST NOT", "A conforming validator MUST".

### Normative and informative text

- Every document under `core/` is normative except where a section or example is labelled *Informative*. The Purpose section of each core document and every Examples section are informative.
- `README.md`, `MANIFESTO.md`, `skills/README.md`, `schemas/README.md` and everything under `docs/` are informative. They contain no capitalized key words except inside quoted requirements.
- `docs/INTENT.md` records the author's intent. It is not a set of approved decisions, and the core cites it only as background.
- Where an informative text and a normative requirement disagree, the requirement governs.

### Requirements

Each requirement is written as one paragraph or list item: the bold requirement ID, one verification tag, then the requirement text, ending with a proposed marker when one applies (PS-GEN-002, PS-GEN-003). For example:

```
**PS-<AREA>-<NNN>** [trace] The agent MUST <do something observable in a run>. (proposed: ADR-NNNN)
```

**PS-GEN-001** [static] Every requirement ID MUST have the form `PS-<AREA>-<NNN>`, where `<AREA>` is an area of the area table below and `<NNN>` is three zero-padded digits; requirement IDs MUST be unique across the core and MUST NOT be renumbered or reused.

**PS-GEN-002** [static] Each requirement MUST be exactly one paragraph or list item that starts with its bold requirement ID followed by exactly one verification tag.

Numbering and ownership:

- Each area is owned by exactly one document, and only that document defines requirements in it. `core/GLOSSARY.md` and `core/CORE-INSTRUCTIONS.md` define no requirements.
- In every area, IDs `001` to `049` are reserved for the anchor requirements: the foundational requirements whose meaning was fixed when the area was created. Their wording may be refined; their meaning may not. Further requirements are numbered from `050` upward, in the owning document only.
- A citation from one document to another targets an anchor requirement ID. To point at anything else, a document links the section heading.
- A withdrawn requirement keeps its ID, and its text is replaced by "Withdrawn in core X.Y."

| Area | Owning document | Subject |
|---|---|---|
| `GEN` | [core/README.md](README.md) | Conventions, data conventions, schema tags, core version |
| `SKL` | [core/SKILL-CONTRACT.md](SKILL-CONTRACT.md) | Lifecycle, modes, stage statuses, outcomes, author obligations |
| `PKG` | [core/SKILL-PACKAGE.md](SKILL-PACKAGE.md) | Package layout, manifest, compatibility, core instruction delivery, adapters |
| `CNT` | [core/INFORMATION-CONTRACTS.md](INFORMATION-CONTRACTS.md) | Contract and baseline formats, extraction grammar |
| `DEC` | [core/DECISION-RECORDS.md](DECISION-RECORDS.md) | Decision records, statuses, stores per scope |
| `KNR` | [core/KNOWLEDGE-RESOLUTION.md](KNOWLEDGE-RESOLUTION.md) | Run context, discovery, loading, resolution |
| `AUT` | [core/AUTHORITY.md](AUTHORITY.md) | Authority, trust, precedence, conflicts, approvals, write rights |
| `INT` | [core/INTERACTION-PROTOCOL.md](INTERACTION-PROTOCOL.md) | Questions, rendering, persistence offers, non-interactive behaviour |
| `BST` | [core/BOOTSTRAP-PROTOCOL.md](BOOTSTRAP-PROTOCOL.md) | Bootstrap of a missing primary contract |
| `EXE` | [core/EXECUTION-PRINCIPLES.md](EXECUTION-PRINCIPLES.md) | Mechanism order, core reads, commands, effects, evidence, secrets |
| `DRF` | [core/GOVERNANCE-DRIFT.md](GOVERNANCE-DRIFT.md) | Drift, knowledge gaps, migrations |
| `RPT` | [core/RUN-REPORT.md](RUN-REPORT.md) | Run report fields, invariants, run summary |
| `CNF` | [core/CONFORMANCE.md](CONFORMANCE.md) | Static checks, behavioural scenarios, rubric items, verdicts |

### Verification tags

Every requirement carries exactly one verification tag, which states how conformance to it is decided:

| Tag | Decided by |
|---|---|
| `[static]` | A conventional program, from files at rest (schemas, file conventions, cross-references), without running a skill. |
| `[trace]` | A conventional program, after a run, from the run report corroborated by the filesystem diff, the command log and the extracted question blocks (PS-CNF-007). No LLM judges it. |
| `[judged]` | Rubric-graded evaluation by a human or by an LLM other than the agent under test. Every `[judged]` requirement names, in the same paragraph, its mechanical floor (a `[trace]` anchor requirement) and the rubric item that grades it. |

`[judged]` requirements are kept to a minimum, and a search for requirement paragraphs tagged `[judged]` lists exactly what is only behaviourally testable. The checks, scenarios and rubric items that verify each requirement are catalogued in [CONFORMANCE](CONFORMANCE.md).

### Proposed markers

Of the approved ADRs, only ADR-0006, ADR-0008 and ADR-0025 settle requirements: those listed in their `## Consequences`, as far as they concern document representation, the skill manifest and invalid organization baselines. Every other normative sentence of core 0.1 is a proposal, whether or not it carries a marker. The proposed marker does not say whether a requirement is proposed; it says which undecided ADRs would change it.

**PS-GEN-003** [static] A requirement that depends in any part on a proposed ADR MUST end with the marker `(proposed: ...)` listing every such ADR, comma-separated in ascending order, for example `(proposed: ADR-0009, ADR-0010)`.

Dependence includes using a term, format, location, field or variable that a proposed ADR defines. Each ADR lists, under its `## Dependent requirements` heading, exactly the requirements whose marker names it (CHK-061). No core document cites a source that is not committed to this repository (CHK-066).

### Status block

**PS-GEN-004** [static] Every core document MUST start with the standard status block: the title heading, then the list items `Status`, `Normative`, `Core version`, `Requirement area` and `Depends on proposed ADRs`, in that order.

```
# <Title>

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-<AREA>
- Depends on proposed ADRs: ADR-NNNN, ADR-NNNN
```

While core 0.1 is a draft, `Status` is `Draft` in every core document. A normative document that defines no requirements states `Requirement area: none`. An informative document states `Normative: no` and omits the `Requirement area` line. `Depends on proposed ADRs` lists, in ascending order, every proposed ADR named in the document's markers or on which its content depends, or `none`.

### Document skeleton

A normative core document has these sections, in order: Purpose (informative); Scope (what it owns and what it cites); Conventions (a link to this section); its normative sections; Requirements index (ID, tag, one-line summary, verifying checks, scenarios or rubric items); Examples (labelled *Informative*); Related ADRs (ID, title, status). A document with nothing to put in a section says so in one line rather than omitting the heading.

### Citations and ownership

- A rule is stated in exactly one document: the one the area table or that document's Scope section names as its owner. Every other document cites the rule by requirement ID ("per PS-AUT-004") or links its section, with at most one paraphrasing sentence.
- A shared table that another document reproduces is identified as a copy, names its owner, and is governed by the owner's version if the two differ.
- Terms are defined only in [GLOSSARY](GLOSSARY.md). One concept has one name; no synonym is introduced. The forbidden synonyms are listed in [GLOSSARY, Forbidden synonyms](GLOSSARY.md#forbidden-synonyms).

### Machine identifiers and spelling

**PS-GEN-005** [static] Machine identifiers in core documents, schemas and fixtures MUST match `schemas/common.schema.json` exactly, and `core/GLOSSARY.md` MUST list identical enumeration values in the same order.

- Machine identifiers appear in code font, spelled exactly as in `schemas/common.schema.json`, which is the only machine definition of each enumeration and pattern. Prose may use the human term from the glossary.
- Every enumeration value is kebab-case.
- The core is written in Canadian English: behaviour, organization, licence (noun) and license (verb), catalogue, favour, honour, centre, judgment; verbs in -ize (organize, recognize, specialize). It uses no em dashes, no en dashes and no emoji; ranges are written with "to".
- Worked examples may use the reference skills of INTENT Phase 3, after the Phase 2 shared runtime: `code-review` (`REVIEW.md`), `grill-with-me` (`GRILLING.md`) and `architecture` (`ARCHITECTURE.md`). They are labelled *Informative* and imply no file under `skills/`.

## Data conventions

These conventions apply to every schema under `schemas/`, every fixture under `schemas/fixtures/`, and every Pat Stack data document: skill manifests, information contracts, baselines, decision records and run reports.

### Schemas and serialization

- Every schema is a JSON Schema draft 2020-12 document. Its `$id` scheme is described in [schemas/README.md](../schemas/README.md) (proposed, ADR-0015).
- Schemas validate the data model only, so the same schema validates an instance authored in YAML or in JSON. Skill manifests are YAML (ADR-0008, approved); contract, baseline and standalone decision record metadata is YAML front matter (ADR-0006, approved); run reports are JSON (ADR-0019, ADR-0023). An instance carrying the same data in JSON validates identically.
- Rules that JSON Schema cannot express are static checks, catalogued in [CONFORMANCE](CONFORMANCE.md) and named in the `$comment` of the schema concerned.

### The Pat Stack YAML subset

The Pat Stack YAML subset (ADR-0006, approved) is YAML 1.2 restricted to the core schema, with:

- no anchors, aliases, tags, merge keys or multi-document streams;
- duplicate mapping keys treated as an error;
- mapping keys that are strings.

A parser that applies YAML 1.1 rules (timestamps, `yes`, `no`, `on` and `off` as booleans, sexagesimal numbers) is non-conforming. The normative reading of any YAML input is its YAML 1.2 core-schema result, and fixtures pin that result (see [Examples](#examples)). Quoting versions and dates is recommended anyway, so that documents survive tools outside Pat Stack that apply YAML 1.1 rules.

**PS-GEN-008** [static] YAML input MUST conform to the Pat Stack YAML subset, and a conforming reader MUST produce its YAML 1.2 core-schema result.

### Types, closure and paths

**PS-GEN-009** [static] Data objects MUST be closed: every key that the schema does not define MUST match `^x-` and MUST appear only in an object whose schema admits extension keys (the top level of each kind and decision record objects).

**PS-GEN-013** [trace] Extension keys MUST NOT affect authority, trust, scope, status or any core invariant: removing every `x-` key from every input of a run MUST leave its resolutions, questions, writes and outcome unchanged.

**PS-GEN-010** [static] Versions and dates MUST be strings constrained by `pattern`; a schema or check MUST NOT rely on the `format` keyword, which draft 2020-12 treats as an annotation. Every date MUST be a day that exists in the calendar, which the `pattern` does not decide and static checks do.

**PS-GEN-011** [static] Paths inside data documents MUST be POSIX paths, relative, and free of `..` segments.

### Dates and determinism

Every date in a data document is a UTC calendar date in the `date` pattern. Time enters a run only through the evaluation date ([GLOSSARY](GLOSSARY.md#evaluation-date), PS-KNR-013); tools take it as an input (PS-EXE-011), so the same inputs always give the same result.

### Decision records for the framework itself

The framework's own decisions are ADRs under `docs/adr/`, and each ADR's front matter is a standalone decision record ([DECISION-RECORDS](DECISION-RECORDS.md); process in [docs/adr/README.md](../docs/adr/README.md)).

**PS-GEN-012** [static] Every ADR's front matter MUST be a valid decision record; a `proposed` ADR MUST have at least two options, a `recommended` option and a `rationale`; an `approved` ADR MUST have `selected`, `value`, `approved_by` and `approved_on` and MUST record a decision the human maintainer made, either answered as a question (`origin: asked`) or stated by the human and cited in its `## Context` (`origin: authored`).

## Schema tags

A standalone Pat Stack data document identifies itself with one key, `patstack`, whose value is `<kind>/<core-version>`. The kinds are:

| Kind | Schema | Document |
|---|---|---|
| `skill-manifest` | `schemas/skill-manifest.schema.json` | The skill manifest ([SKILL-PACKAGE](SKILL-PACKAGE.md)) |
| `contract` | `schemas/contract.schema.json` | Information contract front matter ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md)) |
| `baseline` | `schemas/baseline.schema.json` | Baseline front matter ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md)) |
| `decision-record` | `schemas/decision-record.schema.json` | A standalone decision record, such as ADR front matter ([DECISION-RECORDS](DECISION-RECORDS.md)) |
| `run-report` | `schemas/run-report.schema.json` | A run report ([RUN-REPORT](RUN-REPORT.md)) |

Decision records embedded in a contract or baseline omit the tag, because the enclosing document carries it ([DECISION-RECORDS](DECISION-RECORDS.md)). `schemas/common.schema.json` holds shared definitions only and validates no document on its own.

**PS-GEN-007** [static] Every standalone Pat Stack data document MUST carry the schema tag `patstack: <kind>/<core-version>`, and its kind MUST select the schema that validates it. (proposed: ADR-0015)

Whether a file is a Pat Stack document at all is decided by its schema tag (PS-KNR-002); a file without a valid tag is content, not knowledge.

## Core versioning

The core documents under `core/` and the schemas under `schemas/` are released together under one core version, a `MAJOR.MINOR` string. This release is `0.1` (proposed, ADR-0015).

**PS-GEN-006** [static] The core documents and the schemas MUST share one `MAJOR.MINOR` core version. (proposed: ADR-0015)

- The core version appears in the status block of every core document, in every schema tag, and in every schema `$id`.
- Skills, reference standards and baselines carry their own SemVer versions, independent of the core version.
- When a document is compatible with a core version, and which core version is in force for a run, is defined by PS-PKG-008. How incompatible documents are handled is defined by PS-KNR-019, and migrations by PS-DRF-010.

## Document map

Recommended reading order: [GLOSSARY](GLOSSARY.md), [SKILL-CONTRACT](SKILL-CONTRACT.md), [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md), [AUTHORITY](AUTHORITY.md), then the rest in the order below.

| Document | Area | Normative | Owns | Status |
|---|---|---|---|---|
| [README.md](README.md) | `GEN` | yes | Conventions, data conventions, schema tags, core version | Draft |
| [GLOSSARY.md](GLOSSARY.md) | none | yes (definitions only) | Term definitions and identifier spellings | Draft |
| [SKILL-CONTRACT.md](SKILL-CONTRACT.md) | `SKL` | yes | Lifecycle, stage sequence, modes, stage statuses, skip reasons, outcome, invariants, author obligations, nested runs | Draft |
| [SKILL-PACKAGE.md](SKILL-PACKAGE.md) | `PKG` | yes | Package layout, manifest semantics, topic declarations, compatibility, core in force, core instruction delivery, adapters, installation independence | Draft |
| [INFORMATION-CONTRACTS.md](INFORMATION-CONTRACTS.md) | `CNT` | yes | Contract and baseline formats, extraction grammar, rule lines, guidance, item ids, record placement, filenames, reserved contract types | Draft |
| [DECISION-RECORDS.md](DECISION-RECORDS.md) | `DEC` | yes | Record fields, kinds, statuses, supersession, stores per scope, approver identity, contract creation | Draft |
| [KNOWLEDGE-RESOLUTION.md](KNOWLEDGE-RESOLUTION.md) | `KNR` | yes | Run context, discovery order, containment, recognition, trusted-revision mechanics, effective items, resolution, lookup | Draft |
| [AUTHORITY.md](AUTHORITY.md) | `AUT` | yes | Authority levels, authority by source, precedence, conflicts, trust, exceptions, deviations, untrusted content, write rights, approvals, threat model | Draft |
| [INTERACTION-PROTOCOL.md](INTERACTION-PROTOCOL.md) | `INT` | yes | Question kinds, structure, rendering, option ids, approval answers, persistence offer, non-interactive behaviour | Draft |
| [BOOTSTRAP-PROTOCOL.md](BOOTSTRAP-PROTOCOL.md) | `BST` | yes | Bootstrap steps, proposal content, provenance, observed practices, approval outcomes, repair | Draft |
| [EXECUTION-PRINCIPLES.md](EXECUTION-PRINCIPLES.md) | `EXE` | yes | Mechanism order, determinism map, core reads, commands, effects, evidence, finding basis, success claims, secrets, tool conventions | Draft |
| [GOVERNANCE-DRIFT.md](GOVERNANCE-DRIFT.md) | `DRF` | yes | Drift codes, knowledge-gap codes, detection, response, acknowledgement, migrations | Draft |
| [RUN-REPORT.md](RUN-REPORT.md) | `RPT` | yes | Run report fields, invariants, delivery, operator identity, run summary | Draft |
| [CONFORMANCE.md](CONFORMANCE.md) | `CNF` | yes | Static checks, behavioural scenarios, rubric items, applicability, verdicts | Draft |
| [CORE-INSTRUCTIONS.md](CORE-INSTRUCTIONS.md) | none | yes (derived) | Nothing: the agent-facing condensation of the core, introducing no requirement | Draft |

Outside `core/`:

- [`schemas/`](../schemas/README.md) holds the six JSON Schemas, the fixtures and their expectations, released with the core under the same core version.
- [`docs/adr/`](../docs/adr/README.md) holds the architecture decision records and the process by which a proposed ADR becomes approved.
- [`docs/AUTHORING-GUIDE.md`](../docs/AUTHORING-GUIDE.md) walks a skill author through the core (informative).

## Dependency on proposed ADRs

Each row names a proposed ADR and the requirement areas in which at least one requirement carries its proposed marker, in the order of the area table. The exact requirement list for each ADR is its `## Dependent requirements` section, which CHK-061 compares with the markers; where this table and those sections differ, the markers govern.

| ADR | Title | Areas with marked requirements |
|---|---|---|
| [ADR-0007](../docs/adr/0007-decision-record-placement.md) | Decision record placement | `CNT`, `DEC`, `EXE` |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | `SKL`, `PKG`, `CNT`, `DEC`, `KNR`, `AUT`, `EXE` |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | `KNR`, `AUT`, `INT`, `BST`, `EXE`, `DRF` |
| [ADR-0011](../docs/adr/0011-trusted-revision.md) | Trusted revision | `SKL`, `KNR`, `AUT`, `INT`, `EXE` |
| [ADR-0012](../docs/adr/0012-exceptions.md) | Exceptions | `DEC`, `KNR`, `AUT`, `DRF` |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | `CNT`, `KNR`, `AUT`, `INT`, `BST`, `EXE`, `DRF` |
| [ADR-0014](../docs/adr/0014-core-instruction-delivery.md) | Core instruction delivery | `PKG`; the canonical block of [CORE-INSTRUCTIONS](CORE-INSTRUCTIONS.md) |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | `GEN`, `PKG`, `KNR`, `DRF` |
| [ADR-0016](../docs/adr/0016-contract-migrations.md) | Contract migrations | `KNR`, `BST`, `DRF` |
| [ADR-0017](../docs/adr/0017-agent-adapters.md) | Agent adapters | `PKG`, `INT` |
| [ADR-0018](../docs/adr/0018-behavioural-evaluation.md) | Behavioural evaluation | `CNF` |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | `SKL`, `DEC`, `KNR`, `AUT`, `INT`, `BST`, `EXE`, `RPT`, `CNF` |
| [ADR-0020](../docs/adr/0020-host-memory-files.md) | Host memory files | `KNR`, `AUT` |
| [ADR-0021](../docs/adr/0021-shared-vendor-filenames.md) | Shared vendor filenames | `CNT` |
| [ADR-0022](../docs/adr/0022-question-rendering-and-limits.md) | Question rendering and limits | `INT`, `RPT`, `CNF` |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | `SKL`, `DEC`, `KNR`, `AUT`, `INT`, `BST`, `EXE`, `RPT`, `CNF` |
| [ADR-0024](../docs/adr/0024-profile-applicability.md) | Profile applicability | `KNR` |

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-GEN-001 | static | Requirement IDs are well formed, unique, never renumbered or reused. | CHK-061 |
| PS-GEN-002 | static | One requirement per paragraph or list item, with bold ID and one tag. | CHK-061 |
| PS-GEN-003 | static | Requirements depending on proposed ADRs carry a complete proposed marker. | CHK-061, CHK-066 |
| PS-GEN-004 | static | Every core document starts with the status block. | CHK-065 |
| PS-GEN-005 | static | Machine identifiers match `common.schema.json`; the glossary lists identical enumerations. | CHK-060 |
| PS-GEN-006 | static | Core documents and schemas share one core version. | CHK-060 |
| PS-GEN-007 | static | Standalone data documents carry the schema tag; the kind selects the schema. | CHK-002, CHK-020, CHK-025 |
| PS-GEN-008 | static | YAML input follows the YAML subset with YAML 1.2 core-schema results. | CHK-002, CHK-020 |
| PS-GEN-009 | static | Data objects are closed; extra keys start with `x-`. | CHK-011 |
| PS-GEN-010 | static | Versions and dates are pattern-constrained strings; `format` is never relied on; every date exists in the calendar. | CHK-002, CHK-020, CHK-025, CHK-053 |
| PS-GEN-011 | static | Paths in data documents are POSIX, relative, without `..`. | CHK-005, CHK-050 |
| PS-GEN-012 | static | ADR front matter is a valid decision record with the proposed or approved fields. | CHK-064 |
| PS-GEN-013 | trace | Extension keys change no resolution, question, write or outcome. | SCN-039 |

## Examples

*Informative.*

### YAML 1.2 core-schema results

| YAML source | Result under the subset | Consequence |
|---|---|---|
| `approved_on: 2026-12-03` | the string `"2026-12-03"` | Passes the `date` pattern. |
| `approved_on: "2026-12-03"` | the string `"2026-12-03"` | Passes the `date` pattern; the portable form. |
| `required: no` | the string `"no"` | Fails a `boolean` field; write `required: false`. |
| `version: 1.0` | the number `1.0` | Fails every `string` field; write `version: "1.0.0"`. |
| `version: "1.0.0"` | the string `"1.0.0"` | Passes the `semver` pattern. |
| `base: &defaults {...}` | rejected | Anchors and aliases are outside the subset. |
| a mapping with `id` twice | rejected | Duplicate keys are an error. |

### Schema tags

```yaml
patstack: skill-manifest/0.1     # a skill manifest following core 0.1
patstack: contract/0.1           # information contract front matter
patstack: decision-record/0.1    # a standalone decision record, such as an ADR
```

A document tagged `contract/0.2` is a Pat Stack document of kind `contract`; whether a run can use it is decided by PS-PKG-008 and PS-KNR-019, not by this document.

### Reading a requirement

```
**PS-<AREA>-<NNN>** [judged] The agent MUST <behaviour only judgment can assess>. Floor: PS-<AREA>-<NNN>. Rubric: RUB-<NNN>.
```

The bold ID says who owns the requirement (its area), the tag says how it is verified, the floor names the mechanical requirement asserted separately, and the rubric item names the grading criteria in [CONFORMANCE](CONFORMANCE.md).

## Related ADRs

| ID | Title | Status |
|---|---|---|
| [ADR-0001](../docs/adr/0001-licence.md) | Licence | Approved |
| [ADR-0002](../docs/adr/0002-quarantine-tstack-prior-art.md) | Quarantine of tstack prior art | Approved |
| [ADR-0003](../docs/adr/0003-specification-only-foundation.md) | Specification-only foundation | Approved |
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Approved |
| [ADR-0008](../docs/adr/0008-manifest-format.md) | Manifest format | Approved |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
