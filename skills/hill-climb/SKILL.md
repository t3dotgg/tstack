---
name: hill-climb
description: Test and improve a skill by having fresh agents, who don't know they're being tested, use it on a real task; a judge scores each result against the best one so far, the user approves any raise to that bar, and the skill is revised between rounds. Use when asked to test, harden, or hill-climb a skill.
---

# Hill-climb a skill

A skill is only as good as what an agent with no context does with it. Test it on a
real task with a known good result, score each attempt, fix the skill where it fell
short, and keep the best result seen as the bar.

## 1. Set up

- **The task.** Pick a real task the skill exists for, with a reference result you
  trust, such as a PR this session filed by hand. Agree the task with the user.
- **Isolation.** Run each attempt where it can't touch real work: a test base
  branch on a fork, a new branch per round (`skilltest/base`, `skilltest/r1`,
  `skilltest/r2`, ...). Never use the user's default branch or a live PR.
- **The handoff.** Write the note a colleague would get: the request ("file the PR
  for this fix; use <skill>"), where things are, and the facts the agent can't
  discover itself (device results, build hashes, review outcomes, known limits).
  Don't say it's a test. Don't include the reference or hint at its structure.
- **The kit.** Raw inputs next to the handoff (screenshots, recordings, logs), not
  the reference's processed versions. Keep large files on the drive the user
  designates.
- **The rubric.** Items scored 0 (missing or wrong), 1 (weaker than the bar),
  2 (at the bar or better), equal weights unless the user says otherwise. Give
  N/A rules for items that don't apply to every task, and report the total and
  the maximum. Show the rubric to the user and agree it before round 1.

## 2. Each round

1. **Author.** Start a fresh agent with only the handoff (T3: `delegate_task` with
   `isolation: "worktree"`; elsewhere, a fresh subagent). The skill under test
   must be installed where that agent loads skills.
2. **Judge.** Start a separate, read-only judge from a different model family than
   the author. For higher confidence, use the `council` skill's three providers
   as judges and take the median per item. Give it the rubric, the bar, the
   reference, the handoff facts, and the result. It scores each item for the
   result and the reference, and for every item below 2 names the concrete gap
   and a skill edit that would help any use of the skill, not one that copies the
   reference.
3. **Check the judge.** Verify its claims against the source before acting. If it
   finds errors in the reference itself, fix them where the reference lives
   (it's real work) and refresh the judge's copy.
4. **Revise the skill.** Apply the general fixes as the smallest edits to existing
   sections. Don't grow the skill one cheap rule at a time; cut where a new rule
   makes an old one redundant.
5. **Clean up.** Close the round's PR without a comment, cancel its queued CI runs,
   delete its uploads (release assets, branches), and reset the handoff for the
   next branch.

Default budget: four rounds. Stop early when a round is at the bar on every item.

## 3. The bar ratchets, the user decides

The bar starts as the reference. When a round beats it on an item, the judge
proposes a raise; keep raises in a `bar.md` beside the rubric, one entry per item
with a short excerpt from the round that set it.

- **Pending until the user decides.** Mark each raise PENDING. Use pending raises
  for scoring so the loop doesn't wait, and also report each round's total against
  approved entries only.
- **Ask without blocking.** Show each raise as a blind side-by-side: the current
  bar's version of that section against the round's.
  - Picks is for visual items only: annotations, thumbnails, the same video frame for
    privacy, and diagrams rendered with the Mermaid CLI. Text rendered as an image
    is unreadable at picker size; put text comparisons on a reading page instead:
    one page per question, versions stacked as labelled cards (A, B, C, D) in
    shuffled order, each scrolling inside a fixed height. In T3 Code, show the pages
    with `html_render`; the user answers in chat. Write the shuffle key to a file you
    don't read.
  - Keep every round's working files, outside `/tmp`, until the user has picked:
    they are the only copy once a round's uploads are deleted, and a restart clears
    `/tmp`.
  - Ask one question per rubric area with every version as an option (the
    reference and each round, up to four), so one pick sets that area's bar.
  - In T3 Code, use `request_picks` (options are shuffled and shown without ids;
    answers arrive later). A delegated child thread can't call it: ask the user
    to let you start a top-level thread whose only job is to post the request,
    write the answers to a file, and send them back to your thread with
    `t3_thread_send`.
  - Without T3 Code, shuffle each set, write the key to a file you don't read, and
    show the images in your reply as A, B, C, D.
- **Apply the answer.** An approved raise becomes the bar, and the practice behind
  it goes into the skill when it would help any use. A rejected raise is dropped,
  affected rounds are rescored against the old bar, and any skill text that came
  from it is removed. A tie keeps the current bar.

## 4. Report

After each round: the result's link, its score against the bar (and against
approved entries only), the reference's score, the skill edits made, and the
raises waiting on the user. At the end: the score trend, the final skill diff,
and what was cleaned up.
