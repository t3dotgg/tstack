# Skill Package

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-PKG
- Depends on proposed ADRs: ADR-0006, ADR-0008, ADR-0009, ADR-0010, ADR-0013, ADR-0014, ADR-0015, ADR-0016, ADR-0017, ADR-0022

## Purpose

*Informative.* This document defines what a Pat Stack skill is on disk and how it reaches an agent: the files a skill package holds, the meaning of every field of the skill manifest, how a skill declares the information contracts and topics it works with, how the core instruction block travels with the skill and fixes the core in force, how versions are compared, and what adapters can and cannot change.

A skill is a reusable procedure; the project-specific knowledge it works from lives in information contracts in the repositories it works on ([SKILL-CONTRACT](SKILL-CONTRACT.md) section 1). The package is therefore everything that is the same for every repository, and nothing that differs between them. Policy lives with the work; procedure lives with the worker.

## Scope

This document owns:

- the skill package layout (section 1) and installation independence (section 2);
- the relationship between `SKILL.md` and the Agent Skills format (section 3);
- the semantics of every skill manifest field (section 4); the structure is `schemas/skill-manifest.schema.json`;
- lifecycle extensions (section 5);
- information contract roles, topic declarations, templates and reference standards as package contents (section 6);
- effects, tool and verification declarations (sections 7 and 8);
- core instruction delivery (section 9);
- the compatibility rule and the core in force (section 10);
- adapter constraints (section 11);
- the boundary between `skills/` and `reference/` (section 12).

It cites and does not restate:

- the lifecycle, operating modes, outcome rule and author obligations ([SKILL-CONTRACT](SKILL-CONTRACT.md));
- the authority of reference standards and of every other source (PS-AUT-002, [AUTHORITY](AUTHORITY.md));
- effects enforcement, the command rule, core reads and tool conventions (PS-EXE-005, PS-EXE-006, PS-EXE-011, PS-EXE-012, [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md));
- the formats of templates and baselines, and the heading slug rule ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md));
- discovery, effective baselines and the handling of incompatible documents (PS-KNR-012, PS-KNR-019, [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md));
- the scenario instantiation file ([CONFORMANCE](CONFORMANCE.md) section 6).

## Conventions

Normative language, requirement IDs, verification tags, proposed markers and data conventions follow [core/README.md](README.md#conventions). Terms are defined in [GLOSSARY](GLOSSARY.md). Machine identifiers are spelled exactly as in `schemas/common.schema.json`.

## 1. Package layout

A skill package is one directory holding one skill. This layout is owned here; other documents cite it.

```
skills/<skill-id>/
  SKILL.md                    required; Agent Skills front matter: name (= id), description; contains the patstack-core block
  patstack.yaml               required skill manifest (filename proposed, ADR-0008)
  templates/<CONTRACT>.md     template of the primary contract (status: proposed)
  references/<CONTRACT>.md    optional reference standards (kind baseline, profile = skill id, own version)
  scripts/                    optional deterministic tools declared in the manifest
  scenarios.yaml              scenario instantiation (CNF; optional in core 0.1, required for a conformance claim)
```

The same layout applies wherever the package is installed (user, organization or host-plugin level, PS-PKG-012); `skills/<skill-id>/` is its location in this repository.

Paths in the layout have three different standings:

- `SKILL.md` and `patstack.yaml` have fixed names and sit at the package root (PS-PKG-001).
- A reference standard's path is fixed by its contract type: `references/<CONTRACT>.md`, where `<CONTRACT>` is the upper-cased contract type ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) section 9.1). A package therefore ships at most one reference standard per contract type, which is what lets the baseline source `skill/<skill-id>` and a contract type identify exactly one baseline.
- The template path and tool paths are whatever the manifest declares (sections 6 and 7); `templates/` and `scripts/` are the conventional locations. `scenarios.yaml` is defined by [CONFORMANCE](CONFORMANCE.md) section 6.

The core reads only `SKILL.md`, `patstack.yaml`, `scenarios.yaml` and the files the manifest names (the template, the reference standards, the files named by `steps` paths and the declared tools). Every other file in the package, such as a supporting file that a declared tool loads or a file an adapter adds (section 11), carries no Pat Stack meaning.

**PS-PKG-001** [static] A skill package MUST contain, at its root, the skill instructions file `SKILL.md` and a skill manifest named `patstack.yaml`. (proposed: ADR-0008)

## 2. Installation independence

A skill package is installed once per machine or per host and used in every repository the operator works on. It is never copied into each repository under work, because repositories hold only information contracts: what a repository decides lives in its `<CONTRACT>.md` files, and what a skill does lives in its package.

| Installation level | Who places the package | Typical use |
|---|---|---|
| User | The operator, in a directory their agent host loads skills from | Personal skills, and skills under development |
| Organization | An organization's distribution channel, installed by the operator | Skills an organization standardizes on |
| Host plugin | An adapter, packaging the skill as a plugin of one agent host | Distribution through a host's own plugin mechanism (section 11) |

A skill reads repository content as the subject of its task and, in `discover`, as observations ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) section 3, step 7). That is not a dependency on the repository. What PS-PKG-012 rules out is a package that needs a repository to hold anything other than its declared information contracts to work: a configuration file, a copy of the skill, a script the steps call, or a directory convention of its own.

