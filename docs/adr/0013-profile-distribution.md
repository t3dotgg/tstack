---
patstack: decision-record/0.1
id: ADR-0013
kind: choice
status: proposed
origin: drafted
title: Profile distribution
topic: patstack.profile-distribution
statement: >-
  Team and organization profiles reach a machine only by the operator
  installing profile directories out of band under profiles/organization/ or
  profiles/team/ in the user root; Pat Stack never fetches them, their trust
  comes from that operator-controlled location outside the repository, and
  each baseline in a profile carries its own version.
question: How do team and organization profiles reach a machine, and why are they trusted?
options:
  - id: operator-installed
    label: The operator installs profile directories out of band
    summary: >-
      Any distribution channel (git clone, package manager, file sync) places
      the profile under the user root; Pat Stack reads that location and never
      touches the network.
  - id: fetch-pinned-git
    label: Pat Stack fetches from a declared git URL and ref with a pinned digest
    summary: >-
      The core downloads and verifies profiles itself, so installation is
      uniform and integrity is checked, at the cost of network, credentials and
      cache semantics in the core.
  - id: vendored-in-repository
    label: Profiles vendored into each repository
    summary: >-
      Each repository carries a copy of its organization's profile; simple to
      distribute, but whoever can change the repository can change the
      mandates that bind it.
recommended: operator-installed
rationale: >-
  No network, credentials or cache semantics enter the core, and trust comes
  from a location the operator controls outside the repository. Versioning
  each baseline separately keeps drift scoped to the contract type that
  changed. Vendoring profiles into repositories is not recommended because
  repository writers could then edit the mandatory policy that binds them.
---

# ADR-0013: Profile distribution

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Standards profiles carry the strongest policy in the system. Under the proposed hierarchy ([ADR-0010](0010-authority-and-precedence.md)), a `must` item of an organization baseline is `mandatory` and yields only to a valid exception ([ADR-0012](0012-exceptions.md)); team items are capped at `preference`.
- An item's authority is derived from where it was loaded and its force, never from anything the document says about itself (PS-AUT-002, owned by [`core/AUTHORITY.md`](../../core/AUTHORITY.md)). Baseline front matter has no `scope` or `status` field ([`core/INFORMATION-CONTRACTS.md`](../../core/INFORMATION-CONTRACTS.md), section "Baselines"): the profile directory the operator installs it under is what makes it organization or team policy. How a profile reaches that directory is therefore the whole trust question.
- [ADR-0009](0009-knowledge-locations-and-discovery.md) proposes the locations: `<user root>/profiles/organization/<profile-id>/` and `<user root>/profiles/team/<profile-id>/`. The user root and every profile directory lie outside the repository root (PS-KNR-014), and a repository can never cause a profile to load (PS-KNR-010).
- Discovery reads every installed organization baseline, whatever its contract type, and team baselines of the contract types a skill declares ([`core/KNOWLEDGE-RESOLUTION.md`](../../core/KNOWLEDGE-RESOLUTION.md), section "Discovery order and locations"; PS-KNR-001, PS-KNR-016). When any profile provides a baseline for a type, the skill's reference standard for that type is not loaded (PS-KNR-012).
- Drift against baselines is computed per baseline source and version: a repository contract records in `baselines[]` the version of each baseline it was last reconciled against, and [`core/GOVERNANCE-DRIFT.md`](../../core/GOVERNANCE-DRIFT.md) owns the codes `baseline-updated`, `baseline-older` and `baseline-unavailable`. That model only works if each baseline carries a version of its own.
- Every read the core performs without approval belongs to a closed list (PS-EXE-012, owned by [`core/EXECUTION-PRINCIPLES.md`](../../core/EXECUTION-PRINCIPLES.md)); a network fetch is not on it.
- The proposed threat model (`core/AUTHORITY.md`, section "Threat model") does not protect against an operator who controls the machine; it protects against repository content and unreviewed changes acquiring authority.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.17 recommends "Baseline distribution: Replaceable, versioned standards profiles" without saying how they travel. INTENT s.3 assigns baseline standards to standards owners; s.6 ("Standards distributed with skills") lets organizations replace the reference standards a skill ships "without rewriting the underlying execution methodology"; s.9 places a `standards/default/` directory in the framework repository and a future `tools/install`; s.11 asks to "load authoritative policies from trusted, approved sources" and to "not allow a repository document to override mandatory organizational constraints"; s.14 lists "Introduce replaceable standards profiles" in phase 5. [ADR-0009](0009-knowledge-locations-and-discovery.md) decides where profiles sit, not how they arrive; [ADR-0024](0024-profile-applicability.md) decides which installed profiles apply to which repository. No earlier ADR decides distribution.

