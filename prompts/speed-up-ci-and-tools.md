# Speed up CI and agent tools

Measure where CI time goes, then cut slow CI jobs and slow local tools that stall agent loops. Source: [02:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=166s), [03:42](https://www.youtube.com/watch?v=vndWIXZtD1A&t=222s), [12:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=766s).

## Audit CI duration

```text
Go through the pull requests and releases on this project and measure how long we're spending on CI. Identify the slowest jobs and steps.
```

## Cut slow CI jobs and agent tools

```text
Make our CI faster. Hunt for anything that takes longer than five minutes and shave it down to under five minutes. Also find tools that our agents use that take too long and figure out how to make them shorter.
```

## Notes

- You can point the agent at a fast reference repo's workflows (such as `https://github.com/pingdotgg/t3code`) to borrow job-splitting and parallelization patterns.
- Faster local tools also keep agent turns inside prompt-cache TTL windows.
- Adjust the five-minute target to match the slowest jobs in your repo.
