---
patstack: decision-record/0.1
id: ADR-0016
kind: choice
status: proposed
origin: drafted
title: Contract migrations
topic: patstack.contract-migrations
statement: >-
  When a core release changes a document format, a deterministic migration
  produces a proposed diff for each affected contract or record, shown to the
  operator and applied only with approval (an incompatible repository primary
  contract enters bootstrap repair with that diff, and a diff for a team or
  organization baseline is only a proposal to its standards owner); baseline
  changes follow the drift protocol, and skill maintainers migrate manifests
  when they repackage.
question: How are contracts, records and manifests upgraded across core or baseline versions?
options:
  - id: proposed-diff
    label: Deterministic migration produces a proposed diff, applied only with approval
    summary: >-
      Upgrades are computed by a program and written like any other knowledge
      change: shown as a diff and approved by the operator.
  - id: automatic-mechanical
    label: Automatic mechanical migration with notification, proposals only for semantic changes
    summary: >-
      Purely mechanical upgrades are applied silently and reported; only
      changes of meaning are proposed for approval.
  - id: no-migration
    label: No migration support
    summary: >-
      Release notes describe format changes and people edit their documents by
      hand.
recommended: proposed-diff
rationale: >-
  Every knowledge write is a sensitive operation, and an upgrade is a
  knowledge write. Determinism belongs in generating the proposal, not in
  applying it silently.
---

# ADR-0016: Contract migrations

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Two kinds of version change reach existing documents. A core release can change a document format; under the proposed versioning rule ([ADR-0015](0015-versioning-and-compatibility.md)), every document of the previous minor becomes incompatible during 0.x. A baseline release changes the policy a repository contract was reconciled against, which is reported as drift ([`core/GOVERNANCE-DRIFT.md`](../../core/GOVERNANCE-DRIFT.md), section "Drift codes, detection rules and severities").
- A document incompatible with the core in force is reported as `invalid-source/version-incompatible`; a repository primary contract in that state is handled as an invalid primary contract and repaired through bootstrap, and any other such document is excluded, with an organization baseline also blocking the run (PS-KNR-019, PS-KNR-053, owned by [`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md)). Bootstrap never overwrites an existing file; it offers changes as a diff (PS-BST-003, owned by [`core/BOOTSTRAP-PROTOCOL.md`](../../core/BOOTSTRAP-PROTOCOL.md)).
- Every knowledge write is a sensitive operation that needs an `approval` question answered by the operator in the current run (PS-AUT-012, owned by [`core/AUTHORITY.md`](../../core/AUTHORITY.md)); a non-interactive run writes nothing (PS-INT-011).
- A drift response of `adopt` or `keep` updates `baselines[]` and supersedes records through `persist` (PS-DRF-004), so baseline changes already arrive as approved diffs.
- Skill manifests belong to skill maintainers, not to runs: a run never writes a skill package.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.17 recommends "Upgrades: Detect drift and propose migrations rather than silently rewriting contracts". INTENT s.6 says that when a standard changes, "the skill should identify discrepancies and propose updates, not silently rewrite approved project decisions"; s.8 lists "Update an approved configuration field" as "deterministic editing where practical"; s.11 requires "approval for sensitive writes". INTENT therefore already states the direction of option A. What remains open is whether purely mechanical upgrades deserve an exception from approval (option B). No earlier ADR decides this.

## Question

How are contracts, records and manifests upgraded across core or baseline versions?

## Options

### Option A: Deterministic migration produces a proposed diff, applied only with approval (`proposed-diff`)

Each core release that changes a document format publishes a migration: a deterministic transformation from a document at the old version to the new one. A future tool computes the migrated document; the run shows the result as a unified diff in an `approval` question and writes it in `persist` only on `approve`. An incompatible repository primary contract enters bootstrap repair with this diff as its proposal. Other incompatible documents in the repository or the user root are excluded for the run and accompanied by a migration proposal; documents in team or organization profiles receive a proposal for their standards owner. Baseline changes keep their drift protocol, which already ends in approved diffs. Manifests are migrated by skill maintainers when they repackage.

- Consequences: the rule that no knowledge write happens without approval holds for upgrades too; migrations are reproducible, because a program generates them; an upgrade appears in the repository history as an ordinary reviewed change.
- Risks: during 0.x every core minor release produces approval questions in every repository at the next interactive run; unattended runs cannot migrate, so a pipeline running on an unmigrated repository records the proposal and treats the primary contract as needing repair until someone approves the migration interactively; each format change needs a migration written and tested.

### Option B: Automatic mechanical migration with notification, proposals only for semantic changes (`automatic-mechanical`)

Changes classified as purely mechanical (a renamed field, a new tag value) are applied automatically and reported; changes that alter meaning are proposed for approval.

- Consequences: far fewer questions; most upgrades become invisible.
- Risks: a knowledge write without approval contradicts the sensitive-operation rule; the line between mechanical and semantic is itself a judgment that can be wrong; repository contracts change in the working tree without anyone reviewing the diff, and those changes then appear as provisional differences against the trusted revision ([ADR-0011](0011-trusted-revision.md)) anyway.

### Option C: No migration support (`no-migration`)

Release notes describe each format change; operators and maintainers edit documents by hand.

- Consequences: nothing to build or specify.
- Risks: every core release strands documents as `invalid-source/version-incompatible` until someone edits them; manual edits are error-prone and inconsistent across repositories; contradicts INTENT s.17.

## Other option

The maintainer may describe a different approach, for example option A with one approval covering all migrated documents of a repository at once. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. An upgrade is a knowledge write, and every knowledge write is a sensitive operation, so the approval step stays; determinism belongs in generating the proposal, not in applying it silently. The main cost is one approval per migrated file after each core minor release during 0.x. If that friction proves heavy in practice, the better relief is option D of [ADR-0015](0015-versioning-and-compatibility.md) (fewer releases that invalidate documents), not silent writes.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/GOVERNANCE-DRIFT.md` (area DRF) owns migration proposals and their approval; `core/KNOWLEDGE-RESOLUTION.md` (area KNR) routes incompatible documents to repair or exclusion; `core/BOOTSTRAP-PROTOCOL.md` repairs an incompatible primary contract with the migration diff; `core/INTERACTION-PROTOCOL.md` shows the diff in an approval question.
- Each future core release that changes a format ships its migration alongside its schemas; the tooling that applies them belongs to a later phase ([ADR-0003](0003-specification-only-foundation.md), [ADR-0005](0005-tooling-language.md)).
- Choosing option B adds a classification of mechanical changes and an exemption from the approval rule. Choosing option C removes migration proposals from the drift specification.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-KNR-019
- PS-BST-052
- PS-DRF-010
