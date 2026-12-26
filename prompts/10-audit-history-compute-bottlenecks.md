# Audit history for compute bottlenecks

- **Source:** [24:11](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1451s)
- **Category:** History & evals

## Prompt

```text
Audit my history and find places where we were bottlenecked by compute. How can we use less compute? How can I give you more compute to do more work?
```

## Notes

- Works best after extending local session history retention (see [12-configure-extended-history-retention.md](12-configure-extended-history-retention.md)).
- Focuses on local CPU, RAM, and test-runner contention rather than model inference GPUs.
