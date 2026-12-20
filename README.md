# dstack

11 skills for Claude Code, Codex, Gemini / Antigravity, and Factory Droid.
Use them to review changes, take over work, and ship PRs. [T3 Code](https://github.com/pingdotgg/t3code)
is optional.

## Install and sync

The default install needs Python 3 and [Factory Droid](https://factory.ai)
connected to your ChatGPT/Codex subscription. For GitHub workflows, sign in
with the [GitHub CLI](https://cli.github.com).

```bash
git clone git@github.com:ddv1982/dstack.git
cd dstack
./install.sh          # sync all four targets
./install.sh --check  # check for drift without making changes
```

**Without Droid:** add `--skip-droid` to either installer command to leave
Factory skills and T3 settings untouched. Otherwise, the installer configures
Droid ACP if T3 settings exist. Restart T3 if the provider changes.

Edit skills in this checkout and rerun `./install.sh`. It replaces active
copies, so keep local preferences in `CLAUDE.md` or `AGENTS.md`.

<details>
<summary>Manual install and cleanup rules</summary>

Install the full set because skills call each other. For a manual install,
copy `skills/*` into the directories you use:

```bash
cp -R skills/* ~/.claude/skills/
cp -R skills/* ~/.codex/skills/
cp -R skills/* ~/.gemini/config/skills/
cp -R skills/* ~/.factory/skills/
```

Move conflicting personal or manual Factory skills aside before running the
installer. It refuses to overwrite untracked Factory skills. For retired
skills, it removes only copies that still match their `.dstack-manifest`
checksum. Modified or unverifiable copies stay in place. Without Python,
`--skip-droid` can copy skills but cannot prune them.

</details>

## Skills

| Say in chat | What happens |
|---|---|
| [full send](skills/full-send/SKILL.md) | Verify the change, open a PR, monitor it, and **merge**. |
| [full stop](skills/full-stop/SKILL.md) | Prepare a merge-ready PR and **leave it open**. |
| [council](skills/council/SKILL.md) | Get independent reviews from three providers. |
| [sol loop](skills/sol-loop/SKILL.md) | Iterate with a second OpenAI reviewer. |
| [file a PR](skills/file-pr/SKILL.md) | Open a concise PR with verification notes. |
| [take over](skills/takeover/SKILL.md) | Finish a PR, branch, or thread while preserving credit. |
| [babysit a PR](skills/babysit-pr/SKILL.md) | Monitor CI and reviews, then fix real issues. |
| [modernize](skills/modernize/SKILL.md) | Rebase an old PR and reassess it. |
| [catch up](skills/catch-up/SKILL.md) | Resume an old thread or clean up obsolete work. |

[GitHub comment formatting](skills/leaving-pr-comments/SKILL.md) and
[model routing](skills/model-routing/SKILL.md) apply automatically.

## Factory Droid in T3 Code

In a new Factory chat, try `/council`. In the standalone CLI, use `/skills`
to check discovery.

For `$` and `/` autocomplete, **quit T3 Code** and run these commands from a trusted checkout:

```bash
./install.sh --droid-bridge
./install.sh --check --droid-bridge
```

Restart T3 and open a Factory chat.

- **Skills:** type `$cou` to find `$council`. `/council` and `/skill:council`
  also work. Use backticks for literal mentions.
- **Slash commands:** type `/` to find native commands, custom commands,
  and terminal shortcuts. Suggestions labeled **Droid CLI only** belong in
  the standalone CLI. `/compress` is an alias for `/compact` there, not a way
  to compress a T3 chat. Droid still handles automatic compression.
- **Disable:** quit T3, run `./install.sh --no-droid-bridge`, then restart T3.

<details>
<summary>Bridge behavior and troubleshooting</summary>

The [bridge](scripts/droid-acp) handles provider traffic and runs `droid`
from `PATH` or `~/.local/bin/droid` instead of T3's managed copy. Enabling or
disabling it also syncs skills and respects other executable overrides. Normal sync
keeps your choice. Restart T3 after updates. If you move the checkout,
quit T3 and rerun `./install.sh --droid-bridge` from the new location.

Only advertised lowercase skill names with a matching `SKILL.md` in
`~/.factory/skills` or the session's `.factory/skills` get `$`
aliases. Use standalone mentions. On discovery timeout, retry or type
`/name`.

Native ACP entries win. The bridge also lists nested Markdown and shebang
files in `.factory/commands` under your home, session directory and Git root.
Discovery never runs scripts. Project commands override personal ones.
The remaining suggestions come from Droid 1.38.0's interactive menu, which
may differ from your version. T3 reserves `/compact`, so a custom file
cannot enable it. CLI-only requests reaching the bridge return a hint
instead of going to the model.

</details>

## Model routing

The parent chat keeps its provider. In T3, delegates default to Gemini via
Antigravity, Claude via Claude Agent, and OpenAI via Factory Droid ACP
(`custom:chatgpt/<slug>`). Explicit choices win. Outside T3, delegation
uses native tools. A failed or missing requested review blocks merge.

## Development

```bash
tests/install.test.sh
python3 tests/droid-acp.test.py
python3 tests/skills.test.py
```

<details>
<summary>Differences from upstream tstack</summary>

- dstack adds model routing, the installer, Droid bridge, tests, CI, and
  `agents/openai.yaml` files.
- `council` and `sol-loop` share a default OpenAI reviewer and retry transient
  failures once. Council uses read-only reviewers for up to three rounds by
  default. Sol starts fresh each round at medium effort and stops on scope drift.
- `full-send` and `full-stop` add hyphenated triggers and share
  [Dependabot](skills/full-send/SKILL.md#dependabot-updates) and
  [stalled review](skills/full-send/SKILL.md#stalled-codex-review) rules.
  Only `full-send` merges and cleans up bundled updates.
- `babysit-pr` keeps monitoring in the parent thread, handles rate limits
  and older reviews, and saves `pr-wait` state. `catch-up` and `modernize`
  use explicit force-push leases.
- `file-pr` specifies section order and allows requested drafts.
  `leaving-pr-comments` covers issues and verifies identity and Markdown.

</details>

[MIT](LICENSE) · Forked from [Theo Browne's tstack](https://github.com/t3dotgg/tstack)
and maintained by [Douwe de Vries](https://github.com/ddv1982).
