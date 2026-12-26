---
patstack: decision-record/0.1
id: ADR-0010
kind: choice
status: proposed
origin: drafted
title: Authority and precedence
topic: patstack.authority-and-precedence
statement: >-
  Authority has six levels, highest first: mandatory, project, instruction,
  preference, recommendation and observation; the first three are binding;
  authority derives from load location and force; contradictions follow a
  force-aware conflict table in which a binding must item prevails over a
  binding should or may item without a question and only contradictions
  between binding must items can block; deviations are recorded answers to
  conflict questions; team items are capped at preference.
question: What are the authority levels, their order, and how do force and binding interact?
options:
  - id: six-levels-force-aware
    label: Six levels with a binding set and a force-aware conflict table
    summary: >-
      Keeps INTENT's order, places task instructions below approved repository
      decisions, and stops disagreements between non-must items from blocking.
  - id: intent-five-levels
    label: INTENT s.6's five levels, task instructions outside the hierarchy
    summary: >-
      The hierarchy exactly as INTENT proposes it, with the current task
      handled by a separate, unwritten rule.
  - id: instruction-below-mandatory
    label: Task instructions directly below mandatory
    summary: >-
      What the operator asks for now outranks approved repository decisions.
  - id: team-mandatory
    label: Allow team profiles to carry mandatory items
    summary: >-
      Team baselines bind through must items, like organization baselines.
  - id: repository-should-advises
    label: As the first option, but repository should and may items rank as recommendation
    summary: >-
      Aligns repository should and may items with organization ones, which
      advise rather than bind.
recommended: six-levels-force-aware
rationale: >-
  It keeps INTENT's order, makes "a temporary decision does not silently
  override an approved one" mechanical, stops should-level disagreements from
  blocking, and gives deviations an explicit recorded path; repository should items
  bind because the contract is the project's own approved policy.
---

# ADR-0010: Authority and precedence

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Scope (where a decision applies and is stored), authority (how binding an item is) and trust (how far a source location is believed) are three separate axes in the proposed core. This ADR decides only authority; trust is [ADR-0011](0011-trusted-revision.md), storage is [ADR-0009](0009-knowledge-locations-and-discovery.md).
- If a document could declare its own authority, any repository could claim to be organization policy. The proposed core therefore derives authority from where an item was loaded and its force, never from content.
- The current task's requirements have to fit somewhere. INTENT requires that "temporary task decisions must not silently become persistent standards", but does not say whether a task instruction may override an approved repository decision for one run.
- Rules carry a force from their keyword (`must`, `should`, `may`). Without force-awareness, two binding items that differ only in advice would block work.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.6 proposes five levels (mandatory organizational requirements; approved repository decisions; persistent user or team preferences; baseline recommendations; discovered project practices) and says "the exact precedence and exception mechanism still need to be ratified during implementation". INTENT s.6 also states that observed behaviour is not approved behaviour, that recommendations are not mandatory, that exceptions must be explicit, and that unresolved conflicts between authoritative instructions are surfaced. INTENT s.17 recommends a "Formal authority hierarchy with explicit exceptions" for knowledge precedence. No earlier ADR decides this.

## Question

What are the authority levels, their order, and how do force and binding interact?

## Options

### Option A: Six levels with a binding set and a force-aware conflict table (`six-levels-force-aware`)

Levels, highest first: `mandatory`, `project`, `instruction`, `preference`, `recommendation`, `observation`; `mandatory`, `project` and `instruction` form the binding set. Authority is a function of load location and force, given by the authority-by-source table. Contradictions follow the conflict table: a binding `must` wins over a binding `should` or `may` without a question; `mandatory` against another binding `must` blocks the governed actions unless a valid exception waives it; other contradictions between binding items become a `resolve` decision question with fixed option ids; non-binding items yield by level, and two non-binding items still tied at the same level after tie-breaks also become such a question. A deviation is the operator's answer `deviate` to such a question, recorded and never persisted. Team profile items are capped at `preference`. The tables and their rationale are owned by [`core/AUTHORITY.md`](../../core/AUTHORITY.md) (sections "Authority by source" and "Conflict table"; PS-AUT-001 to PS-AUT-005, PS-AUT-014) and are not reproduced here.

