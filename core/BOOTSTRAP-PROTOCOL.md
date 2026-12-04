# Bootstrap Protocol

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-BST
- Depends on proposed ADRs: ADR-0006, ADR-0008, ADR-0010, ADR-0013, ADR-0016, ADR-0019, ADR-0023

## Purpose

*Informative.* A skill with a primary contract needs that contract to do its work, and many repositories do not have one yet. Bootstrap is how a run initializes the missing primary contract without turning technical debt into policy. It builds a proposed contract from the skill's template, from the recommendations or baselines available, from the operator's answers and from what the repository visibly does; it writes nothing; and it hands the proposal to `persist`, where the operator approves it, uses it for this task only, changes it or rejects it.

The absence of documentation therefore triggers initialization instead of blind execution, and observed practice reaches policy only through an explicit human decision. Observed is not approved, and recommendations are not mandates.

## Scope

This document owns the bootstrap steps for both bootstrap modes, the content and provenance of a bootstrap proposal, the handling of observed practices during bootstrap, the completion of an existing primary contract that is not admitted and the repair of one that is proposed, invalid or incompatible, and the outcomes of the approval of a proposal.

It cites, and never restates:

- the mode table, the mode-by-stage matrix and stage rules: [SKILL-CONTRACT.md](SKILL-CONTRACT.md) (PS-SKL-003, PS-SKL-005, PS-SKL-006);
- question formats and approval answers: [INTERACTION-PROTOCOL.md](INTERACTION-PROTOCOL.md) (PS-INT-001, PS-INT-010, PS-INT-013);
- write rights and approvals: [AUTHORITY.md](AUTHORITY.md) (PS-AUT-010, PS-AUT-012); the approver identity: [SKILL-CONTRACT.md](SKILL-CONTRACT.md) (PS-SKL-011); record fields, approval dates and contract creation: [DECISION-RECORDS.md](DECISION-RECORDS.md) (PS-DEC-012, PS-DEC-013, PS-DEC-050);
- contract and baseline formats, item ids and placeholders: [INFORMATION-CONTRACTS.md](INFORMATION-CONTRACTS.md) (PS-CNT-005, PS-CNT-009, PS-CNT-011);
- drift findings and migration proposals: [GOVERNANCE-DRIFT.md](GOVERNANCE-DRIFT.md) (PS-DRF-005, PS-DRF-010);
- discovery, effective baselines and incompatible documents: [KNOWLEDGE-RESOLUTION.md](KNOWLEDGE-RESOLUTION.md) (PS-KNR-004, PS-KNR-012, PS-KNR-015, PS-KNR-019).

## Conventions

