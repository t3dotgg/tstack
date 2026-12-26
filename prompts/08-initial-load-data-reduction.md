# Initial load data reduction

- **Source:** [20:35](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1235s)
- **Category:** Performance & optimization

## Prompt

```text
I'm unhappy with the amount of data that has to be loaded to open a thread or load the app in the default state, especially when on mobile. I'd like to do everything in our power to reduce it significantly. I'm thinking by like 80% or so.
```

## Notes

- Setting an aggressive numeric target (such as 80% smaller or X% faster) pushes the agent to keep searching instead of stopping after the first small win.
- Even when it cannot reach the full target (for example, stopping at 75%), you get concrete, measurable results to review.
- Swap "open a thread or load the app" for your own hot path or payload.
