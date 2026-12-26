# Wire byte reduction

Push an agent to cut network traffic across the app with an explicit numeric target and tagged PR titles for bulk triage. Source: [19:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1154s).

## Prompt

```text
Minimize the total number of bytes sent and received by this application over the wire. Aim for a 50% reduction and open PRs as you go. Prefix every PR title with [NBR] so they are easy to find and bulk-manage.
```

## Notes

- Prefixing PR titles with a short tag (`[NBR]`, or whatever fits your task) lets you batch-review or mass-close speculative runs cleanly.
- If your harness supports swarms, you can ask it to run as a swarm; Theo recommends setting a bold numeric target instead of relying on `/goal` loops.
- Expect a mix of keepers and throwaway PRs from long runs like this.
