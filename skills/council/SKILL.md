---
name: council
description: Trigger this if the user says 'council'.
---

# Council

Before auditing, address outstanding PR comments, fix known issues, and run
checks (skip fixes to code being replaced).

Run three read-only delegates in parallel (one strong model from each of three
different providers at `high` reasoning effort unless the user asks for another
effort):

- If the user names council members, use those.
- The default OpenAI model is `gpt-6.1-sol`. Never select a different version
  or a latest-model alias unless asked.
- For the other two members, default to the latest flagship model from each
  provider (for example, Claude Opus and Gemini's flagship model).

Before selecting providers, follow [model-routing](../model-routing/SKILL.md).

In T3 Code, start a fresh `delegate_task` for each reviewer each round.
Elsewhere, use native subagents. If you cannot reach three providers or a
selected member is unavailable, report the blocker without substituting models.

Brief each delegate neutrally — state the goal, diff, and checks without
priming them with your own conclusions or asking them to confirm your approach.
Instruct them not to edit files, commit, push, comment on PRs, watch PRs, or
start subagents.

For code reviews or `council N`, ask each delegate for a score out of 10. Tell
them to flag low-value or redundant tests and not deduct points for missing
permanent tests on narrow fixes or UI polish when proof is provided.

## Running rounds

- Verify each delegate's findings against the code as results arrive, but do
  not edit files until all delegates finish the round.
- Follow the shared failure rules. Retry only transient failures once after
  confirming the prior attempt stopped. Report a failed retry as a blocker.
  Never count a missing result as approval.
- Fix real bugs and run fresh rounds until every delegate hits `N/10` (or is
  satisfied, or only nits remain). Default cap: 3 rounds unless the user asks
  for more. If a disagreement persists or the cap is reached, summarize both
  sides concisely and let the user decide.
- Fight scope creep: never add tests or helpers just to chase nits or higher
  scores. If the PR size starts to grow meaningfully from review changes, stop
  immediately and check with the user.
- Once findings are settled and no reviewer is still running (an expired wait
  does not mean stopped), run [clean-up](../clean-up/SKILL.md) on the
  reviewers' scratch files. Keep them while the user decides on unresolved
  disputes.

## Reporting

Report all results in the thread. If a PR is open, edit the PR description (do
not post a comment) to place this table before the final attribution line:

```markdown
## Council review

Rounds: 2

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Claude Opus | 7/10 | 9/10 |
| <OpenAI model used> | 8/10 | 10/10 |
| Gemini | 7/10 | 9/10 |
```

Write `no score` if a delegate omits one; never invent a score.
