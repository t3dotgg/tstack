# Audit history for friction

Review recent agent sessions for wasted turns, silly blockers, and slow runs you can fix in the repo or tooling. Source: [33:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2026s).

## Prompt

```text
Go through my entire agent session history on this machine over the last 30 days. Find places where runs were inefficient or blocked for silly reasons. Go deep: find where agents took longer than expected to finish work and list those cases so we can walk through them one by one and improve working with agents in this codebase.
```

## Notes

- Works out of the box with default 30-day retention; widen the timeframe once you run [`extend-history-retention.md`](extend-history-retention.md).
- Treat the output as a concrete checklist to fix one workflow gap at a time.
