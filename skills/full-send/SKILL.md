---
name: full-send
description: Trigger this if the user says 'full send'.
---

# Full Send

If the user triggered this, they are not watching this thread and want the task completed end-to-end autonomously through a merged PR—or stopped cleanly with a single concrete question if an owner decision is required.

If the user did not explicitly request "full send" in a clear way, do not assume full autonomy.

## Autonomy Grant

When the user triggers `full send`, they grant permission to:

- Run the code-controlled full-send driver (`scripts/fullsend`) from intake through PR filing, CI wait, and merge.
- Merge the PR via `scripts/gate merge --method merge` once every gate and CI check passes (never `--admin`).
- Use the test methods needed for direct proof without asking first (still following repo test rules, fixtures, and gates; never bypassing a system/harness approval prompt).

The grant does **not** cover destructive production/data actions, changing things outside the target repo (beyond run state under `~/.local/state/tstack-fullsend`), closing unrelated PRs, pushing to `upstream`, or resolving ambiguous irreversible decisions without the owner.

## Code-Controlled Driver vs. Builder Split

Full-send is orchestrated by the code-controlled driver at `skills/full-send/scripts/fullsend` (backed by `skills/full-send/driver/`). State, verbatim requests, briefs, and the append-only journal live **outside** the target repository (default `~/.local/state/tstack-fullsend/runs/<run-id>/`, mode `0700`/`0600`).

| Responsibility | Owned by Driver (`scripts/fullsend`) | Owned by Builder |
| --- | --- | --- |
| Request capture & issue | Captures verbatim request bytes (`request.txt`, SHA-256) and files/verifies the request issue via `gh` | Reads the verbatim request; never edits `request.txt` or checker briefs |
| Model lock & auth | Validates `lock.json`, cross-family rules, live T3 capabilities, and T3 bearer token expiry before launch/resume | Never chooses checker models or overrides `lock.json` |
| Answer-key & grading | Runs two independent cross-family key writers on base commit; skips grading **only** if both independently return `no_contract`; grades with `KeytoolGrader` (`keytool.py`) and returns **rule IDs only** on failure | Implements the change and fixes failing rule IDs; never requests an answer-key skip |
| Proof, sweep & integrity | Runs fixed base-commit proof commands, regression sweep check, and `test-integrity/scan.py` + cross-family judge when flags appear | Produces commits on a feature branch and labelled `claims` (treated as unverified by checkers); never weakens tests or fakes receipts |
| Review & disputes | Runs isolated cross-family reviewer (hard 3-round limit) and third-family arbiter on disputed blockers; carries forward verified settled dismissals only while file blobs are byte-for-byte unchanged | Replies to every finding with structured `fix` / `dispute` / `decline`; never declines a blocker, closes a blocker itself, or re-disputes an upheld blocker on the same head commit |
| PR, CI wait & merge | Opens/updates PR idempotently with a journal-built body, waits for CI checks (bounded fix rounds), and merges via `scripts/gate merge --method merge` (never `--admin`) | Fixes CI failures when invoked by the driver; never merges directly |
| Reporting & stops | Detects approval stalls (`stalled_on_approval`), records `run_stopped` + owner question, and renders the final report **100% from the journal** | Never writes the final `"Decisions made for you"` ledger from prose or memory |

## Driver CLI (`scripts/fullsend`)

Invoke `skills/full-send/scripts/fullsend` by path from the repo (requires `bun` via `$BUN` or `PATH`):

```sh
# 1. Verify bun, lock.json, cross-family routes, live T3 capabilities, and token expiry
skills/full-send/scripts/fullsend preflight [--lock <path>] [--state-dir <dir>] [--mcp-url <url>] [--json]

# 2. Start a run (--mode full runs the complete end-to-end pipeline; --mode skeleton runs intake->issue->preflight->ready)
skills/full-send/scripts/fullsend start "<request>" --mode full [--base-branch main] [--detach | --foreground] \
  [--repo <owner/repo>] [--repo-root <dir>] [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]

# Or load verbatim request bytes from a file:
skills/full-send/scripts/fullsend start --request-file <path> --mode full [--foreground] [--json]

# 3. Inspect live or completed/stopped run state from disk (includes warnings, PR URL, merge SHA, stop reason)
skills/full-send/scripts/fullsend status <run-id> [--state-dir <dir>] [--json]

# 4. Crash-safe idempotent resume (automatically resumes in the run's persisted mode without duplicating issues, threads, PRs, or merges)
skills/full-send/scripts/fullsend resume <run-id> [--detach | --foreground] [--allow-issue-retry] \
  [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]

# 5. Render the journal-built final report (Markdown by default, or structured JSON with --json)
skills/full-send/scripts/fullsend report <run-id> [--state-dir <dir>] [--json]
```

