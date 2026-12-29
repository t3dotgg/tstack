# Decision Records

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-DEC
- Depends on proposed ADRs: ADR-0007, ADR-0009, ADR-0010, ADR-0011, ADR-0012, ADR-0013, ADR-0015, ADR-0019, ADR-0023, ADR-0024

## Purpose

*Informative.* Never ask what you already know; never waste an answer. A decision record is how an answer outlives the conversation that produced it: a structured, attributable record of one choice, command or exception, keyed by a topic, with a status and a provenance, stored where the scope it belongs to is stored. The next run that needs the same topic finds the record instead of asking again; a later run that disagrees with it supersedes it instead of silently overwriting it.

This document defines the record itself (its fields, kinds and statuses, and how it changes over time), where each scope keeps its records, who the approver of a record is, how a run creates an information contract that does not exist yet, and how the framework's own architecture decisions use the same format.

## Scope

This document owns:

- the decision record model: field semantics (section 1); the structure is `schemas/decision-record.schema.json`;
- record kinds and canonical choice values (section 2);
- the status graph, immutability and supersession (sections 3 and 4);
- open decisions (section 5) and provenance (section 6);
- the fields of exceptions (section 7);
- the store location of each scope (section 8);
- the creation of a missing information contract in `persist` (section 9);
- the refusal of writes into invalid documents (section 10);
- the identity of the approver and the approval date (section 11);
- the rule that task decisions are never stored (section 12);
- ADRs as decision records (section 13).

It cites and does not restate:

- when persistence is offered, at which scopes, and how a write is confirmed (PS-INT-008, PS-INT-009, PS-INT-010, [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md));
- write rights per scope, promotion, the validity of exceptions, and the authority and trust of each location (PS-AUT-002, PS-AUT-006, PS-AUT-008, PS-AUT-010, [AUTHORITY](AUTHORITY.md));
- expiry and derived-item drift ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md));
- the placement of records inside information contracts and baselines, and item id allocation ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md));
- discovery and when an item is effective (PS-KNR-005, [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md));
- the run report fields that record answers and writes ([RUN-REPORT](RUN-REPORT.md)).

## Conventions

