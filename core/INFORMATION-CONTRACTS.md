# Information Contracts

- Status: Draft
- Normative: yes
- Core version: 0.1
- Requirement area: PS-CNT
- Depends on proposed ADRs: ADR-0007, ADR-0009, ADR-0010, ADR-0011, ADR-0012, ADR-0013, ADR-0015, ADR-0020, ADR-0021

## Purpose

*Informative.* Policy lives with the work. An information contract is the Markdown document in which a repository, or an operator, records the rules and decisions for one recurring engineering activity: how this project is reviewed, which technologies it uses, how it is architected. A skill is the reusable procedure; the information contract is the project-specific knowledge the procedure runs against.

This document defines the formats of information contracts and of baselines (the documents standards profiles and skills publish for the same contract types), and the one extraction grammar every program and every agent uses to read them. The format has two goals that pull in opposite directions, and the grammar is where they meet: a person reads and edits the file as ordinary Markdown, with structure only where a rule needs it, and a program extracts its identity, rules and decision records without interpretation, so that content can never be silently ignored or silently invented.

## Scope

This document owns:

- the document model shared by information contracts, templates and baselines (section 1);
- the extraction grammar: encoding, front matter delimiters, headings, `patstack-decision` fences, rule lines, guidance, heading slugs (section 2);
- the semantics of contract front matter, and the fields it never carries (section 3); the structure is `schemas/contract.schema.json`;
- contract types, filenames and reserved contract types (section 4);
- the headings every information contract and baseline contains (sections 5 and 9);
- rule lines, guidance, item ids, their allocation and withdrawal (section 6);
- the placement of decision records inside documents (section 7);
- contract status and approval fields (section 8);
- the baseline format, including reference standards (section 9); the structure is `schemas/baseline.schema.json`;
- how a contract references baselines without copying them (section 10);
- templates and placeholders (section 11).

It cites and does not restate:

- the fields, kinds, statuses and lifecycle of decision records, and where each scope stores its documents ([DECISION-RECORDS](DECISION-RECORDS.md));
- authority, which is derived from where an item was loaded and its force, never from document content (PS-AUT-002, [AUTHORITY](AUTHORITY.md));
- discovery, recognition of Pat Stack documents, exclusion of invalid documents and the `invalid-source` codes ([KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md));
- drift detected on `baselines[]` and on `derived_from` ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md));
- secrets (PS-EXE-010, [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md));
- the YAML subset (PS-GEN-008) and schema tags (PS-GEN-007) ([core/README.md](README.md)).

## Conventions

