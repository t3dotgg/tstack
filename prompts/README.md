# Prompts

Standalone copy-paste prompts extracted from [If you have a Claude sub, watch this](https://www.youtube.com/watch?v=vndWIXZtD1A), cleaned up from the video's English captions so anyone can edit and run them. Replace `<placeholders>` to match your repo, models, and compute setup.

| Prompt | Timestamp | What it does |
| --- | --- | --- |
| [`slop-audit.md`](slop-audit.md) | [37:26](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2246s) | Run a subagent-heavy audit for LLM-added junk patterns and report deletion candidates. |
| [`prune-useless-tests.md`](prune-useless-tests.md) | [38:04](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2284s) | Find and delete unit tests that have never prevented a regression. |
| [`speed-up-ci-and-tools.md`](speed-up-ci-and-tools.md) | [02:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=166s) | Measure CI time, cut jobs over five minutes, and speed up slow agent tools. |
| [`wire-byte-reduction.md`](wire-byte-reduction.md) | [19:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1154s) | Target a 50% reduction in bytes over the wire with tagged PR titles. |
| [`initial-load-reduction.md`](initial-load-reduction.md) | [20:35](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1235s) | Target an 80% reduction in initial app or thread load data. |
| [`fleet-db-storage-overhaul.md`](fleet-db-storage-overhaul.md) | [22:55](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1375s) | Spread real database snapshot analysis across machines to cut storage by 80%. |
| [`extend-history-retention.md`](extend-history-retention.md) | [24:49](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1489s) | Keep coding-agent session logs for at least 6 months across all machines. |
| [`audit-history-friction.md`](audit-history-friction.md) | [33:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2026s) | Audit the last 30 days of agent runs for silly blockers and slow turns. |
| [`audit-history-bottlenecks.md`](audit-history-bottlenecks.md) | [24:11](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1451s) | Find compute bottlenecks and slow tool calls across past sessions. |
| [`history-to-evals.md`](history-to-evals.md) | [34:23](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2063s) | Turn recurring failures into an eval suite, improve scores, then trim context. |
| [`calibrate-reasoning-effort.md`](calibrate-reasoning-effort.md) | [36:16](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2176s) | Build at least 10 evals testing where low/medium matches high/xhigh/max quality. |
| [`find-long-running-threads.md`](find-long-running-threads.md) | [16:22](https://www.youtube.com/watch?v=vndWIXZtD1A&t=982s) | Find past single-prompt runs that lasted long and merged real PRs. |
| [`batch-triage-to-prs.md`](batch-triage-to-prs.md) | [11:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=674s) | Revalidate selected items from an audit and fan out parallel PR threads. |
| [`cross-model-verify-and-simplify.md`](cross-model-verify-and-simplify.md) | [13:43](https://www.youtube.com/watch?v=vndWIXZtD1A&t=823s) | Cap cross-model simplification loops and push PRs to a merge-or-close verdict. |
| [`mass-issue-pr-triage.md`](mass-issue-pr-triage.md) | [29:00](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1740s) | Four-stage workflow scaling from 100 oldest items to a full-repo sweep. |
| [`speculative-rust-port.md`](speculative-rust-port.md) | [33:22](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2002s) | Port unit tests first, then rewrite in Rust on remote compute to test tradeoffs. |

## Reusable modifiers

Append these to long runs when they fit:

- Hard numeric bar ([23:51](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1431s)): `Make <thing> X% faster` or `Make <thing> X% smaller`.
- Bulk-management PR tag ([19:30](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1170s)): `Prefix every PR title with [TAG] so they are easy to find and bulk-manage.`
- Quota-reset cutoff ([32:57](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1977s)): `If you are still running at <reset-time>, stop immediately.`
- Scheduled follow-up ([09:04](https://www.youtube.com/watch?v=vndWIXZtD1A&t=544s)): `Set a schedule and check in on this in an hour or two.`

## Related skills

Workflows mentioned in the video that already ship as reusable skills live in [`../skills/`](../skills/):

- Stale-thread triage and rebasing: [`catch-up`](../skills/catch-up/SKILL.md) and [`modernize`](../skills/modernize/SKILL.md).
- Multi-model review loops: [`council`](../skills/council/SKILL.md) and [`sol-loop`](../skills/sol-loop/SKILL.md).
- Autonomous PR handoff: [`full-stop`](../skills/full-stop/SKILL.md) and [`full-send`](../skills/full-send/SKILL.md).
