---
patstack: decision-record/0.1
id: ADR-0009
kind: choice
status: proposed
origin: drafted
title: Knowledge locations and discovery
topic: patstack.knowledge-locations-and-discovery
statement: >-
  Each scope stores its knowledge in a file named after the contract type at a
  fixed scope root (repository root, user root, installed team and organization
  profile directories, skill package); discovery reads the declared contract
  types at every root plus every installed organization baseline; the user root
  is any operator-owned directory outside the repository, with version control
  optional.
question: >-
  Where does each scope's knowledge live, where does discovery look, and must
  the user root be version-controlled?
options:
  - id: uniform-scope-roots
    label: Uniform <CONTRACT>.md at fixed scope roots, version control optional for the user root
    summary: >-
      Topic to file is a pure function; no configuration file; no precedence
      between locations within a scope.
  - id: root-then-docs
    label: Repository root then docs/, user preferences in one preferences.yaml
    summary: >-
      Familiar documentation locations, with personal preferences in one
      structured file.
  - id: patstack-directory
    label: A .patstack/ directory per scope
    summary: >-
      Namespaced storage that never collides with other tools, hidden from
      casual readers.
  - id: configurable-search-list
    label: A configurable search list
    summary: >-
      Each installation or repository lists where discovery looks.
  - id: uniform-scope-roots-vcs-user-root
    label: As the first option, but the user root must be a version-control working copy
    summary: >-
      Adds history and review to personal preferences, at the cost of setup
      friction for every operator.
recommended: uniform-scope-roots
rationale: >-
  Topic to file is a pure function, there is no configuration file and no
  precedence between locations; nested and monorepo contracts are deferred.
  Requiring version control for the user root adds history at the cost of
  setup friction for every operator.
---

# ADR-0009: Knowledge locations and discovery

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Knowledge exists at five scopes: `task`, `repository`, `user`, `team` and `organization`, plus reference standards shipped in skill packages. Only `task` lives in no file.
- Discovery has to be deterministic (PS-KNR-007) and must never let a repository decide what counts as policy for it (PS-KNR-010): a repository that could point discovery at its own files could forge team or organization policy.
- Every location a tool reads has to be a core read that needs no approval ([`core/EXECUTION-PRINCIPLES.md`](../../core/EXECUTION-PRINCIPLES.md), PS-EXE-012), so the set of locations has to be closed and known in advance.
- The user root holds personal preferences and installed profiles. Its variable and default are defined once in the run-context table of [`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md) (PS-KNR-013, [ADR-0019](0019-run-context-and-unattended-runs.md)); this ADR decides what lives there and whether it must be version-controlled.
- Contract filenames may coincide with files vendor tools read ([ADR-0021](0021-shared-vendor-filenames.md)).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.17 recommends "Explicit, documented search paths" for contract discovery and "Approved, scoped and version-controlled" decision persistence. INTENT s.9 places `standards/default/` inside the framework repository and s.11 places `REVIEW.md` at the repository root. No earlier ADR decides locations. This ADR carries the open question of whether the user root has to be version-controlled.

## Question

Where does each scope's knowledge live, where does discovery look, and must the user root be version-controlled?

## Options

### Option A: Uniform `<CONTRACT>.md` at fixed scope roots, version control optional for the user root (`uniform-scope-roots`)

A record for topic `tech-stack.database` lives in `TECH-STACK.md` at the root of the scope it belongs to: the repository root, the user root, an installed profile directory under `profiles/organization/<profile-id>/` or `profiles/team/<profile-id>/` in the user root, or `references/` in a skill package. Discovery reads every scope root for each contract type the manifest declares, plus every installed organization baseline of any contract type. The user root is any operator-owned directory outside the repository; it may or may not be a version-control working copy. The table of stores is owned by [`core/DECISION-RECORDS.md`](../../core/DECISION-RECORDS.md) and the discovery order by [`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md).

