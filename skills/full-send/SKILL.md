---
name: full-send
description: Trigger this if the user says 'full send'.
---

# Full Send

If the user triggered this, they are not watching this thread and want the task completed end-to-end autonomously through a merged PR—or stopped cleanly with a single concrete question if an owner decision is required.

If the user did not explicitly request "full send" in a clear way, do not assume full autonomy.

## Autonomy Grant

When the user triggers `full send`, they grant permission to:

- Run the code-controlled full-send driver (`scripts/fullsend`) from intake through PR filing, CI wait, gate receipt recording, and merge.
- Merge the PR via `scripts/gate merge --method merge` once every gate receipt and CI check passes (never `--admin`).
- Use the test methods needed for direct proof without asking first (still following repo test rules, fixtures, and gates; never bypassing a system/harness approval prompt).

The grant does **not** cover destructive production/data actions, changing things outside the target repo (beyond run state under `~/.local/state/tstack-fullsend`), closing unrelated PRs, pushing to `upstream`, or resolving ambiguous irreversible decisions without the owner.

## Code-Controlled Driver vs. Builder Split

Full-send is orchestrated by the code-controlled driver at `skills/full-send/scripts/fullsend` (backed by `skills/full-send/driver/`). State, verbatim requests, briefs, and the append-only journal live **outside** the target repository (default `~/.local/state/tstack-fullsend/runs/<run-id>/`, mode `0700`/`0600`).

