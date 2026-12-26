# Wire byte reduction swarm

- **Source:** [19:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1154s)
- **Category:** Performance & optimization

## Prompt

```text
Use a swarm to minimize the total number of bytes sent and received by my application over the wire. Aim for a 50% reduction and make PRs as you go. Label all these PRs in the title as NBR (Neon Byte Reduction).
```

## Notes

- Ran for about three hours and opened a mix of useful and throwaway PRs; Theo merged several of them.
- Adding a short title prefix like `NBR` makes it easy to filter, review, or close all generated PRs as a batch.
- Theo notes he only wrote `swarm` to test Antigravity's swarm feature and advises against relying on `/goal` loops for long runs.
