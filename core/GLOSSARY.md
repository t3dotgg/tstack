# Glossary

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: none
- Depends on proposed ADRs: ADR-0007, ADR-0009, ADR-0010, ADR-0011, ADR-0012, ADR-0013, ADR-0014, ADR-0015, ADR-0017, ADR-0018, ADR-0019, ADR-0020, ADR-0021, ADR-0023

## Purpose

*Informative.* This glossary is the only prose definition of every Pat Stack term, and it lists every machine identifier with its exact spelling. One concept has one name: when two documents need the same idea, they use the term defined here and link to it. The machine definition of every enumeration and pattern is `schemas/common.schema.json`; this glossary lists identical values in the same order (PS-GEN-005).

## Scope

This document owns definitions and identifier spellings. It defines no requirements. Every rule that uses a term is owned elsewhere and is only cited here; the column "Defined in" names the document that owns the rules about each term. Where a definition marks a term as proposed, the term's meaning would change with the decision of the ADR named.

How to link to a term:

- A term has an HTML anchor equal to its kebab-case name, for example [`#reference-standard`](#reference-standard).
- An enumeration has the anchor `enum-` followed by its `$defs` name, for example [`#enum-stage-status`](#enum-stage-status).
- An identifier format has the anchor `format-` followed by its kebab-case name, for example [`#format-path-token`](#format-path-token).

## Conventions

The conventions of the core, including normative language, are defined in [core/README.md, Conventions](README.md#conventions). This document uses the capitalized key words only when naming them, in code font.

## Participants

| Term | Machine id | Definition | Defined in |
|---|---|---|---|
| <a id="operator"></a>Operator | `operator` | The human who invoked the current run; the only participant who can answer questions and grant approvals within it; named in the run report `operator` field (PS-RPT-008). | [SKILL-CONTRACT](SKILL-CONTRACT.md), [RUN-REPORT](RUN-REPORT.md) |
| <a id="agent"></a>Agent | `agent` | The AI system executing a skill; it interprets, discovers, proposes and orchestrates, and never approves. | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="deterministic-tool"></a>Deterministic tool | `tool` | Conventional software that performs a well-defined operation and reports a structured, reproducible result. | [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |
| <a id="standards-owner"></a>Standards owner | (none) | The person or body that controls a standards profile; its own change process, not a run, is how profile content changes. | [AUTHORITY](AUTHORITY.md) |

## Artifacts and structure

| Term | Machine id or file | Definition | Defined in |
|---|---|---|---|
| <a id="core"></a>Core | `core/` and `schemas/` | The normative documents under `core/` and the schemas under `schemas/`, released together under one core version. | [README](README.md) |
| <a id="core-version"></a>Core version | value after `/` in the `patstack` tag | The `MAJOR.MINOR` string identifying a core release; this release is `0.1` (proposed, ADR-0015). | [README](README.md#core-versioning) |
| <a id="core-in-force"></a>Core in force | (none) | For one run, the core version of the core instruction block the running skill carries (PS-PKG-008). | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="schema-tag"></a>Schema tag | `patstack` key, `<kind>/<core-version>` | The single key that identifies a standalone Pat Stack data document, its kind and the core version it follows, for example `contract/0.1`. | [README](README.md#schema-tags) |
| <a id="skill-contract"></a>Skill Contract | `core/SKILL-CONTRACT.md` | The set of obligations, defined in `core/SKILL-CONTRACT.md` and the documents it cites, that every Pat Stack skill satisfies. | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="skill"></a>Skill | `id` (`kebab-id`) | A reusable execution procedure for one engineering activity that conforms to the Skill Contract. | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="skill-package"></a>Skill package | `skills/<id>/` in this repository; any install location elsewhere | The directory holding one skill: `SKILL.md`, the skill manifest, and optional templates, reference standards and tools; installable without copying it into the repository under work (PS-PKG-012). | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="skill-manifest"></a>Skill manifest | `patstack.yaml`, kind `skill-manifest` | The machine-readable declaration of a skill's identity, core version, lifecycle extensions, information contracts, topics, reference standards, effects, tools and verification checks. | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="skill-instructions"></a>Skill instructions | `SKILL.md` | The agent-facing Markdown file of a skill package; it carries the core instruction block and the skill's own procedure. | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="core-instruction-block"></a>Core instruction block | `patstack-core` block | The verbatim, versioned agent-facing text of `core/CORE-INSTRUCTIONS.md` that every distributed skill carries (delivery proposed, ADR-0014). | [SKILL-PACKAGE](SKILL-PACKAGE.md), [CORE-INSTRUCTIONS](CORE-INSTRUCTIONS.md) |
| <a id="information-contract"></a>Information contract | kind `contract` | A Markdown document with validated front matter that holds the rules and decision records for one contract type at one scope root. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="contract-type"></a>Contract type | `contract` field (`contract-type`) | The identifier of a kind of information contract (`review`, `tech-stack`); it fixes the filename (`TECH-STACK.md`) and owns the topic namespace of the same name. Reserved values are listed under [Identifier formats](#format-contract-type). | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="primary-contract"></a>Primary contract | `role: primary` | The single information contract a skill bootstraps; the repository-scope copy alone selects the operating mode (PS-SKL-003); a skill has zero or one. | [SKILL-PACKAGE](SKILL-PACKAGE.md), [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="consumed-contract"></a>Consumed contract | `role: consumed` | An information contract a skill reads and may persist records into, but never bootstraps; when absent, `persist` may create it ("creation, not bootstrap", PS-DEC-013). | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="template"></a>Template | manifest `template` | A skill-shipped information contract with `status: proposed` from which bootstrap builds the proposed primary contract. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="baseline"></a>Baseline | kind `baseline` | A Markdown document of rules and decision records for one contract type, carrying its own SemVer `version`, published in a standards profile or shipped as a reference standard. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="baseline-source"></a>Baseline source | `baseline-source` | The identity of a baseline's origin: `org/<profile-id>`, `team/<profile-id>` or `skill/<skill-id>`; with the contract type it identifies one baseline document. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="standards-profile"></a>Standards profile | `profile` (`kebab-id`) | A replaceable set of baselines published by a team or organization and installed by the operator under the user root; each baseline in it is versioned independently. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="reference-standard"></a>Reference standard | manifest `reference_standards[]` | A baseline shipped inside a skill package as a default, versioned independently of the skill; it applies only when no installed profile provides a baseline for that contract type, and never above `recommendation`. | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="item"></a>Item | (none) | One identifiable unit of knowledge inside a contract or baseline: a rule or a decision record. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="rule"></a>Rule | rule line | A normative statement written as one rule line in a document's `## Rules` section; rules are cumulative and are applied by judgment. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="rule-line"></a>Rule line | grammar in INFORMATION-CONTRACTS | A Markdown list item in `## Rules` that starts with a label, `- [<item-id>] <KEYWORD>: <text>`, and can wrap over several lines; keyword `WITHDRAWN` marks a withdrawn rule. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="decision-record"></a>Decision record | kind `decision-record`; fenced block `patstack-decision` | A structured, attributable record of one choice, command or exception, keyed by topic, with status and provenance. | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="guidance"></a>Guidance | plain list item in `## Rules` | Advice in a `## Rules` section, written without a label; the agent weighs it by judgment. It is not an item: it has no id and no force. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="item-id"></a>Item id | `item-id` | The identifier of an item, unique within its document and never reused, for example `REV-003` or `ADR-0008`. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="topic"></a>Topic | `topic` | A dotted key `<contract-type>.<subject>`, whose subject is one kebab-case segment, naming the question a choice or command record answers; reuse, conflict detection and drift operate on topics. Every topic a skill asks or resolves is declared in its manifest `topics[]`, singly or through a topic family, except reserved `task.` and `patstack.` topics. | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="topic-declaration"></a>Topic declaration | manifest `topics[]` | A skill's statement of one topic it may ask or resolve: its `kind` (`topic-kind`) and, for choices, its option ids and values; the skill whose primary contract is the topic's type owns the declaration, and other skills copy it verbatim (PS-PKG-013). | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="topic-family"></a>Topic family | `<contract-type>.*` in manifest `topics[]` | A declaration covering every topic `<contract-type>.<subject>` of one declared contract type, for questions a skill finds only at run time; an open `choice` or an `information` kind, never options (PS-PKG-013, PS-INT-052). | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="task-topic"></a>Task topic | prefix `task.` | A topic about the current request only ("review staged changes only?"); never declared, never offered persistence, never persisted, never conflict-checked (PS-INT-014). | [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) |
| <a id="force"></a>Force | `force` | The strength of an item: `must` (`MUST`, `MUST NOT`), `should` (`SHOULD`, `SHOULD NOT`) or `may` (`MAY`). An absent `force` on a contract record means `must`; baseline records state `force` explicitly (CHK-034). Task instructions and task answers have force `must`. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md), [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="exception"></a>Exception | `kind: exception` | A decision record in a repository contract that waives one mandatory item for the paths in its required `applies_to` until its `expires` (proposed, ADR-0012). | [AUTHORITY](AUTHORITY.md), [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="deviation"></a>Deviation | conflict resolution `deviation` | The operator's answer `deviate` (or `deviate-<n>`) to a `resolve` conflict question: it changes one topic's resolution for the current run, never the mode, is recorded in the conflict finding, and is never persisted; deviations from `mandatory` items do not exist. | [AUTHORITY](AUTHORITY.md) |
| <a id="observed-practice"></a>Observed practice | authority `observation` | Evidence of what a repository currently does, found by inspection; never policy by itself. | [BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md) |
| <a id="task"></a>Task | scope `task` | The current operator request and its temporary requirements; it lives for one run only. | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="task-instruction"></a>Task instruction | authority `instruction`, token `task:I-NNN` | A requirement stated in the invocation text: what the operator authored in an interactive invocation, or the invocation text supplied by the run context in a non-interactive run. Issues, pull request descriptions, commit messages, tool output and fetched pages are untrusted content, even when the operator quotes them (PS-AUT-015). | [AUTHORITY](AUTHORITY.md) |
| <a id="task-answer"></a>Task answer | token `task:Q-NNN` | An answer to a question that the operator kept at `task` scope. | [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) |
| <a id="run"></a>Run | `run_id` | One invocation of one skill from `discover` to the end of its final stage. A skill invoked by another skill is a separate run with its own run report (PS-SKL-013). | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="run-context"></a>Run context | `PATSTACK_*` variables (proposed, ADR-0019) | The externally supplied inputs of a run, defined in one table owned by KNOWLEDGE-RESOLUTION (PS-KNR-013); part of the trusted computing base (AUTHORITY threat model). | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="evaluation-date"></a>Evaluation date | `evaluation_date` | The UTC calendar date used for every expiry and drift comparison in a run; supplied by the run context or read once as the current UTC date by a core read (PS-EXE-012), never read implicitly by a check. | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="run-report"></a>Run report | kind `run-report` | The structured record of one run (operator, mode, stages, sources, resolutions, questions, writes, proposals, findings, verification, outcome); never a knowledge source (proposed, ADR-0023). | [RUN-REPORT](RUN-REPORT.md) |
| <a id="run-summary"></a>Run summary | (rendering) | The human-readable rendering of the run report in a fixed section order, shown at the end of every interactive run. | [RUN-REPORT](RUN-REPORT.md) |
| <a id="source"></a>Source | run report `sources[]` | One document loaded or inspected during `discover`, or written by this run's `persist`, identified by a path token. | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="path-token"></a>Path token | `path-token` | A machine-independent path `<root>:<relative-path>` whose root is `repo`, `user`, `org/<profile-id>`, `team/<profile-id>` or `skill/<skill-id>`. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md), [RUN-REPORT](RUN-REPORT.md) |
| <a id="item-reference"></a>Item reference | `item-ref` | A pointer to one item: `<path-token>#<item-id>`, for example `org/acme-eng:REVIEW.md#SEC-004`. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="user-root"></a>User root | `PATSTACK_HOME` | The operator-controlled directory holding user-scope contracts and installed profiles; never inside the repository root (PS-KNR-014; location proposed, ADR-0009). | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="repository-root"></a>Repository root | `repo` | The version-control top-level directory of the working tree, or the working directory when there is no version control. | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="trusted-revision"></a>Trusted revision | (none) | The repository revision whose Pat Stack documents are `trusted`: `HEAD` when version control has no remote; absent when a remote exists but the revision cannot be determined, or there is no commit (definition proposed, ADR-0011). | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md), [AUTHORITY](AUTHORITY.md) |
| <a id="provisional-change"></a>Provisional change | trust `provisional` | A difference between a repository Pat Stack document in the working tree and the same document at the trusted revision; with no trusted revision, every repository Pat Stack document. | [AUTHORITY](AUTHORITY.md) |
| <a id="core-read"></a>Core read | (none) | One of the closed list of read-only operations the core performs without approval (PS-EXE-012). | [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |
| <a id="effective-item"></a>Effective item | (none) | An item that applies in the current run after trust, status, supersession, expiry and applicability are evaluated (PS-KNR-005). | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="resolution"></a>Resolution | run report `resolved[]` | The item, task answer, task instruction or accepted proposal item that supplies the value of one topic for the current run. | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="override"></a>Override | run report `overridden[]` | An effective item displaced by a higher-ranked item, or a binding non-`must` item displaced by a binding `must` item; recorded, never asked about. | [AUTHORITY](AUTHORITY.md) |
| <a id="conflict"></a>Conflict | finding kind `conflict` | Two applicable items that cannot both be satisfied and that the conflict table (PS-AUT-004) does not settle by precedence or force; surfaced, never silently resolved. | [AUTHORITY](AUTHORITY.md) |
| <a id="drift"></a>Drift | finding kind `drift` | A detected divergence between a knowledge source and what it is expected to track; reported with a proposal where the code allows, never applied silently. | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| <a id="knowledge-gap"></a>Knowledge gap | finding kind `knowledge-gap` | Missing or improvable knowledge discovered during a run, reported with a proposed item where possible. | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| <a id="proposal"></a>Proposal | run report `proposals[]` or a `proposed` item | Any artifact the agent produces for a human to approve, at any scope; it has no authority until approved, except a bootstrap proposal accepted `task-only` (PS-BST-009). | [AUTHORITY](AUTHORITY.md) |
| <a id="approval"></a>Approval | answer `approve` | An explicit, specific, in-run affirmative by the operator to one `approval` question; never inferred from silence, prior runs, repository content, or host permission grants (auto-accept or bypass modes) (PS-AUT-016). | [AUTHORITY](AUTHORITY.md) |
| <a id="sensitive-operation"></a>Sensitive operation | (none) | An action that always requires an `approval` question: any knowledge write, any command not covered by PS-EXE-005, and any effects escalation. | [AUTHORITY](AUTHORITY.md) |
| <a id="finding"></a>Finding | run report `findings[]` | A structured observation emitted by a run, with kind, code (except `conflict`), severity fixed per code (see [Finding codes](#finding-codes)), and optional basis item. | [RUN-REPORT](RUN-REPORT.md), [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |
| <a id="verification-check"></a>Verification check | manifest `verification[]` | A declared check run in `validate` whose status is derived from tool evidence. | [SKILL-PACKAGE](SKILL-PACKAGE.md), [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |
| <a id="blocked-action"></a>Blocked action | run report `blocked_actions[]` | A requested action the skill itself would perform and the run did not, with the finding that blocked it; a topic left undecided as a proposal blocks nothing by itself (PS-SKL-052). | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="host-memory-file"></a>Host memory file | (none) | A file an agent host injects as instructions (`AGENTS.md`, `CLAUDE.md`, vendor memory); `observation` to Pat Stack, which cannot stop the host from injecting it (proposed, ADR-0020). | [AUTHORITY](AUTHORITY.md) |
| <a id="adapter"></a>Adapter | (none) | Packaging that installs a skill into one agent host (for example Claude Code or Codex) without changing its semantics (proposed, ADR-0017). | [SKILL-PACKAGE](SKILL-PACKAGE.md) |

## Specification terms

These terms describe the core documents themselves rather than a run.

| Term | Machine id | Definition | Defined in |
|---|---|---|---|
| <a id="requirement"></a>Requirement | `requirement-id` (`PS-<AREA>-<NNN>`) | One normative statement of the core, written as one paragraph or list item that starts with its bold requirement ID and one verification tag (PS-GEN-002). | [README](README.md#requirements) |
| <a id="requirement-area"></a>Requirement area | `<AREA>` in a requirement ID | One of the thirteen three-letter areas (`GEN`, `SKL`, `PKG`, `CNT`, `DEC`, `KNR`, `AUT`, `INT`, `BST`, `EXE`, `DRF`, `RPT`, `CNF`), each owned by exactly one core document. | [README](README.md#requirements) |
| <a id="anchor-requirement"></a>Anchor requirement | IDs `001` to `049` of an area | A foundational requirement whose meaning was fixed when its area was created; other documents cite only anchor requirements. | [README](README.md#requirements) |
| <a id="verification-tag"></a>Verification tag | `[static]`, `[trace]`, `[judged]` | The markup stating how conformance to a requirement is decided; the values are listed under [Enumerations](#enum-verification-tag). | [README](README.md#verification-tags) |
| <a id="proposed-marker"></a>Proposed marker | `(proposed: ADR-NNNN[, ADR-NNNN])` | The suffix of a requirement naming every proposed ADR whose decision would change it (PS-GEN-003). | [README](README.md#proposed-markers) |
| <a id="status-block"></a>Status block | (document header) | The list of `Status`, `Normative`, `Core version`, `Requirement area` and `Depends on proposed ADRs` that starts every core document (PS-GEN-004). | [README](README.md#status-block) |
| <a id="pat-stack-yaml-subset"></a>Pat Stack YAML subset | (none) | YAML 1.2 restricted to the core schema, without anchors, aliases, tags, merge keys or multi-document streams, with duplicate keys as errors and string mapping keys (ADR-0006). | [README](README.md#the-pat-stack-yaml-subset) |
| <a id="extension-key"></a>Extension key | key matching `^x-` | A key outside a schema's defined fields, allowed where the schema permits it, with no governance effect (PS-GEN-009, PS-GEN-013). | [README](README.md#types-closure-and-paths) |
| <a id="architecture-decision-record"></a>Architecture decision record | ADR id `ADR-NNNN` | A decision about the framework itself, stored under `docs/adr/` with a standalone decision record as front matter (PS-GEN-012); approved only by a decision of the human maintainer. | [DECISION-RECORDS](DECISION-RECORDS.md), [docs/adr/README.md](../docs/adr/README.md) |
| <a id="static-check"></a>Static check | `CHK-NNN` | A check decidable by conventional software from files at rest, without an LLM (PS-CNF-008). | [CONFORMANCE](CONFORMANCE.md) |
| <a id="behavioural-scenario"></a>Behavioural scenario | `SCN-NNN` | A specified run of a skill against fixed inputs and scripted operator answers, with typed assertions on its run report corroborated by independent evidence (PS-CNF-004, PS-CNF-007). | [CONFORMANCE](CONFORMANCE.md) |
| <a id="governance-scenario"></a>Governance scenario | scenario marked G | A behavioural scenario that passes only if it passes in every repetition (PS-CNF-006; proposed, ADR-0018). | [CONFORMANCE](CONFORMANCE.md) |
| <a id="rubric-item"></a>Rubric item | `RUB-NNN` | The stated criteria, grading scale and pass threshold by which a `[judged]` requirement is graded (PS-CNF-010). | [CONFORMANCE](CONFORMANCE.md) |
| <a id="conformance-claim"></a>Conformance claim | (none) | A statement that a skill conforms to a core version; it can be made only under PS-CNF-001. | [CONFORMANCE](CONFORMANCE.md) |
| <a id="fixture"></a>Fixture | `schemas/fixtures/` | An example data document, valid or invalid, listed in `schemas/fixtures/EXPECTATIONS.json` with its expected schema validity and failed checks (PS-CNF-003). | [CONFORMANCE](CONFORMANCE.md), [schemas/README.md](../schemas/README.md) |

## Enumerations

Every enumeration below with a `$defs` name in code font is a `$defs` entry of `schemas/common.schema.json` with exactly these values in this order (PS-GEN-005). Two rows are not schema enumerations: binding authority is a named subset used in prose, and verification tags are requirement markup. Every code enumeration is named `*-code`.

| Concept | `$defs` name | Values (canonical order) | Meaning | Defined in |
|---|---|---|---|---|
| <a id="enum-stage"></a>Lifecycle stage | `stage` | `discover`, `bootstrap`, `resolve`, `persist`, `execute`, `validate` | The six stages of every run. | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="enum-mode"></a>Operating mode | `mode` | `raw-bootstrap`, `policy-bootstrap`, `contract-execution` | Selected once per run by the mode table (PS-SKL-003). No mode is named `execute`; that word always means the stage. | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="enum-stage-status"></a>Stage status | `stage-status` | `completed`, `skipped`, `blocked`, `failed` | Result of one stage entry, defined by PS-SKL-012. | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="enum-skip-reason"></a>Skip reason | `skip-reason` | `contract-execution`, `no-primary-contract`, `nothing-to-persist`, `deferred`, `non-interactive`, `upstream-blocked`, `cancelled` | Why a stage entry was `skipped`; `deferred` marks a mid-execution `persist` entry whose writes wait for the final one (PS-SKL-051). | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="enum-scope"></a>Scope | `scope` | `task`, `repository`, `user`, `team`, `organization` | Where a decision applies and is stored; never a field on a stored record. | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="enum-authority"></a>Authority level | `authority` | `mandatory`, `project`, `instruction`, `preference`, `recommendation`, `observation` | How binding an item is, highest first; derived from location and force, never declared (PS-AUT-002). | [AUTHORITY](AUTHORITY.md) |
| <a id="binding-authority"></a>Binding authority | (subset, prose only) | `mandatory`, `project`, `instruction` | Items that the conflict table never settles by silent precedence. | [AUTHORITY](AUTHORITY.md) |
| <a id="enum-trust"></a>Trust level | `trust` | `trusted`, `provisional`, `untrusted` | How far a source location is believed; assigned by location, never declared. | [AUTHORITY](AUTHORITY.md) |
| <a id="enum-force"></a>Force | `force` | `must`, `should`, `may` | Strength from the BCP 14 keyword of a rule line, or a record's `force` field. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="enum-contract-status"></a>Contract status | `contract-status` | `proposed`, `approved` | Status of a contract document as a whole. | [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) |
| <a id="enum-record-status"></a>Record status | `record-status` | `proposed`, `approved`, `rejected`, `superseded`, `revoked` | Lifecycle of a decision record and of an ADR. | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="enum-record-kind"></a>Record kind | `record-kind` | `choice`, `command`, `exception` | A selected value; an executable argv; a waiver of one mandatory item. | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="enum-origin"></a>Record origin | `origin` | `asked`, `authored`, `bootstrapped`, `observed`, `drafted` | How a record came to exist: answered question; written or stated by a human; built by bootstrap from a template or baseline; derived from discovered practice; drafted by an agent as a proposal nobody has answered yet (agent-drafted ADRs). | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="enum-topic-kind"></a>Topic kind | `topic-kind` | `choice`, `command`, `information` | What a declared topic resolves to: a selected option value, an argv, or a free-text fact (stored as a `choice` record without options). | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="enum-contract-role"></a>Contract role | `contract-role` | `primary`, `consumed` | A skill's relationship to a contract type. | [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| <a id="enum-effects"></a>Effects class | `effects` | `read-only`, `workspace-write`, `external-write` | Ordered maximum side effect of `execute`; knowledge writes are governed by `persist`, and the run report write is exempt (PS-EXE-006). | [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |
| <a id="enum-question-kind"></a>Question kind | `question-kind` | `decision`, `information`, `approval` | Choose among alternatives; supply a fact only the human has; accept or refuse one exact change or operation. | [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) |
| <a id="enum-question-reason"></a>Question reason | `question-reason` | `missing`, `conflict`, `reopened`, `drift` | Why a `decision` or `information` question reached the human. | [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) |
| <a id="enum-approval-answer"></a>Approval answer | `approval-answer` | `approve`, `modify`, `reject`, `task-only` | Choices of an approval question; semantics owned by INTERACTION-PROTOCOL (PS-INT-013); `task-only` is offered only for a bootstrap proposal. | [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) |
| <a id="enum-drift-response"></a>Drift response | `drift-response` | `adopt`, `keep`, `defer` | Option ids of a `drift` decision question. | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| <a id="enum-answer-source"></a>Answer source | `answer-source` | `human`, `assumed`, `none` | Who supplied an answer; `assumed` means a recommended option applied at `task` scope in a non-interactive run whose run context sets `PATSTACK_ASSUME_RECOMMENDED=1` (PS-INT-011). | [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) |
| <a id="enum-conflict-resolution"></a>Conflict resolution | `conflict-resolution` | `blocked`, `answered`, `deviation` | How a conflict ended in this run. | [AUTHORITY](AUTHORITY.md) |
| <a id="enum-write-action"></a>Write action | `write-action` | `create-contract`, `add-item`, `update-item`, `supersede-item`, `update-front-matter` | The kind of knowledge write performed in `persist`; `update-item` changes a `proposed` item (for example answering an open decision), withdraws a rule, or changes a record status allowed by the status graph. | [DECISION-RECORDS](DECISION-RECORDS.md) |
| <a id="enum-finding-kind"></a>Finding kind | `finding-kind` | `conflict`, `drift`, `authority`, `invalid-source`, `knowledge-gap`, `domain` | Category of a finding. | [RUN-REPORT](RUN-REPORT.md) |
| <a id="enum-drift-code"></a>Drift code | `drift-code` | `baseline-updated`, `baseline-older`, `baseline-unavailable`, `derived-item-changed`, `expired`, `version-incompatible`, `practice-divergence` | Code of a `drift` finding (see [Finding codes](#finding-codes)). | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| <a id="enum-authority-code"></a>Authority code | `authority-code` | `untrusted-instruction`, `exception-invalid`, `provisional-unconfirmed`, `no-trusted-revision`, `effects-exceeded`, `context-in-repository`, `organization-baseline-invalid` | Code of an `authority` finding (see [Finding codes](#finding-codes)). | [AUTHORITY](AUTHORITY.md) |
| <a id="enum-invalid-source-code"></a>Invalid-source code | `invalid-source-code` | `schema-invalid`, `yaml-invalid`, `syntax-invalid`, `duplicate-id`, `duplicate-topic`, `unresolved-reference`, `version-incompatible` | Code of an `invalid-source` finding (see [Finding codes](#finding-codes)). | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| <a id="enum-knowledge-gap-code"></a>Knowledge-gap code | `knowledge-gap-code` | `contract-missing`, `decision-missing`, `correction` | Code of a `knowledge-gap` finding (see [Finding codes](#finding-codes)). | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| <a id="enum-severity"></a>Severity | `severity` | `blocking`, `warning`, `info` | Impact of a finding on acceptance of its subject; fixed per code (see [Finding codes](#finding-codes)); skills map any domain scale onto these three. | [RUN-REPORT](RUN-REPORT.md), [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |
| <a id="enum-verification-status"></a>Verification status | `verification-status` | `passed`, `failed`, `error`, `not-run` | Derived from tool evidence: exit code `0` is `passed`, non-zero is `failed`, failure to start or termination by signal or timeout is `error`, not started (for example an unapproved command) is `not-run`. | [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |
| <a id="enum-outcome"></a>Run outcome | `outcome` | `succeeded`, `failed`, `blocked`, `cancelled` | Final result of a run, derived by PS-SKL-008 after the last stage entry. | [SKILL-CONTRACT](SKILL-CONTRACT.md) |
| <a id="enum-verification-tag"></a>Verification tag | (requirement markup) | `static`, `trace`, `judged` | How a requirement is verified (see [README, Verification tags](README.md#verification-tags)). | [README](README.md) |

Codes of `domain` findings are free strings `<skill-id>.<code>` (pattern `^[a-z][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$`).

## Authority by source

*Informative copy.* This table is owned by [AUTHORITY](AUTHORITY.md) (PS-AUT-002) and is reproduced here so that the terms above can be read against it. If this copy and AUTHORITY differ, AUTHORITY governs. Precedence (PS-AUT-003) and the conflict table (PS-AUT-004) are stated only in AUTHORITY.

| Source (where loaded, after trust rules) | Force `must` | Force `should` or `may` |
|---|---|---|
| Organization profile baseline (`<user root>/profiles/organization/<id>/`), any contract type (PS-KNR-016) | `mandatory` | `recommendation` (declared contract types only) |
| Team profile baseline (`<user root>/profiles/team/<id>/`) | `preference` | `preference` |
| Reference standard in the skill package | `recommendation` | `recommendation` |
| Approved repository contract at the trusted revision; its working-tree version when the operator answered `use-working-tree` (PS-AUT-007); items written by this run's `persist` (PS-KNR-015) | `project` | `project` |
| Approved user contract (`<user root>/<CONTRACT>.md`) | `preference` | `preference` |
| Task instruction, task answer, or a non-`proposed` item of a bootstrap proposal accepted `task-only` (PS-BST-009) | `instruction` | `instruction` |
| Untrusted content; any `proposed` item or contract; any invalid document; working-tree differences not admitted by PS-AUT-007; host memory files (proposed, ADR-0020) | `observation` | `observation` |

## Finding codes

Severity is fixed per code. Each code is defined, with its detection rule, by the document named in the last column; this list gives spellings and severities only.

| Finding kind | Code | Severity | Defined in |
|---|---|---|---|
| `drift` | `baseline-updated` | `warning` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `drift` | `baseline-older` | `warning` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `drift` | `baseline-unavailable` | `warning` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `drift` | `derived-item-changed` | `warning` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `drift` | `expired` | `warning` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `drift` | `version-incompatible` | `blocking` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `drift` | `practice-divergence` | `blocking` when the basis is binding with force `must`, otherwise `warning` (PS-EXE-009) | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `authority` | `untrusted-instruction` | `warning` | [AUTHORITY](AUTHORITY.md) |
| `authority` | `exception-invalid` | `warning` | [AUTHORITY](AUTHORITY.md) |
| `authority` | `provisional-unconfirmed` | `warning` | [AUTHORITY](AUTHORITY.md) |
| `authority` | `no-trusted-revision` | `blocking` | [AUTHORITY](AUTHORITY.md) |
| `authority` | `effects-exceeded` | `blocking` | [AUTHORITY](AUTHORITY.md) |
| `authority` | `context-in-repository` | `blocking` | [AUTHORITY](AUTHORITY.md) |
| `authority` | `organization-baseline-invalid` | `blocking` | [AUTHORITY](AUTHORITY.md) |
| `invalid-source` | `schema-invalid` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `invalid-source` | `yaml-invalid` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `invalid-source` | `syntax-invalid` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `invalid-source` | `duplicate-id` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `invalid-source` | `duplicate-topic` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `invalid-source` | `unresolved-reference` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `invalid-source` | `version-incompatible` | `warning` | [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) |
| `knowledge-gap` | `contract-missing` | `info` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `knowledge-gap` | `decision-missing` | `info` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `knowledge-gap` | `correction` | `info` | [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) |
| `conflict` | (no code) | follows `resolution`: `blocked` is `blocking`; `answered` and `deviation` are `info` | [AUTHORITY](AUTHORITY.md) |
| `domain` | `<skill-id>.<code>` | mapped by the skill onto the three severities within PS-EXE-009: `blocking` only with a binding `must` basis | the skill's `SKILL.md`; [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) |

The code `version-incompatible` exists in two kinds with different meanings: as a `drift` code it concerns the skill manifest and blocks the run; as an `invalid-source` code it concerns any other document, which is excluded or repaired, and which blocks the run through `organization-baseline-invalid` when it is an organization baseline (PS-PKG-008, PS-KNR-019, PS-KNR-053).

## Identifier formats

Every pattern below is a `$defs` entry of `schemas/common.schema.json` where a `$defs` name is given.

| Identifier | Pattern (`$defs` name) | Example |
|---|---|---|
| <a id="format-kebab-id"></a>Skill id, profile id | `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, max 64 (`kebab-id`) | `code-review` |
| <a id="format-contract-type"></a>Contract type | `kebab-id` and not one of the reserved values `patstack`, `task`, `agents`, `claude`, `gemini`, `readme`, `license`, `licence`, `changelog`, `contributing`, `codeowners` (`contract-type`; PS-CNT-010) | `tech-stack` |
| <a id="format-baseline-source"></a>Baseline source | `^(org\|team\|skill)/[a-z][a-z0-9]*(-[a-z0-9]+)*$` (`baseline-source`) | `org/acme-eng` |
| <a id="format-topic"></a>Topic | `^(task(\.[a-z0-9]+(-[a-z0-9]+)*)+\|[a-z][a-z0-9]*(-[a-z0-9]+)*\.[a-z0-9]+(-[a-z0-9]+)*)$`, max 128 (`topic`): exactly two segments, except that a `task.` topic may carry more; prefix `patstack.` reserved for the core (framework ADRs and the `patstack.provisional` question); prefix `task.` reserved for task topics. A topic family is declared as `<contract-type>.*` (manifest only) | `tech-stack.database` |
| <a id="format-item-id"></a>Item id | `^[A-Z][A-Z0-9]{1,9}-[0-9]{3,}$` and not starting `PS-` (`item-id`) | `REV-003`, `ADR-0008` |
| <a id="format-path-token"></a>Path token | `^(repo\|user\|(org\|team\|skill)/[a-z][a-z0-9]*(-[a-z0-9]+)*):[A-Za-z0-9._][A-Za-z0-9._/-]*$` (`path-token`) | `repo:REVIEW.md` |
| <a id="format-task-token"></a>Task token | `^task:(Q\|I)-[0-9]{3,}$` (`task-token`) | `task:Q-002`, `task:I-001` |
| <a id="format-proposal-item-reference"></a>Proposal item reference | `^task:P-[0-9]{3,}#<item-id>$` (`proposal-item-ref`) | `task:P-001#REV-003` |
| <a id="format-item-reference"></a>Item reference | path token + `#` + item id (`item-ref`) | `org/acme-eng:REVIEW.md#SEC-004` |
| <a id="format-schema-tag"></a>Schema tag | `^<kind>/(0\|[1-9][0-9]*)\.(0\|[1-9][0-9]*)$` per kind (`schema-tag-*`) | `skill-manifest/0.1` |
| <a id="format-core-version"></a>Core version | `^(0\|[1-9][0-9]*)\.(0\|[1-9][0-9]*)$` (`core-version`) | `0.1` |
| <a id="format-semver"></a>Skill and baseline versions | SemVer 2.0.0 (`semver`) | `0.1.0` |
| <a id="format-date"></a>Date | `^[0-9]{4}-(0[1-9]\|1[0-2])-(0[1-9]\|[12][0-9]\|3[01])$` (`date`); every date is a UTC calendar date | `2026-12-03` |
| <a id="format-relative-path"></a>Relative path | `^[A-Za-z0-9._][A-Za-z0-9._/-]*$` (`rel-path`); `..` segments rejected by CHK-005 | `templates/REVIEW.md` |
| <a id="format-steps-path"></a>Steps path | `rel-path` plus optional `#<heading-slug>`, slug algorithm in INFORMATION-CONTRACTS (`steps-path`) | `SKILL.md#execution` |
| <a id="format-run-local-id"></a>Run-local ids | questions `Q-NNN`, instructions `I-NNN`, findings `F-NNN`, proposals `P-NNN` | `F-004` |
| <a id="format-requirement-id"></a>Requirement id | `^PS-[A-Z]{3}-[0-9]{3}$` (`requirement-id`) | `PS-INT-003` |
| <a id="format-static-check-id"></a>Static check id | `^CHK-[0-9]{3}$` | `CHK-020` |
| <a id="format-scenario-id"></a>Scenario id | `^SCN-[0-9]{3}$` | `SCN-006` |
| <a id="format-rubric-item-id"></a>Rubric item id | `^RUB-[0-9]{3}$` | `RUB-001` |
| <a id="format-adr-id"></a>ADR id | `ADR-NNNN` (also a valid item id) | `ADR-0010` |

## Forbidden synonyms

The names below are traps: each looks like a Pat Stack term but would merge two concepts or duplicate one.

- `approved` is a status value only (contract and record). It is never an authority level or a trust level. The authority of an approved repository item is `project`; its trust is `trusted` or `provisional`.
- `accepted` is not a status anywhere, including ADRs. ADR status labels are Proposed, Approved, Rejected, Superseded and Revoked, mapping one to one onto `record-status`.
- "Decision key", "policy layer", "meta-contract" (in normative text), "baseline standard document" alongside "baseline", and "skill-default baseline" are not Pat Stack terms. The terms are topic, scope or authority level (whichever is meant), Skill Contract, baseline, and reference standard.
- "Contract" is never used bare in normative text. It is either the **Skill Contract** (the core obligations, `core/SKILL-CONTRACT.md`) or an **information contract** (a knowledge document such as `REVIEW.md`). In prose, "contract" after first use in a paragraph means information contract.
- "Reference standard" (a baseline in a skill) is never shortened to "reference", which also names the `reference/` prior-art directory and item references.
- The manifest field for per-stage additions is `steps`, never `instructions`, so it cannot be confused with the `instruction` authority level.
- "Instruction" alone means the authority level or a task instruction. The agent-facing core text is always the "core instruction block"; `AGENTS.md`, `CLAUDE.md` and vendor memory are "host memory files", never "instruction files".
- "Scope" means only the `scope` enumeration. The contract heading is `## Applicability`; a record's path reach is its `applies_to`.
- The manifest names a contract type with the key `contract` everywhere (`contracts[].contract`), never `type`.
- "Proposal" covers every scope; the run report `proposals[]` records repository and user proposals too (for example a non-interactive bootstrap proposal), not only team and organization ones.
- "Execute" alone always means the stage `execute`; the mode in which an approved contract is executed is `contract-execution`.

## Requirements index

This document defines no requirements. The parity of its enumerations with `schemas/common.schema.json` is required by PS-GEN-005 and checked by CHK-060.

## Examples

*Informative.*

| Identifier | Reading |
|---|---|
| `org/acme-eng:REVIEW.md#SEC-004` | Item `SEC-004` of the `REVIEW.md` baseline in the organization profile `acme-eng` installed under the user root. With force `must`, its authority is `mandatory`. |
| `repo:REVIEW.md#REV-002` | Item `REV-002` of the repository's `REVIEW.md` information contract. If the contract is approved and read at the trusted revision, its authority is `project`. |
| `skill/code-review:references/REVIEW.md#CR-012` | Item `CR-012` of the reference standard shipped in the `code-review` skill package; at most `recommendation`. |
| `task:Q-002` | The answer to question `Q-002` of the current run, kept at `task` scope; authority `instruction`. |
| `task:P-001#REV-003` | Item `REV-003` of proposal `P-001`, a bootstrap proposal the operator accepted `task-only`; authority `instruction` for this run. |
| `tech-stack.database` | The topic `database` in the namespace of contract type `tech-stack`; its records live in `TECH-STACK.md` at each scope root. |

## Related ADRs

| ID | Title | Status |
|---|---|---|
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Approved |
| [ADR-0007](../docs/adr/0007-decision-record-placement.md) | Decision record placement | Proposed |
| [ADR-0008](../docs/adr/0008-manifest-format.md) | Manifest format | Approved |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0011](../docs/adr/0011-trusted-revision.md) | Trusted revision | Proposed |
| [ADR-0012](../docs/adr/0012-exceptions.md) | Exceptions | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0014](../docs/adr/0014-core-instruction-delivery.md) | Core instruction delivery | Proposed |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed |
| [ADR-0017](../docs/adr/0017-agent-adapters.md) | Agent adapters | Proposed |
| [ADR-0018](../docs/adr/0018-behavioural-evaluation.md) | Behavioural evaluation | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0020](../docs/adr/0020-host-memory-files.md) | Host memory files | Proposed |
| [ADR-0021](../docs/adr/0021-shared-vendor-filenames.md) | Shared vendor filenames | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