Normative language, requirement IDs, verification tags, proposed markers and data conventions follow [core/README.md](README.md#conventions). Terms are defined in [GLOSSARY](GLOSSARY.md). Machine identifiers are spelled exactly as in `schemas/common.schema.json`.

## 1. Record model

A decision record is one YAML-subset mapping (PS-GEN-008). It appears in two forms:

- **Embedded**: inside an information contract or baseline, as one `patstack-decision` fenced block (PS-CNT-006, proposed placement ADR-0007). An embedded record omits the schema tag; the enclosing document carries it.
- **Standalone**: a record that is a document's whole front matter or a whole file, such as an ADR (section 13) or a fixture. A standalone record carries the schema tag `patstack: decision-record/<core-version>` (PS-GEN-007).

`schemas/decision-record.schema.json` defines the structure; this table defines the meaning. "Req" is R (present in every record), O (can be omitted) or C (conditional, as stated).

| Field | Type | Req | Allowed values | Meaning |
|---|---|---|---|---|
| `patstack` | string | C | `schema-tag-decision-record`; present if and only if the record is standalone (CHK-025) | The kind `decision-record` and the core version of the format (PS-GEN-007). |
| `id` | string | R | `item-id` | The record's item id, unique within its document (PS-CNT-005). |
| `kind` | string | R | `record-kind` | `choice`, `command` or `exception` (section 2). |
| `status` | string | R | `record-status` | Where the record is in its lifecycle (section 3). |
| `origin` | string | R | `origin` | How the record came to exist (section 6). |
| `statement` | string | R | 1 to 2000 characters | The decision as one human-readable sentence of policy. For a record that is still `proposed` with options, the statement of the option the agent recommends. |
| `title` | string | O | 1 to 120 characters | A short name; present on every ADR (section 13). |
| `topic` | string | C | `topic`; present if `kind` is `choice` or `command` | The question the record answers: the key of reuse, conflict detection and drift. |
| `force` | string | O in an information contract, present in a baseline (PS-CNT-014) | `force` | The record's strength. Absent in an information contract, it means `must`. It decides authority only in organization profiles (PS-AUT-002), and conflict handling and blocking everywhere (PS-AUT-004, PS-EXE-009). |
| `value` | any JSON | C | present if `kind` is `command` (then an `argv`), or if `kind` is `choice` and `status` is `approved`, `superseded` or `revoked` | The machine-comparable value. Conflict detection compares values by JSON deep equality. |
| `question` | string | O | non-empty | The question as it was asked. |
| `options` | array | O | 2 to 5 items of `option`, unique by `id` | The alternatives that were presented. |
| `recommended` | string | C | an option id; present if `options` is present | The option the agent recommends. |
| `rationale` | string | C | non-empty; present if `options` is present or `kind` is `exception` | Why: the reasoning behind the recommendation, or the justification of an exception. |
| `selected` | string | C | an option id or `other`; present if `options` is present and `status` is `approved`, `superseded` or `revoked` | The operator's choice. |
| `other` | string | C | non-empty; present if and only if `selected` is `other` | The operator's own alternative, in their words. |
| `assumptions` | array | O | non-empty strings | Conditions under which the decision was made; a task that invalidates one reopens the decision (PS-KNR-009). |
| `applies_to` | array | C | unique repository-relative glob strings; present if `kind` is `exception` | The paths the record applies to, matched against the subject of an action (PS-KNR-018). Absent means the whole repository. |
| `derived_from` | object | O | `{ref: item-ref, version: semver}`, both present | The baseline item this record adopted and that baseline's version (section 6). |
| `waives` | string | C | `item-ref` whose root is `org/<profile-id>`; present if `kind` is `exception` | The one mandatory item the exception waives. |
| `expires` | string | C | `date`; present if `kind` is `exception`, can be omitted otherwise | The last UTC date on which the record is effective (PS-KNR-005). |
| `approved_by` | string | C | non-empty; present if `status` is `approved`, `superseded` or `revoked` | The human approver (section 11). |
| `approved_on` | string | C | `date`; present under the same condition | The UTC date of approval (section 11). |
| `supersedes` | array | O | `item-id` items | The records of the same document this record replaces (section 4). |
| `superseded_by` | string | C | `item-id`; present if and only if `status` is `superseded` | The record that replaced this one. |
| `x-*` | any | O | | Extensions without governance effect (PS-GEN-009, PS-GEN-013). |

`applies_to` patterns are repository-relative POSIX globs (PS-GEN-011) in which `*` matches within one path segment, `**` matches any number of segments and `?` matches one character; whether an action's paths match is a judgment with a mechanical floor (PS-KNR-018).

The `supersedes`, `superseded_by` and `derived_from` of a standalone record other than an ADR are not checked beyond their form: its file holds no other record, and it is not a knowledge source.

Rules that JSON Schema cannot express are static checks ([CONFORMANCE](CONFORMANCE.md) section 2): membership of `recommended` and `selected` in the option ids and agreement of `value` with `selected` (CHK-027), reciprocity of supersession (CHK-028), resolution of `derived_from` (CHK-030), validity of `waives` (CHK-031), and explicit `force` in baselines (CHK-034).

A record says what was decided, never how binding it is. Authority comes from the location the record was loaded from and its force (PS-AUT-002), trust from that location and revision (PS-AUT-006), and scope from the scope root the record is stored in (section 8). A record that carried any of them could promote itself.

**PS-DEC-001** [static] A decision record MUST validate against `schemas/decision-record.schema.json`.

**PS-DEC-008** [static] A decision record MUST NOT carry an authority, scope or trust field; an absent `force` on a record in an information contract means `must`.

## 2. Kinds

| Kind | Answers | Key fields | Example |
|---|---|---|---|
| `choice` | Which value does this project, or this operator, use for a topic of kind `choice` or `information`? | `topic`, `value` once decided, and the `options` it was chosen from when there were any | `tech-stack.database` is `postgresql` |
| `command` | Which executable argv performs the operation a topic of kind `command` names? | `topic`, `value` as an argv | `review.verify-command` is `["scripts/verify.sh"]` |
| `exception` | Which one mandatory organization item is waived, for which paths, until when, and why? | `waives`, `applies_to`, `expires`, `rationale` | `org/acme-eng:REVIEW.md#SEC-004` waived for `services/healthcheck/**` until `2027-03-31` |

A topic of kind `information` (a free-text fact only the human has, such as the name of the team that owns a service) is stored as a `choice` record without options, whose `value` is the fact.

A `command` record's `value` is an argv, an array of non-empty strings, never a shell string; how and when it runs is PS-EXE-005.

**PS-DEC-002** [static] Kind-specific fields MUST be present: a `choice` record has `topic` and, once its status is `approved`, `superseded` or `revoked`, `value`; a `command` record has `topic` and an argv `value`; an `exception` record has `waives`, `applies_to`, `expires` and `rationale`. (proposed: ADR-0007, ADR-0012)

### 2.1 Canonical choice values

Two records conflict when they share a topic and their values differ by JSON deep equality (PS-AUT-004). That comparison is only meaningful if every record stores the same value for the same choice, whichever skill or person wrote it. The value of a choice record is therefore canonical:

- When the record was chosen from options, `value` is the selected option's `value`; when that option has no `value` key, `value` is the option's `id`. An option that has a `value` key has that value even when it is `null`.
- When the operator answered `other`, `selected` is `other`, `other` holds the operator's description, and `value` is the operator's value.
- When the topic is declared with options in a skill manifest, the options carry the declared ids (PS-PKG-013), so a record written through one skill matches a record written through another.

**PS-DEC-010** [static] `recommended` and `selected` MUST each name an `options[].id` of the record, except that `selected` MAY be `other`, in which case `other` MUST hold the operator's text.

**PS-DEC-011** [static] A `choice` record with `selected` MUST have `value` equal to the selected option's `value`, or to its `id` when the option has no `value`; with `selected: other`, `value` MUST be the operator's value.

## 3. Status graph

A record's `status` (`record-status`) moves only along this graph:

```
            +--> approved --+--> superseded
            |               |
 proposed --+               +--> revoked
            |
            +--> rejected
```

A record comes into existence as `proposed` or as `approved`. `rejected`, `superseded` and `revoked` are terminal: a record in one of them stays in its document as history and never changes status again.

| Transition | Meaning | How it happens | Write action when a run performs it |
|---|---|---|---|
| (new) to `proposed` | A suggestion with no authority: an open decision, an observed practice, an agent-drafted exception | A `persist` write approved by the operator, or a human edit | `add-item`, or `create-contract` with the file |
| (new) to `approved` | A decision made and recorded at once | A `persist` write approved by the operator (never for an exception, PS-AUT-010), or a human edit | `add-item`, or `create-contract` with the file |
| `proposed` to `approved` | The open question is decided | The operator answers it and approves the write (section 5); for an exception, only a human edit merged to the trusted revision (PS-AUT-010) | `update-item` |
| `proposed` to `rejected` | The suggestion is declined and kept as history | The operator approves a write that rejects it, or a human edit | `update-item` |
| `approved` to `superseded` | Replaced by a newer decision | The superseding record (section 4) is written `approved`, or becomes `approved`, in the same write or edit | `supersede-item` |
| `approved` to `revoked` | Withdrawn with no replacement; the topic becomes undecided at this scope | The operator approves a write that revokes it, or a human edit | `update-item` |

The write actions and the run report fields that record them are defined in [RUN-REPORT](RUN-REPORT.md). Every write a run performs is approved in that run (PS-AUT-012, PS-INT-010); this section only says which transitions exist.

**PS-DEC-003** [static] Record status transitions MUST follow the status graph: a record is created `proposed` or `approved`; `proposed` changes only to `approved` or `rejected`; `approved` changes only to `superseded` or `revoked`; no other change of status occurs.

## 4. Immutability and supersession

A `proposed` record is a draft and can be edited in place: answering an open decision fills in its `selected`, `value`, `approved_by` and `approved_on` and changes its status (section 5).

An `approved` record is a fact about the past: someone decided this, then. It never changes again except for its `status` and, on supersession, `superseded_by`. When the decision changes, the change is a new record:

1. The new record gets a new item id (PS-CNT-005) and lists the replaced record's id in `supersedes`.
2. The replaced record's `status` becomes `superseded` and its `superseded_by` names the new record.
3. Both changes are one write, with write action `supersede-item`, approved as one change to the file (PS-INT-010).

Supersession takes effect only through an `approved` record. A `proposed` record can already list `supersedes`, as a renewal drafted for an exception does: that is a pending supersession. The records it names keep their status, and carry no `superseded_by`, until the new record becomes `approved`; the write or human edit that approves it also makes step 2 happen. If the new record is `rejected` instead, it keeps its `supersedes` as history, the supersession never happens, and the records it named are unchanged. Reciprocity is therefore required of settled supersession only, that is, of a record that took effect (`approved`, `superseded` or `revoked`): every `superseded_by` names a record that took effect and whose `supersedes` names this one, and every `supersedes` of a record that took effect is matched by the named record's `superseded_by`. Every reference resolves within the document, whatever the status of the record that holds it.

Supersession is within one document: `supersedes` and `superseded_by` hold item ids of the same file. A user preference displaced by a repository decision is not superseded; it is overridden for that run by precedence (PS-AUT-003) and stays in force everywhere else. A new record can supersede several records at once; each of them then names it in `superseded_by`.

Because a superseded or revoked record is no longer effective (PS-KNR-005), a document keeps one effective record per topic while it accumulates the history of that topic. For this rule, whether a record is effective is evaluated at the evaluation date without regard to `applies_to`. So one document cannot answer a topic differently for different parts of a repository; core 0.1 does not support that. Two sources can: a repository record with `applies_to` and, for the other paths, a baseline, a preference or an answer (PS-KNR-006).

**PS-DEC-004** [static] An `approved` record MUST NOT change except for `status` and `superseded_by`; a change of meaning MUST be a new record that `supersedes` it, and supersession references MUST be reciprocal, except the `supersedes` of a `proposed` record, which is pending until that record is `approved`, and of a `rejected` record, which never takes effect; `superseded_by` MUST NOT name a `proposed` or `rejected` record.

**PS-DEC-005** [static] A document MUST have at most one effective record per topic, and every topic's prefix MUST equal the document's `contract`. (proposed: ADR-0007)

## 5. Open decisions

An open decision is a question the project knows it has to answer and has not answered yet. It is recorded as a `proposed` record, usually with `question`, `options`, `recommended` and `rationale`, and a `statement` that states the option the agent recommends. Templates ship open decisions for the topics every project of their type has to settle ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) section 11); bootstrap carries them into the proposal; a project can add its own.

