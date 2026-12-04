---
patstack: decision-record/0.1
id: ADR-0002
kind: choice
status: approved
origin: authored
title: Quarantine of tstack prior art
topic: patstack.quarantine-tstack-prior-art
statement: >-
  The ten skills forked from t3dotgg/tstack are kept untouched under
  reference/tstack/skills/ as non-conforming prior art, excluded from
  conformance checks and knowledge discovery, and skills/ is reserved for
  skills that conform to the Pat Stack Skill Contract.
question: What happens to the ten forked tstack skills?
options:
  - id: quarantine
    label: Quarantine untouched under reference/tstack/skills/
    summary: >-
      Keep the skills verbatim as prior art, exclude them from conformance and
      discovery, and reserve skills/ for conforming packages.
  - id: delete
    label: Delete them
    summary: >-
      Remove the skills from the tree; they remain only in version-control
      history.
  - id: convert-in-place
    label: Convert them in place
    summary: >-
      Rewrite each skill under skills/ against the Skill Contract, starting
      from the upstream files.
recommended: quarantine
rationale: >-
  The maintainer decided this option. It keeps provenance and attribution
  visible without implying that any of the skills conforms to Pat Stack.
selected: quarantine
value: quarantine
approved_by: Patrick Chouinard
approved_on: "2026-12-03"
---

# ADR-0002: Quarantine of tstack prior art

## Status

Approved on 2026-12-03 by Patrick Chouinard. Recorded by an agent with `origin: authored` from the decision the maintainer stated; ratified when the maintainer merges the pull request that introduces this record ([process](README.md#process)). Not superseded.

## Context

- The repository was forked from [t3dotgg/tstack](https://github.com/t3dotgg/tstack), which ships ten skills: `babysit-pr`, `catch-up`, `council`, `file-pr`, `full-send`, `full-stop`, `leaving-pr-comments`, `modernize`, `sol-loop` and `takeover`.
- None of them declares a skill manifest, carries the core instruction block, or implements the lifecycle, operating modes or interaction protocol of the Skill Contract ([`core/SKILL-CONTRACT.md`](../../core/SKILL-CONTRACT.md)).
- Pat Stack's product is the framework, not a skill catalogue ([`docs/INTENT.md`](../INTENT.md) s.14 and s.15). Skills that look like Pat Stack skills but do not conform would undermine the claim that conformance means something.
- The skills are useful prior art for the next phase's reference skills, and their licence requires keeping the upstream notice ([ADR-0001](0001-licence.md)).

Existing answers searched: INTENT does not address the forked material. No earlier ADR exists. In the working session of 2026-12-03 that commissioned the foundation phase, the maintainer stated the decision: the ten skills are quarantined, untouched, under `reference/tstack/skills/` as non-conforming prior art, and `skills/` is reserved for Pat Stack-conforming skills. The move is already reflected in the tree, with `reference/tstack/README.md` explaining the quarantine and the upstream README preserved as `reference/tstack/README.upstream.md`.

## Question

What happens to the ten forked tstack skills?

## Options

### Option A: Quarantine untouched under `reference/tstack/skills/` (`quarantine`)

The skills move verbatim to `reference/tstack/skills/`. Nothing under `reference/` is edited, scanned by conformance tooling, or read as knowledge. `skills/` holds only packages that conform to the Skill Contract. Porting a skill later means rewriting it under `skills/`, never editing it in place.

- Consequences: provenance and attribution stay visible; a reader can compare a future Pat Stack skill with its origin; the boundary is mechanically checkable.
- Risks: readers may mistake the quarantined skills for examples of Pat Stack practice, which the `reference/tstack/README.md` notice and the exclusion rules address.

### Option B: Delete them (`delete`)

The skills are removed from the tree and survive only in version-control history.

- Consequences: the smallest possible tree; no risk of confusing prior art with conforming skills.
- Risks: the prior art becomes hard to find; attribution survives only in history and in `LICENSE`; porting work later starts from an archaeology step.

### Option C: Convert them in place (`convert-in-place`)

Each skill is rewritten against the Skill Contract under `skills/`, starting from the upstream files.

- Consequences: the repository ships skills immediately.
- Risks: mixes upstream and Pat Stack authorship in the same files; presents skills as conforming before any validator or harness exists to show it ([ADR-0003](0003-specification-only-foundation.md)); turns the foundation phase into a catalogue effort, which INTENT s.14 warns against.

## Other option

The maintainer may describe a different arrangement (for example keeping a subset, or moving the prior art to a separate repository). It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. The maintainer decided it; it keeps provenance and attribution intact without implying conformance, and it lets the boundary between prior art and conforming skills be checked by a program rather than by convention.

## Decision

Option A (`quarantine`), stated by Patrick Chouinard on 2026-12-03.

## Consequences

- `core/SKILL-PACKAGE.md` owns the boundary: PS-PKG-010 (only conforming skills under `skills/`; `reference/` excluded from conformance runs and knowledge discovery), verified by CHK-012 in `core/CONFORMANCE.md`.
- `skills/README.md` states the reservation; `README.md` (section "Prior art") cites this ADR.
- Nothing under `reference/tstack/` is edited, linked as an example of conformance, or scanned.

## Dependent requirements

None. This ADR is approved, so no requirement carries a proposed marker naming it.
