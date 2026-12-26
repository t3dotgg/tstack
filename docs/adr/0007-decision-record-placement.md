---
patstack: decision-record/0.1
id: ADR-0007
kind: choice
status: proposed
origin: drafted
title: Decision record placement
topic: patstack.decision-record-placement
statement: >-
  Decision records are stored as patstack-decision fenced blocks in the body of
  the information contract or baseline that owns their topic, one record per
  block.
question: Where do decision records sit within a scope?
options:
  - id: fenced-blocks
    label: patstack-decision fenced blocks in the body of the owning contract
    summary: >-
      Records sit next to the rules people read, in the one file of their
      contract type, and are extracted by a line scan.
  - id: front-matter-array
    label: A decisions array in contract front matter
    summary: >-
      All records in one structured array at the top of the file.
  - id: file-per-record
    label: One Markdown file per record in a decisions directory
    summary: >-
      Each record is its own file, in a directory per scope and contract type.
recommended: fenced-blocks
rationale: >-
  Policy stays visible where people read it, there is one file per contract
  type, and extraction is a line scan; a front matter array buries decisions in
  metadata, and one file per record fragments policy and needs a directory
  convention per scope.
assumptions:
  - A contract holds no more than roughly 50 decision records.
---

# ADR-0007: Decision record placement

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- A decision record is a structured, attributable record of one choice, command or exception, keyed by topic ([`core/DECISION-RECORDS.md`](../../core/DECISION-RECORDS.md)). Records are how answers are reused, conflicts detected mechanically and drift tracked.
- Records exist at every persistent scope (repository, user, team and organization profiles, reference standards), so whatever placement is chosen is used everywhere by one parser.
- Contracts also hold rule lines ([ADR-0006](0006-contract-representation.md)); a reader should see rules and decisions of one contract type together.
- Repository contracts are reviewed in pull requests. A placement that shows a new or superseding record as a readable diff next to the rules it affects makes review easier.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.11 shows a "Project Decisions" section of plain bullets and an "Approved Exceptions" section inside the repository contract, and mentions that structured data "could eventually be represented in YAML or JSON associated with the Markdown document". INTENT s.17 recommends that decision persistence be "Approved, scoped and version-controlled". None of them fixes where structured records sit. No earlier ADR decides this.

## Question

Where do decision records sit within a scope?

## Options

### Option A: `patstack-decision` fenced blocks in the body of the owning contract (`fenced-blocks`)

Each record is a top-level fenced block with the info string `patstack-decision`, holding one YAML-subset mapping, conventionally under `## Decisions` (exceptions under `## Exceptions`). The block grammar is part of the extraction grammar ([`core/INFORMATION-CONTRACTS.md`](../../core/INFORMATION-CONTRACTS.md), PS-CNT-006, PS-CNT-013).

- Consequences: rules and records of one contract type live in one file at each scope root; a pull request diff shows each new record in place; extraction is a line scan for fences, then one YAML parse per block; Markdown renderers show the record as a readable code block.
- Risks: a contract with many records becomes long; a mis-fenced block (tildes, indentation, inside a list or blockquote) has to be rejected rather than ignored, which the grammar does; editors do not validate YAML inside code blocks.

### Option B: A `decisions` array in contract front matter (`front-matter-array`)

All records sit in one array in the front matter.

- Consequences: one YAML parse reads every record; schema validation of the whole front matter covers records too.
- Risks: decisions are buried in metadata above the prose, where reviewers skim; front matter grows long and its diffs become hard to read; the front matter mixes document identity with policy content.

### Option C: One Markdown file per record in a decisions directory (`file-per-record`)

Each record is a file, for example `decisions/review/REV-004.md`, at each scope.

- Consequences: small files, clean per-record history, no long documents.
- Risks: policy is fragmented across many files; each scope needs a directory convention and the topic-to-file mapping is no longer a pure function of the topic; a reader of `REVIEW.md` no longer sees the decisions that govern it.

## Other option

The maintainer may describe a different placement, for example records in blocks but in a fixed final section only. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. Policy stays visible where people read it, every scope uses one file per contract type, and extraction stays a line scan. Option B buries decisions in metadata and bloats front matter; option C fragments policy and needs a directory convention per scope. The assumption recorded in the front matter is the trigger to revisit: if a contract passes roughly 50 records, option C or a split per subject becomes worth reconsidering.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/INFORMATION-CONTRACTS.md` (area CNT) owns the fence grammar and the conventional sections; `core/DECISION-RECORDS.md` (area DEC) owns record fields and the one-effective-record-per-topic rule.
- `core/EXECUTION-PRINCIPLES.md` (area EXE) reads `command` records' argv from these blocks.
- `schemas/decision-record.schema.json` validates each block; ADRs reuse the same record format as front matter ([README](README.md)).
- Choosing option B or C would change the extraction grammar, the contract schema and every document fixture that holds records.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-CNT-005, PS-CNT-006, PS-CNT-013, PS-CNT-014
- PS-DEC-002, PS-DEC-005
- PS-EXE-005
