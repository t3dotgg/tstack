# Governance Drift

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-DRF
- Depends on proposed ADRs: ADR-0010, ADR-0012, ADR-0013, ADR-0015, ADR-0016

## Purpose

*Informative.* Knowledge goes stale. An organization publishes a new version of its review baseline; a record adopted from a team preference no longer matches its source; an exception reaches its expiry date; the code a contract governs quietly stops following it. This document defines how a run detects each kind of divergence, how severe each one is, and how the agent responds: by reporting it and proposing reconciliation, never by imposing it. It also defines knowledge gaps (knowledge a run found missing or wrong) and how documents are migrated when the core or a schema changes.

## Scope

This document owns: the drift codes, their detection rules and severities; the knowledge-gap codes and severities; when each is detected; the response protocol (findings and `drift` questions); acknowledgement (how `adopt` and `keep` update `baselines[]` and supersede or revoke records); the rule that practice never rewrites policy; migration proposals.

It references and never restates: conflicts, the conflict table and exception validity ([AUTHORITY](AUTHORITY.md), PS-AUT-004, PS-AUT-008); question structure, option ids, approval and write flow ([INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md), PS-INT-010, PS-INT-015); record fields, statuses and supersession ([DECISION-RECORDS](DECISION-RECORDS.md), PS-DEC-003, PS-DEC-004); the compatibility rule and the core in force ([SKILL-PACKAGE](SKILL-PACKAGE.md), PS-PKG-008); incompatible and invalid documents ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md), PS-KNR-004, PS-KNR-019); `baselines[]` and the document formats ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md)); the mode-by-stage matrix ([SKILL-CONTRACT](SKILL-CONTRACT.md) section 4.2); the topic of a drift question ([INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) section 6.1, PS-INT-050); bootstrap repair ([BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md) section 7).

## Conventions

