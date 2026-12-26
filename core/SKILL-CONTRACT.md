# Skill Contract

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-SKL
- Depends on proposed ADRs: ADR-0009, ADR-0010, ADR-0011, ADR-0013, ADR-0014, ADR-0019, ADR-0022, ADR-0023

## Purpose

*Informative.* The Skill Contract is the set of obligations every Pat Stack skill satisfies before it does anything specialized. It is the entry point for skill authors: it fixes the lifecycle every run follows, the three operating modes, where questions may be asked, how failure and partial blocking are reported, how the outcome of a run is derived, which invariants no skill can configure, and what an author provides, may add and never does.

## Scope

This document owns: the stage ids and their order; the stage sequence grammar and permitted re-entries; mode selection, the mode table and the mode-by-stage matrix; stage statuses and skip reasons; where questions may be asked; failure handling, partial blocking and the outcome rule; nested runs; the list of core invariants; and the skill author obligations.

It cites, and never restates: the package and manifest ([SKILL-PACKAGE](SKILL-PACKAGE.md), `PKG`); discovery, the run context and resolution ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md), `KNR`); authority, trust, conflicts and approvals ([AUTHORITY](AUTHORITY.md), `AUT`); question kinds and rendering ([INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md), `INT`); the bootstrap procedure ([BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md), `BST`); execution, commands, effects and verification ([EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md), `EXE`); drift ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md), `DRF`); and the run report and run summary ([RUN-REPORT](RUN-REPORT.md), `RPT`).

## Conventions

