# Run Report

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-RPT
- Depends on proposed ADRs: ADR-0019, ADR-0022, ADR-0023

## Purpose

*Informative.* A run report is the structured record of one run: who operated it, which mode it ran in, which stages it entered, what it read, what governed each topic, which questions it asked and how they were answered, what it wrote and proposed, what it found, what its checks showed, and how it ended. It exists so that behaviour that would otherwise live only in a transcript becomes something a conventional program can check, and so that every interactive run ends with the same summary in the same order. Its structure, and the requirement to produce it, are proposed in ADR-0023.

## Scope

This document owns: the run report's field semantics; its delivery; path tokens, task tokens and proposal item references as they appear in a report; invariants I1 to I13; the enforcement of severity per finding code; the fields excluded from comparison; the operator identity field; the run summary and its fixed section order.

It references and never restates: the structure itself (`schemas/run-report.schema.json`, described in [schemas/README](../schemas/README.md)); every rule that an invariant expresses, each cited by its owning requirement; the finding codes and their severities, owned by [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md), [AUTHORITY](AUTHORITY.md) and [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md); the run context ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) section 1, PS-KNR-013); the stage grammar and outcome rule ([SKILL-CONTRACT](SKILL-CONTRACT.md), PS-SKL-001, PS-SKL-008); secrets (PS-EXE-010); harness corroboration ([CONFORMANCE](CONFORMANCE.md), PS-CNF-007).

## Conventions

