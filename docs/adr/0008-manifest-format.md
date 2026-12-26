---
patstack: decision-record/0.1
id: ADR-0008
kind: choice
status: approved
origin: asked
title: Manifest format
topic: patstack.manifest-format
statement: >-
  A skill declares its manifest in patstack.yaml, a YAML-subset file at the
  package root that declares the topics the skill may ask or resolve and fixes
  the resolve and persist stages to the core procedure.
question: In which serialization, file and shape does a skill declare its manifest?
options:
  - id: patstack-yaml
    label: patstack.yaml (YAML subset) with topics[] and resolve and persist fixed to core
    summary: >-
      Self-identifying filename; same parser as front matter; declared topics
      make cross-skill reuse and conflict detection mechanical.
  - id: manifest-yaml
    label: manifest.yaml (INTENT s.9)
    summary: >-
      Generic name; discovery must inspect content to recognize it.
  - id: patstack-json
    label: patstack.json
    summary: >-
      Self-identifying filename and the simplest parser, but no comments and
      less comfortable to edit by hand.
  - id: skill-front-matter
    label: Fields inside SKILL.md front matter
    summary: >-
      One file, but collides with front matter that agent hosts parse and
      validate by their own rules.
recommended: patstack-yaml
rationale: >-
  A self-identifying filename makes discovery a filename match, YAML parsing is
  already required for front matter, and declared topics make cross-skill reuse
  and conflict detection mechanical; SKILL.md front matter collides with
  vendor-parsed fields.
selected: patstack-yaml
value: patstack-yaml
approved_by: Patrick Chouinard
approved_on: "2026-12-25"
---

# ADR-0008: Manifest format

## Status

Approved on 2026-12-25 by Patrick Chouinard. Proposed on 2026-12-03 as an agent's draft; the maintainer answered its question, so the record carries `origin: asked` ([process](README.md#process)). Not superseded.

## Context

- A skill manifest is the machine-readable declaration of a skill's identity, core version, lifecycle extensions, information contracts, topics, reference standards, effects, tools and verification checks. It lets static conformance be checked without asking an LLM to interpret `SKILL.md`.
- `SKILL.md` follows the Agent Skills format ([ADR-0017](0017-agent-adapters.md)), whose front matter (`name`, `description`) agent hosts parse, and in some cases validate, by their own rules.
- Independent skills that ask about the same subject need to use the same topic and the same option ids, or answers cannot be reused and conflicts cannot be compared mechanically. That requires each skill to declare its topics where a program can read them.
- Some behaviours must never be configurable: question structure, approval before writes, authority derivation, evidence before success (PS-SKL-010). Resolution and persistence are where those invariants live.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.10 proposes `manifest.yaml` with `schema_version`, a `skill` block, a `patstack` block with `contract_version` and a lifecycle list, `information_contracts`, `baseline`, and `interaction`, `execution` and `validation` blocks made mostly of booleans, and calls it "an implementation recommendation rather than a previously finalized specification". INTENT s.9 places `manifest.yaml` in each skill directory. INTENT s.17 recommends "Explicit meta-contract version declarations" for skill compatibility. No earlier ADR decides the format.

Departures of option A from INTENT s.10's shape, stated so the comparison is fair: the filename is `patstack.yaml`; one schema tag replaces `schema_version` and `contract_version` ([ADR-0015](0015-versioning-and-compatibility.md)); lifecycle is a map of `core` or `{steps}`, with `resolve` and `persist` always `core`; `interaction` and `validation` booleans are absent because they describe invariants, not settings; `topics[]` is added; contract paths are derived from contract types rather than declared ([ADR-0009](0009-knowledge-locations-and-discovery.md)). The fields and their semantics are owned by [`core/SKILL-PACKAGE.md`](../../core/SKILL-PACKAGE.md).

## Question

In which serialization, file and shape does a skill declare its manifest?

## Options

### Option A: `patstack.yaml` with `topics[]`, and `resolve` and `persist` fixed to `core` (`patstack-yaml`)

The manifest is `patstack.yaml` at the package root, in the Pat Stack YAML subset ([ADR-0006](0006-contract-representation.md)). It declares every topic the skill may ask or resolve, with option ids for choices; `lifecycle.resolve` and `lifecycle.persist` accept only `core`.

