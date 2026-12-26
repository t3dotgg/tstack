# Real-world REVIEW.md files and community guidance for Claude Code's code review

Method note: samples were collected on 2026-12-03 with `gh search code "<term>" --filename REVIEW.md` (terms: nit, Important, flag, Claude, "Code Review", pre-existing). The `filename:REVIEW.md` qualifier inside the query string returned zero results; the `--filename` flag works. Files were then downloaded with `gh api repos/<repo>/contents/REVIEW.md`, and stars and last-commit dates came from the GitHub API on the same day. Thirty files from recognizable orgs were pulled. Two turned out to be naming collisions and were excluded, leaving **28 AI-review REVIEW.md files** for the tabulation.

## Which public GitHub repos have a REVIEW.md intended for Claude Code review?

### Takeaway
Dozens of public repos now ship a root `REVIEW.md` aimed at AI reviewers. Recognizable adopters include aws, NVIDIA, Databricks, Pulumi, WordPress, Apollo GraphQL, SurrealDB, Culture Amp, NiceGUI (16k stars) and react_on_rails (5k stars). Most are dated 2026. Many copy the headings of Anthropic's docs example ("What Important means here", "Cap the nits", "Do not report", "Always check"). A sizable minority are tool-neutral and serve Claude, CodeRabbit, Greptile, Codex and Cursor at once.

