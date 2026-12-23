---
name: clean-up
description: Remove temporary files, checkouts, and processes a task left behind. Use when the user says "clean up" (files, not code) or "disk space", or when another skill calls it.
---

# Clean Up

Reclaim disk space by removing only temporary files, extra checkouts, and
processes created by this task or its delegates.

If the user asks only what is using space (including a bare "disk space"
question), report what you find and delete nothing.

## Steps

1. **Scope:** Clean only what this task or its delegates created: scratch
   folders, test output, extra checkouts, temporary browser profiles created
   for this task (never the user's real profile), and dev servers. Record
   paths you create and have delegates report theirs. If you cannot show a
   path belongs to this task — or a delegate failed or reported nothing —
   leave it untouched and list it.
2. **Stop:** Stop task-started processes strictly by recorded handle (task ID,
   or PID after verifying its command line) — never by port, process name, or
   pattern.
3. **Check:** Before deleting any path or checkout, confirm all of:
   - The work is merged or no longer needed. After a squash or rebase merge,
     compare `HEAD` with the merged PR's head SHA.
   - No uncommitted, unpushed, or gitignored files that should be kept
     (`git status --short --ignored`; `git worktree remove` deletes ignored
     files without warning). For extra clones, also check stashes and other
     local branches.
   - No process has files open there and no running agent uses it. Never
     remove the checkout this session is running in.
4. **Remove:**
   - Keep originals that cost money or cannot be remade (generated images,
     voice, music). Move them somewhere durable or ask before deleting.
   - Remove git worktrees with `git worktree remove` — never `rm -rf` and
     never `--force`. Leave worktrees managed by T3 Code to T3 (check
     `t3_worktree_list`; if unsure, leave them).
   - Never clear shared caches (Bun, npm, Playwright) or other projects'
     files without asking.
5. **Report:** Run `df -k` on the volume holding the files before and after
   and report the approximate change in free space from `df`, not totals from
   `du`. On macOS, copied or cloned files can share blocks so `du` overstates
   freed space (for example, Chrome's `code_sign_clone` folders), while other
   processes and APFS snapshots can shift `df`. List what was removed and
   what was left untouched.