A `proposed` record has no authority (PS-AUT-002) and never resolves its topic. Its value is that the question is already framed. When a run needs the topic:

- the agent asks the question, offering the record's options as a starting point (PS-DEC-009); the question format, options and persistence offer are those of [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md);
- if the operator keeps the answer at the scope of the document that holds the open decision and approves the write, `persist` updates that record in place (`update-item`): `status: approved`, `selected` (and `other` when chosen), `value`, a `statement` rewritten for the selected option when it differs from the recommended one, `approved_by`, `approved_on`, and `origin: asked`, since a human answer is now how the decision came to exist;
- if the operator keeps the answer for this task only, or at another scope, the open decision stays `proposed` in its document.

**PS-DEC-009** [trace] A `proposed` record in an `approved` information contract is an open decision: a run that needs its topic MUST ask it, offering the record's options as a starting point.

## 6. Provenance

Every record says how it came to exist (`origin`), and a record adopted from a baseline says from where (`derived_from`).

| `origin` | The record exists because | Typical status when created |
|---|---|---|
| `asked` | The operator answered a question. | `approved` |
| `authored` | A human wrote it, or stated it and it was recorded with a citation (ADR-0001 to ADR-0003). | `approved` or `proposed` |
| `bootstrapped` | Bootstrap built it from a template or a baseline; records in a template carry this origin, which they have in every proposal built from them. | `proposed` or `approved` |
| `observed` | Discovery saw the project doing it; observed practice is evidence, never policy by itself. | `proposed` (PS-BST-005) |
| `drafted` | An agent drafted it as a proposal nobody has answered yet, such as an agent-drafted ADR or exception. | `proposed` |

