---
patstack: decision-record/0.1
id: ADR-0017
kind: choice
status: proposed
origin: drafted
title: Agent adapters
topic: patstack.agent-adapters
statement: >-
  The canonical skill package follows the Agent Skills SKILL.md format plus a
  patstack.yaml manifest, and thin per-host adapters only add vendor-owned
  files or x- keys, or relocate files, never changing skill semantics.
question: How are skills made available to Claude Code, Codex and other hosts?
options:
  - id: agent-skills-canonical
    label: Agent Skills SKILL.md plus patstack.yaml as the canonical package, thin per-host adapters
    summary: >-
      One source package in an open, vendor-neutral format that several hosts
      implement; adapters add vendor files or x- keys, or relocate files, and nothing else.
  - id: compiled-per-host
    label: A Pat Stack source format compiled to a native package per host
    summary: >-
      A neutral source format and one compiler per host produce fully native
      packages, at the cost of building and testing every compiler.
  - id: vendor-canonical
    label: One vendor's format as canonical, others best effort
    summary: >-
      The best experience on the chosen host and the least initial work, with
      every other host degraded.
recommended: agent-skills-canonical
rationale: >-
  One source, minimal translation, and vendors remain adapter targets rather
  than dependencies. If Agent Skills ever stops being vendor-neutral, the
  comparison of the SKILL.md name with the manifest id becomes
  adapter-conditional.
assumptions:
  - The Agent Skills format remains open, vendor-neutral and implemented by several hosts.
---

# ADR-0017: Agent adapters

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- A Pat Stack skill package holds `SKILL.md`, the skill manifest, and optional templates, reference standards and tools ([`core/SKILL-PACKAGE.md`](../../core/SKILL-PACKAGE.md), section "Package layout"). Hosts discover and load skills in their own ways: different directories, plugin structures, and vendor-specific metadata files.
- [Agent Skills](https://agentskills.io) is an open format for agent skills: a directory whose `SKILL.md` starts with YAML front matter carrying at least `name` and `description`, followed by Markdown instructions, with optional supporting files. Several hosts implement it, and other tools already recognize it: the ecosystem research gathered for this project records that CodeRabbit auto-detects Agent Skills `SKILL.md` paths ([`docs/research_notes/REVIEW md file in Claude Code/ecosystem_comparison.md`](../research_notes/REVIEW%20md%20file%20in%20Claude%20Code/ecosystem_comparison.md)).
- The quarantined prior art ([ADR-0002](0002-quarantine-tstack-prior-art.md)) already uses the pattern of option A in its own way: shared `SKILL.md` files with a vendor file such as `agents/openai.yaml` beside them. It is cited here only as evidence that the pattern exists, not as an example of conformance.
- Pat Stack's own data lives in the manifest ([ADR-0008](0008-manifest-format.md)), not in `SKILL.md` front matter, precisely so that vendor-parsed front matter stays the vendor format's business. The core instruction block travels inside the `SKILL.md` body ([ADR-0014](0014-core-instruction-delivery.md)).
- Behaviour that differs between hosts is already accounted for in the core: a host may render questions with a native question interface carrying the same fields (PS-INT-007), and host permission modes are never approvals (PS-AUT-016).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.15 says "Claude Code and Codex should be supported execution environments, not architectural dependencies". INTENT s.9 places adapters in their own directory and says "Agent-specific packaging should remain outside the conceptual core"; s.17 recommends "Agent portability: Native packaging adapters"; s.10 notes that the manifest "is a proposed Pat Stack format, not a claim that existing agent platforms natively recognize these fields"; s.3 asks that skills be "distributed at user, organization or plugin level"; s.14 plans to "Test with Claude Code and Codex". INTENT settles that adapters exist and stay outside the core; it leaves open what the canonical package format is and how much adapters may translate. No earlier ADR decides this.

## Question

How are skills made available to Claude Code, Codex and other hosts?

## Options

### Option A: Agent Skills `SKILL.md` plus `patstack.yaml` as the canonical package, thin per-host adapters (`agent-skills-canonical`)

The canonical package is the layout of `core/SKILL-PACKAGE.md`: an Agent Skills `SKILL.md` whose `name` equals the manifest `id` and whose `description` comes from the manifest `summary`, plus `patstack.yaml` and the optional directories. An adapter for a host may add vendor-owned files (for example `agents/openai.yaml`), place or relocate the package where the host expects skills or plugins, and add `x-` keys; it never changes the `SKILL.md` body, the core instruction block, or the meaning of any manifest field.

- Consequences: one source per skill; hosts that implement Agent Skills need little more than a copy; static checks run on the canonical package; behavioural scenarios can run the same package on each supported host.
- Risks: dependence on Agent Skills staying open and stable; hosts differ in the front matter they accept (extra fields, description length), which adapters have to absorb; a host that does not implement the format needs a heavier adapter; if the format stops being vendor-neutral, the check that the `SKILL.md` `name` equals the manifest `id` becomes adapter-conditional.

### Option B: A Pat Stack source format compiled to a native package per host (`compiled-per-host`)

Skills are written in a Pat Stack-specific source format; a compiler per host emits that host's native package.

- Consequences: each host receives a fully native package; the source format is free of every vendor's constraints.
- Risks: a compiler to build and maintain per host; what is tested is not what is distributed unless every compiled output is tested; semantics can drift between targets; the most tooling of the three options, none of which can ship in this phase ([ADR-0003](0003-specification-only-foundation.md)).

### Option C: One vendor's format as canonical, others best effort (`vendor-canonical`)

One host's native skill format is the canonical package; other hosts are supported where convenient.

- Consequences: the best experience on the chosen host and the least initial work.
- Risks: contradicts INTENT s.15; vendor-specific fields enter the core; other hosts degrade, and the framework's portability claim becomes untestable.

## Other option

The maintainer may describe a different approach, for example option A with adapters allowed to rewrite `SKILL.md` front matter for hosts with stricter limits. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It gives one source per skill with minimal translation, and keeps vendors as adapter targets rather than architectural dependencies. The assumption it rests on is that Agent Skills remains an open format implemented by several hosts; if that stops being true, option B becomes the better answer, and only the `SKILL.md` name check changes.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/SKILL-PACKAGE.md` (area PKG) defines `SKILL.md` compatibility with Agent Skills, the identity of `name` and `id`, and the constraints on adapters; the conformance catalogue checks the name match and that vendor data appears only in adapter-owned files or `x-` keys.
- Adapters live in a future `adapters/` directory ([ADR-0004](0004-repository-layout.md)); none ships in this phase.
- Choosing option B moves the name check to compiled outputs and adds a source format to specify. Choosing option C withdraws the rule that adapters never change skill semantics.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-PKG-003, PS-PKG-009
- PS-INT-007
