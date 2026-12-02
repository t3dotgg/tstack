---
name: full-send
description: Trigger this if the user says 'full send'.
---

# Full Send

If the user triggered this, it's because they are not watching this thread, and
they want you to complete the work end-to-end autonomously. Your updates and
your final message go unread until long after you stop. You own the work from
its current state to a merged PR.

If the user did not explicitly request "full send" in some clear way, do not
assume full autonomy. If they did, everything below applies.

The user grants you permission to:

- Merge the PR once the merge gate passes.
- Force-push the PR's own branch with `--force-with-lease` after a rebase.
- Use the test methods that Proof needs, without asking first.
- Open, but not merge, the PRs that `correction-loop` makes in the "Turn repeated mistakes into rules" step: a rule
  PR in b-stack, and a follow-up PR in this repo.

## Testing permission

A "full send" request is the permission. If a project file or other
instruction says to ask before a test method, or to leave testing to the
user, this request replaces that rule for this task.

That includes ask-first rules for computer use, browser automation,
simulators and devices, running the app or a dev server, screenshots, and
visual checks. Use the method that gives direct proof. List it in the
report.

Rules about how to test still apply. Follow rules that name the correct
command, fixture, or check. This permission only removes the ask-first or
leave-it-to-the-user step. If a preferred method cannot prove the change,
use a gated method under this permission.

It covers only the tests needed for this task. It does not add permission
for the steps under "Asking the user", such as production changes or data
deletion. It also does not bypass a harness or system approval prompt if
one appears.

## Steps

`gate` below is `scripts/gate` in this skill's folder; call it by its absolute
path from the repo. It records a receipt for each step, tied to the commit it
covers, and refuses the merge when one is missing, stale, or edited. Any new
commit, including a rebase, needs new proof, sweep and test-integrity receipts.

1. **Finish the change.** Before writing production code for new behavior, a
   port, or a multi-layer feature with a deterministic input/output contract,
   use the `answer-key` skill (if installed): have two models from different
   families write candidate keys on shared inputs, reconcile them with
   `keytool.py reconcile` outside the builder's workspace (locking
   automatically on agreement, or asking the user with the question tool to
   resolve **only** the disagreeing rows), grade with code (`keytool.py grade
   --files ...`, using `--redraw-cmd` when a generator exists) with
   rule-id-only feedback, hash-lock accepted layers (`lock-layer` /
   `check-layers`, using an amended key + passing receipt for any change to an
   accepted layer), and record the passing grade directly through the gate with
   `gate record answer-key --key <vault/key.json> --runner "<cmd>" --files <tracked paths...> [--manifest <vault/layers.json>]`
   (the gate invokes `keytool.py validate`, `grade`, and `check-layers` itself).
   Skip `answer-key` only for pure prose/docs, one-line typo/config edits, or
   work with no deterministic input/output contract, and record why with
   `gate record answer-key --skip-reason "<why>"` (refused once a graded
   answer-key receipt exists on the branch). Any new commit or rebase needs a
   fresh `gate record answer-key` receipt on the final commit, just like proof
   and integrity. Complete the goal from the
   user's request with the smallest real fix: one that fixes the cause, not
   one that only makes a check pass. Hardcoded or copied outputs, special
   cases for a test's input, stubs, skipped tests, and swallowed errors are
   not fixes. Fix the case that happened, not every case that could. Then
   search for the same mistake elsewhere: fix it if it is inside the goal,
   otherwise list each place in the report. If you are on the default branch,
   create a branch first.
   If the work is a new app and the `new-project` skill is installed, build
   it with that skill, so the repo starts from a b-stack starter.
