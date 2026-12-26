# Prune useless unit tests

Find and remove low-signal unit tests that slow CI and add maintenance drag without catching real bugs. Source: [38:04](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2284s).

## Prompt

```text
Hunt through the codebase and find unit tests that have never prevented a regression and delete them.
```

## Notes

- Pairs with `tstack`'s rule in [`full-send`](../skills/full-send/SKILL.md) to keep throwaway repro tests out of permanent CI.
- Add "Report the candidates before deleting" if you want to approve cuts before modifying the suite.