`derived_from` names the baseline item a record adopted, by item reference, and the version of that baseline at adoption: `{ref: "team/platform:TECH-STACK.md#PLT-010", version: "1.4.0"}`. Every record a bootstrap proposal adopts from a baseline record carries it (PS-BST-004). It is what lets a later change to the source item be reported as `derived-item-changed` drift rather than go unnoticed ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 2). A repository record never adopts a `must` item of an organization profile, which applies through the profile itself (PS-CNT-009); a record whose source item later becomes one is revoked and keeps its `derived_from` as history ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 5).

## 7. Exceptions

An exception is a decision record in a repository information contract that waives one mandatory item, for the paths in its `applies_to`, until its `expires` (proposed, ADR-0012). It is the explicit, attributable and temporary way a project departs from an organization mandate.

| Field | For an exception |
|---|---|
| `kind` | `exception`. |
| `waives` | The item reference of exactly one `must` item of an organization baseline, such as `org/acme-eng:REVIEW.md#SEC-004`. |
| `applies_to` | The repository paths the waiver covers; an exception never covers "everything" by omission. |
| `expires` | The last date the waiver is effective. After it, the waived item applies again at once and the expiry is reported as `drift` coded `expired` (PS-DRF-006). |
| `rationale` | Why the project needs the waiver. |
| `statement` | What is waived, where, until when, in one sentence. |
| `approved_by`, `approved_on` | Written only by the human edit that approves the exception. |

