---
patstack: decision-record/0.1
id: ADR-0006
kind: choice
status: approved
origin: asked
title: Contract representation
topic: patstack.contract-representation
statement: >-
  Information contracts and baselines are Markdown documents with front matter
  in the Pat Stack YAML subset (YAML 1.2 core schema; no anchors, aliases,
  tags, merge keys or multi-document streams; duplicate keys rejected). In the
  Rules section, a list item with an id and an RFC 2119 keyword is a rule and
  a plain list item is guidance; list markers, nesting and line wrapping are
  free, and a malformed label makes the document invalid. One extraction
  grammar defines the reading.
question: How are information contracts and baselines represented and parsed?
options:
  - id: markdown-yaml-subset
    label: Markdown, YAML-subset front matter, rule lines and an exact extraction grammar
    summary: >-
      One human-first file; identity, rules and records extracted mechanically
      by one grammar; the YAML subset removes the features that make parsers
      disagree.
  - id: markdown-sidecar
    label: Markdown plus a sidecar YAML or JSON file
    summary: >-
      Prose in Markdown, every machine-readable field in a separate structured
      file next to it.
  - id: pure-yaml
    label: Pure YAML documents
    summary: >-
      The whole contract is structured data, with prose carried in string
      fields.
  - id: markdown-headings-only
    label: Markdown with heading conventions only
    summary: >-
      INTENT s.11 as written: sections by heading, rules as ordinary bullets,
      no extraction grammar.
  - id: markdown-full-yaml
    label: As the first option, with full YAML 1.2 instead of a subset
    summary: >-
      Same document model, but front matter may use any YAML 1.2 feature,
      including anchors, aliases and tags.
recommended: markdown-yaml-subset
rationale: >-
  One human-first file, mechanically extractable identity and rules, keywords
  people already know, and no new configuration language; the subset removes
  the YAML features that make two parsers disagree.
selected: other
other: >-
  Option A, relaxed. Plain bullets are valid and count as guidance; an id and
  a keyword are added only to a rule that has to be enforced, waived or
  tracked; list markers and wrapped lines are free; a broken label is still
  an error, never silently read as guidance.
value: markdown-optional-labels
approved_by: Patrick Chouinard
approved_on: "2026-12-25"
---

# ADR-0006: Contract representation

## Status