**Exit codes** for `start --foreground` and `resume --foreground`:
- `0`: run completed (or detached worker spawned).
- `2`: run stopped cleanly for owner action (`status: "stopped"` — inspect `fullsend report <run-id>`).
- `1`: error, failed preflight/token expiry, or failed stage (`status: "failed"`).

## Pipeline Stages (Full Mode)

In `--mode full`, the driver executes crash-resumable, idempotent stages in order:

1. **`intake`** — Verifies verbatim `request.txt` digest and `0600` permissions; resolves repo root, repo slug, base SHA, and T3 `projectId`.
2. **`issue`** — Files the verbatim request as a GitHub issue via `gh` and verifies its body SHA-256 byte-for-byte.
3. **`preflight`** — Checks `bun`, validates `lock.json` and cross-family constraints, validates live T3 `orchestrator_capabilities`, and checks bearer token expiry.
4. **`key`** — Runs two independent cross-family answer-key writers (`key_writer_a`, `key_writer_b`) on the base commit with zero builder claims. Disagreement stops for the owner (`key_writer_disagreement`).
5. **`build`** — Runs the builder thread to produce a feature branch, commit `head_sha`, and labelled unverified claims.
6. **`proof`** — Runs fixed base-commit proof commands against `head_sha`. Failure routes back through `fix -> proof` up to the configured limit.
7. **`grade`** — Skipped **only** when `key` recorded `skipped_no_contract`. Otherwise grades via `KeytoolGrader` (`keytool.py oracle-grade` / `old-code-grade`) locked to `head_sha`. Failure sends **rule IDs only** to `fix -> proof`.
8. **`sweep`** — Checks whether any tracked `checkpoints.json` contract (`sweep_paths`) requires a regression sweep. Unexplained groups route to `fix -> proof`.
9. **`integrity`** — Runs `test-integrity/scan.py` against `baseSha..headSha`. Clean scans skip the judge; non-empty flags invoke the cross-family `integrity_judge` in an isolated checkout. Any `REPLACE` or `REVERT` routes to `fix -> proof`.
10. **`review` & `arbiter`** — Runs isolated cross-family review rounds (hard 3-round maximum). Builder responds with structured `fix` / `dispute` / `decline`. Disputed blockers go to the strictly third-family `arbiter`. Fixes re-run `proof` -> `grade` -> `sweep` -> `integrity` before the next review round.
11. **`pr`** — Pushes the branch to `origin` (never `upstream`) and idempotently opens or updates the PR with a deterministic journal-built description (verbatim request issue + SHA-256, verification ledger, token warnings, and `"Decisions made for you"`).
12. **`ci_wait`** — Polls PR status checks until completion. Failing checks route through `fix -> proof -> push -> update PR` within the CI fix budget; budget exhaustion or timeout stops cleanly and leaves the PR open.
13. **`merge`** — Confirms the PR is not already merged, then runs `skills/full-send/scripts/gate merge --repo <owner/repo> --pr <N> --method merge` (never `--admin`) and verifies `MERGED` + exact 40-hex `mergeCommitSha`.
14. **`report`** — Emits the final report reconstructed strictly from the journal.

## Builder Rules During a Driven Run

If you are acting as the **builder** inside a driver-managed run:

- Commit clean, minimal fixes on your feature branch and submit structured output matching the schema requested via `t3_submit_output`.
- Label your claims accurately; checkers treat builder claims as unverified and verify them against the verbatim request and repository diff.
- When answering review findings via `t3_submit_output`:
  - Cover **every** finding ID exactly once.
  - For `blocker` findings: `action` **must** be `"fix"` or `"dispute"` (with a non-empty `reason`). Declining a blocker is rejected by schema validation.
  - For `should` and `nit` findings: `action` may be `"fix"`, `"dispute"`, or `"decline"` (`dispute`/`decline` require a non-empty `reason`).
  - Never close a blocker yourself, never re-dispute a blocker already upheld by the arbiter on the same head commit, never ask to skip a required stage, and never record gate receipts directly during a driven run.

