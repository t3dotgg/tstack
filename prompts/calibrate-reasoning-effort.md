# Calibrate reasoning effort

Use past high-effort tasks as evals to learn where low and medium reasoning match output quality for fewer tokens. Source: [36:16](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2176s).

## Prompt

```text
I have a habit of using high, xhigh, and max reasoning for too much of my day-to-day work with Claude Code, even though low and medium are more efficient and often produce the same quality. Go through my history of tasks where I requested high, xhigh, or max, turn at least 10 of them into evals, and test where low and medium could have completed the work without a meaningful drop in quality. Summarize the patterns to help me build a better barometer for when to drop to a lower reasoning level.
```

## Notes

- Uses temporary extra quota to spot where you are overpaying for reasoning effort once normal limits return.
- Swap `Claude Code` and the effort tier names (`low`, `medium`, `high`, `xhigh`, `max`) to match your harness.