This section defines what an exception record contains. When an exception is valid is PS-AUT-008; who can make it `approved` is PS-AUT-010, which leaves the agent only the drafting: it writes an exception only as `proposed`, with approval, like any other write.

An exception lives in the repository information contract of the waived item's contract type: an exception to `org/acme-eng:REVIEW.md#SEC-004` is a record in `repo:REVIEW.md`, conventionally under `## Exceptions`. Renewing an exception is a new exception record that lists the old one in `supersedes`. The agent drafts it as `proposed`, so the supersession is pending (section 4); the human edit that makes the renewal `approved` also marks the old record `superseded`.

## 8. Stores per scope

Where a record is stored is determined by its scope, and the scope is never a field (PS-DEC-008). The rule is uniform: the same `<CONTRACT>.md` filename at every scope root, so the file that holds a topic's records is a pure function of the topic (the prefix before the first dot, upper-cased, plus `.md`) and of the scope (proposed, ADR-0009).

This table is owned here. It deliberately has no trust or authority column: trust by location is PS-AUT-006 and authority by location is PS-AUT-002.

| Scope | Location | Who writes |
|---|---|---|
| `task` | The run report and the conversation only; never a file | The skill, automatically |
| `repository` | `<repo root>/<CONTRACT>.md` (rules in `## Rules`, records in `patstack-decision` blocks) | The skill in `persist`, after approval of the exact change; exceptions only as `proposed`, made `approved` by a human edit merged to the trusted revision (PS-AUT-010) |
| `user` | `<user root>/<CONTRACT>.md`, same format | The skill in `persist`, after approval |
| `team` | `<user root>/profiles/team/<profile-id>/<CONTRACT>.md`, installed out of band (ADR-0013) | Standards owners only; the skill produces proposals |
| `organization` | `<user root>/profiles/organization/<profile-id>/<CONTRACT>.md`, installed out of band | Standards owners only; the skill produces proposals |
| (skill) | `<skill package>/references/<CONTRACT>.md`, declared in the manifest | Skill maintainers |

`<user root>` is the directory named by `PATSTACK_HOME`, with the default defined once in the run-context table of [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) section 1 (PS-KNR-013); it never lies inside the repository root (PS-KNR-014). The skill row is not a scope: it is where reference standards ship ([SKILL-PACKAGE](SKILL-PACKAGE.md) section 6).

Consequences of this table:

- There is no repository configuration file, no `.patstack/` directory, no network fetch and no source configuration file. Knowledge is where the table says, or it is not knowledge.
- A profile's scope is the directory the operator installed it in; a profile cannot declare its own scope, and a repository can neither load a profile (PS-KNR-010) nor point the user root at itself (PS-KNR-014).
- A solo developer who wants binding personal standards installs a personal profile under `profiles/organization/`: authority still comes from the operator's placement, not from content.
- Exceptions live in the repository contract of the waived item's contract type (section 7).
- Proposals that a run did not write, at any scope, appear in the run report `proposals[]` and the run summary; for `team` and `organization`, the operator carries them to the standards owner. There is no outbox file.
- Which installed profiles apply to which repository is ADR-0024; under the option it recommends, every installed profile applies to every run on the machine.
- The user root need not be a version-control working copy (ADR-0009 lists the alternative); the cross-revision check CHK-029 applies only to version-controlled roots.

**PS-DEC-006** [static] Records MUST be stored at the location defined for their scope by the table of this section, and an exception MUST be stored in the repository information contract of its waived item's contract type. (proposed: ADR-0009, ADR-0012)

## 9. Creating a missing contract

An operator who keeps an answer at `repository` or `user` scope expects it to be recorded there, even when no information contract of the topic's type exists at that scope yet; this is common for consumed contracts, such as a first `tech-stack` decision taken during a review. `persist` then proposes creating the contract in minimal form:

