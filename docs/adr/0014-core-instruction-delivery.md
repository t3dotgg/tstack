---
patstack: decision-record/0.1
id: ADR-0014
kind: choice
status: proposed
origin: drafted
title: Core instruction delivery
topic: patstack.core-instruction-delivery
statement: >-
  Packaging copies the versioned patstack-core block of
  core/CORE-INSTRUCTIONS.md verbatim into each skill's SKILL.md between its
  begin and end markers, so every distributed skill carries the core
  instructions it was built against.
question: How does a distributed skill actually receive the core instructions?
options:
  - id: inline-block
    label: Packaging copies the patstack-core block into SKILL.md between markers
    summary: >-
      The core instructions load whenever the skill loads, in every host,
      pinned per skill and checkable by byte comparison; the cost is context
      length.
  - id: vendored-core-file
    label: Packaging vendors a core file into the package and SKILL.md says to read it first
    summary: >-
      SKILL.md stays short and the core is still pinned per package, but
      delivery depends on the agent obeying an instruction to read another
      file before acting.
  - id: shared-user-root-core
    label: SKILL.md references a shared core installed under the user root
    summary: >-
      One copy per machine, upgraded once for every skill, but the core in
      force becomes a property of the machine rather than of the skill.
  - id: host-global-instructions
    label: Host-level global instructions
    summary: >-
      No per-skill cost, but delivery depends on each vendor's global
      instruction mechanism and nothing in the package proves the core is
      present.
recommended: inline-block
rationale: >-
  The block is present in every host whenever the skill loads, pinned per
  skill so that the carried block defines the core in force, and checkable by
  byte comparison. The cost is context length, which is why the canonical
  block targets fewer than 300 lines.
---

# ADR-0014: Core instruction delivery

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- The core specifies behaviour every skill shares: the six stages, mode selection, question structure, approvals, the run report. An agent can follow it only if the text reaches the agent in the same context as the skill.
- [`core/CORE-INSTRUCTIONS.md`](../../core/CORE-INSTRUCTIONS.md) is the agent-facing condensed core. Its canonical block is delimited by `<!-- patstack-core:begin 0.1 -->` and `<!-- patstack-core:end -->`, introduces no requirement of its own, and cites the requirement IDs each instruction implements; when it and a cited requirement disagree, the requirement wins.
- The core in force for a run is defined by the core instruction block the running skill carries, and compatibility of manifests and documents is judged against it (PS-PKG-008, owned by [`core/SKILL-PACKAGE.md`](../../core/SKILL-PACKAGE.md); versioning in [ADR-0015](0015-versioning-and-compatibility.md)). Whatever delivery mechanism is chosen therefore also decides where the core version of a run comes from.
- In the Agent Skills format that [ADR-0017](0017-agent-adapters.md) proposes as the canonical package, a host loads the body of `SKILL.md` when the skill is activated and reads other package files only when the instructions lead the agent to them.
- No packaging tool ships in this phase ([ADR-0003](0003-specification-only-foundation.md)), so until one exists the copy is made by hand; the static check that compares the carried block with the canonical text ([`core/CONFORMANCE.md`](../../core/CONFORMANCE.md), section "Static conformance") specifies what a future validator will verify.

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.9 states the constraint directly: "a skill cannot be assumed to inherit instructions simply because a shared Markdown file exists somewhere in the repository. The installation or packaging mechanism must ensure that every distributed skill actually receives and applies the appropriate version of the core contract." INTENT s.17 recommends "Shared core inheritance: Generate or package skills with their required core instructions", and s.4.1 says the lifecycle "should not be independently reinvented inside every skill". INTENT therefore settles that delivery happens at packaging time; it leaves open whether the core is copied into `SKILL.md`, shipped beside it, or shared per machine. No earlier ADR decides this.

## Question

How does a distributed skill actually receive the core instructions?

## Options

### Option A: Packaging copies the `patstack-core` block into `SKILL.md` between markers (`inline-block`)

