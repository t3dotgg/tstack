# Audit history for slow tool calls

- **Source:** [24:20](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1460s)
- **Category:** History & evals

## Prompt

```text
Audit my history and find places where tool calls were slow. How much time is spent waiting on things? What things can we speed up by 10x?
```

## Notes

- Surfaces slow test suites, builds, linters, and scripts that stall agent loops.
- Pair the findings with targeted speedup tasks to reduce wall-clock wait time and token waste on future runs.
