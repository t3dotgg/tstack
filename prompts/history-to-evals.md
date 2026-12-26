# History to evals

Turn recurring failures from your agent logs into a reproducible eval suite, iterate until the score climbs, then shrink the context without losing accuracy. Source: [34:23](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2063s), [35:58](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2158s).

## Prompt

```text
Go through my entire agent history across my machines. Take the failure cases that keep showing up and turn them into an eval suite we can use to improve the agent tooling in this project. Recreate the exact failure points with the skills, tools, system prompt, CLAUDE.md, and AGENTS.md inside an easy-to-edit test harness. Once the eval is built, confirm the cases still fail the same way they did in real usage. Then iterate on the system prompts, skills, and tools to push the score as high as possible. Run the eval through Claude Code directly so it uses my subscription quota. My window resets in <reset-window>, so parallelize heavily and push as far as you can until then.
```

## Follow-up: Trim context after hitting a perfect score

```text
Now that we have a perfect score, trim the context down to be as small as possible without losing that perfect score.
```

## Notes

- Spends surplus tokens now to cut failure rates and context size on every future run.
- Commit the resulting eval suite to the repo so you can catch regressions later.
- Replace `<reset-window>` (and `Claude Code` if needed) to match your quota window and harness.
