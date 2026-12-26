# Batch triage to PRs

Pick specific items from a numbered audit list, revalidate them against recent merges, and fan out one worker thread per confirmed fix. Source: [11:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=674s).

## Prompt

```text
Items to fix: <selected item numbers and brief notes, e.g. 7, 9 (thought we fixed this), 10, 11, 14>

Address every item I listed above and ignore the rest. First confirm each issue is still relevant after recent merges, since a few may already be fixed. For every confirmed issue worth fixing, spin up a separate thread to implement the fix and open a PR.

Have each thread verify its own work and get review from <reviewer-models, e.g. Neon and Astra>. Cap review loops at three rounds. Only report back when the fix is verified, worth shipping, ready to merge, and low risk.

If this machine is tight on compute, run the worker threads on <remote-host> instead.
```

## Notes

- Works as a fast follow-up after an audit produces a numbered list.
- Pairs well with [`council`](../skills/council/SKILL.md) or [`sol-loop`](../skills/sol-loop/SKILL.md) for the review loop and [`full-stop`](../skills/full-stop/SKILL.md) for the merge-ready handoff.
- Replace `<reviewer-models>` and `<remote-host>` with your models and build machine.