2. **Prove it.** Get proof for every change you made. See "Proof". Commit,
   then run each proof command through the gate, which records what it
   returned: `gate record proof -- <command>`. The latest run of every
   command you record must pass on the final commit. If you recorded one by
   mistake (a typo, a command that doesn't apply), drop it with
   `gate drop proof --reason <why> -- <command>`; the gate lists each drop and
   its reason, so give the reason in the report too.
3. **Sweep for regressions.** A regression sweep runs the same inputs
   through the old side and the new side with the `checkpoints` skill and
   compares them stage by stage. On an ordinary PR the old side is the PR's
   base (main) and the new side is the PR head. Every group of inputs whose
   output changed must be explained as intended in `groups.json`; anything
   left unexplained is a regression. Leave `isolated/` out when the
   checkpoints audit reports isolation as not applicable (`"isolated": "NA"`:
   the stages nest, or the old side came from a recorder without depth); the
   gate then checks only `run/` and `directed/`, refuses a folder set the
   audit disagrees with or one that changes while it checks, and refuses an
   NA the audit gives no reason for. The sweep line shows the reason. The sweep is required when a tracked
   `checkpoints.json` (a contract) needs one for this PR, judged on the
   files the PR changes since its merge-base with the base branch:
   - the PR changes the contract file itself, including deleting or
     renaming it;
   - the PR changes a file listed in the contract's `sweep_paths`; or
   - the contract has no valid `sweep_paths`.

   `sweep_paths` is an optional top-level list in the contract of paths
   from the repo root. A path ending in `/` covers every file under that
   folder; any other path covers exactly that file. Matching is literal:
   no globs, `src/a.py` does not cover `src/a.py.bak`, and `src/` does not
   cover `srcx/b.py`. A rename counts as changing both the old and the new
   path. A missing key, an empty list, or a list with anything other than
   non-empty strings means every PR needs the sweep. List every file the
   contract's capture depends on, or leave the key out:
   ```json
   {"stages": [...], "sweep_paths": ["src/parser/", "src/lexer.py"]}
   ```
   - **Run it with `sweep.py`.** For a Python project, the checkpoints
     skill's `sweep.py` does every step below in one command, from a clean
     checkout of the PR head:
     ```sh
     python3 <checkpoints>/sweep.py --contract checkpoints.json --base main --work <work folder> --python-path src
     ```
     It needs `sweep_samples` (and optionally `sweep_probes`) in the
     contract, and a work folder outside the repo that doesn't exist yet. It
     exits 0 when nothing changed and 1 when groups need a decision. It writes
     one brief per `run/` group in `<work>/briefs/` and a `<work>/WORKERS.md`
     that batches those briefs by stage and field and names any other folder
     with groups; read `isolated/groups.json` and `directed/groups.json` for
     regressions only those folders show. It ends by printing the
     `gate record sweep` command, with the gate's location on the line
     before, to run once every group and warning in every folder's
     `groups.json` is decided. Send one worker per batch in `WORKERS.md` (and
     per regression in the other folders) to fix it. To sweep again: commit
     the fix, remove the old worktree the last run printed
     (`git worktree remove <path>`), and run `sweep.py` into a new work
     folder outside the repo; keep that run's old worktree until the gate has
     recorded the sweep, because the gate replays it. The steps below are
     what it does, for other languages or when it refuses.
   - **Old side.** In each sweep folder (`run/`, `isolated/`, `directed/`), stamp the
     old side with `verify.py --cmd`, run from a clean, separate checkout of
     the base commit (the merge-base with main), not from the PR branch.
     Untracked build output in that checkout is fine. A `--path` stamp is
     refused, because the audit can only replay a `--cmd` old side byte for
     byte. For a Python old side, wrap `capture_py.py` in `--cmd`; run that
     way it needs no earlier stamp. From the old checkout, for `run/` and
     again for `directed/` (`isolated/` copies `run/`'s stamp and old
     capture):
     ```sh
     python3 <checkpoints>/verify.py <work>/run/checkpoints.json <work>/run/inputs.jsonl \
       --cmd 'python3 <checkpoints>/capture_py.py {contract} {inputs} --path src -o {out}'
     env -u CHECKPOINTS_PERTURB python3 <checkpoints>/capture_py.py <work>/run/checkpoints.json \
       <work>/run/inputs.jsonl --path src -o <work>/run/old.jsonl
     ```
     Under `--cmd`, `capture_py.py` perturbs plain stages live, the same
     as under `--path`. The gate
     checks only the checkout's commit and its tracked files; a symlink in it
     that points outside the checkout is not checked.
   - **Groups.** Mark each group in `groups.json` `"intended": true` with a
     `"reason"` that says why the output changed, and decide each warning
     the way the checkpoints skill describes. Give the reviewer the work
     folder in the review step, so it checks each change against its reason.
   - **Record** on the final commit, with the work folder outside the repo
     (`sweep.py` requires it; by hand, an ignored folder also keeps the tree
     clean):
     `gate record sweep --dir <work folder> --new-cmd '<capture cmd>' --base main`.
     `--new-cmd` is the new side's capture command with `{contract}`,
     `{inputs}`, `{out}` and `{folder}` in it. The gate runs it from the repo
     root once for each folder, with `{folder}` set to `run`, `isolated` or
     `directed`, so the command can switch on isolation. For a Python new
     side:
     ```sh
     --new-cmd 'if test {folder} = isolated; then set -- --isolated-from "<work>/isolated/old.jsonl"; else set --; fi; env -u CHECKPOINTS_PERTURB python3 <checkpoints>/capture_py.py {contract} {inputs} --path src -o {out} "$@"'
     ```
     Each output must equal that folder's `new.jsonl`. `--base` is the branch the PR merges into. Once the PR
     exists, the gate reads it from `gh` when you leave it out; before that,
     pass it.
   - **What the gate checks.** Every old side was built from a clean
     checkout of the base commit. `--new-cmd` at the head reproduces every
     `new.jsonl`. Every group is marked intended with a reason. Then it runs
     the checkpoints skill's `audit.py --handback <work folder> --json` and
     records whether it passed. `gate check` fails the sweep if the PR's base
     no longer matches the commit the old side was built from, for example
     after a retarget or after a stacked PR's base branch is rewound. It
     takes the base from the commit GitHub reports now, not from your local
     `origin/<base>`, and fails until that commit is fetched. When the gate
     or the audit refuses, fix the
     regression or explain the change in `groups.json`, sweep again, and
     record again.
   - **No contract needs it.** When the repo tracks no `checkpoints.json`,
     or the PR changes no contract and no path in any contract's
     `sweep_paths`, a recorded reason is enough:
     `gate record sweep --skip-reason "<why>"`. The gate refuses a skip when
     a contract needs the sweep, and names it, and once a passing sweep is
     recorded on the branch. Once the PR exists, `record` and `gate check`
     both judge the PR's files from the base commit GitHub reports now, so a
     stale local `origin/<base>` doesn't count; `--base`, if you pass it,
     must name the PR's base. Before the PR exists, pass `--base main`, and
     it must be fetched as `origin/main`; `--base` stands in only when `gh`
     says the branch has no PR, so any other `gh` failure refuses the skip. If the PR's base is unknown, its
     commit isn't fetched, or there is no merge-base with it, the sweep
     line fails until you fetch it, even with a passing sweep.
   If the audit discloses old-side coverage it could not measure, the gate
   shows it on the sweep line; say so in the report.
4. **Check the tests did not get weaker.** Use the `test-integrity` skill on
   the change: its scan, then a judge from another model family. Apply every
   REPLACE and REVERT before review: commit them, record proof again, rescan,
   and have the judge rule on any new flags. Then record the result, with a
   reply that rules on every flag the rescan finds, earlier KEEPs included:
   `gate record integrity --base <PR base branch> --author-model <you> --judge-model <judge> --rulings <reply>`.
   The reply is the judge's text, saved outside the repo or piped in with
   `--rulings -`. When the scan finds nothing, leave out `--judge-model` and
   `--rulings`. Name models as your harness reports them (`gate --help` lists
   the families). With a PR you can leave out `--base`; if you pass it, it
   must name the PR's base branch. The gate scans from the base commit GitHub
   reports for the PR, never a local branch or tag named like it, and refuses
   until that commit is fetched. Before the PR exists, pass `--base` and have
   it fetched as `origin/<branch>`. When the branch has more than one PR,
   `--pr N` on `record integrity`, `record sweep`, and `record review` picks
   which PR to record for, and `gate check --pr N` then judges each PR on its
   own receipts.
5. **Get feedback.** Use the `sol-loop` skill to verify changes. Put the
   `test-integrity` rulings in its brief's Checks line, so Sol doesn't ask to
   remove a test the judge required. The reviewer must be from another model
   family than you; if you are a GPT model, run `sol-loop`'s protocol with a
   reviewer from another family (for example one of your `council` members)
   instead of Sol. When the repo has a sweep, put each group's reason from
   `groups.json` in the brief, and the sweep receipt's `new_cmd`: the reviewer
   judges whether each change is really intended, and that the command runs
   the head's code rather than copying a saved capture. Record the outcome with
   the exact full merge-base (`git merge-base HEAD <baseRefOid>`, or
   `git merge-base HEAD origin/<base>` before a PR exists) and head SHAs the
   reviewer reported diffing:
   `gate record review --model <reviewer> --author-model <you> --verdict APPROVE --rounds <n> --reviewed-base <base-sha> --reviewed-head <head-sha> [--pr N]`.
   The receipt pins a raw `git diff-tree` SHA-256 fingerprint of that diff
   (preserving content, whitespace, hunk positions, paths, rename targets, modes,
   and full blob IDs), and `gate check` accepts the review only while the PR's
   current diff matches it. An empty diff never carries over across distinct
   heads. **Upgrade note:** an in-flight PR whose review receipt predates diff
   pinning fails `gate check` until a fresh review (sol-loop) and pinned receipt
   (`gate record review ... --reviewed-base <base-sha> --reviewed-head <head-sha>`)
   are recorded, even if its head is unchanged. If review led to fix commits,
   record proof, the sweep and integrity again for the final commit, review the
   fixes, and `gate record review` again; a REPLACE or REVERT applied now is a
   new commit too.
6. **File the PR** with the `file-pr` skill. Load it with your harness's skill
   tool and follow it as written: its layout, diagrams, and evidence rules.
   Never write the title or description from memory. If a PR already exists
   for the branch, use `file-pr` to rewrite its title and description. Rebase
   onto the latest PR base branch first (the default branch, or the parent
   branch for a stacked PR), then record proof, the sweep and integrity
   again on the rebased commit (a rebase onto unrelated base changes carries
   the review over; if `gate check` reports no matching review, or the base
   touched a file the PR also modifies, re-review). Put how you proved the
   change in the description's Validation section.
7. **Babysit the PR** with the `babysit-pr` skill. Fix real findings and CI
   failures. Get proof for each fix before you push it. When a push changes
   the behavior, the review guide, or the proof, run `file-pr` again to update
   the description. Every fix is a new commit: record proof, the sweep,
   integrity and a review of the fix again before you push.
8. **Merge** with `gate merge`. It merges only when the merge gate passes.
   Pass `--method` when the repo allows more than one, and `--auto` when it
   uses auto-merge or a merge queue.
9. **Turn repeated mistakes into rules.** For each rule candidate, use the
   `correction-loop` skill as its "Called from another skill" section says.
   A rule candidate is a kind of mistake (not one instance) that `sol-loop`,
   bots, or CI found twice in this run, a `test-integrity` REVERT with the
   reason the code couldn't pass the original check, or a correction from the
   user. Keep the list as you go.
10. **Report** in your final message: the PR link, the merge commit, your proof,
   the `answer-key` result (locked key SHA and any owner-resolved
   disagreements, or why skipped), the sweep result (any coverage the audit
   could not measure, or why skipped), each decision you made for the user, and
   each rule candidate with the PR `correction-loop` opened for it, or why it
   did not.

Stay active from the first step through the report. If you end your turn while checks or bots are
pending, the work stops, because nobody will prompt you again. Wait with the
watcher from `babysit-pr`, so something wakes you when the PR changes. In T3
Code that is `watch_pull_request`. If you stop before the merge, call
`unwatch_pull_request` first.

## Proof

Proof is evidence you observed yourself in this session: command output, a
reproduction, a screenshot. Use the most direct proof the change allows:

- Reproduce the original failure, apply the fix, then watch the same
  reproduction pass.
- Run the checks that the repo's CI runs (typecheck, lint, tests).
- If the repo came from a b-stack starter (it has `scripts/check.py` and
  `tools.toml` at its root), `python3 scripts/check.py` must pass every gate
  on the final diff. Follow its `AGENTS.md`: never weaken or bypass a gate.
- Add one focused test that fails without the fix, when the behavior has none
  and the repo has a test setup.
- For UI and runtime behavior, run the app and look at the change. Green mocked
  tests do not prove that the user experience works. Attach screenshots to the
  PR when they help and you have a way to upload them.

When you cannot find a way to prove a change, you do not have full confidence.
Ask the user.

## Merge gate

`gate check` lists what is missing; `gate merge` checks, then merges pinned
to that commit. Never merge another way.

On the latest commit, the gate checks that:

- the working tree is clean and the receipts are unedited;
- the last run of each proof command passed;
- the regression sweep's audit passed, when a tracked `checkpoints.json`
  needs a sweep for this PR (see step 3 and `sweep_paths`); elsewhere a
  sweep or a recorded skip reason is on the head;
- the `test-integrity` scan, rerun now, finds only flags the judge ruled KEEP,
  and the judge is from another model family than you;
- `sol-loop` approved, with a reviewer from another model family;
- the PR's head is this commit, it is open and not a draft;
- every check finished, none failed or was cancelled, and every required
  check reported and was not skipped;
- no review requests changes and no review thread is unresolved;
- the branch is not behind its base, has no conflicts, and branch protection
  does not block it (`BLOCKED` usually means a required approval is missing).

With `--auto` (`gate check --auto` to see where you stand), required checks
may still be running or not yet started, and `BLOCKED` is fine while it waits
on them, because GitHub merges only after they pass. A check that is not
required must still have finished, and a missing approval still fails.

A bot review that requests changes stays in force after you fix the finding,
until the bot reviews again or you dismiss the review on GitHub with a written
reason. Resolve each thread you handled.

Two things stay yours to judge: that your proof covers every change in the
diff, and that each review finding you dismissed has a written reason.

Merge with the method the repo uses. Check the allowed methods and recent merged
PRs. If the repo uses a merge queue or auto-merge, stay until GitHub reports the
PR as merged. Merge through branch protection as configured. Never use `--admin`
or other bypasses. An automated comment asking for "needs human review" is not
a blocker when you have high confidence; a review that requests changes is.

## Asking the user

A question in a normal message goes unseen, and the thread looks done. To ask
the user something, use the harness's question tool so the thread shows that
it is waiting: `AskUserQuestion` in Claude Code, `request_user_input` in Codex,
or the question tool your harness has. Put all the context in the question:
the PR link, what blocks you, and the options with your recommendation first.

Ask only when you cannot continue alone:

- You cannot prove the change.
- The merge gate cannot pass, and you cannot fix that yourself.
- The next step is outside the grant above: deleting data, touching production,
  changing things outside the repo (other than the PRs `correction-loop` opens), closing a
  PR, or force-pushing any other branch.
- The goal is ambiguous in a way that changes the result.
- Another PR makes this one obsolete.

Decide everything else yourself with sensible defaults, and list those decisions
in the report.

If no question tool is available, or the tool returns no answer, take the safe
path: leave the PR open and unmerged, and start your final message with the
question.
