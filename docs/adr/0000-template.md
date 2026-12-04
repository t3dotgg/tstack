# ADR template

This file is the template for Pat Stack architecture decision records. It is not itself an ADR: it has no front matter and is not listed in the [index](README.md#index). To write an ADR, copy the skeleton below into `docs/adr/NNNN-kebab-title.md`, where `NNNN` is the next unused number, replace every `<placeholder>`, and delete the bracketed guidance lines.

Every ADR follows Pat Stack's own interaction protocol ([`core/INTERACTION-PROTOCOL.md`](../../core/INTERACTION-PROTOCOL.md)): it searches existing answers before asking, presents at least two genuinely viable alternatives, recommends exactly one with a rationale, leaves explicit room for an alternative the maintainer describes, and stays `proposed` until the maintainer decides. The [process](README.md#process) explains who may set which status.

## Skeleton

````markdown
---
patstack: decision-record/0.1
id: ADR-<NNNN>
kind: choice
status: proposed
origin: drafted
title: <Title, 1 to 120 characters>
topic: patstack.<kebab-title>
statement: >-
  <The recommended statement, as one normative sentence in plain prose.>
question: <The question, as one sentence.>
options:
  - id: <option-a-id>
    label: <Option A label>
    summary: <One or two sentences: what it is and its main trade-off.>
  - id: <option-b-id>
    label: <Option B label>
    summary: <One or two sentences.>
recommended: <option-a-id>
rationale: >-
  <Why the recommended option, in two to five sentences.>
---

# ADR-<NNNN>: <Title>

## Status

Proposed on <YYYY-MM-DD>. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

[When approved: "Approved on <date> by <name>." When superseded: "Superseded by [ADR-<MMMM>](<file>)." When rejected or revoked: the label, date and approver.]

## Context

<Facts, each with a link to its source: what the core, INTENT and research inputs say, and which constraints apply.>

Existing answers searched: <what docs/INTENT.md, earlier ADRs and any applicable preference or standard already say, and which part of the question they leave open. For an origin: authored record, cite the human's statement here: when, where, and what was stated.>

## Question

<One sentence, identical in meaning to the front matter question.>

## Options

### Option A: <label> (`<option-a-id>`)

<Description.>

- Consequences: <what changes if this option is chosen.>
- Risks: <what could go wrong, and for whom.>

### Option B: <label> (`<option-b-id>`)

<Description, consequences and risks, as for option A.>

[Options C to E are optional. Two to five options in total; at least two genuinely viable; no option included only to be rejected.]

## Other option

The maintainer may describe a different option. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option <letter>. <Rationale in two to five sentences, naming the main trade-off accepted and the alternative worth choosing if circumstances differ.>

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

<Which documents and requirement areas change if the recommended option is chosen, and what would change under the alternatives.>

## Dependent requirements

<Every requirement ID whose proposed marker names this ADR, or "None. No requirement carries a proposed marker naming this ADR.">
````

## Front matter guidance

The front matter is one decision record ([`core/DECISION-RECORDS.md`](../../core/DECISION-RECORDS.md)) carrying the schema tag `decision-record/0.1`; its validity rules for ADRs are PS-GEN-012 (owned by [`core/README.md`](../../core/README.md)). The notes below explain how ADRs use the fields; they do not restate those rules.

| Field | How an ADR uses it |
|---|---|
| `id` | `ADR-` plus the four-digit file number. Numbers are never reused. |
| `kind` | Always `choice`. |
| `status` | `proposed` until the maintainer decides; then `approved` or `rejected`; later `superseded` or `revoked`. Labels in the body: Proposed, Approved, Rejected, Superseded, Revoked. |
| `origin` | `drafted` for a proposal an agent wrote and nobody has answered; `authored` for a decision the maintainer stated, recorded with a citation in `## Context`; `asked` once the maintainer has answered the ADR's question. |
| `title` | The same text as the body's first heading, after `ADR-NNNN: `. |
| `topic` | `patstack.` followed by the file's kebab title, for example `patstack.manifest-format` for `0008-manifest-format.md`. The `patstack.` prefix is reserved for the core. |
| `statement` | The recommended option stated as a decision; once decided, the decided option. |
| `question`, `options`, `recommended`, `rationale` | The question as asked, two to five options, the recommended option id and why. Option ids are lower-case kebab words and never `other`. |
| `assumptions` | Optional: conditions whose change reopens the ADR, for example a size limit or a third-party format staying open. |
| `selected`, `value`, `approved_by`, `approved_on` | Added when the ADR is approved. `value` follows PS-DEC-011: the selected option's `value`, or its `id` when it has none. With `selected: other`, `other` holds the maintainer's text and `value` their value. |
| `supersedes`, `superseded_by` | Set on both ADRs when one replaces another. |

Quote dates (`"2026-12-03"`) for portability to older parsers; the result is the same under the YAML 1.2 core schema.
