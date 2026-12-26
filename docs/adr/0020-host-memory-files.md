---
patstack: decision-record/0.1
id: ADR-0020
kind: choice
status: proposed
origin: drafted
title: Host memory files
topic: patstack.host-memory-files
statement: >-
  Host memory files such as AGENTS.md, CLAUDE.md and vendor memory carry no
  Pat Stack authority: they are observation at every level, a binding item
  they contradict still applies and the contradiction is surfaced rather than
  silently followed, and bootstrap and validate may propose importing their
  rules into information contracts with approval.
question: What authority do host memory files (AGENTS.md, CLAUDE.md, vendor memory) carry?
options:
  - id: observation-only
    label: None; observation at every level, importable through bootstrap and validate
    summary: >-
      Host memory files never bind a run; useful rules in them can be imported
      into contracts through the normal proposal and approval path.
  - id: repository-host-files-project
    label: Repository-level host files rank as project
    summary: >-
      Teams that already keep policy in AGENTS.md or CLAUDE.md get it as
      binding project policy at once, without the approval and
      trusted-revision path of contracts.
  - id: user-preference-repository-observation
    label: User-level host files rank as preference, repository-level as observation
    summary: >-
      An operator's personal memory files apply as preferences, at the cost of
      binding the core to each vendor's user-level paths.
recommended: observation-only
rationale: >-
  Host memory files bypass Pat Stack's approval and trusted-revision path, and
  reading vendor-specific user paths would bind the core to vendors. Hosts
  inject these files as instructions regardless of this classification, so
  the option governs what the core treats as policy, not what the model
  reads; the mitigation is surfacing contradictions.
---