- Consequences: discovery and static checks find the manifest by filename; one parser serves manifests and front matter; topics declared by several skills can be compared across an installation; nothing in the manifest can extend resolution or approval, so no skill can weaken them.
- Risks: a second file per package; authors must keep `topics[]` in step with what the skill asks, which a static check verifies against the template but not against prose; INTENT's `manifest.yaml` name is not used.

### Option B: `manifest.yaml` (`manifest-yaml`)

The manifest keeps INTENT's filename (with whatever shape is decided).

- Consequences: matches INTENT s.9 literally.
- Risks: a generic name that other tools also use, so a tool must inspect content to know a file is a Pat Stack manifest; with INTENT's shape, invariants would appear as booleans that look configurable.

### Option C: `patstack.json` (`patstack-json`)

Same content as option A, serialized as JSON.

- Consequences: the simplest and most uniform parser; no YAML pitfalls in the manifest.
- Risks: no comments, so authors cannot explain choices inline; trailing commas and quoting make hand editing error-prone; skills still need a YAML parser for contract front matter, so nothing is saved overall. The schemas validate either serialization (a JSON-form fixture proves it), so this option changes only the filename and the author experience.

### Option D: Fields inside `SKILL.md` front matter (`skill-front-matter`)

Pat Stack fields are added to the Agent Skills front matter of `SKILL.md`.

- Consequences: one file per skill instead of two.
- Risks: agent hosts parse and may validate that front matter by their own rules, so Pat Stack fields would be subject to vendor validators, limits and name collisions; a vendor format change could break Pat Stack conformance; the agent-facing file grows machine metadata that the agent does not need.

## Other option

The maintainer may describe a different filename or shape, for example `patstack.yaml` without `topics[]`. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. A self-identifying filename makes discovery a filename match, the YAML subset parser is already required for front matter, and declared topics make cross-skill reuse and conflict detection mechanical. Fixing `resolve` and `persist` to `core` turns INTENT's `interaction` booleans into invariants that no manifest can switch off. Option D is rejected mainly because it ties conformance to front matter that vendors control.

## Decision

Decided by Patrick Chouinard on 2026-12-25, as recommended: option A (`patstack-yaml`), in all three of its parts:

- **File and serialization:** `patstack.yaml` at the package root, in the Pat Stack YAML subset. The subset itself is defined by [ADR-0006](0006-contract-representation.md), which is still proposed.
- **Topics:** the manifest declares, in `topics[]`, every topic the skill may ask or resolve.
- **Fixed stages:** `lifecycle.resolve` and `lifecycle.persist` accept only `core`.

## Consequences

- `core/SKILL-PACKAGE.md` (area PKG) owns the manifest semantics, topic declarations and lifecycle extension rules; `core/INTERACTION-PROTOCOL.md` (area INT) requires question topics to be declared.
- `schemas/skill-manifest.schema.json` and its fixtures (including the JSON-form fixture) follow option A.
- `docs/AUTHORING-GUIDE.md` and the reference skills of INTENT Phase 3 use `patstack.yaml`.
- Topics may be declared one by one or through a topic family `<contract-type>.*`, so a skill that asks open-ended questions about its contract type, such as a design interrogation, can keep its answers without declaring every subject in advance; the agent reuses the topic of an existing record of the family before coining one (PS-PKG-013, PS-INT-052). The skill that holds a contract type as `role: primary` owns that type's topic declarations, and other skills copy them, which CHK-015 compares per package.
- Requirements in KNR, BST, EXE and CNF that read manifest fields (declared contract types, templates and reference standards, tools, effects, topics, scenario applicability) also depend on this decision and are listed below.
- Option B or C would have changed only the filename in PKG and the static checks; option D would have moved the schema into `SKILL.md` front matter and made PS-PKG-003 vendor-dependent.
- This decision settles the manifest format for the following requirements, which no longer carry a proposed marker naming this ADR. Those that also depend on another proposed ADR keep its marker:
  - PS-PKG-001, PS-PKG-002, PS-PKG-004, PS-PKG-005, PS-PKG-006, PS-PKG-011, PS-PKG-013, PS-PKG-014
  - PS-KNR-001, PS-KNR-016, PS-KNR-017, PS-KNR-051
  - PS-INT-002, PS-INT-052
  - PS-BST-002, PS-BST-008
  - PS-EXE-003, PS-EXE-005, PS-EXE-006, PS-EXE-013
  - PS-CNF-009

## Dependent requirements

None. This ADR is approved.
