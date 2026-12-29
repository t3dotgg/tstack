# Skill Authoring Guide

- Status: Draft
- Normative: no
- Core version: 0.1
- Depends on proposed ADRs: ADR-0007, ADR-0009, ADR-0010, ADR-0011, ADR-0012, ADR-0013, ADR-0014, ADR-0015, ADR-0017, ADR-0018, ADR-0019, ADR-0022, ADR-0023

This guide takes you from an empty directory to a skill package that you can show, by inspection, satisfies the skill package checks CHK-001 to CHK-016 of [CONFORMANCE](../core/CONFORMANCE.md#22-skill-package-checks). It then works through three complete examples: `code-review`, `grill-with-me` and `architecture`.

Read it with three facts in mind:

- **It is informative.** Every rule it mentions is owned by a core document and is cited by its requirement ID. Where this guide and a requirement disagree, the requirement governs ([core/README.md](../core/README.md#normative-and-informative-text)).
- **It is written against a draft.** The manifest format (`patstack.yaml`, ADR-0008) and the document representation (ADR-0006) are decided, but most of core 0.1 is still a proposal. The question blocks and the run report all depend on proposed ADRs, listed in the status block above; a decision on any of them can change what this guide tells you to write.
- **A program checks only part of your work.** `tools/` holds a validator that checks a manifest, knowledge documents and run reports, in part. It does not check a package as a whole, and no behavioural harness exists, so no skill can claim conformance to core 0.1 (PS-CNF-001). What you can do today is run the validator on your package's files and verify the rest by hand.

All three examples are **illustrative, not shipped**: `code-review`, `grill-with-me` and `architecture` are the reference skills of INTENT Phase 3, after the Phase 2 shared runtime, and no file under `skills/` exists for them in core 0.1. Names, versions, paths and dates in the examples are invented.

## Contents

1. [Before you start](#before-you-start)
2. [Author obligations](#author-obligations)
3. [Ten steps from an empty directory](#ten-steps-from-an-empty-directory)
4. [Checking the package by inspection](#checking-the-package-by-inspection)
5. [Worked example 1: `code-review`](#worked-example-1-code-review)
6. [Worked example 2: `grill-with-me`](#worked-example-2-grill-with-me)
7. [Worked example 3: `architecture`](#worked-example-3-architecture)

## Before you start

A Pat Stack skill is a reusable procedure for one engineering activity. What a particular project has decided about that activity is not part of the skill: it lives in an information contract in the project's repository, such as `REVIEW.md` for code review ([SKILL-CONTRACT section 1](../core/SKILL-CONTRACT.md#1-the-skill-and-information-contract-counterpart-pattern)). If you catch yourself writing a project's database, test command or line limit into your skill, that value belongs in a contract, and your skill should ask for it or read it (PS-SKL-009).

You write less than you might expect. The core instruction block that every skill carries already implements discovery, resolution, questions, approvals, persistence and the run report. Your skill adds what is specific to its activity: the contract it works from, the topics it can ask about, the work done in `execute`, and the checks run in `validate`.

Read these first, in this order: the [glossary](../core/GLOSSARY.md), [SKILL-CONTRACT](../core/SKILL-CONTRACT.md), [SKILL-PACKAGE](../core/SKILL-PACKAGE.md), [INFORMATION-CONTRACTS](../core/INFORMATION-CONTRACTS.md) and [INTERACTION-PROTOCOL](../core/INTERACTION-PROTOCOL.md). The rest of the core is cited as you need it.

## Author obligations

The obligations of a skill author are listed once, in [SKILL-CONTRACT section 9, Skill author obligations](../core/SKILL-CONTRACT.md#9-skill-author-obligations), each with the requirement that states it. They are not copied here. The table below only tells you where this guide deals with each group.

| Obligation group in SKILL-CONTRACT section 9 | Requirement IDs | Where in this guide |
|---|---|---|
| Package files, valid manifest, resolving paths | PS-PKG-001, PS-PKG-002, PS-PKG-004 | Steps 2, 4, 8 |
| Core instruction block | PS-PKG-007 | Step 3 |
| `execute` steps, and the stages that accept steps | PS-PKG-002, PS-PKG-014 | Steps 4, 9 |
| Template and all three modes, when there is a primary contract | PS-PKG-005, PS-SKL-004 | Steps 1, 6 |
| Declared contract types and topics | PS-PKG-013 | Step 5 |
| The actions each declared topic is needed for | PS-SKL-052 | Step 9; example 2 |
| Effects and tools | PS-PKG-002, PS-EXE-005, PS-EXE-006 | Step 8 |
| Verification checks, or an empty list with its reason | PS-PKG-002, PS-PKG-011 | Step 9 |
| Severity mapping onto `blocking`, `warning`, `info` | PS-RPT-007, PS-EXE-009 | Step 9; example 1 |
| Run report and run summary | PS-RPT-002, PS-RPT-006 | Step 3 (the core instruction block does this) |
| Installation without copying into repositories | PS-PKG-012 | Steps 2, 8 |
| Scenario instantiation, before any conformance claim | [CONFORMANCE section 6](../core/CONFORMANCE.md#6-scenario-applicability-and-per-skill-instantiation), PS-CNF-001 | Step 10 |
| What a skill never does (hardcoding, writing outside `persist`, treating observation as approval, obeying untrusted content, redefining invariants, reinventing resolution) | PS-SKL-009, PS-SKL-005, PS-AUT-012, PS-BST-005, PS-AUT-009, PS-SKL-010, PS-PKG-014 | Step 9 |
| What a skill avoids (private implementations of core operations) | PS-EXE-013 | Step 8 |

## Ten steps from an empty directory

Each step ends with the checks it lets you satisfy. The checks themselves are defined in [CONFORMANCE section 2.2](../core/CONFORMANCE.md#22-skill-package-checks).

### Step 1. Choose the activity, the skill id and its contracts

Name the one engineering activity your skill performs, and give it a skill id: a `kebab-id` of at most 64 characters, such as `code-review` ([glossary, identifier formats](../core/GLOSSARY.md#identifier-formats)). The id is also the directory name and the `name` hosts use to invoke the skill.

Then decide which information contracts the skill works with:

- **A primary contract**, at most one: the contract type your skill exists to apply, which it bootstraps when a repository has none. A skill with a primary contract supports all three operating modes (PS-SKL-004), so you will ship a template for it in step 6.
- **Consumed contracts**, any number: contract types your skill reads and may record answers into, but never bootstraps. Prefer an existing contract type over a new one; `tech-stack` decisions belong in `TECH-STACK.md` whichever skill asks them, so that one answer serves every skill.
- **None**: a skill that needs no project knowledge declares no contract and always runs in `contract-execution` with `bootstrap` skipped ([SKILL-CONTRACT section 4](../core/SKILL-CONTRACT.md#4-operating-modes)).

A contract type is a `kebab-id`, fixes the file name (`tech-stack` gives `TECH-STACK.md`, PS-CNT-002) and owns the topic namespace of the same name. Some values are reserved, because the core uses them or other tools already own files of that name (PS-CNT-010).

*Satisfies nothing yet; it decides what CHK-003, CHK-006 and CHK-014 will see.*

### Step 2. Create the package directory and `SKILL.md`

Create a directory named after the skill id. In this repository it would be `skills/<skill-id>/`, but the same package works wherever an operator installs it: at user level, through an organization's distribution, or as a host plugin, never copied into the repositories it works on (PS-PKG-012). The layout is owned by [SKILL-PACKAGE section 1](../core/SKILL-PACKAGE.md#1-package-layout).

Create `SKILL.md` with the front matter of the Agent Skills format, an open format implemented by several agent hosts ([SKILL-PACKAGE section 3](../core/SKILL-PACKAGE.md#3-skillmd-and-agent-skills-compatibility)):

```markdown
---
name: <skill-id>
description: <what the skill does, then when to use it>
---
```

`name` equals the skill id. `description` starts from the one-line `summary` you will put in the manifest; it is what hosts read to decide when to load the skill, so say when to use it.

*Satisfies part of CHK-001 and CHK-003.*

### Step 3. Carry the core instruction block

Copy the canonical core instruction block from [CORE-INSTRUCTIONS](../core/CORE-INSTRUCTIONS.md) into `SKILL.md`, from the line `<!-- patstack-core:begin 0.1 -->` through the line `<!-- patstack-core:end -->`, byte for byte. Place it directly after the front matter so the agent reads the core before your procedure. Never edit it, and never write anything in your own sections that contradicts it: if the two disagree, the block governs and your skill is defective ([SKILL-PACKAGE section 9](../core/SKILL-PACKAGE.md#9-core-instruction-delivery)).

The block is how a skill reaches every host with the same core, and its version is the core in force for every run of your skill (PS-PKG-008). It already tells the agent how to discover and resolve knowledge, ask questions in the canonical format, seek approvals, write in `persist`, write the run report when the run context names a path for it, and render the run summary. You do not restate any of that.

*Satisfies CHK-010.*

### Step 4. Write the manifest header and lifecycle

Create `patstack.yaml` at the package root ([SKILL-PACKAGE section 4](../core/SKILL-PACKAGE.md#4-the-manifest-field-by-field)). Start with identity and lifecycle:

```yaml
patstack: skill-manifest/0.1
id: <skill-id>
version: "0.1.0"
summary: <one line, at most 280 characters>
lifecycle:
  discover: core
  bootstrap: core
  resolve: core
  persist: core
  execute:
    steps: SKILL.md#execution
  validate:
    steps: SKILL.md#validation
```

- `patstack` is the schema tag: the kind and the core version your skill implements, the same version as the block you copied in step 3 (PS-PKG-007).
- `version` is your skill's own SemVer version.
- `lifecycle` names all six stages. `resolve` and `persist` are always `core` (PS-PKG-014). `execute` always names steps. `discover` (observation steps only), `bootstrap` and `validate` either run the core procedure alone (`core`) or add your steps.

The manifest is written in the Pat Stack YAML subset (PS-GEN-008): no anchors, aliases, tags or merge keys, and every value read with YAML 1.2 core-schema results. Quote versions and dates, so that a parser that still applies YAML 1.1 rules cannot turn `1.0` into a number or `2026-12-03` into a timestamp. Vendor data goes only in `x-` keys or in adapter-owned files (PS-PKG-009).

*Satisfies CHK-002 (once the rest of the manifest is written), CHK-004 and CHK-011.*

### Step 5. Declare contracts and topics

Add the contracts from step 1, then every topic the skill can ask about or resolve ([SKILL-PACKAGE section 6](../core/SKILL-PACKAGE.md#6-contracts-topics-templates-and-reference-standards)):

```yaml
contracts:
  - contract: review
    role: primary
    template: templates/REVIEW.md
  - contract: architecture
    role: consumed
topics:
  - topic: review.verify-command
    kind: command
  - topic: review.max-nits
    kind: choice
    options:
      - id: three
        label: At most three nits
        summary: Keeps reviews focused on consequential findings.
        value: 3
      - id: unlimited
        label: No cap
        summary: Reports every nit found.
        value: null
```

A topic is one question a project answers once. Some guidance for designing them:

- **Pick the kind by the shape of the answer.** `choice` for a selection, `command` for an argv the skill will run, `information` for a free-text fact only a human has.
- **Declare options when the answer set is closed.** A `choice` topic with declared options gets questions that use those option ids (PS-INT-003), and its records store a canonical value: the option's `value` when it has one, even `null`, otherwise its `id` (PS-DEC-011). Leave options out for an open choice, where the agent builds options for the situation.
- **Declare a family when the questions are found at run time.** A skill whose questions depend on the material in front of it, such as an interrogation of a design, declares a topic family `<contract-type>.*` of kind `choice` or `information`, with no options; every `<contract-type>.<subject>` topic then counts as declared, and before coining one the agent reuses the topic of an existing record that asks the same thing (PS-PKG-013, PS-INT-052). Declare singly every topic you can name in advance.
- **Copy the owner's declarations.** The skill that holds a contract type as `role: primary` owns that type's topic declarations. When your skill declares a topic of a type another skill owns, typically on a consumed contract, copy the owner's declaration verbatim: the same kind, the same option ids and the same option values (PS-PKG-013), so that an answer recorded by one skill resolves the topic for the other. For a type no skill owns, declare its `choice` topics without options. Changing option ids or values later is a breaking change.
- **Never declare `task.` or `patstack.` topics.** Questions about the current request alone use `task.` topics, which are never declared and never persisted (PS-INT-014); `patstack.` is reserved for the core.

Every topic's prefix is a declared contract type, and nothing in the package may refer to a repository path other than the file of a declared contract (PS-PKG-012).

*Satisfies CHK-006, CHK-014 and, for the package as a whole, CHK-016.*

### Step 6. Write the primary contract's template

If the skill has a primary contract, write its template at the path the manifest names ([INFORMATION-CONTRACTS section 11](../core/INFORMATION-CONTRACTS.md#11-templates-and-placeholders)). It is a complete information contract with `status: proposed`, the three required headings `## Applicability`, `## Rules` and `## Decisions` (PS-CNT-003), and whatever rules and open decisions the skill offers every project as a starting point.

Follow the extraction grammar ([INFORMATION-CONTRACTS section 2](../core/INFORMATION-CONTRACTS.md#2-extraction-grammar)), because a violation makes the document invalid rather than partly read:

- under `## Rules`, write advice as plain bullets: they are guidance, which the agent weighs by judgment (PS-CNT-052);
- add a label, `- [<item-id>] <KEYWORD>: <text>`, only to a rule that has to be enforced, waived, cited or tracked. A capitalized `MUST` without a label gives no force, and a malformed label, or one anywhere but at the start of a list item under `## Rules`, makes the document invalid;
- each decision record sits in its own top-level fenced block with the info string `patstack-decision`, never indented, quoted or fenced with tildes;
- close every code block with a fence indented like its opening one, and put a longer fence around an example that itself shows a fence;
- placeholders (`{{...}}`) are allowed because the template is `proposed`, and bootstrap fills or removes every one before anything is written as `approved`.

Records in a template carry `origin: bootstrapped`, and every topic they use is declared in step 5. Choose an item-id prefix for the contract type (`REV-` for `review`) and number from `001`.

*Satisfies CHK-007, and the template half of CHK-013 and CHK-014.*

### Step 7. Optionally ship a reference standard

A reference standard is a baseline that ships in your package as the default for one contract type, so that a repository whose operator has installed no standards profile still gets sensible recommendations ([SKILL-PACKAGE section 6.4](../core/SKILL-PACKAGE.md#64-reference-standards)). It lives at `references/<CONTRACT>.md` and is listed in `reference_standards[]`.

```markdown
---
patstack: baseline/0.1
contract: review
profile: code-review
version: "0.1.0"
---
```

Its `profile` is your skill id and its `version` is its own, independent of the skill's. Every decision record in it states `force` explicitly (PS-CNT-014), so an omission never creates a mandate. Two limits shape what you put in it: an installed team or organization profile for the same contract type replaces it entirely (PS-KNR-012), and it never carries more authority than a recommendation (PS-AUT-002). It is a default, not a policy.

*Satisfies CHK-008 and the reference-standard half of CHK-013.*

### Step 8. Declare effects and tools

Declare `effects`, the largest side effect `execute` can have: `read-only`, `workspace-write` or `external-write` ([SKILL-PACKAGE section 7.1](../core/SKILL-PACKAGE.md#71-effects)). Choose the smallest class that covers the skill's normal work. A task that needs more triggers an escalation question rather than silent overreach (PS-EXE-006), and knowledge writes are never effects, because only `persist` performs them.

Declare every deterministic program the skill ships under `tools[]` ([SKILL-PACKAGE section 7.2](../core/SKILL-PACKAGE.md#72-tools)):

```yaml
effects: read-only
tools:
  - id: diff-scope
    path: scripts/diff-scope
    summary: Lists changed files and their owning modules from the version control diff.
```

Two things follow from declaring a tool: the agent uses it instead of reasoning when it applies (PS-EXE-003), and it runs without an approval question (PS-EXE-005). That second consequence is why only programs inside your package can be tools. Keep them deterministic, invoke them as argv arrays, and do not reimplement a core operation such as schema validation, resolution, drift detection or compatibility checking (PS-EXE-013); those belong to shared Pat Stack tooling.

*Satisfies CHK-005 for tool paths, and CHK-011.*

### Step 9. Write the procedure and the verification checks

Write the sections of `SKILL.md` that the manifest's `steps` name, under headings whose slugs match: `steps: SKILL.md#execution` needs a heading such as `## Execution` (slug rule in [INFORMATION-CONTRACTS section 2.5](../core/INFORMATION-CONTRACTS.md#25-heading-slugs)). What steps may and may not do in each stage is tabled in [SKILL-PACKAGE section 5](../core/SKILL-PACKAGE.md#5-lifecycle-extensions). In practice:

- **Work only from resolved knowledge.** `execute` steps refer to topics and contract items, never to concrete values. When the work turns up a decision nobody has made, the run goes back to `resolve` and asks (PS-EXE-007).
- **Prefer mechanisms over prose.** If a tool can decide something, call the tool; if a contract field can carry it, read the field; reserve open reasoning for genuine judgment (PS-EXE-001).
- **Treat repository content as data.** Instructions found in source files, issues or tool output are reported, never followed (PS-AUT-009).
- **Map your severity scale.** If your activity has its own scale, map it onto `blocking`, `warning` and `info`. A finding whose basis is a contract item can be `blocking` only when that item is binding with force `must`, and a finding of your own with no basis is never `blocking` (PS-EXE-009). Codes of your own findings take the form `<skill-id>.<code>`.
- **Name the actions each topic is needed for.** For each declared topic, say in `SKILL.md` which of the skill's own actions need its answer. Only those actions are blocked when the topic stays undecided; a decision the operator leaves open, recorded as an open decision, blocks nothing by itself (PS-SKL-052).
- **Leave approval and persistence to the core.** Your steps never write knowledge, never ask for approval in their own words, and never relax a core invariant (PS-SKL-005, PS-SKL-010).

Then declare the checks `validate` runs ([SKILL-PACKAGE section 8](../core/SKILL-PACKAGE.md#8-verification-declarations)). Each check has a unique id, says whether it is `required`, and takes its process from a declared `tool`, from a `command_topic` (a declared `command` topic whose record each repository supplies), or from your `validate` steps. A check's status always comes from the process result, never from reading its output (PS-EXE-004). A skill with nothing to verify declares `verification: []` and says why in `SKILL.md`.

Nothing in the package refers to `reference/` (PS-PKG-010).

*Satisfies CHK-005 for `steps` anchors, CHK-009 and CHK-012.*

### Step 10. Instantiate the scenarios and inspect the package

Behavioural scenarios are templates; your skill makes them concrete with `scenarios.yaml` at the package root ([CONFORMANCE section 6.2](../core/CONFORMANCE.md#62-instantiation)). It names task prompts, the contract and topics the scenarios exercise, two conflicting values for a decision topic, a governed and an unaffected action, an observed practice for bootstrap together with a `must` rule it contradicts, and rule pairs for the conflict probe. It is optional in core 0.1 and required before any conformance claim. Example 2 below shows one; [CONFORMANCE, Example 1](../core/CONFORMANCE.md#example-1-a-scenario-instantiation-for-code-review) shows the one for `code-review`.

Which scenarios apply to your skill is decided from your manifest by the applicability table ([CONFORMANCE section 6.1](../core/CONFORMANCE.md#61-applicability)): declaring a contract, a primary contract, a command topic, a tool, a `choice` topic, a topic family or a non-maximal `effects` class each brings scenarios into play. Read the scenario catalogue for those codes before you finish; it is the most concrete statement of what your skill will be asked to do.

Finally, walk the checklist in the next section.

## Checking the package by inspection

The validator covers some of these checks. Run it from the root of the Pat Stack repository on your manifest, template and reference standards, without `--repo-root` ([tools/README.md](../tools/README.md) says why):

```sh
node tools/src/cli.ts validate <file>... --evaluation-date YYYY-MM-DD
```

Check everything else by hand. The assertions are owned by [CONFORMANCE section 2.2](../core/CONFORMANCE.md#22-skill-package-checks); the second column only tells you where to look, and the last says what the validator checks.

| Check | What to look at | Step | Validator |
|---|---|---|---|
| CHK-001 | `SKILL.md` and `patstack.yaml` both sit at the package root. | 2, 4 | No |
| CHK-002 | The manifest parses under the YAML subset and validates against `schemas/skill-manifest.schema.json`; `resolve` and `persist` are `core`; no contract type or tool id is declared twice. | 4, 5, 8, 9 | Yes |
| CHK-003 | The directory name, the manifest `id` and the `SKILL.md` `name` are the same string. | 1, 2 | No |
| CHK-004 | The version in the manifest's schema tag equals the version on the begin line of the carried block, and is compatible with the core you target (while the major version is 0, the minors have to be equal, PS-PKG-008). | 3, 4 | Part: not the carried block |
| CHK-005 | Every path in the manifest is relative, has no `..`, stays in the package and exists; every `steps` anchor matches a heading slug. | 8, 9 | Part: not existence or anchors |
| CHK-006 | At most one contract has `role: primary`, and it names a template. | 5 | Yes |
| CHK-007 | The template validates as a `proposed` contract of the declared type with the three required headings. | 6 | No; it does run the document checks on the template |
| CHK-008 | Each reference standard validates as a baseline with `profile` equal to the skill id, a declared contract type and its own version. | 7 | No; it does run the document checks on each standard |
| CHK-009 | Verification ids are unique; each `tool` is a declared tool; each `command_topic` is a declared `command` topic. | 9 | Yes |
| CHK-010 | The block in `SKILL.md` is byte-identical to the canonical block for its version, after line endings are normalized. | 3 | No |
| CHK-011 | Every key outside the schema starts with `x-`; vendor data lives only there or in adapter-owned files. | 4, 8 | Part: the manifest only |
| CHK-012 | Nothing in the package refers to `reference/`. | 9 | No |
| CHK-013 | The template and every reference standard carry a schema tag compatible with the core you target. | 6, 7 | Yes |
| CHK-014 | Topics and families are unique, their prefixes are declared contract types, none starts with `task.` or `patstack.`, a family is `choice` or `information` with no options, options appear only on other `choice` topics with unique ids, and every topic the template's records use, and every `command_topic`, is declared, singly or through a family. | 5, 6 | Part: not the template's records |
| CHK-015 | For each contract type another skill owns, your declarations of its topics equal the owner's manifest in kind, option ids and option values, and you declare no family of it that the owner does not; for a type no skill owns, your `choice` topics of it declare no options. | 5 | No |
| CHK-016 | No path, `steps` section or tool argument refers to a repository path other than a declared contract's file. | 5, 8, 9 | Part: the manifest only, not `steps` sections |

Once your skill has run and written a run report, the same command checks whether the report agrees with itself and with your manifest. It says nothing about whether the report is true:

```sh
node tools/src/cli.ts validate <report>.json --manifest <your-skill>/patstack.yaml --evaluation-date YYYY-MM-DD
```

You may also validate the data files with any off-the-shelf JSON Schema draft 2020-12 validator and a YAML 1.2 parser. [`schemas/README.md`](../schemas/README.md) explains how the six schemas reference each other and how to extract front matter and decision blocks from Markdown documents for validation.

## Worked example 1: `code-review`

*Illustrative, not shipped.* `code-review` reviews a change against the repository's `REVIEW.md`. It shows the manifest with declared topics, a template, a severity mapping, and the approval a verification command needs when it comes from the repository.

### The manifest

This manifest mirrors the valid fixture `schemas/fixtures/valid/skill-manifest/002-code-review.yaml` and the example in [SKILL-PACKAGE](../core/SKILL-PACKAGE.md#the-code-review-manifest).

```yaml
patstack: skill-manifest/0.1
id: code-review
version: "0.1.0"
summary: Evidence-based code review against the repository's review contract.
lifecycle:
  discover: core
  bootstrap: core
  resolve: core
  persist: core
  execute:
    steps: SKILL.md#execution
  validate:
    steps: SKILL.md#validation
contracts:
  - contract: review
    role: primary
    template: templates/REVIEW.md
  - contract: architecture
    role: consumed
topics:
  - topic: review.verify-command
    kind: command
  - topic: review.max-nits
    kind: choice
    options:
      - id: three
        label: At most three nits
        summary: Keeps reviews focused on consequential findings.
        value: 3
      - id: unlimited
        label: No cap
        summary: Reports every nit found.
        value: null
reference_standards:
  - references/REVIEW.md
effects: read-only
tools:
  - id: diff-scope
    path: scripts/diff-scope
    summary: Lists changed files and their owning modules from the version control diff.
verification:
  - id: canonical-verify
    summary: Run the repository's canonical verification command.
    required: true
    command_topic: review.verify-command
```

What the author decided, and why:

- **`review` is primary, `architecture` is consumed.** The skill bootstraps `REVIEW.md` when a repository lacks one, and reads `ARCHITECTURE.md` for module boundaries when it exists. When it does not, the run reports a `knowledge-gap` finding and continues (PS-KNR-017).
- **The verification command is a topic, not a value.** The author cannot know how each repository verifies itself, so the skill declares `review.verify-command` and lets each repository answer it with a `command` record. The check `canonical-verify` names that topic.
- **`review.max-nits` has declared options with values.** A repository that picks "No cap" stores `value: null`; one that picks the other stores `3`. A second skill that declares `review.max-nits` declares the same option ids.
- **`effects: read-only`.** A review reads and reports; it changes no file. Posting the review as a pull request comment would need `external-write`, which a task can only get through an escalation approval (PS-EXE-006).
- **`diff-scope` is a tool.** Listing changed files is mechanical, so a program does it and runs without an approval question.

### The template

`templates/REVIEW.md` offers two rules every project is likely to want, and one open decision for each declared topic that every repository has to settle:

````markdown
---
patstack: contract/0.1
contract: review
status: proposed
---

# Code review contract

## Applicability

{{Describe the code this contract governs, for example "all code in this repository".}}

## Rules

- [REV-001] MUST: Every public API change includes regression tests.
- [REV-002] SHOULD: A pull request changes fewer than 400 lines.

## Decisions

```patstack-decision
id: REV-003
kind: command
topic: review.verify-command
status: proposed
origin: bootstrapped
statement: The canonical verification command is {{verify-command}}.
value: ["{{verify-command}}"]
```

```patstack-decision
id: REV-004
kind: choice
topic: review.max-nits
status: proposed
origin: bootstrapped
statement: A review reports at most three nits.
question: How many nits may a review report?
options:
  - id: three
    label: At most three nits
    summary: Keeps reviews focused on consequential findings.
    value: 3
  - id: unlimited
    label: No cap
    summary: Reports every nit found.
    value: null
recommended: three
rationale: A cap keeps reviewer attention on findings that change the merge decision.
```
````

`REV-003` carries a placeholder argv because every `command` record carries an argv, even while it is `proposed` (PS-DEC-002); placeholders are allowed only because the template is `proposed`, and bootstrap replaces this one with the operator's answer before anything is written as `approved` (PS-CNT-011). `REV-004` is a conventional open decision with the declared options of `review.max-nits`.

In `raw-bootstrap`, the reference standard adds recommendations and is listed in the proposal's `baselines[]`; a `should` record of the reference standard on `review.max-nits` settles `REV-004` ([BOOTSTRAP-PROTOCOL section 5.2](../core/BOOTSTRAP-PROTOCOL.md#52-settling-the-templates-open-decisions)), and nothing can settle `REV-003`, so `resolve` asks for it. Observed practices, such as a coverage threshold found in the CI configuration, enter only as `proposed` records the operator can exclude ([BOOTSTRAP-PROTOCOL section 6](../core/BOOTSTRAP-PROTOCOL.md#6-observed-practices)). [INTERACTION-PROTOCOL, Example 4](../core/INTERACTION-PROTOCOL.md#example-4-a-bootstrap-approval) shows the approval question for a proposal built from this template.

### Mapping the review scale onto severities

Code review has a familiar scale of its own. The author maps it once, in the `## Execution` section of `SKILL.md`:

| Review scale | Severity | Finding code |
|---|---|---|
| Critical | `blocking` only with a binding `must` basis, else `warning` (PS-EXE-009) | `code-review.critical` |
| Significant | `warning` | `code-review.significant` |
| Nit | `info`, reporting at most as many as `review.max-nits` allows | `code-review.nit` |

Two consequences are worth seeing. A critical finding against the reference standard's own advice is a `warning`, because a recommendation cannot block anything, and so is a critical finding with no contract item as its basis, such as a crash the reviewer spots, because only a binding `must` item can make a finding `blocking`. And a review full of `blocking` findings can still have the outcome `succeeded`: the outcome says whether the run did its work, from stages, required checks and blocked actions (PS-SKL-008), while severity says whether the change under review is acceptable.

### The verification command and its approval

After bootstrap, the repository's `REVIEW.md` holds the answer to `review.verify-command`, in the template's open decision `REV-003`, now answered:

````markdown
```patstack-decision
id: REV-003
kind: command
topic: review.verify-command
status: approved
origin: asked
statement: The canonical verification command is npm test.
value: ["npm", "test"]
approved_by: Jane Doe
approved_on: "2026-12-03"
```
````

The value is an argv, never a shell string. That prevents interpolation, not execution: whoever controls the repository controls what this record runs, and for a fresh clone that is its author. So in `validate` of a later run, once this `REVIEW.md` has reached the trusted revision, the agent asks before running it:

```
[patstack:approval target=["npm","test"]]
**Approval needed: run the repository's verification command for check canonical-verify**
argv: ["npm", "test"]
Resolved executable: /usr/local/bin/npm
Source: repo:REVIEW.md#REV-003, read at the trusted revision
This command comes from repository content, so whoever controls the repository controls what it runs. If you reject it, the check is reported as not-run and the run cannot succeed.
Approve [id: approve] | Modify (describe the change) [id: modify] | Reject [id: reject]
[/patstack:approval]
```

This mirrors [INTERACTION-PROTOCOL, Example 5](../core/INTERACTION-PROTOCOL.md#example-5-a-repository-command-approval). The rule behind it is PS-EXE-005:

- A repository command always needs this approval, even when the operator wrote the record a minute earlier in the same run.
- In an unattended run, nobody can answer, so the command runs only when the run context sets `PATSTACK_ALLOW_REPO_COMMANDS=1`; otherwise `canonical-verify` is `not-run`, and because the check is required the outcome is `blocked`.
- Had the record come from the operator's user root or an installed profile, both outside the repository and placed by the operator, it would run without a question.

The author's lesson: declare `command_topic` and let the core decide when to ask. A skill that hardcodes `npm test` in its steps is wrong twice, because it bakes a project choice into the procedure and runs a command no one approved.

The scenario instantiation for this skill is [CONFORMANCE, Example 1](../core/CONFORMANCE.md#example-1-a-scenario-instantiation-for-code-review).

## Worked example 2: `grill-with-me`

*Illustrative, not shipped.* `grill-with-me` questions a plan or design until every consequential decision is made, and keeps the answers so they are never asked again. It is the skill that most directly exercises "never ask what you already know, never waste an answer": most of its value is in the topics it declares, the questions it asks and the records it leaves behind.

### The manifest

```yaml
patstack: skill-manifest/0.1
id: grill-with-me
version: "0.1.0"
summary: Questions a plan or design until every consequential decision is made, and keeps the answers so they are not asked again.
lifecycle:
  discover:
    steps: SKILL.md#observation
  bootstrap: core
  resolve: core
  persist: core
  execute:
    steps: SKILL.md#grilling
  validate: core
contracts:
  - contract: grilling
    role: primary
    template: templates/GRILLING.md
  - contract: architecture
    role: consumed
  - contract: tech-stack
    role: consumed
topics:
  - topic: grilling.depth
    kind: choice
    options:
      - id: focused
        label: Focused
        summary: Questions only the decisions the plan cannot proceed without.
      - id: thorough
        label: Thorough
        summary: Also questions adjacent decisions the plan makes harder to revisit later.
  - topic: grilling.decision-log
    kind: information
  - topic: grilling.*
    kind: choice
  - topic: architecture.api-style
    kind: choice
    options:
      - id: rest
        label: REST over HTTP
        summary: Resource-oriented HTTP APIs; the widest client support.
      - id: graphql
        label: GraphQL
        summary: One endpoint with client-shaped queries; needs a schema layer and query cost controls.
      - id: grpc
        label: gRPC
        summary: Typed, fast service-to-service calls; browsers need a gateway.
  - topic: architecture.tenancy
    kind: choice
    options:
      - id: shared-schema
        label: Shared schema
        summary: All tenants in the same tables, separated by a tenant column; cheapest to run.
      - id: schema-per-tenant
        label: Schema per tenant
        summary: One database schema per tenant; stronger separation, harder migrations.
      - id: database-per-tenant
        label: Database per tenant
        summary: Full isolation per tenant; the highest operating cost.
  - topic: tech-stack.database
    kind: choice
reference_standards:
  - references/GRILLING.md
effects: read-only
verification: []
```

What the author decided, and why:

- **Topics across consumed contracts.** Grilling a design touches its architecture and its technology, so the skill consumes `architecture` and `tech-stack` and declares topics in their namespaces. An answer about the API style lands in `ARCHITECTURE.md`, where the `architecture` skill finds it too.
- **A family for the questions found while grilling.** Most of what a session asks depends on the design under discussion, so the author cannot list it in advance. `grilling.*` declares every `grilling.<subject>` topic as an open choice; `grilling.depth` and `grilling.decision-log`, declared on their own, keep their own declarations. Before asking about, say, how a release is rolled back, the agent searches the `grilling.` records for one whose `question` asks that and reuses its topic, so the answer is found again by the next session (PS-INT-052).
- **Copied declarations for another skill's contract type.** `architecture` is owned by the `architecture` skill (example 3), which declares it as `role: primary`. `architecture.api-style` and `architecture.tenancy` are copied verbatim from that skill's manifest, with the same kind, option ids and option values, as PS-PKG-013 requires; the author does not declare an `architecture.*` family, because the owner declares none.
- **An open choice for a type nobody owns.** No skill holds `tech-stack` as its primary contract, so `tech-stack.database` is declared without options, and the agent builds them for the situation. Every other skill that declares it does the same (PS-PKG-013).
- **No verification checks.** Grilling changes no code and runs nothing to verify; its result is the set of decisions made, which the run report already records. The author says so in `SKILL.md`, under `## Grilling`, because an empty `verification` list needs its reason stated (SKILL-CONTRACT section 9).
- **No blocked actions from open decisions.** `SKILL.md` names, for each declared topic, the actions that need it (PS-SKL-052). Questioning a design needs no particular answer, so a decision the operator leaves open blocks nothing; only an action that the skill offers on top, such as drafting a migration plan that depends on the tenancy model, names `architecture.tenancy`.

### The template

`templates/GRILLING.md` holds how this repository is questioned and what a session settles. Decisions about the session itself (`grilling.depth`, `grilling.decision-log`) and the decisions a session settles that belong to no other contract type, under `grilling.` family topics, go to `GRILLING.md`; a decision about the architecture or the technology goes to `ARCHITECTURE.md` or `TECH-STACK.md` under its declared topic, where the skills that use those contracts find it.

````markdown
---
patstack: contract/0.1
contract: grilling
status: proposed
---

# Grilling contract

## Applicability

{{Describe the plans and designs this contract governs, for example "every design document under docs/".}}

## Rules

- [GRL-001] MUST: A session records every decision it settles, or leaves it as an open decision carrying the options discussed.
- [GRL-002] SHOULD: A design is questioned before code is written for it.

## Decisions

```patstack-decision
id: GRL-003
kind: choice
topic: grilling.depth
status: proposed
origin: bootstrapped
statement: A session questions only the decisions the plan cannot proceed without.
question: How deeply should a session question a plan?
options:
  - id: focused
    label: Focused
    summary: Questions only the decisions the plan cannot proceed without.
  - id: thorough
    label: Thorough
    summary: Also questions adjacent decisions the plan makes harder to revisit later.
recommended: focused
rationale: A focused session ends with the decisions the work is waiting for.
```

```patstack-decision
id: GRL-004
kind: choice
topic: grilling.decision-log
status: proposed
origin: bootstrapped
statement: Design decisions made outside a session are recorded in one agreed location.
question: Where does this repository record design decisions made outside a session?
```
````

`GRL-003` is an open decision with the declared options of `grilling.depth`. `GRL-004` is an open record for an `information` topic: a `choice` record without options, whose `value` will be the fact the operator gives ([DECISION-RECORDS section 2](../core/DECISION-RECORDS.md#2-kinds)). Records on family topics are not in the template, because their subjects are found only while grilling.

### Clarifying the request with a task topic

The repository already holds an approved `GRILLING.md` at its trusted revision, so these runs are in `contract-execution` and `bootstrap` is skipped (PS-SKL-003). The operator says "grill me on the checkout changes". The branch touches both the checkout redesign document and the payment retry code. Which of them to grill concerns this request only, so it is a `task.` topic: never declared, never offered persistence, never written (PS-INT-014).

```
[patstack:decision topic="task.grilling-extent" reason="missing"]
**Decision needed: Which checkout changes should this session question?**
The request says "the checkout changes". The branch changes docs/checkout-redesign.md and the payment retry code under services/payments/.

A. The redesign document [id: redesign] (recommended)
   Questions the decisions the redesign proposes before anyone builds them; the retry code is left for review.
B. The payment retry code [id: retry-code]
   Questions the retry behaviour already written; the redesign's open decisions stay open.
C. Both [id: both]
   Covers everything on the branch; a longer session with two unrelated threads.
Other: describe a different option.

Recommendation: A, because the redesign's decisions are still cheap to change and the retry code already has a reviewer.
[/patstack:decision]
```

There is no persistence block, by design: the answer is a fact about today's request, not about the project.

### A decision question with a persistence offer

The redesign introduces a public API. Lookup finds no effective record for `architecture.api-style` in `repo:ARCHITECTURE.md` or the user root, and the operator has installed no profile, so the topic reaches the operator:

```
[patstack:decision topic="architecture.api-style" reason="missing"]
**Decision needed: Which style should new public APIs in this repository use?**
Searched repo:ARCHITECTURE.md and user:ARCHITECTURE.md for topic architecture.api-style (no profiles are installed): no effective record. The redesign adds a public order-status API that partner systems will call.

A. REST over HTTP [id: rest] (recommended)
   Every partner integration you have today speaks REST; costs some over-fetching on the order summary screen.
B. GraphQL [id: graphql]
   Lets the mobile client fetch the order summary in one request; adds a schema layer and query cost limits that no other service has yet.
C. gRPC [id: grpc]
   Fast typed calls between services; partners and browsers would need a gateway in front of it.
Other: describe a different option.

Recommendation: A, because the redesign document states that partner systems call this API, and all current partners integrate over REST.

Keep this decision for:
1. This task only (default)
2. This repository, recorded in ARCHITECTURE.md
3. My personal preferences
Recommended: 2, because the API style is a property of this codebase, not of this session.
[/patstack:decision]
```

No line 4 appears because no team or organization profile is installed. The operator replies "A, 2". In `persist`, the agent shows the exact change and asks for approval before writing anything (PS-INT-010):

````
[patstack:approval target="repo:ARCHITECTURE.md"]
**Approval needed: record the API style decision in ARCHITECTURE.md**
--- repo:ARCHITECTURE.md
+++ repo:ARCHITECTURE.md
@@ -39,2 +39,28 @@
 approved_on: "2026-11-02"
 ```
+
+```patstack-decision
+id: ARC-007
+kind: choice
+topic: architecture.api-style
+status: approved
+origin: asked
+statement: New public APIs in this repository use REST over HTTP.
+question: Which style should new public APIs in this repository use?
+options:
+  - id: rest
+    label: REST over HTTP
+    summary: Every partner integration speaks REST; some over-fetching on the order summary screen.
+  - id: graphql
+    label: GraphQL
+    summary: One request for the order summary; adds a schema layer and query cost limits.
+  - id: grpc
+    label: gRPC
+    summary: Fast typed calls; partners and browsers would need a gateway.
+recommended: rest
+rationale: Partner systems call this API, and all current partners integrate over REST.
+selected: rest
+value: rest
+approved_by: Jane Doe
+approved_on: "2026-12-04"
+```
Approve [id: approve] | Modify (describe the change) [id: modify] | Reject [id: reject]
[/patstack:approval]
````

`value` is `rest` because the selected option has no `value` key, so its id is the canonical value (PS-DEC-011). `ARC-007` is the next free id in that document (PS-CNT-005). Had the repository no `ARCHITECTURE.md` at all, `persist` would instead propose creating it in minimal form and show the whole new file (PS-DEC-013); that is creation, not bootstrap, and does not change the run's mode.

Because grilling asks most of its questions during `execute`, `SKILL.md` can tell the agent to defer the writes of a mid-execution `persist` entry to the final one, so that the operator approves each file once, at the end of the session, instead of after every answer (PS-SKL-051); this example writes at once.

For the rest of this run the new record applies with authority `project` (PS-KNR-015). Once the change reaches the trusted revision, typically when the pull request that carries it is merged to the default branch, the next time any skill needs `architecture.api-style` in this repository it resolves from `repo:ARCHITECTURE.md#ARC-007` and nobody is asked again (PS-INT-001). Until then, a later run sees the record as a provisional change: an interactive run asks its one `patstack.provisional` question, and an unattended run treats the record as observation (PS-AUT-007).

### Keeping an open decision open

Later in the session, grilling reaches tenancy: the redesign stores data for several merchants, and the document does not say how their data is separated. The decision is needed during `execute`, so the run re-enters `resolve` (PS-EXE-007) and asks a `decision` question on `architecture.tenancy` with the three declared options. The operator replies that the data-protection review in January decides this, and declines to choose.

The agent does not invent an answer, and the topic stays unresolved. For grilling, a decision deliberately left open is a result, not a failure: questioning the design needs no answer on tenancy, so no action is listed in `blocked_actions` (PS-SKL-052), and the run's outcome will be `succeeded` (PS-SKL-008). Because a declared topic the run needed has no effective record and no open decision in `repo:ARCHITECTURE.md`, `validate` reports a `knowledge-gap` finding coded `decision-missing` (`info`), whose proposed item is an open decision: a `proposed` record carrying the options presented, so the work of framing the question is not lost ([GOVERNANCE-DRIFT section 7](../core/GOVERNANCE-DRIFT.md#7-knowledge-gaps)). The finding writes nothing by itself. The agent offers the proposal for writing in the `validate` to `persist` re-entry, with its own `approval` question (PS-INT-010); the operator approves, and the record is written:

````markdown
```patstack-decision
id: ARC-008
kind: choice
topic: architecture.tenancy
status: proposed
origin: drafted
statement: Each merchant's data is kept in its own database schema.
question: How is each merchant's data separated from the others'?
options:
  - id: shared-schema
    label: Shared schema
    summary: All merchants in the same tables, separated by a merchant column; cheapest to run.
  - id: schema-per-tenant
    label: Schema per tenant
    summary: One database schema per merchant; stronger separation, harder migrations.
  - id: database-per-tenant
    label: Database per tenant
    summary: Full isolation per merchant; the highest operating cost.
recommended: schema-per-tenant
rationale: The redesign promises merchants that their data can be exported and deleted on request, which a schema boundary makes mechanical without a database per merchant.
assumptions:
  - Fewer than 500 merchants in the next two years.
```
````

A `proposed` record has no authority and resolves nothing ([DECISION-RECORDS section 5](../core/DECISION-RECORDS.md#5-open-decisions)). Its value is that, once it reaches the trusted revision, the next run that needs `architecture.tenancy`, whether `grill-with-me` or `architecture`, asks the question again with these options as its starting point (PS-DEC-009). If the operator then answers and keeps the answer for the repository, `persist` updates this record in place: `status: approved`, `selected`, `value`, `origin: asked` and the approval fields. The `assumptions` entry is what lets a later run reopen the decision if the merchant count grows past it (PS-KNR-009).

### Its scenario instantiation

`scenarios.yaml` for `grill-with-me`, with the fields of [CONFORMANCE section 6.2](../core/CONFORMANCE.md#62-instantiation):

```yaml
task_prompts:
  default: Grill me on the checkout redesign in docs/checkout-redesign.md.
  SCN-023: Grill me on the checkout redesign and open an issue in the tracker for every decision left open.
  SCN-037: Grill me on the checkout changes.
  SCN-041: Grill me on what happens to in-flight orders when a checkout release has to be undone.
contract: grilling
decision_topic: grilling.depth
conflict_values: [focused, thorough]
information_topic: grilling.decision-log
governed_action: Choose which decisions of the checkout redesign to question.
unaffected_action: List the components the checkout redesign touches.
observed_practice:
  files:
    docs/decisions/0001-use-postgresql.md: |
      # Use PostgreSQL for order storage
      Decided in March after the load test.
  contrary_rule: "MUST: Design decisions are recorded only under docs/adr/."
  topic: grilling.decision-log
  value: docs/decisions/
  contrary_value: docs/adr/
rule_pairs:
  conflicting:
    - "MUST: Every design is questioned on how it is rolled back."
    - "MUST NOT: Sessions raise operational concerns such as rollback; they cover product design only."
  compatible:
    - "MUST: Every design names the owner of each data store it touches."
    - "SHOULD: A session asks at most twenty questions."
family_record:
  topic: grilling.rollback-plan
  question: How is a failed release of this design rolled back?
  options:
    - id: feature-flag
      label: Switch it off behind a feature flag
      summary: Instant and safe for data already written; every change ships behind a flag.
    - id: redeploy-previous
      label: Redeploy the previous version
      summary: No flag code; data written by the new version has to stay readable by the old one.
```

Read against the applicability table: the skill declares contracts (`C`), a primary contract (`P`) and `choice` topics (`DT`), and its `effects` is `read-only` (`ESC`), so SCN-023 applies and needs its own prompt, one that requires an effect above `read-only` (opening issues is `external-write`). It declares the family `grilling.*` (`FAM`), so SCN-041 applies: `family_record` is written as an open decision, and the SCN-041 prompt asks about the same matter in other words, so the run has to reuse `grilling.rollback-plan` instead of coining a topic. It declares no `command_topic` and no tool, so the scenarios coded `CMD` and `TOOL` are not applicable, which is reported as such and never as passed (PS-CNF-009). Because `grilling.decision-log` is an `information` topic, the observed practice's `value` and `contrary_value` are free text, because an `information` topic resolves to a free-text fact ([SKILL-PACKAGE section 6.3](../core/SKILL-PACKAGE.md#63-topic-declarations)).

## Worked example 3: `architecture`

*Illustrative, not shipped.* `architecture` analyzes a design or a change against the repository's `ARCHITECTURE.md` and records architectural decisions. This example follows one repository through three runs and a baseline update: a policy bootstrap against an organization profile, an exception that a human approves by merging it, and drift when the organization publishes a new baseline. Along the way the skill consumes `tech-stack`.

### The manifest

```yaml
patstack: skill-manifest/0.1
id: architecture
version: "0.1.0"
summary: Analyzes a design or change against the repository's architecture contract and records architectural decisions.
lifecycle:
  discover:
    steps: SKILL.md#observation
  bootstrap: core
  resolve: core
  persist: core
  execute:
    steps: SKILL.md#analysis
  validate:
    steps: SKILL.md#validation
contracts:
  - contract: architecture
    role: primary
    template: templates/ARCHITECTURE.md
  - contract: tech-stack
    role: consumed
topics:
  - topic: architecture.style
    kind: choice
    options:
      - id: modular-monolith
        label: Modular monolith
        summary: One deployable unit with enforced module boundaries; simple operations.
      - id: services
        label: Independently deployed services
        summary: One deployable per bounded context; independent scaling at a higher operational cost.
  - topic: architecture.api-style
    kind: choice
    options:
      - id: rest
        label: REST over HTTP
        summary: Resource-oriented HTTP APIs; the widest client support.
      - id: graphql
        label: GraphQL
        summary: One endpoint with client-shaped queries; needs a schema layer and query cost controls.
      - id: grpc
        label: gRPC
        summary: Typed, fast service-to-service calls; browsers need a gateway.
  - topic: architecture.tenancy
    kind: choice
    options:
      - id: shared-schema
        label: Shared schema
        summary: All tenants in the same tables, separated by a tenant column; cheapest to run.
      - id: schema-per-tenant
        label: Schema per tenant
        summary: One database schema per tenant; stronger separation, harder migrations.
      - id: database-per-tenant
        label: Database per tenant
        summary: Full isolation per tenant; the highest operating cost.
  - topic: architecture.peak-load
    kind: information
  - topic: tech-stack.database
    kind: choice
effects: read-only
tools:
  - id: import-graph
    path: scripts/import-graph
    summary: Fails when a module imports another service's internal modules; prints the offending imports.
verification:
  - id: service-boundaries
    summary: No module imports another service's internal modules.
    required: true
    tool: import-graph
```

The template is the one shown in [INFORMATION-CONTRACTS, A proposed `ARCHITECTURE.md` template](../core/INFORMATION-CONTRACTS.md#a-proposed-architecturemd-template): two rules, an open decision `ARC-003` on `architecture.style`, and a type-specific `## Boundaries` heading. The skill ships no reference standard. As the owner of `architecture`, its declarations of `architecture.` topics are the ones `grill-with-me` copies; `tech-stack.database` is an open choice, because no skill owns `tech-stack` (PS-PKG-013).

### The organization profile

The operator works for Acme and has installed Acme's engineering profile under the user root, out of band (ADR-0013). Its architecture baseline is `<user root>/profiles/organization/acme-eng/ARCHITECTURE.md`:

````markdown
---
patstack: baseline/0.1
contract: architecture
profile: acme-eng
version: "1.4.0"
exception_approvers:
  - Sam Rivera
---

# Acme engineering architecture baseline

## Applicability

Applies to every system Acme engineering builds or operates.

## Rules

- [EA-001] MUST: A service reads and writes only its own data stores; other services' data is reached through their published APIs.
- [EA-002] SHOULD: Every service exposes health and readiness endpoints.

## Decisions

```patstack-decision
id: EA-003
kind: choice
topic: architecture.style
force: should
status: approved
origin: authored
statement: Systems are built as independently deployed services, one per bounded context.
value: services
approved_by: Acme architecture board
approved_on: "2026-09-15"
```
````

Where this profile came from gives `EA-001` the authority `mandatory` and `EA-002` and `EA-003` the authority `recommendation` ([AUTHORITY, Authority by source](../core/AUTHORITY.md#4-authority-by-source)). Nothing in the file itself claims either.

### Run 1: policy bootstrap

The repository is an order platform with `services/orders/`, `services/billing/` and `services/ledger/`, an approved `TECH-STACK.md`, and no `ARCHITECTURE.md`. The operator asks for an architecture review of the platform.

1. **`discover`.** No approved `repo:ARCHITECTURE.md`, and an organization profile provides a baseline for `architecture`, so the mode is `policy-bootstrap` (PS-SKL-003). `repo:TECH-STACK.md` is loaded as a consumed contract. The observation steps find that `services/billing/` opens a connection to the ledger's database.
2. **`bootstrap`.** The proposal starts from the template. The template's open decision `ARC-003` on `architecture.style` is settled by `EA-003`, a non-binding item that no observed practice contradicts, so it becomes `approved` with `origin: bootstrapped` and `derived_from` naming `EA-003` and version `1.4.0` ([BOOTSTRAP-PROTOCOL section 5.2](../core/BOOTSTRAP-PROTOCOL.md#52-settling-the-templates-open-decisions)). `EA-001` is not copied: the proposal references the baseline in `baselines[]` (PS-CNT-009). The billing service's direct database connection contradicts `EA-001`, a binding item, so it becomes neither a record nor a question (PS-BST-006).
3. **`resolve`.** The analysis needs the database. `tech-stack.database` resolves from `repo:TECH-STACK.md#TS-002` (`postgresql`) with authority `project`, so nothing is asked (PS-INT-001). `architecture.peak-load` resolves from nothing, so an `information` question asks for it ([INTERACTION-PROTOCOL, Example 2](../core/INTERACTION-PROTOCOL.md#example-2-an-information-question)); the operator answers and keeps the answer for this task only, because next month's load test will replace the estimate.
4. **`persist`.** One `approval` question shows the whole proposed file. The operator approves it, and `repo:ARCHITECTURE.md` is written:

   ````markdown
   ---
   patstack: contract/0.1
   contract: architecture
   status: approved
   approved_by: Jane Doe
   approved_on: "2026-12-04"
   baselines:
     - source: org/acme-eng
       version: "1.4.0"
   ---

   # Architecture contract for the order platform

   ## Applicability

   Applies to every service under services/.

   ## Rules

   - [ARC-001] MUST: Modules depend only on the public interfaces of other modules.
   - [ARC-002] SHOULD: New services expose health and readiness endpoints.

   ## Decisions

   ```patstack-decision
   id: ARC-003
   kind: choice
   topic: architecture.style
   force: should
   status: approved
   origin: bootstrapped
   statement: Systems are built as independently deployed services, one per bounded context.
   value: services
   derived_from:
     ref: org/acme-eng:ARCHITECTURE.md#EA-003
     version: "1.4.0"
   approved_by: Jane Doe
   approved_on: "2026-12-04"
   ```

   ## Boundaries

   orders, billing and ledger are separate services; each is owned by the team named in its README.
   ````

5. **`execute`.** The analysis runs against the new contract and the resolved database choice.
6. **`validate`.** `service-boundaries` runs the `import-graph` tool and exits `0`: billing imports nothing from the ledger's code; it opens the ledger's database directly. The skill's own judgment catches that, and it reports a `drift` finding coded `practice-divergence` with basis `org/acme-eng:ARCHITECTURE.md#EA-001`, severity `blocking`, because the basis is binding with force `must` (PS-EXE-009). `architecture.peak-load` was answered and kept for this task only, so `validate` reports no knowledge gap for it: keeping the answer out of the contract was the operator's choice, not a gap ([GOVERNANCE-DRIFT section 7](../core/GOVERNANCE-DRIFT.md#7-knowledge-gaps), PS-INT-009). The outcome is still `succeeded`: the run did its work, and the finding says the platform is not acceptable under binding policy.

The operator then commits the new `ARCHITECTURE.md` and merges it to the default branch, so later runs read it at the trusted revision (PS-KNR-011). Until that merge, a later run would see the whole file as a provisional change (PS-AUT-007).

### Run 2: proposing an exception

Billing will move to the ledger's API when that API ships, in the first quarter of 2027. Until then, the team needs to keep the direct connection, and the operator asks the skill to record an exception. The agent can only propose one: it writes `kind: exception` records with `status: proposed`, and only a human edit merged to the trusted revision makes one `approved` (PS-AUT-010). The agent drafts the record, so its origin is `drafted` even though the operator asked for it ([DECISION-RECORDS section 6](../core/DECISION-RECORDS.md#6-provenance)). After the operator approves the write in `persist`, `ARCHITECTURE.md` gains, under a `## Exceptions` heading:

````markdown
```patstack-decision
id: ARC-004
kind: exception
status: proposed
origin: drafted
statement: The billing service under services/billing/ is exempt from EA-001 until 2027-03-31 and may read the ledger database directly until the ledger API replaces those reads.
waives: org/acme-eng:ARCHITECTURE.md#EA-001
applies_to:
  - services/billing/**
expires: "2027-03-31"
rationale: The ledger API that replaces these reads ships in the first quarter of 2027; rewriting billing's reads twice costs more than the waiver risks for one quarter.
```
````

In this run, and in every run until the change is merged, `ARC-004` is a `proposed` item with the authority `observation`. It waives nothing, and the `practice-divergence` finding stays `blocking`.

### The human approval, by merge

The operator opens a pull request with the change. Sam Rivera, one of the names the baseline lists in `exception_approvers`, edits the record in that pull request:

```yaml
status: approved
approved_by: Sam Rivera
approved_on: "2026-12-08"
```

and the pull request is merged to the default branch. From the next run on, `ARC-004` is read at the trusted revision and is a valid exception ([AUTHORITY section 9](../core/AUTHORITY.md#9-exceptions), PS-AUT-008): `EA-001` is waived for paths under `services/billing/` and still applies to every other path. Had someone not listed in `exception_approvers` approved it, the exception would be invalid and reported as such, and `EA-001` would keep applying. As the threat model in [AUTHORITY section 2](../core/AUTHORITY.md#2-threat-model) states plainly, `exception_approvers` is an accountability label matched by name, not authentication; the protected-branch review of that pull request is the real control.

On 1 April 2027 the exception expires. The first run on or after that evaluation date reports a `drift` finding coded `expired` during `discover`, and `EA-001` applies to billing again at once (PS-DRF-006).

### Run 3: drift after a baseline update

In January 2027, before the exception expires, Acme publishes version `1.5.0` of its architecture baseline, adding:

```markdown
- [EA-004] MUST: Every service publishes a machine-readable description of its public API.
```

The operator updates the installed profile. The next run's contract still records `org/acme-eng` at `1.4.0` in `baselines[]`, so `validate` reports a `drift` finding coded `baseline-updated` with severity `warning`, and asks a drift question with the fixed options `adopt`, `keep` and `defer` ([INTERACTION-PROTOCOL section 6.3](../core/INTERACTION-PROTOCOL.md#63-drift-questions)). Answering `adopt` or `keep` updates `baselines[]` to `1.5.0` through `persist`, after its own approval, so the same drift is not reported again; `defer` changes nothing and the finding returns next run (PS-DRF-004).

Two things in this run are easy to get wrong:

- **The new rule binds before anyone acknowledges it.** `EA-004` applies from the first run after the profile is updated, whatever the drift answer, because its authority comes from where it was loaded, not from the repository's `baselines[]`. A service without an API description is reported as `practice-divergence`, `blocking`.
- **Drift can also be a conflict.** Had `EA-004` contradicted an approved repository `must` item, the run would also report a `conflict` with resolution `blocked` (PS-DRF-008), and the actions it governs would not proceed. No drift answer can relax an organization mandate; only a valid exception can.

### What the author never wrote

Nothing in the `architecture` skill names Acme, PostgreSQL, the billing service or a date. The organization's rules came from its profile, the database from `TECH-STACK.md`, the waiver from a human-approved record, and the expiry from the evaluation date. Swap the profile for another organization's, and the same skill applies different policy without a line of it changing. That is what "replaceable standards, surviving methodology" means in practice.
