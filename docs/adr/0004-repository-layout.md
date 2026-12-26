---
patstack: decision-record/0.1
id: ADR-0004
kind: choice
status: approved
origin: asked
title: Repository layout
topic: patstack.repository-layout
statement: >-
  The repository contains only the directories the current phase fills (core/,
  schemas/ with fixtures and contexts, docs/adr/, docs/AUTHORING-GUIDE.md, a
  reserved skills/ and the quarantined reference/tstack/); tools/, adapters/,
  standards/, conformance/, examples/ and CHANGELOG.md are added by the phase
  that needs them.
question: What is the repository's physical layout now and later?
options:
  - id: minimal-now
    label: Minimal now, future directories added by the phase that needs them
    summary: >-
      Only directories with content exist; the full future tree is documented
      here, and each later phase adds its own part.
  - id: intent-tree-now
    label: The INTENT s.9 tree created now with placeholders
    summary: >-
      Create every directory INTENT proposes immediately, with placeholder
      files where nothing exists yet.
  - id: monorepo-packages
    label: Monorepo with one package per component
    summary: >-
      Organize the repository as workspace packages (core, schemas, tools,
      adapters, skills), each with its own manifest and release.
recommended: minimal-now
rationale: >-
  No empty scaffolding and no premature tools/ directory: every directory that
  exists has content a reader can use, and the future tree is still written
  down in one place.
selected: minimal-now
value: minimal-now
approved_by: Patrick Chouinard
approved_on: "2026-12-25"
---

# ADR-0004: Repository layout

## Status

Approved on 2026-12-25 by Patrick Chouinard. Proposed on 2026-12-03 as an agent's draft; the maintainer answered its question, so the record carries `origin: asked` ([process](README.md#process)). Not superseded.

## Context

- [`docs/INTENT.md`](../INTENT.md) s.9 proposes a tree with `core/` (six documents), `schemas/` (`skill.schema.json`, `contract.schema.json`, `decision.schema.json`), `skills/` (five skills, each with `manifest.yaml`), `standards/default/`, `tools/`, `adapters/`, `examples/`, `tests/` and three documents under `docs/`. INTENT presents it as a recommendation; the physical layout was not agreed.
- [ADR-0003](0003-specification-only-foundation.md) (approved) rules out committed tooling in this phase, so `tools/` would be empty.
- [ADR-0002](0002-quarantine-tstack-prior-art.md) (approved) places prior art under `reference/tstack/` and reserves `skills/`.
- The skill package layout is normative and lives in [`core/SKILL-PACKAGE.md`](../../core/SKILL-PACKAGE.md), because static checks depend on it. This ADR covers only the repository around the packages.
- Other proposals change names that appear in INTENT's tree: the manifest is `patstack.yaml` ([ADR-0008](0008-manifest-format.md)); profiles are installed under the user root, never loaded from a repository ([ADR-0009](0009-knowledge-locations-and-discovery.md), [ADR-0013](0013-profile-distribution.md)).

Existing answers searched: INTENT s.9 (the tree above) and s.16 ("a proposed repository layout" as a deliverable). INTENT s.16 also says "do not introduce unnecessary infrastructure". No earlier ADR decides the layout.

### Proposed tree (option A)

Exists after this phase:

```
README.md                  entry point
MANIFESTO.md               identity and principles
LICENSE                    MIT, dual notice (ADR-0001)
core/                      normative core documents (README, GLOSSARY, SKILL-CONTRACT,
                           SKILL-PACKAGE, INFORMATION-CONTRACTS, DECISION-RECORDS,
                           KNOWLEDGE-RESOLUTION, AUTHORITY, INTERACTION-PROTOCOL,
                           BOOTSTRAP-PROTOCOL, EXECUTION-PRINCIPLES, GOVERNANCE-DRIFT,
                           RUN-REPORT, CONFORMANCE, CORE-INSTRUCTIONS)
schemas/                   README, common, skill-manifest, contract, baseline,
                           decision-record and run-report schemas
schemas/fixtures/          valid/, invalid/, context/ and EXPECTATIONS.json
skills/README.md           reservation notice; no skills in this phase
docs/INTENT.md             author's intent, not decisions
docs/AUTHORING-GUIDE.md    how to build a skill from the specifications
docs/adr/                  this directory
docs/reports/              research inputs (informative)
docs/research_notes/       research inputs (informative)
reference/tstack/          quarantined prior art (ADR-0002)
```

