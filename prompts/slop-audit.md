# Slop audit

Run a wide, subagent-heavy audit for low-value LLM-generated code patterns before deciding what to delete. Source: [37:26](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2246s).

## Prompt

```text
I'm sending you deep on a slop audit. Find code patterns that feel like useless junk an LLM added. Hunt the internet for lots of examples, then search to see what we have. Make this a comprehensive audit. Use plenty of subagents and leave no stone unturned. Use the current model for all the work. Come back with a detailed itinerary of the types of slop, where they exist, how much of it should be deleted, and any potential wins you see alongside it.
```

## Notes

- Review the itinerary before opening deletion PRs so you can verify blast radius per category.
- In Theo's run on T3 Code, this led to a PR deleting 324,000 lines of code without team-visible regressions.
- If your harness supports a high-parallelism mode like Claude Code's `ultracode`, turn it on or ask for it.
