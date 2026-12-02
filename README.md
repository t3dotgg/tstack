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
| `congress` | "congress" | Runs a multi-session assembly with blind caucuses, live atomic floor debate, negative controls, and a fresh-context Supreme Court audit. |
| `sol-loop` | "sol loop" | Reviews a change with GPT Sol in a loop until both agents agree. |
| `sol-swarm` | "sol swarm" | Fans out multi-subsystem work across parallel high-reasoning Sol workers and closes with a read-only post-integration review. |
| `coding-discipline` | (automatic) | Enforces sibling sweeps, root-cause fixes, lifecycle safety, strict post-edit verification, and evidence-backed handoffs. |
| `systemic-audit` | "systemic audit" | Runs a bounded, read-only 4-pass repo audit for P0/P1 I/O storms, concurrency stalls, UI bugs, and data-loss defects. |
| `file-pr` | "file a PR" | Files a short PR that leads with the problem, not an inventory of changes. |
| `takeover` | "take over" | Finishes someone else's PR, branch, or agent thread, and keeps their credit. |
| `babysit-pr` | "babysit" | Watches a PR through CI and review bots, and fixes the real findings. |
| `modernize` | "modernize" | Rebases an old PR and decides if it should still exist. |
| `leaving-pr-comments` | (automatic) | Formats comments that an agent posts on your behalf. |

Some skills call others. Install the ones they need too:

- `full-send` uses `sol-loop`, `file-pr`, and `babysit-pr`.
- `full-stop` uses `full-send`.
- `takeover` uses `modernize`, `file-pr`, `babysit-pr`, and `leaving-pr-comments`.
- `file-pr`, `babysit-pr`, and `modernize` use `leaving-pr-comments`.
- `sol-swarm` pairs well with `coding-discipline`, `systemic-audit`, and `sol-loop`.
- `congress` works standalone and complements `council` (for deeper open-ended specs, investigations, or high-stakes audits) and `sol-swarm` (for implementing verified designs).

## Install

```bash
git clone https://github.com/t3dotgg/tstack
cp -R tstack/skills/* ~/.claude/skills/   # Claude Code
cp -R tstack/skills/* ~/.codex/skills/    # Codex
```

## Requirements

- An authenticated [GitHub CLI](https://cli.github.com) (`gh`).
- `python3` for `babysit-pr`'s `pr-wait` script and `congress`'s `floor_cli.py` script.
- `council`, `congress`, `sol-loop`, and `sol-swarm` benefit from subagents on
  other providers' models. T3 Code does this with `delegate_task`. Otherwise
  you need a harness that can run those models (`congress` also falls back
  cleanly to distinct caucuses on a single exposed model).

## Make them yours

These are starting points. Edit them. Put personal settings, like which models
sit on your council, in your `CLAUDE.md` or `AGENTS.md`, so you can update the
skills without losing them.

## License

[MIT](LICENSE)