The package's trust is assigned by location (PS-AUT-006), and its reference standards reach a run only as PS-KNR-012 allows.

**PS-PKG-012** [static] A skill package MUST be installable at user, organization or host-plugin level and MUST NOT depend on living in the repository under work; its paths, `steps` sections and tool arguments MUST NOT reference a `repo:` path other than the file of a declared information contract (repositories hold only information contracts). (proposed: ADR-0009)

## 3. `SKILL.md` and Agent Skills compatibility

`SKILL.md` is the skill instructions file: the agent-facing Markdown file that an agent host loads. It follows the Agent Skills format, an open, vendor-neutral format implemented by several agent hosts (ADR-0017), so the same file works in every host that implements it without translation.

Front matter:

| Field | Value | Purpose |
|---|---|---|
| `name` | The manifest `id`, which also equals the package directory name (PS-PKG-003). | The identity hosts use to list and invoke the skill. Every `kebab-id` is also a valid Agent Skills name. |
| `description` | Text derived from the manifest `summary`, extended where useful with when to use the skill. | The text hosts use to decide when to load the skill. |

Other fields defined by the Agent Skills format can appear. Fields that only one host understands are vendor data and belong to an adapter (PS-PKG-009).

Body:

- the core instruction block of the core version the manifest declares (section 9);
- the skill's own procedure, in sections that the manifest's `steps` anchors name (section 5), for example `## Execution` and `## Validation`;
- when the manifest declares an empty `verification` list, the reason no verification check exists ([SKILL-CONTRACT](SKILL-CONTRACT.md) section 9).

`SKILL.md` is always the entry point of a package. The manifest has no field to name a different one.

**PS-PKG-003** [static] The manifest `id` MUST equal the package directory name and the `name` in the front matter of `SKILL.md`. (proposed: ADR-0017)

## 4. The manifest, field by field

The skill manifest is the machine-readable declaration of a skill: what a program needs to know about the skill without asking an LLM to read `SKILL.md`. It is the file `patstack.yaml` at the package root, written in the Pat Stack YAML subset (PS-GEN-008). Because JSON text is also YAML 1.2, a manifest written as JSON is valid content for the same file; serialization never changes validity (valid fixture `skill-manifest/004-json-form.json`).

`schemas/skill-manifest.schema.json` defines the structure. This section defines what each field means. "Req" is R (present in every manifest), O (can be omitted) or C (conditional, as stated).