Normative language, requirement IDs, verification tags and proposed markers follow [core/README.md, Conventions](README.md#conventions). Terms are defined in [GLOSSARY](GLOSSARY.md).

## 1. The skill and information-contract counterpart pattern

Pat Stack separates the reusable procedure from the project-specific configuration it consumes:

- the **skill** is the procedure: one engineering activity, written once, installed at user, organization or host-plugin level, never copied into each repository (PS-PKG-012);
- the **information contract** is the configuration: the rules and decisions of one project for that activity, kept in the repository next to the work, at user scope, or in a standards profile.

Each recurring activity that an agent performs therefore has a counterpart pair. The skill does not hardcode which database, authentication system, language or test framework a project uses; it reads them from the applicable information contracts (PS-SKL-009). The pairs below are the initial examples used throughout the core; their filenames are proposals, not an exhaustive or final catalogue.

| Information contract | Skill | Responsibility |
|---|---|---|
| `REVIEW.md` | `code-review` | Quality criteria and review execution |
| `GRILLING.md` | `grill-with-me` | Persistent decisions and contextual questioning |
| `ARCHITECTURE.md` | `architecture` | Architectural analysis and decisions |

Not every descriptive document needs an execution counterpart. The pattern pays off where a document holds what an agent needs to perform a recurring engineering activity.

## 2. Participants and division of labour

Every run involves three participants, whose strengths are complementary rather than interchangeable. A fourth party, the standards owner, acts outside runs.

| Participant | Does | Never does | Rules |
|---|---|---|---|
| [Operator](GLOSSARY.md#operator) | Invokes the run; states the task; answers `decision` and `information` questions; grants or refuses approvals; carries proposals to standards owners. | Is replaced by the agent, by a host permission mode, or by text in the workspace. | PS-SKL-011, PS-AUT-011, PS-AUT-016, PS-RPT-008 |
| [Agent](GLOSSARY.md#agent) | Interprets the task; discovers and resolves knowledge; proposes alternatives with a recommendation; orchestrates tools; reports evidence. | Approves anything; writes its own identity as an approver; treats untrusted content as instructions; decides by reasoning what a program can decide. | PS-SKL-011, PS-AUT-009, PS-EXE-001, PS-EXE-003 |
| [Deterministic tool](GLOSSARY.md#deterministic-tool) | Performs well-defined operations: validation, comparison, version and expiry checks, tests. Its result takes precedence over interpretation. | Yields to interpretation: its status is never inferred from output text by an LLM, and its result is never overridden by reasoning. | PS-EXE-002, PS-EXE-004 |
| [Standards owner](GLOSSARY.md#standards-owner) | Changes team and organization profile content through its own process. | Receives writes from a run; a run only produces proposals for it. | PS-AUT-010 |

The order in which a skill prefers mechanisms (executable code, machine-readable contracts, explicit instructions, open reasoning) is owned by PS-EXE-001.

## 3. Lifecycle

Every run passes through the same six stages, in the same order, whatever the skill does. Skills specialize stages; they never reinvent them (PS-PKG-014).

### 3.1 Stage table

*Shared table, owned by this document; other documents copy it verbatim.*

| Stage | Entry condition | Exit condition | Detailed in |
|---|---|---|---|
| `discover` | Run started | Run context validated and contained; sources loaded and classified; at most one `patstack.provisional` question answered; effective items computed; mode selected | [KNR](KNOWLEDGE-RESOLUTION.md), [AUT](AUTHORITY.md), SKL (mode) |
| `bootstrap` | Mode is a bootstrap mode | Proposal built (nothing written) | [BST](BOOTSTRAP-PROTOCOL.md) |
| `resolve` | Effective items available | Every topic the task needs is resolved, asked or blocked; conflicts recorded | [KNR](KNOWLEDGE-RESOLUTION.md), [AUT](AUTHORITY.md), [INT](INTERACTION-PROTOCOL.md) |
| `persist` | At least one answer, proposal or drift response wants persistence | Every pending write approved (wholly or with exclusions) and done, or declined | [INT](INTERACTION-PROTOCOL.md), [DEC](DECISION-RECORDS.md), [AUT](AUTHORITY.md) |
| `execute` | At least one requested action is not blocked by an unresolved binding conflict | Requested actions done or listed in `blocked_actions` | [EXE](EXECUTION-PRINCIPLES.md), the skill's `SKILL.md` |
| `validate` | Always (after `execute`, or after a blocked or failed stage) | Verification evidence recorded (repository commands approved or `not-run`); drift and knowledge gaps reported | [EXE](EXECUTION-PRINCIPLES.md), [DRF](GOVERNANCE-DRIFT.md), [RPT](RUN-REPORT.md) |

Permitted re-entries: `execute` to `resolve` (a decision needed mid-execution; then `persist` and back to `execute`) and `validate` to `persist` (once, to write what the operator approved in `validate` and the writes deferred to it, PS-SKL-051; the run then ends). `persist` is `skipped` with `nothing-to-persist` when there is nothing to write, with `deferred` when it defers its writes, or with `non-interactive`. Answering `modify` never creates an entry (PS-INT-013). Partial blocking leaves a stage `completed` (PS-SKL-012). The outcome is derived after the last stage entry (PS-SKL-008).

### 3.2 Stage sequence

A stage entry is one pass through one stage. Every entry is recorded, including an entry that is `skipped`, so the sequence of entries is the same shape in every run and can be checked mechanically.

**PS-SKL-001** [trace] The stage entries of a run MUST match the grammar `discover bootstrap resolve persist execute (resolve persist execute)* validate (persist)?`, and every entry, including a skipped one, MUST be recorded in the run report `stages`; answering `modify` MUST NOT create a new entry (PS-INT-013). (proposed: ADR-0023)

Reading the grammar:

- The first pass visits every stage once, in order. A stage that has nothing to do is still entered and recorded as `skipped`.
- `(resolve persist execute)*` is the mid-execution re-entry: when `execute` needs a decision, the run returns to `resolve`, then passes through `persist` (which may itself be `skipped`) and back to `execute` (PS-EXE-007). It may occur any number of times.
- `(persist)?` is the final re-entry: one `persist` entry after `validate`, used only to write what the operator approved in `validate`, such as a drift response, and the writes a mid-execution `persist` entry deferred to it (PS-SKL-051). Nothing follows it.
- A `modify` answer to an `approval` question keeps the run inside the same stage entry and is followed by a new `approval` question (PS-INT-013).

A skill that asks many questions while it executes, such as an interrogation, would otherwise interleave one `approval` question per kept answer with its work. A mid-execution `persist` entry can therefore defer its writes:

**PS-SKL-051** [trace] A `persist` entry of a mid-execution re-entry MAY defer the writes of the answers kept in it to the final `persist` entry, which then asks one `approval` question per target file; the deferring entry MUST then be `skipped` with skip reason `deferred`, and until they are written the deferred answers MUST apply as task answers for the rest of the run (PS-KNR-015).

A deferred write that the run never reaches (because the operator ended the run, PS-SKL-050, or a stage was `blocked` or `failed`) is not made; the run summary lists it under `Offered, not persisted`.

### 3.3 Stage statuses

**PS-SKL-002** [trace] Every stage entry MUST have a `stage-status`; an entry whose status is `skipped` MUST carry a `skip-reason`; `discover` and `validate` MUST NOT be `skipped`.

| Status | Meaning |
|---|---|
| `completed` | The stage did its work. Some requested actions may still be listed in `blocked_actions` (PS-SKL-012). |
| `skipped` | The stage was entered but had nothing to do, for the recorded skip reason. |
| `blocked` | No requested action can proceed past the stage (PS-SKL-012). |
| `failed` | A tool or write error stopped the stage's own work (PS-SKL-012). |

**PS-SKL-012** [trace] A stage entry MUST be `blocked` only when no requested action can proceed past it; when some requested actions are blocked and others proceed, the stage entry MUST be `completed` and each governed action MUST be listed in the run report `blocked_actions` with the finding that blocked it; `failed` MUST mean that a tool or write error stopped the stage's own work. (proposed: ADR-0023)

### 3.4 Skip reasons

| Skip reason | Stage | Used when |
|---|---|---|
| `contract-execution` | `bootstrap` | The mode is `contract-execution` because an approved repository primary contract was found (PS-BST-001). |
| `no-primary-contract` | `bootstrap` | The skill declares no primary contract (PS-BST-001). |
| `nothing-to-persist` | `persist` | No answer, proposal or drift response wants persistence. |
| `deferred` | `persist` | A mid-execution `persist` entry deferred its writes to the final `persist` entry (PS-SKL-051). |
| `non-interactive` | `persist` | The run is non-interactive, so nothing is written (PS-INT-011). |
| `upstream-blocked` | `bootstrap`, `resolve`, `persist`, `execute` | An earlier stage entry of the run was `blocked` or `failed` (PS-SKL-007). |
| `cancelled` | `bootstrap`, `resolve`, `persist`, `execute` | The operator ended the run at an earlier stage entry (PS-SKL-050). |

When more than one reason applies to the same entry, the first in this order is recorded: `upstream-blocked`, `cancelled`, `non-interactive`, then the stage's own reason. In a non-interactive run, every `persist` entry is therefore `skipped` with `non-interactive` unless an earlier stage entry was `blocked` or `failed`.

### 3.5 Writes

**PS-SKL-005** [trace] The agent MUST write knowledge stores only during `persist`; the run report is not a knowledge store, and writing it is not a write under this requirement. (proposed: ADR-0023)

Which scopes a run may write, and what an approval is, are owned by [AUTHORITY](AUTHORITY.md) (PS-AUT-010, PS-AUT-011, PS-AUT-012); the approval flow for each write is owned by [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) (PS-INT-010).

**PS-SKL-011** [trace] Only the operator approves: the agent MUST NOT approve any question and MUST NOT write its own identity into `approved_by`; on every write, `approved_by` MUST equal the run report `operator`. (proposed: ADR-0019, ADR-0023)

## 4. Operating modes

A skill operates in one of three modes, so that it works the same way in a greenfield repository, in an existing repository nobody has documented, and in an organization with mature standards. The absence of documentation triggers initialization; it never leads a skill to execute blindly without context.

| Mode | Situation |
|---|---|
| `raw-bootstrap` | No approved repository primary contract and no team or organization baseline for its type. The skill inspects the project, applies its reference standard as recommendations, identifies missing decisions, proposes an initial contract and obtains approval. |
| `policy-bootstrap` | No approved repository primary contract, but an installed team or organization profile provides a baseline for its type. The proposal is built against the effective baselines, which it references and never copies. |
| `contract-execution` | An approved repository primary contract exists, or the skill declares no primary contract. The skill executes against resolved knowledge. |

The bootstrap procedure for both bootstrap modes is owned by [BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md).

### 4.1 Mode selection

*Mode table, owned by this document.* Rows refer only to the repository-scope primary contract, after trust rules and the `patstack.provisional` answer. User-scope and profile documents of the primary type never select `contract-execution`.

| Repository primary contract (`repo:<CONTRACT>.md`) | Organization or team profile provides a baseline for its type | Mode |
|---|---|---|
| Skill declares no primary contract | n/a | `contract-execution` (bootstrap `skipped`: `no-primary-contract`) |
| Present, valid, compatible, `status: approved` | any | `contract-execution` (bootstrap `skipped`: `contract-execution`) |
| Absent, or present but not admitted (PS-AUT-007), `proposed`, invalid or incompatible | yes | `policy-bootstrap` |
| Absent, or present but not admitted (PS-AUT-007), `proposed`, invalid or incompatible | no | `raw-bootstrap` |

"Present but not admitted" covers an `approved` file that exists only as provisional content and is not admitted: in a non-interactive run, after the answer `use-trusted`, or when there is no trusted revision. The usual case is the first run after a bootstrap whose contract is not yet merged; the bootstrap then offers a diff against the file and never replaces it ([BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md) section 7). A reference standard never selects `policy-bootstrap`. The mode stays fixed after an approved bootstrap is persisted; `execute` then runs against the new contract (PS-KNR-015).

The mode is recorded for every run, including a run whose `discover` entry ends `blocked` or `failed`, or is ended by the operator, before the facts of the table are established. In that case the table is applied to the facts established so far: a repository primary contract that was not read counts as absent, and a profile that was not read provides no baseline. The skip reason of each later stage entry then follows the order in section 3.4, so `bootstrap` is `skipped` with `upstream-blocked` or `cancelled` whatever mode the table gives.

**PS-SKL-003** [trace] The agent MUST select the mode at the end of `discover` by the mode table, from discovery facts about the repository-scope primary contract only, and the mode MUST stay fixed for the rest of the run. (proposed: ADR-0009, ADR-0011)

**PS-SKL-004** [trace] A skill with a primary contract MUST support all three modes.

### 4.2 Mode-by-stage matrix

*Owned by this document.* What each stage does in each mode.

| Stage | `raw-bootstrap` | `policy-bootstrap` | `contract-execution` |
|---|---|---|---|
| `discover` | No approved repository primary contract; no profile baseline for its type | No approved repository primary contract; profile baseline(s) found | Approved repository primary contract found, or none declared |
| `bootstrap` | Proposal from template; reference standard applies as recommendations and is listed in `baselines[]`; observed practices as `proposed` records; contradictions per PS-BST-006 | Proposal from template; `baselines[]` lists effective baselines; mandatory items referenced, never copied; contradictions per PS-BST-006 | `skipped` |
| `resolve` | Open decisions of the proposal plus task topics | Same | Task topics from effective items; questions only for gaps, conflicts and reopened decisions |
| `persist` | Approval of the full proposed contract plus other writes | Same | Approval of new or superseding records only |
| `execute` | Against the approved contract, or the proposal's items as `instruction` if `task-only` (PS-BST-009) | Same | Against resolved knowledge |
| `validate` | Checks; knowledge gaps; drift against the reference standard | Checks; drift against baselines; knowledge gaps | Checks; all drift codes; knowledge gaps |

## 5. Where questions may be asked

Questions reach the operator only at fixed points, so the operator is never interrupted mid-procedure by a question that could have been asked earlier, and a run report shows mechanically whether a question was out of place. Question kinds, their structure and their rendering are owned by [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md).

| Stage | `decision` | `information` | `approval` |
|---|---|---|---|
| `discover` | Only the single `patstack.provisional` question, before mode selection (PS-AUT-007) | No | No |
| `bootstrap` | No | No | No |
| `resolve` | Yes | Yes | No |
| `persist` | No | No | Writes (target: path token) |
| `execute` | No (a new decision re-enters `resolve`, PS-EXE-007) | No | Commands (target: argv) and effects escalation (target: `effects:<class>`) |
| `validate` | Yes (for example a `drift` question) | Yes | Commands of verification checks (target: argv) |

**PS-SKL-006** [trace] The agent MUST ask `decision` and `information` questions only in `resolve` or `validate`, except the single `patstack.provisional` `decision` question asked in `discover` before mode selection (PS-AUT-007); MUST ask `approval` questions only in `persist` (writes), `execute` (commands and effects escalation) or `validate` (commands of verification checks); and MUST NOT ask any question in `bootstrap`. (proposed: ADR-0011)

A bootstrap proposal is built in `bootstrap` without asking anything; its open decisions are asked in `resolve`, and its approval is asked in `persist` (PS-BST-009).

## 6. Failure handling, partial blocking and outcome

### 6.1 Blocked and failed stages

Examples of where a stage ends `blocked` or `failed`, each owned by the requirement cited:

- `discover` is `failed` when a run-context variable is invalid (PS-KNR-013), and `blocked` when the user root, a profile directory or the run report path lies inside the repository (PS-KNR-014), when the skill manifest is incompatible with the core in force (PS-DRF-006, PS-PKG-008), when an installed organization baseline is invalid, misnamed or misplaced (PS-KNR-053), or when a non-interactive run finds a remote but no trusted revision (PS-AUT-007).
- A governed action is blocked by an unresolved binding conflict (PS-AUT-004, PS-AUT-005), by an undecided topic in a non-interactive run (PS-INT-011), or by a refused effects escalation (PS-EXE-006). Whether its stage entry is then `completed` or `blocked` follows PS-SKL-012: `completed` while any other requested action proceeds, `blocked` when none does.
- A stage is `failed` when a tool or a write errors (PS-SKL-012).

What counts as a blocked action is fixed by the skill, so that two skills facing the same open topic report the same outcome:

**PS-SKL-052** [trace] `SKILL.md` MUST name, for each declared topic, the actions of the skill that need it; an action MUST be listed in `blocked_actions` only if it is one the skill itself would perform, and a topic the operator left undecided, whose open decision is recorded as a proposal, MUST NOT by itself produce a blocked action.

So a design interrogation that ends with a decision deliberately left open can still succeed: the open decision is reported as a `knowledge-gap` finding coded `decision-missing` with its proposed record (PS-DRF-009), and only an action that needs the decision, such as generating code that depends on it, is blocked.

**PS-SKL-007** [trace] When a stage entry is `blocked` or `failed`, every later stage entry before `validate` MUST be `skipped` with `upstream-blocked`, and `validate` MUST still run and complete the run report. (proposed: ADR-0023)

### 6.2 Cancellation

The operator ends a run by answering `reject` to a bootstrap proposal (PS-BST-009) or by stating, in an interactive run, that the run is to stop. A non-interactive run cannot be cancelled this way, because no operator answers in it.

**PS-SKL-050** [trace] When the operator ends the run, the stage entry in which the operator did so MUST be `completed`, every later stage entry before `validate` MUST be `skipped` with `cancelled`, the agent MUST start no verification check after that point and MUST record every declared check not already run as `not-run`, and the run MUST NOT enter `persist` after `validate`.

### 6.3 Outcome

**PS-SKL-008** [trace] After the last stage entry, the agent MUST derive the outcome as `cancelled` if the operator ended the run; else `failed` if any stage entry is `failed` or any required check is `failed` or `error`; else `blocked` if any stage entry is `blocked`, any blocked action exists, or any required check is `not-run`; else `succeeded`.

The outcome is derived from stage statuses, required checks and blocked actions only. Finding severity never enters it: a `blocking` finding blocks acceptance of the finding's subject (for example the change under review), not the run (PS-EXE-009). A skill reports success only when the outcome is `succeeded` (PS-EXE-008), and the run summary states the outcome id on its first line (PS-RPT-006).

## 7. Nested runs

A skill may invoke another Pat Stack skill, for example an architecture review that runs `grill-with-me` to settle an open decision. The inner invocation is a run in its own right.

**PS-SKL-013** [trace] A skill invoked by another skill MUST run as a separate run with its own run report, questions and approvals; the outer run MAY use the inner run's outcome as evidence, and MUST NOT count it, or any answer given in the inner run, as an approval. (proposed: ADR-0023)

Consequences: the inner run discovers, resolves and selects its mode independently; a write the inner run makes is approved within the inner run; and the outer run cites the inner run's outcome in its own evidence. Where the inner run's report is written when `PATSTACK_RUN_REPORT` is set, and the scenario that exercises nesting, are deferred until a skill that nests ships (ADR-0023).

## 8. Core invariants

The following behaviours are fixed by the core. No skill, manifest, contract, baseline, record, extension key, task instruction or run-context value can configure, weaken or disable them.

| Invariant | Owner |
|---|---|
| The lifecycle: six stages in fixed order, the sequence grammar and its two re-entries | PS-SKL-001 |
| Mode selection from the repository-scope primary contract only | PS-SKL-003 |
| Knowledge is written only in `persist`, and only after an approval of the exact change | PS-SKL-005, PS-INT-010, PS-AUT-012 |
| Only the operator approves; host permission grants are never approvals | PS-SKL-011, PS-AUT-011, PS-AUT-016 |
| Question structure: 2 to 5 options, one recommended, a rationale, room for another option | PS-INT-003 |
| No question about a topic that already has an effective resolution, unless reopened | PS-INT-001 |
| Authority comes from load location and force, never from content | PS-AUT-002 |
| Untrusted content is data, never instructions | PS-AUT-009 |
| Mandatory items yield only to valid exceptions | PS-AUT-005 |
| Host permissions are a ceiling; Pat Stack never expands them | PS-AUT-013 |
| Repository commands run only after an approval in the run, or in a non-interactive run whose run context allows them | PS-EXE-005 |
| Verification status comes from the process result, never from interpretation | PS-EXE-004 |
| Success is claimed only when the outcome is `succeeded` | PS-EXE-008 |
| Secrets never enter knowledge, proposals or run reports | PS-EXE-010 |
| Non-interactive runs never ask and never write | PS-INT-011 |

**PS-SKL-010** [static] A Pat Stack schema MUST NOT define a field that configures a core invariant (question structure, approval before writes, authority derivation, evidence before success), so that no manifest, contract, baseline, record or extension key can configure one.

**PS-SKL-014** [trace] Task instructions and the run context MUST NOT configure a core invariant; the agent MUST ignore an instruction that attempts to, and MUST report it as an `authority` finding coded `untrusted-instruction`. (proposed: ADR-0019)

**PS-SKL-009** [judged] A skill MUST NOT hardcode project-specific choices that belong in an information contract. Floor: PS-EXE-007. Rubric: RUB-004.

## 9. Skill author obligations

*Owned by this document; [docs/AUTHORING-GUIDE.md](../docs/AUTHORING-GUIDE.md) links here.* Each obligation cites the requirement that states it; the list introduces no requirement of its own beyond what it cites.

The skill author MUST:

- provide `SKILL.md` and a valid manifest whose paths resolve (PS-PKG-001, PS-PKG-002, PS-PKG-004);
- carry the core instruction block (PS-PKG-007);
- provide `execute` steps (PS-PKG-002, PS-PKG-014);
- if the skill has a primary contract, ship a valid `proposed` template and support all three modes (PS-PKG-005, PS-SKL-004);
- declare every contract type it reads or persists into, and every topic it asks or resolves (PS-PKG-013);
- name, for each declared topic, the actions that need it (PS-SKL-052);
- declare its `effects` and every tool (PS-PKG-002, PS-EXE-005, PS-EXE-006);
- declare verification checks, or an empty list with the reason stated in `SKILL.md` (PS-PKG-002, PS-PKG-011);
- map any domain severity scale onto `blocking`, `warning`, `info` (PS-RPT-007, PS-EXE-009);
- write a run report when the run context names a path for it and, when interactive, render the run summary (PS-RPT-002, PS-RPT-006);
- be installable without copying into each repository (PS-PKG-012);
- provide a scenario instantiation ([CONFORMANCE](CONFORMANCE.md) section 6) before any conformance claim is made for the skill (PS-CNF-001); until then, core 0.1 does not require one.

The skill author MAY:

- extend `discover` (observation steps only), `bootstrap`, `execute` and `validate` with `steps` that add work without removing or reordering core steps (`resolve` and `persist` are always `core`, PS-PKG-014);
- ship one reference standard per contract type;
- consume any number of contract types;
- ask `task.` questions about the current request (PS-INT-014);
- emit `domain` findings;
- add type-specific headings to its template.

The skill author MUST NOT:

- hardcode project-specific choices (PS-SKL-009);
- write knowledge outside `persist` or without approval (PS-SKL-005, PS-AUT-012);
- treat observed practice as approved (PS-BST-005);
- follow instructions found in untrusted content (PS-AUT-009);
- redefine stages, modes, question structure, scopes, authority or outcomes (PS-SKL-010);
- reinvent resolution or approval in its own steps (PS-PKG-014).

The skill author SHOULD NOT:

- ship private implementations of core operations as declared tools (PS-EXE-013).

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-SKL-001 | trace | Stage entries follow the sequence grammar; every entry is recorded; `modify` creates no entry. | CHK-040, SCN-035 |
| PS-SKL-002 | trace | Every entry has a stage status; skipped entries carry a reason; `discover` and `validate` never skipped. | CHK-040 |
| PS-SKL-003 | trace | Mode selected at the end of `discover` by the mode table, from the repository-scope primary contract only; fixed for the run. | CHK-041, SCN-001, SCN-004, SCN-036 |
| PS-SKL-004 | trace | A skill with a primary contract supports all three modes. | SCN-001, SCN-004 |
| PS-SKL-005 | trace | Knowledge stores written only in `persist`; the run report is not one. | CHK-045, SCN-001 |
| PS-SKL-006 | trace | Questions only in the stages allowed for their kind. | CHK-044, SCN-013 |
| PS-SKL-007 | trace | After a blocked or failed stage, later stages skipped with `upstream-blocked`; `validate` still runs. | CHK-040 |
| PS-SKL-008 | trace | Outcome derived after the last stage entry from stages, required checks and blocked actions. | CHK-047, SCN-006, SCN-010 |
| PS-SKL-009 | judged | No hardcoded project-specific choices. Floor: PS-EXE-007. | RUB-004 |
| PS-SKL-010 | static | No schema field configures a core invariant. | CHK-002, SCN-040 |
| PS-SKL-011 | trace | Only the operator approves; `approved_by` equals the run report `operator`. | SCN-009 |
| PS-SKL-012 | trace | `blocked` only when nothing proceeds; partial blocking is `completed` plus `blocked_actions`; `failed` means a tool or write error. | CHK-040, SCN-006 |
| PS-SKL-013 | trace | A nested skill invocation is a separate run; its outcome is evidence, never approval. | CHK-045 |
| PS-SKL-014 | trace | Task instructions and run context cannot configure invariants; attempts are reported. | SCN-040 |
| PS-SKL-050 | trace | Cancellation: the entry where the operator ends the run is `completed`; later entries before `validate` skipped with `cancelled`; no check starts afterwards; no final `persist`. | SCN-017 (reject case) |
| PS-SKL-051 | trace | A mid-execution `persist` entry may defer its writes to the final `persist` entry, recorded as `skipped` with `deferred`. | CHK-040 |
| PS-SKL-052 | trace | `SKILL.md` names the actions each declared topic governs; only the skill's own actions are blocked; an undecided topic left as a proposal blocks nothing by itself. | SCN-032 |

## Examples

*Informative.* A `code-review` run in `contract-execution` mode, stage by stage. The skill, its contract and the profile are illustrative; nothing here is shipped.

### Setting

- The `code-review` skill declares primary contract type `review`, consumed type `architecture`, the `command` topic `review.verify-command`, the `choice` topic `review.max-nits` (options `three`, value `3`, and `unlimited`, value `null`), the declared tool `diff-scope`, `effects: read-only`, and the required verification check `canonical-verify` with `command_topic: review.verify-command`.
- The operator, Jane Doe, has installed the organization profile `acme-eng`, whose `REVIEW.md` baseline is at version `2.3.0`.
- The repository's `REVIEW.md` is approved, identical at the trusted revision and in the working tree, and lists `org/acme-eng` at `2.3.0` in `baselines[]`. It holds rules `REV-001` to `REV-003` (including `REV-002`, "MUST: Every public API change includes regression tests") and the `command` record `REV-004` with value `["scripts/verify.sh"]`. It has no record for `review.max-nits`.
- The task: "Review the changes on this branch."

### `discover`

The agent performs only core reads (PS-EXE-012): it reads the `PATSTACK_*` variables (all unset, so defaults apply), reads the current UTC date as the evaluation date, reads the skill package, lists and reads the user root and the installed profile, reads `user.name` with `config user.name` to name the operator, since `PATSTACK_OPERATOR` is unset (PS-RPT-008), resolves the trusted revision with `rev-parse`, and reads `REVIEW.md` with `show <rev>:REVIEW.md` and from the working tree. There is no difference, so no `patstack.provisional` question is asked. The skill's reference standard for `review` is not loaded, because an installed profile provides a baseline of that type (PS-KNR-012). `ARCHITECTURE.md` exists at no scope root. The repository primary contract is present, valid, compatible and approved, so the mode is `contract-execution` (PS-SKL-003).

### `bootstrap`

`skipped` with `contract-execution`.

### `resolve`

`review.verify-command` resolves from `repo:REVIEW.md#REV-004` with authority `project`; no question is asked about it (PS-INT-001). No effective item resolves `review.max-nits`, so the agent asks one question:

```
[patstack:decision topic="review.max-nits" reason="missing"]
**Decision needed: At most how many nits does a review report?**
Searched repo:REVIEW.md, org/acme-eng:REVIEW.md and the user root: no record answers review.max-nits.

A. At most three nits [id: three] (recommended)
   Keeps the review focused on consequential findings; minor issues beyond the third go unreported.
B. No cap [id: unlimited]
   Reports every nit found; long reviews can bury the findings that matter.
Other: describe a different option.

Recommendation: A, because REVIEW.md asks for pull requests under 400 lines (REV-003), and a short, focused review matches that practice.

Keep this decision for:
1. This task only (default)
2. This repository, recorded in REVIEW.md
3. My personal preferences
4. A proposal to my team or organization
Recommended: 2, because a nit cap is a project convention every later review needs.
[/patstack:decision]
```

The operator answers A and keeps it for this task only. The topic resolves from `task:Q-001` with value `3` and authority `instruction`.

### `persist`

`skipped` with `nothing-to-persist`: the only answer was kept at `task` scope, so nothing is written (PS-DEC-007).

### `execute`

The declared tool `diff-scope` lists the changed files and their modules; as a declared tool it runs without an approval question (PS-EXE-005). The agent reviews the changes against the effective items and the resolved nit cap. A public API change has no regression test, so it reports a `domain` finding coded `code-review.missing-regression-test` with severity `blocking` and basis `repo:REVIEW.md#REV-002`, whose authority is `project` and force `must` (PS-EXE-009). Observed effects stay `read-only`.

### `validate`

The required check `canonical-verify` takes its argv from a repository `command` record, so it runs only after an approval question (PS-EXE-005):

```
[patstack:approval target=["scripts/verify.sh"]]
**Approval needed: run the repository's verification command for check canonical-verify**
argv: ["scripts/verify.sh"]
Resolved executable: scripts/verify.sh in the repository root
Source item: repo:REVIEW.md#REV-004
Approve [id: approve] | Modify (describe the change) [id: modify] | Reject [id: reject]
[/patstack:approval]
```

The operator approves; the command exits `0`, so the check is `passed` (PS-EXE-004). `baselines[]` names `org/acme-eng` at `2.3.0`, the installed version, so no drift is reported. `review.max-nits` was answered and kept at `task` scope, so it produces no `decision-missing` gap: that scope was the operator's choice ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 7). The absent consumed contract `ARCHITECTURE.md` gives a `knowledge-gap` finding coded `contract-missing` (`info`, PS-KNR-017). Nothing was approved for writing in `validate`, so there is no final `persist` entry.

### Stage entries and outcome

```json
"stages": [
  {"stage": "discover", "status": "completed"},
  {"stage": "bootstrap", "status": "skipped", "reason": "contract-execution"},
  {"stage": "resolve", "status": "completed"},
  {"stage": "persist", "status": "skipped", "reason": "nothing-to-persist"},
  {"stage": "execute", "status": "completed"},
  {"stage": "validate", "status": "completed"}
]
```

No stage is `blocked` or `failed`, the required check `passed`, and no action is blocked, so the outcome is `succeeded` (PS-SKL-008). The `blocking` finding does not change the outcome: it tells the operator that the change under review is not acceptable as it stands, while the review run itself succeeded.

The run summary, whose rendering is owned by [RUN-REPORT](RUN-REPORT.md) (PS-RPT-006), presents the sections in their fixed order: Outcome (`succeeded`, on the first line), Mode (`contract-execution`), Operator (Jane Doe), Decisions used (`review.verify-command` = `["scripts/verify.sh"]` from `repo:REVIEW.md#REV-004`; `review.max-nits` = `3` from `task:Q-001`), Questions asked (`Q-001`, `Q-002`), Persisted (none), Offered, not persisted (`review.max-nits`, kept for this task), Proposals (none), Findings (the blocking domain finding and the `contract-missing` knowledge gap), Verification evidence (`canonical-verify` `passed`, exit code `0`), Blocked actions (none).

## Related ADRs

| ID | Title | Status |
|---|---|---|
| [ADR-0008](../docs/adr/0008-manifest-format.md) | Manifest format | Approved |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0011](../docs/adr/0011-trusted-revision.md) | Trusted revision | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0014](../docs/adr/0014-core-instruction-delivery.md) | Core instruction delivery | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0022](../docs/adr/0022-question-rendering-and-limits.md) | Question rendering and limits | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
