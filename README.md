# tstack

The agent skills I use every day, cleaned up so anyone can use them. They work
in Claude Code and Codex. Some use [T3 Code](https://github.com/pingdotgg/t3code)
features when they are available and fall back to native tools when they are
not.

## Skills

| Skill | Say | What it does |
|---|---|---|
| `full-send` | "full send" | Takes a change to a merged PR with nobody watching: proves it, reviews it, files it, babysits it, merges it. |
| `full-stop` | "full stop" | Same as `full-send`, but stops when the PR is ready for you to merge. |
| `council` | "council" | Gets review from three models from different providers, and loops until they agree. |
| `sol-loop` | "sol loop" | Reviews a change with GPT Sol in a loop until both agents agree. |
| `file-pr` | "file a PR" | Files a short PR that leads with the problem, not an inventory of changes. |
| `hill-climb` | "hill-climb this skill" | Tests a skill with fresh agents on a real task, scores each try against the best so far, and improves the skill; you approve any raise to the bar. |
| `takeover` | "take over" | Finishes someone else's PR, branch, or agent thread, and keeps their credit. |
| `babysit-pr` | "babysit" | Watches a PR through CI and review bots, fixes the real findings, merges it, and settles the thread. |
| `modernize` | "modernize" | Rebases an old PR and decides if it should still exist. |
| `leaving-pr-comments` | (automatic) | Formats comments that an agent posts on your behalf. |

Some skills call others. Install the ones they need too:

- `full-send` uses `sol-loop` (with a reviewer from another family, such as a
  `council` member, when the author is a GPT model), `file-pr`, and
  `babysit-pr`, and [b-stack](https://github.com/mipmap-ai/b-stack)'s
  `answer-key`, `test-integrity`, `checkpoints` (with `fingerprint`), and
  `correction-loop`.
- `full-stop` uses `full-send`.
- `takeover` uses `modernize`, `file-pr`, `babysit-pr`, and `leaving-pr-comments`.
- `file-pr`, `babysit-pr`, and `modernize` use `leaving-pr-comments`.
- `hill-climb` can use `council` for its judges.

## Install

Clone `tstack` alongside [b-stack](https://github.com/mipmap-ai/b-stack) and
symlink every skill folder into `~/.claude/skills` and `~/.codex/skills` so
`git pull` keeps them up to date:

```bash
git clone https://github.com/BrettHamlin/tstack
git clone https://github.com/mipmap-ai/b-stack
(cd tstack && bun install --frozen-lockfile)

mkdir -p ~/.claude/skills ~/.codex/skills
for skill_md in "$PWD"/tstack/skills/*/SKILL.md "$PWD"/b-stack/skills/*/SKILL.md; do
  skill_dir="$(dirname "$skill_md")"
  ln -sfn "$skill_dir" ~/.claude/skills/
  ln -sfn "$skill_dir" ~/.codex/skills/
done
```

## Requirements

- An authenticated [GitHub CLI](https://cli.github.com) (`gh`).
- `python3` (3.11+) for `babysit-pr`'s `pr-wait` script, `full-send`'s merge
  gate (`skills/full-send/scripts/gate`), and `b-stack`'s skill scripts.
- [Bun](https://bun.sh) (1.4+) for `full-send`'s driver
  (`skills/full-send/scripts/fullsend`), typechecking, and driver tests.
- For `full-send`: [b-stack](https://github.com/mipmap-ai/b-stack)'s
  `test-integrity` and `answer-key` skills in the same skills folder as
  `full-send` (or in `~/.claude`, `~/.codex` or `~/.agents` skills), or
  `TSTACK_TEST_INTEGRITY_SCAN` and `TSTACK_ANSWER_KEY_TOOL` set to `scan.py`
  and `keytool.py`. In a repo that tracks a `checkpoints.json`, the merge gate
  also needs b-stack's `checkpoints` skill in the same places, or
  `TSTACK_CHECKPOINTS_AUDIT` set to its `audit.py`.
  A contract can list `sweep_paths` (repo-root paths; a trailing `/` covers a
  folder) so the gate asks for a sweep only when a PR changes the contract or
  one of those paths. Without the key, every PR needs the sweep. The
  `full-send` skill's sweep step has the details.
  Install b-stack's `fingerprint` skill side by side with `checkpoints`:
  `audit.py` loads `../fingerprint/fingerprint.py`.
- `full-send`, `council`, and `sol-loop` need subagents on other providers'
  models. T3 Code does this over MCP (`delegate_task` / thread orchestration).
  Otherwise you need a harness that can run those models.

## Tests

```bash
python3 -m unittest discover -s tests
python3 skills/full-send/selftest.py
bun run typecheck
bun test skills/full-send/driver/
./skills/full-send/scripts/replay-canary
```

CI runs all five.

## Make them yours

These are starting points. Edit them. Put personal settings, like which models
sit on your council, in your `CLAUDE.md` or `AGENTS.md`, so you can update the
skills without losing them.

## License

[MIT](LICENSE)
