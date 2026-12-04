---
patstack: decision-record/0.1
id: ADR-0011
kind: choice
status: proposed
origin: drafted
title: Trusted revision
topic: patstack.trusted-revision
statement: >-
  The trusted revision is PATSTACK_BASE_REF, else the default branch tip as
  known locally, else the working tree when there is no version control, and
  there is none when version control exists but neither resolves;
  non-interactive runs read repository Pat Stack documents only at the trusted
  revision and report differences as provisional-unconfirmed; interactive runs
  ask one patstack.provisional question in discover with the options
  use-trusted and use-working-tree.
question: >-
  Which repository content has authority, and what happens to unmerged changes
  of Pat Stack documents?
options:
  - id: trusted-unattended-ask-interactive
    label: Trusted revision when unattended, one explicit choice when interactive
    summary: >-
      Unattended runs behave like a reviewer that never reads the change's own
      policy edits; local interactive runs ask once and record the answer.
  - id: working-tree-always
    label: Working tree always trusted
    summary: >-
      Whatever is on disk applies, including a change's own edits to its
      contracts.
  - id: trusted-only-always
    label: Trusted revision only, always, with no in-run choice
    summary: >-
      Policy edits apply only after they are merged, in every run.
  - id: trusted-unattended-working-tree-interactive
    label: Trusted revision when unattended, working tree trusted without asking when interactive
    summary: >-
      No question locally; unattended runs read only the trusted revision.
recommended: trusted-unattended-ask-interactive
rationale: >-
  Option A matches, in unattended runs, a reviewer that reads policy only from
  the base or default branch and never from the change's own edits, and adds
  one explicit, recorded choice for local interactive work, where the operator
  is usually the author of the edits.
---

# ADR-0011: Trusted revision

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Items of approved repository contracts carry `project` authority under the proposed hierarchy ([ADR-0010](0010-authority-and-precedence.md)). If a change could edit its own contract and have the edit apply in the same review, a pull request could relax the rules it is reviewed against, for example by withdrawing a rule or excluding its own paths.
- No mechanical test can classify rule text as "strengthening" or "relaxing", so admission cannot depend on the kind of change; it has to depend on where the content comes from.
- A fresh clone or unpacked archive gives its author control of every revision in it, so a trusted revision protects only where branch protection and review exist. The proposed threat model ([`core/AUTHORITY.md`](../../core/AUTHORITY.md), section "Threat model") states this rather than hiding it, and treats the run context and the CI definition as part of the trusted computing base.
- The mechanics of determining the revision and listing differences item by item are owned by [`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md) (PS-KNR-011); admission of provisional content is owned by `core/AUTHORITY.md` (PS-AUT-007). The `PATSTACK_BASE_REF` variable belongs to the run-context table ([ADR-0019](0019-run-context-and-unattended-runs.md)).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.11 ("Contract security") asks to "load authoritative policies from trusted, approved sources" and notes that executing against a document makes unauthorized modification of it "considerably more consequential", without defining which revision is trusted. The research report [`docs/reports/REVIEW md file in Claude Code.md`](../reports/REVIEW%20md%20file%20in%20Claude%20Code.md) documents two opposite trust models in current tools: Claude Code Review "reads `REVIEW.md` from the pull request's base branch or from the default branch, never from the pull request's own changes", and honours relaxing instructions only when that branch is protected; GitHub Copilot code review reads its instructions from the pull request head, so the same `REVIEW.md` edit changes Copilot's review of that pull request and not Claude's. No earlier ADR decides this.

## Question

Which repository content has authority, and what happens to unmerged changes of Pat Stack documents?

## Options

### Option A: Trusted revision when unattended, one explicit choice when interactive (`trusted-unattended-ask-interactive`)

The trusted revision is `PATSTACK_BASE_REF` when set, else the tip of the default branch as known locally, else the working tree when there is no version control; when version control exists but neither resolves, there is no trusted revision and every repository Pat Stack document is provisional. Non-interactive runs apply repository Pat Stack documents only as read at the trusted revision and report provisional content once as an `authority` finding coded `provisional-unconfirmed`. Interactive runs with provisional content ask exactly one `decision` question in `discover`, topic `patstack.provisional`, listing every difference, with the options `use-trusted` (recommended) and `use-working-tree`.

- Consequences: CI and other unattended runs behave like Claude Code Review: a change cannot relax its own contract; locally, the operator, who usually wrote the edits, decides once per run, and the choice is recorded in the run report; the decision happens before mode selection, so the mode is computed on admitted content.
- Risks: one extra question whenever an interactive run finds edited Pat Stack documents; a clone whose `origin/HEAD` is unknown treats everything as provisional until the operator sets it (or sets `PATSTACK_BASE_REF`); the protection is only as strong as branch protection on the trusted revision, which core 0.x cannot verify.

### Option B: Working tree always trusted (`working-tree-always`)

Whatever is on disk applies, as in GitHub Copilot code review's model.

- Consequences: no questions and no revision logic; edits apply at once.
- Risks: a pull request can relax the contract it is reviewed against, in every run including CI; repository policy has no more integrity than the change under review.

### Option C: Trusted revision only, always, with no in-run choice (`trusted-only-always`)

Repository Pat Stack documents apply only as read at the trusted revision, in every run.

- Consequences: the strictest model; identical behaviour locally and in CI.
- Risks: friction when an operator edits their own contract on a branch, because the edit has no effect until merged; operators may work around it by merging policy changes early.

### Option D: Trusted revision when unattended, working tree trusted without asking when interactive (`trusted-unattended-working-tree-interactive`)

As option A in unattended runs; interactive runs trust the working tree silently.

- Consequences: no friction locally; CI is protected.
- Risks: a branch can silently relax its own rules for whoever runs the skill locally, including a reviewer who checked out someone else's branch; local and CI results differ without any record of why.

## Other option

The maintainer may describe a different model, for example option A with the question only when a difference removes or weakens an item. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. In unattended runs it matches Claude Code Review, which never reads a pull request's own `REVIEW.md`, so CI cannot be talked out of its rules by the change it checks. For local interactive work, where the operator is usually the author, it adds one explicit, recorded choice instead of a silent default. Option C is the strictest at the cost of friction on branches; option D removes the friction but lets a branch silently relax its own rules for whoever runs the skill locally.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/AUTHORITY.md` (area AUT) owns trust levels, provisional admission and exception validity at the trusted revision; `core/KNOWLEDGE-RESOLUTION.md` (area KNR) owns the revision rule and the item-by-item difference listing; `core/SKILL-CONTRACT.md` (area SKL) permits the one question in `discover` and selects the mode after it.
- `core/INTERACTION-PROTOCOL.md` fixes the option ids of the `patstack.provisional` question; the conformance catalogue covers the case of a change that relaxes its own contract in both interactive and non-interactive runs.
- `core/EXECUTION-PRINCIPLES.md` (area EXE) lists the version-control reads the revision rule needs among the core reads.
- Choosing option B removes the `provisional` trust level's effect on authority; option C or D removes the `discover` question.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-SKL-003, PS-SKL-006
- PS-KNR-005, PS-KNR-011, PS-KNR-015, PS-KNR-052
- PS-AUT-002, PS-AUT-006, PS-AUT-007, PS-AUT-008, PS-AUT-010, PS-AUT-050
- PS-INT-002, PS-INT-015
- PS-EXE-012
