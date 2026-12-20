# dstack

Personal agent skills forked from [tstack](https://github.com/t3dotgg/tstack).
They work in Claude Code, Codex, Gemini / Antigravity, and Factory Droid. Some use
[T3 Code](https://github.com/pingdotgg/t3code) features when available and fall
back to native tools otherwise.

## Skills

| Skill | Say | What it does |
|---|---|---|
| `full-send` | "full send" | Takes a change to a merged PR unattended: proves it, opens the PR, babysits it, and merges it. |
| `full-stop` | "full stop" | Takes a change to a merge-ready PR without merging it, and marks it WIP on user pushback. |
| `council` | "council" | Gets independent reviews from three models across three providers in a bounded loop. |
| `sol-loop` | "sol loop" | Reviews a change with a second OpenAI model until both agents agree or reach the round limit. |
| `file-pr` | "file a PR" | Files a concise PR that leads with the problem and verification proof, not an implementation inventory. |
| `takeover` | "take over" | Finishes someone else's PR, branch, or agent thread while preserving contributor credit. |
| `babysit-pr` | "babysit" | Watches a PR through CI and review bots and fixes real findings. |
| `modernize` | "modernize" | Rebases an old PR and assesses whether it should be modernized, reworked, or closed. |
| `catch-up` | "catch up" | Gets you back into an old thread: drops and cleans up obsolete work, or modernizes it and summarizes where it stands. |
| `leaving-pr-comments` | (automatic) | Formats agent-authored GitHub PR and issue comments posted on your behalf. |
| `model-routing` | (automatic) | Selects a T3 Code provider for each delegated model and reports routing failures. |

Some skills call others. Install the ones they need too:

- `full-send` uses `babysit-pr` (and `sol-loop` if Codex review stalls).
- `full-stop` uses `babysit-pr` and shares only the [Dependabot selection](skills/full-send/SKILL.md#dependabot-updates)
  and [stalled Codex review](skills/full-send/SKILL.md#stalled-codex-review)
  rules with `full-send`. It never merges or performs post-merge cleanup.
- [sol-loop](skills/sol-loop/SKILL.md#reviewer) and [council](skills/council/SKILL.md)
  specify the same default OpenAI model.
- `full-send`, `full-stop`, `sol-loop`, and `council` use
  [model-routing](skills/model-routing/SKILL.md) for all delegation,
  including implementation, research, and review.
- `takeover` uses `modernize`, `file-pr`, `babysit-pr`, and `leaving-pr-comments`.
- `file-pr`, `babysit-pr`, `modernize`, and `catch-up` use `leaving-pr-comments`.

## Install and sync

```bash
git clone git@github.com:ddv1982/dstack.git
cd dstack
./install.sh                       # sync all four targets and configure Droid ACP in T3 Code
./install.sh --check               # verify all four targets and Droid setup
./install.sh --skip-droid          # sync only Claude Code, Codex, and Gemini
./install.sh --check --skip-droid  # verify only those three targets
```

`./install.sh` checks Factory Droid and configures its ACP provider if T3 Code
settings exist. Restart T3 Code if the provider changed. Missing prerequisites
or invalid T3 settings stop the install before any skills are copied or removed.
With `--skip-droid`, the installer leaves Factory skills and T3 settings alone.

Factory skills live in `~/.factory/skills/`. If an existing skill there shares
a name with a dstack skill and is absent from the dstack manifest, the installer
stops before making changes. Move or rename that skill before retrying.

The installer replaces active skills with the copies in this repo. It records
a checksum per skill in each harness's `.dstack-manifest`. When a skill is
removed or renamed here, the next install deletes only unchanged copies.
It warns and leaves modified or unverifiable copies in place for manual review,
then stops tracking them. This includes retired skills from older manifests
that recorded only names. Use `--check` to preview drift without making changes.

For a manual install, copy the skills to the desired directories. Use
`./install.sh` for ongoing sync. Move manual Factory copies aside before
switching to the installer.

```bash
cp -R skills/* ~/.claude/skills/          # Claude Code
cp -R skills/* ~/.codex/skills/           # Codex
cp -R skills/* ~/.gemini/config/skills/   # Gemini / Antigravity
cp -R skills/* ~/.factory/skills/         # Factory Droid
```

## Requirements

- An authenticated [GitHub CLI](https://cli.github.com) (`gh`).
- `python3` for Factory Droid setup, automatic pruning, and `babysit-pr`'s
  `pr-wait` script. Without Python, `--skip-droid` still copies skills.
- The default install requires the [Factory Droid](https://factory.ai) CLI
  with your ChatGPT/Codex subscription connected.
- T3 Code is optional. Outside T3 Code, skills use native subagents.

## Using Factory Droid

Start a fresh T3 Code chat with Factory Droid selected and ask for a skill by
name, such as `full-stop`. Droid loads the skill from its personal skills
directory. The chat uses T3 Code's orchestration tools for delegation when
available. In the standalone Droid CLI, use `/skills` to check discovery.
Multi-model workflows require access to the selected models in that session.

### Enable `$` skill mentions and session compression in T3 Code (optional)

Droid advertises skills as bare ACP commands. T3 Code lists those as `/name`
commands, but its `$` picker expects a separate skill entry. To support both
forms, quit T3 Code and run these commands from this checkout:

```bash
./install.sh --droid-bridge
./install.sh --check --droid-bridge
```

Restart T3 Code, open a fresh Factory Droid chat, and type `$cou` to look for
`$council` without submitting it. You can also type `/council` directly.
With **Show skills in slash menu** enabled, T3 may show `/skill:council`
instead of `/council` because it removes duplicate menu entries. The bridge
accepts all three forms, including multiple mentions in one message.

The installer sets the existing Factory provider's **Executable override** to
[scripts/droid-acp](scripts/droid-acp) in this checkout. Only run trusted
versions of the checkout: the bridge handles the provider's
stdio traffic. It forwards T3's arguments to `droid` on `PATH` or
`~/.local/bin/droid`, rather than using T3's managed copy. A normal sync keeps
this choice. Neither bridge switch replaces a different executable override.

The bridge adds `$` aliases only for simple lowercase names advertised by
Droid in the current session with a matching `SKILL.md` under
`~/.factory/skills` or the launch directory's `.factory/skills`. Other
commands stay available as `/name`. It translates mentions to slash tokens
without reading skill bodies. Use backticks or fenced code blocks for literal
mentions, especially when pasting shell commands. Lines starting with a tab or
four spaces stay literal, including indented list items. If a mention arrives
before discovery, the bridge waits up to five seconds without blocking cancellation.
On timeout it returns an error instead of sending an untranslated prompt.
Unadvertised custom commands from `.factory/commands` can still be typed as
`/name`, but the bridge cannot suggest them. Avoid naming a custom command
after a skill: Droid gives the command precedence.

In an idle Factory chat, send `/compress` or T3's `/compact` on its own,
without attachments. Add optional instructions on the same line, for example
`/compress keep the test failures and next steps`. Restart T3 after updating
an already enabled bridge. No reinstall is needed.

The bridge temporarily closes the ACP session, runs Factory's native
[`droid.compact_session`](https://docs.factory.com/droid-exec/stream-jsonrpc-reference#droidcompact_session)
in a separate Droid process and resumes the same session without replaying
history. It leaves commands already advertised by Droid alone. Tested with
Droid 1.38.0. If compression fails or is cancelled, the bridge still tries
to resume the saved session. Cancellation cannot undo an already saved
summary. If resume fails, reopen the thread before continuing.

The installer records its override in `~/.t3/userdata/.dstack-droid-bridge`.
If you move the checkout, quit T3 Code and run `./install.sh --droid-bridge`
from the new location to update the path. To return to the registry executable
instead, run `./install.sh --no-droid-bridge`. Restart T3 Code afterward.
Both switches also perform the normal skill sync unless used with `--check`.

## Delegating models in T3 Code

The parent chat keeps its provider. You can ask for “4 Neon as the reviewer”
in a Factory chat and `full-send` will request Gemini through Antigravity.
The [routing skill](skills/model-routing/SKILL.md) sets these defaults.

| Model | Preferred provider |
|---|---|
| Gemini, including Neon | Antigravity |
| Claude, including Opus and Fable | Claude Agent |
| OpenAI, including Astra and Sol | Factory Droid ACP through `custom:chatgpt/<slug>` |

Explicit provider choices take precedence. Factory built-in models require
an explicit request. The harness can restrict delegation. Skills report any
fallback and keep the selected model.

A quota or access error blocks the affected work. The agent reports the
model, provider, and error and asks before switching routes. A requested
review must complete before merge or handoff as ready.

## Make them yours

Edit these skills here and re-run `./install.sh` so every harness stays in
sync. Put machine- or project-specific preferences in your `CLAUDE.md` or
`AGENTS.md`.

## Deviations from tstack

Everything not listed here matches upstream. Keep this list current so the
next upstream merge is mechanical.

| Skill | What differs from tstack |
|---|---|
| `model-routing` | dstack only. Sets provider preferences by model family and handles failed reviews. |
| `sol-loop` | Pins the OpenAI reviewer at `medium` effort, routes via `model-routing`, adds a `sol-loop` trigger alias, starts a fresh `delegate_task` per round, retries a transient failure once, stops on scope drift, and records verified effort. |
| `council` | Shares the default OpenAI reviewer with `sol-loop`, routes via `model-routing`, uses neutral briefs and read-only delegates, retries a transient failure once, and caps reviews at three rounds by default. |
| `full-send` | Adds a `full-send` trigger alias, uses `model-routing`, bundles Dependabot updates, handles post-merge cleanup, and checks for stalled Codex reviews after 10 minutes. |
| `full-stop` | Adds a `full-stop` trigger alias, uses `model-routing`, leaves bundled Dependabot PRs open, and applies the stalled Codex review rule. |
| `babysit-pr` | Delegated children never watch; non-polling wait on rate limits; still-open threads from earlier commits are addressed; screenshots for UI findings. `pr-wait` records its baseline and saves state more safely. |
| `catch-up` | Unwatches the PR before the summary; explicit `--force-with-lease=<branch>:<observed-sha>`; "teammate or maintainer". |
| `modernize` | Explicit `--force-with-lease=<branch>:<observed-sha>`; never mutate an active dirty branch. |
| `file-pr` | PR-body section order when combining skills; drafts allowed when explicitly asked. |
| `leaving-pr-comments` | Covers issues; verified login via `gh api user`; check raw Markdown. |
| `takeover` | None. |

Also dstack only: `install.sh`, `scripts/droid-acp`, `tests/`, the CI workflow, and the
`agents/openai.yaml` files that upstream does not ship.

## Development

```bash
tests/install.test.sh           # runs install.sh against throwaway HOME directories
python3 tests/droid-acp.test.py # tests the bridge over stdio with a fake Droid
python3 tests/skills.test.py    # checks default models, provider routes, skill links, and PR rules
```

CI runs these tests, `shellcheck`, a frontmatter check, and a `pr-wait` startup
check on pushes to `main` and on pull requests.

## License

[MIT](LICENSE)

[Theo Browne](https://github.com/t3dotgg) created the original
[tstack](https://github.com/t3dotgg/tstack) project.
[Douwe de Vries](https://github.com/ddv1982) maintains and extends this fork.
