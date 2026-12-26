---
patstack: decision-record/0.1
id: ADR-0005
kind: choice
status: approved
origin: asked
title: Tooling language
topic: patstack.tooling-language
statement: >-
  Pat Stack's validators, resolver, drift detector, packager and conformance
  harness are written in TypeScript on Node LTS (26 or later) with pnpm,
  Vitest, ESLint and Prettier, using Ajv for JSON Schema draft 2020-12 and the
  yaml package for YAML 1.2; the JSON Schemas remain the language-independent
  source of truth.
question: >-
  In which language are validators, resolver, drift detector, packager and
  conformance harness written?
options:
  - id: typescript-node
    label: TypeScript on Node LTS (26 or later), pnpm, Vitest, ESLint and Prettier, Ajv, yaml
    summary: >-
      The most mature and most widely adopted implementations of strict YAML
      1.2 parsing and full draft 2020-12 validation; matches the operator's
      personal technology standard except for Zod.
  - id: python-uv
    label: Python 3.14 or later with uv, jsonschema, ruamel.yaml, ruff, pyright and pytest
    summary: >-
      Mature libraries for both primitives and a toolchain the operator's
      standard also covers; a Python runtime for every adopter who runs the
      tools.
  - id: go-binary
    label: Go, built as a single static binary
    summary: >-
      Adopters download one executable with no runtime; fewer and less widely
      used libraries for the two primitives, and outside the operator's
      standard.
recommended: typescript-node
rationale: >-
  The two deterministic primitives the tools rest on, strict YAML 1.2 parsing
  with duplicate-key errors and full draft 2020-12 validation, have their most
  mature and most widely adopted implementations on Node, which gives the
  largest pool of contributors and adopters who can run and audit them. Go is
  the honest alternative if a zero-runtime binary matters more.
selected: typescript-node
value: typescript-node
assumptions:
  - The JSON Schemas stay the source of truth, whatever language validates them.
  - Adopters who run Pat Stack tools can install a Node LTS runtime.
approved_by: Patrick Chouinard
approved_on: "2026-12-25"
---

# ADR-0005: Tooling language

## Status

Approved on 2026-12-25 by Patrick Chouinard. Proposed on 2026-12-03 as an agent's draft; the maintainer answered both of its questions, so the record carries `origin: asked` ([process](README.md#process)). Not superseded.

## Context

- [ADR-0003](0003-specification-only-foundation.md) (approved) keeps tooling out of this phase, so the language is needed only when the first tools are committed. The tools named by [`docs/INTENT.md`](../INTENT.md) s.9 and the core are: validators (manifest, contract, baseline, decision record, run report), the resolver, the drift detector, the packager that inserts the core instruction block ([ADR-0014](0014-core-instruction-delivery.md)), and the conformance harness ([ADR-0018](0018-behavioural-evaluation.md)).
- Every tool rests on two deterministic primitives: parsing the Pat Stack YAML subset with YAML 1.2 core-schema results and duplicate-key errors (PS-GEN-008, [ADR-0006](0006-contract-representation.md)), and full JSON Schema draft 2020-12 validation, including `if/then`, `$ref` by URN across files, and `pattern` without reliance on `format` (PS-GEN-010). In every language, the subset's exclusions (anchors, aliases, tags, merge keys, multi-document streams) need checks beyond what a parser does by default.
- Tool conventions are language-neutral: JSON results, exit codes `0`, `1` and `2`, and the evaluation date as an input (PS-EXE-011). The schemas are the source of truth for structure; a tool in any language validates against them.
- INTENT s.17 recommends "Keep the core specification language-independent; select tooling language separately". Nothing in the core depends on this choice.

### Existing answers searched

Before asking, the existing answers were searched, as the interaction protocol requires for any question ([`core/INTERACTION-PROTOCOL.md`](../../core/INTERACTION-PROTOCOL.md), "Before asking"; PS-KNR-008).

- INTENT s.17 settles only that the specification is language-independent.
- The operator's personal technology standard already answers part of the question. Under the proposed hierarchy ([ADR-0010](0010-authority-and-precedence.md)) it is a user-scope preference with authority `preference`: it guides the maintainer's own choices and is not a mandate on Pat Stack adopters. It selects TypeScript for application code (FE-01), pnpm (FE-12), Node LTS lines only, 26 or later for new projects (FE-13), Vitest (FE-09), ESLint and Prettier (FE-14), and Zod for validation and schemas (FE-15). For Python it selects uv (BE-37), Python 3.14 or later for new projects (BE-38), ruff (BE-39), pyright (BE-40) and pytest (BE-35). It also requires one canonical verification command per repository (HS-06).
- One tension is recorded honestly. FE-15 selects Zod for validation and schemas, with JSON Schema as the interchange format that Zod emits and consumes; validation itself runs on Zod schemas. Pat Stack's JSON Schemas are the language-independent source of truth, written by hand and consumed by tools in any language, and they rely on draft 2020-12 features (`if/then` conditionals, cross-file `$ref` by URN) that have to be validated as written, so validating them needs a draft 2020-12 validator (Ajv), not Zod as the source. Option A therefore departs from FE-15. In the form that standard's own exception process asks for: the decision departed from is FE-15; the problem is that the schemas must stay language-neutral and must not be generated from one language's types; the evidence is that the schemas, not any implementation, are the specified artifact and are consumed by adopters in other languages; the scope is Pat Stack's tooling only; the maintenance implication is one validator dependency (Ajv) pinned to draft 2020-12, with fixtures as its regression suite.

