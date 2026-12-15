---
name: babysit-pr
description: Monitor a pull request through review and CI, merge it when ready, and settle the thread. Use when the user asks to monitor, watch, or babysit a PR.
---

# Babysit PR

Many repos have AI review bots. They're helpful, even if they are not always
right.

## Waiting

Never write your own watcher, polling loop, or `sleep` loop. Use one watcher
per PR: `watch_pull_request` in T3 Code, `pr-wait` everywhere else. Never run
both on the same PR. Every watcher on a GitHub account shares one rate limit.

### In T3 Code: `watch_pull_request`

Handle the existing checks and comments first. Then call
`watch_pull_request` (with `until: "merged"`, or `until: "checks"` if the user
asked not to merge) and end your turn. T3 Code wakes you with a message when
a check fails, the required checks pass, someone comments or reviews, or the
branch conflicts.

- **Only the thread that owns the PR watches it.** If you are a delegated
  child task (a reviewer, a Sol round, any `delegate_task` child), never call
  `watch_pull_request`. The parent owns the PR. Do not watch PRs you are not
  working on.
- **A wake is news, not a merge decision.** Check the merge gate yourself.
- **Unwatch before handing back or finishing.** A watched thread stays in
  Working and out of the user's inbox. When you stop before a merge (blocked,
  asking the user a question, or handing back ready because the user asked not
  to merge), call `unwatch_pull_request` first. After merging, call
  `unwatch_pull_request` if the watch is still active (CLI merges do not end the
  watch on their own).
- **"Stopped watching, could not read it"** usually means GitHub's rate limit
  is used up. Run `gh api rate_limit --jq .resources.graphql` before you
  watch again. If `remaining` is near 0, wait for `reset` with one background
  command, then watch again. Never watch again in a tight loop.

### Everywhere else: `pr-wait`

Wait with `scripts/pr-wait` from this skill's directory (use its absolute
path).

```bash
pr-wait <pr> [--repo owner/name] [--until ready|green|any-change]
```

It prints one line per real event. It exits 0 when the `--until` condition is
met or the PR merges, 1 when it needs you (a required check failed, conflicts,
unresolved threads, PR closed), and 2 on bad input.

- `ready` (default): required checks green, Greptile or Macroscope reviewed the
  head, and no unresolved threads. Use this to babysit.
- `green`: required checks only. Use it when the repo has no Greptile or
  Macroscope.
- `any-change`: exit on the first event.

In Claude Code, run it with the Monitor tool (`timeout_ms: 3600000`), so each
line wakes you. Without a monitor, run it as one long command. It ends on its
own.

Start it again after you push, after you handle an exit 1, and after a resume.
It remembers what it already reported, so nothing that arrived in between is
lost. If it says another pid already watches the PR, do not start a second one.
Kill the old one only if its events do not reach you.

With either watcher: when an event needs no action, end your turn without a
message. Never post or say "still waiting".

## GitHub rate limits

`gh pr create`, `gh pr view`, and `gh pr checks` use GraphQL. When GraphQL is
used up, the REST limit is separate and usually still has room. Use
`gh api repos/<owner>/<repo>/pulls/<n>` to read a PR, and
`gh api repos/<owner>/<repo>/commits/<sha>/check-runs` for checks.

## Reviews

Only act on checks and comments newer than the latest push. Verify every bot
finding against the source before changing code. Fix real findings and CI
failures, distinguish repository failures from infrastructure flakes, and reply
with a written reason when dismissing false positives.

If the repo has `.macroscope/check-run-agents/*.md`, read those rules before you
reply to a Macroscope finding. Its findings cite them.

CodeRabbit is advisory. Treat its findings like any other finding, but never
wait for it and never hold a merge for it.

If a review bot leaves feedback you believe is not worth addressing, reply with
a written reason and resolve the comment. Use the `leaving-pr-comments` skill
for every comment posted on the user's behalf.

Screenshots and videos help as well, when you have a way to upload them.

Keep the PR at the size the user's goal needs. Review loops tend to grow a
PR one cheap-looking fix at a time. Fix real bugs in the intended case.
Decline the rest with a written reason, and list them as follow-ups:
unneeded tests, guards for edge cases that do not matter, extra integration
or compatibility, and small performance costs. Prefer the fix that deletes or
narrows code.

## Base branch, merging, and settling

Keep an eye on changes to `main` and rebase when needed. `pr-wait` reports when
new base commits touch this PR's files, and when the PR becomes BEHIND or DIRTY.
`watch_pull_request` reports conflicts only, so check for BEHIND yourself
before you consider the PR ready.
If an overlapping PR makes this one obsolete, stop monitoring, report it to the
user, and ask before closing the PR unless closure was explicitly authorized.

If nothing has changed, stay quiet rather than posting filler comments. Once
`pr-wait` exits 0—or in T3 Code once required checks pass, any gating review
bots (Greptile or Macroscope) have reviewed the latest head, and all review
threads are resolved—take the PR across the finish line unless the user
explicitly asked not to merge (or `full-stop` is active):

1. **Re-check against base right before merging.** Run `git fetch` and inspect
   the live PR again. Never merge when it is `BEHIND`, `DIRTY`, `DRAFT`, or
   missing a required human approval, or when base commits that landed after
   the last green run touch this PR's files. If behind or conflicted, rebase,
   push, and wait for green again. If only a required human approval is missing,
   unwatch and report that without settling.
2. **Merge the PR.** When the repository enforces a merge gate (such as
   `full-send`'s `scripts/gate`), merge through it. Otherwise, in T3 Code use
   `pull_request_merge` with `expectedHeadSha` from `pull_request_read` so the
   merge refuses if the head moved; everywhere else use `gh pr merge` (never
   `--admin`). Confirm the PR state is `MERGED`.
3. **Settle the thread.** In T3 Code, once the PR is merged—and only when you
   are the top-level owning thread, not a delegated child task—call
   `unwatch_pull_request` if still watched, call `t3_thread_organize` with
   `action: "settle"` (omitting `threadId` so this thread settles at turn end),
   and post a brief summary with the PR link and merge commit. Never settle the
   thread when stopping unmerged, blocked, or with an open question for the
   user.