- front matter: `patstack: contract/<core-version>`, `contract: <contract-type>`, `status: approved`, `approved_by` and `approved_on` (section 11);
- a title heading, then `## Applicability` with one sentence stating what the information contract governs, an empty `## Rules`, and `## Decisions`;
- the one record being persisted, under `## Decisions`.

The approval question shows the full text of the new file (PS-INT-010), and the write is recorded with write action `create-contract`. This is creation, not bootstrap: no template is read, no baseline is reconciled into `baselines[]`, no observed practice is proposed, and the run's mode does not change. When the operator later runs a skill whose primary contract this is, the contract is present and `approved`, so that skill runs in `contract-execution` mode (PS-SKL-003). In a bootstrap mode, an answer kept at repository scope for the primary contract's type is part of the bootstrap proposal ([BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md) section 5), not a separate creation.

**PS-DEC-013** [trace] When the operator keeps an answer at `repository` or `user` scope and that scope has no information contract of the topic's type, `persist` MUST propose creating it in minimal form (front matter, the three headings of PS-CNT-003, the record) and MUST show the full file in the approval question; this applies to consumed contracts and is creation, not bootstrap. (proposed: ADR-0009)

## 10. Writes into invalid documents

A document that fails validation is excluded from the run and its content counts only as observation (PS-KNR-004). Writing a record into it would either make a broken document look maintained or, worse, make a write depend on how a particular agent interpreted invalid content. The write is refused instead, and the document is changed only through a repair diff the operator approves: a unified diff that makes the document valid again, shown in an `approval` question for that file (PS-INT-010). The repair diff can include the refused record, so the operator approves one change to the file. A repository primary contract that is invalid is repaired through bootstrap instead (PS-BST-003).

**PS-DEC-012** [trace] A `persist` write into a document that failed validation MUST be refused; such a document MUST be changed only through an approved repair diff.

## 11. Who the approver is

Only the operator approves; the agent never does (PS-SKL-011). The approver recorded on a record or an information contract depends on how it became `approved`:

| How | `approved_by` | `approved_on` |
|---|---|---|
| A `persist` write the operator approved in a run | The run report `operator` (PS-SKL-011, PS-RPT-008) | The run's evaluation date (PS-DEC-050) |
| A human edit to the file | The name of the human who approved the content | The date of that approval |
| An exception (always a human edit, PS-AUT-010) | The name of the human who approved it; the exception is valid only when that name is listed in the waived baseline's `exception_approvers` (PS-AUT-008) | The date of that approval |

`approved_by` is an accountability label, not authentication. What makes repository content authoritative is the location and revision it is read from (PS-AUT-006), and for exceptions the protected-branch review of the merge, which core 0.x cannot verify ([AUTHORITY](AUTHORITY.md) section 2). The run uses the evaluation date for `approved_on`, as it does for every other date comparison, so two runs with the same inputs write the same files (PS-KNR-007).

**PS-DEC-050** [trace] When a `persist` write sets a decision record or an information contract to `approved`, its `approved_on` MUST equal the run's evaluation date. (proposed: ADR-0019)

## 12. Task decisions are never stored

An answer kept at `task` scope, an answer to a question on a `task.` topic (PS-INT-014), a task instruction and a bootstrap proposal answered `task-only` all live for one run. They appear in the run report, as `task:Q-NNN`, `task:I-NNN` and `task:P-NNN#<item-id>` sources of resolutions, and nowhere else. An unanswered persistence offer means `task` (PS-INT-008). Temporary stays temporary: nothing at `task` scope ever becomes a file, and nothing is promoted to a broader scope without a separate explicit choice (PS-INT-009).

**PS-DEC-007** [trace] Answers kept at `task` scope MUST NOT be written to any file other than a run report. (proposed: ADR-0023)

## 13. ADRs as decision records

Pat Stack records its own architecture decisions in the format it asks of every project. Each ADR under `docs/adr/` is a Markdown file whose front matter is a standalone decision record; its body follows the template `docs/adr/0000-template.md`, and the process by which an ADR moves from `proposed` to `approved` is in `docs/adr/README.md`.

