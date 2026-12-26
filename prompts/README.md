# Agent prompts from "If you have a Claude sub, watch this"

- **Video:** [If you have a Claude sub, watch this](https://www.youtube.com/watch?v=vndWIXZtD1A)
- **Channel:** Theo - t3.gg
- **Duration:** 38:41

All 20 standalone prompts extracted from the video's English captions, with timestamps linking back to each moment.

## Prompts

| # | File | Timestamp | Category | Summary |
| --- | --- | --- | --- | --- |
| 01 | [01-ci-duration-audit.md](01-ci-duration-audit.md) | [02:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=166s) | CI & performance | Measure CI time across PRs and releases, then copy faster workflow patterns. |
| 02 | [02-catch-up-and-modernize-thread.md](02-catch-up-and-modernize-thread.md) | [10:02](https://www.youtube.com/watch?v=vndWIXZtD1A&t=602s) | Thread workflow | Three variants of using the `catch-up` skill to summarize, verify, or modernize stale threads. |
| 03 | [03-batch-triage-and-parallel-pr-fanout.md](03-batch-triage-and-parallel-pr-fanout.md) | [11:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=674s) | Orchestration & triage | Pick numbered audit items, revalidate them, and fan out remote PR threads with capped reviews. |
| 04 | [04-speed-up-ci-and-agent-tools.md](04-speed-up-ci-and-agent-tools.md) | [12:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=766s) | CI & performance | Cut CI jobs over five minutes and speed up slow agent tools. |
| 05 | [05-autonomous-pr-verification.md](05-autonomous-pr-verification.md) | [13:43](https://www.youtube.com/watch?v=vndWIXZtD1A&t=823s) | Review & verification | Keep verifying a PR until it is confirmed low risk to merge or closed. |
| 06 | [06-find-long-running-merged-threads.md](06-find-long-running-merged-threads.md) | [16:22](https://www.youtube.com/watch?v=vndWIXZtD1A&t=982s) | History & evals | Find past single-prompt threads that ran long and produced merged PRs. |
| 07 | [07-wire-byte-reduction-swarm.md](07-wire-byte-reduction-swarm.md) | [19:14](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1154s) | Performance & optimization | Run a swarm targeting 50% fewer bytes over the wire with tagged PR titles. |
| 08 | [08-initial-load-data-reduction.md](08-initial-load-data-reduction.md) | [20:35](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1235s) | Performance & optimization | Target an 80% reduction in initial app and thread load data. |
| 09 | [09-fleet-database-storage-overhaul.md](09-fleet-database-storage-overhaul.md) | [22:55](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1375s) | Performance & optimization | Distribute real database snapshot analysis across machines to cut storage by 80%. |
| 10 | [10-audit-history-compute-bottlenecks.md](10-audit-history-compute-bottlenecks.md) | [24:11](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1451s) | History & evals | Audit history for compute bottlenecks and ways to reduce usage or add capacity. |
| 11 | [11-audit-history-slow-tool-calls.md](11-audit-history-slow-tool-calls.md) | [24:20](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1460s) | History & evals | Audit history for slow tool calls and 10x speedup targets. |
| 12 | [12-configure-extended-history-retention.md](12-configure-extended-history-retention.md) | [24:49](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1489s) | Environment & setup | Configure coding agents across all machines to keep history for at least 6 months. |
| 13 | [13-cross-model-simplify-review-loop.md](13-cross-model-simplify-review-loop.md) | [26:33](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1593s) | Review & verification | Run cross-model verification and simplification loops capped at five rounds. |
| 14 | [14-mass-issue-and-pr-triage.md](14-mass-issue-and-pr-triage.md) | [29:00](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1740s) | Orchestration & triage | Four-stage workflow scaling from 100 oldest issues/PRs to a full-repo sweep. |
| 15 | [15-port-project-to-rust.md](15-port-project-to-rust.md) | [33:22](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2002s) | Exploration & rewrites | Port unit tests first, then rewrite the project in Rust to evaluate benefits. |
| 16 | [16-audit-30-day-history-inefficiencies.md](16-audit-30-day-history-inefficiencies.md) | [33:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2026s) | History & evals | Review the last 30 days of agent runs for silly blockers and slow work. |
| 17 | [17-fleet-history-evals-and-context-trimming.md](17-fleet-history-evals-and-context-trimming.md) | [34:23](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2063s) | History & evals | Turn recurring failure modes into evals, iterate to a high score, then trim context. |
| 18 | [18-reasoning-effort-calibration-evals.md](18-reasoning-effort-calibration-evals.md) | [36:16](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2176s) | History & evals | Build at least 10 evals testing where low/medium reasoning matches high/xhigh/max. |
| 19 | [19-deep-slop-audit.md](19-deep-slop-audit.md) | [37:26](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2246s) | Codebase cleanup | Run a subagent-heavy audit for LLM slop patterns and report deletion candidates. |
| 20 | [20-thanos-snap-useless-unit-tests.md](20-thanos-snap-useless-unit-tests.md) | [38:04](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2284s) | Codebase cleanup | Find and delete unit tests that have never prevented a regression. |

## Reusable add-ons mentioned inline

- Numeric optimization framing ([23:51](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1431s)): `Make <thing> X% faster` or `Make <thing> X% smaller`.
- Quota-reset stop cutoff ([32:57](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1977s)): `If you're still going at <reset time>, stop immediately.`
- Scheduled follow-up ([09:04](https://www.youtube.com/watch?v=vndWIXZtD1A&t=544s)): `Set a schedule and check in on this in an hour or two.`
- `catch-up` skill source ([10:02](https://www.youtube.com/watch?v=vndWIXZtD1A&t=602s)): [t3dotgg/tstack `catch-up/SKILL.md`](https://github.com/t3dotgg/tstack/blob/main/skills/catch-up/SKILL.md).
