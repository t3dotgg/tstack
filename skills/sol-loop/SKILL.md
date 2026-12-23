---
name: sol-loop
description: Use when the user says "sol loop" or "sol-loop".
---

# sol-loop

Have a second model review your code in a loop before (or after) opening a PR.

Make the smallest possible changes to satisfy the reviewer. Push back on scope
creep. If the PR size starts to grow meaningfully from review changes, stop
immediately.

## Reviewer

The default OpenAI model is `gpt-6.1-sol` at `medium` reasoning effort.
Honor an explicit OpenAI model or effort override. If the user asks to match the
thread's OpenAI model, use its `inheritedModel`. Never select a different
version or a latest-model alias unless asked.

Before selecting providers, follow [model-routing](../model-routing/SKILL.md).

In T3 Code, start a fresh `delegate_task` (`role: "review"`, `mode: "wait"`)
with a new `clientRequestId` per attempt — never `t3_thread_send`,
`create_threads`, or `t3_thread_launch`. Use one read-only reviewer at a time.
It must not start subagents. Do not edit scoped files during review.

Follow the shared failure rules. Retry only transient failures once per
round, after confirming the prior attempt stopped. If the retry fails,
stop and report the blocker. A failed review never counts as approval.

## Budget

- Up to 3 rounds (up to 5 for security, auth, permissions, data loss, or
  concurrency, or if the user asks).
- Stop early if a round only has nits, or if your edits are only docs,
  comments, formatting, or deleting redundant tests.

## 1. Scope

Check `git status --short` and keep unrelated changes out of scope (stop and
ask if they overlap). Find the base commit (`git merge-base HEAD
origin/<base-branch>` after `git fetch origin`, or `HEAD` for uncommitted work
only). Run the relevant checks before sending for review.

## 2. Review brief

Send this brief in round 1:

```
Review only. Do not edit, commit, push, comment on PRs, or start subagents.
Repo: <abs path>
Base: <sha> (diff with `git diff <base> [-- <paths>]`, plus untracked files in `git status --short`)
Intent: <1-2 sentences>
Out of scope: <scope>
Checks: <results; note missing or pre-failing>

Keep temporary files in one task folder outside the repo. Close browsers normally.

Read surrounding code. Find real bugs, broken callers, or mismatches with intent.
Skip style unless it hides a bug. Favor the smallest change.
Flag unneeded code, guards, or low-value tests (say whether to delete, trim, or fold).
Do not ask for tests on rare edge cases, UI polish, or nits. Only ask for a test if you name the realistic regression and why existing checks miss it.

Severity: blocker (intent is broken), should (real bug callers will hit), nit (everything else).
Reply format:
VERDICT: APPROVE or CHANGES
S1 [blocker|should|nit] <file>:<line> <issue>. Fix: <suggestion>
LEFT: <paths, or none>
```

## 3. Handle findings

Verify each finding and its severity yourself. Rare edge cases, other paths,
or bare "add a test" asks are nits no matter how they are labeled.

- **Agree:** Make the smallest fix (prefer deleting or narrowing code over
  adding helpers, caches, or options) and prove it works. Keep a permanent test
  only if it clears the repo's testing bar.
- **Disagree:** Reply with concrete evidence (`file:line`, test, or output).
- **Nit or out of scope:** Decline in one line and note it as a follow-up.

Re-run checks and `git diff --shortstat <base>`. If the PR grew meaningfully
from review changes, stop immediately and check with the user before doing more.

## 4. Follow-up rounds

Run another round only if a blocker or `should` is still open, or if behavior
code changed after the last review.

Send a fresh review task (or follow up with the saved native subagent outside
T3 Code) with the original brief, what you fixed or disputed (with evidence),
and the diff since the last round. Ask the reviewer to check only
open findings and changed code, and mark each old ID as `resolved` or
`still open: <reason>`. If a follow-up round raises brand-new objections on
untouched code outside open IDs and the changed lines, treat them as scope
drift (decline as out of scope / follow-up) rather than extending the loop.

## 5. Finish

- **Approved:** No open blockers or `should` items on the current diff.
- **Stuck or out of rounds:** An item stays disputed after two replies,
  follow-up rounds diverge onto unrelated code instead of closing open IDs, or
  the round limit ends. Summarize both sides in 2–3 lines each and let the user
  decide. Hitting the round limit is not approval.

Once findings are settled and no reviewer is still running (an expired wait
does not mean stopped), run [clean-up](../clean-up/SKILL.md) on the reviewers'
scratch files. Keep them while the user decides if stuck.

Do not push during the loop. Push after approval only if asked. When pushing to
a PR, add above the model blurb:

`Reviewed with sol-loop: <N> rounds with <model display name>. Verdict: approved.`

Add `on <effort>` only if verified. Never substitute another model name.

Summarize: rounds, model used, diff size before/after, what changed, declined
findings, and whether you pushed.