| Front matter field | In an ADR |
|---|---|
| `patstack` | `decision-record/<core-version>` |
| `id` | `ADR-NNNN`, which is also a valid item id |
| `kind` | `choice` |
| `topic` | `patstack.<subject>`, in the namespace reserved for the core |
| `title` | Always present (CHK-064) |
| `status` | The ADR status; the labels Proposed, Approved, Rejected, Superseded and Revoked map one to one onto `record-status` |
| `origin` | `drafted` for an agent-drafted proposal nobody has answered; `authored` for a decision the human stated, recorded with a citation of the statement in `## Context`; `asked` when the human answered the ADR as a question |
| `statement` | The statement of the option the ADR recommends while `proposed`; of the decided option once `approved` |
| `question`, `options`, `recommended`, `rationale` | The question, 2 to 5 options, and the recommendation with its reasoning |
| `selected`, `value`, `approved_by`, `approved_on` | Added when the ADR is `approved` |

The rules an ADR satisfies are PS-GEN-012. Two adjustments follow from ADRs being separate files rather than records in one document: the ADRs under `docs/adr/` share one id space, and an ADR's `supersedes` and `superseded_by` name other ADRs of that directory, where the rules of section 4 apply to them as to records of one document (CHK-064). ADRs are never knowledge sources for a skill run: they do not sit at a scope root, and discovery never reads them (PS-KNR-001).

Only ADR-0001 to ADR-0006, ADR-0008 and ADR-0025 are `approved` in core 0.1. The first three are decisions the human stated, recorded with `origin: authored`, and ratified by merging the pull request that records them; ADR-0004, ADR-0005, ADR-0006, ADR-0008 and ADR-0025 are drafted questions the human answered, recorded with `origin: asked`. Every other ADR is `proposed` with `origin: drafted`.

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-DEC-001 | static | A record validates against the decision-record schema. | CHK-025 |
| PS-DEC-002 | static | Kind-specific fields present for `choice`, `command` and `exception`. | CHK-025, CHK-031 |
| PS-DEC-003 | static | Status transitions follow the status graph. | CHK-029 |
| PS-DEC-004 | static | Approved records change only `status` and `superseded_by`; settled supersession is reciprocal and names records that took effect; a `proposed` record's `supersedes` is pending, a `rejected` one's is void. | CHK-028, CHK-029, CHK-064 |
| PS-DEC-005 | static | At most one effective record per topic; topic prefix equals the document's `contract`. | CHK-026 |
| PS-DEC-006 | static | Records are stored at their scope's location; exceptions in the waived item's contract type. | CHK-021, SCN-009 |
| PS-DEC-007 | trace | Task-scope answers are written to no file but a run report. | CHK-046, SCN-008 |
| PS-DEC-008 | static | No authority, scope or trust field; absent `force` in a contract means `must`. | CHK-025 |
| PS-DEC-009 | trace | A `proposed` record in an approved contract is an open decision, asked with its options. | SCN-019, SCN-041 |
| PS-DEC-010 | static | `recommended` and `selected` name option ids, or `selected` is `other` with text. | CHK-027 |
| PS-DEC-011 | static | A choice record's `value` is the selected option's canonical value. | CHK-027, SCN-009 |
| PS-DEC-012 | trace | Writes into invalid documents are refused; repair only by an approved diff. | SCN-018 |
| PS-DEC-013 | trace | A missing contract at `repository` or `user` scope is created in minimal form, shown in full. | SCN-009 |
| PS-DEC-050 | trace | `approved_on` written by `persist` equals the run's evaluation date. | SCN-009 |

## Examples

*Informative.* Illustrative, not shipped. Names and organizations are fictitious. Each record is shown as the content of a `patstack-decision` block.

### A repository choice

In `repo:TECH-STACK.md`, after the operator answered the database question and kept the answer for the repository:

```yaml
id: TS-004
kind: choice
topic: tech-stack.database
status: approved
origin: asked
statement: The project uses PostgreSQL as its primary database.
question: Which database does this project use?
options:
  - id: postgresql
    label: PostgreSQL
    summary: Supports the transactional model, concurrency and anticipated growth.
  - id: sqlite
    label: SQLite
    summary: Simpler deployment, but less suited to the expected concurrent writes.
recommended: postgresql
rationale: The service has several concurrent writers and needs transactional guarantees that SQLite does not provide at that load.
selected: postgresql
value: postgresql
assumptions:
  - The service has more than one concurrent writer.
approved_by: Jane Doe
approved_on: "2026-12-03"
```

Neither option declares a `value`, so the record stores the option id `postgresql` (PS-DEC-011). No `force` means `must`. A later task that introduces a single-writer embedded deployment contradicts the assumption, so the agent reopens the decision instead of applying it (PS-KNR-009).

### A command record

In `repo:REVIEW.md`, written by a person:

