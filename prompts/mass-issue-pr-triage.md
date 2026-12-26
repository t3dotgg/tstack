# Mass issue and PR triage

Scale stale backlog cleanup from the 100 oldest issues and PRs up to a full-repo parallel sweep with a hard quota-reset cutoff. Source: [29:00](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1740s), [30:05](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1805s), [31:07](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1867s), [31:49](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1909s).

## Stage 1: Audit the 100 oldest issues and PRs

```text
Go through the 100 oldest PRs and issues on this repo. Figure out which ones can reasonably be closed because they are no longer needed, already fixed, or too old to matter. Report which ones we can close.
```

## Stage 2: Raise the bar on closing

```text
Close all of those, including the ones you put under "your call". I am confident the remaining items have more we can close. Be more willing to close stale work.
```

## Stage 3: Scale to the oldest 1,000

```text
Do the next 100 and hold a similar bar. Aim to close at least 30% of the oldest 1,000, 100 at a time.
```

Skip batching once you trust the bar:

```text
Skip batching and review all of the oldest 1,000 using parallel workflows and subagents. Be thorough and parallelize heavily.
```

## Stage 4: Full-repo sweep with fleet compute and reset cutoff

```text
Individually review every open issue and PR on this repo. I expect we can close at least a third, probably more. Give each one an independent, thorough review checked against recent git history. Close anything you are even vaguely confident no longer matters: code is cheap now, and we can always remake it later if we want it.

If you hit CPU limits from this parallelism, offload work to other machines in <fleet-hosts> (ask me if you need approval for extra compute) or use cloud sandboxes like boat.dev so test runs do not collide.

If you are still running at <reset-time, e.g. 2:00 AM Pacific>, stop immediately so you do not burn into the next quota window.
```

## Notes

- Also works on Bitbucket, Linear, Jira, or backlog notes in Obsidian.
- Agents default to preserving stale PRs until explicitly told that code is cheap and can be rewritten later.
- Replace `<fleet-hosts>`, `boat.dev`, and `<reset-time>` with your own machines, sandbox provider, and reset cutoff.
