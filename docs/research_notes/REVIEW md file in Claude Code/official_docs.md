# REVIEW.md in Claude Code: Official Anthropic Documentation and Behavior

Research date: 2026-12-03. Docs fetched live from code.claude.com on that date; CHANGELOG fetched from `anthropics/claude-code` main (latest entry 2.1.336); local CLI checked is Claude Code 2.1.336.

Primary sources:
- Customize Code Review: https://code.claude.com/docs/en/code-review-customize (the canonical REVIEW.md page)
- Code Review overview: https://code.claude.com/docs/en/code-review
- Read and request reviews: https://code.claude.com/docs/en/code-review-pull-requests
- Troubleshoot Code Review: https://code.claude.com/docs/en/code-review-troubleshooting
- Local `/code-review`: https://code.claude.com/docs/en/code-review-local
- Ultrareview: https://code.claude.com/docs/en/ultrareview
- GitHub Actions: https://code.claude.com/docs/en/github-actions
- CHANGELOG: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
- Launch post: https://claude.com/blog/code-review

## 1. What REVIEW.md is, when it arrived, and which features read it

### Takeaway
REVIEW.md is a freeform Markdown file of review-only instructions for Anthropic's managed GitHub **Code Review** service (Team/Enterprise). The docs page for local `/code-review` still says it does not read REVIEW.md, but the CHANGELOG (v2.1.333 and v2.1.334, late 2026) says `/code-review` now does: the docs and changelog currently contradict each other, and the changelog plus the shipped binary favor "it does".

