# Fleet history evals and context trimming

- **Source:** [34:23](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2063s), [35:58](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2158s)
- **Category:** History & evals

## Prompt

```text
I want you to go through my entire history across the fleet. Take all the failure cases you see popping up regularly and help me turn them into an eval we can use to improve the quality of the tooling inside of this project. Ideally, we should be able to recreate the specific failure points our agents ran into with everything from the skills to the tools to the system prompt to the CLAUDE.md and AGENTS.md all included in a simple to edit and modify test environment. Once you have stripped these use cases out and turned them into an eval, confirm that they still fail the way they did in my real world usage. Once you have succeeded in this, I want to make them better. We should start iterating on those system prompts, on the skills, on the tools to take a bad score in our own eval up to be as high as possible. Make sure you actually use Claude Code directly in this eval because I want to take advantage of my subsidized tokens through my subscription. It resets in four hours, so do as much of this as you can until then and parallelize heavily.
```

## Follow-up: Trim context after hitting a perfect score

```text
Okay, now that we have a perfect score, trim down the context to be as little as possible without compromising on our perfect score.
```

## Notes

- Spends surplus tokens now to lower future failure rates and prompt overhead.
- Theo recommends committing the resulting eval suite to the repository so you can catch regressions later.
- Replace `Claude Code` and `four hours` with your harness name and actual quota reset window.
