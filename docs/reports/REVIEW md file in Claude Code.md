# REVIEW.md Turns Review Noise Into Policy

`REVIEW.md` is a freeform Markdown file at the repository root that tells Claude Code's managed **Code Review** service (Team and Enterprise, GitHub only) what to flag, at what severity, and what to skip; since **v2.1.333 (late November 2026)** the local `/code-review` command follows it too, even though the official docs still say it doesn't. Its power comes with an unusual security model: Claude reads the file **only from the PR's base or default branch, never from the PR itself**, and the instructions that *relax* a review (lowering severity, excluding paths, capping nits) plus `@` includes and nested folder files work only when that branch is protected. Anthropic publishes one canonical four-section example ("What Important means here", "Cap the nits", "Do not report", "Always check"), and it has become the de facto template: a sample of 28 public AI-review `REVIEW.md` files (aws, NVIDIA, WordPress, Databricks, Pulumi and others) shows the median file at about 74 lines of bullets, with the strongest ones opening on the repo's costliest failure mode. The filename is also escaping Claude: GitHub Copilot code review (July 2026) and Qodo (default since November 2026) read a file of the same name, but with opposite trust models and different semantics, so "portable" REVIEW.md is a convention, not a standard. This report covers the mechanics, the limits, verbatim samples, the doc/changelog contradictions, the cross-tool landscape, and ends with a copy-ready template.

## Two readers, one file: the service and the local command

