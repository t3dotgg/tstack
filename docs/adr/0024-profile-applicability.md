---
patstack: decision-record/0.1
id: ADR-0024
kind: choice
status: proposed
origin: drafted
title: Profile applicability
topic: patstack.profile-applicability
statement: >-
  For core 0.1, every installed team and organization profile applies to
  every run on the machine; Pat Stack performs no per-repository selection of
  profiles.
question: >-
  Which installed profiles apply to which repository when an operator works
  for several organizations on one machine?
options:
  - id: all-installed-profiles
    label: All installed profiles apply to every run on the machine
    summary: >-
      No configuration and no repository influence; mandates over-apply and
      surface as visible conflicts or findings, never silently under-apply.
  - id: run-context-selection
    label: Selection through the run context, as a list of profile ids
    summary: >-
      A run-context variable names the profiles that apply; no new file, but
      the run context is often set by repository-controlled tooling.
  - id: user-root-selection-file
    label: A per-repository selection file in the user root
    summary: >-
      An operator-owned file outside every repository maps repository paths to
      the profile ids that apply, keeping one client's mandates out of another
      client's repositories.
recommended: all-installed-profiles
rationale: >-
  For core 0.1, applying every installed profile fails safe: mandates
  over-apply and surface as visible conflicts, never silently under-apply, and
  nothing needs configuring. A selection file in the user root is the answer
  for operators who work for several organizations; run-context selection is
  weakest, because the run context is often set by repository-controlled
  tooling.
---

# ADR-0024: Profile applicability

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Profiles are installed by the operator under the user root, in `profiles/organization/<profile-id>/` or `profiles/team/<profile-id>/` ([ADR-0009](0009-knowledge-locations-and-discovery.md), [ADR-0013](0013-profile-distribution.md)). Profiles load only from the user root, and a repository can never cause one to load (PS-KNR-010, owned by [`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md)).
- Discovery reads every installed organization baseline of any contract type, and installed team baselines of the contract types a skill declares; organization `must` items of undeclared types still constrain `execute` (PS-KNR-016). The discovery order states that which installed profiles apply to which repository is the question of this ADR (`core/KNOWLEDGE-RESOLUTION.md`, section "Discovery order and locations").
- When two organization profiles give contradictory `must` records on one topic, the governed actions are blocked and nothing is silently chosen (PS-AUT-004, owned by [`core/AUTHORITY.md`](../../core/AUTHORITY.md)). The conformance catalogue includes a scenario for exactly this case.
- Contractors, consultants and people with both an employer and open-source work commonly work for several organizations on one machine. A solo developer who wants binding personal standards installs a personal profile under `profiles/organization/` ([`core/DECISION-RECORDS.md`](../../core/DECISION-RECORDS.md), section "Stores per scope"), which makes it apply wherever that developer works.
- The run context is part of the trusted computing base, but in practice it is often set by a repository's own scripts, development container or CI definition ([ADR-0019](0019-run-context-and-unattended-runs.md)).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.17 recommends "Baseline distribution: Replaceable, versioned standards profiles"; s.3 expects "thousands of repositories" to maintain their own configurations under one tooling team; s.6 ranks "mandatory organizational requirements" first. INTENT assumes one organization per context and does not address an operator who works for several. No earlier ADR decides this. This ADR carries the open question of whether the maintainer works for several organizations on one machine, which decides between option A and option C.

## Question

Which installed profiles apply to which repository when an operator works for several organizations on one machine?

## Options

### Option A: All installed profiles apply to every run on the machine (`all-installed-profiles`)

Every installed profile is loaded for every run, whatever the repository.

- Consequences: nothing to configure; no repository and no run-context variable can influence which mandates apply; an operator who works for one organization, or for none, sees no difference.
- Risks: an operator with two organizations' profiles installed gets organization one's mandates in organization two's repositories. Contradictory mandates block the governed actions (visible and safe, but obstructive); mandates that do not contradict anything apply silently where they do not belong, for example a rule against a library the other organization uses, producing findings in repositories whose organization never adopted it; and one organization's policy text can appear in run reports produced for another. An operator can separate organizations today only by switching `PATSTACK_HOME` per repository, which brings back the weakness of option B.

### Option B: Selection through the run context, as a list of profile ids (`run-context-selection`)

A run-context variable lists the profile ids that apply to the run; profiles not listed are not loaded.

- Consequences: no new file; the selection is explicit in each run's context and recorded in its report.
- Risks: the run context is often set by repository-controlled tooling, so a repository could deselect the mandates that bind it, which undermines the rule that a repository can never choose its own policy; an unset or mistyped variable silently drops mandates; it adds a variable to the run-context table.

### Option C: A per-repository selection file in the user root (`user-root-selection-file`)

An operator-owned file in the user root maps repository paths to the profile ids that apply to them. It lives outside every repository, so no repository can read or change it through Pat Stack.

- Consequences: one client's mandates stay out of another client's repositories; the operator, not the repository, decides; the selection is reproducible on that machine.
- Risks: a configuration file and a new data document kind to specify; a repository is identified by its path, so a moved clone or a second clone of the same repository needs its own entry; the default for an unmapped repository has to be chosen, and "all profiles" is the fail-safe default; a mistaken entry silently drops mandates for a repository, the under-application that option A avoids.

## Other option

The maintainer may describe a different rule, for example option A with team profiles selected per repository and organization profiles always applied. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A for core 0.1. It fails safe: mandates over-apply and surface as visible conflicts or findings, never silently under-apply, and it needs no configuration. Option C is the answer for operators who work for several organizations, because it keeps a contractor's client mandates out of other clients' repositories without letting repository tooling choose. Option B is the weakest, because the run context is often set by repository-controlled tooling.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/KNOWLEDGE-RESOLUTION.md` (area KNR) loads every installed profile in its discovery order and refers to this ADR for applicability; `core/DECISION-RECORDS.md` notes it in its table of stores. Authority, conflicts and exception validity are unaffected by the choice.
- Choosing option B adds a variable to the run-context table and a filter to discovery. Choosing option C adds a selection step to discovery, a new data document kind with its own schema, and a rule for unmapped repositories.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-KNR-001, PS-KNR-053