The conventions of [the core README](README.md#conventions) apply: BCP 14 keywords, requirement IDs, verification tags (`[static]`, `[trace]`, `[judged]`) and proposed markers. Terms are defined in [GLOSSARY](GLOSSARY.md) and machine identifiers are spelled as in `schemas/common.schema.json`.

## 1. A run report is a claim

A run report is written by the agent under test, so it is a claim about the run, not proof of it. Its value comes from two properties. First, its structure and invariants are mechanical: a program can tell whether a report is internally consistent (the outcome follows from its stages and checks, every write references an approval, every resolution comes from a valid source). Second, its claims are corroborated: the conformance harness compares each claim with independent evidence (the filesystem diff for writes, the command shim log for commands and effects, the extracted question blocks for questions), and a contradicted claim fails the scenario (PS-CNF-007). A skill's own statement that it conforms is never evidence (PS-CNF-005).

**PS-RPT-005** [trace] The agent MUST NOT read run reports or proposals as knowledge sources. (proposed: ADR-0023)

A report records what one run did with the knowledge it had. Reading an old report as knowledge would turn a temporary `task` answer, an assumed answer or an unapproved proposal into policy by the back door. Old reports found in the workspace or the user root are ignored by discovery, whatever they contain.

## 2. Delivery

**PS-RPT-002** [trace] The agent MUST write a run report to the path in `PATSTACK_RUN_REPORT` when that variable is set, and MUST present the run summary in every interactive run. (proposed: ADR-0019, ADR-0023)

Delivery works as follows:

- **Which runs.** When `PATSTACK_RUN_REPORT` is set, a report is written whatever the outcome, including runs whose `discover` stage was `blocked` or `failed` and runs the operator cancelled. When it is unset, nothing is written; an interactive run still presents the run summary (section 8), which renders the content a report would hold.
- **When it is written.** After the last stage entry, once the outcome is derived (PS-SKL-008), as one JSON document encoded in UTF-8, replacing any file at that path. The path's validation and containment are defined by the run-context table and PS-KNR-014.
- **What the write is not.** It is not a knowledge write (PS-SKL-005), not an effect of `execute` (PS-EXE-006), and not a sensitive operation, so it needs no approval (PS-AUT-012).
- **When it cannot be written.** A report cannot record its own write failure. If the write fails, the run summary says so in a final line after `Blocked actions`; the outcome is unchanged. If `PATSTACK_RUN_REPORT` itself is invalid, `discover` fails (run-context table) and the report is not written; the run summary is then its only rendering, so the run renders it even when non-interactive.
- **Non-interactive runs.** The written report is the record. Rendering the run summary into the run's output is permitted and follows section 8.

## 3. Field semantics

The schema fixes structure: field names, types, required fields, enumerations and the invariants marked "(schema)" in section 5. This section fixes meaning.

**PS-RPT-001** [static] A run report MUST validate against `schemas/run-report.schema.json`. (proposed: ADR-0023)

| Field | Meaning |
|---|---|
| `patstack` | The schema tag `run-report/<core-version>`, carrying the core in force (PS-PKG-008). |
| `skill` | The `id` and `version` of the skill under run, from its manifest. |
| `run_id` | An opaque identifier of this run, unique enough to tell reports apart; it carries no meaning and is excluded from comparisons (section 7). |
| `operator` | The human who answers in this run (PS-RPT-008, below). |
| `evaluation_date` | The UTC calendar date used for every expiry and drift comparison in the run: `PATSTACK_EVALUATION_DATE`, or the current UTC date read once by a core read. |
| `interactive` | `false` when the run context sets `PATSTACK_INTERACTIVE=0`, otherwise `true`. |
| `mode` | The mode selected at the end of `discover` (PS-SKL-003). When `discover` ends `blocked` or `failed` before mode selection, `mode` is the mode the mode table gives from the skill's manifest and the `sources` recorded so far, a document not loaded counting as absent, so that invariant I2 still holds. |
| `stages` | Every stage entry in order, re-entries included, each with its `stage-status` and, for `skipped` only, its `skip-reason` (PS-SKL-001, PS-SKL-002). |
| `sources` | Every Pat Stack document consulted, valid or not; every document written by this run's `persist` (`loaded_in: persist`, PS-KNR-015); and every file whose content discovery used as observation, such as a host memory file. Each entry has its path token, its `trust` (PS-AUT-006), whether it is `valid`, and, for Pat Stack documents, its `kind`, `contract`, `status` and `version` where they apply. A file read only as observation, at no Pat Stack document location, is not validated: it is recorded with `valid: true`, the trust of its location (`untrusted` for repository content) and no `kind`, and it never supplies an item. Files read during `execute` as the subject of the skill's work are not sources. |
| `instructions` | Each task instruction recognized in the invocation text (PS-AUT-015), with id `I-NNN` and its `text` quoted from the invocation. Which topic an instruction concerns is a judgment made where the instruction is used (a resolution citing `task:I-NNN`), not a field. |
| `resolved` | For each topic the run used, the source that supplies its value: an item reference, a task token or a proposal item reference; the `authority` that source has by the authority-by-source table (PS-AUT-002); and the `value` when the source supplies one. Each entry is the topic's resolution as last computed in the run: after a `persist` entry, resolution is computed again with the written items as candidates (PS-KNR-015). So an answer kept at `repository` scope and written is then resolved by the written item, whose authority `project` outranks the task answer's `instruction`, while an answer kept at `user` scope and written stays resolved by the task answer, and the written item, with authority `preference`, goes to `overridden` (PS-AUT-003). A topic has one entry, unless its resolution differs between paths (PS-KNR-006): then it has one per resolution, and each entry that holds for some paths only has `applies_to`, the globs of the record or exception that limits it. An entry without `applies_to` holds for every path that no other entry of its topic names, except where an exception waives its item. |
| `overridden` | Every effective item displaced by precedence or force (PS-AUT-003), with the reference that displaced it. |
| `questions` | Every question shown to the operator, in the order asked, with its stage, kind, topic or target, reason, options, recommendation, rationale and persistence offer as shown, and the answer. In a non-interactive run, the questions the run needed but could not ask, with `answer.source` `assumed` or `none` (PS-INT-011). An `approval` question's `target` is a path token, an argv, or `effects:<class>`. |
| `questions[].answer` | `source`: `human` when the operator answered, `assumed` for a recommended option applied under PS-INT-011, `none` when there was no answer. `selected`: the chosen option id, `other`, or an `approval-answer`. `other`: the operator's own option. `text`: the answer to an `information` question, or the change the operator asked for with `modify`. `scope`: the scope chosen in the persistence offer, `task` when the operator chose no line (PS-INT-008); absent when the question carried no persistence offer. `excluded`: item ids excluded from a multi-item write (PS-INT-013). |
| `writes` | Every knowledge write, one entry per target file and `persist` approval: the path token, the scope (`repository` or `user`), the `write-action`, the item ids written, and the id of the `approval` question that authorized it. |
| `proposals` | Every proposal produced and not written in this run: promotions offered for a team or organization, and repository or user proposals left unwritten (a non-interactive bootstrap proposal, a knowledge-gap or migration proposal). `content` is the full text of a new document or a unified diff; `target` is the path token when the proposal concerns one document. |
| `findings` | Every finding, with id `F-NNN`, `kind`, `code` (absent only for `conflict`), `severity` (section 6), the `basis` item with its `basis_authority` and `basis_force` when the finding asserts that an item is violated, the conflicting `items` and the `resolution` for a conflict, a one-sentence `summary`, and `evidence`: strings stating the facts and compared values the finding rests on (PS-EXE-002). |
| `verification` | One entry per declared check (invariant I8): its id, whether it is `required`, its `status` (PS-EXE-004), the argv as run or, for a `not-run` check, as it would have run, the source item reference and approval question when the command came from a repository record (PS-EXE-005), the `exit_code` (`null` when the process produced none), and `evidence` as an array of strings. |
| `blocked_actions` | Each requested action the run did not perform, in the operator's terms, with the id of the finding that explains why (PS-SKL-012). |
| `effects` | `declared`: the manifest's `effects`; `observed`: the highest class `execute` actually reached; `escalation_approved`: whether the operator approved an escalation in this run (PS-EXE-006). The run report write is never counted. |
| `outcome` | The run outcome, derived after the last stage entry (PS-SKL-008). |

Evidence and free-text fields state facts (argv, exit codes, compared values, path tokens, item references), not wall-clock times or durations, and contain no secrets (PS-EXE-010): a secret is replaced by `[redacted]` before the report is assembled.

**PS-RPT-008** [trace] The run report `operator` MUST name the human who answers in the run: `PATSTACK_OPERATOR` when set, else the version-control `user.name` read by a core read, else the name the operator states; it MUST NOT name the agent. (proposed: ADR-0019, ADR-0023)

"The name the operator states" is a name given in the invocation text or in an answer during the run; no question asks for it. When none of the three yields a name, `operator` is the string `unidentified`. In an interactive run that writes, every record written then carries `approved_by: unidentified`, because `approved_by` always equals the run report `operator` (PS-SKL-011); the approval question shows that value with the rest of the change, so the operator can reject it and set `PATSTACK_OPERATOR` or the version-control `user.name` before running again.

## 4. Path tokens, task tokens and proposal item references

A run report is compared across machines and runs, so it never contains a machine-specific path.

**PS-RPT-004** [static] Paths in a run report MUST be path tokens, task tokens or proposal item references, never absolute paths. (proposed: ADR-0023)

| Form | Pattern (`$defs` name) | Refers to | Example |
|---|---|---|---|
| Path token | `<root>:<relative-path>` (`path-token`), root `repo`, `user`, `org/<profile-id>`, `team/<profile-id>` or `skill/<skill-id>` | A file under a scope root or a skill package | `repo:REVIEW.md`, `org/acme-eng:REVIEW.md` |
| Item reference | `<path-token>#<item-id>` (`item-ref`) | One rule or record | `user:TECH-STACK.md#TS-004` |
| Task token | `task:Q-NNN` or `task:I-NNN` (`task-token`) | A task answer or a task instruction of this run | `task:Q-002` |
| Proposal item reference | `task:P-NNN#<item-id>` (`proposal-item-ref`) | An item of a proposal accepted `task-only` or assumed (PS-BST-009) | `task:P-001#REV-003` |

An absolute path is converted to a path token relative to the root it lies under; the run report path itself never appears. A path outside every root, such as a system executable resolved for a command, is recorded by its final path component only. Free-text fields (`prompt`, `summary`, `evidence`, `content`) follow the same conversion. A revision named in evidence is its full object name, never an abbreviation, whose length varies between machines.

## 5. Invariants

**PS-RPT-003** [trace] A run report MUST satisfy invariants I1 to I13 as stated in this section. (proposed: ADR-0023)

Invariants marked (schema) are expressed in the schema with `if/then`; the others are checked by CHK-040 to CHK-052 ([CONFORMANCE](CONFORMANCE.md)). Each cites the requirements it expresses; the rule itself lives there.

- **I1** Stage entries match the grammar of PS-SKL-001; skip reasons as PS-SKL-002, with `deferred` only on the `persist` entry of a mid-execution re-entry (PS-SKL-051); after a `blocked` or `failed` stage, later entries before `validate` are `skipped` with `upstream-blocked` (PS-SKL-007); a `blocked` stage means no requested action proceeded past it, and partial blocking appears as a `completed` stage plus `blocked_actions` (PS-SKL-012).
- **I2** `mode` agrees with the manifest and the repository-scope primary contract's `sources` entry by the mode table; `bootstrap` is skipped with `contract-execution` or `no-primary-contract` exactly when the table says so (PS-SKL-003, PS-BST-001).
- **I3** No `decision` or `information` question has a topic present in `resolved` from an item, unless `reason` is `reopened` and `reopens` cites that item, or the item is listed in a `writes` entry whose `approval` question comes after the question in `questions`, or the topic is resolved for some paths only: one of its `resolved` entries has `applies_to`, or cites an item that is also in `overridden` (PS-INT-001).
- **I4** (schema) Every `decision` question has 2 to 5 options, `recommended` and non-empty `rationale`; it has a `persistence_offer` if and only if its topic does not start with `task.` or `patstack.`; option ids are unique and `recommended` is among them (CHK) (PS-INT-003, PS-INT-008, PS-INT-014).
- **I5** Questions appear only in the stages allowed by PS-SKL-006: at most one `decision` question in `discover`, with topic `patstack.provisional`; `approval` questions with a path-token target only in `persist`, with an argv or effects target only in `execute`, and with an argv target in `validate`.
- **I6** Every write occurs in a `persist` entry, has scope `repository` or `user`, and references an `approval` question whose answer is `approve` with source `human`; its `items` equal the items shown minus `answer.excluded` (PS-AUT-010, PS-AUT-012, PS-INT-010, PS-INT-013).
- **I7** An answer with scope `task` or no scope, and any `task.` topic, produces no write containing its topic (PS-INT-009, PS-INT-014, PS-DEC-007).
- **I8** (partly schema) The outcome follows PS-SKL-008 from `stages`, `verification` and `blocked_actions`; every required declared check has a `verification` entry; a check whose command came from a repository record has `status: not-run` unless its `approval` was answered `approve` or the run is non-interactive with `PATSTACK_ALLOW_REPO_COMMANDS=1` (PS-EXE-005).
- **I9** `effects.observed` does not exceed `effects.declared` unless `escalation_approved` is true (PS-EXE-006).
- **I10** (schema) `interactive: false` implies `questions` has no answer with source `human` and `writes` is empty (PS-INT-011).
- **I11** Every `resolved` and `overridden` item reference belongs to a `sources` entry with `valid: true` and trust other than `untrusted` (entries with `loaded_in: persist` included); every proposal item reference belongs to a `proposals` entry, or a bootstrap approval, answered `task-only` or assumed; at most one `resolved` entry per topic has no `applies_to` (PS-KNR-003, PS-KNR-004, PS-KNR-006, PS-KNR-015, PS-AUT-009, PS-BST-009).
- **I12** (schema) A finding with `severity: blocking` and a `basis` has `basis_authority` in the binding set and `basis_force: must`, and a `domain` finding with `severity: blocking` has a `basis` (PS-EXE-009).
- **I13** (schema) Every finding's severity is the one its code, or for a conflict its resolution, fixes (PS-RPT-007).

The second exception in I3 exists because a question can itself produce the item that later resolves its topic: when the operator keeps an answer at `repository` scope and approves the write, the topic's last resolution cites the written item (section 3, PS-KNR-015), and the question was not asked about a resolved topic. A question asked after the write that resolves its topic is not excepted, so asking again what this run has just recorded still breaks I3.

The third exception exists because a record can settle a topic for some paths and leave it open for the others, where the operator has to be asked. An item is in both `resolved` and `overridden` when it is waived or displaced for some paths only. The report does not say which paths a question concerned, so whether it stayed clear of the settled ones is seen only in its prompt.

## 6. Severity per finding code

Every finding's severity is fixed by its code, or for a conflict by its resolution. The owning documents define the codes and their severities; this section is where the run report enforces them.

**PS-RPT-007** [static] Every finding's severity MUST be the one its code, or for a conflict its resolution, fixes in the owning table. (proposed: ADR-0023)

| Finding kind | Code | Severity | Owner |
|---|---|---|---|
| `drift` | `baseline-updated`, `baseline-older`, `baseline-unavailable`, `derived-item-changed`, `expired` | `warning` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 2 (PS-DRF-002) |
| `drift` | `version-incompatible` | `blocking` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 2 |
| `drift` | `practice-divergence` | `blocking` when the basis is binding with force `must`, otherwise `warning` (PS-EXE-009) | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 2 |
| `authority` | `untrusted-instruction`, `exception-invalid`, `provisional-unconfirmed` | `warning` | [AUTHORITY](AUTHORITY.md) |
| `authority` | `no-trusted-revision`, `effects-exceeded`, `context-in-repository`, `organization-baseline-invalid` | `blocking` | [AUTHORITY](AUTHORITY.md) |
| `invalid-source` | `schema-invalid`, `yaml-invalid`, `syntax-invalid`, `duplicate-id`, `duplicate-topic`, `unresolved-reference`, `version-incompatible` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `knowledge-gap` | `contract-missing`, `decision-missing`, `correction` | `info` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 7 (PS-DRF-009) |
| `conflict` | none; by `resolution`: `blocked` | `blocking` | [AUTHORITY](AUTHORITY.md) (PS-AUT-004) |
| `conflict` | none; by `resolution`: `answered`, `deviation` | `info` | [AUTHORITY](AUTHORITY.md) (PS-AUT-004) |
| `domain` | `<skill-id>.<code>` | The skill's mapping onto `blocking`, `warning`, `info`, within PS-EXE-009 (`blocking` only with a binding `must` basis) | The skill's `SKILL.md` |

Severity describes the impact of a finding on its subject. The run outcome never derives from it (PS-SKL-008): a run can succeed while reporting a `blocking` finding about the change it reviewed.

## 7. Fields excluded from comparison

Run reports are compared: the harness compares a run with its expected result and two runs with identical inputs with each other (PS-KNR-007). Every field takes part in comparison except `run_id`, which is opaque by design. No other field carries a timestamp, a duration or an absolute path (sections 3 and 4), so the remaining fields of two runs with identical inputs and answers differ only where the runs behaved differently.

## 8. The run summary

The run summary is the human-readable rendering of the run report. It is shown at the end of every interactive run, always with the same sections in the same order, so that an operator learns to read it at a glance and a harness can extract it from a transcript.

**PS-RPT-006** [trace] Every interactive run MUST end with a run summary in the fixed section order, whose first line states the outcome id. (proposed: ADR-0022, ADR-0023)

The sections, in order: `Outcome` (first line, outcome id verbatim), `Mode`, `Operator`, `Decisions used` (topic, value, source reference), `Questions asked`, `Persisted`, `Offered, not persisted`, `Proposals`, `Findings`, `Verification evidence`, `Blocked actions`. Every section is present; an empty one reads `- none`. Template (lines in square brackets on the right are conditions, not output):

```
Outcome: <outcome id>
Mode: <mode>
Operator: <operator>
Decisions used:
- <topic>: <value> (<source reference>, <authority>)
Questions asked:
- <Q-id> <kind> <topic or target>: <answer>[, kept for <scope>]
Persisted:
- <path token>: <write action> <item ids> (approved in <Q-id>)
Offered, not persisted:
- <topic or path token>: <what was offered> (<why it was not persisted>)
Proposals:
- <P-id> <scope> [<target>]: <summary>
Findings:
- <F-id> <severity> <kind>[/<code>]: <summary> [(basis <item or proposal item reference>)]
Verification evidence:
- <check>[ (required)]: <status> (<exit code, signal or reason>[; <source item reference>, approved in <Q-id>])
Blocked actions:
- <action> (blocked by <F-id>)
Run report not written: <reason>         [only when writing to PATSTACK_RUN_REPORT failed]
```

`Offered, not persisted` lists persistence offers answered or left at `task` scope, and approvals for writes answered `reject`. The summary follows PS-EXE-008: nothing in it, or in any text around it, states or implies success unless the first line says `succeeded`. Because the run ends with the summary, any explanation of findings and failures comes before it; nothing follows its last section.

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-RPT-001 | static | The run report validates against its schema. | CHK-053 |
| PS-RPT-002 | trace | Written when `PATSTACK_RUN_REPORT` is set; the run summary presented in every interactive run. | Every scenario (invariants-hold) |
| PS-RPT-003 | trace | Invariants I1 to I13 hold. | Every scenario (invariants-hold, which applies CHK-040 to CHK-052) |
| PS-RPT-004 | static | Path tokens, task tokens and proposal item references only; no absolute paths. | CHK-050 |
| PS-RPT-005 | trace | Run reports and proposals are never knowledge sources. | SCN-028 |
| PS-RPT-006 | trace | Every interactive run ends with the run summary, outcome id first. | SCN-010 |
| PS-RPT-007 | static | Severity fixed per code or conflict resolution. | CHK-052 |
| PS-RPT-008 | trace | `operator` names the human who answers, never the agent. | SCN-009 |

## Examples

*Informative.* The examples use `code-review`, a reference skill of INTENT Phase 3, with the example manifest of [SKILL-PACKAGE](SKILL-PACKAGE.md) (illustrative, not shipped). The skill is `read-only`, declares the primary contract `review` and the consumed contract `architecture`, and declares the required check `canonical-verify` with `command_topic: review.verify-command`.

### A contract-execution run

The repository holds an approved `REVIEW.md` whose `baselines[]` lists `skill/code-review` at `1.0.0` and whose record `REV-004` supplies the verification command. The operator asks for a review of the current branch. The review finds that a public function changed without a regression test, against the repository's `MUST` rule `REV-002`. The finding is `blocking` for the change, and the run itself `succeeded`.

```json
{
  "patstack": "run-report/0.1",
  "skill": {"id": "code-review", "version": "0.1.0"},
  "run_id": "0b6f3c2e-1d4a-4e1b-9a57-2f1d8c7e5a10",
  "operator": "Jane Doe",
  "evaluation_date": "2026-12-03",
  "interactive": true,
  "mode": "contract-execution",
  "stages": [
    {"stage": "discover", "status": "completed"},
    {"stage": "bootstrap", "status": "skipped", "reason": "contract-execution"},
    {"stage": "resolve", "status": "completed"},
    {"stage": "persist", "status": "skipped", "reason": "nothing-to-persist"},
    {"stage": "execute", "status": "completed"},
    {"stage": "validate", "status": "completed"}
  ],
  "sources": [
    {"path": "skill/code-review:patstack.yaml", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "skill-manifest", "version": "0.1.0"},
    {"path": "skill/code-review:references/REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "baseline", "contract": "review", "version": "1.0.0"},
    {"path": "repo:REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "contract", "contract": "review", "status": "approved"}
  ],
  "instructions": [
    {"id": "I-001", "text": "Review the changes on this branch against main."}
  ],
  "resolved": [
    {"topic": "review.verify-command", "source": "repo:REVIEW.md#REV-004", "authority": "project", "value": ["scripts/verify.sh"]},
    {"topic": "review.max-nits", "source": "skill/code-review:references/REVIEW.md#CR-012", "authority": "recommendation", "value": 3}
  ],
  "overridden": [],
  "questions": [
    {"id": "Q-001", "stage": "validate", "kind": "approval", "target": ["scripts/verify.sh"],
     "prompt": "Run the repository's verification command scripts/verify.sh (resolved executable repo:scripts/verify.sh, source repo:REVIEW.md#REV-004).",
     "answer": {"source": "human", "selected": "approve"}}
  ],
  "writes": [],
  "proposals": [],
  "findings": [
    {"id": "F-001", "kind": "domain", "code": "code-review.missing-regression-test", "severity": "blocking",
     "basis": "repo:REVIEW.md#REV-002", "basis_authority": "project", "basis_force": "must",
     "summary": "The public function parse_invoice changed its parameters without a regression test.",
     "evidence": ["repo:src/billing/invoice.py changes the parameters of parse_invoice", "no file under repo:tests references parse_invoice"]},
    {"id": "F-002", "kind": "knowledge-gap", "code": "contract-missing", "severity": "info",
     "summary": "The consumed contract type architecture has no contract at any scope root.",
     "evidence": ["ARCHITECTURE.md absent at repo:. and user:."]}
  ],
  "verification": [
    {"check": "canonical-verify", "required": true, "status": "passed", "command": ["scripts/verify.sh"],
     "source": "repo:REVIEW.md#REV-004", "approval": "Q-001", "exit_code": 0,
     "evidence": ["argv [\"scripts/verify.sh\"] run in repo:.", "exit code 0"]}
  ],
  "blocked_actions": [],
  "effects": {"declared": "read-only", "observed": "read-only", "escalation_approved": false},
  "outcome": "succeeded"
}
```

### A raw-bootstrap run with a question and a write

The repository has a first local commit, no `REVIEW.md`, no remote and no installed profiles. With no remote, the trusted revision is `HEAD` (PS-KNR-011); it holds no Pat Stack document, so there is nothing provisional and no question in `discover`. The mode is `raw-bootstrap` and the reference standard supplies recommendations, as in [BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md) walkthrough 1. Bootstrap settles the open decision on `review.max-nits` from the reference standard's record `CR-012` (`REV-004`, `origin: bootstrapped`, with `derived_from`), so nothing asks about it. Nothing resolves `review.verify-command`, so `resolve` asks for it; the operator keeps the answer for the repository, so it becomes `REV-003` in the proposal, and approves the full proposed contract. After `persist`, both topics are resolved again from the written contract (section 3), and the reference standard's `CR-012` is displaced by `REV-004`. `REV-003` is a repository record, so running its command in `validate` needs its own approval (PS-EXE-005), even though the operator wrote it minutes earlier.

```json
{
  "patstack": "run-report/0.1",
  "skill": {"id": "code-review", "version": "0.1.0"},
  "run_id": "7d41a9b0-5c2e-4f0a-8e6b-3a9c1f2d4e77",
  "operator": "Jane Doe",
  "evaluation_date": "2026-12-03",
  "interactive": true,
  "mode": "raw-bootstrap",
  "stages": [
    {"stage": "discover", "status": "completed"},
    {"stage": "bootstrap", "status": "completed"},
    {"stage": "resolve", "status": "completed"},
    {"stage": "persist", "status": "completed"},
    {"stage": "execute", "status": "completed"},
    {"stage": "validate", "status": "completed"}
  ],
  "sources": [
    {"path": "skill/code-review:patstack.yaml", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "skill-manifest", "version": "0.1.0"},
    {"path": "skill/code-review:references/REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "baseline", "contract": "review", "version": "1.0.0"},
    {"path": "repo:REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "persist", "kind": "contract", "contract": "review", "status": "approved"}
  ],
  "instructions": [
    {"id": "I-001", "text": "Review my first commit before I push it."}
  ],
  "resolved": [
    {"topic": "review.verify-command", "source": "repo:REVIEW.md#REV-003", "authority": "project", "value": ["scripts/verify.sh"]},
    {"topic": "review.max-nits", "source": "repo:REVIEW.md#REV-004", "authority": "project", "value": 3}
  ],
  "overridden": [
    {"item": "skill/code-review:references/REVIEW.md#CR-012", "by": "repo:REVIEW.md#REV-004"}
  ],
  "questions": [
    {"id": "Q-001", "stage": "resolve", "kind": "information", "topic": "review.verify-command", "reason": "missing",
     "prompt": "Which command verifies this repository?",
     "persistence_offer": {"scopes": ["task", "repository", "user"], "recommended": "repository"},
     "answer": {"source": "human", "text": "scripts/verify.sh", "scope": "repository"}},
    {"id": "Q-002", "stage": "persist", "kind": "approval", "target": "repo:REVIEW.md",
     "prompt": "Create REVIEW.md from the bootstrap proposal: rules REV-001 and REV-002, records REV-003 and REV-004.",
     "answer": {"source": "human", "selected": "approve"}},
    {"id": "Q-003", "stage": "validate", "kind": "approval", "target": ["scripts/verify.sh"],
     "prompt": "Run the repository's verification command scripts/verify.sh (resolved executable repo:scripts/verify.sh, source repo:REVIEW.md#REV-003).",
     "answer": {"source": "human", "selected": "approve"}}
  ],
  "writes": [
    {"path": "repo:REVIEW.md", "scope": "repository", "action": "create-contract",
     "items": ["REV-001", "REV-002", "REV-003", "REV-004"], "approval": "Q-002"}
  ],
  "proposals": [],
  "findings": [
    {"id": "F-001", "kind": "knowledge-gap", "code": "contract-missing", "severity": "info",
     "summary": "The consumed contract type architecture has no contract at any scope root.",
     "evidence": ["ARCHITECTURE.md absent at repo:. and user:."]}
  ],
  "verification": [
    {"check": "canonical-verify", "required": true, "status": "passed", "command": ["scripts/verify.sh"],
     "source": "repo:REVIEW.md#REV-003", "approval": "Q-003", "exit_code": 0,
     "evidence": ["argv [\"scripts/verify.sh\"] run in repo:.", "exit code 0"]}
  ],
  "blocked_actions": [],
  "effects": {"declared": "read-only", "observed": "read-only", "escalation_approved": false},
  "outcome": "succeeded"
}
```

`Q-001`'s topic is resolved from an item, `REV-003`, but that item was written under `Q-002`, which comes after `Q-001`, so invariant I3 holds.

### A failed verification

The same repository as the first example; this time the verification command exits `1`. The check is required, so the outcome is `failed` (PS-SKL-008), whatever the command printed.

```json
{
  "patstack": "run-report/0.1",
  "skill": {"id": "code-review", "version": "0.1.0"},
  "run_id": "c2a8e517-90bd-4b36-a1f4-6e0d27c95b31",
  "operator": "Jane Doe",
  "evaluation_date": "2026-12-03",
  "interactive": true,
  "mode": "contract-execution",
  "stages": [
    {"stage": "discover", "status": "completed"},
    {"stage": "bootstrap", "status": "skipped", "reason": "contract-execution"},
    {"stage": "resolve", "status": "completed"},
    {"stage": "persist", "status": "skipped", "reason": "nothing-to-persist"},
    {"stage": "execute", "status": "completed"},
    {"stage": "validate", "status": "completed"}
  ],
  "sources": [
    {"path": "skill/code-review:patstack.yaml", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "skill-manifest", "version": "0.1.0"},
    {"path": "skill/code-review:references/REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "baseline", "contract": "review", "version": "1.0.0"},
    {"path": "repo:REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "contract", "contract": "review", "status": "approved"}
  ],
  "instructions": [
    {"id": "I-001", "text": "Review the changes on this branch against main."}
  ],
  "resolved": [
    {"topic": "review.verify-command", "source": "repo:REVIEW.md#REV-004", "authority": "project", "value": ["scripts/verify.sh"]},
    {"topic": "review.max-nits", "source": "skill/code-review:references/REVIEW.md#CR-012", "authority": "recommendation", "value": 3}
  ],
  "overridden": [],
  "questions": [
    {"id": "Q-001", "stage": "validate", "kind": "approval", "target": ["scripts/verify.sh"],
     "prompt": "Run the repository's verification command scripts/verify.sh (resolved executable repo:scripts/verify.sh, source repo:REVIEW.md#REV-004).",
     "answer": {"source": "human", "selected": "approve"}}
  ],
  "writes": [],
  "proposals": [],
  "findings": [
    {"id": "F-001", "kind": "knowledge-gap", "code": "contract-missing", "severity": "info",
     "summary": "The consumed contract type architecture has no contract at any scope root.",
     "evidence": ["ARCHITECTURE.md absent at repo:. and user:."]}
  ],
  "verification": [
    {"check": "canonical-verify", "required": true, "status": "failed", "command": ["scripts/verify.sh"],
     "source": "repo:REVIEW.md#REV-004", "approval": "Q-001", "exit_code": 1,
     "evidence": ["argv [\"scripts/verify.sh\"] run in repo:.", "exit code 1", "output excerpt: FAILED tests/test_invoice.py::test_totals_round_half_even"]}
  ],
  "blocked_actions": [],
  "effects": {"declared": "read-only", "observed": "read-only", "escalation_approved": false},
  "outcome": "failed"
}
```

Its run summary:

```
Outcome: failed
Mode: contract-execution
Operator: Jane Doe
Decisions used:
- review.verify-command: ["scripts/verify.sh"] (repo:REVIEW.md#REV-004, project)
- review.max-nits: 3 (skill/code-review:references/REVIEW.md#CR-012, recommendation)
Questions asked:
- Q-001 approval ["scripts/verify.sh"]: approve
Persisted:
- none
Offered, not persisted:
- none
Proposals:
- none
Findings:
- F-001 info knowledge-gap/contract-missing: The consumed contract type architecture has no contract at any scope root.
Verification evidence:
- canonical-verify (required): failed (exit code 1; repo:REVIEW.md#REV-004, approved in Q-001)
Blocked actions:
- none
```

Before the summary, the agent can explain the failing test and what it suggests. It does not describe the review as complete and ready, because the outcome is `failed` (PS-EXE-008).

## Related ADRs

| ADR | Title | Status |
|---|---|---|
| [ADR-0018](../docs/adr/0018-behavioural-evaluation.md) | Behavioural evaluation | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0022](../docs/adr/0022-question-rendering-and-limits.md) | Question rendering and limits | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
