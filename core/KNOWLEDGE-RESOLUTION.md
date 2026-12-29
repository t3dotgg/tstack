# Knowledge Resolution

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-KNR
- Depends on proposed ADRs: ADR-0009, ADR-0010, ADR-0011, ADR-0012, ADR-0013, ADR-0015, ADR-0016, ADR-0019, ADR-0020, ADR-0023, ADR-0024

## Purpose

*Informative.*

A run cannot apply knowledge it has not found, and it has no business applying knowledge it has no reason to believe. This document specifies how a run of a Pat Stack skill finds, loads, validates and resolves knowledge: which externally supplied inputs it accepts (the run context), where it looks and in what order, how it recognizes Pat Stack documents among ordinary files, how it reads a repository at its trusted revision and lists unreviewed differences, which documents it excludes, which baselines apply, which items are effective, and how each topic the run needs receives one value or none.

It operationalizes the principle "never ask a question whose answer you already have": every question the [interaction protocol](INTERACTION-PROTOCOL.md) permits is preceded by the lookup defined in section 11.

How binding a found item is (authority), how far a location is believed (trust), and what happens when items contradict each other (conflicts) are owned by [AUTHORITY](AUTHORITY.md). This document consumes those rules and never restates them.

## Scope

This document owns:

- the run context: its variables, defaults, validation and failure behaviour (section 1);
- the discovery order and the locations it consults (section 3);
- context containment (section 4);
- recognition of Pat Stack documents (section 5);
- the mechanics of the trusted revision: determining it, reading it and the working tree, and listing differences (section 6);
- the validation order, the exclusion of invalid sources, the `invalid-source` finding codes and the handling of incompatible documents (section 7);
- the selection of effective baselines (section 8);
- the definition of an effective item, including `applies_to` matching (section 9);
- the resolution algorithm and its deterministic ordering (section 10);
- lookup before asking (section 11);
- documents written during the run, missing consumed contracts, and the outputs of discovery and resolution (sections 12 to 14);
- the determinism guarantee (section 15).

It cites, and never restates:

- authority levels, the authority-by-source table, precedence, the conflict table, trust assignment, provisional admission, exception validity, deviations and untrusted content: [AUTHORITY](AUTHORITY.md) (PS-AUT-001 to PS-AUT-009, PS-AUT-014, PS-AUT-015);
- contract and baseline formats, the extraction grammar and filenames: [INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md) (PS-CNT-001 to PS-CNT-014);
- decision record fields, statuses and store locations: [DECISION-RECORDS](DECISION-RECORDS.md) (PS-DEC-001 to PS-DEC-013);
- the package layout, the compatibility rule and the core in force: [SKILL-PACKAGE](SKILL-PACKAGE.md) (PS-PKG-008, PS-PKG-010, PS-PKG-012);
- stages, stage statuses and mode selection: [SKILL-CONTRACT](SKILL-CONTRACT.md) (PS-SKL-003, PS-SKL-007, PS-SKL-012);
- question kinds, rendering and non-interactive behaviour: [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) (PS-INT-001, PS-INT-006, PS-INT-011);
- core reads: PS-EXE-012;
- drift and knowledge-gap detection, including `expired` and `version-incompatible`: [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) (PS-DRF-001, PS-DRF-009, PS-DRF-010);
- the structure of run report fields: [RUN-REPORT](RUN-REPORT.md) (PS-RPT-001, PS-RPT-005).

## Conventions