| Field | Type | Req | Allowed values | Meaning |
|---|---|---|---|---|
| `patstack` | string | R | `schema-tag-skill-manifest` | The kind `skill-manifest` and the core version the skill implements (PS-GEN-007). That core version equals the version of the core instruction block the package carries (PS-PKG-007). |
| `id` | string | R | `kebab-id` | The skill id; equals the directory name and the `SKILL.md` `name` (PS-PKG-003). It is also the profile of the skill's reference standards and the `<skill-id>` of the baseline source `skill/<skill-id>`. |
| `version` | string | R | `semver` | The skill's release version. It is independent of the core version and of the versions of the skill's reference standards. |
| `summary` | string | R | 1 to 280 characters | One-line purpose. Adapters reuse it as the vendor description. |
| `lifecycle` | object | R | exactly the six stage keys, each present; closed | How each stage is implemented (section 5). |
| `lifecycle.discover`, `lifecycle.bootstrap`, `lifecycle.validate` | string or object | R | `"core"`, or `{steps: steps-path}` | `core`: the shared core procedure only. Object: the core procedure plus the skill's steps at that path; for `discover`, observation steps only. |
| `lifecycle.resolve`, `lifecycle.persist` | string | R | `"core"` only | Resolution and approval are never extended (PS-PKG-014). |
| `lifecycle.execute` | object | R | object form only; `steps` present | The specialization: what the skill actually does. |
| `contracts` | array | R | can be empty; items closed; unique by `contract` | The information contract types the skill reads or persists into (section 6). |
| `contracts[].contract` | string | R | `contract-type` | The contract type. The filename derives from it (PS-CNT-002); no path is declared. |
| `contracts[].role` | string | R | `contract-role` | `primary`: the one contract the skill bootstraps, whose repository-scope copy selects the mode (PS-SKL-003). `consumed`: read, and written into only through `persist`, never bootstrapped. At most one `primary` (PS-PKG-005). |
| `contracts[].template` | string | C | `rel-path`; present if and only if `role` is `primary` | The template from which bootstrap builds the proposed primary contract. |
| `topics` | array | R | can be empty; items `{topic, kind, options}`; unique by `topic` | Every topic the skill can ask or resolve, singly or through a topic family, except `task.` and `patstack.` topics (PS-PKG-013, section 6). |
| `topics[].topic` | string | R | `topic`, or a topic family `<contract-type>.*` whose `kind` is `choice` or `information` and which has no `options`; the prefixes `task.` and `patstack.` are rejected | The dotted key the declaration covers, or with `.*` every topic of one contract type (section 6.3). |
| `topics[].kind` | string | R | `topic-kind` | `choice`: resolves to a selected value. `command`: resolves to an argv. `information`: resolves to a free-text fact, stored as a `choice` record without options. |
| `topics[].options` | array | O | 2 to 5 items of `option`, unique `id`s; only when `kind` is `choice` | The declared alternatives. An option's `value` is the canonical machine value a `choice` record stores when it is selected; without one, the option `id` is the value (PS-DEC-011). |
| `reference_standards` | array | O | unique `rel-path` items | Baselines shipped with the skill (section 6). |
| `effects` | string | R | `effects` | The maximum side effect of `execute` (section 7). |
| `tools` | array | O | items `{id: kebab-id, path: rel-path, summary: 1 to 280 characters}`, all three present; unique `id` | Deterministic tools shipped in the package (section 7). |
| `verification` | array | R | can be empty; items `{id: kebab-id, summary, required: boolean, tool, command_topic}` with `id`, `summary` and `required` present; `tool` and `command_topic` never both present | Checks run in `validate` (section 8). |
| `x-*` | any | O | | Extensions without governance effect (PS-GEN-009, PS-GEN-013). |

Deliberately absent. The manifest is a closed object, so each of these is a schema violation, and each has a reason:

| Absent field | Why |
|---|---|
| any `interaction` block (minimum options, recommendation, approval before persistence, reuse of decisions) | These are core invariants. No manifest can configure them (PS-SKL-010); invalid fixture `skill-manifest/004-interaction-block`. |
| any `validation` booleans (check core version compatibility, detect drift, report evidence) | Also invariants; every run does all three. |
| `replaceable` | Every reference standard is replaceable by an installed profile (PS-KNR-012); there is nothing to declare. |
| `authority`, `scope`, `mandatory` | Authority is derived from location and force, never declared (PS-AUT-002). |
| `contracts[].path` | The filename derives from the contract type (PS-CNT-002) and the location from the scope (PS-DEC-006). |
| `contracts[].required` | A missing consumed contract is a knowledge gap, never a failure (PS-KNR-017); a missing primary contract selects a bootstrap mode (PS-SKL-003). |
| `contracts[].type` | The key is `contract` everywhere. |
| `schema_version`, `contract_version` | Replaced by the schema tag `patstack` (PS-GEN-007). |
| `entry` | The entry point is always `SKILL.md`. |

Rules that JSON Schema cannot express are static checks ([CONFORMANCE](CONFORMANCE.md) section 2): `steps` anchors resolve and paths contain no `..` segment (CHK-005); the template validates (CHK-007); each reference standard validates (CHK-008); verification references resolve (CHK-009); topic declarations hold (CHK-014); no `repo:` reference beyond declared information contracts (CHK-016).

**PS-PKG-002** [static] The skill manifest MUST validate against `schemas/skill-manifest.schema.json`. (proposed: ADR-0008)

**PS-PKG-004** [static] Every path in the skill manifest MUST be relative, MUST stay inside the package and MUST resolve to an existing file; every `steps` anchor MUST resolve to a heading of the named file by the heading slug rule of [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) section 2. (proposed: ADR-0006, ADR-0008)

## 5. Lifecycle extensions