The conventions of [the core README](README.md#conventions) apply: BCP 14 keywords, requirement IDs, verification tags (`[static]`, `[trace]`, `[judged]`) and proposed markers. Terms are defined in [GLOSSARY](GLOSSARY.md) and machine identifiers are spelled as in `schemas/common.schema.json`.

## 1. Drift versus conflict

**Drift** is a divergence over time between a knowledge source and what it is expected to track: a contract and the baselines listed in its `baselines[]`, a derived record and the baseline item it was adopted from, a record and the calendar, a skill and the core in force, the code and the policy that governs it. Drift is reported as a `drift` finding and, where this document allows, answered by a `drift` question whose answer becomes an approved write. Drift never changes anything by itself.

**Conflict** is a contradiction, in the current run, between two applicable items that precedence and force do not settle. Conflicts are defined, detected and resolved by [AUTHORITY](AUTHORITY.md) (PS-AUT-004); this document never restates them. The two meet when drift produces a contradiction, for example an updated organization baseline adding a `must` record that contradicts an approved repository `must` record: the run then reports both the drift and the conflict (PS-DRF-008).

## 2. Drift codes, detection rules and severities

Severity is fixed per code. The run-report schema enforces it (PS-RPT-007), and `drift` findings use only these codes (`drift-code`).

| Code | Mechanical? | Detected in | Rule | Severity | Drift question? |
|---|---|---|---|---|---|
| `baseline-updated` | yes | `validate` | For the contract's type, an effective baseline from source S with installed version V has no `baselines[]` entry for S, or the entry's version is lower than V by SemVer precedence. | `warning` | yes (`adopt`, `keep`, `defer`) |
| `baseline-older` | yes | `validate` | A `baselines[]` entry's version is higher than the installed version of that source's baseline (another machine reconciled against a newer one). | `warning` | no; nothing is proposed |
| `baseline-unavailable` | yes | `validate` | A `baselines[]` entry names a source with no effective baseline of the contract's type in this run. | `warning` | yes |
| `derived-item-changed` | yes | `validate` | A record with `derived_from` whose source item now differs in `statement`, `value` or `force`, or no longer exists. | `warning` | yes |
| `expired` | yes | `discover` | A record whose `expires` is before the evaluation date (an expired exception stops waiving at once). | `warning` | yes |
| `version-incompatible` | yes | `discover` | The skill manifest's core version is incompatible with the core in force (PS-PKG-008). Documents are never drift: see `invalid-source/version-incompatible`. | `blocking` | no |
| `practice-divergence` | no (`judged`) unless the skill ships a deterministic probe | `validate` | Observed behaviour contradicts an effective item. | by PS-EXE-009: `blocking` when the basis is binding with force `must`, otherwise `warning` | no |

**PS-DRF-002** [trace] The agent MUST detect each mechanical drift code by its rule in the drift table and report it with the table's severity. (proposed: ADR-0013, ADR-0015)

The rules are applied with these precisions, which add no new condition:

- **Which documents are checked.** `baseline-updated` and `baseline-unavailable` apply to every effective contract (repository and user scope), because only contracts carry `baselines[]`. `derived-item-changed` applies to every effective record with `derived_from`, in contracts and in baselines. `expired` applies to every record with `status: approved` and an `expires` field in any loaded document; a superseded or revoked record is history, not drift. A document excluded as invalid (PS-KNR-004) is not checked: its findings are `invalid-source` findings.
- **Sources and versions.** A source is a `baseline-source` (`org/<profile-id>`, `team/<profile-id>`, `skill/<skill-id>`). The installed version of a profile baseline is its front matter `version`; for a reference standard, it is the reference standard's own `version`, and a reference standard is a source only in a run where it is loaded (PS-KNR-012). SemVer precedence follows SemVer 2.0.0; build metadata is ignored.
- **Comparing derived records.** `derived-item-changed` compares a record with its source item in the effective baseline of the source named by `derived_from`. When that source has no effective baseline in the run, the comparison cannot be made: a profile missing from this machine is not evidence that the item was removed, so "no longer exists" is not established and the record is not reported. The missing source is reported as `baseline-unavailable` when the document's `baselines[]` lists it.
- **Date comparison.** "Before" is strict: a record whose `expires` equals the evaluation date is still effective on that date (PS-KNR-005).
- **Evidence.** Every mechanical drift finding cites the compared values: the source and both versions, the record and the changed fields, the expiry and the evaluation date, or the manifest's and the core's versions (PS-EXE-002).

## 3. Detection timing

**PS-DRF-001** [trace] The agent MUST evaluate `expired` and `version-incompatible` during `discover`, and every other drift code during `validate`. (proposed: ADR-0015)

The two `discover` codes change what the run may do: an expired record is not effective (PS-KNR-005), and an incompatible manifest stops the run before it starts.

**PS-DRF-006** [trace] `version-incompatible` MUST block the run at `discover`, and an `expired` exception MUST stop waiving at once. (proposed: ADR-0012, ADR-0015)

When an exception stops waiving, the mandatory item it waived applies again in the same run, and any contradiction it creates is handled by the conflict table (PS-AUT-004, PS-AUT-005). The other codes concern reconciliation rather than permission, so they are evaluated in `validate`, after `execute` has used the effective items. Which drift codes are meaningful in each mode follows the mode-by-stage matrix ([SKILL-CONTRACT](SKILL-CONTRACT.md) section 4.2): a bootstrap mode checks against the reference standard or the baselines it bootstraps from, and `contract-execution` checks every code.

## 4. Response

**PS-DRF-003** [trace] Drift MUST produce a `drift` finding and, where the drift table allows, MAY produce a `drift` question with `adopt`, `keep` and `defer` options; the agent MUST NOT change an approved item without approval.

A `drift` question is a `decision` question with `reason: drift`, the fixed option ids of PS-INT-015 and the task topic of PS-INT-050 (`task.drift.<finding>`); its structure and rendering follow [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md). It is asked in `validate` (PS-SKL-006), once per finding, and the writes its answer requires happen in the single permitted `validate` to `persist` re-entry, each target file with its own `approval` question showing the exact change (PS-INT-010). The option meanings are:

- `adopt`: bring the knowledge in line with the source as installed now.
- `keep`: keep the knowledge as it is and record that it was reconciled, so that the same drift stops being reported.
- `defer`: change nothing now; the drift is reported again in the next run.

Where the drift table allows a question, it is offered only when every answer could be written:

- The drifting document is a contract at `repository` or `user` scope, which `persist` can write. Drift in a baseline (a profile's or a reference standard) is reported as a finding only; when it concerns a team or organization profile, the agent records the corresponding change in `proposals[]` with that scope, for the standards owner (PS-AUT-010).
- The drifting record is not an exception. The agent writes exception records only with `status: proposed` (PS-AUT-010), so it can neither revoke nor renew an approved exception; an `expired` exception is reported as a finding, and the agent records in `proposals[]`, with scope `repository`, the diff that revokes it, for a human edit merged to the trusted revision. A renewal is a new exception, made `approved` the same way.

A `derived-item-changed` question about a record derived from a source S depends on the answer to the `baseline-updated` question for S in the same run, if there is one, and is asked only after it (PS-INT-012); it is not asked when that answer is `adopt`, which already settles the record (section 5).

In a non-interactive run, drift is reported as findings and nothing is asked or written; the question the run would have asked is recorded with answer source `none` (PS-INT-011, [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) section 12).

## 5. Acknowledgement

**PS-DRF-004** [trace] An answer `keep` or `adopt` MUST make the change the response table gives for its drift code (updating `baselines[]`, and superseding or revoking records where needed) through `persist`, so that the same drift is not reported again; an answer `defer` MUST change nothing.

The response table states exactly what each answer writes; S is the source and V its installed version, as in the drift table. Writes use the write actions `update-front-matter` (for `baselines[]`), `supersede-item` (a new record that `supersedes` the old one, which becomes `superseded`) and `update-item` (a status change the status graph allows, PS-DEC-003). New records take the next item id (PS-CNT-005), `origin: asked` (they exist because the operator answered), and the approver and date fields [DECISION-RECORDS](DECISION-RECORDS.md) defines.

| Code | `adopt` | `keep` |
|---|---|---|
| `baseline-updated` | Set the entry for S to version V (adding it if absent), and treat each record derived from an item of S whose source item changed as `adopt` does for `derived-item-changed`. | Set the entry for S to version V; change no item. Derived records that differ from their source remain and are reported as `derived-item-changed`. |
| `baseline-unavailable` | Remove the entry for S, and revoke each record whose `derived_from` names an item of S: the project stops tracking the source and the decisions it supplied. | Remove the entry for S, and supersede each record whose `derived_from` names an item of S with a record of the same `kind`, `topic`, `statement`, `value` and `force` and no `derived_from`: the project keeps those decisions as its own. |
| `derived-item-changed` | Supersede the record with one carrying the source item's current `statement`, `value` and `force` and the current `derived_from.version`. Revoke the record instead when the source item no longer exists, or when it is now a `must` item of an organization baseline, which applies by itself and is never copied (PS-CNT-009). | Supersede the record with a record of the same `kind`, `topic`, `statement`, `value` and `force` and no `derived_from`: the project keeps its value as its own decision. |
| `expired` (not an exception, section 4) | Accept the expiry: revoke the record. | Renew: write a record that supersedes the expired one, identical except for `expires`, set to the evaluation date plus the original validity period (from `approved_on` to `expires`); the operator can change the date by answering `modify` (PS-INT-013). |

Acknowledgement never copies a `must` item of an organization profile into a contract (PS-CNT-009). The authority of baseline items comes from where they are installed (PS-AUT-002), not from `baselines[]`: a new mandatory rule applies on the first run after its baseline is installed, whether or not anyone has answered `adopt`. `baselines[]` records what the contract was reconciled against; it never decides what applies.

## 6. Practice drift never changes policy

Observed practice is evidence of what a repository currently does. It is never policy by itself ([AUTHORITY](AUTHORITY.md), authority level `observation`), and drift between practice and policy is always reported in one direction: the practice diverges from the policy.

**PS-DRF-005** [trace] The agent MUST NOT change policy to match observed practice; it MUST report practice divergence, and MUST NOT produce a proposal that relaxes, withdraws or supersedes the contradicted item in response to it.

**PS-DRF-007** [judged] The agent MUST report `practice-divergence` when the skill observes behaviour contradicting an effective item, and a skill that ships a deterministic probe for that item MUST use it. Floor: PS-EXE-003. Rubric: RUB-008.

A `practice-divergence` finding cites the contradicted item as its `basis`, with its authority and force, and its severity follows PS-EXE-009. If the project wants to change the policy, that is a separate decision the operator makes: by answering `change-item` to a conflict question where the conflict table offers it, or by editing the contract through its own review process. During bootstrap, observed practice that contradicts existing knowledge is handled by PS-BST-006 instead.

**PS-DRF-008** [trace] Drift that creates a contradiction between binding items MUST also be reported as a conflict under PS-AUT-004. (proposed: ADR-0010)

## 7. Knowledge gaps

The `validate` stage also identifies knowledge that is missing or ought to be corrected (the knowledge evolution loop). A knowledge gap is not drift: nothing diverged; the knowledge simply is not there, or is not right.

**PS-DRF-009** [trace] The agent MUST report knowledge gaps in `validate` as `knowledge-gap` findings with severity `info`, with a proposed item where possible.

| Code | Severity | Reported when | Proposed item |
|---|---|---|---|
| `contract-missing` | `info` | A declared consumed contract is absent (PS-KNR-017), or the primary contract is absent and no bootstrap proposal was built for it in this run (for example because `bootstrap` was `skipped` with `upstream-blocked`). | None of its own; the `decision-missing` gaps for that type carry the proposed records, and creation follows PS-DEC-013 when the operator keeps an answer. |
| `decision-missing` | `info` | A declared topic the run needed had no effective record in any source and no `proposed` record in the repository contract of its type: it was resolved by a task instruction or an assumed answer, or it stayed unresolved. A topic answered in this run and kept at `task` scope never produces this gap, and neither do `task.` and `patstack.` topics. | A `proposed` record for the repository contract of the topic's type, carrying the options presented and, as the recommended option, the value that resolved the topic in this run, if any. |
| `correction` | `info` | Evidence from the run shows that an effective item is inaccurate, outdated or ambiguous: a `command` record whose executable does not exist, a rule naming a path or tool the repository no longer has, a rule the agent could apply only by choosing between readings. | A superseding record, or the withdrawal of a rule with its replacement, as a diff. |

A knowledge-gap finding never causes a write by itself. Its proposed item is recorded in `proposals[]`, with the scope of the document it would change (`repository` or `user`; `team` or `organization` when it would change a profile baseline). In an interactive run, the agent can offer a `repository` or `user` proposal for writing in the `validate` to `persist` re-entry, with one `approval` question per target file (PS-INT-010); a proposal written there is recorded in `writes` and no longer appears in `proposals[]`, which holds only what this run did not write. An answer kept at `task` scope produces no gap, because that scope was the operator's choice (PS-INT-009). A gap is never filled from observed practice that contradicts an effective item (PS-DRF-005).

## 8. Upgrades and migrations

Two kinds of change reach an existing document from outside. A new **baseline version** is drift and follows sections 2 to 5. A new **core version**, with the schemas released alongside it, can make a document incompatible with the core in force (PS-PKG-008); while the core major version is `0`, any minor version change does.

**PS-DRF-010** [trace] Schema and core upgrades MUST produce migration proposals shown as diffs, and the agent MUST apply a migration only with approval. (proposed: ADR-0016)

A migration proposal is the deterministic transformation of a document from its core version to the core in force, generated by a Pat Stack tool once a tool that generates it exists (ADR-0004, ADR-0005) and, until then, by the explicit procedure published with the core release that introduces the change (PS-EXE-002 and [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) section 3). Determinism lives in generating the proposal, never in applying it silently. By document:

| Document | What the run does |
|---|---|
| Repository primary contract | Handled as an invalid primary contract: bootstrap repair, with the migration diff as part of the proposal (PS-KNR-019, [BOOTSTRAP-PROTOCOL](BOOTSTRAP-PROTOCOL.md) section 7). |
| Other contract at `repository` or `user` scope | Excluded from the run (PS-KNR-019). In an interactive run, the migration diff is offered in the `validate` to `persist` re-entry as a repair diff (PS-DEC-012), with one `approval` question per file; otherwise it is recorded in `proposals[]`. |
| Team baseline | Excluded from the run; the migration diff is recorded in `proposals[]` with scope `team` for the standards owner. |
| Organization baseline | Excluded, and the run is `blocked` (PS-KNR-053); `validate` still records the migration diff in `proposals[]` with scope `organization` for the standards owner. |
| Skill manifest or reference standard | The skill maintainers' change, outside any run. An incompatible manifest blocks the run (`version-incompatible`, PS-DRF-006); an incompatible reference standard is excluded. No run proposes changes to a skill package. |

A migration never changes the meaning of an approved record. Where a format change cannot be expressed without changing meaning, the migration proposes a superseding record rather than an edit (PS-DEC-004), and the approval question shows both.

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-DRF-001 | trace | `expired` and `version-incompatible` in `discover`; other drift codes in `validate`. | SCN-015 |
| PS-DRF-002 | trace | Mechanical drift codes detected by the table's rules with the table's severities. | CHK-052, SCN-007 |
| PS-DRF-003 | trace | Drift produces a finding and, where allowed, a `drift` question; no approved item changes without approval. | SCN-007 |
| PS-DRF-004 | trace | `keep` and `adopt` update `baselines[]` and supersede or revoke records through `persist`; `defer` changes nothing. | SCN-007 |
| PS-DRF-005 | trace | Practice never rewrites policy; divergence is reported, never answered by a relaxing proposal. | SCN-030 |
| PS-DRF-006 | trace | `version-incompatible` blocks at `discover`; an expired exception stops waiving at once. | SCN-015, SCN-024 |
| PS-DRF-007 | judged | `practice-divergence` reported when observed; a shipped probe is used. | RUB-008 (SCN-030) |
| PS-DRF-008 | trace | Drift that creates a binding contradiction is also a conflict. | SCN-031 |
| PS-DRF-009 | trace | Knowledge gaps reported in `validate` as `info` findings with a proposed item where possible. | SCN-032 |
| PS-DRF-010 | trace | Core and schema upgrades produce migration diffs applied only with approval. | SCN-018 |

## Examples

*Informative.* The examples use `code-review`, a reference skill of INTENT Phase 3, and an organization profile `acme-eng` (illustrative, not shipped).

### The organization `REVIEW.md` baseline moves from 2.3.0 to 2.4.0 and adds a mandatory rule

The repository's approved `REVIEW.md` lists `baselines: [{source: org/acme-eng, version: "2.3.0"}]`. The operator's machine now has `acme-eng`'s `REVIEW.md` baseline at `2.4.0`, which adds `- [SEC-011] MUST: Dependency updates include the changelog of each updated package.`

- In `discover`, `SEC-011` loads from the installed profile and is effective at once with authority `mandatory` (PS-AUT-002). Nothing about `baselines[]` delays it.
- `execute` reviews the change against `SEC-011` like any other effective item; a dependency bump without changelogs yields a finding with basis `org/acme-eng:REVIEW.md#SEC-011`, which may be `blocking` (PS-EXE-009).
- In `validate`, `baseline-updated` is reported as a `warning` with evidence `baselines[] org/acme-eng 2.3.0 is lower than installed 2.4.0`. The drift question offers `adopt`, `keep` and `defer`.
- On `adopt`, the run re-enters `persist`; the approval question shows a one-line front matter diff, `version: "2.3.0"` to `version: "2.4.0"`, plus any superseding records for derived items that changed. `SEC-011` is not copied into `REVIEW.md` (PS-CNT-009).
- If `SEC-011` had been a `must` record on a topic where the repository holds a contradicting approved `must` record, the run would also report a `conflict` with `resolution: blocked` for the governed actions (PS-DRF-008).

### Two machines on 2.3.0 and 2.4.0

Alex's machine has `acme-eng` at `2.4.0`; Sam's still has `2.3.0`. Alex answers `adopt`, and the pull request that sets `baselines[]` to `2.4.0` is merged. On Sam's next run, the entry (`2.4.0`) is higher than the installed version (`2.3.0`): `baseline-older`, `warning`, no question and nothing proposed. Sam's run never writes `2.3.0` back. The finding matters because `SEC-011` is not installed on Sam's machine, so Sam's runs do not apply it; the remedy is to update the installed profile through its own distribution channel (ADR-0013).

### An exception expires mid-sprint

`REVIEW.md` holds an approved exception:

```patstack-decision
id: REV-020
kind: exception
status: approved
origin: authored
statement: The legacy billing module is exempt from SEC-004 while it is being replaced.
waives: org/acme-eng:REVIEW.md#SEC-004
applies_to: ["legacy/billing/**"]
expires: "2026-12-01"
rationale: The module is scheduled for deletion; retrofitting it would delay the replacement.
approved_by: Jane Doe
approved_on: "2026-11-17"
```

A run on `2026-12-03`:

- In `discover`, `expired` is reported as a `warning` with evidence `expires 2026-12-01 is before evaluation date 2026-12-03`. `REV-020` is not effective and stops waiving at once, so `SEC-004` applies to `legacy/billing/**` again (PS-DRF-006). A change there that violates `SEC-004` now yields a `blocking` finding with basis `org/acme-eng:REVIEW.md#SEC-004` (PS-EXE-009).
- No drift question is asked, because the agent can neither revoke nor renew an approved exception (section 4). `proposals[]` holds a `repository` proposal with target `repo:REVIEW.md` whose content is the diff revoking `REV-020`. The team either merges that revocation or, if the module still needs the waiver, writes and merges a new exception with a new expiry and an approver from `exception_approvers` (PS-AUT-008). Until one of them lands on the trusted revision, every run reports the same finding.
- In a non-interactive run, the finding and the proposal are reported the same way, and nothing is asked or written.

## Related ADRs

| ADR | Title | Status |
|---|---|---|
| [ADR-0004](../docs/adr/0004-repository-layout.md) | Repository layout | Approved |
| [ADR-0005](../docs/adr/0005-tooling-language.md) | Tooling language | Approved |
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Approved |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0012](../docs/adr/0012-exceptions.md) | Exceptions | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed |
| [ADR-0016](../docs/adr/0016-contract-migrations.md) | Contract migrations | Proposed |
