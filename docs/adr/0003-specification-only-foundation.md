---
patstack: decision-record/0.1
id: ADR-0003
kind: choice
status: approved
origin: authored
title: Specification-only foundation
topic: patstack.specification-only-foundation
statement: >-
  The foundation phase ships specifications, JSON Schemas and valid and invalid
  example fixtures only; tooling may be used to check them but is never
  committed, so no skill can claim core 0.1 conformance until a validator and a
  behavioural harness exist.
question: Does the foundation phase ship executable tooling?
options:
  - id: specification-only
    label: Specifications, schemas and fixtures only
    summary: >-
      No committed executable code; writers may run off-the-shelf tools to
      check their work, but nothing they run is committed.
  - id: with-reference-validator
    label: Plus a reference validator
    summary: >-
      Also commit a static validator for manifests, contracts, records and run
      reports.
  - id: with-validator-and-skill
    label: Plus a validator and one skill
    summary: >-
      Also commit a validator and one reference skill to prove the
      specifications end to end.
recommended: specification-only
rationale: >-
  The maintainer decided this option. A committed validator would pre-empt the
  tooling language decision (ADR-0005), and a skill would pre-empt the next
  phase; the cost is that conformance cannot be claimed yet.
selected: specification-only
value: specification-only
approved_by: Patrick Chouinard
approved_on: "2026-12-03"
---

# ADR-0003: Specification-only foundation

## Status

Approved on 2026-12-03 by Patrick Chouinard. Recorded by an agent with `origin: authored` from the decision the maintainer stated; ratified when the maintainer merges the pull request that introduces this record ([process](README.md#process)). Not superseded.

## Context

- [`docs/INTENT.md`](../INTENT.md) s.16 lists the foundation's initial deliverables: README and MANIFESTO, the Skill Contract, the interaction protocol, the knowledge resolution, bootstrap, execution, drift and authority specifications, initial manifest and contract schemas, a proposed repository layout, a conformance testing strategy, and ADRs for unresolved choices. None of them is executable code.
- INTENT s.9 proposes a `tools/` directory (validators, resolver, drift detector, installer), and s.13 requires static validation to be "conventional software". Building those tools needs a language and a toolchain, which is an open question ([ADR-0005](0005-tooling-language.md)).
- INTENT s.14 warns against starting with a large catalogue of skills; the next phase uses `code-review`, `grill-with-me` and `architecture` as reference skills.
- Writers still need to know that the schemas and fixtures behave as specified, which requires running a JSON Schema validator on them.

Existing answers searched: INTENT s.16 lists deliverables but does not say whether tooling ships with them; INTENT s.17 says "Keep the core specification language-independent; select tooling language separately". No earlier ADR exists. In the working session of 2026-12-03 that commissioned the foundation phase, the maintainer stated the decision: this phase ships specifications, JSON Schemas and valid and invalid example fixtures only, with no committed executable tooling.

## Question

Does the foundation phase ship executable tooling?

## Options

### Option A: Specifications, schemas and fixtures only (`specification-only`)

The phase commits Markdown specifications, JSON Schemas, fixtures and their expectations. Writers may run any off-the-shelf validator, or a throwaway script, to check fixtures; such tooling is used, never committed, and the commands and versions used are recorded in the pull request description.

- Consequences: the specifications stay language-independent; the tooling language stays an open decision; the review surface is documents only.
- Risks: no skill can claim core 0.1 conformance until a validator and a behavioural harness exist, and every static check in the catalogue is a specification of future tooling. Fixture expectations are confirmed by an uncommitted run, so a reviewer has to repeat it to trust them.

### Option B: Plus a reference validator (`with-reference-validator`)

The phase also commits a static validator covering manifests, contracts, baselines, records and run reports.

- Consequences: fixture expectations become reproducible by anyone; static conformance can be claimed sooner.
- Risks: choosing the validator's language decides ADR-0005 by implementation rather than by decision; a validator written against draft specifications must be reworked as proposed ADRs are decided.

### Option C: Plus a validator and one skill (`with-validator-and-skill`)

The phase also commits a validator and one reference skill.

- Consequences: an end-to-end demonstration of the framework.
- Risks: everything in option B, plus a skill built on undecided proposals; it pulls the next phase forward and invites a catalogue mindset before the meta-framework is settled.

## Other option

The maintainer may describe a different scope (for example committing only the JSON Schemas' test harness). It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. The maintainer decided it; a committed validator would pre-empt ADR-0005, and a skill would pre-empt the next phase. The consequence is recorded rather than hidden: no conformance claim is possible until tooling exists.

## Decision

Option A (`specification-only`), stated by Patrick Chouinard on 2026-12-03.

## Consequences

- `core/CONFORMANCE.md` states that no validator or harness exists in this phase, so no conformance claim can be made (PS-CNF-001, section "What this phase does not ship"); every CHK, SCN and RUB item is a specification of future tooling.
- `core/EXECUTION-PRINCIPLES.md` allows core operations in core 0.x to use any conforming validator the operator supplies (determinism map).
- `schemas/README.md` explains how fixtures were verified in this phase; the pull request description records the validator command and versions.
- `README.md` (section "Status") states the consequence; `tools/`, `adapters/` and `conformance/` are not created in this phase ([ADR-0004](0004-repository-layout.md)).

## Dependent requirements

None. This ADR is approved, so no requirement carries a proposed marker naming it.