Every run passes through the six stages `discover`, `bootstrap`, `resolve`, `persist`, `execute` and `validate`, defined by [SKILL-CONTRACT](SKILL-CONTRACT.md) section 3. The manifest's `lifecycle` map says, for each stage, whether the skill runs only the core procedure (`core`) or adds its own steps (`{steps: <steps-path>}`).

A `steps-path` is a package-relative path, optionally followed by `#` and a heading slug: `SKILL.md#execution` names the section of `SKILL.md` whose heading slugs to `execution`; `steps/validate.md` names a whole file. The named section runs from its heading to the next heading of the same or a higher level.

| Stage | Accepts `steps` | What added steps can do | What they never do |
|---|---|---|---|
| `discover` | yes, observation steps only | Inspect repository content and record observations (discovery order step 7) | Load or rank knowledge sources, select the mode, ask questions |
| `bootstrap` | yes | Add skill-specific inspection and enrich the proposal | Write anything (PS-BST-002) or ask anything (PS-SKL-006) |
| `resolve` | no, always `core` | | |
| `persist` | no, always `core` | | |
| `execute` | yes, and the object form is the only form | Perform the skill's actual work against resolved knowledge (PS-EXE-007) | Write knowledge (PS-SKL-005) |
| `validate` | yes | Run the skill's verification and report knowledge gaps and drift | Treat a check's status as anything other than its tool evidence (PS-EXE-004) |

Added steps add work; they never remove, reorder or replace core steps ([SKILL-CONTRACT](SKILL-CONTRACT.md) section 9). `resolve` and `persist` are closed to extension because they are where lookup, questions, approvals and writes happen: a skill that could extend them could reinvent resolution or approval in its own words.

A skill with no primary contract still declares `lifecycle.bootstrap`, because all six keys are required; `core` is the sensible value, since the stage is always `skipped` with `no-primary-contract` (PS-BST-001) and steps declared for it never run.

**PS-PKG-014** [static] `lifecycle.resolve` and `lifecycle.persist` MUST be `core`; a manifest MUST NOT declare `steps` for any stage other than `discover` (observation steps only), `bootstrap`, `execute` and `validate`. (proposed: ADR-0008)

## 6. Contracts, topics, templates and reference standards

### 6.1 Contract roles

A skill and an information contract form a counterpart pair: `code-review` works from `REVIEW.md`, `architecture` from `ARCHITECTURE.md`. The manifest's `contracts[]` declares every contract type the skill reads or persists into, with its role:

- The **primary contract** is the one the skill bootstraps. Its repository-scope copy alone selects the operating mode (PS-SKL-003), and a skill that has one supports all three modes (PS-SKL-004). A skill has zero or one.
- A **consumed contract** is one the skill reads, and into which `persist` can record an answer the operator keeps; when it does not exist at the chosen scope, `persist` proposes creating it in minimal form, which is creation, not bootstrap (PS-DEC-013). A skill can consume any number.

The filename of each declared information contract derives from its type (PS-CNT-002), and its location from the scope (PS-DEC-006). A skill does not declare the contract types of organization baselines it merely has to respect: every installed organization baseline loads in every run, and the `must` items of undeclared types constrain `execute` (PS-KNR-016).

### 6.2 Templates

The primary contract entry names a template: an information contract with `status: proposed`, of the declared contract type, from which bootstrap builds the proposed primary contract (PS-BST-002). Its format, including placeholders and type-specific headings, is defined in [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) section 11. Every topic used by a record in the template is a declared topic (PS-PKG-013).

**PS-PKG-005** [static] At most one entry of `contracts[]` MUST have `role: primary`; the primary entry MUST name a template that validates as an information contract with `status: proposed` and the declared contract type. (proposed: ADR-0006, ADR-0008)

### 6.3 Topic declarations

A topic is the dotted key `<contract-type>.<subject>` that a choice or command record answers, and on which reuse, conflict detection and drift operate; the subject is one kebab-case segment. The manifest's `topics[]` lists every topic the skill can ask or resolve, so that a program can tell, without reading `SKILL.md`, which questions a skill can raise and which records it can use.

