---
patstack: decision-record/0.1
id: ADR-0025
kind: choice
status: approved
origin: asked
title: Invalid organization baselines
topic: patstack.invalid-organization-baselines
statement: >-
  A run stops in discover, with outcome blocked, when an installed
  organization baseline cannot be used because it is invalid or incompatible
  with the core in force; invalid team baselines and reference standards are
  still excluded with a warning.
question: What does a run do when an installed organization baseline is invalid?
options:
  - id: block-run
    label: Block the run in discover
    summary: >-
      No run proceeds without mandates it cannot read; one broken file stops
      every run on the machine until it is fixed or the profile is removed.
  - id: ask-operator
    label: Ask the operator interactively, block when unattended
    summary: >-
      An interactive operator can continue without the unreadable mandates
      for one run; an unattended run stops.
  - id: warn-and-continue
    label: Exclude the baseline with a warning and continue
    summary: >-
      Work never stops, but the organization's mandates silently do not apply
      to a run that can still succeed.
recommended: block-run
rationale: >-
  Only a valid exception can waive an organization mandate. Continuing without
  a baseline that cannot be read waives all of its mandates at once, with
  nobody approving it, and asking the operator lets one answer do the same.
  Blocking costs availability, and the remedy is in the operator's hands:
  repair, update or remove the profile.
selected: block-run
value: block-run
approved_by: Patrick Chouinard
approved_on: "2026-12-25"
---

# ADR-0025: Invalid organization baselines

## Status

Approved on 2026-12-25 by Patrick Chouinard, who was asked the question and answered it in the same exchange; the record carries `origin: asked` ([process](README.md#process)). Not superseded.

## Context

- Validation is all or nothing: a document that fails any step is excluded, never partly applied (PS-KNR-004, owned by [`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md)). [ADR-0006](0006-contract-representation.md) keeps that rule and rejects a document over a malformed rule label.
- Until this decision, an excluded organization baseline produced one `warning` finding and the run continued. A single typo could therefore switch off every mandate in the file, and the run could still end `succeeded`.
- A mandatory item yields only to a valid exception (PS-AUT-005, owned by [`core/AUTHORITY.md`](../../core/AUTHORITY.md)). [ADR-0024](0024-profile-applicability.md) (proposed) likewise prefers mandates that over-apply to mandates that silently do not apply.
- The core already stops a run in `discover` when it cannot establish what governs it: `no-trusted-revision` (PS-AUT-007) and `context-in-repository` (PS-KNR-014).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.6 ranks "mandatory organizational requirements" first and does not say what happens when they cannot be read. The question was raised while ADR-0006 was being decided. No earlier ADR decides it.

## Question

What does a run do when an installed organization baseline is invalid?

## Options

### Option A: Block the run in discover (`block-run`)

`discover` ends `blocked` with a `blocking` finding that names every unusable organization baseline. Nothing is executed.

- Consequences: no run succeeds while organization mandates are unreadable; the finding tells the operator what to repair.
- Risks: one broken file stops every Pat Stack run on the machine, whatever the skill. A core upgrade stops runs until organization baselines are migrated. A stray upper-case Markdown file in an organization profile directory, such as `NOTES.md`, is read as a baseline and blocks too.

### Option B: Ask the operator interactively, block when unattended (`ask-operator`)

- Consequences: an operator under time pressure can continue.
- Risks: one answer waives every mandate in the file, without the approver, expiry or path limits an exception requires; `discover` gains a second kind of question.

### Option C: Exclude the baseline with a warning and continue (`warn-and-continue`)

The behaviour before this decision.

- Consequences: a broken profile never stops work.
- Risks: mandates disappear when they are most likely to be forgotten, and only a warning says so.

## Other option

The maintainer may describe a different option. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It keeps the promise that only a valid exception waives a mandate, and accepts lower availability for it. Option B is worth choosing if operators regularly cannot repair or remove a profile themselves.

## Decision

Decided by Patrick Chouinard on 2026-12-25, as recommended: option A (`block-run`).

## Consequences

- PS-KNR-053 is added to `core/KNOWLEDGE-RESOLUTION.md`, with the authority code `organization-baseline-invalid` (`blocking`) and scenario SCN-044. It carries the proposed markers of ADR-0013 and ADR-0024, which decide how profiles are installed and which ones apply.
- Every validation failure counts, an incompatible core version included, for a baseline of any contract type, because an organization's `must` items apply whether or not the skill declares the type (PS-KNR-016). A subdirectory of `profiles/organization/` whose name is not a valid profile id also blocks, because its baselines would otherwise be ignored. Hidden subdirectories, such as `.git`, are not profiles and are skipped.
- Team baselines and reference standards carry no mandates, so an invalid one is still excluded with a `warning`.
- The operator restores runs by repairing, updating or removing the profile. Removing it is the operator's right under the threat model, and an explicit act.
- When this ADR was approved, a file whose name does not match the baseline pattern, such as `review.md`, was not consulted, so a misnamed baseline went unnoticed. At the maintainer's request on 2026-12-25, a follow-up change extended PS-KNR-053 to it. The decision itself is unchanged: the filename is part of the format (PS-CNT-050), so a misnamed baseline is an invalid one. PS-KNR-053 now also carries the proposed marker of ADR-0009, which decides that filename.
- A second follow-up, also at the maintainer's request on 2026-12-25, extended PS-KNR-053 to a Markdown file placed directly in `profiles/organization/`, outside every profile directory, for the same reason: the location is part of the format (PS-CNT-050).
- Not covered: a baseline in a subdirectory of a profile, or without a Markdown extension, is not consulted and not reported.

## Dependent requirements

None. This ADR is approved.
