# Deep slop audit

- **Source:** [37:26](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2246s)
- **Category:** Codebase cleanup

## Prompt

```text
I'm sending you deep on a slop audit. Find code patterns that feel like useless junk an LLM added. Hunt the internet for lots of examples, then search to see what we have. I want you to make this a comprehensive audit. Use tons of subagents, ultracode style. Leave no stone unturned. Use current model for all the work. Come back with a detailed itinerary of the types of slop, where they exist, and how much of it should be deleted, as well as any potential wins you see alongside it.
```

## Notes

- Theo reports this audit led to a PR deleting 324,000 lines of code that landed without anyone on the team noticing a regression.
- Ask for the audit report first before deleting anything if you want to review categories and blast radius before opening cleanup PRs.
- Adjust `ultracode style` if your harness uses different terminology for high-parallelism exploration.