- The prefix before the first dot is a declared contract type, and fixes the file the topic's records live in (PS-DEC-005).
- `kind` fixes what the topic resolves to: a selected value (`choice`), an argv (`command`), or a free-text fact (`information`).
- A `choice` topic can declare 2 to 5 options. A question on that topic then uses the declared option ids (PS-INT-003), and a record that selects one stores the option's canonical value (PS-DEC-011). An option that has a `value` key has that value, even when it is `null`; an option without one has its `id` as the value.
- A `choice` topic without declared options is an open choice: the agent builds options for the situation, and the record stores the selected option's value.
- **Topic families.** A skill that finds some of its questions only at run time, such as an interrogation whose questions depend on the design under discussion, declares a topic family: an entry whose `topic` is `<contract-type>.*`, whose `kind` is `choice` or `information`, and which has no options. Every topic `<contract-type>.<subject>` then counts as declared for that skill, with the family's kind and, for `choice`, as an open choice; a topic declared on its own keeps its own declaration. Before it uses a family topic that nothing in the run has used yet, the agent looks for an existing record of the family that asks the same thing and reuses its topic (PS-INT-052), so that one question does not accumulate several topics, and a kept answer is found again by the next run.
- Topics that start with `task.` concern the current request only and are never declared (PS-INT-014). Topics that start with `patstack.` are reserved for the core (the `patstack.provisional` question of PS-AUT-007, and framework ADRs).

Several skills can declare the same topic, typically on a shared contract type such as `architecture` or `tech-stack`. Agreement needs a reference point, so each contract type has an owner: the skill whose manifest declares that type with `role: primary`. The owner's declarations of the type's topics and families are the reference; any other skill that declares one of them copies the owner's declaration verbatim (the same `kind`, the same option ids, and the same `value` for each option, or no `value` where the owner has none), and declares no family of that type that the owner does not declare. A record written by one skill then stores the same canonical value and resolves the topic for every other; two declarations that agreed on ids but not on values would turn one answer into two different stored values and a false conflict (PS-DEC-011). While a contract type has no owning skill, as `tech-stack` has none among the reference skills, its `choice` topics are declared only as open choices, without options, so that no two skills can disagree on them. CHK-015 checks each package against the owner's manifest.

Changing the option ids or option values of a declared topic invalidates the agreement other skills rely on and leaves existing records holding ids or values that no longer match; a skill release that does so is a breaking change in its SemVer `version`.

**PS-PKG-013** [static] The manifest `topics[]` MUST declare every topic the skill can ask or resolve, singly or through a topic family `<contract-type>.*` whose `kind` is `choice` or `information` and which declares no options, except `task.` and `patstack.` topics; each declared topic's or family's prefix MUST be a declared contract type; a `choice` topic with options MUST declare their ids; the skill whose `role: primary` is a contract type owns that type's topic declarations, and any other skill MUST copy the owner's declaration verbatim (kind, option ids and option values) and MUST NOT declare a family of that type that the owner does not declare; a `choice` topic of a contract type that has no owning skill MUST be declared without options (checked per package against the owner's manifest, CHK-015). (proposed: ADR-0008)

### 6.4 Reference standards

A reference standard is a baseline shipped inside the skill package as a default for one contract type. It lets a skill give useful recommendations to a repository whose operator has installed no standards profile, and it is replaceable without rewriting the skill.

- It is a baseline document ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) section 9) whose `profile` is the skill `id`, whose `contract` is a declared contract type, and whose `version` is its own SemVer version, independent of the skill version.
- It lives at `references/<CONTRACT>.md` ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) section 9.1) and is listed in `reference_standards[]`. Its baseline source is `skill/<skill-id>`, and its path token is `skill/<skill-id>:references/<CONTRACT>.md`.
- It applies only when no installed organization or team profile provides a baseline for its contract type (PS-KNR-012), and never above the authority the authority-by-source table gives it (PS-AUT-002). It never selects `policy-bootstrap` ([SKILL-CONTRACT](SKILL-CONTRACT.md) section 4).
- A raw bootstrap proposal lists it in `baselines[]` with its own version (PS-BST-008), so a later release of the reference standard is reported as drift like any other baseline update.

**PS-PKG-006** [static] Each reference standard MUST validate as a baseline whose `profile` equals the skill `id`, whose `contract` is a declared contract type, and which carries its own `version`. (proposed: ADR-0006, ADR-0008)

## 7. Effects and tools

### 7.1 Effects

`effects` declares the largest side effect `execute` can have, as one of the ordered classes `read-only`, `workspace-write` and `external-write`. What each class permits is defined once, in [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) section 7; a skill author picks the lowest class that covers the skill's ordinary work and leaves anything larger to an in-run escalation.

Knowledge writes are not effects: they happen only in `persist`, under their own approval rules (PS-SKL-005, PS-AUT-012). Writing the run report is not an effect (PS-EXE-006). Staying within the declared class, and asking for an escalation when the task needs more, is enforced by PS-EXE-006 and PS-AUT-012; the host's own permissions remain a ceiling either way (PS-AUT-013).

### 7.2 Tools