Added later, each by the phase that needs it:

| Path | Purpose | Added when |
|---|---|---|
| `skills/<skill-id>/` | Conforming skill packages, starting with `code-review`, `grill-with-me` and `architecture` | The reference-skill phase |
| `tools/` | Validators, resolver, drift detector, packager and conformance harness, in the language of [ADR-0005](0005-tooling-language.md) | The first phase that commits tooling |
| `conformance/` | Executable scenario fixtures and harness inputs for the scenario catalogue of `core/CONFORMANCE.md` | With the harness ([ADR-0018](0018-behavioural-evaluation.md)) |
| `adapters/` | Per-host packaging ([ADR-0017](0017-agent-adapters.md)) | When the first adapter is built |
| `standards/` | Example profiles published for operators to install out of band; never a knowledge source for this repository | When a profile is first published |
| `examples/` | Illustrative workspaces (greenfield, brownfield, enterprise) | With the reference skills |
| `CHANGELOG.md` | Release history | At the first tagged release |

Option A diverges from INTENT s.9 in five places: profiles are never loaded from a repository, so `standards/` holds only publishable examples; skill manifests are `patstack.yaml`, not `manifest.yaml`; `core/` holds fifteen documents instead of six, because authority, information contracts, decision records, the run report, conformance, the glossary and the core instruction block each have their own owner; `schemas/` holds six schemas named after the kinds they validate (`skill-manifest`, `decision-record` and so on) instead of `skill`, `contract` and `decision`, plus fixtures; and `tests/` becomes `conformance/`, with `docs/skill-authoring.md` replaced by `docs/AUTHORING-GUIDE.md`. Option B is the one that follows INTENT's tree.

## Question

What is the repository's physical layout now and later?

## Options

### Option A: Minimal now, future directories added by the phase that needs them (`minimal-now`)

Only directories with content exist. The full proposed tree, current and future, is written down in this ADR, and `README.md` shows only the tree that exists.

- Consequences: every directory a reader opens has content; there are no placeholder files to keep consistent; each later phase extends the tree with an ADR or a change to this one.
- Risks: a contributor looking for `tools/` or `adapters/` finds nothing and has to read this ADR to learn where they will go; the tree changes shape at each phase.

### Option B: The INTENT s.9 tree created now with placeholders (`intent-tree-now`)

Every directory INTENT proposes is created immediately, with a placeholder `README.md` where nothing exists yet.

- Consequences: the intended shape is visible on day one and matches INTENT.
- Risks: empty scaffolding implies capabilities that do not exist; `tools/` would sit empty under [ADR-0003](0003-specification-only-foundation.md); `standards/default/` inside the repository suggests profiles can be loaded from a repository, which the proposed authority model forbids; placeholders drift from the specifications they describe.

### Option C: Monorepo with one package per component (`monorepo-packages`)

The repository becomes a workspace of packages (core, schemas, tools, adapters, skills), each with its own manifest and release.

- Consequences: independent release cadences per component; a familiar structure for tool-heavy projects.
- Risks: workspace tooling and per-package manifests for a phase that ships no code; release mechanics before the versioning model is decided ([ADR-0015](0015-versioning-and-compatibility.md)).

## Other option

The maintainer may describe a different layout, for example a different home for the core documents or for future profiles. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It creates no empty scaffolding and no premature `tools/`, while the future tree is still specified in one place. Option B is the right answer if matching INTENT's tree literally matters more than avoiding placeholders; option C becomes worth revisiting only once several components ship code with different release cadences.

## Decision

Decided by Patrick Chouinard on 2026-12-25, as recommended: option A (`minimal-now`), including the five divergences from INTENT s.9 listed under [Proposed tree](#proposed-tree-option-a).

## Consequences

- `README.md` (section "Repository map") shows the tree that exists and links this ADR.
- Later phases add `skills/<skill-id>/`, `tools/`, `conformance/`, `adapters/`, `standards/`, `examples/` and `CHANGELOG.md` when they have content for them. Adding one of these needs no further ADR.
- An approved ADR is never edited in meaning ([process](README.md#superseding-and-revoking)), so a layout that departs from this one is decided by a new ADR, not by a change to this one.
- No requirement area changes: the skill package layout is owned by `core/SKILL-PACKAGE.md`, and nothing normative depends on the repository's own layout.

## Dependent requirements

None. This ADR is approved, and no requirement carried a proposed marker naming it.