Approved on 2026-12-25 by Patrick Chouinard, with an option of the maintainer's choosing rather than the recommended one. Proposed on 2026-12-03 as an agent's draft; the maintainer answered its question, so the record carries `origin: asked` ([process](README.md#process)). Not superseded.

## Context

- An information contract (for example `REVIEW.md`) holds a project's rules and decisions for one contract type; a baseline holds a team's or organization's, or a skill's reference standard. Both are read by humans, edited in pull requests, and consumed by agents and, later, by deterministic tools.
- Tools need to recognize a document, validate its identity and status, extract each rule with its force, and extract each decision record, without an LLM (PS-CNF-008).
- YAML parsers disagree in ways that matter for validation: YAML 1.1 parsers turn `no` and `off` into booleans, unquoted dates into timestamps and `1:30` into a number; many parsers keep the last of two duplicate keys silently; anchors, aliases and merge keys are supported unevenly (merge keys exist only as a YAML 1.1 type). A document that two conforming tools read differently cannot carry policy.
- Markdown also has ambiguities: list markers, indented code, setext headings, fences opened with tildes or inside list items and blockquotes. Without a defined grammar, a rule or a record can be silently skipped by one reader and applied by another.
- Vendor review tools read some of the same filenames as plain Markdown instructions ([ADR-0021](0021-shared-vendor-filenames.md)); a representation that keeps the body readable as prose keeps that option open.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.11 proposes a `REVIEW.md` with YAML front matter (`patstack_contract`, `schema_version`, `baseline_version`, `status`) and headed sections, and says structured data "could eventually be represented in YAML or JSON associated with the Markdown document", while avoiding "a complex configuration language during the first implementation". INTENT s.17 recommends "Markdown with validated YAML front matter". Neither fixes a parsing grammar or a YAML dialect. No earlier ADR decides this.

## Question

How are information contracts and baselines represented and parsed?

## Options

### Option A: Markdown, YAML-subset front matter, rule lines and an exact extraction grammar (`markdown-yaml-subset`)

A contract or baseline is one UTF-8 Markdown file. Its front matter is a mapping in the Pat Stack YAML subset: YAML 1.2 core schema only; no anchors, aliases, tags, merge keys or multi-document streams; duplicate keys rejected; string keys. Rules are single-line list items in the `## Rules` section, each with an item id and a keyword, for example:

```
- [REV-002] MUST: Every public API change includes regression tests.
```

Decision records are fenced blocks ([ADR-0007](0007-decision-record-placement.md)). One extraction grammar fixes encoding, line endings, front matter delimiters, headings, fences, rule lines and heading slugs; any deviation makes the document invalid rather than partly read. The grammar is owned by [`core/INFORMATION-CONTRACTS.md`](../../core/INFORMATION-CONTRACTS.md) (PS-CNT-013); the subset by [`core/README.md`](../../core/README.md) (PS-GEN-008).

- Consequences: a human reads and edits one file; identity, status, rules with their force, and records are extracted by a line scan plus one YAML parse; RFC 2119 keywords are already familiar to engineers; the same parser serves contracts, baselines, templates, reference standards and manifests ([ADR-0008](0008-manifest-format.md)).
- Risks: authors must learn the rule-line form (one line per rule, no nested bullets in `## Rules`); a stray formatting habit invalidates the whole document, which is safe but can surprise; YAML 1.1 parsers in existing toolchains must not be used, and fixtures pin the YAML 1.2 results.

### Option B: Markdown plus a sidecar YAML or JSON file (`markdown-sidecar`)

`REVIEW.md` holds prose; `REVIEW.yaml` (or `.json`) holds identity, rules and records.

- Consequences: machine data is fully structured; Markdown needs no grammar.
- Risks: two files per contract that can drift apart; reviewers see policy split across files; a rule edited in prose but not in the sidecar is policy that applies without being read, or the reverse.

### Option C: Pure YAML documents (`pure-yaml`)

The whole contract is a YAML document; prose lives in string fields.

- Consequences: one parser, fully structured data, trivial extraction.
- Risks: poor human editing and review of long prose; vendor tools that read the same filename as Markdown instructions lose readable content; the very "complex configuration language" INTENT s.11 warns against.

### Option D: Markdown with heading conventions only (`markdown-headings-only`)

INTENT s.11 as written: front matter for identity, sections by heading, rules as ordinary bullets.

- Consequences: the friendliest format for authors; no new syntax.
- Risks: rules have no ids and no machine-readable force, so conflicts between rules, drift against baselines and supersession cannot be detected mechanically; two readers can disagree about which bullets are rules.

### Option E: As option A, with full YAML 1.2 instead of a subset (`markdown-full-yaml`)

Same document model, but front matter may use every YAML 1.2 feature.

- Consequences: authors familiar with anchors and aliases can reuse values.
- Risks: anchors, aliases, tags and merge keys are where conforming parsers disagree or are unsafe (alias expansion attacks); duplicate-key handling varies; nothing a contract needs requires these features.

## Other option

The maintainer may describe a different representation, for example a different keyword set or a different YAML restriction. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It keeps one human-first file per contract while making identity, rules and records mechanically extractable, uses keywords engineers already know, and introduces no new configuration language. The subset removes exactly the YAML features that make two parsers disagree, and the single grammar means a document is either read completely or rejected, never partly applied. The accepted trade-off is a stricter authoring form for rules.

## Decision

Decided by Patrick Chouinard on 2026-12-25: a relaxed form of option A (`selected: other`).

- **Unchanged from option A:** one Markdown file per contract or baseline, front matter in the Pat Stack YAML subset, decision records in fenced blocks, one extraction grammar, and a document that is read completely or rejected.
- **Plain bullets are valid.** A list item in `## Rules` without a label is guidance: the agent weighs it by judgment. A `## Rules` section holding only plain bullets is complete.
- **Labels are opt-in.** An item id and a keyword are needed only for a rule that has to be enforced, waived, cited or tracked for drift.
- **Formatting is free.** Any Markdown list marker, nesting and wrapped lines are accepted.
- **Broken labels are errors.** An item that attempts a label and gets it wrong makes the document invalid; it is never downgraded to guidance.

How the decision was reached: the maintainer first leaned towards option D, for two reasons. Plain Markdown stays readable by any agent whatever a vendor changes, and newer models do better with lighter instructions, because over-strict structure suppresses their ability to find novel solutions. Compatibility does not separate A from D, since both are Markdown with front matter. The second reason does count against option A's formatting strictness, while option D would have left no rule that exceptions, drift checks and findings could refer to, and no stated force. The relaxed form keeps option D's authoring experience by default and asks for structure only where it is used.

## Consequences

- `core/INFORMATION-CONTRACTS.md` (area CNT) owns the document model, the extraction grammar, rule lines, guidance, item-id allocation and withdrawal, required headings and baseline format.
- `core/README.md` (area GEN) owns the YAML subset and the data conventions.
- `core/SKILL-PACKAGE.md` (area PKG) validates templates and reference standards against these formats.
- `schemas/contract.schema.json` and `schemas/baseline.schema.json` validate front matter; fixtures pin YAML 1.2 results (unquoted dates and `no` are strings; an unquoted `1.0` is a number) and each grammar violation.
- Requirements in BST, KNR and DRF that read or write these documents (bootstrap proposals, exclusion of invalid sources, baseline drift) also depend on this decision and are listed below.
- Guidance has no id and no force, so it cannot be enforced, waived, cited as the basis of a finding or tracked for drift. A project that needs any of these adds a label.
- Option B, C or D would have rewritten area CNT and most document fixtures; option E would have changed only PS-GEN-008 and the YAML fixtures.
- This decision settles the representation for the following requirements, which no longer carry a proposed marker naming this ADR. Those that also depend on another proposed ADR keep its marker:
  - PS-GEN-008
  - PS-PKG-004, PS-PKG-005, PS-PKG-006
  - PS-CNT-001, PS-CNT-003, PS-CNT-004, PS-CNT-005, PS-CNT-007, PS-CNT-008, PS-CNT-009, PS-CNT-011, PS-CNT-012, PS-CNT-013, PS-CNT-014, PS-CNT-050, PS-CNT-051
  - PS-KNR-004
  - PS-BST-007, PS-BST-008, PS-BST-051
  - PS-DRF-002, PS-DRF-004
- PS-CNT-004 and PS-CNT-013 were revised to the decided option, and PS-CNT-052 was added, in the change that recorded this decision.

## Dependent requirements

None. This ADR is approved.