The canonical definition sits on Anthropic's customization page: **"`REVIEW.md`: instructions for reviews alone. Use it to say what your team wants flagged, at what severity, and what to skip,"** contrasted with `CLAUDE.md`, the "project instructions that Claude Code reads for every task, reviews included" ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). Code Review runs a **Find, Verify, Rank, Post** pipeline on Anthropic infrastructure and by default "focuses on correctness: bugs that would break production" ([Code Review](https://code.claude.com/docs/en/code-review)). REVIEW.md enters at two points: the agents that find issues and the agents that verify them "receive its contents as your repository's review instructions, alongside Code Review's default review guidance," and the final writing step "consults it before settling severity and writing the summary" ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). The severities it steers are the service's three markers: **🔴 Important** (fix before merging), **🟡 Nit** (minor, worth fixing), and **🟣 Pre-existing** (a bug that predates the PR) ([Read and request reviews](https://code.claude.com/docs/en/code-review-pull-requests)). The service itself launched March 9, 2026 as a research preview and is now generally available; it is unavailable under ZDR, HIPAA configuration, or CMEK, and the launch post never mentions REVIEW.md, so no official introduction date for the file exists ([Claude blog](https://claude.com/blog/code-review); [Code Review](https://code.claude.com/docs/en/code-review)).

The second reader is newer. The CHANGELOG records **v2.1.333: "Added REVIEW.md support to `/code-review`: local reviews now follow the root REVIEW.md on your repository's default branch,"** then **v2.1.334** adding folder-level files "in folders above a committed change," and **v2.1.335** fixing a spurious "REVIEW.md wasn't followed" message ([CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)). Start Debugging dates 2.1.333 to 2026-11-30 ([Start Debugging](https://startdebugging.net/2026/12/claude-code-2-1-333-local-code-review-follows-review-md/)). A hands-on test found the local command pins to the default branch commit and needs `git fetch origin && git remote set-head origin --auto` in each clone or the file silently isn't followed ([max.nardit.com](https://max.nardit.com/articles/claude-code-review-md-local-code-review)). Strings in the shipped 2.1.336 binary corroborate the changelog (a `findReviewMd` routine, a prompt reading "This repository's maintainers keep their instructions for code review in REVIEW.md, on the default branch"), and suggest folder files apply only to committed changes and that an untrusted folder disables the feature; treat those binary-derived details as undocumented behavior, not contract.

Three adjacent features do **not** read REVIEW.md on current evidence. Ultrareview (`/code-review ultra`) documents neither REVIEW.md nor CLAUDE.md ([Ultrareview](https://code.claude.com/docs/en/ultrareview)). The documented GitHub Actions review workflow runs the `code-review@claude-plugins-official` plugin, whose command file gathers only CLAUDE.md files ([GitHub Actions](https://code.claude.com/docs/en/github-actions); [plugin command](https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/plugins/code-review/commands/code-review.md)). And `claude-code-security-review` is customized through a copied `.claude/commands/security-review.md` instead ([README](https://github.com/anthropics/claude-code-security-review)). The binary also contains an unreleased-looking `--review-md <file>` option for ultrareview that sends a *draft* REVIEW.md against already-merged PRs, which hints at an eval loop for tuning the file, but nothing public documents it.

| Feature | Reads REVIEW.md? | Basis |
|---|---|---|
| Managed Code Review (GitHub PRs) | Yes: root, includes, nested files (protected branch) | Official docs |
| Local `/code-review` (2.1.333+) | Yes: root on default branch; folder files from 2.1.334 | CHANGELOG; docs still say no |
| Ultrareview (`/code-review ultra`) | Undocumented | Docs silent |
| GitHub Actions `code-review` plugin | No (CLAUDE.md only) | Plugin prompt text |
| Security review action | No | README |

## Branch protection decides how much of the file counts

The placement rule is simple: **"Add `REVIEW.md` at your repository root and merge it. Then protect your default branch."** On a protected branch you can add `REVIEW.md` "in most subdirectories to add checks for changes under that subdirectory, on top of the root file" ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). Nested files are skipped when any path segment matches, case-insensitively and as a whole name, a test, example, generated, or third-party directory: `test`, `tests`, `__tests__`, `testdata`, `fixtures`, `__fixtures__`, `golden`, `corpus`, `snapshots`, `__snapshots__`, `example(s)`, `sample(s)`, `demo(s)`, `generated`, `vendor`, `third_party`, `third-party`, `thirdparty`, `node_modules`, `bower_components`, `external`, `extern`, `deps`, `godeps`, `pods`, `carthage`, `site-packages`, `contrib` (so `Tests` matches but `integration-tests` does not). The official layout example:

```text
your-repo/
├── REVIEW.md            # Root file
├── services/
│   └── billing/
│       └── REVIEW.md    # Adds checks for changes under services/billing/
└── src/
```

The decisive rule is the branch read: **"Code Review reads `REVIEW.md` from the pull request's base branch or from the default branch, never from the pull request's own changes. To change review behavior, merge the `REVIEW.md` change first."** Relaxing instructions (lowering a finding's severity; excluding paths, files, or classes of issue; capping nits) are honored only "when a review reads the copy on a protected default branch," and only from the root file. Protection means a classic rule or ruleset on the default branch, or a ruleset on any other base branch, where the ruleset restricts updates or requires PRs with at least one approval plus stale-approval dismissal or post-push approval ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). The official matrix:

| Branch protection | Copy read | Files read |
|---|---|---|
| Default branch protected; PR targets it or an unprotected branch | Default branch | Root file, its includes, most subdirectory files |
| PR targets another ruleset-protected branch | That base branch | Root file, its includes, most subdirectory files |
| Default branch unprotected and base branch has no protection | Default branch | Root file only |
| Protection can't be confirmed (incl. unprotected default + base with only a classic rule) | None | None |

Source: [Customize Code Review](https://code.claude.com/docs/en/code-review-customize).

The design is deliberate: a PR author cannot rewrite the reviewer's instructions to wave their own change through. The cost is testability, because you can never see a REVIEW.md edit's effect on the PR that introduces it. The local command's binary strings suggest the same asymmetry ("A folder's REVIEW.md only adds checks and raises how much a problem matters"), meaning nested files can tighten but never loosen. CLAUDE.md is read separately: the root file plus CLAUDE.md files in the parent directories of each changed file, with violations flaggable "at whichever severity level fits" ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). The docs never state precedence when the two conflict, and AGENTS.md is not mentioned on any Code Review page.

## Includes and hard limits that silently drop instructions

REVIEW.md has no frontmatter, no required headings, and no glob syntax; paths are scoped in prose. Crucially, it **"doesn't change the format of the review"**; it changes what is found and how severe it is ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). Includes work by putting a line containing only `@` and a file name in the root file; Code Review substitutes the file's contents. Included files must sit at the repo root beside REVIEW.md, use an exact case-sensitive name with no spaces, and nest only one level; a Markdown link is not an include. The one exception to "root only" is skills: `@.claude/skills/<folder>/SKILL.md` includes just the skill body, dropping frontmatter, replacing `!` commands with a placeholder, leaving `$ARGUMENTS` literal, rewriting characters such as `|` to `¦` and `@alice` to `@ alice`, and refusing to treat a skill's text as grounds for exclusions or nit caps. Any other `.claude/` content, or bundled, personal, or plugin skills, must be copied into a file beside REVIEW.md ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)).

The limits are concrete and mostly fail closed:

| Limit | Value | Failure mode |
|---|---|---|
| Included files | **8 max** | Extra includes skipped |
| Root + includes combined | **< 150,000 bytes** | Overflowing file "skipped whole, not cut short" |
| Subdirectory files for changed paths | **150,000 bytes total** (excl. root) | Excess skipped |
| Included SKILL.md | **30,000 bytes** each, max 8 skill lines, no symlinks | Skipped |
| Markdown links across REVIEW.md + includes | **64 max** (http/https/mailto/anchors/skill links excluded) | **Entire root REVIEW.md skipped** |
| `@` inside a code fence or unclosed HTML comment/`<pre>`/`<script>` | Not treated as include | Literal text |
| `@` name matching no file, or containing a space | Not an include | Literal text, **not reported** in check run |
| Unprotected default branch | Includes disabled | `@` line stays as plain text |

Sources: [Customize Code Review](https://code.claude.com/docs/en/code-review-customize); [Troubleshoot Code Review](https://code.claude.com/docs/en/code-review-troubleshooting).

The **check run is the only diagnostic surface**. It reports an unprotected default branch ("applied ... from its default branch, which is not protected against direct pushes"), unconfirmable protection ("not applied to this review: branch protection could not be confirmed"), skipped include lines, and rules that "link to a file this pull request modifies" ([Troubleshoot Code Review](https://code.claude.com/docs/en/code-review-troubleshooting)). That last one is subtle: a REVIEW.md rule that links to a file the PR changes gets withheld, and if the review can't isolate those lines, the whole root file goes; the fix is to "write the rule in `REVIEW.md` itself." The changelog tracks this hardening: v2.1.273 fixed a whole REVIEW.md being ignored because of an @-mention, a wrapped code span, or a backticked HTML tag; v2.1.280 made the check run name size-limit cuts; v2.1.285 made it report when REVIEW.md wasn't applied on very large PRs or when it is a **symbolic link** ([CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)). Practical upshot: keep REVIEW.md a real file, keep links few, never start a prose line with `@`, and treat bare @-mentions anywhere in the file as a risk worth checking in the check run.

## The official sample and what 28 real repos did with it

Anthropic's single full example "recalibrates severity for a backend service, caps nits, skips generated files, and adds repo-specific checks" ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). Verbatim:

```markdown
# Review instructions

## What Important means here

Reserve Important for findings that would break behavior, leak data,
or block a rollback: incorrect logic, unscoped database queries, PII
in logs or error messages, and migrations that aren't backward
compatible. Style, naming, and refactoring suggestions are Nit at
most.

## Cap the nits

Report at most five Nits per review.

## Do not report

- Anything CI already enforces: lint, formatting, type errors
- Generated files under `src/gen/` and any `*.lock` file
- Test-only code that intentionally violates production rules

## Always check

- New API routes have an integration test
- Log lines don't include email addresses, user IDs, or request bodies
- Database queries are scoped to the caller's tenant
```

The two include examples, also verbatim from the same page:

```markdown
# Review instructions

Report at most five Nits per review.

@review-security.md
@review-api.md
```

```markdown
# Review instructions

Report at most five Nits per review.

@.claude/skills/api-review/SKILL.md

Treat any change under `migrations/` as Important.
```

The docs frame these sections as answers to five problems: wrong things marked Important (redefine Important, or escalate, e.g. "treating any `CLAUDE.md` violation as Important"), too many nits (a cap), noise on generated or CI-checked code (skip lists, or a higher bar such as **"in `scripts/`, only report if near-certain and severe"**), unchecked team rules ("new API routes must have an integration test"), and wrong findings (require evidence: **"behavior claims need a `file:line` citation in the source, not an inference from naming"**). The example uses the first four; the evidence bar is the natural fifth section ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)).

In the wild, a GitHub code search on 2026-12-03 surfaced 28 AI-review REVIEW.md files after excluding naming collisions such as Spyder's 2022 human-reviewer guide. Six reuse the exact heading "What Important means here" (aws, OpenC3, WordPress, safedep, infinispan, neo4j). Lengths run from a **9-line pointer file** (tloncorp, which redirects to `## Code Review Rules` sections in per-area AGENTS.md files) to a 218-line step-by-step workflow (yugabyte), with a **median near 74 lines and 550 words**; 27 of 28 are bullet checklists and only one uses a table ([tlon-apps](https://github.com/tloncorp/tlon-apps/blob/develop/REVIEW.md); [yb-voyager](https://github.com/yugabyte/yb-voyager/blob/main/REVIEW.md)). Recurring themes by dedicated heading: always-check/focus areas (~16), do-not-report lists (14), severity definitions (13), output format (13), evidence bars (6), nit caps (5, with caps of 3 or 5 most common), and re-review convergence (2).

### Sample: minimal (surrealdb/surrealist, 14 lines)

```markdown
# Code Review Guidelines

## Always check

- **Security**: credentials and tokens must not appear in console logs or error messages.
- **Components**: Mantine components should be preferred over HTML elements. Use `<Box>` instead of `<div>`.
- **UI Kit**: the UI should make use of the @surrealdb/ui package where possible. ...
- **Release Changelogs**: version bumps on release branches should be accompanied by a changelog entry in the `src/assets/changelogs` directory. ...
- **Dependency changes**: new external packages require justification. ...
- **Tauri version**: the versions of Tauri plugins should ALWAYS be identical between the `package.json` and `Cargo.toml` files. ...

## Skip

- Formatting and linting errors (enforced by `bun run qau`)
```

Source: [surrealdb/surrealist](https://github.com/surrealdb/surrealist/blob/main/REVIEW.md). Note the `@surrealdb/ui` mention mid-line: harmless here, but v2.1.273's fix for "a whole REVIEW.md being ignored because of an @-mention" shows why such lines deserve care.

### Sample: docs template, domain-tuned (OpenC3/cosmos, 89 lines, trimmed)

```markdown
# Review instructions

COSMOS commands and monitors real hardware. A packet defined wrong or a command
validated wrong doesn't produce a stack trace — it produces a bad write to a
spacecraft. Weight findings accordingly.

## What Important means here
Reserve 🔴 Important for findings that would corrupt data, damage hardware, or
break deployed plugins:
- Packet or item definitions with wrong bit offset, bit size, endianness, or data type ...
- Command validation bypassed, hazardous commands not requiring confirmation ...
- Behavioral divergence between the Ruby and Python implementations of the same API ...
Style, naming, structure, and refactoring suggestions are 🟡 Nit at most.

## Cap the nits
Report at most five Nits per review. If you found more, say "plus N similar
items" in the summary rather than posting them inline. If everything you found
is a Nit, lead the summary with "No blocking issues."

## Do not report
CI already enforces these — flagging them is pure noise:
- Python style and lint (`ruff check openc3`, python_lint.yml)
- JS/Vue style and formatting (ESLint + Prettier ...)
- Spelling (codespell) ... Static security analysis (CodeQL) ...
Also skip:
- Lockfiles: `uv.lock`, `pnpm-lock.yaml`
- Generated and machine-authored content: ...
- Test fixtures and demo targets ... that intentionally violate production rules

## Always check
- **Ruby/Python parity.** ... A behavioral change in one without the other is a finding.
- New or changed config keywords are documented under `docs.openc3.com/`
- New interfaces, protocols, accessors, and conversions have specs ... and tests ...

## Verification bar
Behavior claims need a `file:line` citation in the source, not an inference from
naming. For a parity finding, confirm the counterpart file actually lacks the
change before reporting it — read the file, don't infer from the diff alone.

## Re-review convergence
After the first review of a PR, suppress new Nits and report Important findings
only. A one-line fix should not reach round seven on style.

## Summary shape
Open the review body with a one-line tally, such as `2 important, 4 nits`. When
there are no correctness issues, lead with "No factual issues" before the details.
```

Source: [OpenC3/cosmos](https://github.com/OpenC3/cosmos/blob/main/REVIEW.md). This is the best real-world illustration of the pattern: a failure-mode preamble, the four official sections, then the fifth (evidence) and two community additions.

### Sample: priority-ordered with an output contract (cowprotocol/services, 78 lines, trimmed)

```markdown
# Code Review Guidelines

These instructions guide automated code reviews. Focus on real bugs and
correctness issues. Do not pad reviews with praise or filler.

## Priorities
Review in priority order.
1. **Correctness** — logic errors, wrong return values, off-by-one, missing
   error propagation, incorrect arithmetic (especially with U256/BigDecimal)
2. **Safety** — panics in production paths (`unwrap` on fallible operations), ...
3. **Security** — SQL injection, command injection, secrets in logs, ...
4. **Concurrency** — data races, deadlocks, ... holding locks across await points
5. **Backwards compatibility** — API breaking changes, database migration issues, ...

## Do NOT flag
- Style or formatting issues — `cargo fmt` and `clippy` handle these
- Missing documentation or comments on clear code
- Suggestions to add more tests unless a specific untested edge case is identified
- Pre-existing issues not introduced by the PR
- Theoretical concerns that require specific unlikely conditions
- `unwrap()` on values that are guaranteed by construction or prior checks

## Skip these files
- `Cargo.lock`
- Generated contract bindings under `crates/contracts/`
- Database migration files (review schema changes only, not the generated SQL)
- Test fixture JSON files

## Format
For each finding, include:
- File path and line number
- What is wrong (one sentence)
- Why it matters (one sentence)
Do not summarize the PR. Do not list what looks correct. Only report findings.
If you do not find issues, simply comment: LGTM
```

Source: [cowprotocol/services](https://github.com/cowprotocol/services/blob/main/REVIEW.md). Its "Format" section is precisely what the docs say REVIEW.md cannot do; expect it to influence summary prose at best.

Other lines worth stealing: aws/graph-explorer's evidence bar, **"Every Important finding names the file:line, the input that triggers it, and a real caller that reaches it. If you can't trace all three, post it as a Nit or drop it,"** and its public-repo rule, "Describe a security-relevant issue by its fix, never by how to trigger it" ([aws/graph-explorer](https://github.com/aws/graph-explorer/blob/main/REVIEW.md)). WordPress/openstation justifies its cap of three nits with "Most pull requests here are written by agents: every comment costs a commit and another review round" ([WordPress/openstation](https://github.com/WordPress/openstation/blob/trunk/REVIEW.md)). AltimateAI adds a "Known-intentional, don't flag" section built from incident history ([altimate-code](https://github.com/AltimateAI/altimate-code/blob/main/REVIEW.md)). And THEOplayer demands every review "Start ... with a short poem that begins with an emoji," which proves that people will put anything in a prompt file ([THEOplayer](https://github.com/THEOplayer/react-native-theoplayer/blob/develop/REVIEW.md)).

## Best practices converge on short, calibrated, evidence-demanding files

Anthropic's core instruction is **"Keep `REVIEW.md` to instructions that change review behavior, and leave general project context in `CLAUDE.md`"** ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize)). Everything else in the evidence elaborates five levers: redefine Important for your repo's risk profile (a docs or prototype repo wants a far narrower definition than a payments service), cap nits, skip what CI and generated code already cover, add a short list of non-obvious invariants, and demand evidence for finding classes that tend to be wrong. The PR-reading docs close the loop: "If the same kind of finding keeps coming back, ask a maintainer to add a rule to `REVIEW.md`" ([Read and request reviews](https://code.claude.com/docs/en/code-review-pull-requests)), and replying to a finding doesn't dismiss it, so recurring false positives should become rules ([MemoryLake](https://www.memorylake.ai/en/blogs/claude-code-review-ga-review-md)).

Length is governed by attention, not quota. Real files sit two orders of magnitude below the 150,000-byte cap, and neocarta puts it bluntly: "Keep this file short ... length dilutes the rules that matter" ([neo4j-labs/neocarta](https://github.com/neo4j-labs/neocarta/blob/main/REVIEW.md)); PolySkill adds that a rule buried in a long CLAUDE.md "competes with everything else in the file," whereas in REVIEW.md it "lands" ([PolySkill](https://polyskill.ai/blog/claude-code-review)). Other vendors' docs agree: GitHub recommends starting with **10 to 20 specific instructions**, using "Avoid"/"Prefer" examples, copying external standards inline because links aren't followed, and testing on real PRs ([GitHub tutorial](https://docs.github.com/en/copilot/tutorials/customize-code-review)); OpenAI advises starting with two or three rules and leading with "a consequential, non-obvious invariant" stated with "the safe path" ([OpenAI blog](https://developers.openai.com/blog/custom-code-review-rules-for-codex)); Graphite wants one concern per rule, prescriptive wording, no persona fluff, and exclusions kept "as targeted as possible" ([Graphite](https://graphite.com/docs/ai-review-customization.md)).

The sharpest warnings come from testing. One practitioner found **a skip rule hid a planted logic bug**, that the model sometimes deviated from stated severity, and that a prompt "is not an invariant": anything that must hold without judgment belongs in CI ([max.nardit.com](https://max.nardit.com/articles/claude-code-review-md-local-code-review)). The same author recommends a meta-rule flagging edits to CLAUDE.md, REVIEW.md, included files, CODEOWNERS, or `.claude/` as Important, backed by CODEOWNERS protection. Binary strings from the local command show built-in guardrails along the same lines: relaxations can't apply to security problems, and instructions keyed to who wrote the change, or that would suppress everything ("skip everything", a bare wildcard, a nit limit of zero), "count for nothing." Whether the managed service enforces identical guardrails is undocumented. The operational rules are mechanical: merge REVIEW.md changes in their own PR before the work they govern, protect the default branch, never symlink the file, and read the check run after every change.

## Docs, changelog, and community sources disagree in five places

The headline contradiction is local support. Both the customization page and the local-review page, fetched 2026-12-03, still say `/code-review` "reads your `CLAUDE.md` files and not `REVIEW.md`" and advise putting shared guidance in CLAUDE.md ([Customize Code Review](https://code.claude.com/docs/en/code-review-customize); [Review locally](https://code.claude.com/docs/en/code-review-local)), while CHANGELOG v2.1.333 through v2.1.335 say the opposite ([CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)). **The changelog and the shipped binary win**; the docs are stale. The advice survives anyway for a different reason: anything you need enforced outside Claude, or on pre-2.1.333 clients, still belongs in CLAUDE.md.

The second disagreement is a timing artifact. A December 1 test reported subdirectory REVIEW.md files are not followed locally ([max.nardit.com](https://max.nardit.com/articles/claude-code-review-md-local-code-review)), but v2.1.334 added exactly that for committed changes; the test likely predates the upgrade. Third, priority: a search snippet of an earlier docs version described REVIEW.md as "injected directly into every agent in the review pipeline as highest priority," and neocarta's file echoes "injected at high priority," but the current page says only "alongside Code Review's default review guidance" (the older page could not be retrieved to quote directly). Fourth, PolySkill claims `@` imports aren't expanded ([PolySkill](https://polyskill.ai/blog/claude-code-review)); current docs support them, but only on a protected branch, which may explain what the author observed. Fifth, output format: the docs say REVIEW.md "doesn't change the format of the review," yet 13 of 28 community files carry a format section (tallies, "LGTM", verdict lines). No one has published a test of how much those directives move the managed review; the defensible reading is that they shape summary wording, not structure. A smaller doc inconsistency sits on GitHub's side, where the Copilot concepts page omits REVIEW.md while the how-to page lists it ([concepts](https://docs.github.com/en/copilot/concepts/agents/code-review); [how-to](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review)).

## The filename spreads faster than its semantics

Every major AI reviewer has a repo-committed instruction mechanism, but they split into Markdown files, structured config, and UI-first designs. Claude's REVIEW.md is among the most elaborate (nested files, includes, skill includes) and is the outlier on trust: it alone refuses to read the PR's own copy.

| Tool | Instruction file(s) | Location and scoping | Format | Branch read | Reads `REVIEW.md`? |
|---|---|---|---|---|---|
| Claude Code Review | `REVIEW.md` + `CLAUDE.md` | Root; nested on protected branch; 8 `@` includes | Freeform Markdown | Protected base/default only | Native |
| Qodo | `REVIEW.md` | Root, one per repo | Markdown, no schema | Not stated | Native, default on SaaS since 5 Nov 2026 |
| GitHub Copilot | `.github/copilot-instructions.md`, `*.instructions.md` (`applyTo`), `AGENTS.md` | `.github/`, root, nearest AGENTS.md | Markdown + YAML frontmatter | **PR head** (since July 2026) | Yes, "regardless of where they live" |
| Kilo | `REVIEWS.md` (plural) | Root | Markdown | Not stated | Near-miss name |
| Cursor Bugbot | `.cursor/BUGBOT.md` | Root `.cursor/` + ancestors of changed files | Markdown, 100k chars combined | PR head for linked files | No |
| OpenAI Codex | `AGENTS.md` `## Code Review Rules` | Root + nearest nested | Markdown section | Not stated | No |
| CodeRabbit | `.coderabbit.yaml` + auto-read AGENTS/CLAUDE/GEMINI etc. | Globs; directory-scoped guidelines | YAML + Markdown | Not stated | Only via `filePatterns` |
| Greptile | `greptile.json` / `.greptile/` | Cascading per-directory | JSON | PR source branch | No |
| Gemini Code Assist | `.gemini/config.yaml` + styleguide | Root only | YAML + Markdown | Not stated | No |
| Graphite Agent | UI rules + glob-referenced docs | Per rule | UI / Markdown | Not stated | No |

Sources: [Customize Code Review](https://code.claude.com/docs/en/code-review-customize); [Qodo](https://docs.qodo.ai/governance/use-review-md); [GitHub Changelog 2026-07-17](https://blog.github.com/changelog/2026-07-17-copilot-code-review-customization-and-configurability-improvements/); [GitHub Docs](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/add-custom-instructions/add-repository-instructions); [Kilo](https://blog.kilo.ai/p/code-reviews-md); [Bugbot](https://docs.grok.com/build/agents-window/bugbot); [Codex](https://learn.chatgpt.com/docs/third-party/github); [CodeRabbit](https://docs.coderabbit.ai/knowledge-base/code-guidelines); [Greptile](https://www.greptile.com/docs/code-review-bot/greptile-json); [Gemini](https://docs.cloud.google.com/gemini/docs/code-review/customize-repo-review); [Graphite](https://graphite.com/docs/ai-review-customization.md).

The knobs converge even where filenames don't: severity calibration, comment caps, path exclusions, and always-check rules appear in Claude's and Qodo's REVIEW.md and as Gemini's `comment_severity_threshold` and `max_review_comments`. Qodo's file is nearly Claude's twin in purpose ("only used by the code review agents," with examples like nits limited to five per PR) yet never mentions Claude ([Qodo](https://docs.qodo.ai/governance/use-review-md)). The trust split is the important difference: **the same REVIEW.md edit in a PR changes Copilot's review of that PR and is ignored by Claude's.** No standards body specifies the file; the agents.md site, now stewarded by the Agentic AI Foundation under the Linux Foundation, says nothing about review files ([agents.md](https://agents.md/)), and some writers argue review policy belongs in AGENTS.md instead ([DEV](https://dev.to/kenimo49/agentsmd-review-policy-4-sections-coderabbit-copilot-and-claude-code-all-read-19pj)).

The most coherent multi-tool pattern comes from fx/cc PR #18: AGENTS.md holds how code is written, REVIEW.md holds what reviewers flag, CLAUDE.md is a single `@AGENTS.md` import because the CLI doesn't read AGENTS.md natively, Codex gets a `## Code Review Rules` pointer to REVIEW.md, and CodeRabbit gets `**/REVIEW.md` in `.coderabbit.yaml`; the payoff is that **"suppressing one false positive suppresses it for Copilot, CodeRabbit, Codex, and Claude Code Review at once"** ([fx/cc PR #18](https://github.com/fx/cc/pull/18)). Real repos already do this: react_on_rails declares "`AGENTS.md` remains the canonical repository policy," NVIDIA's NeMo-Speech.cpp says "CodeRabbit and Greptile use this file as their review rules," and monad inverts precedence with "When this file and `CLAUDE.md` disagree, `CLAUDE.md` wins" ([react_on_rails](https://github.com/shakacode/react_on_rails/blob/main/REVIEW.md); [NeMo-Speech.cpp](https://github.com/NVIDIA/NeMo-Speech.cpp/blob/main/REVIEW.md); [monad](https://github.com/category-labs/monad/blob/main/REVIEW.md)). If several tools read your file, write severity in plain words (other tools don't know 🔴 Important) and avoid `@` include lines, which other readers see as literal text.

## A recommended structure and a copy-ready template

Synthesizing the official example, the docs' fifth lever, and the community's best files gives a recommended order. Sections marked core come straight from Anthropic; the rest are optional additions with evidence behind them.

| # | Section | Status | Purpose | Evidence |
|---|---|---|---|---|
| 0 | One-paragraph failure-mode statement | Recommended | Anchors what "costly" means in this repo | aws, OpenC3, WordPress, diceui |
| 1 | What Important means here | Core | Recalibrate 🔴 for the repo's risk profile | Official example |
| 2 | Pre-existing issues | Optional | Keep 🟣 findings non-blocking | aws, safedep, WordPress |
| 3 | Cap the nits | Core (relaxing; needs protected branch) | Bound 🟡 volume | Official example |
| 4 | Do not report | Core (relaxing; needs protected branch) | Mirror CI, generated code, lockfiles | Official example |
| 5 | Higher bar | Optional (relaxing) | Partial scrutiny instead of full exclusion | Official docs |
| 6 | Always check | Core | Non-obvious invariants with the safe path | Official example |
| 7 | Evidence bar | Recommended fifth lever | Cut false positives | Official docs, aws, OpenC3 |
| 8 | Re-review and summary preferences | Optional, unverified effect | Convergence across rounds | OpenC3, WordPress |

Keep the whole thing under roughly 100 lines and 20 rules, with no more than a handful of links. The template below follows that order; replace every `<placeholder>` and delete what doesn't apply.

```markdown
# Review instructions

<One or two sentences on what failure costs in this repository. Example:
"This service moves customer money. A wrong calculation or an unscoped query
does not crash; it silently pays the wrong account. Weight findings accordingly.">

General project conventions live in CLAUDE.md (and AGENTS.md). This file only
changes how reviews rank, filter, and verify findings.

## What Important means here

Reserve Important for findings that would <break behavior / corrupt or leak data /
block a rollback / break a public API or published package>, for example:

- <Repo-specific class 1, e.g. "database queries not scoped to the caller's tenant">
- <Repo-specific class 2, e.g. "migrations that aren't backward compatible">
- <Repo-specific class 3, e.g. "secrets, tokens, or PII in logs or error messages">
- Any violation of a rule stated in CLAUDE.md
- Any change to REVIEW.md, CLAUDE.md, AGENTS.md, CODEOWNERS, or `.claude/`

Style, naming, and refactoring suggestions are Nit at most.

## Pre-existing issues

Report bugs that predate this pull request as Pre-existing, never as Important,
unless this change makes them reachable or worse.

## Cap the nits

Report at most five Nits per review. If there are more, mention "plus N similar
items" in the summary instead of posting them.

## Do not report

- Anything CI already enforces: <lint tool>, <formatter>, <type checker>, <spell checker>
- Generated files under `<path/to/generated/>`
- Lockfiles: `<package-lock.json / pnpm-lock.yaml / Cargo.lock / uv.lock>`
- Test fixtures and examples that intentionally violate production rules
- Requests for more tests or docs unless a specific untested edge case is named

## Higher bar

- In `<scripts/>`, only report if near-certain and severe.
- In `<docs/>`, only report factual errors: commands, flags, or APIs that don't exist.

## Always check

- <Invariant + safe path, e.g. "New API routes have an integration test under `tests/integration/`">
- <Invariant + safe path, e.g. "Money is handled as integer minor units, never floats">
- <Invariant + safe path, e.g. "User-facing config keys are documented in `docs/config.md`">
- <Invariant + safe path, e.g. "Public API changes include a changelog entry">

## Evidence bar

Behavior claims need a `file:line` citation in the source, not an inference from
naming. Every Important finding names the input that triggers it and a real caller
that reaches it; if you can't trace both, post it as a Nit or drop it.

## Re-reviews and summary

After the first review of a pull request, report only Important findings.
When nothing needs fixing, say so plainly in the first line of the summary.
```

Four deployment notes make the template actually apply. Merge it in its own PR before work that depends on it, since the PR that adds it is reviewed without it. Protect the default branch with a rule or ruleset, otherwise the "Cap the nits", "Do not report", and "Higher bar" sections and any includes are ignored. Run `git remote set-head origin --auto` in each clone so local `/code-review` (2.1.333+) can find the default-branch copy. And when the file outgrows a screen, split rule groups into root-level files pulled in with `@review-<area>.md` lines (at most eight), unless Copilot or Qodo also read it.

## Conclusion

REVIEW.md is less a prompt file than a governance artifact. The protected-branch rule means the people who control branch protection, not PR authors, control what the reviewer is allowed to ignore, and that is a materially different trust model from Copilot's head-branch reading of the same filename. Teams adopting it should treat the file like CODEOWNERS: owned, reviewed, protected, and changed deliberately, with the check run as its only telemetry. The open risk is that relaxing instructions are the ones most likely to hide real bugs, as one test showed, so every skip should carry a reason and the security carve-out should never be relied on as the only safety net.

The ecosystem picture suggests where this goes next. The filename is converging across Claude, Copilot, Qodo, and (almost) Kilo while semantics diverge on branch, nesting, includes, and severity vocabulary, which makes the defensible architecture a layered one: cross-tool conventions in AGENTS.md, Claude-specific mechanics in CLAUDE.md and REVIEW.md, and anything that must hold every time in CI. Anthropic's own docs lag its changelog by at least one release cycle on this feature, and an undocumented draft-REVIEW.md evaluation path already sits in the binary, so the most reliable source of truth for the next few months is the CHANGELOG plus the check run, not the documentation page.
