# Audit 30-day history for inefficiencies

- **Source:** [33:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2026s)
- **Category:** History & evals

## Prompt

```text
I want you to go through my entire history using agents on this machine over the last 30 days. Specifically, I want you to find places where things were inefficient or blocked for arguably silly reasons. Really go deep here. Find the places where agents took longer than you would expect to complete work and highlight those cases so that we can go through them step by step and try to make working with agents in this codebase better.
```

## Notes

- Produces a prioritized list of workflow friction points to review and fix one by one.
- Uses the default 30-day history window, so it works even before increasing retention (see [12-configure-extended-history-retention.md](12-configure-extended-history-retention.md)).
