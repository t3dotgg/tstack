# REVIEW.md vs. Equivalent AI Code-Review Instruction Files (Ecosystem Comparison, as of 2026-12-03)

## Equivalents: how each tool configures AI code review (filename, location, scoping, format, example)

### Takeaway
Every major AI reviewer has a repo-committed instruction mechanism, but they are fragmented: Markdown files (Claude `REVIEW.md`, Qodo `REVIEW.md`, Kilo `REVIEWS.md`, Cursor `.cursor/BUGBOT.md`, Copilot `.github/copilot-instructions.md` + `*.instructions.md`, Codex `AGENTS.md` section) versus structured config (CodeRabbit `.coderabbit.yaml`, Greptile `greptile.json` / `.greptile/`, Gemini `.gemini/config.yaml`, Sourcery `.sourcery.yaml`) versus UI-first (Graphite). Claude Code's `REVIEW.md` is one of the more elaborate: root + nested files, `@` includes, skill includes, and a security model that reads only from a protected base/default branch.

### Cited Findings

**Claude Code Code Review: `REVIEW.md`**
- Two files feed Code Review: `CLAUDE.md` ("project instructions that Claude Code reads for every task, reviews included") and `REVIEW.md` ("instructions for reviews alone ... what your team wants flagged, at what severity, and what to skip") — [Claude Code Docs: Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Location: repository root; on a protected branch, subdirectory `REVIEW.md` files add checks for changes under that subdirectory "on top of the root file" — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Subdirectory `REVIEW.md` files are skipped under test/example/generated/vendor-type directories (`tests`, `fixtures`, `examples`, `generated`, `vendor`, `node_modules`, etc.); subdirectory files for changed paths capped at 150,000 bytes total — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Format: freeform Markdown; "It doesn't change the format of the review." Supports `@file` includes (root-level files only, max 8, 150,000 bytes combined, one level deep) and `@.claude/skills/<folder>/SKILL.md` skill includes (30,000-byte limit per skill; only the SKILL.md body is used). More than 64 Markdown links causes the whole root REVIEW.md to be skipped — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Branch read: "from the pull request's base branch or from the default branch, never from the pull request's own changes." Severity lowering, path/class exclusions, and nit caps are honored only when read from a protected default branch; unprotected setups read only the root file; if protection can't be confirmed, nothing is read — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize); [Code Review overview](https://code.claude.com/docs/en/code-review)
- Documented example REVIEW.md sections: "What Important means here", "Cap the nits" ("Report at most five Nits per review"), "Do not report" (CI-enforced lint, `src/gen/`, `*.lock`), "Always check" (integration tests for new routes, no PII in logs, tenant-scoped queries) — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Scope: the managed Code Review service reads REVIEW.md; the local `/code-review` command "reads your CLAUDE.md files and not REVIEW.md" — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Service availability: Team and Enterprise plans, GitHub only — [Code Review](https://code.claude.com/docs/en/code-review)

**Cursor Bugbot: `.cursor/BUGBOT.md`**
- "Create `.cursor/BUGBOT.md` files to provide project-specific context for reviews." Root `.cursor/BUGBOT.md` always included; `.cursor/BUGBOT.md` files in directories above changed files are also picked up and added alongside the root. A `BUGBOT.md` outside a `.cursor/` dir (including repo root) is ignored — [Bugbot docs (cursor.com/docs/bugbot, redirects to docs.grok.com)](https://docs.grok.com/build/agents-window/bugbot)
- Markdown; may link to other `.md`/`.mdc` files (relative links, read from PR head commit). `.mdc` frontmatter (`globs`, `alwaysApply`) is stripped and has no effect. Per-rule cap 30,000 chars; combined cap 100,000 chars — [Bugbot docs](https://docs.grok.com/build/agents-window/bugbot)
- Merge order: Team Rules → project `.cursor/BUGBOT.md` files → learned rules → manual rules. `.cursor/rules/*.mdc` project rules don't apply unless linked from BUGBOT.md. No AGENTS.md mention — [Bugbot docs](https://docs.grok.com/build/agents-window/bugbot)
- FLAG: `cursor.com/docs/bugbot` returns a 308 redirect to `docs.grok.com`, and the page mixes "Grok Build" and "Cursor Bugbot" branding without explanation. Treat product naming as in flux; verify before citing the brand — [Bugbot docs](https://docs.grok.com/build/agents-window/bugbot)

**GitHub Copilot code review**
- Repo-wide `.github/copilot-instructions.md`; path-specific `.github/instructions/**/NAME.instructions.md` with `applyTo` glob frontmatter (comma-separated) and `excludeAgent: "code-review"|"cloud-agent"`; plus `AGENTS.md` (nearest in tree takes precedence) — [GitHub Docs: Add repository instructions](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/add-custom-instructions/add-repository-instructions)
- Copilot code review "also reads custom instructions from `CLAUDE.md`, `GEMINI.md`, and `REVIEW.md` files" if they exist — [GitHub Docs: Use code review](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review)
- July 17, 2026 changelog: Copilot code review "reads `REVIEW.md`, `GEMINI.md`, and `CLAUDE.md` files from your repository" "regardless of where they live", and custom instructions are now read from the PR head branch instead of base branch — [GitHub Changelog 2026-07-17](https://blog.github.com/changelog/2026-07-17-copilot-code-review-customization-and-configurability-improvements/)
- AGENTS.md support for Copilot code review shipped earlier (June 18, 2026 changelog) — [GitHub Changelog 2026-06-18](https://github.blog/changelog/2026-06-18-copilot-code-review-agents-md-support-and-ui-improvements) (title from search results; page not fetched)
- Docs inconsistency: the concepts page lists only copilot-instructions.md, `*.instructions.md`, and root AGENTS.md and does not mention REVIEW.md — [GitHub Docs: Code review concepts](https://docs.github.com/en/copilot/concepts/agents/code-review); vs. the how-to page above that does
- No character limit documented; tutorial advises keeping any file to ~1,000 lines — [GitHub Docs: Customize code review tutorial](https://docs.github.com/en/copilot/tutorials/customize-code-review). (The often-quoted "first 4,000 characters" limit was NOT found in current docs; treat as outdated.)

**OpenAI Codex code review: `AGENTS.md` section**
- Rules go in a `## Code Review Rules` section of the `AGENTS.md` closest to the governed code; root for repo-wide, nested for service-specific; Codex "applies the root guidance plus the more specific guidance that covers each changed file" — [Codex GitHub integration docs (redirected from developers.openai.com)](https://learn.chatgpt.com/docs/third-party/github)
- On GitHub, "Codex flags only P0 and P1 issues"; one-off focus via trigger comment, e.g. "@codex review for issues in the database migration" — [Codex GitHub docs](https://learn.chatgpt.com/docs/third-party/github)
- FLAG: older guidance referred to a "Review guidelines" section in AGENTS.md; current docs use `## Code Review Rules`. Treat "Review guidelines" as outdated naming — [Codex GitHub docs](https://learn.chatgpt.com/docs/third-party/github); [OpenAI blog: Custom Code Review rules for Codex](https://developers.openai.com/blog/custom-code-review-rules-for-codex)
- No REVIEW.md mention in Codex docs or blog — [Codex GitHub docs](https://learn.chatgpt.com/docs/third-party/github); [OpenAI blog](https://developers.openai.com/blog/custom-code-review-rules-for-codex)

**CodeRabbit: `.coderabbit.yaml` + auto-detected guideline files**
- `reviews.path_instructions` list of `{path: <minimatch glob>, instructions: <text>}`; 20,000 chars per path instruction; invalid globs skipped. On GitHub Cloud "V3", guidance instead lives in `.coderabbit/instructions/*.md` with front matter (`id`, `name`, `paths`). Also ast-grep rules (Essentials plan+) — [CodeRabbit: Review instructions](https://docs.coderabbit.ai/guides/review-instructions)
- Auto-detected "code guidelines": `**/AGENTS.md`, `**/AGENT.md`, `.cursorrules`, `.cursor/rules/*`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `**/CLAUDE.md`, `.claude/rules/**/*.md`, `**/GEMINI.md`, `.windsurfrules`, `.clinerules/*`, `.rules/*`, and Agent Skills `SKILL.md` paths. **REVIEW.md is NOT a default pattern**; add it via `filePatterns`. Guidelines are directory-scoped by default; names are case-sensitive — [CodeRabbit: Code guidelines](https://docs.coderabbit.ai/knowledge-base/code-guidelines)

**Greptile: `greptile.json` / `.greptile/`**
- `greptile.json` at repo root (JSON); fields include `instructions` (string) and `customContext` with `rules` (`rule`, `scope`), `files` (`path`, `description`, `scope`), `other`. Newer recommended `.greptile/` folder (with `config.json`) supports "cascading per-directory overrides, separate rules files, and structured rules with severity and disable-by-ID"; `.greptile/` wins over `greptile.json` in the same directory. Settings read from PR source branch (except `autoApprove`, from base) — [Greptile: greptile.json](https://www.greptile.com/docs/code-review-bot/greptile-json)
- Page does not mention AGENTS.md, CLAUDE.md, or REVIEW.md — [Greptile docs](https://www.greptile.com/docs/code-review-bot/greptile-json)

**Graphite (Diamond → Graphite Agent)**
- "Diamond" name deprecated as of 10/08/2025; AI review now under Graphite Agent — [Graphite search summary of docs](https://graphite.com/docs/diamond-customization)
- Custom prompts in the UI (recommended) or file-based rules referencing repo docs via glob (e.g. `docs/coding-standards.md`, `CONTRIBUTING.md`, `.github/rules/*.md`); exclusions in dashboard or via `linguist-generated=true` in `.gitattributes`. No dedicated config file; no AGENTS.md/CLAUDE.md/REVIEW.md mention — [Graphite: AI review customization](https://graphite.com/docs/ai-review-customization.md)

**Gemini Code Assist on GitHub**
- `.gemini/config.yaml` at repo root: `ignore_patterns`, `code_review.comment_severity_threshold` (LOW/MEDIUM/HIGH/CRITICAL, default MEDIUM), `code_review.max_review_comments` (-1 = unlimited), `pull_request_opened` toggles, `have_fun`, `memory_config`. Root-only; repo config overrides group settings (Preview). Also "supports adding a `styleguide.md` file" — [Google Cloud: Customize repo review](https://docs.cloud.google.com/gemini/docs/code-review/customize-repo-review) (old developers.google.com URL 301-redirects here)
- The exact `.gemini/styleguide.md` path was not stated on the fetched page (linked to a separate style guide page not fetched); AGENTS.md/GEMINI.md not mentioned — [Google Cloud docs](https://docs.cloud.google.com/gemini/docs/code-review/customize-repo-review)

**Qodo: `REVIEW.md` (same filename as Claude)**
- "committed at the root of a repository (one per repository)"; "plain Markdown and has no required schema"; "only used by the code review agents" — [Qodo: Apply REVIEW.md instructions](https://docs.qodo.ai/governance/use-review-md)
- Enabled via portal toggle or `.pr_agent.toml` `[review_agent] enable_review_md = true`; "As of 5 November 2026", enabled by default for all SaaS workspaces; single-tenant/on-prem default off — [Qodo docs](https://docs.qodo.ai/governance/use-review-md)
- Customization areas mirror Claude's: severity mapping, noise reduction (e.g. Nits limited to five per PR), path exclusions, repo-specific rules. No mention of Claude Code or cross-tool compatibility — [Qodo docs](https://docs.qodo.ai/governance/use-review-md)

**Kilo Code Reviews: `REVIEWS.md` (plural)**
- Repo-root `REVIEWS.md`, described as "an open-standard Markdown file that works like a README for machines" but with no linked spec; published June 12, 2026; "Code Review Memory" proposes REVIEWS.md updates as PRs — [Kilo blog](https://blog.kilo.ai/p/code-reviews-md)

**Sourcery**
- "Review rules" configured in the Review Settings UI with path patterns, checked only against changed lines; legacy `.sourcery.yaml` `rules:` (id, pattern, description, replacement) and `ignore:` paths — [Sourcery: Write review rules](https://docs.sourcery.ai/reviews/review-rules/); [Sourcery yaml reference](https://docs.sourcery.ai/Coding-Assistant/Reference/Configuration/sourcery-yaml/) (details from search summaries; pages not fully fetched)

**GitLab Duo (bonus)**
- Uses `.gitlab/duo/mr-review-instructions.yaml` — [GitLab Docs: Customize review instructions](https://docs.gitlab.com/user/gitlab_duo/customize_duo/review_instructions/) (from search summary)

### Comparison table (compiled from findings above)

| Tool | File(s) | Location | Nesting / scoping | Format | Branch read |
|---|---|---|---|---|---|
| Claude Code Review | `REVIEW.md` (+ `CLAUDE.md`) | Repo root; subdirs on protected branch | Subdir REVIEW.md adds to root; `@` includes (8 files) and skill includes | Freeform Markdown | Protected base/default branch only |
| Qodo | `REVIEW.md` | Repo root, one per repo | None documented | Freeform Markdown | Not stated |
| Kilo | `REVIEWS.md` | Repo root | None documented | Markdown | Not stated |
| Cursor Bugbot | `.cursor/BUGBOT.md` | Any `.cursor/` dir | Ancestor dirs of changed files, additive; links to .md/.mdc | Markdown | PR head (for linked files) |
| GitHub Copilot | `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `AGENTS.md`, plus `REVIEW.md`/`CLAUDE.md`/`GEMINI.md` | `.github/`, root, "wherever they live" | `applyTo` globs, `excludeAgent`; nearest AGENTS.md | Markdown + YAML frontmatter | PR head branch |
| OpenAI Codex | `AGENTS.md` `## Code Review Rules` | Root + nested | Nearest + root AGENTS.md per changed file | Markdown section | Not stated |
| CodeRabbit | `.coderabbit.yaml` `path_instructions`; auto-reads AGENTS/CLAUDE/GEMINI/etc. | Root (+ guideline files anywhere) | Globs; guideline files directory-scoped | YAML + Markdown | Not stated |
| Greptile | `greptile.json` / `.greptile/config.json` | Root / per-directory `.greptile/` | Cascading per-directory; `scope` per rule | JSON | PR source branch |
| Gemini Code Assist | `.gemini/config.yaml` + `styleguide.md` | `.gemini/` at root | Root only | YAML + Markdown | Not stated |
| Graphite Agent | UI rules + glob-referenced docs | Anywhere (via glob) | Per-rule | UI / Markdown | Not stated |

### Inferences
- The "knobs" converge even where filenames don't: severity calibration, nit caps / comment caps, path exclusions, and always-check rules appear in Claude REVIEW.md, Qodo REVIEW.md, Gemini config.yaml (threshold + max comments), and Graphite (exclusions).
- Claude is the outlier on security posture: it refuses to read REVIEW.md from the PR's own changes, whereas Copilot (explicitly switched to head branch in July 2026), Bugbot linked files, and Greptile read from the PR branch. This trades testability for resistance to a PR author rewriting the reviewer's instructions.

### Gaps
- Gemini `styleguide.md` exact path and Sourcery current config keys not verified from primary page content in this pass.
- Copilot's REVIEW.md scoping semantics (nested files? precedence vs. copilot-instructions.md?) undocumented beyond "regardless of where they live".
- Greptile and Graphite: unknown whether they auto-read AGENTS.md / CLAUDE.md / REVIEW.md (docs silent).

## Relationship between REVIEW.md, CLAUDE.md, and AGENTS.md

### Takeaway
Anthropic's guidance: `CLAUDE.md` holds project-wide rules and context (read by both the Code Review service and local `/code-review`), `REVIEW.md` holds review-behavior-only instructions (severity, skips, always-checks) read only by the service. AGENTS.md is the cross-tool context file but is not read natively by Claude Code; practitioners bridge it with `@AGENTS.md` in CLAUDE.md.

### Cited Findings
- "Keep `REVIEW.md` to instructions that change review behavior, and leave general project context in `CLAUDE.md`." — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- "Put guidance you want applied in both places in `CLAUDE.md`, and keep `REVIEW.md` for rules specific to pull request review." (because `/code-review` ignores REVIEW.md) — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Code Review reads root `CLAUDE.md` plus `CLAUDE.md` in parent directories of each changed file, and can flag violations "at whichever severity level fits" — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- REVIEW.md can escalate CLAUDE.md, e.g. "treating any `CLAUDE.md` violation as Important" — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Practitioner pattern (fx/cc PR #18, merged July 25, 2026, "standardize on AGENTS.md and REVIEW.md"): AGENTS.md = how code is written; REVIEW.md = what reviewers should flag; `CLAUDE.md` is a single `@AGENTS.md` import because "The Claude Code CLI does not read AGENTS.md"; Codex wired via an AGENTS.md `## Code Review Rules` section pointing to REVIEW.md; CodeRabbit wired via `**/REVIEW.md` in `.coderabbit.yaml`; Copilot symlink removed after GitHub added native REVIEW.md support. Rationale: "suppressing one false positive suppresses it for Copilot, CodeRabbit, Codex, and Claude Code Review at once." — [fx/cc PR #18](https://github.com/fx/cc/pull/18)
- Qodo positions its REVIEW.md the same way: used only by review agents, does not affect coding assistants — [Qodo docs](https://docs.qodo.ai/governance/use-review-md)
- Counter-view: blog posts argue review policy belongs in AGENTS.md rather than a separate file since CodeRabbit, Copilot, and Claude Code all read it — [DEV: AGENTS.md Review Policy](https://dev.to/kenimo49/agentsmd-review-policy-4-sections-coderabbit-copilot-and-claude-code-all-read-19pj); [DEV: AGENTS.md is becoming the new code review contract](https://dev.to/pvgomes/agentsmd-is-becoming-the-new-code-review-contract-17c9) (opinion pieces; not fetched in full)

### Inferences
- A workable split: AGENTS.md (canonical project conventions, cross-tool) → CLAUDE.md imports it; REVIEW.md (reviewer calibration: severity definitions, nit caps, do-not-report, always-check). Put a pointer in AGENTS.md `## Code Review Rules` for Codex.
- Watch for the Claude-specific gap: anything only in REVIEW.md is invisible to local `/code-review`.

### Gaps
- No official Anthropic statement on reading AGENTS.md natively for Code Review was found in the pages fetched.

## Is REVIEW.md becoming a cross-tool standard?

### Takeaway
De facto, partially yes: as of December 2026 at least three tools beyond Claude Code read a file named `REVIEW.md` (GitHub Copilot code review since July 2026, Qodo by default since Nov 2026, and Kilo with the near-miss `REVIEWS.md`). De jure, no: no standards body (agents.md / Agentic AI Foundation) specifies it, semantics differ per tool, and CodeRabbit/Codex/Bugbot/Greptile/Gemini don't read it natively.

### Cited Findings
- GitHub Copilot code review reads REVIEW.md (July 17, 2026) — [GitHub Changelog](https://blog.github.com/changelog/2026-07-17-copilot-code-review-customization-and-configurability-improvements/); [GitHub Docs](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review)
- Qodo reads root REVIEW.md, on by default for SaaS from 5 Nov 2026 — [Qodo docs](https://docs.qodo.ai/governance/use-review-md)
- Kilo uses `REVIEWS.md` (plural), claims "open-standard" with no spec — [Kilo blog, June 12, 2026](https://blog.kilo.ai/p/code-reviews-md)
- CodeRabbit default patterns exclude REVIEW.md — [CodeRabbit code guidelines](https://docs.coderabbit.ai/knowledge-base/code-guidelines)
- Codex reads only AGENTS.md for review rules; no REVIEW.md mention — [Codex GitHub docs](https://learn.chatgpt.com/docs/third-party/github)
- Bugbot ignores `BUGBOT.md` outside `.cursor/`; no REVIEW.md mention — [Bugbot docs](https://docs.grok.com/build/agents-window/bugbot)
- agents.md site: "AGENTS.md is now stewarded by the Agentic AI Foundation under the Linux Foundation"; mentions "pull request guidelines" as AGENTS.md content but nothing about REVIEW.md or code review — [agents.md](https://agents.md/)
- Search found no formal upstream proposal (agents.md repo or AAIF) for a REVIEW.md spec; the strongest grassroots evidence is fx/cc PR #18 — [fx/cc PR #18](https://github.com/fx/cc/pull/18)

### Inferences
- The filename is converging faster than the semantics. Claude (protected base branch, subdir files, `@` includes, severity vocabulary "Important/Nit"), Copilot (head branch, location-agnostic), and Qodo (root-only, own severity mapping) will interpret the same file differently, so a "portable" REVIEW.md should be written in tool-neutral language (avoid Claude-only `@include` lines if other tools will read it; they'd see them as literal text).
- Copilot reading REVIEW.md from the head branch means a PR can alter Copilot's review instructions, while Claude ignores the same edit. Same file, opposite trust model.
- Likely trajectory: REVIEW.md rides alongside AGENTS.md as a de facto companion, analogous to how CLAUDE.md/GEMINI.md got picked up by multiple readers before any spec existed. Speculative.

### Gaps
- Launch date of Claude Code's REVIEW.md not found in fetched pages.
- No evidence found of a GitHub issue/discussion on agentsmd/agents.md proposing REVIEW.md; a targeted search of that repo's issues was not performed.
- Unknown whether Copilot honors nested REVIEW.md or how it merges with copilot-instructions.md.

## Lessons from other tools' docs for writing effective REVIEW.md

### Takeaway
Across vendors the advice converges: start small, be specific and prescriptive, scope rules to the code they govern, leave mechanical checks to CI, use contrasting examples, inline rather than link external standards, and iterate against real PRs while pruning noisy rules.

### Cited Findings
- Start with ~10–20 specific instructions; clear headings and bullets; concrete rules; "Avoid"/"Prefer" code examples; test on real PRs; iterate one change at a time; expect non-determinism; keep files under ~1,000 lines — [GitHub: Customize code review tutorial](https://docs.github.com/en/copilot/tutorials/customize-code-review)
- Copilot won't follow instructions to change comment formatting, modify the overview comment, block merges, follow external links ("copy the relevant standards directly into your instruction file"), or vague asks like "Be more accurate" — [GitHub tutorial](https://docs.github.com/en/copilot/tutorials/customize-code-review). Claude similarly: REVIEW.md "doesn't change the format of the review" — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Codex: start with two or three concise rules; "Start with a consequential, non-obvious invariant"; "State the invariant and the safe path"; describe outcomes rather than function names; scope rules to the directory they govern; keep formatting/lint in CI — [OpenAI blog](https://developers.openai.com/blog/custom-code-review-rules-for-codex); [Codex GitHub docs](https://learn.chatgpt.com/docs/third-party/github)
- Graphite: rule → bad example → good example → reasoning; one concern per rule; prescriptive wording, avoid "flag"/"comment on"; no persona fluff or praise; put "don't comment on" in exclusions, not rules; measure acceptance/upvote rates and prune — [Graphite AI review customization](https://graphite.com/docs/ai-review-customization.md)
- Bugbot: keep the top-level file a short index linking per-area rule files; use `verbose=true` runs to see which rules loaded or were truncated — [Bugbot docs](https://docs.grok.com/build/agents-window/bugbot)
- Graphite: keep exclusions "as targeted as possible"; Claude: for semi-trusted paths, "in `scripts/`, only report if near-certain and severe" rather than full exclusion — [Graphite](https://graphite.com/docs/ai-review-customization.md); [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Claude: require evidence for error-prone finding classes ("behavior claims need a `file:line` citation"), redefine Important for non-production repos, cap nits — [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Qodo: rules should be concise, specific, repository-specific, and stable; add REVIEW.md in its own PR since open PRs aren't fully re-reviewed — [Qodo docs](https://docs.qodo.ai/governance/use-review-md)
- Kilo/fx: feed recurring false positives back into the file (Kilo "Code Review Memory" proposes updates; fx/cc resolvers write "recurrence-prevention rules" to REVIEW.md) — [Kilo blog](https://blog.kilo.ai/p/code-reviews-md); [fx/cc PR #18](https://github.com/fx/cc/pull/18)

### Inferences
- Applied to Claude REVIEW.md: lead with a severity-definition section, a nit cap, a do-not-report list mirroring CI, and a short always-check list of non-obvious invariants with safe paths; use `@` includes (Bugbot-style index) once it grows; put cross-tool conventions in AGENTS.md/CLAUDE.md.
- If the same REVIEW.md is consumed by Copilot/Qodo too, avoid Claude-specific severity labels or explain them in plain words, and avoid relying on `@` includes.

### Gaps
- No vendor publishes quantitative evidence on which instruction styles reduce false positives; advice is qualitative.
