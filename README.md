# dstack

Personal agent skills forked from [tstack](https://github.com/t3dotgg/tstack).
They work in Claude Code, Codex, and Gemini / Antigravity. Some use
[T3 Code](https://github.com/pingdotgg/t3code) features when available and fall
back to native tools otherwise.

## Skills

| Skill | Say | What it does |
|---|---|---|
| `full-send` | "full send" | Takes a change to a merged PR unattended: proves it, opens the PR, babysits it, and merges it. |
| `full-stop` | "full stop" | Takes a change to a merge-ready PR without merging it, and marks it WIP on user pushback. |
| `council` | "council" | Gets review from three models across three providers (routing OpenAI GPT Sol 6.1 via Factory Droid) in a bounded loop. |
| `sol-loop` | "sol loop" | Reviews a change with GPT Sol 6.1 via Factory Droid in a bounded loop until both agents agree. |
| `file-pr` | "file a PR" | Files a concise PR that leads with the problem and verification proof, not an implementation inventory. |
| `takeover` | "take over" | Finishes someone else's PR, branch, or agent thread while preserving contributor credit. |
| `babysit-pr` | "babysit" | Watches a PR through CI and review bots and fixes real findings. |
| `modernize` | "modernize" | Rebases an old PR and assesses whether it should be modernized, reworked, or closed. |
| `catch-up` | "catch up" | Gets you back into an old thread: drops and cleans up obsolete work, or modernizes it and summarizes where it stands. |
| `leaving-pr-comments` | (automatic) | Formats agent-authored GitHub PR and issue comments posted on your behalf. |
| `openai-droid` | (automatic) | Routes OpenAI (`gpt-*`) model calls through Factory Droid (`custom:chatgpt/*`), with normal T3 Code / harness fallback. |

Some skills call others. Install the ones they need too:

- `full-send` uses `babysit-pr` (and `sol-loop` if Codex review stalls).
- `full-stop` uses `babysit-pr` (and `full-send`'s Dependabot and stalled Codex rules).
- `sol-loop` and `council` use `openai-droid`.
- `takeover` uses `modernize`, `file-pr`, `babysit-pr`, and `leaving-pr-comments`.
- `file-pr`, `babysit-pr`, `modernize`, and `catch-up` use `leaving-pr-comments`.

## Install and sync

```bash
git clone git@github.com:ddv1982/dstack.git
cd dstack
./install.sh               # syncs all skills + configures Factory Droid ACP in T3 Code
./install.sh --check       # verifies installed skills and Factory Droid ACP config
./install.sh --skip-droid  # syncs skills only (skips Factory Droid ACP setup)
```

Or copy manually:

```bash
cp -R skills/* ~/.claude/skills/          # Claude Code
cp -R skills/* ~/.codex/skills/           # Codex
cp -R skills/* ~/.gemini/config/skills/   # Gemini / Antigravity
```

## Requirements

- An authenticated [GitHub CLI](https://cli.github.com) (`gh`).
- `python3` for `babysit-pr`'s `pr-wait` script.
- `council` and `sol-loop` prefer Factory Droid for OpenAI review models
  (`custom:chatgpt/*` via `acpRegistry_factory-droid` in T3 Code, or
  `droid exec` elsewhere) and fall back to normal T3 Code / harness resolution
  if Droid is unavailable.

## Make them yours

Edit these skills here and re-run `./install.sh` so every harness stays in
sync. Put machine- or project-specific preferences in your `CLAUDE.md` or
`AGENTS.md`.

## License

[MIT](LICENSE)