| Responsibility | Owned by Driver (`scripts/fullsend`) | Owned by Builder |
| --- | --- | --- |
| Request capture & issue | Captures verbatim request bytes (`request.txt`, SHA-256) and files/verifies the request issue via `gh` | Reads the verbatim request; never edits `request.txt` or checker briefs |
| Model lock & auth | Validates `lock.json`, cross-family rules, live T3 capabilities, and T3 bearer token expiry before opening MCP sessions | Never chooses checker models or overrides `lock.json` |
| Answer-key & grading | Runs two independent cross-family key writers on base commit (requiring self-contained `oracle_command` runnable from the candidate repo root); skips grading **only** if both independently return `no_contract`; grades with `KeytoolGrader` (`keytool.py`) locked to `head_sha` and returns **rule IDs only** on failure | Implements the change and fixes failing rule IDs; never requests an answer-key skip |
| Proof, sweep & integrity | Runs fixed base-commit proof commands inside a clean detached checkout at `head_sha`, checks `checkpoints.json` `sweep_paths` (executing `gate record sweep` when `--sweep-dir` and `--sweep-new-cmd` are configured), and runs `test-integrity/scan.py` (in a clean detached clone at `head_sha`) + cross-family judge when flags appear | Produces commits on a dedicated feature branch (never `main`, `master`, base, or the remote default branch) and labelled `claims` (treated as unverified by checkers); never weakens tests or fakes receipts |
| Review & disputes | Runs cross-family reviewer in a separate detached clone (bounded by `lock.json`'s `roles.reviewer.maxRounds`, default 3) and third-family arbiter on disputed blockers; carries forward verified settled dismissals only while file blobs are byte-for-byte unchanged | Replies to every finding with structured `fix` / `dispute` / `decline`; never declines a blocker, closes a blocker itself, or re-disputes an upheld blocker on the same head commit |
| PR, CI wait, receipts & merge | Verifies approved review on exact `head_sha`, checks remote default branch and PR ownership before pushing `<head_sha>:refs/heads/<branch>` to `origin`, opens/updates the PR idempotently with a journal-built body, waits for CI checks (re-verifying and re-reviewing CI fix commits), records hash-chained `scripts/gate` receipts on the final head, and merges via `scripts/gate merge --method merge` (never `--admin`) | Fixes CI failures when invoked by the driver; never merges directly |
| Reporting & stops | Detects approval stalls (`stalled_on_approval`), records `run_stopped` + owner question, records the finalized report hash, and renders the report **100% from the journal** via `fullsend report` | Never writes the final `"Decisions made for you"` ledger from prose or memory |

## Driver CLI (`scripts/fullsend`)

Invoke `skills/full-send/scripts/fullsend` by path from the repo (requires `bun` via `$BUN` or `PATH`):

```sh
# 1. Verify bun, lock.json, cross-family routes, live T3 capabilities, and token expiry
skills/full-send/scripts/fullsend preflight [--lock <path>] [--state-dir <dir>] [--mcp-url <url>] [--json]

# 2. Start a run
#    Defaults: --mode skeleton (intake -> issue -> preflight -> ready handoff) and --detach.
#    Pass --mode full for the complete end-to-end pipeline; pass --foreground to run inline.
#    --base-branch sets the PR target branch (default: main).
#    --base-sha overrides the verification base commit (default: local git HEAD; when starting
#    from a feature checkout away from the PR's merge base, pass --base-sha <merge-base-sha>).
#    --proof-cmd sets fixed proof command(s) when the base commit has no scripts/check.py.
#    --grade-* configures KeytoolGrader when answer-key grading is required:
#      oracle-grade needs --grade-runner + (--grade-inputs OR --grade-input-gen, mutually exclusive).
#      old-code-grade also needs --grade-mode old-code-grade --grade-base-runner <cmd>.
#    --sweep-dir and --sweep-new-cmd configure automatic `gate record sweep` when checkpoints.json applies.
skills/full-send/scripts/fullsend start ["<request>" | --request-file <path>] \
  [--mode full|skeleton] [--base-branch <branch>] [--base-sha <sha>] \
  [--proof-cmd <cmd>...] \
  [--grade-mode oracle-grade|old-code-grade] [--grade-runner <cmd>] [--grade-base-runner <cmd>] \
  [--grade-inputs <path> | --grade-input-gen <cmd>] \
  [--sweep-dir <dir> --sweep-new-cmd <cmd>] \
  [--detach | --foreground] [--repo <owner/repo>] [--repo-root <dir>] \
  [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]

# 3. Inspect live, stopped, failed, or completed run state from disk (warnings, PR URL, merge SHA, stop reason)
skills/full-send/scripts/fullsend status <run-id> [--state-dir <dir>] [--json]

# 4. Crash-safe idempotent resume (defaults to --foreground; automatically uses the run's persisted mode,
#    proof commands, and grade config without duplicating issues, threads, pending fixes, PRs, or merges)
skills/full-send/scripts/fullsend resume <run-id> [--detach | --foreground] [--allow-issue-retry] \
  [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]

# 5. Render the journal-built final report on demand (Markdown by default, or structured JSON with --json)
skills/full-send/scripts/fullsend report <run-id> [--state-dir <dir>] [--json]
```

**Defaults & exit codes:**
- `start` defaults to `--mode skeleton` and `--detach` (note: skeleton mode still files the verbatim request issue and launches an `approval-required` ready-handoff T3 thread). Pass `--mode full` for the complete pipeline.
- `resume` defaults to `--foreground`.
- Foreground `start` / `resume` prints a one-line status summary (or status JSON with `--json`); run `fullsend report <run-id>` to render the full Markdown or JSON report.
- Exit codes for foreground `start` / `resume`:
  - `0`: run completed (or detached worker spawned).
  - `2`: run stopped cleanly for owner action (`status: "stopped"` — inspect `fullsend report <run-id>`).
  - `1`: error, failed preflight/token expiry, failed stage, or skeleton `wait_timeout` (`status: "failed"`).

## Pipeline Stages (`--mode full`)

In `--mode full`, the driver executes crash-resumable, idempotent stages in order:

1. **`intake`** — Verifies verbatim `request.txt` digest and `0600` permissions; resolves repo root, repo slug, base SHA, and T3 `projectId`.
2. **`issue`** — Files the verbatim request as a GitHub issue via `gh` and verifies its body SHA-256 byte-for-byte.
3. **`preflight`** — Checks `bun`, validates `lock.json` and cross-family constraints, checks T3 bearer token expiry before opening MCP sessions, and validates live T3 `orchestrator_capabilities`.
4. **`key`** — Runs two independent cross-family answer-key writers (`key_writer_a`, `key_writer_b`) on the base commit with zero builder claims. Any returned `oracle_command` must be self-contained and runnable from the candidate repo root (not dependent on files created only in the ephemeral checker checkout). Disagreement stops for the owner (`key_writer_disagreement`).
5. **`build`** — Runs the builder thread to produce a dedicated feature branch (never `main`, `master`, `baseBranch`, or `origin`'s default branch), commit `head_sha`, and labelled unverified claims.
6. **`proof`** — Runs fixed base-commit proof commands (`--proof-cmd` or `scripts/check.py` resolved from `baseSha`) inside a clean detached checkout at `head_sha`. If no proof command exists at base and none was configured, stops cleanly (`proof_command_required`). Failures route through a journaled durable `fix -> proof` loop up to the configured limit.
7. **`grade`** — Skipped **only** when `key` recorded `skipped_no_contract`. Otherwise the driver verifies the builder's tracked runner shim on committed `head_sha`, derives the effective `KeytoolGrader` plan automatically from the locked key and entry point (no `--grade-*` flags required; explicit `--grade-mode`, `--grade-runner`, `--grade-base-runner`, `--grade-inputs`, or `--grade-input-gen` flags remain optional overrides), and validates the strict `keytool.py --json` receipt locked to `head_sha`. Failure sends **rule IDs only** (`failing_rules`) to `fix -> proof`.
8. **`sweep`** — Inspects tracked `checkpoints.json` contracts (`sweep_paths`) against `baseSha..headSha`. Skips when no contract applies; when a contract requires a sweep, executes `gate record sweep` with `--sweep-dir` and `--sweep-new-cmd` (or stops cleanly with `sweep_adapter_required` if not configured).
9. **`integrity`** — Runs `test-integrity/scan.py` inside a clean detached checkout pinned to `head_sha` (accepting exit `0` clean or `1` flagged). Clean scans skip the judge; non-empty flags invoke the cross-family `integrity_judge` and require exact 1-to-1 ruling coverage for every scanned flag ID (including suffixed IDs such as `T-xxxxxxxx-2`). Any `REPLACE` or `REVERT` routes to `fix -> proof`.
10. **`review` & `arbiter`** — Runs cross-family review rounds in a separate detached clone (bounded by `lock.json`'s `roles.reviewer.maxRounds`, default 3). Builder responds with structured `fix` / `dispute` / `decline`. Disputed blockers go to the strictly third-family `arbiter`. Fixes re-run `proof -> grade -> sweep -> integrity` before the next review round.
11. **`pr`** — Verifies approved review on the exact `head_sha`, checks that `branch` is not `origin`'s default branch and has no unrelated open PR on `origin`, verifies local branch tip equals `head_sha`, pushes `<head_sha>:refs/heads/<branch>` strictly to `origin` (never `upstream`), and idempotently opens or updates the PR (matching exact origin owner/repo, branch, base branch, and durable `<!-- fullsend-run-id: ... -->` marker) with a deterministic journal-built body.
12. **`ci_wait`** — Polls PR status checks on the exact `head_sha` (requiring `headRefOid === head_sha` and non-empty completed checks before reporting green). Failing checks route through durable `fix -> proof -> grade -> sweep -> integrity -> review -> push -> update PR` within the CI fix budget; budget exhaustion or timeout stops cleanly and leaves the PR open.
13. **`merge`** — Revalidates PR identity, distinguishes a prior gate dispatch from an externally observed merge on `head_sha`, records all five hash-chained `scripts/gate` receipts on `head_sha` (including `oracle-grade`/`old-code-grade` answer-key receipts and `checkpoints.json` sweep receipts via `ShellGateRecorder`), verifies local `HEAD === head_sha`, runs `skills/full-send/scripts/gate merge --repo <owner/repo> --pr <N> --method merge` (never `--admin`), stops cleanly with `approval_required` if GitHub branch protection requires a missing approval, and confirms `MERGED` + exact 40-hex `mergeCommitSha`.
14. **`report`** — Clears any prior resumable stop, marks the run completed, and hashes the finalized journal-built report snapshot (recovering any missing final report hash on resume; rendered on demand with `fullsend report <run-id>`).

## Builder Rules During a Driven Run

If you are acting as the **builder** inside a driver-managed run:

- Work on a dedicated feature branch (never commit directly to `main`, `master`, or the target base branch), commit clean minimal fixes, and submit structured output matching the schema requested via `t3_submit_output`.
- Label your claims accurately; checkers treat builder claims as unverified and verify them against the verbatim request and repository diff.
- When answering review findings via `t3_submit_output`:
  - Cover **every** finding ID exactly once.
  - For `blocker` findings: `action` **must** be `"fix"` or `"dispute"` (with a non-empty `reason`). Declining a blocker is rejected by schema validation.
  - For `should` and `nit` findings: `action` may be `"fix"`, `"dispute"`, or `"decline"` (`dispute`/`decline` require a non-empty `reason`).
  - Never close a blocker yourself, never re-dispute a blocker already upheld by the arbiter on the same head commit, never ask to skip a required stage, and never record gate receipts directly during a driven run.

## Stop Semantics & Recovery

The driver stops cleanly (`status: "stopped"`, exit code `2`), leaves any opened PR unmerged, records a structured `run_stopped` entry in `journal.jsonl`, and surfaces the exact owner question in `fullsend status` and `fullsend report`.

**Resumable stops** (`fullsend resume <run-id>` reattaches to the saved thread / pending fix without re-counting failures or launching duplicates):
- **Stalled on approval (`stalled_on_approval`):** `t3_thread_wait` timed out and `t3_thread_read` reported `pendingRequestCount > 0` or `status === "waiting"`. Approve or answer the pending prompt in T3 Code, then run `fullsend resume <run-id>`.
- **Wait timeout (`wait_timeout`, full mode):** A T3 thread wait timed out without a pending approval prompt; inspect the thread and run `fullsend resume <run-id>`. (In `--mode skeleton`, a non-approval wait timeout exits `1` as `failed` and remains resumable via `fullsend resume`.)
- **GitHub approval required (`approval_required`):** `gate merge` reported a missing required GitHub approval (`reviewDecision REVIEW_REQUIRED`). Approve the PR on GitHub, then run `fullsend resume <run-id>`.
- **Token expired mid-run (`token_expired`):** The active T3 bearer token expired before an MCP RPC (preserving any in-progress checker thread and detached checkout). Re-authenticate headless T3 credentials, then run `fullsend resume <run-id>`.

**Terminal stops** (calling `fullsend resume` returns the saved `stopped` state unchanged; resolve the issue or supply missing config and start a new run):
- **Answer-key disagreement (`key_writer_disagreement`):** Cross-family key writers disagreed on `contract` vs. `no_contract`.
- **Ambiguity requiring owner (`ambiguous_requires_owner`):** The third-family arbiter ruled `ambiguous` without satisfying **all three** auto-decide conditions: (1) `precedent_establishes_reading: true` with a structured `{ kind, reference, behavior }` citation, (2) `reversible: true`, and (3) two distinct model families agree.
- **Missing required CLI verification config:** `proof_command_required`, `grade_config_required`, or `sweep_adapter_required`.
- **Hard round or fix limits reached:** `review_round_limit_reached` (bounded by `lock.json`'s `roles.reviewer.maxRounds`, default 3), `proof_fix_limit_reached`, `grade_fix_limit_reached`, `sweep_fix_limit_reached`, `integrity_fix_limit_reached`, `ci_fix_limit_reached`, or `ci_wait_timeout`.

## `"Decisions made for you"` Provenance

Every entry under **`## Decisions made for you`** in both the PR body and `fullsend report` is generated **strictly from journal `decision_recorded` events** written by the driver when the third-family arbiter resolves a reversible ambiguity backed by structured precedent and two-family agreement. It is never synthesized from builder memory or free-text summaries.

## Token-Expiry Handling

The driver decodes and checks the T3 bearer token's `exp` claim **before** initializing any MCP session during `preflight`, `start`, and `resume`, and before every MCP RPC during long-running runs:

- **Expired token:** Refused immediately before any MCP call.
- **Within the warning window (default 5 days):** Persisted once per `(tokenSid, tokenExpiresAt)` in the journal and surfaced in `fullsend preflight`, `fullsend status`, the PR body, and `fullsend report`.
- **Refreshed token:** Re-authenticating to a new healthy session updates `tokenSid`/`tokenExpiresAt` in the journal and clears stale warnings from the prior session ID.

## Merge Gate (`scripts/gate`) & Standalone Fallback

`skills/full-send/scripts/gate` enforces hash-chained receipts under `<git-common-dir>/tstack-gate/<branch-with-/-replaced-by-__>/receipts.jsonl` tied to the exact head commit and diff fingerprint. Every merge—driven or standalone—must pass `gate check` and merge through `gate merge --repo <owner/repo> --pr <N> --method merge` (never `--admin`).

When operating standalone (without `scripts/fullsend`)—or when completing a run that stopped for missing config—record all five receipts on the final commit before `gate check` / `gate merge`:

1. `gate record proof -- <command...>`
2. `gate record answer-key (--key <file> --runner "<cmd>" --files <paths...> | --grade-mode oracle-grade|old-code-grade ... | --skip-reason "<why>")`
3. `gate record sweep (--dir <work-dir> --new-cmd "<cmd>" | --skip-reason "<why>") --base <branch>`
4. `gate record integrity --base <branch> --author-model <you> [--judge-model <judge> --rulings <file|->]`
5. `gate record review --model <reviewer> --author-model <you> --verdict APPROVE --rounds <n> --reviewed-base <base-sha> --reviewed-head <head-sha>`

## Current Scope vs. Deferred Items

`owner decision 2026-12-03: isolation and anti-tamper deferred`

- **Built and active today:** Local code-controlled driver (`scripts/fullsend`), headless T3 MCP client and stall detection, pre-MCP token-expiry refusal and warnings, separate local detached git checkouts (with remotes removed and temporary T3 projects) for checkers and `test-integrity/scan.py`, third-family arbiter, local `KeytoolGrader` (`keytool.py`), local `gh` login for issue and PR filing, `ShellGateRecorder` + `scripts/gate merge --method merge` (never `--admin`), and 100% journal-built reports.
- **Deferred (not yet built):** OS/container/process isolation and anti-tamper sandboxing, dedicated GitHub builder App, GitHub branch rulesets / `integration_id` pinning, GitHub Actions CI referee grading workflow, and automatic outer `correction-loop` rule-PR generation.