A tool is a deterministic program shipped in the package and declared in `tools[]`: given the same inputs, it produces the same structured result. Declaring a tool has two consequences defined elsewhere: a declared tool applicable to an operation is used instead of agent reasoning (PS-EXE-003), and a declared tool runs without an approval question (PS-EXE-005).

- `id` names the tool for `verification[].tool` and for the run report.
- `path` is the package-relative file to execute; it is invoked as an argv, never as a shell string, with the executable resolved against the installed package root ([EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) section 6).
- `summary` says what the tool decides, so that the agent knows which operation it covers.

Tools live in the package, so installing the skill installs them; a tool never depends on a script in the repository under work (PS-PKG-012). A skill tool does not reimplement a core operation such as schema validation, resolution, drift detection or compatibility checking (PS-EXE-013). Future Pat Stack tools follow the result and exit code conventions of PS-EXE-011; skill tools are free to adopt them.

## 8. Verification declarations

`verification[]` declares the checks the skill runs in `validate`. Each check's status is derived from tool evidence, never from an interpretation of its output (PS-EXE-004), and a `required` check that is `failed`, `error` or `not-run` decides the run outcome (PS-SKL-008).

| Field | Meaning |
|---|---|
| `id` | The check id, unique in the manifest; it is the `check` of the run report `verification` entry. |
| `summary` | What the check establishes. |
| `required` | `true` when the check's result decides the outcome; `false` when it is reported as evidence only. |
| `tool` | The id of a declared tool that performs the check. |
| `command_topic` | A declared topic of kind `command`. The effective `command` record for that topic supplies the argv; whether it runs without a question depends on where the record was loaded from (PS-EXE-005). |
| neither | The procedure is in the skill's `validate` steps. |

`command_topic` is how a skill runs "the repository's canonical verification command" without hardcoding it: the skill declares the topic, and each repository answers it with a `command` record in its own information contract.

A skill with nothing to verify declares an empty list and states the reason in `SKILL.md` ([SKILL-CONTRACT](SKILL-CONTRACT.md) section 9).

**PS-PKG-011** [static] Verification declarations MUST have unique ids, and each MUST name at most one of `tool` (a declared tool id) or `command_topic` (a declared topic of kind `command`), and the named `tool` or `command_topic` MUST be declared. (proposed: ADR-0008)

## 9. Core instruction delivery

The core instruction block is the verbatim, versioned agent-facing text of [CORE-INSTRUCTIONS](CORE-INSTRUCTIONS.md): what the agent needs from the core to run any skill correctly. Under the proposed delivery (ADR-0014), packaging copies the block into `SKILL.md`, so the block is present in every host whenever the skill loads, with no reliance on host-level global instructions or on a shared file being installed.

The canonical block for core version `0.1` is the text of [CORE-INSTRUCTIONS](CORE-INSTRUCTIONS.md) from the line `<!-- patstack-core:begin 0.1 -->` through the line `<!-- patstack-core:end -->`. A skill carries it as follows:

- `SKILL.md` contains exactly one line `<!-- patstack-core:begin <core-version> -->` and exactly one line `<!-- patstack-core:end -->` after it.
- The carried block is the text from the begin line through the end line, both included. It is identical to the canonical block when the two are byte-identical after line endings are normalized to LF.
- The block can sit anywhere in the body of `SKILL.md`; placing it immediately after the front matter makes the agent read the core before the skill's own procedure.
- Nothing in the skill's own sections can amend the block (PS-SKL-010); if the two disagree, the block governs, and the skill is defective.

A skill is distributed when it is published under `skills/` of this repository or installed at any level of section 2. Pinning the block per skill is what makes the core in force a property of the skill a run uses (section 10). The cost is context length, which is why [CORE-INSTRUCTIONS](CORE-INSTRUCTIONS.md) is kept short.

**PS-PKG-007** [static] A distributed skill MUST carry the core instruction block of the core version in its manifest's schema tag, identical to the canonical text. (proposed: ADR-0014, ADR-0015)

## 10. Versioning, the core in force and compatibility

### 10.1 What carries which version