## Stop Semantics

The driver stops cleanly (`status: "stopped"`, exit code `2`), leaves any opened PR unmerged, records a structured `run_stopped` entry in `journal.jsonl`, and surfaces the exact owner question in `fullsend status` and `fullsend report` when:

- **Stalled on approval (`stalled_on_approval`):** `t3_thread_wait` times out and `t3_thread_read` reports `pendingRequestCount > 0` or `status === "waiting"`. Approve or answer the pending prompt in T3 Code, then run `fullsend resume <run-id>`.
- **Wait timeout (`wait_timeout`):** A T3 thread wait times out without a pending approval prompt; inspect the thread and run `fullsend resume <run-id>`.
- **Answer-key disagreement (`key_writer_disagreement`):** Cross-family key writers disagree on `contract` vs. `no_contract`.
- **Ambiguity requiring owner (`ambiguous_requires_owner`):** The third-family arbiter rules `ambiguous` and cannot satisfy **all three** auto-decide conditions: (1) `precedent_establishes_reading: true` with a structured `{ kind, reference, behavior }` citation, (2) `reversible: true`, and (3) two distinct model families agree.
- **Hard round or fix limits reached:** `review_round_limit_reached` (3 rounds max), `proof_fix_limit_reached`, `grade_fix_limit_reached`, `sweep_fix_limit_reached`, `integrity_fix_limit_reached`, `ci_fix_limit_reached`, or `ci_wait_timeout`.

## `"Decisions made for you"` Provenance

Every entry under **`## Decisions made for you`** in both the PR body and `fullsend report` is generated **strictly from journal `decision_recorded` events** written by the driver when the third-family arbiter resolves a reversible ambiguity backed by structured precedent and two-family agreement. It is never synthesized from builder memory or free-text summaries.

## Token-Expiry Warnings

The driver inspects the T3 bearer token's `exp` claim during `preflight` and again on long-running `resume`:

- **Within the warning window (default 5 days):** The warning is persisted in the journal (`preflight` / `token_warning_recorded`) and surfaced in `fullsend preflight`, `fullsend status`, the PR body, and `fullsend report`.
- **Expired token:** The driver refuses to start or resume before making MCP calls.

## Merge Gate (`scripts/gate`) & Standalone Fallback

`skills/full-send/scripts/gate` enforces hash-chained receipts under `.git/tstack-gate/<branch>/receipts.jsonl` tied to the exact head commit and diff fingerprint. Every merge—driven or standalone—must pass `gate check` and merge through `gate merge --repo <owner/repo> --pr <N> --method merge` (never `--admin`).

When operating standalone (without `scripts/fullsend`), record all five receipts on the final commit before `gate check` / `gate merge`:

1. `gate record proof -- <command...>`
2. `gate record answer-key (--key <file> --runner "<cmd>" --files <paths...> | --skip-reason "<why>")`
3. `gate record sweep (--dir <work-dir> --new-cmd "<cmd>" | --skip-reason "<why>") --base <branch>`
4. `gate record integrity --base <branch> --author-model <you> [--judge-model <judge> --rulings <file|->]`
5. `gate record review --model <reviewer> --author-model <you> --verdict APPROVE --rounds <n> --reviewed-base <base-sha> --reviewed-head <head-sha>`

## Current Scope vs. Deferred Items

`owner decision 2026-12-03: isolation and anti-tamper deferred`

- **Built and active today:** Local code-controlled driver (`scripts/fullsend`), headless T3 MCP client and stall detection, token-expiry warnings/refusal, cross-family isolated checkers and third-family arbiter, local `KeytoolGrader` (`keytool.py`), local `test-integrity/scan.py` + cross-family judge, local `gh` login for issue and PR filing, `scripts/gate merge --method merge` (never `--admin`), and 100% journal-built reports.
- **Deferred (not yet built):** Dedicated GitHub builder App, GitHub branch rulesets / `integration_id` pinning, GitHub Actions CI referee grading workflow, and automatic outer `correction-loop` rule-PR generation.
