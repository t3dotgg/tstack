---
patstack: decision-record/0.1
id: ADR-0015
kind: choice
status: proposed
origin: drafted
title: Versioning and compatibility
topic: patstack.versioning-and-compatibility
statement: >-
  The core and its schemas share one MAJOR.MINOR core version, carried in the
  schema tag of every standalone data document; a document of core version A.B
  is compatible with core C.D if and only if A equals C and B is at most D,
  except that while A is 0 compatibility requires B to equal D; the core in
  force is the version of
  the core instruction block the skill carries; skills and baselines use
  SemVer; and each schema's $id is urn:patstack:schema:<stem>:<core-version>.
question: >-
  How are core, schemas, documents and skills versioned, when is something
  compatible, and how are schemas identified?
options:
  - id: single-core-version
    label: One MAJOR.MINOR core version in every schema tag, exact minor during 0.x, URN schema ids
    summary: >-
      One number to compare everywhere; no compatibility is promised across
      0.x minors; schemas are identified by URNs that are never fetched.
  - id: per-schema-versions
    label: Separate versions per schema and per document kind
    summary: >-
      Each schema and document kind evolves on its own version with its own
      compatibility rule, at the cost of a compatibility matrix.
  - id: semver-ranges
    label: SemVer ranges in manifests
    summary: >-
      Skills declare the range of core versions they tolerate, familiar from
      package managers, at the cost of a range grammar and an ambiguous core in
      force.
  - id: separate-format-versions
    label: As the first option, but document formats carry a format version separate from the core version
    summary: >-
      A core release that does not change a format never invalidates
      documents, at the cost of a second version axis to check.
  - id: url-schema-ids
    label: As the first option, but schema ids under a domain or repository URL the maintainer controls
    summary: >-
      Schemas become resolvable by URL for editors and validators, once a
      stable domain or repository URL exists.
recommended: single-core-version
rationale: >-
  One number to check, and exactness during 0.x avoids promising compatibility
  before any has been demonstrated. Separate format versions are the answer if
  lockstep upgrades across skills on one machine prove painful, and URL
  schema ids become attractive once a stable domain exists.
---

