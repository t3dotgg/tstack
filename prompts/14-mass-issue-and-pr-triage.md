# Mass issue and PR triage

- **Source:** [29:00](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1740s), [30:05](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1805s), [31:07](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1867s), [31:18](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1878s), [31:49](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1909s)
- **Category:** Orchestration & triage

## Stage 1: Audit the 100 oldest PRs and issues

```text
I want you to go through the 100 oldest PRs and issues on this repo. Figure out which ones can be reasonably closed, whether it's because the issue is something that isn't needed nowadays, or we fixed it already, or it's just too old to matter. Find them and let me know which we can close.
```

## Stage 2: Raise aggressiveness on closing

```text
Close all those issues, including the ones that you put under the "your call" section. I'm confident the other 85 have more we can close. Be a bit more willing to close shit.
```

## Stage 3: Scale to the oldest 1,000 in parallel

```text
Do the next 100 and hold a similar bar. I want to close at least 30% of the oldest 1,000, 100 at a time.
```

## Follow-up: Remove batching

```text
Fuck it. I have a ton of usage to burn. Do all of the first 1,000 with a shitload of workflows and subagents. Be thorough and parallelize heavily.
```

## Stage 4: Full-repo sweep with fleet compute, cloud sandboxes, and reset cutoff

```text
I still have a shitload of usage to burn. I know we were going in chunks of 1,000. Fuck it. I want you to individually review every single issue and PR. I am confident that we can close at least a third, probably more. Make sure every single one of them gets an independent, thorough review and is checked against the history. We can close pretty much anything if you're even vaguely confident it doesn't matter because remember code is cheap now. We can close shit whenever we feel like and just remake it later if we want to.

If you find yourself limited on CPU for all of the parallelism I'm requesting, you can use the other machines in the fleet to parallelize more. Ping me as the user with some type of request if you need me to approve any request for additional compute across the fleet. You can also take advantage of things like boat.dev to run tests without trampling all over each other.

If you're still going on [reset date and time, e.g. December 24th at 2:00 AM Pacific], stop immediately because that's when my reset hits and I don't want to waste my tokens later.
```

## Notes

- Works on GitHub, Bitbucket, Linear, Jira, or Obsidian to-do lists.
- Agents tend to hesitate before closing stale PRs until explicitly told that code is cheap and can be remade later.
- In Theo's run, Stage 3 reviewed 900 PRs individually (one agent per PR) and closed 385 of the oldest 1,000.
- Replace `boat.dev` and the reset timestamp with your own sandbox provider and quota reset cutoff.