- Consequences: INTENT's order is kept, with the task inserted below approved repository decisions, so a task instruction that contradicts an approved repository `must` produces a question rather than silently winning; disagreements involving only `should` or `may` items never block; every displaced item is recorded, so resolution is auditable; repository `should` items bind the project, because the contract is the project's own approved policy.
- Risks: an organization `should` advises while a repository `should` binds, an asymmetry readers have to learn (option E removes it); six levels and a nine-row conflict table are more to learn than INTENT's list; team standards owners who want enforcement must publish through an organization profile.

### Option B: INTENT s.6's five levels, task instructions outside the hierarchy (`intent-five-levels`)

The five levels as INTENT proposes them; the current task is handled by a separate rule outside the hierarchy.

- Consequences: the closest match to INTENT.
- Risks: the relation between a task instruction and an approved repository decision is left to each skill, which is where silent overrides happen; user and team preferences share one level with no tie-break; no rule decides when force matters.

### Option C: Task instructions directly below `mandatory` (`instruction-below-mandatory`)

What the operator asks for in the current run outranks approved repository decisions.

- Consequences: the operator always gets what they asked for, short of an organization mandate; no conflict questions between task and repository.
- Risks: any run can silently override the project's approved policy, which is the failure INTENT s.6 warns against; in unattended runs the "operator" text is pipeline text, so repository policy becomes overridable by whoever writes the pipeline invocation.

### Option D: Allow team profiles to carry `mandatory` items (`team-mandatory`)

Team baselines bind through their `must` items, like organization baselines.

- Consequences: platform and security teams can enforce standards without an organization profile.
- Risks: contradicts INTENT s.6, which places team preferences below approved repository decisions; more blocking conflicts between overlapping team profiles; the distinction between team and organization becomes a naming choice.

### Option E: As option A, but repository `should` and `may` items rank as `recommendation` (`repository-should-advises`)

Identical to option A, except that repository items with force `should` or `may` advise rather than bind, aligning with organization profiles.

- Consequences: one rule for `should` everywhere; fewer conflict questions between task instructions and repository advice.
- Risks: a project's own approved `should` decisions can be displaced by a user preference without a question; the project loses a way to state binding but non-absolute policy.

## Other option

The maintainer may describe a different hierarchy, for example a different place for task instructions or for team profiles. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It keeps INTENT's order, makes the principle that a temporary decision does not silently override an approved one mechanical through the conflict table, stops `should`-level disagreements from blocking work, and gives deviations an explicit, recorded and non-persisted path. Repository `should` items bind because the contract is the project's own approved policy for this codebase; option E is the alternative if the asymmetry with organization `should` items proves confusing.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/AUTHORITY.md` (area AUT) owns the levels, the binding set, the authority-by-source table, precedence, the conflict table and deviations.
- `core/KNOWLEDGE-RESOLUTION.md` (area KNR) consumes them in its resolution algorithm; `core/INTERACTION-PROTOCOL.md` (area INT) owns the option ids of conflict questions.
- `schemas/common.schema.json` defines the `authority` enumeration; the run-report schema enforces that a blocking finding with a basis rests on a binding `must` item.
- Requirements in other areas that rely on the binding set or the conflict table (bootstrap handling of open decisions, drift that creates a binding contradiction, blocking findings, the option ids and topics of conflict questions) carry this ADR's proposed marker and are listed below.
- Choosing option B, C or D rewrites the authority table and several behavioural scenarios; option E changes one row of the authority table.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-KNR-006
- PS-AUT-001, PS-AUT-002, PS-AUT-003, PS-AUT-004, PS-AUT-005, PS-AUT-014
- PS-INT-011, PS-INT-015, PS-INT-050
- PS-BST-006, PS-BST-009, PS-BST-050
- PS-EXE-009
- PS-DRF-008
