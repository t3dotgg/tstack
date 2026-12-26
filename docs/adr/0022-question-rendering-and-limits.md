---
patstack: decision-record/0.1
id: ADR-0022
kind: choice
status: proposed
origin: drafted
title: Question rendering and limits
topic: patstack.question-rendering-and-limits
statement: >-
  Questions are rendered as canonical marker blocks with JSON-encoded
  attributes and lettered options that carry their machine ids; a decision
  question offers 2 to 5 options; at most five questions are asked per turn;
  and a host may use a native question interface that carries the same fields.
question: How are questions rendered and how many may be asked at once?
options:
  - id: canonical-marker-blocks
    label: Canonical marker blocks with JSON attributes, lettered options with ids, numeric limits
    summary: >-
      Every question is extractable from any transcript by a regular
      expression and every answer maps back to a machine id, at the cost of
      some visible markup.
  - id: intent-free-form
    label: INTENT s.7 free form, without markers or numeric limits
    summary: >-
      Lettered options and a recommendation in natural prose; friendlier to
      write, but no program can reliably find, count or check the questions.
  - id: native-ui-only
    label: Native host question interface only, no text form
    summary: >-
      Structured questions and answers where hosts provide them, at the cost of
      tying conformance to host features and leaving no text form to audit.
recommended: canonical-marker-blocks
rationale: >-
  Transcripts become mechanically checkable, answers map back to run report
  ids, and the limits keep questions answerable. Free form is friendlier to
  write but unverifiable; native interfaces only would tie conformance to host
  features.
---

# ADR-0022: Question rendering and limits

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Questions are the part of Pat Stack the human experiences directly. Three kinds exist: `decision`, `information` and `approval` ([`core/INTERACTION-PROTOCOL.md`](../../core/INTERACTION-PROTOCOL.md), section "Question kinds and topics").
- Many of the protocol's guarantees are about questions: no question on a topic that already has an effective resolution (PS-INT-001), a fixed structure for decision questions (PS-INT-003), approvals before every sensitive operation (PS-AUT-012), questions only in permitted stages (PS-SKL-006). A program can check these only if it can find every question in a transcript and read its kind, topic, options and answer.
- The run report records each question with its id, options and answer ([ADR-0023](0023-run-report-as-evidence.md)); the conformance harness compares that record with the questions extracted from the transcript ([ADR-0018](0018-behavioural-evaluation.md)). Without a fixed rendering, extraction is guesswork.
- Some hosts offer a native question interface with structured options; others offer only text.
- A question needs to stay answerable: too many options, or too many questions at once, turns a decision into a survey.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.7 requires that "every genuine decision question should include at least two meaningful alternatives, identify the recommended option, and provide a concise explanation of its recommendation", that it "allow the user to introduce another option", and that the skill offer to persist the decision at a chosen scope; its database example shows lettered options and a persistence choice. INTENT s.13 lists "Questions contain meaningful alternatives" and "Recommendations include justification" among behavioural checks. INTENT sets a minimum of two options but no maximum, no limit per turn, and no rendering that a program could parse. No earlier ADR decides this.

## Question

How are questions rendered and how many may be asked at once?

## Options

### Option A: Canonical marker blocks with JSON attributes, lettered options with ids, numeric limits (`canonical-marker-blocks`)

Every question is a block opened by `[patstack:decision ...]`, `[patstack:information ...]` or `[patstack:approval ...]` and closed by the matching `[/patstack:...]` line. Marker attribute values are JSON, so topics, argv arrays and path tokens never break parsing. Options are lettered for reading, carry their machine id, and list the recommended option first; "Other" is always offered; a recommendation line gives the rationale; a decision question on a declared topic ends with the persistence offer. A decision question has 2 to 5 options, and at most five questions are asked per turn. A host may use a native question interface instead, provided it carries the same fields. The canonical templates are owned by `core/INTERACTION-PROTOCOL.md` (section "Decision questions: data and canonical rendering"). INTENT s.7's database question, rendered this way when no team or organization profile is installed (illustrative):

```text
[patstack:decision topic="tech-stack.database" reason="missing"]
**Decision needed: Which database should this project use?**
Searched repo:TECH-STACK.md and user:TECH-STACK.md for topic tech-stack.database (no profile is installed): no effective record exists.

A. PostgreSQL [id: postgresql] (recommended)
   Supports the required transactional model, concurrency and anticipated growth.
B. SQLite [id: sqlite]
   Simpler deployment, but less suitable for the expected concurrent write workload.
Other: describe a different option.

Recommendation: A, because the expected workload includes concurrent writes.

Keep this decision for:
1. This task only (default)
2. This repository, recorded in TECH-STACK.md
3. My personal preferences
Recommended: 2, because the database is a project-wide choice.
[/patstack:decision]
```

- Consequences: a regular expression extracts every question from any transcript, in any host; answers map back to option ids recorded in the run report; the limits keep each question and each turn answerable; a host with a native interface can still use it.
- Risks: the markers are visible markup in human-facing text; an agent that renders a block slightly wrong fails extraction, so the format has to be followed exactly; the limits are judgment calls, and a decision with more than five genuine alternatives has to be narrowed or split first.

### Option B: INTENT s.7 free form, without markers or numeric limits (`intent-free-form`)

Questions follow INTENT s.7's example: lettered options, a recommendation and a persistence choice in natural prose, with no markers and no limits beyond the minimum of two options.

- Consequences: natural to read and to write; matches INTENT's illustration exactly.
- Risks: no reliable extraction, so the number, kind, topic and options of questions cannot be checked by a program; answers cannot be mapped to option ids; nothing bounds the number of options or of questions per turn; most question requirements become judgment.

### Option C: Native host question interface only, no text form (`native-ui-only`)

Questions are asked only through each host's structured question interface.

- Consequences: the best experience where hosts provide such an interface; answers arrive structured.
- Risks: hosts without the interface cannot conform; conformance depends on vendor features, against INTENT s.15; transcripts and logs hold no text form for audit; the harness needs one integration per host.

## Other option

The maintainer may describe a different rendering or different limits, for example option A with up to seven options or no limit per turn. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. Transcripts become mechanically checkable, answers map back to run report ids, and the limits keep questions answerable. The main cost is visible markup and a format agents have to follow exactly. Option B is friendlier to write but leaves the question requirements unverifiable, and option C ties conformance to host features; option A keeps option C's advantage by allowing native interfaces that carry the same fields.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/INTERACTION-PROTOCOL.md` (area INT) owns the canonical blocks, the option rules, the batching limit and the allowance for native interfaces; `core/CORE-INSTRUCTIONS.md` copies the templates verbatim; `core/RUN-REPORT.md` (area RPT) fixes the run summary that ends each interactive run; `core/CONFORMANCE.md` (area CNF) extracts question blocks to corroborate the run report.
- The shared `option` definition in `schemas/common.schema.json` carries the id, label and summary every rendered option shows.
- Choosing option B removes question extraction from the harness and turns most question requirements into rubric items. Choosing option C requires a native-interface integration per host and removes the text templates.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-INT-003, PS-INT-007, PS-INT-012
- PS-RPT-006
- PS-CNF-007
