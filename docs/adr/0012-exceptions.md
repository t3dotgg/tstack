---
patstack: decision-record/0.1
id: ADR-0012
kind: choice
status: proposed
origin: drafted
title: Exceptions
topic: patstack.exceptions
statement: >-
  An exception to one mandatory organization item is a record in the
  repository contract of the waived item's contract type, with required
  applies_to and expires; agents write it only as proposed, only a human edit
  merged to the trusted revision makes it approved, and it is valid only at the
  trusted revision with an approver listed in the organization baseline's
  exception_approvers.
question: Where do exceptions to mandatory items live, who authorizes them, and must they expire?
options:
  - id: repository-record-trusted-revision
    label: Repository record, valid only at the trusted revision, approver named by the organization
    summary: >-
      Exceptions sit with the project's decisions, expire, and become approved
      only through a merged human edit by a person the organization lists.
  - id: organization-profile-only
    label: Exceptions stored only in the organization profile
    summary: >-
      The organization's standards owner writes every exception into the
      profile; repositories hold none.
  - id: signed-records
    label: Signed exception records stored anywhere
    summary: >-
      An exception is valid when signed by a key the organization trusts,
      wherever the record lives.
  - id: organization-registry
    label: Organization registry referenced by id from the repository record
    summary: >-
      The organization holds each waiver in a registry in its profile; the
      repository record only cites it.
recommended: repository-record-trusted-revision
rationale: >-
  It matches INTENT's placement of approved exceptions with repository
  decisions and needs no signing infrastructure. The approver list is an
  accountability label, not authentication; the real control is
  protected-branch review of the merge, which core 0.x cannot verify.
---

# ADR-0012: Exceptions

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Under the proposed hierarchy ([ADR-0010](0010-authority-and-precedence.md)), a `must` item of an organization baseline is `mandatory` and yields only to a valid exception: no task answer, instruction or deviation overrides it.
- An exception is therefore the most security-sensitive record in the system. Whoever can create a valid one can switch off an organization mandate for some paths.
- Repository content at the trusted revision is only as protected as the branch it comes from ([ADR-0011](0011-trusted-revision.md)); Pat Stack cannot verify branch protection or reviewer identity in core 0.x.
- Exceptions that never end become permanent policy by neglect. Among the governance commitments in [`MANIFESTO.md`](../../MANIFESTO.md) are that exceptions are explicit and that temporary stays temporary; mandatory expiry is what this ADR proposes to make of them.
- The record fields of an exception (`waives`, `applies_to`, `expires`, `rationale`) are owned by [`core/DECISION-RECORDS.md`](../../core/DECISION-RECORDS.md); validity and write rights by [`core/AUTHORITY.md`](../../core/AUTHORITY.md); expiry drift by [`core/GOVERNANCE-DRIFT.md`](../../core/GOVERNANCE-DRIFT.md).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.2 gives the human the role of approving exceptions; s.6 places "approved exceptions" with approved repository decisions, requires that "project-specific exceptions must be explicit", and says the exception mechanism "still need[s] to be ratified"; s.11 shows an "Approved Exceptions" section inside the repository contract and asks to "require approval for sensitive writes, policy exceptions and expanded execution permissions". INTENT does not mention expiry. No earlier ADR decides this.

## Question

Where do exceptions to mandatory items live, who authorizes them, and must they expire?

## Options

All four options require `applies_to` and `expires`; an exception without an end date can be proposed as the other option below.

### Option A: Repository record, valid only at the trusted revision, approver named by the organization (`repository-record-trusted-revision`)

An exception is a `kind: exception` record in the repository contract of the waived item's contract type. It waives exactly one `must` item of an effective organization baseline, for the paths in its `applies_to`, until its `expires`. Agents write exceptions only with `status: proposed`; only a human edit merged to the trusted revision makes one `approved`. It is valid only if it is approved at the trusted revision, unexpired at the evaluation date, and its `approved_by` is listed in that baseline's `exception_approvers`; a baseline without that list cannot be waived at all.

- Consequences: exceptions live with the project's decisions, as INTENT places them; the organization controls who may approve by publishing the list; an expired exception stops waiving at once and is reported as drift; no signing or registry infrastructure is needed.
- Risks: `exception_approvers` is matched by name, so it is an accountability label, not authentication: anyone who can merge to the trusted revision can type a listed name. The real control is protected-branch review of the merge (for example code owners on contract files), which core 0.x cannot verify and the organization has to configure.

### Option B: Exceptions stored only in the organization profile (`organization-profile-only`)

Only the organization's standards owner writes exceptions, into the profile, naming the repositories and paths they cover.

- Consequences: the organization holds every waiver; repositories cannot create one.
- Risks: contradicts INTENT's placement of exceptions with repository decisions; every waiver needs a profile release and redistribution to every machine; the profile must name repositories, which couples it to repository identities it otherwise never sees.

### Option C: Signed exception records stored anywhere (`signed-records`)

An exception is valid when it carries a signature by a key the organization trusts, wherever the record lives.

- Consequences: real authentication of the approver; placement becomes flexible.
- Risks: needs key distribution, rotation and revocation, and signature verification in every tool; a large infrastructure commitment for core 0.x; signatures prove who signed, not that the waiver was reviewed.

### Option D: Organization registry referenced by id from the repository record (`organization-registry`)

The organization keeps a registry of approved waivers in its profile; a repository record cites a registry entry by id, and is valid only if that entry exists, covers the cited item and paths, and is unexpired.

- Consequences: the organization holds every waiver while the repository still documents which waivers it relies on; repository writers cannot create a valid exception at all.
- Risks: every waiver needs a profile update and redistribution; a registry format to specify; slower for teams whose organization approves exceptions often.

## Other option

The maintainer may describe a different mechanism, for example option A without mandatory expiry, or option A with an approver list held by the team. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It matches INTENT's placement of approved exceptions with repository decisions and needs no signing infrastructure, while expiry keeps every waiver temporary. Stated plainly: `exception_approvers` is an accountability label, not authentication; the real control is protected-branch review of the merge, which core 0.x cannot verify. Option D is the stricter alternative, in which the organization holds the waiver and the repository only cites it; it fits organizations that want every waiver held centrally.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/AUTHORITY.md` (area AUT) owns exception validity, write rights for exceptions and the threat-model statement about approver names; `core/DECISION-RECORDS.md` (area DEC) owns the exception fields; `core/GOVERNANCE-DRIFT.md` owns the `expired` drift code; `core/INFORMATION-CONTRACTS.md` places exception records conventionally under `## Exceptions`.
- `schemas/baseline.schema.json` carries `exception_approvers`; `schemas/decision-record.schema.json` requires `waives`, `applies_to`, `expires` and `rationale` on exceptions.
- Choosing option D adds a registry format to the baseline specification and changes exception validity; option B or C removes exception records from repository contracts.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-DEC-002, PS-DEC-006
- PS-KNR-018
- PS-AUT-005, PS-AUT-008, PS-AUT-010, PS-AUT-050
- PS-DRF-006
