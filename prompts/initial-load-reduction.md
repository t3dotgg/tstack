# Initial load reduction

Set an aggressive reduction target on startup or hot-path data loading so the agent keeps digging past the first small win. Source: [20:35](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1235s).

## Prompt

```text
I'm unhappy with the amount of data that has to be loaded to open a thread or load the app in the default state, especially on mobile. Do everything in your power to reduce it significantly. Aim for an 80% reduction.
```

## Notes

- A hard numeric target keeps the agent exploring instead of stopping early; even falling short at 75% yields measurable results.
- Swap "open a thread or load the app" for the hot path or payload you care about.
