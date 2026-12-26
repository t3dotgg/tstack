# Audit history for bottlenecks

Inspect past sessions for compute starvation and slow tool calls that stall parallel agent runs. Source: [24:11](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1451s), [24:20](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1460s).

## Compute bottlenecks

```text
Audit my history and find places where we were bottlenecked by compute. How can we use less compute? How can I give you more compute to do more work?
```

## Slow tool calls

```text
Audit my history and find places where tool calls were slow. How much time is spent waiting on things? What can we speed up by 10x?
```

## Notes

- Targets local CPU/RAM contention and slow test, build, or lint calls rather than model inference speed.
- Works best after running [`extend-history-retention.md`](extend-history-retention.md) so the audit covers more than 30 days.