The preference settles the toolchain within each language. This ADR therefore asks only what it does not settle: whether a personal preference should govern an open-source framework's tooling at all, and, if it does not, whether TypeScript or a zero-runtime Go binary serves adopters better.

### Sequencing question carried by this ADR

The language matters only once tooling is built, so this ADR also carries the question of when it is built relative to the reference skills (question Q10 in [the ADR index](README.md#answered-questions)).

- INTENT s.14 orders Phase 2, the shared runtime (discovery, manifest and contract validation, resolution, version and drift detection), before Phase 3, the reference skills `code-review`, `grill-with-me` and `architecture`. INTENT s.16 says the next implementation phase should use those skills to prove the framework, which can be read as starting them first.
- Without a validator and a resolver, a run establishes validity and resolution by following the procedure in the core instruction block, so it cannot meet PS-EXE-002, and no skill can claim conformance ([`core/EXECUTION-PRINCIPLES.md`](../../core/EXECUTION-PRINCIPLES.md) section 3; [`core/CONFORMANCE.md`](../../core/CONFORMANCE.md) section 11).
- Option A of the sequencing question waits: the runtime first, in INTENT s.14 order, so that the reference skills are built and verified against working tools. Option B builds the skills alongside the runtime, which surfaces authoring problems earlier at the price of skills that cannot be verified until the runtime exists. The recommendation is A, because the reference skills exist to prove the framework, and proof needs the tools. The maintainer may describe another order.

## Question

In which language are validators, resolver, drift detector, packager and conformance harness written?

## Options

### Option A: TypeScript on Node LTS (`typescript-node`)

TypeScript on Node LTS (26 or later), pnpm, Vitest, ESLint and Prettier; Ajv for JSON Schema draft 2020-12; the `yaml` package for YAML 1.2 with the core schema and duplicate-key errors. One canonical verification command for the repository (HS-06).

- Consequences: both primitives come from their most widely adopted implementations; contributors who already work in TypeScript can audit the tools; the toolchain matches the operator's standard except for the recorded FE-15 departure.
- Risks: adopters need a Node runtime to run the tools; the npm dependency tree is a supply-chain surface that needs lockfiles and pinned versions; Ajv's 2020-12 support has to be loaded explicitly (its default class targets an older draft), which a fixture should pin.

### Option B: Python with uv (`python-uv`)

Python 3.14 or later managed by uv; `jsonschema` for draft 2020-12; `ruamel.yaml` for YAML 1.2; ruff, pyright and pytest.

- Consequences: mature libraries for both primitives; a toolchain the operator's standard also covers; familiar to data and platform engineers.
- Risks: adopters need a Python runtime of a recent version; the widespread PyYAML parser applies YAML 1.1 rules, so a contributor's habitual choice would silently break PS-GEN-008.

### Option C: Go, built as a single static binary (`go-binary`)

Go, distributed as one static executable per platform.

- Consequences: adopters download one file and need no runtime; fast startup suits CI and pre-commit use.
- Risks: fewer and less widely adopted libraries implement full draft 2020-12 and strict YAML 1.2 with duplicate-key errors, so more of the primitives' behaviour has to be verified by fixtures; Go is outside the operator's technology standard, which would need its own recorded departure; a smaller pool of contributors from the communities that write skills.

## Other option

The maintainer may describe a different choice, for example implementing the validator in one language and the harness in another. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. The two primitives the tools depend on have their most mature and most widely adopted implementations on Node, which gives the largest pool of contributors and adopters able to run and audit them, and the toolchain already matches the operator's standard apart from the named FE-15 departure. Option C is the honest alternative if a zero-runtime binary for adopters matters more than library maturity. In every option the schemas stay the source of truth, so the choice can be revisited without changing the specifications.

## Decision

Decided by Patrick Chouinard on 2026-12-25, as recommended on both questions:

- **Tooling language:** option A (`typescript-node`), including the recorded departure from FE-15.
- **Sequencing:** option A. Reference-skill work waits: the shared runtime of INTENT Phase 2 (validation, resolution, drift detection) is built before the reference skills of Phase 3.

## Consequences

- The phase that first commits tooling creates `tools/` ([ADR-0004](0004-repository-layout.md)) in the chosen language, with one canonical verification command.
- No requirement area changes: PS-EXE-011 fixes tool conventions independently of language, and the schemas under `schemas/` are unchanged by this choice.
- `core/CONFORMANCE.md` section 11 records both decisions; until a validator and a harness exist in the chosen language, no skill can claim core 0.1 conformance (PS-CNF-001).
- The first package under `skills/` waits for the validator and resolver; the core and `skills/README.md` place the reference skills in INTENT Phase 3, after the Phase 2 shared runtime.

## Dependent requirements

None. This ADR is approved, and no requirement carried a proposed marker naming it.
