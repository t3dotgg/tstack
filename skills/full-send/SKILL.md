---
name: full-send
description: Trigger this if the user says 'full send' or 'full-send'.
---

# Full Send

Complete the task end-to-end unattended, from current state to a merged PR.
Only assume this autonomy when the user explicitly says "full send".

Before any provider lookup or delegation, follow
[model-routing](../model-routing/SKILL.md) for all roles. Report a failed
review immediately and treat it as a blocker.

## Permissions granted

- Merge the PR once the merge gate passes.
- Force-push this task's branch with `--force-with-lease` after a rebase.
- Run whatever direct proof or tests the change needs without asking first
  (including browser, simulator/device, app, or dev-server checks). This
  overrides ask-first test rules, not repo rules on *how* to test or what
  permanent CI tests to keep.
- Close superseded Dependabot PRs and delete their head branches after their
  included updates have merged to the default branch (see *Post-merge cleanup*).

## Steps

1. **Finish the change:** Create a branch if on the default branch. Make the
   smallest change that solves the goal. Also check open Dependabot PRs per
   *Dependabot updates* below.
2. **Prove it:** Verify every change directly (repro before/after, repo checks,
   or running the app for UI/runtime work). Delete temporary repro tests unless
   they clear the repo's testing bar.
3. **Open the PR:** Rebase onto the latest default branch (re-prove if
   meaningful conflicts were resolved) and open a real PR (not a draft) with a
   short problem/fix summary, a Verification note (`Tests kept: none` is fine),
   and your model/harness blurb. Attach screenshots when they help and you have
   a way to upload them.
4. **Babysit to green:** Once the PR is filed, use `babysit-pr`
   (`watch_pull_request` in T3 Code) to stay active through CI and review bots.
   Prove any fixes before pushing.
5. **Merge:** When the merge gate passes, merge via the repo's normal method
   (never `--admin`). If a merge queue or auto-merge is used, wait until GitHub
   shows the PR as merged, then complete any post-merge Dependabot cleanup.
6. **Clean up:** After GitHub confirms the merge, run
   [clean-up](../clean-up/SKILL.md) for this task's temporary files, extra
   checkouts, and processes (do not delete branches; keep this separate from
   Dependabot *Post-merge cleanup*). If cleanup would need a question, leave
   the item and list it.
7. **Report:** Share the PR link, merge commit, proof, any Dependabot updates
   included and cleaned up, cleanup results, and decisions made.

## Dependabot updates

At the start, inspect open Dependabot dependency-update PRs for this
repository. Include their updates in the working PR when compatible with the
task and feasible to validate; preserve attribution and test the combined
changes. Keep incompatible or unverified updates separate and report why.

## Post-merge cleanup

After the working PR merges, verify each included update is present on the
default branch, then close its superseded Dependabot PR and delete its head
branch. Never close or delete an update that was not included, or a branch
containing other work. This authorizes only that cleanup — not closing
unrelated PRs or deleting other branches.

## Merge gate

All true on the latest commit:

- Proof covers every change in the final diff.
- Every user-requested reviewer has reviewed the current changes and all
  blocking findings are resolved. The stalled bot exception cannot waive this.
- Required checks are green and non-advisory review bots finished (CodeRabbit
  is advisory; fix or dismiss each finding with a reason, ignore advisory bot
  "needs human review" stamps if confident and branch protection does not block
  on them), except under *Stalled Codex review* below.
- No human review still requests changes.
- Branch is up to date with the default branch and mergeable (`BEHIND` or
  `DIRTY` means rebase and re-verify).

### Stalled Codex review

If the non-required Codex review bot is still pending or reports running for at
least 10 minutes on the current head without a result, treat it as stalled. You
may pass this check without asking when:

- the rest of the merge gate passes,
- an independent [sol-loop](../sol-loop/SKILL.md) review approves the current
  behavior diff,
- all available bot findings and review threads have been addressed, and
- all other non-advisory review bots have finished.

Recheck Codex's latest status and findings right before merging (or handing off
under `full-stop`), and report the stalled review and decision. A pending or
failed required check, open human change request, unresolved finding, or
missing proof still blocks the gate; never bypass branch protection.

Use the PR watcher for review updates. If it cannot wake on elapsed time, use a
harness one-shot timer or schedule to recheck after 10 minutes — never a shell
`sleep` or polling loop. If no non-polling timer is available, unwatch and ask
the user rather than waiting indefinitely.

## Asking the user

If blocked (cannot prove the change, merge gate cannot pass, ambiguous goal,
obsolete PR, or out-of-scope action like prod/data deletion or closing an
unrelated PR outside Dependabot cleanup), stop watching the PR
(`unwatch_pull_request` in T3 Code) and use the harness question tool with the
PR link, blocker, and options (recommendation first). Decide everything else
yourself and list those calls in the final report. If no question tool is
available, leave the PR open and unmerged and start your final message with the
question.