### Cited Findings
- Official definition: "`REVIEW.md`: instructions for reviews alone. Use it to say what your team wants flagged, at what severity, and what to skip." Contrasted with `CLAUDE.md`: "project instructions that Claude Code reads for every task, reviews included." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- "`REVIEW.md` is a file at your repository root that tailors Code Review to your repository." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- How it is consumed in the pipeline: "The agents that find issues and the agents that verify them receive its contents as your repository's review instructions, alongside Code Review's default review guidance. The step that writes the final review consults it before settling severity and writing the summary." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Code Review pipeline is Find -> Verify -> Rank -> Post, run on Anthropic infrastructure; by default "Code Review focuses on correctness: bugs that would break production. To change what it flags, add guidance files to your repository." [Code Review](https://code.claude.com/docs/en/code-review)
- Code Review availability: Team and Enterprise plans; GitHub (incl. GHES and GHE Cloud with data residency); not available with ZDR, HIPAA config, or CMEK. [Code Review](https://code.claude.com/docs/en/code-review)
- Code Review was announced March 9, 2026 as a research preview for Team and Enterprise; the post now carries an update note that it "is now generally available." The launch post does not mention REVIEW.md or CLAUDE.md. [Claude blog: Bringing Code Review to Claude Code](https://claude.com/blog/code-review)
- Docs statement (local command does NOT read it): "The Code Review service and the local `/code-review` command are two separate tools, and they read different files. The service reads both `CLAUDE.md` and `REVIEW.md`. The `/code-review` command ... reads your `CLAUDE.md` files and not `REVIEW.md`. Put guidance you want applied in both places in `CLAUDE.md`, and keep `REVIEW.md` for rules specific to pull request review." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Same claim on the local page: "the review follows your `CLAUDE.md`, including in a non-interactive `-p` run. It doesn't read `REVIEW.md`. That file configures the managed Code Review service on GitHub pull requests." [Review locally with /code-review](https://code.claude.com/docs/en/code-review-local)
- **Contradicted by the CHANGELOG:**
  - v2.1.333: "Added REVIEW.md support to `/code-review`: local reviews now follow the root REVIEW.md on your repository's default branch" [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
  - v2.1.334: "Added folder-level REVIEW.md support to `/code-review`: local reviews also follow REVIEW.md files in folders above a committed change" [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
  - v2.1.335: "Fixed `/code-review` with no target printing \"REVIEW.md wasn't followed\" in repos where only folders untouched by the committed changes have a REVIEW.md" [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
- Ultrareview (`/code-review ultra`, alias `/ultrareview`) is a research-preview cloud multi-agent review; its docs page does not mention REVIEW.md or CLAUDE.md at all. [Ultrareview](https://code.claude.com/docs/en/ultrareview)
- Claude Code GitHub Actions: the documented review workflow runs the `code-review@claude-plugins-official` plugin via `anthropics/claude-code-action@v1` with prompt `/code-review:code-review --comment ...`. [GitHub Actions](https://code.claude.com/docs/en/github-actions). That plugin's command file only gathers CLAUDE.md files ("The root CLAUDE.md file, if it exists"; "Any CLAUDE.md files in directories containing files modified by the pull request") and never mentions REVIEW.md. [code-review plugin command](https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/plugins/code-review/commands/code-review.md)
- Security review: the `anthropics/claude-code-security-review` README customizes via a copied `.claude/commands/security-review.md`, not REVIEW.md. [claude-code-security-review README](https://github.com/anthropics/claude-code-security-review)

### Inferences
- Local binary evidence (Claude Code 2.1.336, `strings` on the installed executable; NOT official documentation) corroborates the changelog: it contains a `findReviewMd` routine and prompt text such as "This repository's maintainers keep their instructions for code review in REVIEW.md, on the default branch. Before you judge the change, read them with the commands below..." plus "Only committed changes pick folders' REVIEW.md files, so a folder whose changes are all uncommitted isn't covered". So as of 2.1.333+, treat the docs' "/code-review doesn't read REVIEW.md" as **outdated**.
- The binary also contains an ultrareview `--review-md <file>` option and `CLAUDE_CODE_ULTRAREVIEW_REVIEW_MD_FILE` env var for sending a *draft* REVIEW.md, apparently tied to a `claude ultrareview eval` flow over merged PRs ("A draft REVIEW.md can be sent only with a pull request that is reviewed as it was merged, with no findings posted or applied"). This is undocumented on the public ultrareview page; treat it as unreleased or internal until documented.
- The plugin-based GitHub Actions review workflow does not read REVIEW.md (based on its prompt text). The bundled `/code-review` inside a `claude-code-action` run might, but that is not documented.

### Gaps
- No official date for when REVIEW.md itself was introduced; it is absent from the March 9, 2026 launch post, and the earliest REVIEW.md-specific CHANGELOG lines are `[Code Review]` fixes around v2.1.273. The Code Review service changes are logged in the CLI CHANGELOG with a `[Code Review]` prefix but the service's own release history is not separately published.
- No official statement on whether ultrareview's cloud review honors the repo's REVIEW.md.

## 2. File location, precedence, and interaction with CLAUDE.md / other config

### Takeaway
Root `REVIEW.md` is the primary file; subdirectory `REVIEW.md` files add checks for changes under that path, but only when the base/default branch is protected. Code Review always reads REVIEW.md from the base or default branch, never from the PR's own changes. CLAUDE.md is read separately as project context.

### Cited Findings
- "Add `REVIEW.md` at your repository root and merge it. Then protect your default branch." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Nested files: "On a protected branch, you can also add a `REVIEW.md` in most subdirectories to add checks for changes under that subdirectory, on top of the root file." Official layout example:
  ```text
  your-repo/
  ├── REVIEW.md            # Root file
  ├── services/
  │   └── billing/
  │       └── REVIEW.md    # Adds checks for changes under services/billing/
  └── src/
  ```
  [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Ignored subdirectories (whole-name match at any depth, case-insensitive; `Tests` matches, `integration-tests` doesn't): Tests (`test`, `tests`, `__tests__`, `testdata`, `fixtures`, `__fixtures__`, `golden`, `corpus`, `snapshots`, `__snapshots__`); Examples (`example`, `examples`, `sample`, `samples`, `demo`, `demos`); Generated (`generated`); Third-party (`vendor`, `third_party`, `third-party`, `thirdparty`, `node_modules`, `bower_components`, `external`, `extern`, `deps`, `godeps`, `pods`, `carthage`, `site-packages`, `contrib`). [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Branch read from: "Code Review reads `REVIEW.md` from the pull request's base branch or from the default branch, never from the pull request's own changes. To change review behavior, merge the `REVIEW.md` change first." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize); also "`REVIEW.md` from the base or default branch and never from the pull request's own changes." [Code Review](https://code.claude.com/docs/en/code-review)
- Only a protected default branch unlocks the "relaxing" instructions: "When a review reads the copy on a protected default branch ... it honors these instructions from the root file: Lowering a finding's severity; Excluding paths, files, or classes of issue; Capping nit comments." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- What counts as protection: default branch = classic branch protection rule or ruleset; any other branch = ruleset only. A ruleset counts if it restricts updates or requires PRs with at least one approval (and, for PRs, dismisses stale approval on push or requires approval after the last push). [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Official table (verbatim content):

  | Branch protection | Copy read | Files read |
  | :- | :- | :- |
  | The default branch is protected, and the pull request targets it or targets a branch no ruleset protects | Default branch | Root file, the files it includes, and most subdirectory files |
  | The pull request targets another branch that a ruleset protects | That base branch | Root file, the files it includes, and most subdirectory files |
  | The default branch isn't protected, and the base branch has no protection rule of either kind | Default branch | Root file |
  | Code Review can't confirm the protection settings. This includes an unprotected default branch with a base branch that has only a classic rule | None | None |

  [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- CLAUDE.md in Code Review: "A review reads the `CLAUDE.md` at your repository root and the `CLAUDE.md` files in the parent directories of each changed file. A subdirectory's `CLAUDE.md` is read when the pull request changes a file under that path." CLAUDE.md violations can be flagged "at whichever severity level fits the issue." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Division of labor: "Keep `REVIEW.md` to instructions that change review behavior, and leave general project context in `CLAUDE.md`." You can also escalate, "for example treating any `CLAUDE.md` violation as Important." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- `.claude/` interaction: only skill files at `.claude/skills/<folder>/SKILL.md` can be included; "to use guidance from any other file under `.claude/`, or from a bundled, personal, or plugin skill, copy it into a file beside `REVIEW.md`." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)

### Inferences
- Local `/code-review` (2.1.333+) mirrors the service's "default branch only" rule: the changelog says it follows "the root REVIEW.md on your repository's default branch," and the binary contains "A folder's REVIEW.md only adds checks and raises how much a problem matters, and its \"@\" lines stand for nothing" (binary string, not docs). This matches the service's rule that relaxations come from the root file only.
- Binary strings also suggest local `/code-review` refuses to follow REVIEW.md when the folder isn't trusted or the session didn't start in that repo ("this folder isn't trusted in this session. If you trust it, start a new session there to follow a REVIEW.md on its default branch"). Undocumented.

### Gaps
- No official mention of AGENTS.md in relation to Code Review or REVIEW.md on any page checked.
- Docs don't state precedence when REVIEW.md and CLAUDE.md conflict, beyond the protected-branch rules for lowering severity and excluding.
- Superseded wording: a search-engine snippet of an earlier docs version described REVIEW.md as "injected directly into every agent in the review pipeline as highest priority." The current page no longer says "highest priority"; it says contents are given "alongside Code Review's default review guidance." I could not retrieve the older page to quote it directly. (Snippet surfaced via web search of code.claude.com/docs/en/code-review.)

## 3. Supported content, limits, and format rules

### Takeaway
REVIEW.md is freeform Markdown with no frontmatter or required headings. It tunes *what* is found and how severe it is, not the review's output format. It supports `@file` includes (root-level files and repo skills), with hard byte, file-count, and link limits.

### Cited Findings
- Format: "Write `REVIEW.md` in freeform Markdown to change what a review finds and reports. It doesn't change the format of the review." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Officially recommended uses, verbatim bullets:
  - "**The wrong things are marked Important**: redefine what 🔴 Important means for your repository. The default calibration targets production code, and a docs repository, a config repository, or a prototype might want a much narrower definition. State which classes of finding are Important and which are Nit at most. You can also escalate, for example treating any `CLAUDE.md` violation as Important."
  - "**Too many nits**: cap how many 🟡 Nit comments a single review posts. A cap like \"report at most five nits\" keeps reviews actionable."
  - "**Comments on generated files or on what CI already checks**: list paths and finding categories where Claude should skip findings. ... For paths that warrant some review but not full scrutiny, set a higher bar instead: \"in `scripts/`, only report if near-certain and severe.\""
  - "**A team rule isn't being checked**: add rules you want flagged on every pull request, like \"new API routes must have an integration test.\""
  - "**Findings that turn out to be wrong**: require evidence before a class of finding is posted. For example, write \"behavior claims need a `file:line` citation in the source, not an inference from naming.\""
  [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Severity vocabulary REVIEW.md targets: 🔴 Important ("A bug that should be fixed before merging"), 🟡 Nit ("A minor issue worth fixing"), 🟣 Pre-existing ("A bug that was in the codebase before this PR"). [Read and request reviews](https://code.claude.com/docs/en/code-review-pull-requests)
- The PR page points users at REVIEW.md for recurring disputes: "If the same kind of finding keeps coming back, ask a maintainer to add a rule to `REVIEW.md`." [Read and request reviews](https://code.claude.com/docs/en/code-review-pull-requests)
- Includes: "add a line to the root `REVIEW.md` with only `@` and the file name on it. Code Review puts the file's contents in place of that line." Files must sit at repo root beside REVIEW.md; exact case-sensitive name, no spaces; one level only (no nested includes); a Markdown link isn't an include. [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- On an unprotected default branch, "the `@` line stays in `REVIEW.md` as plain text." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Limits (all from [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)):
  - At most eight included files; root REVIEW.md plus includes under 150,000 bytes combined; a file that would exceed is "skipped whole, not cut short."
  - Subdirectory REVIEW.md files for the changed paths: within 150,000 bytes total, excluding the root file.
  - Markdown links: 64 or fewer across REVIEW.md and includes (http/https/mailto/#anchor links and skill-file links don't count). "Past that limit, the review skips your whole root `REVIEW.md`."
  - Included `SKILL.md`: 30,000 bytes max (frontmatter included), path must be `.claude/skills/<folder>/SKILL.md`, at most eight skill lines, no symlinks, `@` line must not be inside a code fence or unclosed HTML comment/`<pre>`/`<script>`/`<style>`/`<textarea>`.
- Skill includes get only the SKILL.md body: frontmatter is dropped, `!` commands aren't run (replaced with a placeholder), `$ARGUMENTS` left as written, and "Code Review doesn't accept a skill's text as the reason for" exclusions or Nit caps. Certain characters are rewritten (e.g. `items[0]` -> `ˋitems(0)ˋ`, `|` -> `¦`, `@alice` -> `@ alice`). [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- No frontmatter or required headings are documented for REVIEW.md itself (the page only describes freeform Markdown). [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)

### Inferences
- Local `/code-review` guardrails (binary strings, 2.1.336, not docs): REVIEW.md "may also lower a severity, leave out the paths or the kinds of finding that it names, and limit how many minor findings are reported, though not to none ... It may not do this to a security problem. An instruction in it that goes by who wrote the change, or that would leave out every finding or most of the change, such as \"skip everything\", a bare wildcard or a limit of none, counts for nothing." Likely mirrors the managed service's anti-abuse rules, but the service docs don't spell these out.

### Gaps
- No documented way to change output format, comment style, or summary template via REVIEW.md (docs explicitly say it doesn't change format).
- No documented path-glob syntax; path scoping is expressed in prose (e.g. "Generated files under `src/gen/`").

## 4. Official example REVIEW.md and recommended structure

### Takeaway
Anthropic publishes one full example (severity recalibration, nit cap, skip list, always-check list) plus two include examples. These are the only official samples found.

### Cited Findings
- Verbatim official example, introduced as: "This `REVIEW.md` recalibrates severity for a backend service, caps nits, skips generated files, and adds repo-specific checks." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)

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

- Verbatim include example ("the root file gives one instruction of its own and then includes two rule files"): [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)

```markdown
# Review instructions

Report at most five Nits per review.

@review-security.md
@review-api.md
```

- Verbatim skill-include example: [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)

```markdown
# Review instructions

Report at most five Nits per review.

@.claude/skills/api-review/SKILL.md

Treat any change under `migrations/` as Important.
```

### Inferences
- The de facto recommended section layout is the example's four headings: severity definition ("What Important means here"), nit cap, "Do not report", "Always check". The docs say the example "uses the first four" of the five recommended instruction types; the fifth (evidence requirements for error-prone finding classes) would be a natural fifth section.

### Gaps
- No official template file, `/init`-style generator, or schema for REVIEW.md was found.

## 5. Changelog entries mentioning REVIEW.md

### Takeaway
Six CHANGELOG entries mention REVIEW.md: three `[Code Review]` service fixes/improvements (v2.1.273 to v2.1.285) and three local `/code-review` additions/fixes (v2.1.333 to v2.1.335).

### Cited Findings (all from [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md))
- v2.1.273: "[Code Review] Fixed a whole REVIEW.md being ignored because of an @-mention, a code span wrapped across lines, or a backticked HTML tag; only lines linking to changed files are withheld"
- v2.1.280: "[Code Review] Improved the Code Review check run to say when REVIEW.md instructions were cut or left out of a review for exceeding a size limit, naming the file and the limit"
- v2.1.285: "[Code Review] Improved the Code Review check run to say when your repository's REVIEW.md wasn't applied, for example on a very large pull request or when REVIEW.md is a symbolic link"
- v2.1.333: "Added REVIEW.md support to `/code-review`: local reviews now follow the root REVIEW.md on your repository's default branch"
- v2.1.334: "Added folder-level REVIEW.md support to `/code-review`: local reviews also follow REVIEW.md files in folders above a committed change"
- v2.1.335: "Fixed `/code-review` with no target printing \"REVIEW.md wasn't followed\" in repos where only folders untouched by the committed changes have a REVIEW.md"
- Related (CLAUDE.md, not REVIEW.md): "[Code Review] Fixed reviews ignoring a directory's CLAUDE.md conventions when the PR edited a root file (e.g. README.md) that only shares a name with a file that CLAUDE.md lists" [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)

### Inferences
- The CHANGELOG has no explicit "Added REVIEW.md" entry for the managed service, so REVIEW.md likely shipped with or shortly after the March 2026 Code Review launch, before the service was tracked in the CLI changelog.

### Gaps
- Exact release dates per version aren't in the CHANGELOG file.

## 6. Known limitations and gotchas

### Takeaway
Most failures come from branch protection and parse limits: an unprotected or unverifiable branch silently drops includes, subdirectory files, or all of REVIEW.md, and the check run is the only place this shows up.

### Cited Findings
- PR edits to REVIEW.md don't affect that PR's review; merge first. [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Unprotected default branch: root file only; no includes, no subdirectory files. If protection can't be confirmed, no REVIEW.md at all. [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Check-run messages (verbatim): "This review applied the repository's review instructions (REVIEW.md) from its default branch, which is not protected against direct pushes." / "were not applied to this review: branch protection could not be confirmed" (skipped every REVIEW.md) / "they link to a file this pull request modifies, or carry more links than the review checks" / "include line(s) in the root REVIEW.md were skipped on this review". [Troubleshoot Code Review](https://code.claude.com/docs/en/code-review-troubleshooting)
- Causes for a skipped root file: more than 64 Markdown links, a malformed link, or "a link to a file or folder this pull request changes, and the review couldn't leave out only the lines with that link. Write the rule in `REVIEW.md` itself." [Troubleshoot Code Review](https://code.claude.com/docs/en/code-review-troubleshooting)
- Symlinked REVIEW.md and very large PRs can cause REVIEW.md not to be applied (check run reports it since v2.1.285). [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
- Silent non-includes: an `@` name that matches no file, or a path with a space, "stays in `REVIEW.md` as plain text, and the check run doesn't report it as a skipped include." [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- Exclusions/Nit caps placed inside an included skill are ignored. [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- REVIEW.md can't change review depth or triggers; those are Owner settings (review level Quick/Standard/Deep, "Review runs" setting). [Customize Code Review](https://code.claude.com/docs/en/code-review-customize); [Code Review](https://code.claude.com/docs/en/code-review)
- Docs drift: the customize and local-review pages still say `/code-review` ignores REVIEW.md, while CHANGELOG v2.1.333+ says it follows it. [Customize Code Review](https://code.claude.com/docs/en/code-review-customize); [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)

### Inferences
- Local `/code-review` limits (binary strings, 2.1.336, undocumented): folder REVIEW.md files are read only for committed changes and range targets; they aren't read for shallow clones, branches with no shared history, or when the changed-file list exceeds 4 MB; include paths are limited to letters, digits, `.`, `_`, `-` and to 200 characters without `..`.

### Gaps
- No official guidance on how REVIEW.md interacts with Claude Approvals policies (`.claude/approvals.yml`) beyond Code Review results counting toward approvals.