## Question

How do team and organization profiles reach a machine, and why are they trusted?

## Options

### Option A: The operator installs profile directories out of band (`operator-installed`)

A profile is a directory of baselines, one Markdown file per contract type, named after its profile id. The operator, or whatever manages the operator's machine, places it under `profiles/organization/` or `profiles/team/` in the user root by any means: a git clone of the organization's standards repository, a package manager, a configuration-management sync, or a plain copy. Pat Stack reads the directory and never fetches, updates or writes it; changes to profile content go through the standards owner's own process, and a skill only produces proposals for them (PS-AUT-010). Every baseline names its profile in `profile` and carries its own SemVer `version`, independent of the other baselines in the same profile (PS-CNT-008).

- Consequences: the core has no network access, credentials, caches, mirrors or offline mode to specify; any distribution channel an organization already uses works unchanged; an upgrade is the replacement of one baseline file, reported as drift for that contract type only; trust rests on a location the operator controls, which is exactly what the threat model can defend.
- Risks: Pat Stack verifies no integrity. A tampered or stale profile on one machine is indistinguishable from a legitimate one, so organizations have to secure their own channel. Two machines can hold different versions of the same baseline (reported as `baseline-older` on the machine that is behind). An operator can remove a profile and with it every mandate it carries; the threat model accepts this, since it does not defend against the operator.

### Option B: Pat Stack fetches from a declared git URL and ref with a pinned digest (`fetch-pinned-git`)

A list of profile sources, each a git URL, a ref and a content digest, tells the core what to download. The core fetches, verifies the digest, caches the result and loads it.

- Consequences: installation is uniform across machines; content integrity is checked against the pin; every machine with the same list resolves the same content.
- Risks: network access, credentials for private repositories, cache invalidation and offline behaviour all become core concerns, and a network fetch would have to join the closed list of core reads. The list of sources is a configuration file and therefore a target: if a repository could supply or influence it, the repository would choose its own policy, which PS-KNR-010 forbids. A pinned digest moves the question to whoever sets the pin, without answering it. This is more machinery than core 0.x needs.

### Option C: Profiles vendored into each repository (`vendored-in-repository`)

Each repository carries a copy of its organization's profile, for example in a standards directory, and discovery loads it from there.

- Consequences: nothing to install on each machine; every contributor sees the mandates that apply.
- Risks: anyone who can change the repository can change the mandatory policy that binds it; at best mandates become as strong as the repository's own review, and a pull request that edits the copy changes the rules it is reviewed against unless the trusted revision catches it ([ADR-0011](0011-trusted-revision.md)). Thousands of copies diverge from the organization's source. It contradicts PS-KNR-010 and the containment of profiles outside the repository (PS-KNR-014).

## Other option

The maintainer may describe a different mechanism, for example option A with an optional digest file beside each profile that the core checks when present. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It keeps network access, credentials and caches out of the core, and grounds trust in a location the operator controls outside every repository, which is the boundary the threat model can defend. Versioning each baseline separately keeps drift scoped to the contract type that actually changed. Option B remains available later without changing the core: a future installer tool could fetch and verify profiles and then write the same directories that option A reads. Option C is not recommended, because repository writers could edit the mandates that bind them.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/KNOWLEDGE-RESOLUTION.md` (area KNR) reads installed profiles in its discovery order, loads every organization baseline, and drops the reference standard when a profile provides a baseline for its type; `core/AUTHORITY.md` (area AUT) assigns `trusted` to installed profiles and derives authority from the profile directory; `core/INFORMATION-CONTRACTS.md` (area CNT) gives each baseline its `profile` and `version`; `core/DECISION-RECORDS.md` lists team and organization stores as installed out of band; `core/BOOTSTRAP-PROTOCOL.md` (area BST) records effective baselines by source and version; `core/GOVERNANCE-DRIFT.md` (area DRF) detects baseline drift per baseline.
- The conformance catalogue checks that every baseline in one profile directory names that directory as its `profile`.
- Choosing option B adds a fetch step, a cache location and a network read to the core and its run context. Choosing option C adds a repository row to the authority-by-source table and withdraws the rule that a repository can never cause a profile to load.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-CNT-008, PS-CNT-050
- PS-KNR-001, PS-KNR-010, PS-KNR-012, PS-KNR-016, PS-KNR-053
- PS-AUT-002, PS-AUT-006, PS-AUT-008, PS-AUT-010, PS-AUT-050
- PS-INT-051
- PS-BST-007
- PS-EXE-005
- PS-DRF-002