- Consequences: the file for a topic is computed from the topic alone; no configuration file exists to be forged or misconfigured; no precedence is needed between locations inside one scope; the profile directory (organization or team) is the operator's designation of a profile's scope.
- Risks: one contract per type per repository, so nested contracts (per package in a monorepo) are deferred; contract files sit at the repository root, where they may crowd other files; a user root without version control has no history of personal preferences.

### Option B: Repository root then `docs/`, user preferences in one `preferences.yaml` (`root-then-docs`)

Discovery looks at the repository root, then `docs/`; personal preferences are a single YAML file.

- Consequences: contracts can live with other documentation.
- Risks: two repository locations need a precedence rule and a duplicate rule; personal preferences use a second format with its own schema; topic to file is no longer a pure function.

### Option C: A `.patstack/` directory per scope (`patstack-directory`)

Each scope keeps Pat Stack documents in a `.patstack/` directory.

- Consequences: no collision with vendor filenames; Pat Stack data is clearly namespaced.
- Risks: policy hidden in a dot-directory contradicts "policy lives with the work"; vendor tools that would otherwise read `REVIEW.md` lose it; a repository-level directory invites repository configuration, which the authority model avoids.

### Option D: A configurable search list (`configurable-search-list`)

An installation or repository configuration lists the locations discovery reads.

- Consequences: maximal flexibility, including nested and monorepo layouts.
- Risks: a configuration file becomes a target; a repository-supplied list could point discovery at content the repository controls; results differ by machine, so resolution is harder to reproduce.

### Option E: As option A, but the user root must be a version-control working copy (`uniform-scope-roots-vcs-user-root`)

Identical to option A, except that discovery requires the user root to be a version-control working copy, reading literally INTENT s.17's recommendation that decision persistence be "Approved, scoped and version-controlled".

- Consequences: personal preferences gain history, review and the cross-revision immutability check that applies to version-controlled roots.
- Risks: every operator must initialize and maintain a repository for personal preferences before the first run; failure to do so blocks or degrades every run; little protection is gained, because the operator controls that repository anyway.

## Other option

The maintainer may describe a different arrangement, for example option A with nested contracts resolved by directory. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. Topic to file becomes a pure function, no configuration file exists, and no precedence between locations is needed; nested and monorepo contracts are deferred rather than designed prematurely. On the version-control question, option A makes it optional: option E adds history and review to personal preferences, but at the cost of setup friction for every operator and with little security gain, since the operator controls the user root either way.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/DECISION-RECORDS.md` (area DEC) owns the table of stores and the creation of a missing contract in minimal form; `core/KNOWLEDGE-RESOLUTION.md` (area KNR) owns the discovery order and context containment; `core/INFORMATION-CONTRACTS.md` (area CNT) owns filenames and reserved contract types; `core/SKILL-CONTRACT.md` (area SKL) selects the mode from the repository-scope primary contract; `core/SKILL-PACKAGE.md` (area PKG) keeps packages installable outside the repository.
- The cross-revision immutability check in `core/CONFORMANCE.md` applies only to version-controlled roots; under option E it would apply to every user root.
- `core/AUTHORITY.md` (area AUT) assigns trust and authority by these locations, and `core/EXECUTION-PRINCIPLES.md` (area EXE) limits core reads and unapproved commands to them; those requirements carry this ADR's proposed marker and are listed below.
- Which installed profiles apply to which repository is a separate question ([ADR-0024](0024-profile-applicability.md)).

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-SKL-003
- PS-PKG-012
- PS-CNT-002, PS-CNT-010, PS-CNT-050
- PS-DEC-006, PS-DEC-013
- PS-KNR-001, PS-KNR-010, PS-KNR-013, PS-KNR-014, PS-KNR-017, PS-KNR-050, PS-KNR-053
- PS-AUT-002, PS-AUT-006
- PS-EXE-005, PS-EXE-012
