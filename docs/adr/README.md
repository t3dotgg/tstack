# Architecture decision records

This directory records the decisions that shape Pat Stack, and the proposals still waiting for one. Each ADR is a Markdown file whose front matter is a decision record in the format of [`core/DECISION-RECORDS.md`](../../core/DECISION-RECORDS.md), so the framework's own decisions use the same structure it asks skills to use. Each ADR also follows the interaction protocol ([`core/INTERACTION-PROTOCOL.md`](../../core/INTERACTION-PROTOCOL.md)): it searches existing answers first, presents at least two viable options, recommends one with a rationale, and leaves room for an option the maintainer describes.

Only ADR-0001 to ADR-0006, ADR-0008 and ADR-0025 are decisions. Every other ADR is a proposal, and core 0.1 as a whole is still a draft: of its normative text, only what ADR-0006 decides about document representation, ADR-0008 about the skill manifest and ADR-0025 about invalid organization baselines has been decided. A requirement that depends in any part on a proposed ADR ends with a proposed marker naming those ADRs ([`core/README.md`](../../core/README.md), PS-GEN-003); the marker shows which decision would change the requirement, not whether the requirement is a proposal. The core stays at version `0.x` while any ADR it depends on is proposed.

To start a new ADR, copy [the template](0000-template.md).

## Index

