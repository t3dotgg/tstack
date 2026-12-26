# Thanos snap useless unit tests

- **Source:** [38:04](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2284s)
- **Category:** Codebase cleanup

## Prompt

```text
Hunt through the codebase and find unit tests that have never prevented a regression and delete them.
```

## Notes

- Targets low-signal tests that slow CI and add maintenance drag without catching real bugs.
- You can narrow this to an audit-first variant if you want to approve deletions before tests are removed.