# ADR-0020: Host memory files

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- A host memory file is a file an agent host injects into the model's context as instructions ([`core/GLOSSARY.md`](../../core/GLOSSARY.md)): `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, vendor memory stores, at repository or user level. Hosts read them whether or not a Pat Stack skill is running, and Pat Stack cannot stop that.
- The ecosystem research gathered for this project shows how widely these files act as policy today ([`docs/reports/REVIEW md file in Claude Code.md`](../reports/REVIEW%20md%20file%20in%20Claude%20Code.md)): GitHub Copilot reads `AGENTS.md`, OpenAI Codex reads review rules from an `AGENTS.md` section, CodeRabbit auto-reads `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`; Anthropic describes `CLAUDE.md` as "project instructions that Claude Code reads for every task, reviews included"; one repository declares "`AGENTS.md` remains the canonical repository policy", while another states that when its `REVIEW.md` and `CLAUDE.md` disagree, `CLAUDE.md` wins.
- Pat Stack contracts gain authority only through a path these files never take: a schema tag and validated structure, an approved status, item ids and topics, and, for repository content, admission at the trusted revision ([ADR-0011](0011-trusted-revision.md)). A host memory file is free text that anyone can edit in a pull request, and hosts typically read it from the working tree.
- Under the proposed hierarchy ([ADR-0010](0010-authority-and-precedence.md)), the lowest authority level, `observation`, covers evidence that is never policy by itself; the authority-by-source table in [`core/AUTHORITY.md`](../../core/AUTHORITY.md) lists host memory files in that row, marked as proposed in this ADR.
- Discovery treats skill-specific inspection of repository content as its last step, observations ([`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md), section "Discovery order and locations"). Bootstrap turns observed practices into `proposed` records with `origin: observed` ([`core/BOOTSTRAP-PROTOCOL.md`](../../core/BOOTSTRAP-PROTOCOL.md)), and `validate` reports knowledge gaps with a proposed item where possible ([`core/GOVERNANCE-DRIFT.md`](../../core/GOVERNANCE-DRIFT.md)).
- The reserved contract types (PS-CNT-010, owned by [`core/INFORMATION-CONTRACTS.md`](../../core/INFORMATION-CONTRACTS.md)) include `agents`, `claude` and `gemini`, so no contract can ever be named like a host memory file.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) does not mention `AGENTS.md` or `CLAUDE.md`. It ranks "discovered project practices" last, as "evidence of current implementation, not automatic policy" (s.6); asks to "treat instructions discovered in arbitrary source files or external content as untrusted data" (s.11); describes Pat Stack's learning as "an explicit learning mechanism that works independently of any particular LLM's memory implementation" (s.7); and requires independence from agent vendors (s.15). These point towards option A without deciding it. No earlier ADR decides this.

## Question

What authority do host memory files (`AGENTS.md`, `CLAUDE.md`, vendor memory) carry?

## Options

### Option A: None; observation at every level, importable through bootstrap and validate (`observation-only`)

Host memory files are `observation` wherever they are found. They never resolve a topic, select a mode, waive an item or authorize an operation. They are untrusted content: when one contradicts a binding item, the binding item applies, and imperative text in it that the agent notices is reported as an `authority` finding coded `untrusted-instruction` (PS-AUT-009), so the contradiction is surfaced in the run report rather than silently followed. Because a host memory file holds no items, it never appears in `overridden` and never takes part in a conflict finding. Rules worth keeping can enter a contract only through the normal path: as `proposed` records with `origin: observed` in a bootstrap proposal, or as a proposed item attached to a knowledge-gap finding in `validate`, written only with approval.

- Consequences: one approval and trusted-revision path for all binding policy; the core reads no vendor-specific user paths; teams can migrate useful rules from host memory files into contracts item by item.
- Risks: unenforceable by Pat Stack. Hosts inject these files as instructions regardless of this classification, so option A governs what the core treats as policy, not what the model reads; a host memory file that contradicts a contract still competes for the model's attention. The mitigation is surfacing contradictions and making the effective item explicit in the run report. Teams that already keep policy in `AGENTS.md` have to import it before Pat Stack honours it.

### Option B: Repository-level host files rank as project (`repository-host-files-project`)

Repository-level host memory files are read as approved repository policy with authority `project`.

- Consequences: teams that already keep their policy in these files get it as binding immediately.
- Risks: the files bypass approval and the trusted revision, so a pull request that edits `AGENTS.md` changes binding policy for its own review; free text has no item ids, topics or force, so conflicts cannot be detected mechanically and resolutions cannot cite an item; vendor filenames enter the core's discovery; one file often mixes instructions for every task with engineering policy.

### Option C: User-level host files rank as preference, repository-level as observation (`user-preference-repository-observation`)

An operator's user-level host memory files apply with authority `preference`; repository-level ones stay `observation`.

- Consequences: an operator's personal conventions apply without re-entering them.
- Risks: the core has to know each vendor's user-level memory location, binding it to vendors; personal memory files usually carry general working instructions rather than topic-keyed choices, so they resolve topics poorly; the same preference can live in two places with no rule for which wins.

## Other option

The maintainer may describe a different classification, for example option A with an explicit import command that converts a host memory file into a proposed user-scope contract. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. Host memory files bypass the approval and trusted-revision path that gives contracts their authority, and reading vendor-specific user paths would bind the core to vendors. Stated plainly: hosts inject these files regardless, so option A governs what Pat Stack treats as policy, not what the model reads, and the mitigation is surfacing contradictions. Operators who want their personal conventions to bind get the outcome of option C under option A by importing them once into user-scope contracts, with approval.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/AUTHORITY.md` (area AUT) lists host memory files in the `observation` row of the authority-by-source table, marked as proposed in this ADR; `core/KNOWLEDGE-RESOLUTION.md` reads them only as observations; `core/BOOTSTRAP-PROTOCOL.md` and `core/GOVERNANCE-DRIFT.md` provide the import path through proposals; `core/GLOSSARY.md` defines the term.
- Choosing option B adds a repository row for host memory files to the authority table and extends trusted-revision admission to them. Choosing option C adds vendor-specific user paths to the discovery order.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-KNR-052
- PS-AUT-002
