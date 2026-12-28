# Pat Stack

**A framework for agentic engineering skills.**

Pat Stack is a methodology and tooling framework for building reusable, self-bootstrapping AI skills that separate execution from information. It combines a standardized skill lifecycle, version-controlled knowledge contracts, replaceable engineering standards, explicit human collaboration and deterministic tooling, so that agentic engineering becomes consistent, contextual and progressively self-improving.

Policy lives with the work. Procedure lives with the worker.

Pat Stack's product is the framework, not a catalogue of skills. Its core defines how every skill behaves: how it finds what a project has already decided, when it may ask a human, how an answer becomes durable knowledge, and how a run proves what it did. Skills are the framework's consumers and its proof of correctness. The framework is meant to stay valuable even if every engineering standard it first ships with is replaced.

Pat Stack is independent of any agent vendor and of any one organization. Agent hosts such as Claude Code and Codex are execution environments reached through adapters, not architectural dependencies.

The principles behind the framework are in [MANIFESTO.md](MANIFESTO.md).

## Status

Pat Stack is at an early stage, and nothing here is ready to use as a runtime.

- **Core 0.1 is a draft.** Apart from the document representation, the skill manifest format and the handling of invalid organization baselines, decided by [ADR-0006](docs/adr/0006-contract-representation.md), [ADR-0008](docs/adr/0008-manifest-format.md) and [ADR-0025](docs/adr/0025-invalid-organization-baselines.md), its normative text is a proposal. Each requirement that depends on an open design choice ends with a marker naming the proposed architecture decision record (ADR) that would settle it, for example `(proposed: ADR-0009)`.
- **Only eight ADRs record decisions:** [ADR-0001](docs/adr/0001-licence.md) (licence), [ADR-0002](docs/adr/0002-quarantine-tstack-prior-art.md) (quarantine of the forked tstack skills), [ADR-0003](docs/adr/0003-specification-only-foundation.md) (a specification-only foundation), [ADR-0004](docs/adr/0004-repository-layout.md) (a repository layout that grows with its content), [ADR-0005](docs/adr/0005-tooling-language.md) (TypeScript tooling, built before the reference skills), [ADR-0006](docs/adr/0006-contract-representation.md) (Markdown contracts where plain bullets are guidance and labelled ones are rules), [ADR-0008](docs/adr/0008-manifest-format.md) (skill manifests in `patstack.yaml`) and [ADR-0025](docs/adr/0025-invalid-organization-baselines.md) (an invalid organization baseline blocks the run). ADR-0007 and ADR-0009 to ADR-0024 are proposals waiting for the maintainer.
- **What works now:** `patstack validate` checks skill manifests, contracts, baselines and decision records against the specification. [tools/README.md](tools/README.md) shows how to run it (Node 26 or later) and what it does not check.
- **What does not exist yet:** checks of run reports and of a skill package as a whole, some document checks, discovery, the resolver, the drift detector, an installer and the behavioural harness. The specification-only phase ([ADR-0003](docs/adr/0003-specification-only-foundation.md)) is over, and the shared runtime, Phase 2 of [INTENT](docs/INTENT.md), has begun.
- **No skill can claim conformance to core 0.1**: no behavioural harness exists and the validator is partial ([CONFORMANCE section 11](core/CONFORMANCE.md#11-what-this-phase-does-not-ship-and-its-consequence)). The `skills/` directory is accordingly empty.

[docs/INTENT.md](docs/INTENT.md) records the author's intent: it explains where the design came from, and it is not a set of decisions.

## The model on one screen

### Participants

| Participant | Role in a run |
|---|---|
| Operator | The human who invoked the run. Sets objectives, answers questions, grants approvals and remains accountable. The only participant who can approve anything. |
| Agent | The AI system executing the skill. Interprets the task, discovers knowledge, proposes alternatives and orchestrates the work. Never approves. |
| Deterministic tool | Conventional software that performs a well-defined operation (validate a schema, run tests, compare versions) and reports a reproducible result. |

Standards owners, the people or bodies who control a team or organization standards profile, change their profiles through their own process, never through a run. Exact definitions are in the [glossary](core/GLOSSARY.md#participants).

### Six stages

Every run of every skill passes through the same lifecycle ([SKILL-CONTRACT section 3](core/SKILL-CONTRACT.md#3-lifecycle)):

| Stage | In one line |
|---|---|
| `discover` | Load the knowledge that applies: the skill's own package, the operator's preferences and installed standards profiles, the repository's information contracts. |
| `bootstrap` | When the repository has no approved contract for the skill, build a proposed one; write nothing. |
| `resolve` | Settle every decision the task needs from existing knowledge, and ask the operator only about the gaps and conflicts. |
| `persist` | Write the knowledge the operator chose to keep, each change shown and approved first. |
| `execute` | Do the skill's actual work against the resolved knowledge. |
| `validate` | Verify the result with tool evidence, and report drift and knowledge gaps. |

### Three operating modes

The mode is selected once per run from what discovery found in the repository ([SKILL-CONTRACT section 4](core/SKILL-CONTRACT.md#4-operating-modes), PS-SKL-003):

- `raw-bootstrap`: no approved repository contract and no standards profile for it; the skill proposes one from its template and general recommendations.
- `policy-bootstrap`: no approved repository contract, but a team or organization profile provides a baseline; the proposal is built against that baseline.
- `contract-execution`: an approved repository contract exists (or the skill has none to bootstrap); the skill executes against it without unnecessary questions.

### Scope, authority and trust are separate axes

Three questions that are easy to blur, kept apart on purpose:

| Axis | Question it answers | Values | Decided by |
|---|---|---|---|
| Scope | Where does a decision apply, and where is it stored? | `task`, `repository`, `user`, `team`, `organization` | The operator, when choosing how long to keep an answer ([DECISION-RECORDS](core/DECISION-RECORDS.md) owns the stores; [INTERACTION-PROTOCOL](core/INTERACTION-PROTOCOL.md) owns the offer) |
| Authority | How binding is an item? | `mandatory`, `project`, `instruction`, `preference`, `recommendation`, `observation` | Where the item was loaded from and its force, never what the document claims (PS-AUT-002) |
| Trust | How far is a source location believed? | `trusted`, `provisional`, `untrusted` | The location of the source, including whether a repository change has reached the trusted revision (PS-AUT-006) |

The mapping from source and force to authority is one table, owned by [AUTHORITY, Authority by source](core/AUTHORITY.md#4-authority-by-source). It is deliberately not copied here. Read it there, together with the conflict table beside it, because almost every governance behaviour of the core follows from those two tables.

## Reading order

1. [GLOSSARY](core/GLOSSARY.md): one name per concept, every machine identifier.
2. [SKILL-CONTRACT](core/SKILL-CONTRACT.md): the lifecycle, modes, outcomes and what every skill owes.
3. [INTERACTION-PROTOCOL](core/INTERACTION-PROTOCOL.md): how questions, answers and approvals work.
4. [AUTHORITY](core/AUTHORITY.md): who and what may decide, trust, conflicts and the threat model.
5. The rest of the core: [core/README.md](core/README.md) for how requirements are written, identified and cited and for the data conventions, then the other documents in the order of its [document map](core/README.md#document-map).

If you want to build a skill, read the [authoring guide](docs/AUTHORING-GUIDE.md) after the skill contract. If you are here to make decisions, start with the [open questions](docs/adr/README.md#open-questions-for-the-maintainer).

## Repository map

The tree as it exists today:

```
README.md                  this file
MANIFESTO.md               principles and identity
LICENSE                    MIT, dual copyright notice (ADR-0001)
core/                      the normative core, version 0.1 (draft)
  README.md                conventions, data conventions, document map
  GLOSSARY.md              definitions and identifier spellings
  SKILL-CONTRACT.md        ... and the other core documents, one per requirement area
  CORE-INSTRUCTIONS.md     the agent-facing core instruction block skills carry
schemas/                   JSON Schemas (draft 2020-12), released with the core
  README.md
  *.schema.json            common, skill-manifest, contract, baseline, decision-record, run-report
  fixtures/                valid and invalid examples, contexts, EXPECTATIONS.json
skills/                    reserved for conforming skill packages; empty in core 0.1
  README.md
tools/                     the document validator, `patstack validate` (TypeScript)
  README.md                how to run it, and what it does not check
.github/workflows/         runs the checks of tools/ on every pull request
docs/
  INTENT.md                the author's intent (background, not decisions)
  AUTHORING-GUIDE.md       building a skill from the specifications
  adr/                     architecture decision records and the decision process
  reports/                 research reports used as inputs
  research_notes/          research notes used as inputs
reference/
  tstack/                  quarantined prior art, untouched (ADR-0002)
```

Directories such as `adapters/`, `standards/`, `conformance/` and `examples/` do not exist yet. The layout, current and future, is decided by [ADR-0004](docs/adr/0004-repository-layout.md): each directory is added by the phase that needs it.

## How decisions are made

Pat Stack records its own design decisions with the same structure it asks skills to use: each ADR's front matter is a decision record, and each ADR presents at least two viable options, a recommendation with its rationale, and room for an option the maintainer describes. Agents draft ADRs as proposals; only the human maintainer approves one. The index, the open questions and the full process are in [docs/adr/README.md](docs/adr/README.md).

## Prior art

This repository was forked from [t3dotgg/tstack](https://github.com/t3dotgg/tstack). Its ten skills are kept, unmodified, under [`reference/tstack/`](reference/tstack/README.md) as non-conforming prior art ([ADR-0002](docs/adr/0002-quarantine-tstack-prior-art.md)). They are excluded from conformance runs and from knowledge discovery (PS-PKG-010), and nothing in Pat Stack depends on them. Porting one means rewriting it against the Skill Contract under `skills/`, never editing it in place.

## Contributing

Changes arrive on a feature branch through a pull request; nothing is pushed directly to `main`. Merging a pull request is how the maintainer takes in its content. It does not approve a proposed ADR the pull request contains: an ADR changes status only through the process in [docs/adr/README.md](docs/adr/README.md#process).

When you change the specifications:

- Write in Canadian English, without em dashes, en dashes or emoji.
- Never restate a rule another document owns: cite its requirement ID, for example "per PS-AUT-004", or link its section ([core/README.md, Citations and ownership](core/README.md#citations-and-ownership)).
- Never renumber or reuse a requirement ID; number new requirements from `050` in the area of the document that owns them.
- Mark every requirement that depends on a proposed ADR, and never describe a proposal as approved.
- Propose a new design choice as an ADR from [the template](docs/adr/0000-template.md) rather than settling it in prose.
- Run `cd tools && pnpm verify` before opening a pull request; GitHub Actions runs it again on every pull request. It checks every fixture except the run reports; verify those as [CONFORMANCE section 3.5](core/CONFORMANCE.md#35-verifying-fixtures) describes.
- Do not edit anything under `reference/tstack/`.

## Licence

Pat Stack is distributed under the MIT licence with a dual copyright notice: Patrick Chouinard for Pat Stack, and Theo Browne for the material under `reference/tstack/` derived from tstack ([ADR-0001](docs/adr/0001-licence.md)). See [LICENSE](LICENSE).