# ADR-0015: Versioning and compatibility

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Five kinds of standalone data document exist: skill manifests, information contracts, baselines, standalone decision records (including ADR front matter) and run reports. Each needs to say which format it follows, so a reader knows which schema validates it and whether it can read it at all.
- A file is a Pat Stack document only if it carries a valid schema tag; any other file is content (PS-KNR-002, owned by [`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md)). Versions are strings constrained by pattern, never numbers (PS-GEN-010, owned by [`core/README.md`](../../core/README.md)).
- The core instruction block a skill carries pins the core it was built against ([ADR-0014](0014-core-instruction-delivery.md)). Several skills on one machine can carry different blocks, so versioning has to say what happens when a skill and a document disagree.
- Skills and baselines change on their own schedules: a skill's release says nothing about the reference standard it ships, and an organization updates one baseline without touching the others in its profile ([ADR-0013](0013-profile-distribution.md)).
- Schemas reference one another (`common.schema.json` holds every shared definition), so each schema needs an identifier that cross-file references can name. Validators can resolve such references from preloaded schemas without any network access.
- Document format changes reach existing documents through migration proposals ([ADR-0016](0016-contract-migrations.md)).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.17 recommends "Skill compatibility: Explicit meta-contract version declarations". Its manifest example (s.10) carries `schema_version: "1.0"` and `patstack.contract_version: "1.0"`, and its contract example (s.11) carries `schema_version` and `baseline_version`: three separate version fields, closer to option B or D than to option A. INTENT s.9 asks that every skill receive "the appropriate version of the core contract", and s.13 lists "Contract versions are compatible" as a static check. No earlier ADR decides versioning. This ADR also carries the open question of whether schema identifiers should live under a URL namespace instead of URNs (option E).

## Question

How are core, schemas, documents and skills versioned, when is something compatible, and how are schemas identified?

## Options

### Option A: One `MAJOR.MINOR` core version in every schema tag, exact minor during 0.x, URN schema ids (`single-core-version`)

The core documents and schemas are released together under one `MAJOR.MINOR` version, `0.1` for this release. Every standalone data document carries `patstack: <kind>/<core-version>`, for example `contract/0.1`. A document of core version `A.B` is compatible with core `C.D` if and only if `A = C` and `B <= D`, except that while `A = 0` the minors have to be equal. The core in force for a run is the version of the core instruction block the skill carries. An incompatible manifest blocks the run; an incompatible document is reported and excluded, or, for a repository primary contract, repaired through bootstrap with a migration proposal. Skills and baselines carry SemVer 2.0.0 versions of their own. Each schema's `$id` is `urn:patstack:schema:<stem>:<core-version>`, and cross-file references use the full URN.

- Consequences: one comparison decides compatibility everywhere; "skill X conforms to core Y" has a single meaning; schemas resolve by preloading, with no network; skill and baseline releases stay independent of the core.
- Risks: during 0.x every minor release makes every document of the previous minor incompatible. Upgrading one skill to a newer core minor makes repository contracts written for the older minor incompatible for that skill while other skills on the same machine still need the older minor, so skills on one machine have to move in lockstep. URNs are not dereferenceable, so tools have to preload all schemas.

### Option B: Separate versions per schema and per document kind (`per-schema-versions`)

Each schema, and each document kind it validates, has its own version and its own compatibility rule.

- Consequences: a change to the run report format never affects contracts; each format evolves at its own pace.
- Risks: many numbers and a compatibility matrix between core releases and each format; every document kind needs its own rule; a conformance claim has to name several versions.

### Option C: SemVer ranges in manifests (`semver-ranges`)

A skill manifest declares the range of core versions it tolerates, for example a minimum and a maximum.

- Consequences: a skill can run under several core versions without repackaging; the model is familiar from package managers.
- Risks: needs a range grammar and resolution rules; promises compatibility before any has been demonstrated, which during 0.x it cannot be; when a range admits several versions, which core is in force becomes ambiguous unless the carried block still decides it, in which case the range adds little.

### Option D: As option A, but document formats carry a format version separate from the core version (`separate-format-versions`)

Contracts, baselines and decision records carry a format version that changes only when their format changes; the core version still governs manifests, run reports and the core in force.

- Consequences: a core release that changes only prose or the run report never invalidates repository contracts; the lockstep pressure of option A largely disappears.
- Risks: two version axes to check; the schema tag would carry a format version, and the core has to publish which format versions each core version reads.

### Option E: As option A, but schema ids under a domain or repository URL the maintainer controls (`url-schema-ids`)

Identical to option A except for `$id`, which becomes a URL under a domain or repository location the maintainer controls.

- Consequences: editors and validators can locate schemas by URL; schemas become discoverable outside the repository.
- Risks: needs a stable domain or repository URL, which the project does not yet have; a validator configured to fetch by URL brings the network into checks that are supposed to be deterministic; moving the domain later changes every `$id`. This option concerns identifiers only and could be combined with option D.

## Other option

The maintainer may describe a different scheme, for example option A without the exact-minor rule during 0.x. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. There is one number to check, and requiring an exact minor during 0.x avoids promising compatibility before any has been demonstrated. The main cost is lockstep upgrades across the skills on one machine while the core is at 0.x. Option D is the answer if those lockstep upgrades prove painful in practice, and option E becomes attractive once a stable domain exists; both can be adopted later without changing the rest of option A.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/README.md` (area GEN) states the single core version and the schema tag; `core/SKILL-PACKAGE.md` (area PKG) owns the compatibility rule and the core in force; `core/KNOWLEDGE-RESOLUTION.md` (area KNR) recognizes documents by schema tag and handles incompatible ones; `core/GOVERNANCE-DRIFT.md` reports an incompatible manifest as drift; `schemas/README.md` lists the schema identifiers.
- Every schema's `$id`, every schema tag and every fixture use `0.1`; the conformance catalogue checks that they agree.
- Choosing option D adds a format version to the contract, baseline and decision-record tags. Choosing option E changes every `$id` and every cross-file reference. Choosing option B or C replaces the compatibility rule.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-GEN-006, PS-GEN-007
- PS-PKG-007, PS-PKG-008
- PS-KNR-002, PS-KNR-019
- PS-DRF-001, PS-DRF-002, PS-DRF-006