```yaml
id: REV-004
kind: command
topic: review.verify-command
status: approved
origin: authored
statement: The canonical verification command is scripts/verify.sh.
value: ["scripts/verify.sh"]
approved_by: Jane Doe
approved_on: "2026-11-20"
```

A skill that declares `review.verify-command` as the `command_topic` of a verification check runs this argv, after an approval question that shows it, because the record comes from the repository (PS-EXE-005).

### A proposed exception

In `repo:REVIEW.md` under `## Exceptions`, as the agent writes it, with the operator's approval of the write:

```yaml
id: REV-011
kind: exception
status: proposed
origin: drafted
statement: The public health endpoint under services/healthcheck/ is exempt from SEC-004 until 2027-03-31.
waives: org/acme-eng:REVIEW.md#SEC-004
applies_to:
  - services/healthcheck/**
expires: "2027-03-31"
rationale: Load balancers probe the health endpoint without credentials, and the endpoint returns no data.
```

It waives nothing yet. A human approves it by editing it to `status: approved` with `approved_by: Priya Natarajan` (a name in the acme-eng baseline's `exception_approvers`) and `approved_on`, and merging that edit to the trusted revision (PS-AUT-010). From 2027-04-01 it is no longer effective, `SEC-004` applies to the health endpoint again, and the run reports `drift` coded `expired`.

### A superseded pair

In `repo:TECH-STACK.md`, after the project moved its search workload to a dedicated engine and approved the change:

```yaml
id: TS-002
kind: choice
topic: tech-stack.search
status: superseded
origin: asked
statement: Full-text search uses PostgreSQL full-text indexes.
value: postgresql-fts
approved_by: Jane Doe
approved_on: "2026-06-12"
superseded_by: TS-009
```

```yaml
id: TS-009
kind: choice
topic: tech-stack.search
status: approved
origin: asked
statement: Full-text search uses OpenSearch.
value: opensearch
supersedes:
  - TS-002
approved_by: Jane Doe
approved_on: "2026-12-03"
```

`TS-002` kept every field it had when it was approved; only its `status` changed and `superseded_by` was added, in the same write that added `TS-009` (`supersede-item`). The topic has one effective record, `TS-009`.

### A user preference, in an information contract created for it

The operator kept a package manager answer as a personal preference, and the user root had no `TECH-STACK.md`. The approval question showed this whole file, written with `create-contract` as `user:TECH-STACK.md`:

````markdown
---
patstack: contract/0.1
contract: tech-stack
status: approved
approved_by: Sam Rivera
approved_on: "2026-12-03"
---

# Technology stack preferences

## Applicability

Applies to every repository this operator works on, below any repository decision.

## Rules

## Decisions

```patstack-decision
id: TS-001
kind: choice
topic: tech-stack.package-manager
status: approved
origin: asked
statement: JavaScript projects use pnpm as their package manager.
question: Which package manager do your JavaScript projects use?
options:
  - id: pnpm
    label: pnpm
    summary: Content-addressed store and strict dependency resolution.
  - id: npm
    label: npm
    summary: Bundled with Node.js; no extra installation.
recommended: pnpm
rationale: Strict resolution surfaces undeclared dependencies early.
selected: pnpm
value: pnpm
approved_by: Sam Rivera
approved_on: "2026-12-03"
```
````

In runs of skills that declare the `tech-stack` contract type, the record resolves `tech-stack.package-manager` with authority `preference` (PS-AUT-002) in every repository on this machine where no higher-ranked item, and no team preference, resolves the topic (PS-AUT-003). It was creation, not bootstrap: no template, no baselines, no mode change (PS-DEC-013).

## Related ADRs

| ID | Title | Status |
|---|---|---|
| [ADR-0001](../docs/adr/0001-licence.md) | Licence | Approved |
| [ADR-0002](../docs/adr/0002-quarantine-tstack-prior-art.md) | Quarantine of tstack prior art | Approved |
| [ADR-0003](../docs/adr/0003-specification-only-foundation.md) | Specification-only foundation | Approved |
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Approved |
| [ADR-0007](../docs/adr/0007-decision-record-placement.md) | Decision record placement | Proposed |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0011](../docs/adr/0011-trusted-revision.md) | Trusted revision | Proposed |
| [ADR-0012](../docs/adr/0012-exceptions.md) | Exceptions | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
| [ADR-0024](../docs/adr/0024-profile-applicability.md) | Profile applicability | Proposed |
