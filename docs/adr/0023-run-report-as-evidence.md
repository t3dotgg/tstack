---
patstack: decision-record/0.1
id: ADR-0023
kind: choice
status: proposed
origin: drafted
title: Run report as evidence
topic: patstack.run-report-as-evidence
statement: >-
  Every run assembles a structured run report, written when
  PATSTACK_RUN_REPORT is set, whose invariants and finding severities are
  enforced by its schema and by static checks, which a conformance harness
  corroborates against independent evidence, and which is rendered as a run
  summary at the end of every interactive run.
question: Is a structured run report the behavioural evidence of a run?
options:
  - id: mandatory-run-report
    label: A mandatory run report with schema-enforced invariants, corroborated by the harness
    summary: >-
      Most behaviour becomes decidable by a program and humans get a fixed
      summary, at the cost of every skill assembling a report that is still
      only a claim.
  - id: transcript-only
    label: Transcript only, with filesystem diff and command logs, no report
    summary: >-
      Nothing for skills to assemble; evidence is what actually happened, but
      resolutions, authority and modes are invisible unless the agent narrates
      them.
  - id: static-and-judged-only
    label: No trace conformance, only static checks plus judged review
    summary: >-
      The simplest model; governance behaviour is assessed only by rubric
      judgment.
recommended: mandatory-run-report
rationale: >-
  It makes most behaviour decidable by a program and gives humans a fixed
  summary. The cost is that every skill has to assemble the report, and the
  report is a claim the harness has to corroborate.
---

# ADR-0023: Run report as evidence

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Much of what the core requires happens inside the agent: which mode it selected, which sources it loaded and trusted, which item resolved each topic and what it displaced, which conflicts it found, which findings it raised and at what severity. A filesystem diff or a command log shows none of this.
- Requirements tagged `[trace]` are meant to be decidable by a conventional program after a run ([`core/README.md`](../../core/README.md), section "Conventions"). That is only possible if the run leaves a structured record a program can read.
- An agent's own record is a claim, not proof. INTENT and the proposed evaluation model ([ADR-0018](0018-behavioural-evaluation.md)) both reject self-assessment, so whatever the record says has to be checked against evidence the agent did not author: the files that changed, the commands that ran, the questions that appeared ([ADR-0022](0022-question-rendering-and-limits.md)).
- Humans also need a readable account of each run: what each topic resolved to and from where, what was written, what was blocked, and whether verification passed.
- Where the record goes and when it is written belong to the run context ([ADR-0019](0019-run-context-and-unattended-runs.md)).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.13 states that "static validation should be conventional software" and that "an LLM declaring that a skill follows the contract is not sufficient evidence that it actually does", and expects a verification failure to "report evidence without claiming success". INTENT s.8 prefers "exit code and structured results" to decide whether tests passed; s.10's manifest sketch includes `report_verification_evidence: true`; s.5's code review procedure ends with "Report evidence". INTENT asks for reported evidence but defines no format for it and does not say whether it covers the whole run or only verification. No earlier ADR decides this.

## Question

Is a structured run report the behavioural evidence of a run?

## Options

### Option A: A mandatory run report with schema-enforced invariants, corroborated by the harness (`mandatory-run-report`)

A run report records each run: operator, mode, stage entries, sources, task instructions, resolutions and overrides, questions and answers, writes, proposals, findings, verification evidence, blocked actions, effects and outcome. It is a JSON document validated by `schemas/run-report.schema.json`; invariants I1 to I13 ([`core/RUN-REPORT.md`](../../core/RUN-REPORT.md), section "Invariants") are enforced partly by the schema and partly by static checks; the severity of every finding is fixed by its code. Paths are path tokens, never absolute paths. The report is written to `PATSTACK_RUN_REPORT` when that variable is set, is never read as a knowledge source, and is rendered as a run summary in a fixed section order at the end of every interactive run. A conformance harness corroborates it against a filesystem diff, a command shim log and the extracted question blocks; a contradicted claim fails the scenario.