The packaging step (a future tool; by hand until it exists) copies the canonical block verbatim into each skill's `SKILL.md`, including both markers. The begin marker names the core version, so the block a skill carries states which core it was built against.

- Consequences: any host that loads `SKILL.md` loads the core with it, with no further read; each skill pins its own core version, which gives the core in force a precise per-run meaning; a byte comparison against the canonical text detects any edit or truncation; upgrading the core means repackaging each skill.
- Risks: every skill spends context on the block, which is why the canonical block targets fewer than 300 lines; skills installed on one machine may carry different core versions and therefore run under different cores, which the compatibility rule has to handle; until a packager exists, hand copies can drift, and nothing detects that before a validator exists.

### Option B: Packaging vendors a core file into the package and `SKILL.md` says to read it first (`vendored-core-file`)

The package contains a copy of the core instructions as a separate file; `SKILL.md` begins with an instruction to read it before doing anything else.

- Consequences: `SKILL.md` stays short; the core is still pinned per package and byte-checkable.
- Risks: delivery depends on the agent obeying an instruction to read another file; a skipped read is silent and the run proceeds without the core; a harness can notice the omission only after the fact. Once read, the context cost is the same as option A.

### Option C: `SKILL.md` references a shared core installed under the user root (`shared-user-root-core`)

One copy of the core lives in the user root; every skill refers to it.

- Consequences: one copy per machine; a core upgrade happens once for every skill.
- Risks: the same reliance on a read instruction as option B; a skill can run under a core version it was never tested with; a missing or different user-root copy changes behaviour with no change to the skill; the core in force becomes a property of the machine rather than of the skill, and the reference leaves the package, which manifest paths are otherwise not allowed to do.

### Option D: Host-level global instructions (`host-global-instructions`)

The core is installed into each host's global instruction mechanism (a host memory file or vendor system prompt) and applies to every task.

- Consequences: no per-skill context cost; all skills share one core.
- Risks: depends on vendor-specific mechanisms, against the agent-agnostic core ([`docs/INTENT.md`](../INTENT.md) s.15); the text is injected into every task, not only Pat Stack runs; host memory files carry no Pat Stack authority ([ADR-0020](0020-host-memory-files.md)); nothing in the skill package proves the core is present, and no per-skill version can be checked.

## Other option

The maintainer may describe a different mechanism, for example option A with a shorter block plus a vendored file for the reference tables. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It is the only option under which the core is guaranteed to be in context whenever the skill is, in every host, without relying on the agent to perform an extra read. Pinning the block per skill gives the core in force an exact meaning, and a byte comparison makes the delivery checkable by a program. The main cost is context length, contained by the 300-line target. If that cost proves prohibitive, option B is the fallback, provided conformance scenarios assert that the vendored file was read.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/SKILL-PACKAGE.md` (area PKG) requires a distributed skill to carry the block and defines the core in force from it; `core/CORE-INSTRUCTIONS.md` holds the canonical block and its markers; `core/SKILL-CONTRACT.md` lists carrying the block among the author obligations; `core/CONFORMANCE.md` specifies the byte-comparison check.
- A future packaging tool (`tools/`, [ADR-0004](0004-repository-layout.md)) performs the copy; until then authors copy by hand.
- The block costs context in every run of every skill, because the whole block is copied into each `SKILL.md`. That cost is bounded by a line budget: the block stays under 300 lines, markers included, and CHK-010 fails a block that does not ([`core/CORE-INSTRUCTIONS.md`](../../core/CORE-INSTRUCTIONS.md) section 1); a core change that would cross the budget condenses the block instead. Option B, reading one shared file, would remove the duplication but not the per-run cost.
- Choosing option B changes what the byte comparison targets and adds a scenario assertion that the file was read. Choosing option C or D redefines the core in force as a machine property and removes the per-skill check.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-PKG-007, PS-PKG-008
