# dstack

12 skills for Claude Code, Codex, Gemini / Antigravity, and Factory Droid.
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
| [clean up](skills/clean-up/SKILL.md) | Reclaim disk space by removing temporary task files safely. |

[GitHub comment formatting](skills/leaving-pr-comments/SKILL.md) and
[model routing](skills/model-routing/SKILL.md) apply automatically.

## Factory Droid in T3 Code

Droid lists its skills as slash commands itself, so in a new Factory chat
`/council` works with nothing extra. In the standalone CLI, use `/skills` to
check discovery.

Droid also runs your custom commands from `.factory/commands` over ACP, but
does not list them. To see them and `/compress` in T3's `/` autocomplete, **quit T3 Code**
and run these commands from a trusted checkout:

```bash
./install.sh --droid-bridge
./install.sh --check --droid-bridge
```

Restart T3 and open a Factory chat. To disable, quit T3, run
`./install.sh --no-droid-bridge`, then restart T3.

<details>
<summary>Bridge behavior and troubleshooting</summary>

The [bridge](scripts/droid-acp) sits between T3 and `droid`, which it runs
from `PATH` or `~/.local/bin/droid` instead of T3's managed copy. It only
adds entries to Droid's command list. Prompts and all other traffic pass
through unchanged. Enabling or disabling it also syncs skills and respects
other executable overrides. Normal sync keeps your choice. Restart T3 after
updates. If you move the checkout, quit T3 and rerun
`./install.sh --droid-bridge` from the new location.

The bridge lists nested Markdown and shebang files in `.factory/commands`
under your home, session directory and Git root. Discovery never runs
scripts. Droid's own entries win, and project commands override personal
ones. Only Droid itself can advertise `/compact`: T3 otherwise mistakes a
normal reply for successful compression.

The bridge also lists `/compress`. Droid's other terminal-only commands,
such as `/context` and `/model`, are not listed: Droid 1.38.0 treats them as
chat text over ACP. T3's `$` picker is not supported for Droid skills. Type
`/name`.

</details>

## Model routing

The parent chat keeps its provider. In T3, delegates default to Gemini via
Antigravity, Claude via Claude Agent, and OpenAI via Factory Droid ACP
(`custom:chatgpt/<slug>`). Explicit choices win. Outside T3, delegation
uses native tools. If Factory reports the ChatGPT model as out of usage,
the delegate reruns once on T3's Codex provider with the same model. A
failed or missing requested review blocks merge.

## Development

```bash
tests/install.test.sh
python3 tests/droid-acp.test.py
python3 tests/skills.test.py
```

<details>
<summary>Differences from upstream tstack</summary>

- dstack adds clean-up, model routing, the installer, Droid bridge, tests, CI, and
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
