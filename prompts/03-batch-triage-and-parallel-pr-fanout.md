# Batch triage and parallel PR fan-out

- **Source:** [11:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=674s)
- **Category:** Orchestration & triage

## Prompt

```text
[List the item numbers you want fixed from the prior audit, e.g.: 7, 9 (thought we fixed this), 10, 11, 14]

Make sure all of the numbers I listed above are addressed. I couldn't give less of a shit about the others. Make sure that these issues are still relevant after all the other code that has merged recently. I suspect a handful of these aren't anymore. Once you have confirmed all of these are problems and are worth fixing, spin up new threads for each individual one and get a PR filed.

Once these threads are done creating their implementations, make sure they verify their work and that they also have Neon and Astra take a look as well. They shouldn't do more than three loops of reviews with Neon and Astra, and they should come back to you when they have confirmed that the bug is fixed, that it is worth shipping, the PR is ready to go, and the risk to merging is low.

Ideally, you wouldn't spin these threads up on this machine. I think you can get all of this work done on GM-big if you need more compute, which you will.
```

## Notes

- Used as a follow-up to a numbered audit list so you can pick only the items worth fixing and skip the rest.
- Replace `Neon and Astra` with your cross-model reviewer names and `GM-big` with your remote build or agent host.
- Capping review loops at three prevents threads from bouncing back and forth indefinitely.