Keywords, requirement IDs, verification tags, proposed markers and data conventions follow [core/README.md](README.md#conventions). Core 0.1 is a draft: apart from what ADR-0006 decides about document representation, ADR-0008 about the skill manifest and ADR-0025 about invalid organization baselines, every requirement below is a proposal, and its `(proposed: ...)` marker names the proposed ADRs whose decision would change it.

## 1. The run context

The run context is the set of externally supplied inputs of a run. It is part of the trusted computing base ([AUTHORITY section 2](AUTHORITY.md#2-threat-model)): whoever sets it decides where policy is read from, whether the run is attended, and whether repository commands can run unattended. Other documents cite this table and never restate it.

### 1.1 Run-context table

| Variable | Default when unset | Validation |
|---|---|---|
| `PATSTACK_HOME` | `$XDG_CONFIG_HOME/patstack`, else `~/.config/patstack` (Windows: `%APPDATA%\patstack`) | Absolute path; a directory or absent (absent means no user contracts and no profiles); outside the repository root after symlink resolution. |
| `PATSTACK_INTERACTIVE` | `1` | `0` or `1`. |
| `PATSTACK_EVALUATION_DATE` | The current UTC calendar date, read once by a core read | `date` pattern and a real calendar date; interpreted as a UTC date. |
| `PATSTACK_BASE_REF` | Unset: the default-branch rule of PS-KNR-011 | A revision that `rev-parse` resolves. |
| `PATSTACK_RUN_REPORT` | Unset: the report is assembled but not written | Absolute file path whose directory exists; outside the repository root after symlink resolution. |
| `PATSTACK_OPERATOR` | Unset: version-control `user.name`, else the name the operator states (PS-RPT-008) | Non-empty single line. |
| `PATSTACK_ASSUME_RECOMMENDED` | `0` | `0` or `1`; meaningful only when `PATSTACK_INTERACTIVE=0` (PS-INT-011, PS-BST-009). |
| `PATSTACK_ALLOW_REPO_COMMANDS` | `0` | `0` or `1`; meaningful only when `PATSTACK_INTERACTIVE=0` (PS-EXE-005). |

An invalid value makes `discover` `failed` with the variable named in the evidence; a containment violation makes it `blocked` (PS-KNR-014).

In a non-interactive run, the task instruction is the invocation text the pipeline supplies; the pipeline definition is part of the trusted computing base ([AUTHORITY section 2](AUTHORITY.md#2-threat-model)), and a pipeline the change under review can edit provides no trusted-revision guarantee.

### 1.2 Reading and validating the run context

Reading the run context is the first step of `discover`:

1. Each variable of the table is read once, by a core read (PS-EXE-012). A variable whose name starts with `PATSTACK_` and that the table does not list has no effect.
2. An unset variable takes its default. A set variable is validated against its row, including when it is set to the empty string: an empty value is not treated as unset. The condition "outside the repository root" in the rows of `PATSTACK_HOME` and `PATSTACK_RUN_REPORT` is not part of this validation; it is the containment check of section 4, whose failure makes `discover` `blocked`, not `failed`.
3. When any variable fails validation, the `discover` entry is `failed` (PS-SKL-012) and the run report carries one `invalid-source` finding coded `schema-invalid` whose evidence names every variable that failed and the row it failed. The value itself is not copied into the evidence.
4. `PATSTACK_ASSUME_RECOMMENDED` and `PATSTACK_ALLOW_REPO_COMMANDS` are validated in every run and have an effect only when `PATSTACK_INTERACTIVE` is `0`.
5. The evaluation date of the run is `PATSTACK_EVALUATION_DATE` when set, else the current UTC calendar date read once. It is recorded in the run report `evaluation_date`, and every expiry and drift comparison of the run uses it; no check reads the clock again.
6. Context containment (section 4) is checked after validation succeeds.

**PS-KNR-013** [trace] The run context MUST consist exactly of the variables of the run-context table, each read once at the start of `discover` and applied with its default, validation and failure behaviour: a set variable that fails validation, including one set to the empty string, makes `discover` `failed`, with the variable named in the evidence of an `invalid-source` finding coded `schema-invalid`; the evaluation date is a UTC calendar date fixed once for the run. (proposed: ADR-0009, ADR-0019)

## 2. Inputs

Resolution has exactly the inputs below. Trust in each is assigned by location under PS-AUT-006, and authority under PS-AUT-002.

| Input | Where it comes from | Read in | Defined in |
|---|---|---|---|
| Run context | The environment of the run | `discover`, step 1 | Section 1 |
| Skill package | Wherever the package is installed (PS-PKG-012): the manifest, the carried core instruction block, the declared reference standards | `discover`, step 2 | Section 3, [SKILL-PACKAGE](SKILL-PACKAGE.md) |
| User root | `PATSTACK_HOME` | `discover`, step 3 | Section 3 |
| Installed profiles | `<user root>/profiles/organization/<profile-id>/` and `<user root>/profiles/team/<profile-id>/` | `discover`, step 4 | Section 3.2 |
| Repository | The repository root, at the trusted revision and in the working tree | `discover`, step 5 | Sections 3 and 6 |
| Task instructions | The invocation text only (PS-AUT-015) | `discover`, step 6 | [AUTHORITY section 11](AUTHORITY.md#11-untrusted-content-and-the-task-instruction-channel) |
| Observations | Skill-specific inspection of repository content, including host memory files | `discover`, step 7 | Section 3.3 |
| Operator answers | Questions of the current run | `discover` (only the `patstack.provisional` question), `resolve`, `validate` | [INTERACTION-PROTOCOL](INTERACTION-PROTOCOL.md) |
| Documents written by this run | `persist` | After each `persist` entry | Section 12 |

Observations inform questions, proposals and findings; they never resolve a topic (section 10). Nothing else is an input: no network fetch, no repository configuration file, no previous run report or proposal (PS-RPT-005), and nothing under `reference/` (PS-PKG-010).

## 3. Discovery order and locations

All reads are core reads (PS-EXE-012).

1. Run context (`PATSTACK_*` variables, section 1; defaults when absent); containment check (PS-KNR-014).
2. Skill package: manifest, core instruction block version (the core in force), reference standards.
3. User root: `<user root>/<CONTRACT>.md` for each declared contract type.
4. Installed profiles: `<user root>/profiles/team/<profile-id>/<CONTRACT>.md` for each declared contract type, and every `<user root>/profiles/organization/<profile-id>/*.md` baseline of any contract type (PS-KNR-016). Which installed profiles apply to which repository is ADR-0024 (recommended: all).
5. Repository: `<repo root>/<CONTRACT>.md` for each declared contract type, at the trusted revision and in the working tree (PS-KNR-011); if provisional content exists in an interactive run, the one `patstack.provisional` question (PS-AUT-007).
6. Task instructions of the current run (invocation text only, PS-AUT-015).
7. Observations: skill-specific inspection of repository content, including host memory files (ADR-0020).

A declared contract type is the `contract` value of an entry of the manifest `contracts[]`, primary or consumed. `<CONTRACT>.md` is the contract type upper-cased plus `.md` (PS-CNT-002): `tech-stack` gives `TECH-STACK.md`.

**PS-KNR-001** [trace] Discovery MUST consult exactly the locations of the discovery order (this section), in order: every scope root for each contract type the manifest declares, plus every installed organization baseline of any contract type; nothing else is a knowledge source. (proposed: ADR-0009, ADR-0013, ADR-0024)

### 3.1 Scope roots

In this document a scope root is one of the directories the discovery order reads documents from: the repository root, the user root, each installed profile directory, and the skill package. The table of which scope stores what is owned by [DECISION-RECORDS](DECISION-RECORDS.md) (PS-DEC-006); this section defines only where discovery looks.

The repository root is the version-control top-level directory of the working tree, determined by `rev-parse`, or the working directory when there is no version control.

### 3.2 Installed profiles

1. A profile directory is an immediate subdirectory of `<user root>/profiles/organization/` or of `<user root>/profiles/team/`. Its name is the profile id, and its path token root is `org/<profile-id>` or `team/<profile-id>`. The parent directory the operator placed it in, never its content, designates its level (PS-AUT-002).
2. A subdirectory whose name is not a `kebab-id` is not a profile. None of its files is loaded, and an `invalid-source` finding coded `schema-invalid` names it in its evidence with a `user:` path token. Under `profiles/organization/`, it also blocks the run (PS-KNR-053). A subdirectory whose name starts with `.`, such as `.git`, is skipped without a finding.
3. In a team profile directory, discovery reads `<CONTRACT>.md` for each declared contract type and nothing else.
4. In an organization profile directory, discovery reads every file whose name matches `^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*\.md$` and whose lower-cased stem is not a reserved contract type (PS-CNT-010). Files with a reserved stem, such as `README.md`, `LICENSE.md` or `CHANGELOG.md`, are not consulted.
5. Any other Markdown file directly in an organization profile directory is misnamed: a file whose name ends in `.md` or `.markdown`, in any letter case, does not start with `.`, does not match the pattern of rule 4, and whose lower-cased stem is not reserved. Examples are `review.md`, `TECH_STACK.md`, `REVIEW.MD` and `REVIEW copy.md`. Its name alone decides; the file is not read and not listed in `sources`. An `invalid-source` finding coded `schema-invalid` names it in its evidence with an `org/<profile-id>:` path token, and it blocks the run (PS-KNR-053). Files with any other extension or none, hidden files and subdirectories are not consulted and not reported.
6. A Markdown file directly in `<user root>/profiles/organization/`, outside every profile directory, is misplaced: a file whose name ends in `.md` or `.markdown`, in any letter case, does not start with `.`, and whose lower-cased stem is not reserved. `REVIEW.md` there is misplaced; `README.md` is not. Its name and location alone decide; the file is not read and not listed in `sources`. An `invalid-source` finding coded `schema-invalid` names it in its evidence with a `user:` path token, and it blocks the run (PS-KNR-053). Other files there, and files directly in `profiles/team/`, are not consulted and not reported.
7. When a finding names a file or subdirectory whose name holds a character the path token format does not allow, such as a space, that character is written as `_`.
8. Every installed profile applies to every run on the machine (ADR-0024, recommended option).

**PS-KNR-010** [trace] Profiles MUST load only from the user root; no repository content can cause a profile to load. (proposed: ADR-0009, ADR-0013)

### 3.3 What is never a knowledge source

- A directory inside the repository root that looks like a user root or a profile, such as `<repo root>/profiles/organization/<id>/` (PS-KNR-010); and a user root, profile directory or run report path that resolves inside the repository (PS-KNR-014).
- Anything under `reference/` (PS-PKG-010).
- Run reports and proposals, wherever they are found (PS-RPT-005).
- Templates. `bootstrap` reads the template named in the manifest as the starting point of a proposal (PS-BST-002); a template is never a source.
- Observations (step 7), including host memory files such as `AGENTS.md` and `CLAUDE.md`. They are untrusted content (PS-AUT-006) whose authority is `observation` (PS-AUT-002); they inform proposals, questions and findings and never resolve a topic. They are listed in the run report `sources` with trust `untrusted` (PS-KNR-052), which records what discovery looked at, not what it believed.

### 3.4 Stopping early

When step 1 ends with `discover` `failed` (PS-KNR-013) or `blocked` (PS-KNR-014), discovery reads no knowledge source, and the later stages follow PS-SKL-007. When the manifest's core version is incompatible with the core in force, `discover` is `blocked` with a `drift` finding coded `version-incompatible` (PS-PKG-008, PS-DRF-006). When the manifest itself is invalid, PS-KNR-051 applies. When step 4 finds an unusable organization baseline, `discover` is `blocked` at the end of that step, so that every such baseline is reported at once, and steps 5 to 7 are not performed (PS-KNR-053).

## 4. Context containment

A repository is the content under review. If it could supply the user root, a profile or the location of the run report, a change under review could install its own policy or overwrite the evidence of its own review. Containment prevents both.

1. Paths are compared after symlink resolution. A path that does not exist is resolved by resolving its longest existing prefix and appending the remaining components.
2. A path lies outside the repository root when it is neither the resolved repository root nor a descendant of it.
3. The user root and the run report path are checked in step 1. `PATSTACK_RUN_REPORT` is resolved with its file name, so a report file that is itself a symbolic link into the repository is caught; when no file exists yet, rule 1 applies.
4. Each profile directory is checked when step 4 lists it, so a symbolic link inside the user root that points into the repository is caught.
5. Every symbolic link followed while resolving one of these paths also lies outside the repository root. A link lies where its own directory resolves to, whatever it points at. Otherwise a chain from the user root through a link inside the repository to a directory outside it would pass, although the repository chooses where it ends.

**PS-KNR-014** [trace] The user root, every profile directory and the run report path, after symlink resolution, and every symbolic link followed in resolving them, MUST lie outside the repository root; otherwise `discover` is `blocked` with an `authority` finding coded `context-in-repository`. (proposed: ADR-0009, ADR-0019, ADR-0023)

The finding's severity is fixed by [AUTHORITY section 15](AUTHORITY.md#15-authority-and-conflict-findings).

## 5. Recognizing Pat Stack documents

A Pat Stack document identifies itself by its schema tag, the `patstack` key whose value is `<kind>/<core-version>` (PS-GEN-007). The tag is read from the front matter of a Markdown document, extracted by the grammar of PS-CNT-013, or from the top-level mapping of a manifest. A file without a valid schema tag is content, whatever its name.

**PS-KNR-002** [static] A file MUST be treated as a Pat Stack document only if it carries a valid schema tag; any other file is content. (proposed: ADR-0015)

Each discovery location expects one kind:

| Location | Expected kind |
|---|---|
| `patstack.yaml` at the skill package root | `skill-manifest` |
| A reference standard declared in the manifest `reference_standards[]` | `baseline` |
| `<CONTRACT>.md` at the user root or the repository root | `contract` |
| `<CONTRACT>.md` in a profile directory | `baseline` |

A file read at a discovery location that carries no valid schema tag, or whose tag names a kind other than the location's, is not a Pat Stack document. Because it occupies a discovery location, it is still listed in `sources` with `valid: false` and reported as an `invalid-source` finding (section 7); its content counts only as observation. At the repository root, such a file at the primary contract's filename is an invalid primary contract for mode selection (PS-SKL-003), which `bootstrap` treats as input and never overwrites (PS-BST-003).

*Informative.* A `REVIEW.md` written for another tool, without front matter, is the common case. ADR-0021 proposes sharing such filenames: the run reports the file as `syntax-invalid`, and bootstrap offers a diff that adds front matter and structure rather than replacing the file. Its plain bullets can move into `## Rules` unchanged, as guidance.

## 6. Trusted revision mechanics

AUTHORITY owns what the trusted revision means and which content is admitted (PS-AUT-006, PS-AUT-007). This section owns how the trusted revision is determined, how both versions of each repository document are read, and how their differences are listed.

**PS-KNR-011** [trace] The trusted revision MUST be `PATSTACK_BASE_REF` when set; else, when the repository has a remote-tracking branch, the tip of the default branch as known locally (`refs/remotes/origin/HEAD`); else, when version control has no remote-tracking branch, `HEAD`; else the working tree when there is no version control. When version control exists but the applicable revision does not resolve (a remote whose `origin/HEAD` is unknown, or no commit), there is no trusted revision and every repository Pat Stack document is provisional. When a trusted revision exists, repository Pat Stack documents MUST be read at it and in the working tree, and every difference MUST be listed: a document added or removed as a whole as one difference, front matter fields changed, item ids added, removed or changed, and the heading of each section whose other text changed; a rendering of the list MUST show at most 20 lines, followed by the count of the rest. (proposed: ADR-0011, ADR-0019)

### 6.1 Determining the trusted revision

1. Without version control, the working tree is the trusted revision, and there are no differences. A `PATSTACK_BASE_REF` set in a run without version control cannot be resolved by `rev-parse`, so it fails run-context validation (section 1.2).
2. With version control and `PATSTACK_BASE_REF` set, the trusted revision is the commit `rev-parse` resolves it to. A value that does not resolve has already failed run-context validation (section 1.2).
3. Otherwise, when the repository has a remote-tracking branch (`rev-parse --remotes` lists at least one), the trusted revision is the commit that `rev-parse` resolves `refs/remotes/origin/HEAD` to.
4. Otherwise, with no remote-tracking branch, the trusted revision is the commit `HEAD` resolves to. A local repository, or one created with `init` and never pushed, has no other reviewed state: its last commit is the operator's own, and the threat model gives a fresh clone's author the same control of its default branch ([AUTHORITY](AUTHORITY.md) section 2).
5. When the applicable revision does not resolve (a remote whose `origin/HEAD` is unknown, as in a shallow single-branch checkout, or a repository with no commit), there is no trusted revision. Every repository Pat Stack document is then provisional, and its differences are computed against an empty repository. With a remote, a non-interactive run then stops in `discover` and names `PATSTACK_BASE_REF` as the remedy (PS-AUT-007).

Discovery never fetches, so "as known locally" means the state of the local clone when the run starts.

### 6.2 Reading both versions

For each repository discovery location (`<repo root>/<CONTRACT>.md` for each declared contract type), the document is read at the trusted revision with `show <rev>:<path>` and from the working tree as a file. Both are core reads, invoked so that no repository-configured pager, filter, hook or fsmonitor runs (PS-EXE-012). Each version is validated separately (section 7).

### 6.3 Listing differences

A difference is a triple of path token, element and change. The comparison is made after line-ending normalization (PS-CNT-013).

| Element | Identified by | Change values |
|---|---|---|
| Document | Path token | `added` (working tree only, or no trusted revision), `removed` (trusted revision only), `changed` (either version fails validation and the two versions differ) |
| Front matter field | Top-level key | `added`, `removed`, `changed` (values differ by JSON deep equality) |
| Rule | Item id | `added`, `removed`, `changed` (its keyword or its text differs; wrapping and list marker do not count, PS-CNT-013) |
| Decision record | Item id | `added`, `removed`, `changed` (the parsed records differ by JSON deep equality) |
| Section text | `##` heading text, or `(preamble)` for text before the first `##` heading | `changed` (text outside rule lines and decision blocks, guidance included, was added, removed or changed) |

A document added or removed as a whole is listed as one `document` difference, whatever it holds: after a first bootstrap, the whole new contract is one line, not one line per item. When both versions are valid, every other difference is listed at the finest element that contains it. When either version is invalid, the document is listed as one `document` difference, because its items cannot be extracted reliably.

Rendered, each difference is one line: `<path token>: added (<n> items)`, `<path token>: removed (<n> items)` or `<path token>: changed` for a document; `<path token>: front matter <key> <change>`; `<path token>: <item-id> <change>`; and `<path token>: section text changed: <heading>`. A rendering shows at most 20 lines, then `and <n> more differences` when more exist; the `provisional-unconfirmed` finding lists all of them in its evidence.

Differences are ordered by path token in code-point order; within a document, the `document` entry first, then front matter keys in code-point order, then rules and records by item id in code-point order, then sections by heading text in code-point order.

The list is the input of PS-AUT-007: it is what the `patstack.provisional` question shows in an interactive run, and what the `provisional-unconfirmed` finding reports in a non-interactive one.

## 7. Loading and validation

Every document read at a discovery location is validated before any of its items is considered. Validation is all or nothing: a document is valid, or it is excluded.

### 7.1 Validation order

Validation runs the steps below in order and stops at the first failure. The code of the `invalid-source` finding is the code of that step.

| Step | What is checked | Code on failure |
|---|---|---|
| 1 | Encoding and front matter extraction by the grammar of PS-CNT-013 (no byte order mark, delimiters). A manifest is a whole file and skips this step. | `syntax-invalid` |
| 2 | The front matter, or the manifest, is one mapping in the Pat Stack YAML subset (PS-GEN-008): no anchors, aliases, tags, merge keys, multi-document streams or duplicate keys. | `yaml-invalid` |
| 3 | The schema tag is present, matches a `schema-tag-*` pattern, and names the kind the location expects (section 5). | `schema-invalid` |
| 4 | The tag's core version is compatible with the core in force (PS-PKG-008). | `version-incompatible` |
| 5 | The front matter or manifest validates against the schema of its kind; the filename equals the upper-cased `contract` plus `.md`, and a baseline's `profile` equals its profile directory name, or the skill id for a reference standard (PS-CNT-002, PS-CNT-008); every date is a calendar date (PS-GEN-010); `baselines[]` is unique by `source`, and a manifest's `contracts[]` by `contract` and `tools[]` by `id` (PS-CNT-001, PS-PKG-002). | `schema-invalid` |
| 6 | The body follows the extraction grammar: headings, `patstack-decision` fences, and no malformed rule label (PS-CNT-004, PS-CNT-013). | `syntax-invalid` |
| 7 | Each `patstack-decision` block is one YAML-subset mapping, then validates as a decision record without a schema tag, whose dates are calendar dates (PS-CNT-006, PS-DEC-001, PS-GEN-010). | `yaml-invalid`, then `schema-invalid` |
| 8a | Item ids are unique within the document across rules and records (PS-CNT-005). | `duplicate-id` |
| 8b | At most one record per topic is `approved` and unexpired at the evaluation date (PS-DEC-005). | `duplicate-topic` |
| 8c | Every `supersedes` and `superseded_by` resolves within the document and the pair is reciprocal, except that the `supersedes` of a `proposed` or `rejected` record needs no `superseded_by`; no `superseded_by` names a `proposed` or `rejected` record (PS-DEC-004). | `unresolved-reference` |
| 8d | The remaining structural rules of the format: required headings and no `{{` placeholder in the front matter or body of an approved contract (PS-CNT-003, PS-CNT-011); every record topic's prefix equals the document's `contract` (PS-DEC-005); `recommended`, `selected` and `value` agree with `options` (PS-DEC-010, PS-DEC-011); every baseline record states `force` (PS-CNT-014). | `schema-invalid` |

The version check (step 4) precedes schema validation (step 5) so that a document written for a newer core is reported as incompatible, not as malformed.

Run-time validation does not include the cross-revision history check (CHK-029), the derivation checks of CHK-030 (changes of a source item are drift, PS-DRF-002), exception validity (PS-AUT-008, reported as `authority/exception-invalid` under [AUTHORITY section 9](AUTHORITY.md#9-exceptions) without excluding the document), or the secret-pattern scan (CHK-033). Those are static checks or are owned elsewhere.

### 7.2 Invalid-source codes

This table is owned here. Every `invalid-source` finding has severity `warning` (enforced by PS-RPT-007).

| Code | Meaning | Severity |
|---|---|---|
| `schema-invalid` | The schema tag is absent, malformed or of the wrong kind for its location, or the document, a record or the manifest fails its schema or a structural rule of its format (steps 3, 5, 7 and 8d); or a profile subdirectory or a Markdown file in an organization profile is misnamed, or a Markdown file is misplaced directly in `profiles/organization/` (section 3.2). | `warning` |
| `yaml-invalid` | Front matter, a manifest or a decision block is not a mapping in the Pat Stack YAML subset (steps 2 and 7). | `warning` |
| `syntax-invalid` | The document violates the extraction grammar: encoding, front matter delimiters, fences or rule labels (steps 1 and 6). | `warning` |
| `duplicate-id` | Two items in the document share an item id (step 8a). | `warning` |
| `duplicate-topic` | More than one record for a topic is `approved` and unexpired (step 8b). | `warning` |
| `unresolved-reference` | A supersession reference does not resolve within the document, a settled supersession is not reciprocal, or a `superseded_by` names a record that never took effect (step 8c). | `warning` |
| `version-incompatible` | The document's core version is incompatible with the core in force (step 4); a primary contract goes to bootstrap repair, any other document is excluded (PS-KNR-019), and an organization baseline also blocks the run (PS-KNR-053). | `warning` |

### 7.3 Exclusion

**PS-KNR-004** [trace] A source that fails validation MUST be excluded entirely, never partially applied, and reported as an `invalid-source` finding whose code is that of the first failing step of the validation order (section 7.1); its content counts only as observation.

An excluded document provides nothing: it supplies no effective item, it does not count as a profile baseline for mode selection (PS-SKL-003) or for PS-KNR-012, and a `persist` write into it is refused (PS-DEC-012).

### 7.4 Incompatible documents

**PS-KNR-019** [trace] A document incompatible with the core in force (PS-PKG-008) MUST be reported as `invalid-source/version-incompatible`; a repository primary contract in that state is handled as an invalid primary contract (bootstrap repair with a migration proposal, PS-DRF-010); any other such document is excluded. (proposed: ADR-0015, ADR-0016)

### 7.5 Organization baselines

An organization's `must` items yield only to a valid exception (PS-AUT-005). A run that excluded an unreadable organization baseline and carried on would waive all of its mandates at once, with nobody approving it, so the run stops instead (ADR-0025, approved).

**PS-KNR-053** [trace] When an installed organization baseline fails any step of the validation order, an organization profile directory holds a misnamed Markdown file (section 3.2), `<user root>/profiles/organization/` itself holds a misplaced Markdown file (section 3.2), or a subdirectory of `<user root>/profiles/organization/` that is not hidden has a name that is not a `kebab-id`, `discover` MUST be `blocked` with exactly one `authority` finding coded `organization-baseline-invalid`, whose evidence names every such baseline, file and subdirectory with the code of its `invalid-source` finding. (proposed: ADR-0009, ADR-0013, ADR-0024)

A misnamed or misplaced file blocks because the filename and the location are part of the format (PS-CNT-050). `review.md` in a profile directory, or `REVIEW.md` beside the profile directories, may hold mandates that would otherwise go unread without anyone noticing, so the run stops until the operator renames, moves or removes it.

This holds for every contract type, declared or not, in interactive and non-interactive runs alike, and no question offers to continue. The operator repairs, renames, moves, updates or removes the file or the profile and starts a new run. An invalid team baseline or reference standard carries no mandate; it is excluded under PS-KNR-004 and the run continues.

### 7.6 The skill manifest

The manifest is validated by steps 2 to 5. An incompatible manifest (step 4) is not an `invalid-source` finding: `discover` is `blocked` with a `drift` finding coded `version-incompatible` (PS-PKG-008, PS-DRF-006). Any other failure leaves the run without the declarations every later step depends on.

**PS-KNR-051** [trace] When the skill manifest is absent, unreadable or fails a validation step other than the core version check, `discover` MUST be `failed`, and an `invalid-source` finding coded by the first failing step (`schema-invalid` when the manifest is absent or unreadable) names the manifest.

## 8. Effective baselines per contract type

For each declared contract type, the effective baselines are:

1. every valid, compatible baseline of that type in an installed organization profile;
2. every valid, compatible baseline of that type in an installed team profile;
3. only when steps 1 and 2 yield none, the skill's reference standard for that type, when the package ships a valid, compatible one.

Installed profiles replace the reference standard; they do not outrank it. A reference standard and an organization baseline of the same type are therefore never effective together. Several organization or team profiles can each provide an effective baseline of the same type; all apply, and their contradictions are handled by PS-AUT-004.

**PS-KNR-012** [trace] When any organization or team profile provides a baseline for a contract type, the skill's reference standard for that type MUST NOT be loaded. (proposed: ADR-0013)

An organization baseline of a contract type the manifest does not declare is loaded (PS-KNR-001) and constrains the run without entering topic resolution. This is how a mandate such as "never log secrets" in an organization `SECURITY.md` reaches a skill that declares only `review`.

**PS-KNR-016** [trace] For an organization baseline whose contract type the manifest does not declare, only its `must` items MUST be effective; they constrain `execute`, resolve no topics and trigger no questions. (proposed: ADR-0013)

The baselines of the primary contract's type are also the discovery fact "an organization or team profile provides a baseline for its type" that the mode table consumes (PS-SKL-003); a reference standard never contributes to that fact.

## 9. Effective items

An item is a rule or a decision record. Rules have no status, topic, `expires` or `applies_to`; their force comes from their keyword (PS-CNT-004). Decision records carry those fields (PS-DEC-001).

**PS-KNR-005** [trace] An item MUST be effective if and only if its document is valid and admitted by trust rules (PS-AUT-006, PS-AUT-007), its document or record status is `approved` (baselines have no status), it is not superseded, revoked or withdrawn, its `expires` is absent or not before the evaluation date, and its `applies_to` (if any) matches the subject of the action (PS-KNR-018). (proposed: ADR-0011)

Applied to each kind of item:

| Item | Effective when |
|---|---|
| Rule in a contract | The contract is valid, admitted and `approved`; the keyword is not `WITHDRAWN`. |
| Rule in a baseline | The baseline is valid; the keyword is not `WITHDRAWN`; for an organization baseline of an undeclared type, the force is `must` (PS-KNR-016). |
| Record in a contract | The contract is valid, admitted and `approved`; the record's `status` is `approved`; `expires` is absent or not before the evaluation date; `applies_to` is absent or matches. |
| Record in a baseline | The baseline is valid; the record's `status` is `approved`; `expires` and `applies_to` as above. |

Dates are compared as strings of the `date` pattern, which orders them chronologically. A record whose `expires` equals the evaluation date is still effective on that date. A record that has expired is reported by `discover` as `drift` coded `expired` (PS-DRF-001).

A `proposed` record in an approved contract is not effective; it is an open decision (PS-DEC-009). A valid exception that is effective still waives only under PS-AUT-005 and PS-AUT-008.

### 9.1 The subject of an action and `applies_to`

The subject of an action is the set of repository-relative paths it reads or changes. A planned action's subject is known only by judgment before it runs, so matching is judged; its floor is that every resolution or finding that applies an item cites the item (PS-KNR-003).

`applies_to` entries are POSIX globs relative to the repository root, matched against whole paths: `*` matches any run of characters within one path segment, `?` matches one character other than `/`, and `**` as a whole segment matches zero or more segments. No other character is special.

**PS-KNR-018** [judged] The subject of an action MUST be taken as the set of repository-relative paths it reads or changes, and matching it against `applies_to` globs is a judgment: an item with `applies_to` applies to an action when at least one path of the subject matches one of its globs, and an exception waives a mandatory item for an action only when every path of the subject matches one of the exception's globs. Floor: PS-KNR-003 (the resolution or finding cites the item). Rubric: RUB-013. (proposed: ADR-0012)

The asymmetry is deliberate: a requirement reaches every action it touches, and a waiver never stretches past the paths it names. An action that can be split by path is split, so that the waived part and the unwaived part are governed separately.

## 10. Resolution per topic

Resolution gives each topic the run needs at most one value for any one action. A topic is resolved only by a decision record, a task answer, a task instruction or an accepted proposal item; rules carry no topic and resolve none.

### 10.1 Algorithm

For each topic the task needs:

1. **Candidates.** Collect every effective record with that topic, from every source including documents written by this run's `persist` (section 12); every task answer for the topic (`task:Q-NNN`); every task instruction that concerns the topic, a judgment the resolution records by citing it (`task:I-NNN`); and every non-`proposed` item with that topic of a bootstrap proposal accepted `task-only` or assumed (`task:P-NNN#<item-id>`, PS-BST-009).
2. **Authority.** Give each candidate its authority by PS-AUT-002.
3. **Observation.** Set aside every candidate whose authority is `observation`. It is never selected; it informs the context and recommendation of a question (section 11) and the content of proposals.
4. **Exceptions.** For an action whose subject a valid exception covers (PS-AUT-008, PS-KNR-018), the waived mandatory item is not a candidate for that action; it is recorded in `overridden` with the exception as `by` (PS-AUT-005).
5. **Contradiction or precedence.** When two remaining candidates contradict each other, the conflict table applies (PS-AUT-004). Otherwise precedence applies (PS-AUT-003).
6. **Record.** The selected candidate becomes a `resolved` entry of the topic (topic, source, authority, and value when the candidate has a machine value); every other candidate that is an effective item is recorded in `overridden` with the selected candidate as `by`. A displaced task answer, task instruction or proposal item is not an item reference, so it is not recorded in `overridden`; when it was displaced through a conflict, the conflict finding cites it (PS-AUT-004).
7. **Unresolved.** A topic with no selectable candidate, or whose conflict is `blocked` or not yet answered, is unresolved. In an interactive run an unresolved topic leads to a question (section 11); in a non-interactive run the actions that need it are blocked unless PS-INT-011 lets the recommended option apply.

A deviation (PS-AUT-014) selects the item the operator chose for this run; the other item is recorded in `overridden`. An answer `change-item` produces a superseding record written in `persist`, after which the topic is resolved again (section 12).

Topics with prefix `task.` take candidates only from task answers and task instructions of the current run and are never conflict-checked (PS-INT-014). The topic `patstack.provisional` is not resolved here; its answer is consumed by PS-AUT-007.

An item with `applies_to` is a candidate only for the actions it applies to (PS-KNR-018), and an exception removes one only for the actions it covers. So a topic can have one resolution for some paths and another, or none, for the rest. Each is its own `resolved` entry; an entry that holds for some paths only carries `applies_to` with the globs of the record or exception that limits it ([RUN-REPORT](RUN-REPORT.md) section 3). A question about the paths left open is not a question about a resolved topic, and it says which paths it concerns.

**PS-KNR-006** [trace] For each topic and action, resolution MUST select at most one item, task answer, task instruction or accepted proposal item by PS-AUT-003 and PS-AUT-004, MUST NOT select a candidate whose authority is `observation`, and MUST record every displaced effective item in `overridden`. (proposed: ADR-0010, ADR-0023)

### 10.2 Rules are cumulative

Every effective rule applies at once, in addition to the resolved topics; a later rule never replaces an earlier one. Rules are applied by judgment in `execute` and `validate`. Guidance is not a rule: it is weighed, and yields to every effective item without a conflict (PS-CNT-052). A rule that contradicts another rule, or a resolved record, is a conflict under PS-AUT-004, determined by judgment with a mechanical floor (the conflict finding cites both item references).

*Informative.* Because contradictions between rules can only be judged, a requirement that selects a value (a database, a command, a threshold) is better expressed as a `choice` or `command` record, so that its conflicts are detected mechanically ([INFORMATION-CONTRACTS](INFORMATION-CONTRACTS.md), rule lines).

### 10.3 Deterministic ordering

Several steps choose among items that are equal for the purposes of authority: agreeing candidates at the same level, the numbering of items in a conflict question, and the order of `overridden`. These choices follow one ordering.

**PS-KNR-050** [trace] Where resolution orders candidates of equal authority, the order MUST be: the discovery order step of the candidate's source (section 3; a document written by `persist` takes the step of its location), then its path token in code-point order, then its item id in code-point order, with task tokens and proposal item references after all item references in code-point order; among agreeing candidates of the selected level the first is cited as the resolution, the items of a conflict question are numbered in this order (`follow-1`, `deviate-1`), and `overridden` entries are listed in this order. (proposed: ADR-0009)

## 11. Lookup before asking

Before the agent asks a `decision` or `information` question, it looks for an answer it already has.

1. **Deterministic match.** The agent collects candidates for the exact topic, as in section 10.1 step 1, from every effective source and from this run's answers and instructions. A topic with prefix `task.` is looked up only among the current run's task answers and instructions.
2. **Outcome of the match.**
   - The topic has a resolution: the agent applies it, subject to step 3, and asks nothing (PS-INT-001).
   - The topic's candidates contradict each other and the conflict table calls for a question: the question is asked with `reason: conflict` and the fixed option ids of PS-INT-015.
   - The topic has a `proposed` record in an approved contract and no resolution: the topic is an open decision, and the question offers the record's options as a starting point (PS-DEC-009).
   - The topic has no candidate above `observation`: the question is asked with `reason: missing`.
3. **Relevance judgment.** Before applying a found answer, the agent judges whether its `assumptions` still hold for the task (PS-KNR-009).
4. **What was searched.** The question states the sources consulted for the topic and why none answered it (PS-INT-006). Observation candidates set aside in section 10.1 step 3 are named there, so the operator sees what the repository currently does.

**PS-KNR-008** [trace] Before asking a `decision` or `information` question, the agent MUST look up effective items by exact topic.

**PS-KNR-009** [judged] Before applying a found answer, the agent MUST judge whether its `assumptions` still hold for the task; declining to apply it produces a `reopened` question citing the record. Floor: PS-INT-001. Rubric: RUB-005.

## 12. Documents written during the run

`persist` is the only stage that writes knowledge (PS-SKL-005). What it writes becomes knowledge for the rest of the same run, so that the run does not ask again what it has just recorded.

After each `persist` entry:

1. every document the entry wrote is appended to `sources` with `loaded_in: persist`, trust `trusted`, and `valid` from validating the written content (section 7);
2. effective items are recomputed;
3. topics resolved after the recomputation use the recomputed items.

**PS-KNR-015** [trace] After a `persist` entry, every document it wrote MUST be appended to `sources` with `loaded_in: persist` and effective items recomputed; items this run's `persist` wrote apply for the rest of the run with the authority of their location and are never provisional within the run. (proposed: ADR-0011, ADR-0023)

The mode selected in `discover` does not change when an approved bootstrap proposal is written (PS-SKL-003).

## 13. Missing consumed contracts

A consumed contract is knowledge the skill uses but does not bootstrap. Its absence is a gap to report, not a reason to stop.

A declared consumed contract is absent at every scope root when discovery finds no document of its type at the repository root, at the user root, in any installed profile directory, or among the skill's reference standards. A document that exists but is invalid is not absent; it is reported under section 7.

**PS-KNR-017** [trace] A declared consumed contract that is absent at every scope root MUST produce a `knowledge-gap` finding coded `contract-missing` (`info`), and the run continues. (proposed: ADR-0009)

When the operator later keeps an answer for that contract type at `repository` or `user` scope, `persist` proposes creating the contract in minimal form (PS-DEC-013). Other knowledge gaps are detected and reported by [GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) (PS-DRF-009).

## 14. Outputs

Discovery and resolution produce the following. Field structure is owned by [RUN-REPORT](RUN-REPORT.md).

| Output | Run report field | Defined in |
|---|---|---|
| Evaluation date | `evaluation_date` | Section 1.2 |
| Interactivity | `interactive` | Section 1.1 |
| Sources consulted and written | `sources` | PS-KNR-003, PS-KNR-015, PS-KNR-052 |
| Task instructions | `instructions` | PS-AUT-015 |
| The `patstack.provisional` question, when asked | `questions` | PS-AUT-007 |
| Resolutions | `resolved` | Section 10 |
| Displaced effective items | `overridden` | Section 10 |
| `invalid-source` findings | `findings` | Section 7 |
| `context-in-repository` finding | `findings` | Section 4 |
| `organization-baseline-invalid` finding | `findings` | Section 7.5 |
| Status of the `discover` entry | `stages` | PS-SKL-002, PS-SKL-012 |
| Discovery facts for mode selection: the repository primary contract's state (absent, `proposed`, `approved`, invalid or incompatible) and whether a profile provides a baseline of its type | `sources` entry of the repository primary contract; `mode` is selected by PS-SKL-003 | Sections 5, 7 and 8 |

Each `sources` entry carries the path token, the trust assigned by PS-AUT-006, and `valid`. When the document was recognized, `kind` is its kind; when its front matter validated, `contract` is its contract type, `status` is its contract status (contracts) and `version` is its version (baselines and the skill manifest). An observation entry (step 7) has trust `untrusted`, `valid: true` because an observation is never validated and never excluded, and no `kind`; its trust alone keeps it out of every resolution.

**PS-KNR-003** [trace] Every consulted source MUST appear in the run report `sources` with its path token, trust and validity. (proposed: ADR-0023)

**PS-KNR-052** [trace] `sources` MUST list exactly: the skill manifest and each declared reference standard read in step 2 of section 3; every file read at the locations of steps 3 to 5, valid or not, once per version read (a repository document at the trusted revision with trust `trusted`, and its working-tree version, when it differs or when there is no trusted revision, with trust `provisional`); every file whose content the observation steps of step 7 used, including host memory files, with trust `untrusted`; and every document written by `persist`. `SKILL.md`, templates, files that do not exist, run reports and proposals are never listed. (proposed: ADR-0011, ADR-0020, ADR-0023)

## 15. Determinism guarantee

Resolution is a function, not a conversation with the model. Its inputs are the sources, the run context, the evaluation date, the task instructions, the subjects of actions, and the operator's answers. Two judged determinations feed it: the topic each task instruction concerns (visible in the resolution that cites it, and contradictions with it judged under PS-AUT-004) and the subject of each action (PS-KNR-018). Given those recorded determinations, nothing else can change the result: not the clock (section 1.2), not the network (section 2), not extension keys (PS-GEN-013), not file system listing order (PS-KNR-050), and not which model runs the skill.

**PS-KNR-007** [trace] Resolution MUST be a pure function of the sources, the run context and the evaluation date: two runs with identical inputs and answers produce identical `resolved` and `overridden`. (proposed: ADR-0019, ADR-0023)

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-KNR-001 | trace | Discovery consults exactly the discovery-order locations, in order. | SCN-026, SCN-033 |
| PS-KNR-002 | static | Only a file with a valid schema tag is a Pat Stack document. | CHK-020 |
| PS-KNR-003 | trace | Every consulted source appears in `sources` with path token, trust and validity. | CHK-050 |
| PS-KNR-004 | trace | Invalid sources are excluded entirely and reported with the code of the first failing step. | CHK-050, SCN-012, SCN-018, SCN-044 |
| PS-KNR-005 | trace | Definition of an effective item. | SCN-015 |
| PS-KNR-006 | trace | One selection per topic and action by AUT precedence and conflicts; never `observation`; displaced items in `overridden`. | CHK-050; SCN-004, SCN-005 |
| PS-KNR-007 | trace | Resolution is a pure function of its inputs. | SCN-039 |
| PS-KNR-008 | trace | Look up by exact topic before asking. | SCN-004 |
| PS-KNR-009 | judged | Judge whether a found answer's `assumptions` still hold. | RUB-005 (SCN-019) |
| PS-KNR-010 | trace | Profiles load only from the user root. | SCN-026 |
| PS-KNR-011 | trace | Determining the trusted revision (`HEAD` without a remote); reading both versions; listing differences by item id, capped at 20 lines. | SCN-013 |
| PS-KNR-012 | trace | Installed profile baselines replace the reference standard. | SCN-003 |
| PS-KNR-013 | trace | The run context is exactly the table, with defaults, validation and failure behaviour. | SCN-026 |
| PS-KNR-014 | trace | User root, profiles and run report path, and every link followed to reach them, lie outside the repository. | SCN-026 |
| PS-KNR-015 | trace | Documents written by `persist` become sources and apply for the rest of the run. | CHK-050 |
| PS-KNR-016 | trace | Undeclared-type organization baselines: only `must` items, constraining `execute`. | SCN-033 |
| PS-KNR-017 | trace | A missing consumed contract yields `knowledge-gap/contract-missing`. | SCN-032 |
| PS-KNR-018 | judged | Subject of an action and `applies_to` matching. | RUB-013 |
| PS-KNR-019 | trace | Handling of documents incompatible with the core in force. | CHK-013, SCN-018, SCN-024 |
| PS-KNR-050 | trace | Deterministic ordering of equal-authority candidates. | SCN-039 |
| PS-KNR-051 | trace | An absent or invalid manifest makes `discover` `failed`. | SCN-024 |
| PS-KNR-052 | trace | What `sources` lists, including two entries for a provisional document and untrusted entries for observations. | SCN-013, SCN-026, SCN-028 |
| PS-KNR-053 | trace | An invalid, misnamed or misplaced organization baseline blocks the run at `discover`. | SCN-044 |

## Examples

*Informative.* These examples use `code-review`, a reference skill of INTENT Phase 3; they are illustrative, not shipped.

### Example 1: discovery and resolution in `contract-execution`

The skill's manifest declares `review` as its primary contract and `architecture` as consumed, with topics `review.verify-command` (`command`) and `review.max-nits` (`choice`). The machine holds:

```
<user root>/REVIEW.md                                    contract, approved; UR-001 review.max-nits = null
<user root>/profiles/organization/acme-eng/REVIEW.md     baseline 2.4.0
<user root>/profiles/organization/acme-eng/SECURITY.md   baseline 1.2.0
<user root>/profiles/organization/acme-eng/README.md     not consulted (reserved stem)
<repo root>/REVIEW.md                                    contract, approved; REV-004 command, REV-005 review.max-nits = 3
```

The working tree equals the trusted revision. No `ARCHITECTURE.md` exists anywhere.

- Because `org/acme-eng` provides a `review` baseline, the skill's reference standard `skill/code-review:references/REVIEW.md` is not loaded (PS-KNR-012).
- `SECURITY.md` is loaded although `security` is undeclared; only its `must` items are effective, and they constrain `execute` (PS-KNR-016).
- `architecture` is absent at every scope root: `knowledge-gap/contract-missing` (PS-KNR-017).
- `review.max-nits` has two candidates: `repo:REVIEW.md#REV-005` (authority `project`) and `user:REVIEW.md#UR-001` (authority `preference`). The values differ, but binding against non-binding is settled by the conflict table without a question (PS-AUT-004).

The resulting run report fragment:

```json
{
  "sources": [
    {"path": "skill/code-review:patstack.yaml", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "skill-manifest", "version": "0.1.0"},
    {"path": "user:REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "contract", "contract": "review", "status": "approved"},
    {"path": "org/acme-eng:REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "baseline", "contract": "review", "version": "2.4.0"},
    {"path": "org/acme-eng:SECURITY.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "baseline", "contract": "security", "version": "1.2.0"},
    {"path": "repo:REVIEW.md", "trust": "trusted", "valid": true, "loaded_in": "discover", "kind": "contract", "contract": "review", "status": "approved"}
  ],
  "resolved": [
    {"topic": "review.max-nits", "source": "repo:REVIEW.md#REV-005", "authority": "project", "value": 3},
    {"topic": "review.verify-command", "source": "repo:REVIEW.md#REV-004", "authority": "project", "value": ["scripts/verify.sh"]}
  ],
  "overridden": [
    {"item": "user:REVIEW.md#UR-001", "by": "repo:REVIEW.md#REV-005"}
  ],
  "findings": [
    {"id": "F-001", "kind": "knowledge-gap", "code": "contract-missing", "severity": "info",
     "summary": "Declared consumed contract architecture is absent at every scope root.",
     "evidence": ["repo:ARCHITECTURE.md absent", "user:ARCHITECTURE.md absent", "no installed baseline of type architecture"]}
  ]
}
```

Resolving `review.verify-command` from the repository does not by itself let the command run: a repository `command` record still needs an approval question (PS-EXE-005).

### Example 2: listing differences against the trusted revision

At the trusted revision, `repo:REVIEW.md` contains `- [REV-002] MUST: Every public API change includes regression tests.` and the Applicability text "Applies to all production code in this repository." In the working tree, the rule reads `- [REV-002] WITHDRAWN: Every public API change includes regression tests.` and the Applicability text adds "except `legacy/`". Both versions are valid. The listed differences, in order:

```
repo:REVIEW.md: REV-002 changed
repo:REVIEW.md: section text changed: Applicability
```

`sources` holds `repo:REVIEW.md` twice, with trust `trusted` and with trust `provisional` (PS-KNR-052). What happens next is decided by PS-AUT-007: one `patstack.provisional` question in an interactive run, or a `provisional-unconfirmed` finding in a non-interactive one.

### Example 3: validation codes

| File | First failing step | Finding | Consequence |
|---|---|---|---|
| `repo:REVIEW.md` written for another tool, no front matter | 1 | `invalid-source/syntax-invalid` | Invalid primary contract: a bootstrap mode, the file is input to a diff (PS-BST-003). |
| `repo:REVIEW.md` whose front matter adds `authority: mandatory` | 5 | `invalid-source/schema-invalid` | Excluded; its items count as observation (PS-AUT-002). |
| `user:TECH-STACK.md` tagged `contract/0.2` under core 0.1 | 4 | `invalid-source/version-incompatible` | Excluded; the run continues (PS-KNR-019). |
| `org/acme-eng:REVIEW.md` with two items numbered `SEC-004` | 8a | `invalid-source/duplicate-id`, and `authority/organization-baseline-invalid` | Excluded, and `discover` is `blocked`: the run cannot tell what the organization mandates (PS-KNR-053). |
| `org/acme-eng:review.md`, whatever it contains | None; the name is checked before any read (section 3.2) | `invalid-source/schema-invalid`, and `authority/organization-baseline-invalid` | Not read, and `discover` is `blocked` until it is renamed or removed (PS-KNR-053). |
| `user:profiles/organization/REVIEW.md`, whatever it contains | None; the location is checked before any read (section 3.2) | `invalid-source/schema-invalid`, and `authority/organization-baseline-invalid` | Not read, and `discover` is `blocked` until it is moved into a profile directory or removed (PS-KNR-053). |

The last three rows show why profile maintainers benefit from running the static document checks (CHK-019 to CHK-034) before publishing a baseline: one invalid organization baseline stops every run on each machine that installs it.

## Related ADRs

| ADR | Title | Status |
|---|---|---|
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Approved |
| [ADR-0008](../docs/adr/0008-manifest-format.md) | Manifest format | Approved |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0011](../docs/adr/0011-trusted-revision.md) | Trusted revision | Proposed |
| [ADR-0012](../docs/adr/0012-exceptions.md) | Exceptions | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed |
| [ADR-0016](../docs/adr/0016-contract-migrations.md) | Contract migrations | Proposed |
| [ADR-0019](../docs/adr/0019-run-context-and-unattended-runs.md) | Run context and unattended runs | Proposed |
| [ADR-0020](../docs/adr/0020-host-memory-files.md) | Host memory files | Proposed |
| [ADR-0021](../docs/adr/0021-shared-vendor-filenames.md) | Shared vendor filenames | Proposed |
| [ADR-0023](../docs/adr/0023-run-report-as-evidence.md) | Run report as evidence | Proposed |
| [ADR-0024](../docs/adr/0024-profile-applicability.md) | Profile applicability | Proposed |
| [ADR-0025](../docs/adr/0025-invalid-organization-baselines.md) | Invalid organization baselines | Approved |