### Cited Findings
**Notable repos with an AI-review REVIEW.md** (stars / last REVIEW.md commit):
- aws/graph-explorer (495 stars, 2026-11-05). Uses the docs headings, plus its own "Security model" and "Writing comments" sections. [Source](https://github.com/aws/graph-explorer/blob/main/REVIEW.md)
- zauberzeug/nicegui (16.4k stars, 2026-10-06). "This file augments any review prompt — the built-in `/review` command, Cursor commands, or an ad-hoc 'review this' request." [Source](https://github.com/zauberzeug/nicegui/blob/main/REVIEW.md)
- shakacode/react_on_rails (5.2k stars, 2026-06-07). "Use these instructions for automated PR review, including Claude Code Review. `AGENTS.md` remains the canonical repository policy." [Source](https://github.com/shakacode/react_on_rails/blob/main/REVIEW.md)
- category-labs/monad (1.2k stars, 2026-06-15). Consumed by "The `claude.yml` GitHub Action" and by "Local developers invoking `/review`". It states "When this file and `CLAUDE.md` disagree, `CLAUDE.md` wins." [Source](https://github.com/category-labs/monad/blob/main/REVIEW.md)
- surrealdb/surrealist (1.3k stars, 2026-04-17). A minimal 14-line file. [Source](https://github.com/surrealdb/surrealist/blob/main/REVIEW.md)
- safedep/vet (1.1k stars, 2026-11-06). "These instructions apply to a review of a pull request, by a person or by Claude." [Source](https://github.com/safedep/vet/blob/v2/REVIEW.md)
- sadmann7/diceui (2.1k stars, 2026-11-11). [Source](https://github.com/sadmann7/diceui/blob/main/REVIEW.md)
- AltimateAI/altimate-code (825 stars, 2026-10-18). [Source](https://github.com/AltimateAI/altimate-code/blob/main/REVIEW.md)
- spf13/go-skills (727 stars, 2026-11-10). Steve Francia's repo. [Source](https://github.com/spf13/go-skills/blob/main/REVIEW.md)
- apollographql/apollo-mcp-server (324 stars, 2026-03-11). [Source](https://github.com/apollographql/apollo-mcp-server/blob/main/REVIEW.md)
- cowprotocol/services (321 stars, 2026-03-31). "These instructions guide automated code reviews." [Source](https://github.com/cowprotocol/services/blob/main/REVIEW.md)
- NVIDIA/NeMo-Speech.cpp (287 stars, 2026-11-12). "CodeRabbit and Greptile use this file as their review rules." This shows the filename is spreading beyond Claude. [Source](https://github.com/NVIDIA/NeMo-Speech.cpp/blob/main/REVIEW.md)
- WordPress/openstation (282 stars, 2026-11-07). [Source](https://github.com/WordPress/openstation/blob/trunk/REVIEW.md)
- OpenC3/cosmos (273 stars, 2026-09-13). [Source](https://github.com/OpenC3/cosmos/blob/main/REVIEW.md)
- pulumi/pulumi-awsx (246 stars, 2026-10-08). [Source](https://github.com/pulumi/pulumi-awsx/blob/master/REVIEW.md)
- sendbird/sendbird-uikit-react (241 stars, 2026-11-10). [Source](https://github.com/sendbird/sendbird-uikit-react/blob/main/REVIEW.md)
- cultureamp/kaizen-design-system (177 stars, 2026-07-02). "Durable checklist for reviewing a kaizen PR — human or agent reviewer." [Source](https://github.com/cultureamp/kaizen-design-system/blob/main/REVIEW.md)
- neo4j-labs/neocarta (156 stars, 2026-07-22). [Source](https://github.com/neo4j-labs/neocarta/blob/main/REVIEW.md)
- xmtp/libxmtp (130 stars, 2026-11-01). Written "for people and AI reviewers". [Source](https://github.com/xmtp/libxmtp/blob/main/REVIEW.md)
- databricks/databricks-ai-bridge (121 stars, 2026-11-06). Rule-ID style ("Cite the BRIDGE rule ID"). [Source](https://github.com/databricks/databricks-ai-bridge/blob/main/REVIEW.md)
- tloncorp/tlon-apps (111 stars, 2026-10-09). A 9-line pointer file that sends the reviewer to the `## Code Review Rules` sections of per-area `AGENTS.md` files. [Source](https://github.com/tloncorp/tlon-apps/blob/develop/REVIEW.md)
- Also found: yugabyte/yb-voyager, keboola/mcp-server, windmill-labs/windmill-helm-charts, infinispan/infinispan-console, sei-protocol/sei-js ("Codex, Cursor, Claude, and any other AI reviewer"), hyperlane-xyz/hyperlane-registry and THEOplayer/react-native-theoplayer. [yb-voyager](https://github.com/yugabyte/yb-voyager/blob/main/REVIEW.md), [keboola](https://github.com/keboola/mcp-server/blob/main/REVIEW.md), [windmill](https://github.com/windmill-labs/windmill-helm-charts/blob/main/REVIEW.md), [infinispan](https://github.com/infinispan/infinispan-console/blob/main/REVIEW.md), [sei-js](https://github.com/sei-protocol/sei-js/blob/main/REVIEW.md), [hyperlane](https://github.com/hyperlane-xyz/hyperlane-registry/blob/main/REVIEW.md), [THEOplayer](https://github.com/THEOplayer/react-native-theoplayer/blob/develop/REVIEW.md)

**Naming collisions (excluded from analysis):**
- spyder-ide/spyder REVIEW.md is "Reviewer Guidelines" for human reviewers. It was last changed 2022-04-07, which predates Claude Code. [Source](https://github.com/spyder-ide/spyder/blob/master/REVIEW.md)
- Accenture/mercury REVIEW.md is "The Memory Review Ritual", a memory-tiering routine for an agent and not code review. [Source](https://github.com/Accenture/mercury/blob/main/REVIEW.md)
- The search also surfaced many unrelated `*review.md` files (paper reviews, security audit reports, slash-command files such as `commands/review.md`). [Source](https://github.com/search?q=path%3AREVIEW.md&type=code)

**Verbatim samples**

*Sample A: minimal (surrealdb/surrealist, 14 lines)*, [Source](https://github.com/surrealdb/surrealist/blob/main/REVIEW.md)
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

*Sample B: docs-template pattern, domain-tuned (OpenC3/cosmos, 89 lines, trimmed)*, [Source](https://github.com/OpenC3/cosmos/blob/main/REVIEW.md)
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

*Sample C: priority-ordered with output contract (cowprotocol/services, 78 lines, trimmed)*, [Source](https://github.com/cowprotocol/services/blob/main/REVIEW.md)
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

## Always check
- Token amount conversions between decimal and wei are correct ...
- New `async` code does not block the Tokio runtime ...
- ... If a PR adds or modifies a query on a large table, request
  `EXPLAIN ANALYZE` output (before and after) ...

## Do NOT flag
- Style or formatting issues — `cargo fmt` and `clippy` handle these
- Missing documentation or comments on clear code
- Suggestions to add more tests unless a specific untested edge case is identified
- Pre-existing issues not introduced by the PR
- Theoretical concerns that require specific unlikely conditions
- `unwrap()` on values that are guaranteed by construction or prior checks

## Severity
Use the code-review plugin's standard categories:
- **Normal** — a bug or issue that should be fixed before merging
- **Nit** — a minor improvement, not blocking
... If unsure whether something is a real issue, ask a clarifying question rather than asserting a bug.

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
- For small, self-contained fixes, include a committable GitHub suggestion block. ...
Do not summarize the PR. Do not list what looks correct. Only report findings.
If you do not find issues, simply comment: LGTM
```

*Sample D: severity tiers with a reporting floor (spf13/go-skills, 24 lines, trimmed)*, [Source](https://github.com/spf13/go-skills/blob/main/REVIEW.md)
```markdown
# Review guidelines: go-skills
<one-paragraph repo map>

## Flag (medium or higher)
- Checker/contract drift: a rule stated in `CONTRIBUTING.md` that `internal/check` does not enforce ...
- Frontmatter contract in any edited `SKILL.md`: `name` must equal the directory ...
- Catalog correspondence: ...
- Compilable samples: ... skill and reference content may legitimately teach Go 1.21 and earlier behavior, and MUST NOT be flagged for it.

## Don't flag
- Prose style, headings, table alignment, or wording in `SKILL.md`/`references/` ...
- "Consider adding a seventh skill / more tests / more examples" suggestions ...
- Scaffold files under `templates/` ... they are intentionally excluded.

## Severity
- high: reachable bug, CI-breaking regression, catalog/frontmatter invariant violation, or wrong documented command.
- medium: real defect with limited reach, or a missing check for a documented rule / missing test for new checker logic.
- low: everything else (not reported; review_min_severity is medium).
```

*Sample E: compact with a count-first format (sadmann7/diceui, 30 lines, trimmed)*, [Source](https://github.com/sadmann7/diceui/blob/main/REVIEW.md)
```markdown
# Review
Dice UI ships published `@diceui/*` packages and copy-paste registry components ... Failure means a component that behaves differently per base, docs that describe an API the code doesn't have, or a release that breaks people on update.

## Checks
- `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`. ...
## What to look for
- **Bases drift.** ... A fix in one base and not the other is a bug unless ...
- **Docs match the code.** ...
- **Fixes.** A bug fix names the cause and fixes it, not the symptom.
## Skip
- Formatting and lint-enforced style.
- `pnpm-lock.yaml`, `CHANGELOG.md`, and generated registry output.
## Format
- Start with a count: `N important, N nit, N pre-existing`. Say plainly when nothing needs fixing.
- Every finding gives `file:line` and the input or state that breaks.
- At most three nits.
```

*Sample F: delegation-heavy (apollographql/apollo-mcp-server, 22 lines, trimmed)*, [Source](https://github.com/apollographql/apollo-mcp-server/blob/main/REVIEW.md)
```markdown
## Best Practices Handbook
Please use the `rust-best-practices` skill and review all of the best practices contained in that skill prior to beginning your review.
## General Guidelines
- ... Avoid nitpicks and style preferences unless they impact correctness or maintainability.
- All automated checks (tests, linting, clippy, formatting) are handled by GitHub Actions. ...
- For duplicate findings in multiple locations within a file ..., leave a single online comment referencing the various places ...
## Guidelines for High-Signal Reviews
- **Be specific** ... **Explain why** ... **Skip the obvious** ... **Focus on this PR** ...
- **Acknowledge good work**: Note well-designed solutions briefly
- **Don't Overwhelm**: Stick to a maximum of the top 5 most important findings.
```

*Notable lines from other files:*
- aws/graph-explorer, verification bar: "Every Important finding names the file:line, the input that triggers it, and a real caller that reaches it. If you can't trace all three, post it as a Nit or drop it." Comment rules: "This repo is public. Describe a security-relevant issue by its fix, never by how to trigger it." [Source](https://github.com/aws/graph-explorer/blob/main/REVIEW.md)
- WordPress/openstation: "Most pull requests here are written by agents: every comment costs a commit and another review round, so a finding has to be worth that." It ranks failures: "1. **It leaks.** ... 2. **It loses data.** ... 3. **It breaks a plugin author.** ... 4. **It stops updating.**" It also says "'Real but subtle' is a valid verdict." [Source](https://github.com/WordPress/openstation/blob/trunk/REVIEW.md)
- neo4j-labs/neocarta: "Keep this file short — it is injected at high priority into every review, and length dilutes the rules that matter." It requires "an **AC-by-AC verdict** — every acceptance criterion marked met / unmet / unverified". [Source](https://github.com/neo4j-labs/neocarta/blob/main/REVIEW.md)
- AltimateAI/altimate-code adds "Repo invariants & landmines" and "Known-intentional — don't flag" sections. Its focus areas cite real incident history ("~12 fix commits"), and it warns that "Reviewers repeatedly had to correct findings that assumed V2 code was live." [Source](https://github.com/AltimateAI/altimate-code/blob/main/REVIEW.md)
- THEOplayer is an outlier with a playful format rule: "Start every review with a short poem that begins with an emoji." [Source](https://github.com/THEOplayer/react-native-theoplayer/blob/develop/REVIEW.md)

### Inferences
- The docs example acts as a de facto template. Six of the 28 files use the exact heading "What Important means here" (aws, OpenC3, WordPress, safedep, infinispan, neo4j), and several of them also reuse "Cap the nits", "Do not report" and "Always check" in the docs' order.
- Repos that use several AI reviewers prefer a vendor-neutral REVIEW.md that defers to AGENTS.md. This suggests REVIEW.md is becoming a cross-tool convention rather than a Claude-only one.

### Gaps
- GitHub code search caps results and has no ranking by repo popularity, so this is not an exhaustive census. No total count of REVIEW.md-for-AI files was obtainable.
- No REVIEW.md was found in Anthropic's own public repos during this pass. This was not exhaustively checked.

## What sections and headings recur? (frequency across 28 AI-review samples)

### Takeaway
The core four are: (1) a severity definition ("what Important means"), (2) a skip/do-not-report list (usually "anything CI enforces", plus lockfiles and generated code), (3) repo-specific "always check" items, and (4) an output/summary format. Evidence bars, nit caps and pre-existing handling appear in roughly a fifth to a third of files. Re-review convergence rules are rare but distinctive.

### Cited Findings
Heading-level counts were made by hand from each file's `##`/`###` headings. Inline-text counts came from grep over the same 28 files (all URLs listed in the previous section).

| Theme | Files with a dedicated heading | Files mentioning it at all | Examples |
|---|---|---|---|
| Repo-specific "Always check" / "What to look for" / "Flag" / focus or risk areas | ~16 | ~16+ | OpenC3, cowprotocol, surrealdb, keboola, monad, spf13, NVIDIA, altimate, xmtp |
| Do-not-report / Skip / Don't flag / Known non-issues | 14 | 16 | aws, OpenC3, cowprotocol, surrealdb, spf13, sei-js, xmtp |
| Severity definition (What Important means / Priority levels / Severity calibration) | 13 | 14 | aws, OpenC3, monad (P0/P1), altimate (Critical/Warning/Nit), spf13 (high/medium/low) |
| Output format / summary / comment style / verdict | 13 | 15 | cowprotocol (LGTM), OpenC3 (tally), windmill (verdict first line), monad (COMMENT vs REQUEST_CHANGES) |
| "Don't duplicate CI" (lint, format, typecheck) | inside skip lists | 15 | OpenC3, altimate, apollo, cowprotocol, aws |
| Nit / finding cap | 5 | 8 | caps of 3 (WordPress, diceui), 5 (OpenC3, aws, infinispan, safedep, apollo), ~7 (neocarta) |
| Evidence / verification bar (`file:line`, trace a caller) | 6 | 9 | aws, OpenC3, WordPress, safedep, xmtp, altimate |
| Pre-existing issues handling | 0 | 9 | cowprotocol, aws, safedep, WordPress (🟣 never blocks) |
| Points to AGENTS.md / CLAUDE.md as the canonical rulebook | 0 | 13 | react_on_rails, WordPress, monad, tlon, safedep, keboola, xmtp |
| Generated files / lockfiles / path-specific skips | 2 | 20 | cowprotocol "Skip these files", nicegui "Path-specific guidance" |
| Security (dedicated section) | 3 | 18 | aws "Security model", monad "Security", sei-js "mcp-server is the security surface" |
| Docs-match-code / docs drift | 1 | 15 | aws, diceui, OpenC3 |
| Changelog / changeset requirement | 1 | 8 | surrealdb, neocarta, sei-js, THEOplayer |
| Re-review convergence (only Important after round 1) | 2 | 4 | OpenC3, WordPress, aws, windmill |
| Step-by-step workflow (gather context, then review) | ~5 | ~5 | yb-voyager (6 steps), sendbird (Step 1/2), WordPress "Before reading the diff" |
| Tone | 2 | 3 | nicegui "Tone & behavior", THEOplayer "Tone" |

- Severity vocabularies vary. Some files use the Claude Code markers 🔴 Important / 🟡 Nit / 🟣 Pre-existing (OpenC3, WordPress, neocarta); others use custom tiers such as Critical/Warning/Nit (altimate), P0/P1 (monad), high/medium/low with "review_min_severity is medium" (spf13), or Normal/Nit (cowprotocol). [OpenC3](https://github.com/OpenC3/cosmos/blob/main/REVIEW.md), [altimate](https://github.com/AltimateAI/altimate-code/blob/main/REVIEW.md), [monad](https://github.com/category-labs/monad/blob/main/REVIEW.md), [spf13](https://github.com/spf13/go-skills/blob/main/REVIEW.md), [cowprotocol](https://github.com/cowprotocol/services/blob/main/REVIEW.md)
- Anthropic's official example contains exactly four sections: "What Important means here", "Cap the nits", "Do not report", "Always check". The docs list a fifth lever, an evidence requirement ("behavior claims need a `file:line` citation"). [Source](https://code.claude.com/docs/en/code-review-customize.md)

### Inferences
- The strongest files open with a one- or two-sentence statement of the repo's costliest failure mode (aws, OpenC3, WordPress, diceui) and then define "Important" in terms of it. That framing seems to do more work than generic "check for security" bullets.
- Generic "Security" headings are less common than domain-specific threat statements. The better files describe the security model (aws) rather than list OWASP categories.

### Gaps
- Content-level counts are grep-based and approximate. For example, "test" matches incidental mentions, so the Testing (25/28) and Security (18/28) "mentions" counts overstate dedicated coverage.

## How long are typical files? Prose, checklists, or tables?

### Takeaway
Bullet-heavy checklists under 4 to 12 headings dominate. The median is about 74 lines and about 550 words. The range runs from a 9-line pointer file to a 218-line step-by-step workflow. Tables are almost absent (1 of 28 files).

### Cited Findings
- Measured with `wc` on the downloaded files (sources as above). Lines and words:
  - tloncorp 9/65; surrealdb 14/187; apollo 22/211; spf13 24/391; diceui 30/320
  - THEOplayer 38/162; hyperlane 38/192; infinispan 44/415; databricks 55/511
  - windmill 61/787; sendbird 63/750; aws 68/1,304; react_on_rails 69/479
  - neocarta 72/557; altimate 73/1,452; kaizen 74/513; NVIDIA 76/1,365; pulumi 76/540
  - cowprotocol 78/463; keboola 81/820; safedep 83/809; OpenC3 89/546; nicegui 92/793
  - WordPress 104/1,893; xmtp 106/982; sei-js 108/928; monad 161/1,861; yb-voyager 218/2,287
- Format: 27 of 28 use bulleted lists as the main device. Only yugabyte/yb-voyager contains a Markdown table (12 table rows). Several use numbered priority lists (cowprotocol, WordPress, sei-js, altimate). [yb-voyager](https://github.com/yugabyte/yb-voyager/blob/main/REVIEW.md)
- Hard limits from the docs: the root REVIEW.md plus up to eight `@`-included files must stay under 150,000 bytes combined. Subdirectory REVIEW.md files for changed paths are capped at 150,000 bytes total. Included SKILL.md files are capped at 30,000 bytes each. A file with more than 64 Markdown links causes the whole root REVIEW.md to be skipped. [Source](https://code.claude.com/docs/en/code-review-customize.md)

### Inferences
- Real files sit two orders of magnitude below the byte limits. Length is constrained by attention dilution, not by quota (neocarta: "length dilutes the rules that matter").
- The longest files (monad, yb-voyager) double as instructions for local `/review` skills or subagents, which explains their workflow steps.

### Gaps
- No data on whether longer files produce measurably worse reviews; only anecdotal claims exist.

## What do blogs, tutorials, HN/Reddit and X recommend or warn against?

### Takeaway
The consensus, led by Anthropic's own docs, has five parts:
1. Keep REVIEW.md to review-only behavior changes and leave project context in CLAUDE.md.
2. Recalibrate "Important".
3. Cap nits.
4. Skip whatever CI or generated code already covers.
5. Demand evidence.

The mechanical gotchas are that REVIEW.md is read from the base/default branch (not the PR), several features need branch protection, and local `/code-review` support only arrived in v2.1.333 (2026-11-30). Grassroots discussion on HN/Reddit is thin.

### Cited Findings
**Official guidance (primary)**
- "Keep `REVIEW.md` to instructions that change review behavior, and leave general project context in `CLAUDE.md`." [Source](https://code.claude.com/docs/en/code-review-customize.md)
- The docs map problems to levers. Wrong things marked Important: redefine 🔴 Important. Too many nits: "report at most five nits". Noise on generated files or CI-checked issues: list skip paths, or set a higher bar such as "in `scripts/`, only report if near-certain and severe". Missing team rule: add an always-check item. Wrong findings: require evidence. [Source](https://code.claude.com/docs/en/code-review-customize.md)
- REVIEW.md "doesn't change the format of the review". This contradicts the many community files that dictate output format (cowprotocol "LGTM", OpenC3 tally). [Docs](https://code.claude.com/docs/en/code-review-customize.md); [cowprotocol](https://github.com/cowprotocol/services/blob/main/REVIEW.md)
- Code Review reads REVIEW.md "from the pull request's base branch or from the default branch, never from the pull request's own changes". Lowering severity, excluding paths, and capping nits are honored only from a protected branch. If protection can't be confirmed, no REVIEW.md is read. [Source](https://code.claude.com/docs/en/code-review-customize.md)
- Subdirectory REVIEW.md files are supported on protected branches but skipped under test/fixture/example/vendor/generated directories. `@file` includes work one level deep, root-only, with at most 8 files. [Source](https://code.claude.com/docs/en/code-review-customize.md)
- CLAUDE.md rules are read as project context and violations can be flagged. Code Review reads the root CLAUDE.md and the CLAUDE.md files in parent directories of changed files. [Source](https://code.claude.com/docs/en/code-review-customize.md)

**Local `/code-review` and REVIEW.md (sources conflict by date)**
- The docs page as fetched on 2026-12-03 still says the local `/code-review` command "reads your `CLAUDE.md` files and not `REVIEW.md`" and advises "Put guidance you want applied in both places in `CLAUDE.md`". [Source](https://code.claude.com/docs/en/code-review-customize.md)
- Contradicted by the Claude Code 2.1.333 release note, quoted as "local reviews now follow the root REVIEW.md on your repository's default branch" and dated 2026-11-30 by Start Debugging. That article calls the docs outdated. [Start Debugging, 2026-12-01](https://startdebugging.net/2026/12/claude-code-2-1-333-local-code-review-follows-review-md/); also [dev.to/raxxostudios](https://dev.to/raxxostudios/claude-code-21333-brings-reviewmd-to-local-code-review-85e)
- max.nardit.com (2026-12-01) tested the local behavior. Findings: only the root file is followed, pinned to the default branch commit. Each clone needs `git fetch origin && git remote set-head origin --auto`, otherwise the file isn't followed. Subdirectory REVIEW.md files are not followed locally. [Source](https://max.nardit.com/articles/claude-code-review-md-local-code-review)

**Community best practices and warnings**
- "Don't treat the prompt as enforcement": anything that must hold without judgment belongs in CI. A prompt "is not an invariant". [max.nardit.com](https://max.nardit.com/articles/claude-code-review-md-local-code-review)
- Keep skip lists minimal. In the author's test, a skip rule hid a planted logic bug. Skips don't suppress security findings, and the model sometimes deviated from stated severity. [max.nardit.com](https://max.nardit.com/articles/claude-code-review-md-local-code-review)
- Suggested meta-rule: flag edits to CLAUDE.md, REVIEW.md, included files, CODEOWNERS or `.claude/` as Important. Also protect these files with CODEOWNERS. [max.nardit.com](https://max.nardit.com/articles/claude-code-review-md-local-code-review)
- A rule buried in a long CLAUDE.md "competes with everything else in the file", whereas in REVIEW.md it "lands". Also: "a long `REVIEW.md` dilutes the rules that matter most". [PolySkill, 2026-08-07](https://polyskill.ai/blog/claude-code-review). PolySkill also claims `@` imports aren't expanded, which conflicts with the current docs' `@` include support (protected branches only). [Docs](https://code.claude.com/docs/en/code-review-customize.md)
- One blog attributes most noise complaints to running high effort with no REVIEW.md; another says newly introduced CLAUDE.md violations surface as nits, a source of noise. Both claims come from aggregated web search summaries and were not verified on the original pages. [DataCamp](https://www.datacamp.com/tutorial/claude-code-review), [Augment](https://www.augmentcode.com/guides/claude-code-review-how-it-works)
- Merge REVIEW.md changes before the work they govern. Record the reason for each rule. Replying to a finding doesn't dismiss it, so recurring false positives should become REVIEW.md rules. [MemoryLake, 2026-10-16](https://www.memorylake.ai/en/blogs/claude-code-review-ga-review-md). This vendor blog attributes "The good ones are short" to Anthropic; that quote was not found in the docs pages fetched.
- Tuning tip: noisy reviews call for explicit "Ignore" sections, and missed issues call for "Always Flag" examples with good and bad patterns. [Claude Tips, 2026-03-16](https://claude-tips.pages.dev/tips/review-md-code-review)
- Practitioner signal from in-repo text: OpenC3 says "A one-line fix should not reach round seven on style." WordPress says "every comment costs a commit and another review round". Both are motivations for nit caps and re-review convergence. [OpenC3](https://github.com/OpenC3/cosmos/blob/main/REVIEW.md), [WordPress](https://github.com/WordPress/openstation/blob/trunk/REVIEW.md)

**HN / Reddit**
- HN mentions are sparse and anecdotal. One commenter writes: "I address it with AI. Write REVIEW.md. I have CC check itself pretty well... Then not to write redundant comments." [HN, 2026-08-17](https://news.ycombinator.com/item?id=49337155). Others discuss the sprawl of review mechanisms (commands, skills, subagents, plugins). [HN, 2026-05-27](https://news.ycombinator.com/item?id=48295884)

### Inferences
- The "duplicate CLAUDE.md" warning has a concrete shape: put repo rules in AGENTS.md/CLAUDE.md, and use REVIEW.md only to re-rank severity and suppress noise. Many real files do this explicitly (react_on_rails, WordPress, tlon, monad), though monad inverts the precedence ("CLAUDE.md wins").
- Several community files put output-format directives in REVIEW.md (tally lines, LGTM, poems) even though the docs say REVIEW.md doesn't change review format. Teams should expect such directives to influence summary text at most, not the structure of the managed review. The claim was not tested.

### Gaps
- Searches surfaced no substantive Reddit (r/ClaudeAI, r/ClaudeCode) threads specifically about REVIEW.md, and X posts were not retrievable with the tools available.
- No controlled before/after data on noise reduction from REVIEW.md was found. Anthropic's 54%-of-PRs figure (cited by Claude Tips) concerns Code Review generally, not REVIEW.md.

## Any community templates or generators for REVIEW.md?

### Takeaway
No dedicated REVIEW.md generator was found. The "templates" in circulation are Anthropic's docs example (the most copied), short blog samples, and a few repos that ship a `templates/REVIEW.md`.

### Cited Findings
- Anthropic's docs example (four sections, backend-service flavored) is the canonical starting point. Its heading pattern appears verbatim in 6 of the 28 sampled repos. [Source](https://code.claude.com/docs/en/code-review-customize.md)
- Claude Tips sample: "## Always Flag" (security vulnerabilities, API contract changes without migration plan, missing tests for new public functions, hard-coded secrets), "## Ignore" (style/formatting handled by CI, TODO comments, minor naming), "## Context" (Zod validation, ORM-only queries, feature flags). [Source](https://claude-tips.pages.dev/tips/review-md-code-review)
- Start Debugging sample modeled on the docs: Important = behavior breaks/data leaks/rollback blockers; five-nit cap; skip CI-enforced checks, `src/gen/` and `*.lock`; always check integration tests for new API routes and tenant-scoped queries. [Source](https://startdebugging.net/2026/12/claude-code-2-1-333-local-code-review-follows-review-md/)
- Repo templates surfaced by code search include `AnastasiyaW/codex-claude-code-config` `templates/REVIEW.md` and `kpi-ua/schedule.kpi.ua` `.ai/REVIEW.md`. The latter is non-root, so the managed service would not read it. Their contents were not reviewed. [GitHub code search](https://github.com/search?q=path%3AREVIEW.md+pre-existing&type=code)
- Anthropic Academy has a course module "AI in the PR review loop", which surfaced in search but was not fetched. [Source](https://academy.claude.com/courses/ai-native-sdlc-playbook/ai-in-the-pr-review-loop)

### Inferences
- The closest thing to a "generator" is asking Claude to draft REVIEW.md from the repo's CI config (to build the skip list) and incident history (to build focus areas). altimate-code's file shows that pattern, since it cites fix-commit counts and PR numbers.

### Gaps
- No REVIEW.md-specific CLI generator, GitHub Action or awesome-list section was found. An `awesome-claude-code` check was not performed within the tool-call budget.