The keywords, requirement IDs, verification tags, proposed markers and status block follow [the core conventions](README.md#conventions). Terms are defined in [GLOSSARY.md](GLOSSARY.md).

In this document, the **proposal** is the proposed primary contract that `bootstrap` builds, and an **open decision** is a `proposed` decision record in it.

## 1. When bootstrap runs

The mode is selected at the end of `discover` by the mode table, from the repository-scope primary contract only (PS-SKL-003). Bootstrap runs in the two bootstrap modes:

- `raw-bootstrap`: the repository primary contract is absent, or present but not admitted (PS-AUT-007), `proposed`, invalid or incompatible, and no organization or team profile provides a baseline for its contract type;
- `policy-bootstrap`: the same, and at least one organization or team profile provides a baseline for its contract type.

In `contract-execution` the stage is skipped. A user-scope contract of the primary type never selects `contract-execution`; its items take part in bootstrap as preferences (section 2). A reference standard never selects `policy-bootstrap`. Once an approved proposal is written, the mode stays as selected and `execute` runs against the new contract (PS-KNR-015).

No question is asked in `bootstrap` (PS-SKL-006), and nothing is written in it (PS-SKL-005, PS-BST-002). Questions the proposal raises are asked in `resolve`; the proposal is approved in `persist`.

**PS-BST-001** [trace] The agent MUST run `bootstrap` in `raw-bootstrap` and `policy-bootstrap`; in `contract-execution` it MUST record the stage as `skipped` with skip reason `contract-execution`, or `no-primary-contract` when the skill declares no primary contract.

## 2. Inputs per mode

Every input below is loaded in `discover` by the discovery order of [KNOWLEDGE-RESOLUTION.md](KNOWLEDGE-RESOLUTION.md) section 3; bootstrap consumes it and reads nothing new.

| Input | `raw-bootstrap` | `policy-bootstrap` |
|---|---|---|
| The template named by the manifest for the primary contract | The starting point of the proposal (PS-BST-002). | The starting point of the proposal (PS-BST-002). |
| The skill's reference standard for the primary type | Supplies recommendations only and is listed in `baselines[]` (PS-BST-008). | Not loaded, because an installed profile replaces it (PS-KNR-012). |
| Organization and team baselines for the primary type | None exist (that is what makes the mode raw). | Every effective one is listed in `baselines[]`; organization `must` items are referenced, never copied (PS-BST-007). |
| The user-scope contract of the primary type | Its items resolve topics as preferences and can settle open decisions (section 5.2). | Same. |
| An existing repository primary contract that is not admitted, `proposed`, invalid or incompatible | Input to the proposal, which becomes a diff against it (section 7). | Same. |
| Observations of the repository, including host memory files | Observed practices (section 6). | Same. |
| Task instructions | Apply as `instruction` for this run; never copied into the proposal. | Same. |
| Organization baselines of contract types the skill does not declare | Constrain `execute` only (PS-KNR-016); no effect on the proposal. | Same. |

## 3. Raw bootstrap steps

The author's intent describes raw bootstrap in five steps. Each maps onto the lifecycle as follows:

| Step | Stage | What the agent does | Governed by |
|---|---|---|---|
| 1. Inspect available project information | `discover` | Loads sources by core reads; runs the skill's observation steps over the repository. | PS-EXE-012, PS-KNR-001 |
| 2. Apply general engineering recommendations | `bootstrap` | Starts from the template; proposes rules and records from the reference standard, which counts as recommendations only, and lists it in `baselines[]`. | PS-BST-002, PS-BST-008, PS-BST-050 |
| 3. Identify missing decisions | `bootstrap`, then `resolve` | Leaves every decision it cannot settle as an open decision; `resolve` asks them, batched. | PS-BST-050, PS-INT-001, PS-INT-012 |
| 4. Propose an initial repository contract | `bootstrap`, then `persist` | Builds the proposal and writes nothing; `persist` shows it in full in one `approval` question. | PS-BST-002, PS-BST-009, PS-INT-010 |
| 5. Obtain approval and proceed | `persist`, then `execute` | Acts on the approval answer (section 8); `execute` runs against the written contract, or against the proposal's items for this run only. | PS-BST-009, PS-BST-051, PS-KNR-015 |

When the skill ships no reference standard for its primary type, step 2 uses the template alone and `baselines[]` stays empty.

**PS-BST-002** [trace] Bootstrap MUST start from the template that the manifest names for the primary contract, MUST produce a proposed primary contract, and MUST NOT write anything. (proposed: ADR-0008)

**PS-BST-008** [trace] In `raw-bootstrap`, the reference standard MUST supply recommendations only, and the proposal MUST list it in `baselines[]` as `skill/<skill-id>` with the reference standard's own version. (proposed: ADR-0006, ADR-0008)

## 4. Policy bootstrap steps

Policy bootstrap follows the same five steps, with the installed baselines in the place of the reference standard, and three differences:

1. **Baselines are recorded, not reproduced.** The proposal lists every effective baseline of its contract type, organization and team alike, in `baselines[]` by source and version. That list is what later drift detection compares against (PS-DRF-002).
2. **Mandatory items are never copied.** An organization `must` item already binds the repository through the profile; a copy would be a second, unversioned statement of it that drifts silently. The proposal references the baseline instead (PS-CNT-009).
3. **Contradictions with mandates are drift, not questions.** An observed practice that contradicts an organization `must` item is reported in `validate`, never offered as a choice (section 6, PS-BST-006).

Non-mandatory baseline records can settle open decisions of the template, carrying `derived_from` so that a later change of the source item is detected (section 5.2).

**PS-BST-007** [static] In `policy-bootstrap`, the proposal MUST list every effective baseline of its contract type in `baselines[]` by source and version, and MUST NOT copy any `must` item of an organization profile. (proposed: ADR-0006, ADR-0013)

## 5. The proposal

### 5.1 Content and provenance

The proposal is a complete information contract in the format of [INFORMATION-CONTRACTS.md](INFORMATION-CONTRACTS.md), with front matter `status: proposed` until it is approved. Its content comes from a fixed set of places, and every record says where it came from:

| Content | Comes from | Record `origin` | `derived_from` | Record status in the proposal |
|---|---|---|---|---|
| Headings, applicability text, type-specific headings | The template | (not a record) | (none) | (not a record) |
| Rules | The template; in `raw-bootstrap`, also the reference standard's rules | (rules carry no provenance) | (none) | (rules have no status) |
| Open decisions of the template | The template's records | `bootstrapped` | (none) | `proposed`, unless settled under section 5.2 |
| Settled open decisions | An effective non-binding item resolving the topic (section 5.2), whose `value` and `force` the record takes | `bootstrapped` | The baseline record, with that baseline's version, when the item is a baseline record | `approved` |
| Answered open decisions | The operator's answer in `resolve`, kept at `repository` scope | `asked` | (none) | `approved` |
| Observed practices | The skill's observation steps (section 6), one record per topic (section 5.2) | `observed` | (none) | `proposed` |
| `baselines[]` | The reference standard (`raw-bootstrap`) or every effective baseline of the type (`policy-bootstrap`) | (front matter) | (none) | (front matter) |

Further rules:

- **Item ids.** Ids the template uses are kept; every new item gets the next id for its prefix by PS-CNT-005.
- **Placeholders.** The text shown for approval contains no `{{` placeholder (PS-CNT-011): the agent fills each from answers, effective items or observations, or else with proposed text of its own, which the approval question shows and the operator can change with `modify`. A placeholder is never asked about as a question of its own, because questions concern topics (PS-INT-002), and an answer on a `task.` topic is never written (PS-INT-014).
- **Secrets.** Nothing in a proposal contains a secret (PS-EXE-010).
- **Authority before approval.** A proposal has no authority: its items are `observation` until written, except under `task-only` (PS-BST-009).
- **Run report.** A proposal that is not written (answered `task-only` or `reject`, or recorded in a non-interactive run) appears in `proposals[]` with id `P-NNN`, scope `repository` and the target path token, so that `task:P-NNN#<item-id>` references resolve ([RUN-REPORT.md](RUN-REPORT.md)).

**PS-BST-004** [static] Every record in a bootstrap proposal MUST carry `origin`, and MUST carry `derived_from` when it was adopted from a baseline record.

### 5.2 Settling the template's open decisions

Each open decision of the template is settled, asked or left open, according to what resolves its topic in this run (PS-KNR-006):

| What resolves the topic | In the proposal |
|---|---|
| An effective organization `must` item | The record is left out of the proposal; the baseline governs through `baselines[]`. |
| A task instruction | The record stays `proposed`. The instruction applies for this run; temporary stays temporary. |
| An effective non-binding item (a reference standard or organization recommendation, a team or user preference), and no observed practice contradicts it | The record is `approved` with that item's `value` and `force` (stated explicitly when it is not `must`), `origin: bootstrapped`, and `derived_from` when the item is a baseline record. The operator sees it in the approval question and can exclude or modify it. |
| An effective non-binding item that an observed practice contradicts | A `resolve` question decides it (section 6). |
| Nothing | `resolve` asks the topic. An answer kept at `repository` scope makes the record `approved` with `origin: asked`; an answer kept at `task` or `user` scope, or no answer, leaves it `proposed`. An answer kept at `user` scope is also written to the user-scope contract, as a separate write with its own approval. |

**One record per topic.** The proposal holds at most one record per topic. When an observed practice (section 6) maps to a topic for which the template has an open decision, the two become one record that keeps the template's item id: it carries the observed value and `origin: observed` while it stays `proposed`, and the question `resolve` asks about the topic offers the observed value among its options and names the evidence in its context. Every `proposed` record of the proposal whose topic nothing resolves in this run, observed or not, is an open decision of the proposal, which `resolve` asks (mode-by-stage matrix, [SKILL-CONTRACT.md](SKILL-CONTRACT.md)); a topic a task instruction resolves is not asked (PS-INT-001).

**PS-BST-050** [trace] For each open decision of the template, the proposal MUST leave the record out when an effective organization `must` item resolves its topic; MUST make it `approved` with the resolving item's `value` and `force`, `origin: bootstrapped`, and `derived_from` for a baseline record, when an effective non-binding item resolves its topic and no observed practice contradicts it; MUST make it `approved` with `origin: asked` when the operator answers it in `resolve` and keeps the answer at `repository` scope; and MUST otherwise leave it `proposed`. (proposed: ADR-0010)

### 5.3 What approval writes

The approval question shows the file exactly as it will be written (PS-INT-010), so it shows the front matter already approved: `status: approved` with its approval fields, whose values PS-SKL-011 (approver) and PS-DEC-050 (date) fix. Records the proposal settles or the operator answered carry the same approval fields. Records that an existing contract already holds as `approved` keep their own approval fields unchanged (PS-DEC-004).

**PS-BST-051** [trace] When the agent writes an approved bootstrap proposal, the contract MUST carry `status: approved` and every record the proposal newly makes `approved` MUST carry `status: approved`, each with the approval fields of PS-SKL-011 and PS-DEC-050, exactly as the approval question showed them. (proposed: ADR-0006)

## 6. Observed practices

An observed practice is evidence of what the repository currently does, found by the skill's observation steps in `discover`: configuration files, code structure, scripts, CI definitions. Rules found in host memory files (`AGENTS.md`, `CLAUDE.md`, vendor memory) are observations too, never policy (proposed, ADR-0020). An observed practice never becomes policy by itself; it enters the proposal only as an open decision, visible and individually removable.

A decision record needs a declared topic (PS-PKG-013), so an observed practice enters the proposal only when the skill's observation maps it to a declared topic of the primary contract type. An observation that maps to no declared topic stays out of the proposal.

What happens to an observed practice depends on what it contradicts among the effective items, and among the content the proposal would otherwise contain:

| The observed practice contradicts | Result |
|---|---|
| An effective binding item (`mandatory`, `project` or `instruction`) | No record and no question. In `validate`, a `drift` finding coded `practice-divergence`, with the contradicted item as its basis; practice never changes policy (PS-DRF-005). |
| An effective non-binding item, or content the proposal would otherwise contain (a template rule or record, or a settled open decision) | A `decision` question in `resolve` on the practice's topic. Its options include the observed value and the contradicted value. It has `reason: reopened` and cites the contradicted item when that item resolves the topic (PS-INT-001), and `reason: missing` with the contradicted item named in its context otherwise. An answer kept at `repository` scope becomes an `approved` record with `origin: asked`; an answer kept at another scope, or no answer, leaves the observed practice as a `proposed` record, the topic's one record (section 5.2). |
| Nothing, and the practice agrees with the effective item or the proposal's content for its topic | No record of its own: the practice confirms that content. |
| Nothing, and nothing resolves its topic | A `proposed` record with `origin: observed`, the topic's one record (section 5.2), which `resolve` asks like every open decision of the proposal. An answer kept at `repository` scope makes it `approved` with `origin: asked`. |

The approval question for the proposal lists every observed record individually, by item id and with the evidence that produced it, so that the operator can exclude any of them with `approve except` (PS-INT-013). An observed record that is approved with the contract stays `proposed` inside it: it is an open decision that later runs ask when they need its topic (PS-DEC-009).

**PS-BST-005** [trace] Observed practices MUST enter a proposal only as `proposed` records with `origin: observed`, and the `approval` question for the proposal MUST list each one individually so that the operator can exclude any (PS-INT-013).

**PS-BST-006** [trace] The agent MUST report an observed practice that contradicts an effective binding item in `validate` as a `drift` finding coded `practice-divergence`, never as a question or a record; it MUST turn an observed practice that contradicts a non-binding item into a `resolve` `decision` question, and an unanswered one remains a `proposed` record in the proposal. (proposed: ADR-0010)

## 7. Existing primary contract that is not admitted, proposed, invalid or incompatible

A repository primary contract that is present but not admitted (PS-AUT-007), `proposed`, invalid or incompatible does not select `contract-execution`, so the run bootstraps. The file is the operator's or a colleague's work, so bootstrap never replaces it wholesale: it is input to the proposal, and the proposal is expressed as changes to it. "Overwriting" means replacing a file's content without showing the change against its current content; bootstrap never does that.

| The existing file is | The proposal is | Shown as |
|---|---|---|
| `approved` in the working tree, not admitted (PS-AUT-007) | The file plus only what the template requires and it lacks. | A unified diff against the file. When the diff is empty, `bootstrap` completes with no proposal and `persist` is `skipped` with `nothing-to-persist`. |
| `proposed` and valid | The existing file, completed: headings the template requires and the file lacks, `baselines[]`, open decisions settled or answered (section 5.2), and new observed practices. Items the file holds keep their ids and text. | A unified diff against the file. |
| Invalid (any `invalid-source` code other than `version-incompatible`) | The existing file repaired: the smallest change that makes it valid, such as removing a forbidden front matter field or closing a fence. Content the repair cannot keep appears as removed lines. Writes into the invalid file outside this repair are refused (PS-DEC-012). | A unified diff against the file. |
| Incompatible with the core in force (`invalid-source/version-incompatible`, PS-KNR-019) | The deterministic migration of the file to the core in force (PS-DRF-010), completed as for a `proposed` file. | A unified diff against the file. |

While the file is not admitted, invalid or incompatible, its content counts only as observation (PS-AUT-007, PS-KNR-004); merging it to the trusted revision, or the repair or migration, is what restores it. The first row is the usual state of the run that follows a first bootstrap, until the written contract is merged: the operator's own approved file is shown as it stands, and nothing in it is re-asked or rewritten.

**PS-BST-003** [trace] Bootstrap MUST NOT overwrite an existing file; an existing primary contract that is not admitted, `proposed`, invalid or incompatible is input to the proposal, and the agent MUST offer changes to it only as a diff.

**PS-BST-052** [trace] For an existing primary contract file, the agent MUST express the proposal as changes to that file and MUST keep every item that remains valid under the repair or migration with its item id unchanged; content that the repair or migration removes MUST appear as removed lines in the diff. (proposed: ADR-0016)

## 8. Approval outcomes

In `persist`, the proposal is approved through one `approval` question whose target is the path token of the primary contract (`repo:<CONTRACT>.md`). Because a rejection ends the run, this question comes before any other approval question of the run.

| Answer | What is written | What the run does next | Governed by |
|---|---|---|---|
| `approve` | The contract, exactly as shown (PS-BST-051). | The written contract is added to the run report `sources` and applies for the rest of the run with authority `project`; `execute` runs against it. | PS-BST-009, PS-KNR-015 |
| `approve except <item-id>, ...` | The contract without the excluded items. | As for `approve`. | PS-INT-013, PS-BST-005 |
| `modify` | Nothing yet. | A new `approval` question in the same `persist` entry shows the revised proposal. | PS-INT-013 |
| `task-only` | Nothing. The proposal is recorded in `proposals[]`. | The proposal's non-`proposed` items (its rules and its `approved` records) apply with authority `instruction` for this run; resolutions cite `task:P-NNN#<item-id>`. Open decisions and observed practices stay without effect. | PS-BST-009 |
| `reject` | Nothing, for the proposal or for any other pending write of the run. The proposal is recorded in `proposals[]`. | The run ends as `cancelled`: `execute` is `skipped` with skip reason `cancelled`, and `validate` still completes the run report (PS-SKL-002). | PS-BST-009, PS-BST-053 |
| No answer, or an ambiguous one | Nothing. | Not an approval (PS-AUT-011); the agent asks again or treats the reply as `reject`. | PS-AUT-011 |

**PS-BST-009** [trace] The agent MUST seek approval of a bootstrap proposal through one `approval` question offering `approve`, `modify`, `task-only` and `reject`. `task-only` writes nothing, and the proposal's non-`proposed` items apply with authority `instruction` for this run, their resolutions citing `task:P-NNN#<item-id>`; `reject` ends the run as `cancelled`. In a non-interactive run the agent MUST record the proposal in `proposals[]` and write nothing, and MUST apply it as if accepted `task-only`, with answer source `assumed`, only when the run context sets `PATSTACK_ASSUME_RECOMMENDED=1`. (proposed: ADR-0010, ADR-0019, ADR-0023)

**PS-BST-053** [trace] The agent MUST ask the `approval` question for a bootstrap proposal before any other `approval` question of the same `persist` entry, and when it is answered `reject`, MUST perform no other write in the run.

## 9. Non-interactive bootstrap

A non-interactive run neither asks nor writes (PS-INT-011), so bootstrap proceeds as far as it can without a human:

- the proposal is built exactly as in an interactive run, with every open decision that only a question could settle left `proposed`;
- the questions `resolve` would have asked are recorded in the run report with answer source `none`, or `assumed` where the run context allows assumption (INTERACTION-PROTOCOL section 12);
- `persist` is `skipped` with skip reason `non-interactive`, and the proposal is recorded in `proposals[]` with scope `repository`;
- without `PATSTACK_ASSUME_RECOMMENDED=1`, the proposal has no effect on the run: actions that need a topic only the proposal would settle are blocked;
- with `PATSTACK_ASSUME_RECOMMENDED=1`, the proposal applies as if accepted `task-only` (PS-BST-009): its non-`proposed` items apply with authority `instruction`, and the bootstrap approval is recorded with answer source `assumed`.

Observed practices that contradict binding items are reported as drift findings in `validate` exactly as in an interactive run.

## 10. Skills without a primary contract

A skill that declares no primary contract never bootstraps: its runs are in `contract-execution` with `bootstrap` `skipped` for `no-primary-contract` (PS-BST-001). Consumed contracts are never bootstrapped, whatever the skill:

- a consumed contract that is absent at every scope root produces a `knowledge-gap` finding coded `contract-missing`, and the run continues (PS-KNR-017);
- when the operator keeps an answer at `repository` or `user` scope for a topic whose contract does not exist there, `persist` proposes creating it in minimal form; that is creation, not bootstrap, and involves no template and no mode change (PS-DEC-013).

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-BST-001 | trace | `bootstrap` runs in the two bootstrap modes; otherwise `skipped` with `contract-execution` or `no-primary-contract`. | CHK-041; SCN-001, SCN-004 |
| PS-BST-002 | trace | Bootstrap starts from the manifest's template, produces a proposal and writes nothing. | SCN-001 |
| PS-BST-003 | trace | No existing file is overwritten; an existing primary contract that is not admitted, proposed, invalid or incompatible is input, changed only by a diff. | SCN-018 |
| PS-BST-004 | static | Every proposal record carries `origin`, and `derived_from` when adopted from a baseline record. | CHK-025, CHK-030 |
| PS-BST-005 | trace | Observed practices enter only as `proposed` records with `origin: observed`, each listed in the approval question. | SCN-002 |
| PS-BST-006 | trace | Practice contradicting a binding item is a `practice-divergence` drift finding; contradicting a non-binding item, a `resolve` question. | SCN-003 |
| PS-BST-007 | static | In `policy-bootstrap`, `baselines[]` lists every effective baseline; no organization `must` item is copied. | SCN-003 |
| PS-BST-008 | trace | In `raw-bootstrap`, the reference standard supplies recommendations only and is listed as `skill/<skill-id>` with its own version. | SCN-001 |
| PS-BST-009 | trace | One approval question with `approve`, `modify`, `task-only`, `reject`; non-interactive proposals recorded and applied only with assumption. | CHK-050; SCN-001, SCN-017 |
| PS-BST-050 | trace | Open decisions of the template are left out, settled (with the resolving item's value and force), answered or left `proposed` by what resolves their topic. | SCN-001, SCN-003 |
| PS-BST-051 | trace | An approved proposal and the records it newly approves are written `approved`, with the approval fields of PS-SKL-011 and PS-DEC-050. | SCN-001 |
| PS-BST-052 | trace | An existing file is changed only by a diff that keeps surviving items and their ids. | SCN-018 |
| PS-BST-053 | trace | The proposal's approval comes first in `persist`; `reject` prevents every other write. | SCN-017 |

## Examples

*Informative.* The skills below are the reference skills of INTENT Phase 3, used for illustration only; none of these examples is shipped, and the topics, item ids, versions and names are invented.

### Overview: three situations for each reference skill

| Skill (primary contract) | Greenfield repository | Undocumented existing repository | Enterprise baseline installed |
|---|---|---|---|
| `code-review` (`REVIEW.md`) | `raw-bootstrap`. Template plus the reference standard's review rules; the verification command is asked because nothing can be inferred; `baselines[]` names `skill/code-review`. | `raw-bootstrap`. The CI configuration shows a test command and a coverage threshold; both enter as observed records, are asked in `resolve`, and those still `proposed` are listed individually for approval. | `policy-bootstrap`. `baselines[]` names `org/acme-eng`; its security rules are referenced, not copied; CI that skips secret scanning is reported as `practice-divergence` in `validate`. |
| `grill-with-me` (`GRILLING.md`) | `raw-bootstrap`. Template plus the reference standard's default interrogation depth, which settles that open decision. | `raw-bootstrap`. An existing `docs/decisions/` directory is observed as the place decisions are kept; the operator excludes it because the team is moving to `docs/adr/`. | `policy-bootstrap`. An organization `GRILLING.md` baseline mandates threat-model questions for every external interface; the proposal references it and adds nothing to restate it. |
| `architecture` (`ARCHITECTURE.md`) | `raw-bootstrap`. Template only (no reference standard shipped); the architectural style is asked, and the answer is kept for the repository. | `raw-bootstrap`. The module layout is observed as a modular monolith; an observed GraphQL API contradicts the operator's personal REST preference, so a reopened question decides it (walkthrough 2). | `policy-bootstrap` against an organization baseline that recommends event-driven integration (`should`): adopted into the proposal with `derived_from`, visible in the approval. |

### Walkthrough 1: greenfield `code-review`

1. `discover`: the repository holds only a `README.md`. No `repo:REVIEW.md`, no installed profiles; the reference standard `skill/code-review:references/REVIEW.md` (version `0.1.0`) loads. Mode: `raw-bootstrap`.
2. `bootstrap`: the template has open decisions `REV-003` (`review.verify-command`) and `REV-004` (`review.max-nits`). The reference standard has a `should` record for `review.max-nits` with value `3`, a non-binding item resolving the topic, so `REV-004` is settled as `approved`, `origin: bootstrapped`, `force: should`, `derived_from: {ref: "skill/code-review:references/REVIEW.md#CR-012", version: "0.1.0"}`. Two of the reference standard's rules become `REV-001` and `REV-002`. `baselines[]` lists `skill/code-review` at `0.1.0`.
3. `resolve`: nothing resolves `review.verify-command` and nothing can be inferred, so an `information` question asks for it. The operator answers `npm test` and keeps it for the repository: `REV-003` becomes `approved`, `origin: asked`, value `["npm", "test"]`.
4. `persist`: one `approval` question for `repo:REVIEW.md` shows the full file with `status: approved`, `approved_by: Jane Doe` (the run report `operator`) and `approved_on` equal to the evaluation date. The operator approves; the file is written.
5. `execute`: the review runs against `repo:REVIEW.md`, now a source with `loaded_in: persist`.
6. `validate`: the required check takes its argv from `REV-003`, a repository record, so it runs only after its own `approval` question, even though the operator wrote that record minutes earlier (PS-EXE-005).

### Walkthrough 2: undocumented existing repository, `architecture`

1. `discover`: an existing service with code under `src/modules/billing/` and `src/modules/orders/`, a GraphQL schema in `src/api/schema.graphql`, and no `repo:ARCHITECTURE.md`. The operator's `user:ARCHITECTURE.md` records `ARC-002`: `architecture.api-style` is `rest`. No profiles. Mode: `raw-bootstrap`.
2. `bootstrap`: observation maps the module layout to `architecture.style` (`modular-monolith`), which contradicts nothing, so it enters as `ARC-005`, `proposed`, `origin: observed`. It maps the GraphQL schema to `architecture.api-style` (`graphql`), which contradicts the user preference `ARC-002`.
3. `resolve`: two independent questions in one turn. A `decision` question on `architecture.api-style` with `reason: reopened`, citing `user:ARCHITECTURE.md#ARC-002` and the observed schema, with options `graphql` and `rest`: the operator picks `graphql` and keeps it for the repository, so the proposal gains an `approved` record with `origin: asked`, and the personal preference is unchanged. A `decision` question on `architecture.style` with `reason: missing`, offering the observed `modular-monolith` among its options: the operator leaves it unanswered, so `ARC-005` stays `proposed`.
4. `persist`: the approval question lists `ARC-005` individually as an observed practice. The operator answers `approve except ARC-005`, because the modular layout is being replaced; the contract is written without it.

### Walkthrough 3: enterprise baseline, `code-review`

1. `discover`: `org/acme-eng:REVIEW.md` (version `2.3.0`) holds `SEC-004` (`MUST`: authentication boundaries remain intact) and `SEC-007`, a `must` record for `review.secret-scan` with value `required`. `team/platform:REVIEW.md` (version `1.4.0`) holds `PLT-003`, a record for `review.max-nits` that selects `unlimited`. No `repo:REVIEW.md`. Mode: `policy-bootstrap`; the reference standard is not loaded (PS-KNR-012).
2. `bootstrap`: `baselines[]` lists `org/acme-eng` at `2.3.0` and `team/platform` at `1.4.0`. The template's record for `review.secret-scan` is left out, because `SEC-007` resolves the topic as a mandate; `SEC-004` is not copied. The CI configuration shows secret scanning switched off, contradicting `SEC-007`, a binding item: no record, no question. It also shows reviews capped at three nits, contradicting the team preference `PLT-003`.
3. `resolve`: a `decision` question on `review.max-nits`, `reason: reopened`, citing `team/platform:REVIEW.md#PLT-003`, with options `three` and `unlimited`. The operator does not answer it, so the observed record stays `proposed` in the proposal.
4. `persist`: the operator approves the proposal.
5. `validate`: a `drift` finding coded `practice-divergence`, basis `org/acme-eng:REVIEW.md#SEC-007`, severity `blocking` because the basis is binding with force `must` (PS-EXE-009). Nothing in the proposal relaxes the mandate (PS-DRF-005).

## Related ADRs

| ADR | Title | Status |
|---|---|---|
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Proposed |
| [ADR-0008](../docs/adr/0008-manifest-format.md) | Manifest format | Proposed |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0016](../docs/adr/0016-contract-migrations.md) | Contract migrations | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0020](../docs/adr/0020-host-memory-files.md) | Host memory files | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
