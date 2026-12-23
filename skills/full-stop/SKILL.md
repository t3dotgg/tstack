---
name: full-stop
description: Trigger this if the user says 'full stop' or 'full-stop', even as a closing "Full stop." that reads like emphasis.
---

# Full Stop

Complete the task end-to-end until the PR is ready for the user to merge. Never
merge it.

Before any provider lookup or delegation, follow
[model-routing](../model-routing/SKILL.md) for all roles. Report a failed
review immediately and treat it as a blocker.

## Permissions and guardrails

- You may commit, push, rebase, and `--force-with-lease` on this task's branch.
- You may run direct proof and tests without asking first (browser, device,
  app, dev server), overriding ask-first test rules.
- **Never merge**, enable auto-merge, enter a merge queue, push to the default
  branch, bypass branch protection, or delegate merging. Disable existing
  auto-merge and remove the PR from any merge queue before starting and before
  each push (report any changes, or report a blocker if you cannot prevent
  automatic merging).
- Only the two rules linked below apply from `full-send`. They grant no
  permission to merge or perform post-merge cleanup. Leave bundled Dependabot
  PRs open, keep their branches intact, and list them in the handoff.

## Steps

1. **Finish the change:** Create a branch if on the default branch. Make the
   smallest change that solves the goal. Follow the
   [Dependabot updates](../full-send/SKILL.md#dependabot-updates) rule to
   select and verify compatible updates.
2. **Prove it:** Verify every change directly (repro before/after, repo checks,
   or running the app for UI/runtime work). Delete temporary repro tests unless
   they clear the repo's testing bar.
3. **Open the PR:** Rebase onto the latest default branch (re-prove if
   meaningful conflicts were resolved) and open a real PR (not a draft) with a
   short problem/fix summary, a Verification note (`Tests kept: none` is fine),
   and your model/harness blurb. Attach screenshots when they help and you have
   a way to upload them.
4. **Babysit to ready:** Once the PR is filed, use `babysit-pr`
   (`watch_pull_request` in T3 Code) to monitor CI and review bots. Prove any
   fixes before pushing.
5. **Stop at the gate:** Fetch the target branch and confirm on live GitHub
   that the PR is open, up to date with the base branch, mergeable, not
   draft/`WIP:`, auto-merge is off, required checks are green, and review
   bots/human requests are resolved. Confirm every user-requested reviewer
   reviewed the current changes and all blocking findings are resolved.
   The stalled bot exception cannot waive this. If Codex stalls, follow the
   [Stalled Codex review](../full-send/SKILL.md#stalled-codex-review) rule
   to decide whether to hand off. If someone else already merged
   it, report that instead. Before handing off, run
   [clean-up](../clean-up/SKILL.md) only for scratch files that are no longer
   needed — keep the PR's branch, worktree, and any proof or screenshots the
   handoff references. Stop watching (`unwatch_pull_request` in T3 Code)
   and hand off.

## WIP on pushback

If the PR is open and the user pushes back in any way (disagrees, asks for
changes, flags an issue, or questions the diff), mark it WIP immediately before
investigating, editing, or replying:

1. Convert to draft (`gh pr ready --undo`) and prefix the title with `WIP:`.
   (If you cannot convert to draft, still add `WIP:`, disable auto-merge, and
   warn the user that the PR is still mergeable.)
2. Confirm auto-merge is off and not in a merge queue. (If already merged or
   closed, stop and report immediately.)
3. Report when marking WIP or ready again. Keep draft + `WIP:` while iterating
   or if handing back unresolved. Once resolved and pushed, remove `WIP:` and
   mark ready (`gh pr ready`) so CI and bots run before stopping at the gate.

## Handoff and blockers

Report: PR link, head SHA, readiness state (ready / waiting on human approval /
blocked), proof, review outcome, decisions made for the user, any included
Dependabot PRs to clean up after merge, risks, and explicit confirmation that
the PR is open, unmerged, and whether it is draft/WIP. If blocked (cannot
prove, ambiguous goal, obsolete PR, or out-of-scope action), stop watching and
ask the user with the question tool (recommendation first).