| Artifact | Version | Format | Changes when |
|---|---|---|---|
| The core (documents and schemas) | Core version | `MAJOR.MINOR` (`core-version`) | A core release ([README](README.md#core-versioning)) |
| A Pat Stack data document (manifest, information contract, baseline, record, run report) | The core version in its schema tag | `<kind>/<core-version>` | The document is migrated to a newer core (PS-DRF-010) |
| A skill | Manifest `version` | SemVer 2.0.0 | The skill is released |
| A baseline, including a reference standard | Baseline `version` | SemVer 2.0.0 | Its standards owner, or the skill maintainer, publishes a change |

### 10.2 The core in force

A run follows exactly one core version: the core in force, which is the version on the begin line of the core instruction block the running skill carries. It is not the newest core the machine has seen and not the version a repository document claims. Every document the run loads is compared against it.

### 10.3 Compatibility rule

A document with core version `A.B` is compatible with a core `C.D` when the majors are equal and the document's minor is not newer, except that while the major is `0` the minors have to be equal: core 0.x makes no compatibility promise between minor releases.

| Document | Core in force | Compatible | Reason |
|---|---|---|---|
| `0.1` | `0.1` | yes | Same major `0`, same minor. |
| `0.1` | `0.2` | no | Major `0`: minors differ. |
| `0.2` | `0.1` | no | Document newer than the core. |
| `1.2` | `1.4` | yes | Same major; the document's minor is older. |
| `1.5` | `1.4` | no | Document newer than the core. |
| `1.4` | `2.0` | no | Different majors. |

What happens to an incompatible artifact depends on what it is. An incompatible skill manifest means the skill and the core it carries disagree, so the run cannot proceed: `discover` is `blocked` with a `drift` finding coded `version-incompatible` (PS-DRF-006). An incompatible document is reported and excluded, or repaired when it is the repository primary contract (PS-KNR-019).

**PS-PKG-008** [static] The core in force for a run MUST be the version of the core instruction block the skill carries. A document with core version `A.B` MUST be treated as compatible with a core `C.D` if and only if `A = C` and `B <= D`, except that while `A = 0` compatibility MUST require `B = D`. An incompatible skill manifest MUST block the run (`drift/version-incompatible`); incompatible documents are handled by PS-KNR-019. (proposed: ADR-0014, ADR-0015)

## 11. Adapters

An adapter is packaging that installs a skill into one agent host without changing its semantics (proposed, ADR-0017). The canonical package is the Agent Skills `SKILL.md` plus `patstack.yaml`; adapters stay thin, because everything with meaning to Pat Stack is already in those two files and the files they name.

An adapter can:

- add vendor files to the package, such as a host-specific agent descriptor (for example `agents/openai.yaml` for Codex);
- relocate the package to where its host loads skills or plugins (for example a Claude Code plugin directory);
- add `x-` keys to the manifest for vendor data, such as `x-claude-code`;
- present questions through the host's native question interface when it carries the same fields as the canonical block (PS-INT-007).

An adapter never edits the core instruction block, the manifest's non-`x-` fields, `SKILL.md`'s `name`, the skill's steps, templates, reference standards or tools, and never adds a host permission Pat Stack would rely on (PS-AUT-013).

Adapter-owned files are the files an adapter adds to a package. They are never `SKILL.md`, `patstack.yaml`, `scenarios.yaml` or a file the manifest names (the template, the reference standards, the files named by `steps` paths and the declared tools), which together are everything the core reads (section 1); so an adapter-owned file cannot carry Pat Stack meaning. Inside the files the core reads, vendor data appears only under `x-` keys of the manifest.

**PS-PKG-009** [static] Adapters MUST NOT change skill semantics; vendor data MUST appear only in adapter-owned files or `x-` keys. (proposed: ADR-0017)

## 12. The `skills/` and `reference/` boundary

In this repository, `skills/` is reserved for packages that conform to the Skill Contract. It is empty in core 0.1; the reference skills `code-review`, `grill-with-me` and `architecture` are those of INTENT Phase 3, after the Phase 2 shared runtime.

The ten skills forked from upstream tstack are quarantined, untouched, under `reference/tstack/skills/` as non-conforming prior art (ADR-0002, approved). They keep their provenance and attribution and imply nothing about conformance. Conformance runs never examine `reference/`, knowledge discovery never reads it (discovery reads only the locations of [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md) section 3), and no conforming package depends on it (CHK-012).

**PS-PKG-010** [static] The `skills/` directory of this repository MUST hold only conforming skills; conformance runs and knowledge discovery MUST exclude `reference/`.

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-PKG-001 | static | A package holds `SKILL.md` and `patstack.yaml` at its root. | CHK-001 |
| PS-PKG-002 | static | The manifest validates against its schema. | CHK-002 |
| PS-PKG-003 | static | Manifest `id` equals the directory name and the `SKILL.md` `name`. | CHK-003 |
| PS-PKG-004 | static | Manifest paths are relative, inside the package, resolving; `steps` anchors resolve. | CHK-005 |
| PS-PKG-005 | static | At most one primary contract, with a valid `proposed` template of its type. | CHK-006, CHK-007 |
| PS-PKG-006 | static | Reference standards are baselines with `profile` = skill id, a declared type and their own version. | CHK-008 |
| PS-PKG-007 | static | A distributed skill carries the canonical core instruction block of its core version. | CHK-010 |
| PS-PKG-008 | static | The carried block fixes the core in force; compatibility rule; incompatible manifests block. | CHK-004, CHK-013, SCN-024 |
| PS-PKG-009 | static | Adapters never change semantics; vendor data only in adapter-owned files or `x-` keys. | CHK-011 |
| PS-PKG-010 | static | Only conforming skills under `skills/`; `reference/` excluded from conformance and discovery. | CHK-012 |
| PS-PKG-011 | static | Verification ids unique; at most one of `tool` and `command_topic`, each resolving. | CHK-009, CHK-014 |
| PS-PKG-012 | static | Installable at user, organization or host-plugin level; no `repo:` dependency beyond declared contracts. | CHK-016 |
| PS-PKG-013 | static | Every askable or resolvable topic declared, singly or by family, prefixed by a declared type; shared declarations copied verbatim from the type's owning skill; unowned types only as open choices. | CHK-014, CHK-015 |
| PS-PKG-014 | static | `resolve` and `persist` are `core`; only four stages accept `steps`. | CHK-002 |

## Examples

*Informative.* Illustrative, not shipped: no file under `skills/` corresponds to these examples in core 0.1.

### The `code-review` manifest

This manifest mirrors the valid fixture `schemas/fixtures/valid/skill-manifest/002-code-review.yaml`.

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

What it declares, and what follows:

- `review` is the primary contract, so this skill bootstraps `REVIEW.md` when a repository has no approved one and supports all three modes. `architecture` is consumed: the skill reads `ARCHITECTURE.md` when it exists and reports a `knowledge-gap` finding coded `contract-missing` when it does not.
- `review.max-nits` declares two options. A repository that answers "No cap" stores `value: null`, because the option `unlimited` has a `value` key; had it none, the stored value would be `"unlimited"`.
- `canonical-verify` takes its argv from the effective `command` record for `review.verify-command`. When that record comes from the repository's `REVIEW.md`, the agent asks for approval in `validate`, showing the argv, the resolved executable and the record's item reference, before running it (PS-EXE-005).
- `diff-scope` runs without an approval question because it is a declared tool; `effects: read-only` means the review itself changes nothing.
- `lifecycle.execute` and `lifecycle.validate` name the sections `## Execution` and `## Validation` of `SKILL.md`.

### A `SKILL.md` skeleton

```markdown
---
name: code-review
description: Evidence-based code review against the repository's review contract. Use when asked to review a change, a branch or a pull request.
---

<!-- patstack-core:begin 0.1 -->
(the canonical block of core/CORE-INSTRUCTIONS.md for core 0.1, copied byte for byte)
<!-- patstack-core:end -->

# Code review

## Execution

1. Run the `diff-scope` tool to list the changed files and their owning modules.
2. Review each change against the effective rules and records of `REVIEW.md` and `ARCHITECTURE.md`.
3. Map every finding onto `blocking`, `warning` or `info`: critical findings are `blocking` when their basis is a binding `must` item and `warning` otherwise, significant findings are `warning`, nits are `info`.

## Topics and the actions that need them

- `review.verify-command`: the `canonical-verify` check.
- `review.max-nits`: reporting nits; every other part of the review proceeds without it.

## Validation

1. Run the `canonical-verify` check and report its status from the exit code.
2. Report contract rules the review needed and could not find as knowledge gaps.
```

## Related ADRs

| ID | Title | Status |
|---|---|---|
| [ADR-0002](../docs/adr/0002-quarantine-tstack-prior-art.md) | Quarantine of tstack prior art | Approved |
| [ADR-0003](../docs/adr/0003-specification-only-foundation.md) | Specification-only foundation | Approved |
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Proposed |
| [ADR-0008](../docs/adr/0008-manifest-format.md) | Manifest format | Proposed |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0014](../docs/adr/0014-core-instruction-delivery.md) | Core instruction delivery | Proposed |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed |
| [ADR-0016](../docs/adr/0016-contract-migrations.md) | Contract migrations | Proposed |
| [ADR-0017](../docs/adr/0017-agent-adapters.md) | Agent adapters | Proposed |
| [ADR-0022](../docs/adr/0022-question-rendering-and-limits.md) | Question rendering and limits | Proposed |