- Consequences: most `[trace]` requirements become decidable by a program; humans see the same summary shape after every run; decisions made in a run remain auditable afterwards; because reports are never knowledge sources, no run can feed its own conclusions back in as policy.
- Risks: every skill has to assemble a correct report, a real burden on authors and on context; without a harness the report proves nothing, since an agent can omit or invent entries; a report can expose sensitive content, which the secrets rule of [`core/EXECUTION-PRINCIPLES.md`](../../core/EXECUTION-PRINCIPLES.md) has to cover; the schema is large and evolves with the core.

### Option B: Transcript only, with filesystem diff and command logs, no report (`transcript-only`)

Conformance is assessed from the transcript, the filesystem diff and the command log, with no structured report.

- Consequences: nothing for skills to assemble; the evidence is what actually happened.
- Risks: transcripts are unstructured and host-specific; the mode, the sources loaded, the resolutions, overrides and authority levels cannot be observed unless the agent narrates them, which reintroduces a report informally and without a schema; finding severities and the outcome rule cannot be checked; humans get no fixed summary.

### Option C: No trace conformance, only static checks plus judged review (`static-and-judged-only`)

Only package and document checks are mechanical; everything a run does is assessed by rubric judgment.

- Consequences: no runtime evidence format to specify; the simplest model.
- Risks: governance guarantees (approval before writes, no question on resolved topics, honest outcomes) become matters of judgment; most of INTENT s.13's behavioural conformance cannot be checked by a program; INTENT s.8's preference for "automated conformance checks" is not met.

## Other option

The maintainer may describe a different evidence model, for example option A with the report written to a fixed location under the user root instead of only on request. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It makes most behaviour decidable by a program and gives every operator a fixed, readable summary of what happened and why. The main cost is that every skill has to assemble the report, and that the report is only a claim until the harness corroborates it, which is why corroboration is part of the option rather than an afterthought. Option B is the fallback if assembling a report proves impractical for agents, at the price of leaving resolution and authority behaviour mostly unverifiable.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/RUN-REPORT.md` (area RPT) owns the report's fields, invariants, delivery, operator field and run summary; `schemas/run-report.schema.json` enforces structure, the schema-expressible invariants and the severity of each finding code; `core/CONFORMANCE.md` (area CNF) owns the run report checks and corroboration.
- Every other area's run-time requirements become checkable through report fields; `core/SKILL-CONTRACT.md` lists writing the report, when the run context names a path for it, among the author obligations.
- Kept out of the report in core 0.1: a list of the core reads a run performed, because the harness's command shim log already records every version-control invocation, so PS-EXE-012 is verified from that log; and a topic on each recorded task instruction, with the rubric item (number 012) that graded it, because which topic an instruction concerns is a judgment made where a resolution cites it.
- Deferred until a skill that invokes another Pat Stack skill ships: the report path of a nested run and the nested-run conformance scenario (number 038, left unassigned). Until then a nested run is governed only by PS-SKL-013, verified through CHK-045.
- Choosing option B removes the run report schema and moves most `[trace]` requirements to transcript parsing or judgment. Choosing option C retags them `[judged]`.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-SKL-001, PS-SKL-005, PS-SKL-007, PS-SKL-011, PS-SKL-012, PS-SKL-013
- PS-DEC-007
- PS-KNR-003, PS-KNR-006, PS-KNR-007, PS-KNR-014, PS-KNR-015, PS-KNR-052
- PS-AUT-003, PS-AUT-050
- PS-INT-011, PS-INT-013, PS-INT-051
- PS-BST-009
- PS-EXE-002, PS-EXE-006, PS-EXE-008, PS-EXE-010
- PS-RPT-001, PS-RPT-002, PS-RPT-003, PS-RPT-004, PS-RPT-005, PS-RPT-006, PS-RPT-007, PS-RPT-008
- PS-CNF-007