| ID | Title | Status | Topic | Date |
|---|---|---|---|---|
| [ADR-0001](0001-licence.md) | Licence | Approved | `patstack.licence` | 2026-12-03 |
| [ADR-0002](0002-quarantine-tstack-prior-art.md) | Quarantine of tstack prior art | Approved | `patstack.quarantine-tstack-prior-art` | 2026-12-03 |
| [ADR-0003](0003-specification-only-foundation.md) | Specification-only foundation | Approved | `patstack.specification-only-foundation` | 2026-12-03 |
| [ADR-0004](0004-repository-layout.md) | Repository layout | Approved | `patstack.repository-layout` | 2026-12-25 |
| [ADR-0005](0005-tooling-language.md) | Tooling language | Approved | `patstack.tooling-language` | 2026-12-25 |
| [ADR-0006](0006-contract-representation.md) | Contract representation | Approved | `patstack.contract-representation` | 2026-12-25 |
| [ADR-0007](0007-decision-record-placement.md) | Decision record placement | Proposed | `patstack.decision-record-placement` | 2026-12-03 |
| [ADR-0008](0008-manifest-format.md) | Manifest format | Approved | `patstack.manifest-format` | 2026-12-25 |
| [ADR-0009](0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed | `patstack.knowledge-locations-and-discovery` | 2026-12-03 |
| [ADR-0010](0010-authority-and-precedence.md) | Authority and precedence | Proposed | `patstack.authority-and-precedence` | 2026-12-03 |
| [ADR-0011](0011-trusted-revision.md) | Trusted revision | Proposed | `patstack.trusted-revision` | 2026-12-03 |
| [ADR-0012](0012-exceptions.md) | Exceptions | Proposed | `patstack.exceptions` | 2026-12-03 |
| [ADR-0013](0013-profile-distribution.md) | Profile distribution | Proposed | `patstack.profile-distribution` | 2026-12-03 |
| [ADR-0014](0014-core-instruction-delivery.md) | Core instruction delivery | Proposed | `patstack.core-instruction-delivery` | 2026-12-03 |
| [ADR-0015](0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed | `patstack.versioning-and-compatibility` | 2026-12-03 |
| [ADR-0016](0016-contract-migrations.md) | Contract migrations | Proposed | `patstack.contract-migrations` | 2026-12-03 |
| [ADR-0017](0017-agent-adapters.md) | Agent adapters | Proposed | `patstack.agent-adapters` | 2026-12-03 |
| [ADR-0018](0018-behavioural-evaluation.md) | Behavioural evaluation | Proposed | `patstack.behavioural-evaluation` | 2026-12-03 |
| [ADR-0019](0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed | `patstack.run-context-and-unattended-runs` | 2026-12-03 |
| [ADR-0020](0020-host-memory-files.md) | Host memory files | Proposed | `patstack.host-memory-files` | 2026-12-03 |
| [ADR-0021](0021-shared-vendor-filenames.md) | Shared vendor filenames | Proposed | `patstack.shared-vendor-filenames` | 2026-12-03 |
| [ADR-0022](0022-question-rendering-and-limits.md) | Question rendering and limits | Proposed | `patstack.question-rendering-and-limits` | 2026-12-03 |
| [ADR-0023](0023-run-report-as-evidence.md) | Run report as evidence | Proposed | `patstack.run-report-as-evidence` | 2026-12-03 |
| [ADR-0024](0024-profile-applicability.md) | Profile applicability | Proposed | `patstack.profile-applicability` | 2026-12-03 |
| [ADR-0025](0025-invalid-organization-baselines.md) | Invalid organization baselines | Approved | `patstack.invalid-organization-baselines` | 2026-12-25 |

The date is the date of the current status: the proposal date for a proposed ADR, the approval date for an approved one.

## Open questions for the maintainer

Question numbers are never reused, so gaps are questions already [answered](#answered-questions). Every open question of the foundation is carried by an ADR; none exists only in conversation or in an uncommitted document. These are the ones where the maintainer's own circumstances or preferences decide the answer.

| # | Question | Options | Recommended | ADR |
|---|---|---|---|---|
| Q1 | Where does a task instruction rank, and should a repository `should` item bind? | A third, below approved repository decisions, with explicit deviations and force-aware conflicts; B outside the hierarchy (INTENT s.6 as written); C directly below `mandatory`; E as A, but repository `should` and `may` items only advise, like an organization's | A | [ADR-0010](0010-authority-and-precedence.md) |
| Q2 | How strict is the trusted revision? | A unattended runs read only the trusted revision, interactive runs ask once per run whether to use working-tree edits of Pat Stack documents; B working tree always trusted; C trusted revision only, always; D trusted revision only when unattended, working tree silently trusted when interactive | A: CI behaves like a reviewer that never reads a pull request's own `REVIEW.md`, and locally the operator makes one explicit, recorded choice | [ADR-0011](0011-trusted-revision.md) |
| Q3 | Where do exceptions to organization mandates live? | A repository contract, valid only from the trusted revision, made `approved` only by a merged human edit, approver named by the organization (an accountability label; branch protection is the real control); B organization profile only; C signed records; D organization registry referenced by id from the repository | A, or D if the organizations involved want every waiver held centrally | [ADR-0012](0012-exceptions.md) |
| Q4 | Where do repository decision records sit? | A fenced blocks in the contract body; B front matter array; C one file per record | A; revisit if a contract passes roughly 50 records | [ADR-0007](0007-decision-record-placement.md) |
| Q6 | Does the maintainer work for several organizations on one machine, and which profiles apply where? | A every installed profile applies to every run; B selection through the run context; C a per-repository selection file in the user root | A if no; C if yes | [ADR-0024](0024-profile-applicability.md) |
| Q7 | One core version for everything, or separate document-format versions, and which schema namespace? | A one `MAJOR.MINOR` core version, exact minor in 0.x, `urn:patstack:schema:<stem>:<core-version>`; D separate format versions; E a domain or repository URL the maintainer controls for `$id` | A now; D if lockstep upgrades bite; E when a domain exists | [ADR-0015](0015-versioning-and-compatibility.md) |
| Q8 | Do repository `AGENTS.md` and `CLAUDE.md` carry any authority? | A no, observation only, importable through bootstrap (hosts still inject them); B yes, as `project`; C user-level ones as `preference` | A | [ADR-0020](0020-host-memory-files.md) |
| Q9 | Must the user root (personal preferences) be a version-control working copy? | A optional; E required | A | [ADR-0009](0009-knowledge-locations-and-discovery.md) |

### Answered questions

| # | Question | Answer | ADR |
|---|---|---|---|
| Q5 | Which tooling language for the next phase? | TypeScript on Node LTS | [ADR-0005](0005-tooling-language.md) |
| Q10 | Does reference-skill work wait for a validator and resolver? | Yes: the shared runtime of INTENT Phase 2 comes before the reference skills of Phase 3 | [ADR-0005](0005-tooling-language.md) |

## Process

### Drafting

Agents draft ADRs with `status: proposed` and `origin: drafted`, using [the template](0000-template.md). A draft carries two to five options, at least two of them genuinely viable, exactly one recommended option, a rationale, and an explicit invitation for the maintainer to describe another option. It lists, under `## Dependent requirements`, every requirement whose proposed marker names it. An agent never writes `approved`, `decided` or `agreed` about a proposed ADR, and never presents its recommendation as the outcome.

### Deciding

An ADR moves to `approved` (or `rejected`) only by a decision of the human maintainer. To decide a drafted ADR, the maintainer, or an agent acting on the maintainer's explicit answer, edits it in one change:

1. Sets `status` to `approved` or `rejected`, and `origin` to `asked`, because the maintainer has now answered the ADR's question.
2. For an approval, adds `selected` (an option id, or `other` with the maintainer's text in `other`), `value`, `approved_by` and `approved_on`; rewrites `statement` to the decided option if it differs from the recommendation.
3. Fills `## Decision` and updates `## Status` with the label, date and approver.
4. Removes the ADR from every proposed marker in the core, moves the former `## Dependent requirements` list into `## Consequences` as the requirements this decision settles, and sets `## Dependent requirements` to "None". If the selected option differs from the recommended one, the same change, or a follow-up pull request linked from `## Decision`, revises the dependent requirements.

A rejection declines the ADR without choosing an option, so its question stays open. The same change records the rejection (`status: rejected`, the reason in `## Status` and `## Decision`) and adds a new proposed ADR that carries the question; the proposed markers that named the rejected ADR are moved to the new one, and the rejected ADR's `## Dependent requirements` becomes "None". A maintainer who wants a different answer, rather than no answer yet, approves the ADR with `selected: other` instead.

The change is merged through a pull request like any other.

### Recording a decision the maintainer stated

An agent may record as `approved` a decision the maintainer stated directly, with `origin: authored` and a citation of the statement (when, where and what) in `## Context`. Such a record is ratified by the maintainer merging the pull request that introduces it. ADR-0001 to ADR-0003 were recorded this way.

### Superseding and revoking

An approved ADR is never edited in meaning (PS-DEC-004). A change of decision is a new ADR that lists the old one in `supersedes`; the old ADR's `status` becomes `superseded` with `superseded_by` naming the new one, and both bodies link to each other. A decision withdrawn without replacement becomes `revoked`, with the reason in `## Status`. For ADRs, `supersedes` and `superseded_by` name ADR ids in this directory, because each ADR is its own document.

### Statuses

ADR status labels map one to one onto the record statuses of [`core/DECISION-RECORDS.md`](../../core/DECISION-RECORDS.md): Proposed (`proposed`), Approved (`approved`), Rejected (`rejected`), Superseded (`superseded`), Revoked (`revoked`). No other label is used.

### Numbering and topics

ADRs are numbered in order of creation; a number is never reused, including for a rejected ADR. Each ADR's topic is `patstack.` followed by its file's kebab title; the `patstack.` prefix is reserved for the core and its ADRs. The front matter and body rules for ADRs are PS-GEN-012, checked by CHK-064 ([`core/CONFORMANCE.md`](../../core/CONFORMANCE.md)), which also checks that this index matches the files.

## Deliberately not ADRs

The following are editorial conventions of the documents themselves, changeable before core 1.0 without an ADR: the requirement-ID scheme, the verification tags, the glossary as the single source of definitions, Canadian English, BCP 14 usage, and the fixture layout. Design choices that affect how skills behave or how documents are read are ADRs, even where they could pass as conventions: question rendering and limits ([ADR-0022](0022-question-rendering-and-limits.md)), the YAML subset ([ADR-0006](0006-contract-representation.md)), the run report ([ADR-0023](0023-run-report-as-evidence.md)) and the schema `$id` scheme ([ADR-0015](0015-versioning-and-compatibility.md)).

Delivering the foundation through a feature branch and a pull request is a process choice stated in [`README.md`](../../README.md), not an ADR.