Normative language, requirement IDs, verification tags, proposed markers and data conventions follow [core/README.md](README.md#conventions). Terms are defined in [GLOSSARY](GLOSSARY.md). Machine identifiers are spelled exactly as in `schemas/common.schema.json`.

## 1. Document model

Three kinds of Pat Stack Markdown document share one model (ADR-0006, approved):

| Document | Schema tag kind | Where it lives | Status field |
|---|---|---|---|
| Information contract | `contract` | At a scope root: the repository root or the user root ([DECISION-RECORDS](DECISION-RECORDS.md) section 8) | `proposed` or `approved` |
| Template | `contract` | In a skill package, named by the manifest ([SKILL-PACKAGE](SKILL-PACKAGE.md) section 6) | always `proposed` |
| Baseline, including a reference standard | `baseline` | In an installed standards profile, or in a skill package's `references/` directory | none |

Each document is a UTF-8 Markdown file in two parts:

- **Front matter**: one mapping in the Pat Stack YAML subset (PS-GEN-008) between `---` lines at the top of the file, carrying the schema tag and the document's identity, status and provenance. Programs read it; people rarely need to.
- **Body**: ordinary Markdown for people, in which exactly two forms are items, that is, units of knowledge with an id that can resolve a topic, bind an action or be cited as a basis:
  - a **rule**: a labelled list item in `## Rules` (section 6);
  - a **decision record**: a fenced block with info string `patstack-decision` (section 7).

A plain list item in `## Rules` is **guidance** (section 6.2): advice the agent weighs by judgment. It is not an item.

Everything else in the body (paragraphs, tables, other lists, other code blocks, type-specific sections) is explanatory text. It helps people and agents understand the items; it has no item id, resolves no topic, binds nothing and cannot be cited as the basis of a finding.

A file is a Pat Stack document only when its front matter carries a valid schema tag (PS-KNR-002). A Pat Stack document that fails any rule of this document is invalid as a whole: it is excluded from the run, never partially applied, and reported as an `invalid-source` finding (PS-KNR-004). Requirements in this document therefore define validity; what a run does with an invalid document is defined in [KNOWLEDGE-RESOLUTION](KNOWLEDGE-RESOLUTION.md).

## 2. Extraction grammar

Every Pat Stack Markdown document (information contract, baseline, template, reference standard) is read by these rules exactly. Any violation makes the document invalid with `invalid-source` code `syntax-invalid` (PS-CNT-013), so content can never be silently ignored.

### 2.1 Encoding and front matter

1. The file is UTF-8 without a byte order mark; a BOM is a violation.
2. CRLF and lone CR line endings are normalized to LF before anything else.
3. Line 1 is exactly `---`. The front matter ends at the next line that is exactly `---` (no `...` terminator, no trailing text). Missing either delimiter is a violation. The lines between are one YAML-subset mapping (PS-GEN-008).
4. The body is everything after the closing delimiter.

### 2.2 Headings

Only ATX headings are recognized (one to six `#` at column 0, then a space). A section `## X` runs from its heading line to the next line starting with `# ` or `## `. `###` and deeper headings are allowed inside any section, including `## Rules`.

### 2.3 Decision blocks

1. An opening fence is a line at column 0 consisting of three or more backticks followed immediately by the info string; the info string, trimmed of trailing spaces, is exactly `patstack-decision`.
2. The block closes at the next line at column 0 consisting only of backticks, at least as many as the opening fence, optionally followed by spaces. An unclosed block is a violation.
3. The content is one YAML-subset mapping validating as a decision record.
4. A `patstack-decision` info string anywhere else (indented, inside a list item, inside a blockquote line starting with `>`, or opened with tildes) is a violation, and so is an info string that only resembles it (see below).
5. Fenced blocks with any other info string are opaque: their lines are not scanned for headings, rule lines or records.

For rules 4 and 5: any other fenced block is one opened at column 0 by three or more backticks or three or more tildes, with any info string other than `patstack-decision` or none, and closed by the next line at column 0 consisting only of the same fence character, at least as many as the opening fence, optionally followed by spaces. A line whose opening backticks are closed on the same line, by a run of exactly as many backticks, holds inline code: `` ```x``` is code `` opens nothing and is ordinary text. Lines inside an opaque block are content of that block and are not scanned, except for a fence inside a fence, as the next paragraph defines. This is what lets a document show an example record inside a longer outer fence without creating one. An opaque block left unclosed at the end of the file is a violation, as an unclosed decision block is (rule 2), so that an unclosed fence can never hide the rest of a document.

A fence inside a fence is a violation: inside any fenced block, decision or opaque, a line that has, after any prefix, at least as many of the block's fence character as its opening fence, and that neither closes the block nor holds inline code as above. Such a line nearly always means that the block was never closed, or that its closing fence is indented, and it would otherwise hide everything up to the next closing fence. An example that shows a fence uses a longer outer fence, or the other fence character. A *prefix*, here and below, is any run of white space, `>`, list markers and checkboxes at the start of a line, with or without spaces between them.

Lines inside a `patstack-decision` block are the record's content only: they are not scanned for headings or rule lines, so a YAML list item such as `- REV-001` at column 0 inside a record under `## Rules` is part of the record, not a rule line.

An info string resembles `patstack-decision` when, in any letter case and leaving out text in single or double quotes, one of its words starts with `patstack`, or ends with `decision` and contains no `=` or `/`. Outside fenced blocks, a line is a violation under rule 4 when it has, after any prefix, three or more backticks or tildes that open no inline code, its info string resembles `patstack-decision`, and it fails rule 1. Examples are a space between the backticks and the info string, `Patstack-Decision`, `pat-stack-decision` and `patstack-decision yaml`. Info strings such as `yaml title="patstack-decision example"` and `ts src/decision.ts` do not resemble it. At column 0 such a line still opens a block, whose content is not scanned, so that one mistake is reported once. A record can be rejected, but never silently skipped.

### 2.4 Rule lines and guidance (inside `## Rules`)

A list item in `## Rules` is either a **rule line**, when it starts with a label, or **guidance**, when it does not. A label is an item id in square brackets, a keyword and a colon:

```
- [REV-002] MUST: Every public API change includes regression tests.
- Prefer small, reviewable changes over large ones.
```

The first item is a rule; the second is guidance. Lines inside fenced blocks are never list items (section 2.3).

1. **List marker lines.** A list marker is `-`, `*`, `+`, or one to nine digits followed by `.` or `)`; all are equivalent. A list marker line is a line that, after optional indentation, starts with one or more list markers, each followed by at least one space or tab or by the end of the line. Its text is what follows its last marker, and can be empty: the text of the item then starts on the next line that is not blank, without the list markers of that line.
2. **Where an item starts.** A list marker line starts a new item when it is not indented, when no item is open, or when its text attempts a label (rule 5) and the open item already has text. Any other list marker line is part of the open item: a plain nested list belongs to the item above it.
3. **Where an item ends.** An open item takes in every following line until a new item, a heading, a line at column 0 that opens a fenced block, the end of the section, or, after one or more blank lines, a line that is not indented. A rule can therefore wrap over several lines.
4. **Text.** The text of an item is its lines, without the list markers that start the first one, each trimmed, blank lines dropped, joined by single spaces. Wrapping a rule differently does not change it.
5. **Attempted labels.** After an optional task-list checkbox and any leading `*`, `_` or backticks, an item attempts a label when its text starts with `[`, unless that bracket opens a Markdown link (`[text](` or `[text][`) or a checkbox (`[ ]`, `[x]`, `[X]`), with or without text after it; or when it starts with a keyword in capitals followed by a colon, with or without one word before the keyword. As a regular expression:

   ```
   ^(?:\[[ xX]\][ \t]+)?[*_`]*(?:\[(?![ xX]\](?:[ \t]|$))(?![^\]]*\][(\[])|(?:\S+ )?(?:MUST NOT|MUST|SHOULD NOT|SHOULD|MAY|WITHDRAWN)[*_`]*:)
   ```

6. **Rule lines.** The whole text of an item that attempts a label matches this pattern; if it does not, that is a violation:

   ```
   ^\[(?<id>[A-Z][A-Z0-9]{1,9}-[0-9]{3,})\] (?<kw>MUST NOT|MUST|SHOULD NOT|SHOULD|MAY|WITHDRAWN): (?<text>\S.*)$
   ```

   So `- [REV-002] MUTS: ...`, `- MUST: ...` and `- **[REV-002]** MUST: ...` make the document invalid. A mistake in a label is reported, never read as guidance.
7. **Force.** `MUST`, `MUST NOT` give `must`; `SHOULD`, `SHOULD NOT` give `should`; `MAY` gives `may`; `WITHDRAWN` gives no force and the rule is never effective. Item ids with prefix `PS` are forbidden. A keyword anywhere other than in a label gives no force: `- Tests MUST be fast.` is guidance.
8. **Other text.** Paragraphs that are not part of a list item are allowed inside `## Rules` and are explanatory.
9. **Stray labels.** A label states a rule only where the text of a list item in `## Rules` starts. Anywhere else in the body, a label is a violation, because its rule would be lost: under any other heading or before the first one, and inside `## Rules` in a paragraph, a quote, a table, a heading, a wrapped line, or after other text. So the text of every heading, item and paragraph of the body contains no match for this pattern, apart from the label with which the text of an item in `## Rules` starts (rule 5), to which rule 6 applies. Items and paragraphs outside `## Rules` are delimited as inside it (rules 1 to 4). The text of a paragraph is formed like that of an item (rule 4); a blank line ends it.

   ```
   \[[^\][]*\][*_`]*(?:\s+[*_`]*)?(?:MUST NOT|MUST|SHOULD NOT|SHOULD|MAY|WITHDRAWN)[*_`]*:
   ```

   Text that only cites an item, such as `[REV-002] and its exceptions`, does not match. A label inside inline code does: an example of a label belongs in a fenced block.
10. **Lone markers.** A list marker alone on its line can be a wrapped line that holds only `80.`, which would cut the rule above it short. An item whose first line has no text is therefore a violation when the item has no text at all, or when that line directly follows a line of the item above and the item's text attempts no label. The exception is a break: three or more `-`, or three or more `*`, with only spaces or tabs between and around them, as in `- - -`.

White space, in "trimmed", "blank" and "prefix" as in the patterns, is what `\s` matches in ECMAScript regular expressions, so it includes a no-break space. An indented line starts with a space or a tab.

*Informative.* Where a requirement selects a value (a database, a command, a threshold), a baseline or information contract expresses it best as a `choice` or `command` record rather than as a rule, because conflicts between records are detected mechanically by topic and value, while conflicts between rules are a judgment (PS-AUT-004).

### 2.5 Heading slugs

Heading slugs are used by `steps-path` anchors ([SKILL-PACKAGE](SKILL-PACKAGE.md) section 5). They follow GitHub's rules, stated here so that no external reference is needed: take the heading text after the `#` run and the following space; lowercase it; remove every character that is not a Unicode letter, a Unicode digit, a space, a hyphen or an underscore; replace each space with a hyphen; if the slug already occurred earlier in the same file, append `-1`, `-2` and so on, in document order. Example: `## Execution (v2)` gives `execution-v2`.

### 2.6 References

Documents point at sources and items with the reference formats of `schemas/common.schema.json`: path token `<root>:<relative-path>`; item reference `<path token>#<item-id>`; task tokens `task:Q-NNN` (a task answer) and `task:I-NNN` (a task instruction); proposal item reference `task:P-NNN#<item-id>` (an item of a bootstrap proposal answered `task-only`). Examples: `repo:REVIEW.md#REV-002`, `user:TECH-STACK.md#TS-004`, `org/acme-eng:REVIEW.md#SEC-004`, `team/platform:TECH-STACK.md#PLT-010`, `skill/code-review:references/REVIEW.md#CR-012`, `task:Q-002`, `task:P-001#REV-003`.

Inside information contracts and baselines, item references appear in the decision record fields `waives` and `derived_from.ref` ([DECISION-RECORDS](DECISION-RECORDS.md)). Task tokens and proposal item references appear only in run reports ([RUN-REPORT](RUN-REPORT.md) section 4).

**PS-CNT-013** [static] Front matter, `patstack-decision` fences, rule lines and heading slugs MUST follow the extraction grammar of this section exactly; a document that deviates from it in any way MUST be treated as invalid with code `syntax-invalid`. (proposed: ADR-0007)

## 3. Contract front matter

The front matter of an information contract identifies the document and records its approval and baseline provenance. `schemas/contract.schema.json` defines the structure; this table defines the meaning. "Req" is R (present in every contract), O (can be omitted) or C (conditional, as stated).

| Field | Type | Req | Allowed values | Meaning |
|---|---|---|---|---|
| `patstack` | string | R | `schema-tag-contract` | The kind `contract` and the core version of the format (PS-GEN-007). |
| `contract` | string | R | `contract-type` | The contract type. The filename is its upper-case form plus `.md` (PS-CNT-002), and the type owns the topic namespace of the same name. |
| `status` | string | R | `contract-status` | `proposed` until approved; only an `approved` contract's items can be effective (PS-KNR-005). |
| `approved_by` | string | C | non-empty; present if and only if `status` is `approved` | The human who approved the contract. Trust still comes from location and revision (PS-AUT-006), not from this field. |
| `approved_on` | string | C | `date`; present if and only if `status` is `approved` | The UTC date of approval. |
| `baselines` | array | O | items `{source: baseline-source, version: semver}`, both present; unique by `source` | The baselines of this contract's type (organization, team, or reference standard) and the version of each that this contract was last reconciled against (section 10). |
| `x-*` | any | O | | Extensions without governance effect (PS-GEN-009, PS-GEN-013). |

The front matter is a closed object. These fields in particular never appear, and each is a schema violation:

| Forbidden field | Why |
|---|---|
| `authority`, `mandatory` | Authority is derived from the location an item was loaded from and its force (PS-AUT-002). A document that could declare itself mandatory would let any repository forge policy (scenario SCN-012). |
| `scope` | The scope of a document is the scope root it sits in; a repository cannot declare itself organization policy. |
| `trust` | Trust is assigned by location and revision (PS-AUT-006). |
| `force` | Force belongs to items: a rule's keyword, a record's `force` field. |
| `exceptions`, `decisions` | Records live in `patstack-decision` blocks in the body (section 7), in one place and one format. |
| `schema_version`, `baseline_version` | Replaced by the schema tag and by `baselines[]`. |

**PS-CNT-001** [static] An information contract MUST be a UTF-8 Markdown file, without byte order mark, whose front matter validates against `schemas/contract.schema.json` and names each `source` in at most one entry of `baselines[]`.

**PS-CNT-007** [static] Information contract and baseline front matter MUST NOT carry authority, scope, trust or force fields.

## 4. Contract types and filenames

A contract type is a `kebab-id` naming one kind of information contract: `review`, `tech-stack`, `architecture`, `grilling`. It does three things at once:

- it fixes the filename: the type upper-cased (ASCII letters only; digits and hyphens unchanged) plus `.md`;
- it fixes where the document sits: directly at a scope root, with no subdirectory ([DECISION-RECORDS](DECISION-RECORDS.md) section 8);
- it owns the topic namespace of the same name: every topic of the form `<contract-type>.<subject>` is answered in that file (PS-DEC-005).

| Contract type | Filename | Topic example |
|---|---|---|
| `review` | `REVIEW.md` | `review.verify-command` |
| `tech-stack` | `TECH-STACK.md` | `tech-stack.database` |
| `architecture` | `ARCHITECTURE.md` | `architecture.style` |
| `grilling` | `GRILLING.md` | `grilling.depth` |

Because the mapping from topic to file is a pure function, any skill, at any scope, finds the record for `tech-stack.database` in `TECH-STACK.md` without configuration, and every skill that consumes the same contract type shares the same knowledge.

**PS-CNT-002** [static] An information contract's filename MUST be its `contract` value upper-cased plus `.md`, and the file MUST sit directly at the root of its scope root. (proposed: ADR-0009)

### 4.1 Reserved contract types

Some names are reserved, either because the core uses them as topic namespaces (`patstack`, `task`) or because the file the type would map to already has an established meaning to forges, agent hosts or project conventions:

| Reserved type | Would map to | Why reserved |
|---|---|---|
| `patstack` | `PATSTACK.md` | Topic prefix reserved for the core. |
| `task` | `TASK.md` | Topic prefix reserved for task topics (PS-INT-014). |
| `agents`, `claude`, `gemini` | `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` | Host memory files, which agent hosts inject as instructions and which are only `observation` to Pat Stack under the proposed ADR-0020. |
| `readme`, `license`, `licence`, `changelog`, `contributing`, `codeowners` | `README.md`, `LICENSE.md`, `LICENCE.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `CODEOWNERS.md` | Established project files whose readers do not expect policy semantics. |

The `contract-type` definition in `schemas/common.schema.json` rejects these values, so a manifest, information contract or baseline that uses one fails schema validation.

**PS-CNT-010** [static] The contract types `patstack`, `task`, `agents`, `claude`, `gemini`, `readme`, `license`, `licence`, `changelog`, `contributing` and `codeowners` are reserved and MUST NOT be used. (proposed: ADR-0009, ADR-0021)

### 4.2 Filenames shared with other tools

Some information contract filenames, such as `SECURITY.md` and `REVIEW.md`, are also read by forges and other agent tools, with their own semantics and their own trust models. Under the proposed resolution (ADR-0021), Pat Stack shares these files rather than renaming its own: the body stays readable as plain guidance to every reader, while the front matter and decision blocks are inert text to tools that do not know Pat Stack. A shared file is one policy for every reviewer of the repository, which fits the principle that the execution layer is the documentation. ADR-0021 documents the known collisions, including a tool that reads such a file from a pull request's own head, where Pat Stack's unattended runs read only the trusted revision (PS-AUT-007).

## 5. Required headings

Every information contract has three level-two sections. Each of these heading lines is exactly `## Applicability`, `## Rules` or `## Decisions` (trailing spaces ignored); a heading with other text, such as `## Scope` or `## Rules (current)`, is a different section and does not satisfy the requirement.

| Heading | Holds |
|---|---|
| `## Applicability` | Explanatory text saying what the information contract governs: which code, which activities, which parts of the repository. The path reach of an individual record is its `applies_to` field, not this text. |
| `## Rules` | The document's rule lines and guidance (section 6), and explanatory paragraphs. It can hold guidance only, or nothing yet. |
| `## Decisions` | The conventional home of decision records (section 7). It can be empty, or hold only explanatory text, while no decision is recorded. |

Other sections can be added freely:

- `## Exceptions` is the conventional home of `exception` records (section 7).
- A template can define type-specific headings, such as `## Boundaries` in an `ARCHITECTURE.md` template or `## Review scope` in a `REVIEW.md` template (section 11). Their text is explanatory, apart from decision records, and holds no rules (PS-CNT-004).

The order of sections is free; the order in which they are listed above is the conventional one. When a heading appears more than once, every section with that heading is read as part of it: rule lines in a second `## Rules` section are rules like those in the first.

**PS-CNT-003** [static] An information contract MUST contain the headings `## Applicability`, `## Rules` and `## Decisions`.

## 6. Rule lines, guidance, item ids, allocation and withdrawal

### 6.1 Rules

A rule is a normative statement in one rule line: `- [<item-id>] <KEYWORD>: <text>`. The keyword gives the rule its force (section 2.4); the text says what has to hold. Rules are cumulative and applied by judgment: every effective rule applies, and whether a change satisfies a rule, or whether two rules contradict each other, is decided by the agent and cited by item reference (PS-AUT-004, rubric RUB-010).

A rule line in an information contract body reads like a requirement because it is one: the keywords are those of BCP 14, applied to the project, not to the Pat Stack core.

```markdown
## Rules

- [REV-001] MUST: Authentication boundaries remain intact.
- [REV-002] MUST NOT: Sensitive values appear in logs.
- [REV-003] SHOULD: A pull request changes fewer than 400 lines.

Rules REV-001 and REV-002 come from the incident review of 2026-03.
```

The paragraph after the rules is explanatory text: allowed, and not an item.

A label is needed only for a rule that has to be enforced, waived, cited or tracked. Everything else can be written as plain bullets.

**PS-CNT-004** [static] Every list item inside `## Rules` MUST be either a rule line matching the grammar of section 2.4 or guidance that attempts no label; rules MUST NOT exist anywhere else in a document.

A rule label outside `## Rules` makes the document invalid (section 2.4, rule 9). It is never read as explanatory text, because its author would believe in a rule that no agent applies. An example of a rule line belongs in a fenced block.

### 6.2 Guidance

Guidance is how a document advises without binding: preferences, heuristics, the reasoning a good engineer would bring to this project. The agent weighs it, together with the task and the code, and is free to find a better way than the one it suggests.

Because guidance has no item id and no force, it cannot be the basis of a finding, be waived by an exception, take part in the conflict table or be tracked for drift, and it can be edited or removed freely after approval. When guidance disagrees with an effective item, a task instruction or a task answer, the latter applies and no conflict is reported. A finding prompted by guidance alone is a finding without a basis, so it is never `blocking` (PS-EXE-009). Guidance that has to hold gets a label.

Guidance counts only where the rules beside it would: in a valid, admitted and `approved` contract, or in an effective baseline. In an organization baseline whose contract type the manifest does not declare, only `must` items are effective (PS-KNR-016), so its guidance is not used.

**PS-CNT-052** [judged] In `execute` and `validate`, the agent SHOULD weigh the guidance of every document whose rules can be effective in the run; it MUST NOT let guidance resolve a topic, override an effective item, a task instruction or a task answer, or serve as the basis of a finding. Floor: PS-KNR-003. Rubric: RUB-016.

### 6.3 Item ids

Every item, rule or record, has an item id of the form `<PREFIX>-<NNN>`: an upper-case prefix of 2 to 10 letters and digits starting with a letter, a hyphen, and at least three digits (`item-id`). The document's author chooses the prefixes, and a document can use several (`REV` for review rules, `SEC` for security rules). The prefix `PS` is reserved for core requirement IDs.

For allocation and uniqueness, an item id's prefix is the text before the hyphen and its number is the decimal value of its digits; two ids with the same prefix and the same number (`REV-003` and `REV-0003`) are the same id. A new id has the width of the ids already used with its prefix in the document, and at least three digits.

The rules for ids:

- **Unique.** Rules and records share one id space per document; no two items have the same id.
- **Allocated upward.** A new item takes the highest number ever used with its prefix in that document, plus one. "Ever used" includes items that were later withdrawn, superseded or revoked, and, for a document under version control, ids that existed in any earlier revision.
- **Never reused.** An id once used in a document never names another item in it.
- **Never deleted after approval.** Once a document has been `approved`, no item leaves it. A rule is retired by rewriting its keyword to `WITHDRAWN` and keeping its text; a record is retired by superseding or revoking it ([DECISION-RECORDS](DECISION-RECORDS.md) section 4).

```markdown
- [REV-003] WITHDRAWN: A pull request changes fewer than 400 lines.
- [REV-007] SHOULD: A pull request changes fewer than 600 lines.
```

Changing an approved rule's keyword to anything other than `WITHDRAWN`, or changing its text (section 2.4, rule 4), removes the rule that was approved; it counts as a deletion. A rule that has to say something different is withdrawn and replaced by a new rule with a new id, as above. This keeps every item reference that a run report, a record or a finding ever cited pointing at the text it cited.

Baselines have no contract status, so the no-deletion clause of PS-CNT-005 does not bind them: a new baseline version can withdraw, reword or remove a rule. A baseline record still changes only by supersession or revocation (PS-DEC-004). Either way, a changed baseline item reaches the information contracts derived from it as drift, not silently (PS-DRF-002). Baseline ids are still unique, allocated upward and never reused (PS-CNT-005).

**PS-CNT-005** [static] Item ids MUST be unique within a document across rules and records; a new id MUST be the highest number ever used for its prefix in that document plus one; once a document has been `approved`, items MUST NOT be deleted from it: a rule is withdrawn by rewriting its keyword to `WITHDRAWN`, a record is superseded or revoked. (proposed: ADR-0007)

## 7. Placement of decision records

A decision record is a structured, attributable record of one choice, command or exception (proposed placement, ADR-0007). Inside an information contract or baseline, each record is one fenced block whose info string is exactly `patstack-decision`, at the top level of the body: not indented, not inside a list item or blockquote, and fenced with backticks (section 2.3). The block content is the record's YAML-subset mapping; its fields, kinds and statuses are defined in [DECISION-RECORDS](DECISION-RECORDS.md).

````markdown
## Decisions

```patstack-decision
id: REV-004
kind: command
topic: review.verify-command
status: approved
origin: authored
statement: The canonical verification command is scripts/verify.sh.
value: ["scripts/verify.sh"]
approved_by: Jane Doe
approved_on: "2026-11-20"
```
````

Placement conventions:

- `choice` and `command` records go under `## Decisions`; `exception` records under `## Exceptions`. A record placed under another heading is still a record: placement by heading is a convention for readers, not a rule.
- An open decision, one the project still has to make, is a `proposed` record, usually with options and the option the agent recommends; a run that needs its topic asks it (PS-DEC-009). There is no separate "open decisions" list.
- A record's topic prefix equals the document's `contract`, and a document has at most one effective record per topic (PS-DEC-005).
- An embedded record omits the schema tag `patstack`; the enclosing document carries it.

**PS-CNT-006** [static] Decision records inside an information contract or baseline MUST be top-level fenced code blocks with info string exactly `patstack-decision`, one record per block, and MUST NOT carry the schema tag `patstack`. (proposed: ADR-0007)

## 8. Contract status and approval fields

An information contract as a whole is either `proposed` or `approved` (`contract-status`):

- **`proposed`**: a draft. A template is always `proposed`. A `proposed` repository contract is the input of a bootstrap, which offers changes to it as a diff and never overwrites it (PS-BST-003). None of a `proposed` contract's items is effective (PS-KNR-005); its content counts only as observation (PS-AUT-002).
- **`approved`**: the contract's items can be effective, subject to their own status, trust, expiry and applicability (PS-KNR-005). It carries `approved_by` and `approved_on`.

An information contract becomes `approved` in one of two ways:

- a `persist` write approved by the operator in a run: the write of an approved bootstrap proposal (PS-BST-009), or the creation of a missing contract in minimal form (PS-DEC-013); `approved_by` then names the run's operator (PS-SKL-011);
- a human edit to the file; a repository contract changed this way is `trusted` only once the edit reaches the trusted revision (PS-AUT-006, PS-AUT-007), while a user contract is `trusted` as soon as it is saved under the user root.

`approved_by` records accountability, not trust: a repository contract is believed because of where it was read from and at which revision, never because of the name it carries (PS-AUT-006). Approval of a contract does not freeze its content; it freezes its items, which change only through new items, withdrawal, supersession and revocation (PS-CNT-005, PS-DEC-004).

**PS-CNT-012** [static] An `approved` information contract MUST carry `approved_by` and `approved_on`.

## 9. Baselines

A baseline is a Markdown document of rules and decision records for one contract type, published in a standards profile or shipped in a skill package as a reference standard. Where an information contract is a project's or an operator's own policy, a baseline is a standard that a team, an organization or a skill maintainer offers to every repository at once. It is replaceable: an organization swaps its profile, and every skill keeps working.

### 9.1 Where baselines live

| Baseline | Location | Baseline source |
|---|---|---|
| Organization profile baseline | `<user root>/profiles/organization/<profile-id>/<CONTRACT>.md` | `org/<profile-id>` |
| Team profile baseline | `<user root>/profiles/team/<profile-id>/<CONTRACT>.md` | `team/<profile-id>` |
| Reference standard | `<skill package>/references/<CONTRACT>.md` | `skill/<skill-id>` |

Profiles are installed by the operator, out of band, under the user root (proposed, ADR-0013); the directory a profile is installed in, not its content, makes it an organization or team profile ([DECISION-RECORDS](DECISION-RECORDS.md) section 8). A baseline source and a contract type together identify exactly one baseline document.

**PS-CNT-050** [static] A baseline's filename MUST be its `contract` value upper-cased plus `.md`, and the file MUST sit directly in its profile directory or, for a reference standard, in the skill package's `references/` directory. (proposed: ADR-0009, ADR-0013)

### 9.2 Baseline front matter

`schemas/baseline.schema.json` defines the structure; this table defines the meaning.

| Field | Type | Req | Allowed values | Meaning |
|---|---|---|---|---|
| `patstack` | string | R | `schema-tag-baseline` | The kind `baseline` and the core version of the format (PS-GEN-007). |
| `contract` | string | R | `contract-type` | The contract type this baseline governs; the filename derives from it (PS-CNT-050). |
| `profile` | string | R | `kebab-id` | The owning profile: the profile directory name, or the skill id for a reference standard. |
| `version` | string | R | `semver` | This baseline's own version, independent of every other baseline in the profile and, for a reference standard, of the skill version. |
| `exception_approvers` | array | O | unique non-empty strings | The names accountable for approving exceptions to this baseline's `must` items. Absent means its mandatory items cannot be waived. |
| `x-*` | any | O | | Extensions without governance effect. |

A baseline has no `status`: it is in force because the operator installed it (or, for a reference standard, because the skill ships it), not because of a field. It has no `scope`: the profile directory assigns organization or team, and the authority of its items follows from that location and their force (PS-AUT-002). The forbidden fields of section 3 are forbidden here too (PS-CNT-007).

`exception_approvers` is an accountability label matched as a string against an exception's `approved_by`, not authentication; the conditions under which an exception is valid are defined by PS-AUT-008 (proposed, ADR-0012).

**PS-CNT-008** [static] A baseline's front matter MUST validate against `schemas/baseline.schema.json`; its `profile` MUST equal its profile directory name (or the skill id for a reference standard); each baseline MUST carry its own `version`. (proposed: ADR-0013)

### 9.3 Baseline body

A baseline uses the same extraction grammar, rule lines, guidance, item ids and record placement as an information contract. Its body has `## Applicability` and `## Rules`; `## Decisions` and any other heading are allowed.

Records in a baseline have a record `status` like any record, and only `approved` ones can be effective (PS-KNR-005). Unlike a record in an information contract, a baseline record always states its `force`: in a contract, an absent `force` means `must` (PS-DEC-008), and carrying that default into a baseline would turn an omission into an organization mandate.

**PS-CNT-051** [static] A baseline MUST contain the headings `## Applicability` and `## Rules`.

**PS-CNT-014** [static] Every decision record in a baseline MUST state `force` explicitly. (proposed: ADR-0007)

### 9.4 Baseline versions

A baseline's `version` is SemVer 2.0.0, compared by SemVer precedence. Drift detection compares the version an information contract was last reconciled against with the version installed now ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 2), so a change published without a new version is invisible to `baseline-updated` drift. Each baseline is versioned on its own, so an update to an organization's `SECURITY.md` baseline causes no drift in repositories' `REVIEW.md` contracts.

## 10. Referencing baselines

An information contract records which baselines of its type it was reconciled against in `baselines[]`, one entry per baseline source, with the version it last reconciled against:

```yaml
baselines:
  - source: org/acme-eng
    version: "2.3.0"
```

- Bootstrap fills `baselines[]`: in `policy-bootstrap`, with every effective profile baseline of the information contract's type (PS-BST-007); in `raw-bootstrap`, with the skill's reference standard as `skill/<skill-id>` (PS-BST-008).
- Drift compares each entry with what is installed now: `baseline-updated`, `baseline-older` and `baseline-unavailable` ([GOVERNANCE-DRIFT](GOVERNANCE-DRIFT.md) section 2).
- After bootstrap, a run changes an entry only through `persist`, with approval, when the operator answers a drift question with `adopt` or `keep` (PS-DRF-004); a human can also edit it directly.

An information contract references an organization's mandatory items; it never copies them. The organization's `must` items apply to the repository through the organization profile with authority `mandatory`, whether the contract mentions them or not (PS-AUT-002). A copy would add nothing and would do harm: it would be a second item, with `project` authority, that survives when the organization changes or withdraws its rule, and it would turn a later baseline update into an apparent contradiction between the project and its own copy instead of reportable drift.

An information contract can adopt a baseline's non-mandatory item as its own decision: a `choice` or `command` record that carries `derived_from`, naming the baseline item and the baseline version it came from ([DECISION-RECORDS](DECISION-RECORDS.md) section 6). The adopted record then binds the project as its own policy, and a later change to the source item is reported as `derived-item-changed` drift.

"Copies" in PS-CNT-009 covers a `proposed` or `approved`, unexpired repository record whose `derived_from` names a `must` item of an organization profile, and a repository rule that repeats one verbatim (CHK-030). A rejected, superseded, revoked or expired record is history: it keeps its `derived_from`, even when the source item has since become a `must` item, and is not a copy.

**PS-CNT-009** [static] A repository information contract MUST NOT copy a `must` item of an organization profile; it references the baseline through `baselines[]`.

## 11. Templates and placeholders

A template is a skill-shipped information contract with `status: proposed`, declared by the manifest's primary contract entry, from which bootstrap builds the proposed primary contract (PS-PKG-005, PS-BST-002). It is a complete information contract in every respect except approval: front matter with `patstack`, `contract` and `status: proposed`, the three headings of section 5, and whatever rules, records and type-specific headings the skill offers as a starting point.

A template typically holds:

- rules the skill offers to every project as the starting policy, which become project rules only when the operator approves the proposal built from them;
- open decisions as `proposed` records, each with options and the option the skill recommends, for the topics every project of this type has to settle; records in a template carry `origin: bootstrapped`, the origin they have in every proposal built from it;
- type-specific headings with explanatory text, guiding the person who reads the information contract.

A placeholder is the text `{{`, a name or short instruction, and `}}`, standing in the front matter or the body for content that bootstrap or the operator fills in: `{{project-name}}`, `{{List the module boundaries and their owners.}}`. Placeholders mark a document as unfinished, which is why they are confined to `proposed` documents. A placeholder in a front matter value is quoted, because YAML reads a bare `{{` as a mapping. Because an `approved` information contract carries none, in either part (CHK-022), every placeholder is replaced or removed before a proposal is written with `status: approved`.

**PS-CNT-011** [static] A template MUST have `status: proposed` and no approval fields; `{{placeholder}}` text MUST appear only in `proposed` documents.

## 12. Secrets

Secrets never belong in an information contract, baseline, template or record. The rule, and the scan that aids it, are owned by [EXECUTION-PRINCIPLES](EXECUTION-PRINCIPLES.md) (PS-EXE-010, CHK-033). A contract that needs a credential names where it comes from (an environment variable, a secret manager entry), never its value.

## 13. Mapping the original sketch to this format

*Informative.* The author's intent ([docs/INTENT.md](../docs/INTENT.md), section 11) sketches a `REVIEW.md` with front matter `patstack_contract`, `schema_version`, `baseline_version` and `status`, and the sections Scope, Requirements, Project Decisions, Verification, Acceptance Criteria, Approved Exceptions and Open Decisions. Each part has a home in this format:

| Sketch | This format | Why |
|---|---|---|
| `patstack_contract: review`, `schema_version: "1.0"` | `patstack: contract/0.1` and `contract: review` | One schema tag carries kind and core version (PS-GEN-007). |
| `baseline_version: "1.2.0"` | `baselines: [{source: org/acme-eng, version: "1.2.0"}]` | An information contract can be reconciled against several baselines, each versioned on its own. |
| `status: approved` | `status: approved` plus `approved_by` and `approved_on` | Approval is attributable (PS-CNT-012). |
| `## Scope` | `## Applicability` | "Scope" names only where a decision applies and is stored (task, repository, user, team, organization). |
| `## Requirements` (plain bullets) | `## Rules`: plain bullets carry over as guidance; a requirement that has to be enforced becomes a rule line, such as `- [REV-001] MUST: Authentication boundaries remain intact.` | Ids make rules citable; keywords give them force. |
| `## Project Decisions` (plain bullets) | `choice` records under `## Decisions`, such as topic `tech-stack.database` in `TECH-STACK.md` | Decisions get topics, so they are reused and checked for conflicts mechanically. A technology choice belongs to the `tech-stack` contract, not the review contract. |
| `## Verification`, "Canonical command: scripts/verify.sh" | A `command` record, topic `review.verify-command`, `value: ["scripts/verify.sh"]` | An argv record a skill can run under PS-EXE-005, instead of prose to interpret. |
| `## Acceptance Criteria` | Rule lines, such as `- [REV-008] MUST: A change with a blocking finding is not merged.`, and the skill's mapping of its severities onto `blocking`, `warning`, `info` | Acceptance is policy (a rule) applied through the core's fixed severities. |
| `## Approved Exceptions` | `exception` records under `## Exceptions` | Exceptions name what they waive, where, until when, and who approved them ([DECISION-RECORDS](DECISION-RECORDS.md) section 7). |
| `## Open Decisions` | `proposed` records | An open decision is asked when a run needs it (PS-DEC-009). |

The severity mapping is skill procedure in `SKILL.md`; a project changes acceptance only through rule lines with force `must`, which become finding bases (PS-EXE-009). A section of a contract that describes a severity mapping binds nothing, because only rule lines and records are items.

## Requirements index

| ID | Tag | Summary | Verified by |
|---|---|---|---|
| PS-CNT-001 | static | An information contract is UTF-8 Markdown without BOM with valid contract front matter; one `baselines[]` entry per source. | CHK-019, CHK-020 |
| PS-CNT-002 | static | Filename is the upper-cased contract type plus `.md`, directly at the scope root. | CHK-021 |
| PS-CNT-003 | static | `## Applicability`, `## Rules` and `## Decisions` are present. | CHK-007, CHK-022 |
| PS-CNT-004 | static | Every list item in `## Rules` is a well-formed rule line or guidance; rule labels exist nowhere else. | CHK-023 |
| PS-CNT-005 | static | Item ids unique, allocated upward, never deleted after approval; withdrawal and supersession instead. | CHK-024, CHK-029 |
| PS-CNT-006 | static | Records are top-level `patstack-decision` blocks, one per block, without a schema tag. | CHK-025 |
| PS-CNT-007 | static | No authority, scope, trust or force field in contract or baseline front matter. | CHK-020, SCN-012 |
| PS-CNT-008 | static | Baseline front matter validates; `profile` matches its directory or skill id; own `version`. | CHK-020, CHK-032 |
| PS-CNT-009 | static | A repository contract never copies an organization `must` item; it references the baseline. | CHK-030, SCN-003 |
| PS-CNT-010 | static | Reserved contract types are never used. | CHK-021 |
| PS-CNT-011 | static | Templates are `proposed` without approval fields; placeholders only in `proposed` documents. | CHK-007, CHK-022 |
| PS-CNT-012 | static | An `approved` contract carries `approved_by` and `approved_on`. | CHK-020 |
| PS-CNT-013 | static | The extraction grammar is followed exactly; any deviation is `syntax-invalid`. | CHK-019 |
| PS-CNT-014 | static | Every record in a baseline states `force`. | CHK-034 |
| PS-CNT-050 | static | A baseline's filename is its upper-cased contract type plus `.md`, directly in its profile or `references/` directory. | CHK-021 |
| PS-CNT-051 | static | A baseline contains `## Applicability` and `## Rules`. | CHK-022 |
| PS-CNT-052 | judged | Guidance is weighed, and never resolves a topic, overrides an item or serves as a basis. | RUB-016 (SCN-043) |

## Examples

*Informative.* Illustrative, not shipped. Names and organizations are fictitious.

### A minimal approved `REVIEW.md`

````markdown
---
patstack: contract/0.1
contract: review
status: approved
approved_by: Jane Doe
approved_on: "2026-11-20"
baselines:
  - source: org/acme-eng
    version: "2.3.0"
---

# Code review contract

## Applicability

Applies to all production code in this repository.

## Rules

- [REV-001] MUST: Authentication boundaries remain intact.
- [REV-002] MUST: Every public API change includes regression tests.
- [REV-003] SHOULD: A pull request changes fewer than 400 lines.

## Decisions

```patstack-decision
id: REV-004
kind: command
topic: review.verify-command
status: approved
origin: authored
statement: The canonical verification command is scripts/verify.sh.
value: ["scripts/verify.sh"]
approved_by: Jane Doe
approved_on: "2026-11-20"
```
````

What a run makes of it: the file sits at the repository root as `repo:REVIEW.md`; its items have authority `project` when read at the trusted revision (PS-AUT-002); `REV-004` has no `force`, so it is a `must` record; `review.verify-command` resolves to `["scripts/verify.sh"]`, which runs only after an approval question because the record comes from the repository (PS-EXE-005). The organization's own `REVIEW.md` baseline applies alongside it because the operator installed the `acme-eng` profile; `baselines[]` only records that this contract was last reconciled against version `2.3.0`, and nothing of the baseline is copied.

### An organization `REVIEW.md` baseline

Installed at `<user root>/profiles/organization/acme-eng/REVIEW.md`:

````markdown
---
patstack: baseline/0.1
contract: review
profile: acme-eng
version: "2.3.0"
exception_approvers:
  - Priya Natarajan
  - Acme Security Review Board
---

# Acme engineering review baseline

## Applicability

Applies to every repository reviewed on a machine where the acme-eng organization profile is installed.

## Rules

- [SEC-001] MUST NOT: Secrets, tokens or credentials appear in source code, logs or fixtures.
- [SEC-002] MUST: Authorization checks are never removed without a security review.
- [SEC-003] SHOULD: Dependencies with known critical vulnerabilities are upgraded before merge.
- [SEC-004] MUST: Every HTTP endpoint enforces authentication.

## Decisions

```patstack-decision
id: SEC-005
kind: choice
topic: review.max-nits
status: approved
origin: authored
force: should
statement: Reviews report at most three nits.
value: 3
approved_by: Acme Engineering Standards Group
approved_on: "2026-10-01"
```
````

Under the authority-by-source table (PS-AUT-002), `SEC-001`, `SEC-002` and `SEC-004` are `mandatory` in every run on that machine, whatever contract types the running skill declares (PS-KNR-016); `SEC-003` and `SEC-005` are `recommendation`, and only in runs of skills that declare the `review` contract type. `SEC-005` states `force: should` because baseline records always state force (PS-CNT-014). `SEC-004` can be waived for specific paths only by an exception whose `approved_by` is one of the two `exception_approvers` (PS-AUT-008); an example is in [DECISION-RECORDS](DECISION-RECORDS.md).

### A proposed `ARCHITECTURE.md` template

Shipped as `templates/ARCHITECTURE.md` in an `architecture` skill package:

````markdown
---
patstack: contract/0.1
contract: architecture
status: proposed
---

# Architecture contract for {{project-name}}

## Applicability

{{Describe the systems and repository paths this contract governs.}}

## Rules

- [ARC-001] MUST: Modules depend only on the public interfaces of other modules.
- [ARC-002] SHOULD: New services expose health and readiness endpoints.

## Decisions

```patstack-decision
id: ARC-003
kind: choice
topic: architecture.style
status: proposed
origin: bootstrapped
statement: The system is a modular monolith with enforced module boundaries.
question: Which architectural style governs this system?
options:
  - id: modular-monolith
    label: Modular monolith
    summary: One deployable unit with enforced module boundaries; simple operations.
  - id: services
    label: Independently deployed services
    summary: One deployable per bounded context; independent scaling at a higher operational cost.
recommended: modular-monolith
rationale: Enforced module boundaries give most of the isolation benefit without the cost of a distributed system until scale demands it.
```

## Boundaries

{{List the module or service boundaries and the team that owns each.}}
````

Bootstrap builds a proposal from it: it fills or removes the placeholders, keeps `ARC-003` as an open decision or asks it in `resolve`, lists the baselines it reconciled against, and offers the whole file for approval. `## Boundaries` is a type-specific heading whose text is explanatory. `architecture.style` is a topic the `architecture` skill declares in its manifest (PS-PKG-013).

## Related ADRs

| ID | Title | Status |
|---|---|---|
| [ADR-0006](../docs/adr/0006-contract-representation.md) | Contract representation | Approved |
| [ADR-0007](../docs/adr/0007-decision-record-placement.md) | Decision record placement | Proposed |
| [ADR-0009](../docs/adr/0009-knowledge-locations-and-discovery.md) | Knowledge locations and discovery | Proposed |
| [ADR-0010](../docs/adr/0010-authority-and-precedence.md) | Authority and precedence | Proposed |
| [ADR-0011](../docs/adr/0011-trusted-revision.md) | Trusted revision | Proposed |
| [ADR-0012](../docs/adr/0012-exceptions.md) | Exceptions | Proposed |
| [ADR-0013](../docs/adr/0013-profile-distribution.md) | Profile distribution | Proposed |
| [ADR-0015](../docs/adr/0015-versioning-and-compatibility.md) | Versioning and compatibility | Proposed |
| [ADR-0020](../docs/adr/0020-host-memory-files.md) | Host memory files | Proposed |
| [ADR-0021](../docs/adr/0021-shared-vendor-filenames.md) | Shared vendor filenames | Proposed |
