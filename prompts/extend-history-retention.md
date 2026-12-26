# Extend history retention

Keep local coding-agent session logs around long enough to audit bottlenecks, spend, and recurring failures later. Source: [24:49](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1489s).

## Prompt

```text
Go through all the agent configs across my machines for Claude Code, Codex, and any other coding agents I use. Update them so they all preserve session history for at least 6 months.
```

## Notes

- Claude Code and Codex trim local history to 30 days by default.
- Run this first (or set retention to indefinite) so the history-audit and eval prompts in this folder have enough signal to work with.
