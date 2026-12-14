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
| Answer-key & grading | Runs two independent cross-family key writers on base commit using the strict contract vs. no-contract rule; routes contract/no-contract or spec splits to the third-family arbiter (never unilaterally skipping); skips grading **only** on unanimous `no_contract` or an arbitrated `no_contract` ruling; grades with `KeytoolGrader` (`keytool.py`) locked to `head_sha` and returns **rule IDs only** on failure | Implements the change and fixes failing rule IDs; never requests an answer-key skip |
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
#    Runs the full end-to-end pipeline; defaults to --detach (pass --foreground to run inline).
#    --base-branch sets the PR target branch (default: main).
#    --base-sha overrides the verification base commit (default: local git HEAD; when starting
#    from a feature checkout away from the PR's merge base, pass --base-sha <merge-base-sha>).
#    --proof-cmd sets fixed proof command(s) when the base commit has no scripts/check.py.
#    --sweep-dir and --sweep-new-cmd configure automatic `gate record sweep` when checkpoints.json applies.
skills/full-send/scripts/fullsend start ["<request>" | --request-file <path>] \
  [--base-branch <branch>] [--base-sha <sha>] \
  [--proof-cmd <cmd>...] \
  [--sweep-dir <dir> --sweep-new-cmd <cmd>] \
  [--detach | --foreground] [--repo <owner/repo>] [--repo-root <dir>] \
  [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]

# 3. Inspect live, stopped, failed, or completed run state from disk (warnings, PR URL, merge SHA, stop reason)
skills/full-send/scripts/fullsend status <run-id> [--state-dir <dir>] [--json]

# 4. Crash-safe idempotent resume (defaults to --foreground; automatically uses the run's persisted mode,
#    proof commands, and sweep config without duplicating issues, threads, pending fixes, PRs, or merges).
#    Every Stop is resumable: pass --answer/--answer-file for owner/ambiguity stops, --extend-limit <N>
#    for limit stops, or --proof-cmd / --sweep-* for missing-config stops.
skills/full-send/scripts/fullsend resume <run-id> \
  [--answer <text> | --answer-file <path>] [--extend-limit <N>] \
  [--proof-cmd <cmd>...] \
  [--sweep-dir <dir> --sweep-new-cmd <cmd>] \
  [--detach | --foreground] [--allow-issue-retry] \
  [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]

# 5. Render the journal-built final report on demand (Markdown by default, or structured JSON with --json)
skills/full-send/scripts/fullsend report <run-id> [--state-dir <dir>] [--json]
```

**Defaults & exit codes:**
- `start` runs the full end-to-end pipeline and defaults to `--detach` (pass `--foreground` to run inline).
- `resume` defaults to `--foreground`.
- Foreground `start` / `resume` prints a one-line status summary (or status JSON with `--json`); run `fullsend report <run-id>` to render the full Markdown or JSON report.
- Exit codes for foreground `start` / `resume`:
  - `0`: run completed (or detached worker spawned).
  - `2`: run stopped cleanly for owner action (`status: "stopped"` — inspect `fullsend report <run-id>`).
  - `1`: error or refused preflight/CLI invocation.

## Pipeline Stages

The driver executes crash-resumable, idempotent stages in order:

1. **`intake`** — Verifies verbatim `request.txt` digest and `0600` permissions; resolves repo root, repo slug, base SHA, and T3 `projectId`.
2. **`issue`** — Files the verbatim request as a GitHub issue via `gh` and verifies its body SHA-256 byte-for-byte.
3. **`preflight`** — Checks `bun`, validates `lock.json` and cross-family constraints, checks T3 bearer token expiry before opening MCP sessions, and validates live T3 `orchestrator_capabilities`.
4. **`key`** — Runs two independent cross-family answer-key writers (`key_writer_a`, `key_writer_b`) **in parallel** on the base commit with zero builder claims under the strict contract vs. no-contract rule (a change has a contract if you can name its inputs and expected outputs or observable effects, even when no entry point exists yet; `no_contract` is only for docs/prose, pure config/formatting, or one-line edits with no behavior change). Unanimous `no_contract` skips grading; a contract/no-contract split or entry-point/rule disagreement routes to the third-family `arbiter` (which rules `select_a`/`select_b`/`synthesize`, `no_contract` with rationale on a split, or `ambiguous` -> stops as `key_spec_ambiguous` for owner `--answer`). Phase 4b oracle authoring also runs both writers in parallel.
5. **`build`** — Runs the builder thread to produce a dedicated feature branch (never `main`, `master`, `baseBranch`, or `origin`'s default branch), commit `head_sha`, and labelled unverified claims. When the answer key locked rules, the builder brief states the feature test budget (`S` 1–3 rules: `1 journey + 1 test`; `M` 4–7 rules: `1 + 2`; `L` 8+ rules: `1 + 4`, the cap) and instructs the builder to pick the most important tests.
6. **`proof`** — Runs fixed base-commit proof commands (`--proof-cmd` or `scripts/check.py` resolved from `baseSha`) inside a clean detached checkout at `head_sha`. If no proof command exists at base and none was configured, stops cleanly (`proof_command_required`). Failures route through a journaled durable `fix -> proof` loop up to the configured limit.
7. **`grade`** — Skipped **only** when `key` recorded `skipped_no_contract`. Otherwise the driver verifies the builder's tracked runner shim on committed `head_sha`, derives the effective `KeytoolGrader` plan automatically from the locked key and entry point (there are no grade flags; a key writer that returns `contract` without an entry point gets a validation repair turn), and validates the strict `keytool.py --json` receipt locked to `head_sha`. Failure sends **rule IDs only** (`failing_rules`) to `fix -> proof`.
8. **`sweep`** — Inspects tracked `checkpoints.json` contracts (`sweep_paths`) against `baseSha..headSha`. Skips when no contract applies; when a contract requires a sweep, executes `gate record sweep` with `--sweep-dir` and `--sweep-new-cmd` (or stops cleanly with `sweep_adapter_required` if not configured).
9. **`integrity`** — Runs `test-integrity/scan.py` inside a clean detached checkout pinned to `head_sha` (accepting exit `0` clean or `1` flagged). Clean scans skip the judge; non-empty flags invoke the cross-family `integrity_judge` (which may not request adding more tests) and require exact 1-to-1 ruling coverage for every scanned flag ID (including suffixed IDs such as `T-xxxxxxxx-2`). Any `REPLACE` or `REVERT` routes to `fix -> proof`.
10. **`review` & `arbiter`** — Runs cross-family review rounds in a separate detached clone (bounded by `lock.json`'s `roles.reviewer.maxRounds`, default 3; reviewers may not request adding more tests). Builder responds with structured `fix` / `dispute` / `decline`. Disputed blockers go to the strictly third-family `arbiter`. Fixes re-run `proof -> grade -> sweep -> integrity` before the next review round.
11. **`pr`** — Verifies approved review on the exact `head_sha`, checks that `branch` is not `origin`'s default branch and has no unrelated open PR on `origin`, verifies local branch tip equals `head_sha`, pushes `<head_sha>:refs/heads/<branch>` strictly to `origin` (never `upstream`), and idempotently opens or updates the PR (matching exact origin owner/repo, branch, base branch, and durable `<!-- fullsend-run-id: ... -->` marker) with a deterministic journal-built body.
12. **`ci_wait`** — Polls PR status checks on the exact `head_sha` (requiring `headRefOid === head_sha` and non-empty completed checks before reporting green). Failing checks route through durable `fix -> proof -> grade -> sweep -> integrity -> review -> push -> update PR` within the CI fix budget; budget exhaustion or timeout stops cleanly and leaves the PR open.
13. **`merge`** — Revalidates PR identity, distinguishes a prior gate dispatch from an externally observed merge on `head_sha`, records all five hash-chained `scripts/gate` receipts on `head_sha` (including `oracle-grade`/`old-code-grade` answer-key receipts and `checkpoints.json` sweep receipts via `ShellGateRecorder`), verifies local `HEAD === head_sha`, and merges (for unlocked repos via `skills/full-send/scripts/gate merge --repo <owner/repo> --pr <N> --method merge`; for locked repos via `scripts/gate check --locked --json` followed by a driver-side `PUT /repos/{o}/{r}/pulls/{n}/merge` using the `fullsend-gate` GitHub App token, never `--admin`). Stops cleanly with `approval_required` if GitHub branch protection requires a missing approval, and confirms `MERGED` + exact 40-hex `mergeCommitSha`.
14. **`correction`** — Automatically scans the current run journal and prior runs for the same repository under `stateDir/runs/` for repeated mistakes: any `test-integrity` `REVERT` ruling in the current run, or `>= 3` same-category findings accumulated within the run or across runs (excluding arbiter-dismissed and out-of-scope findings, deduped against prior routed handoffs, and capped per run). When zero candidates match, skips with zero LLM calls; otherwise automatically hands off the structured candidates to `correction-loop` to route each candidate (project rule PR, universal `b-stack` rule PR, `already_covered`, or `listed_only`), **never merging any rule PR** and never modifying the PR that just merged.
15. **`report`** — Clears any prior resumable stop, marks the run completed, and hashes the finalized journal-built report snapshot (including any `correction-loop` candidates and PRs; recovering any missing final report hash on resume; rendered on demand with `fullsend report <run-id>`).

## Locked Repositories & Driver Config

Repositories listed in `lockedRepos` merge **only through the full-send driver** — `scripts/gate merge` refuses in locked mode (whether the repo is listed in `lockedRepos` or `--locked` is passed) before calling `gh pr merge`.

- **Config file:** `~/.config/tstack-fullsend/config.json` (override with `FULLSEND_CONFIG_PATH`). A missing file defaults to `lockedRepos: []` and no App; an existing file with invalid JSON or shape is an error.
  ```json
  {
    "lockedRepos": ["owner/repo"],
    "githubApp": {
      "appId": "6129911",
      "installationId": "<installation-id>",
      "privateKeyPath": "/Users/<you>/.config/fullsend/fullsend-gate.private-key.pem"
    }
  }
  ```
- **App credentials:** `FULLSEND_GITHUB_APP_ID`, `FULLSEND_GITHUB_APP_INSTALLATION_ID`, and `FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH` override the file values. `privateKeyPath` must be an absolute path (`~` is not expanded), mode `0600`, and located outside any git repository. The installation token is minted in-memory inside the driver process only and is never written to disk, logs, or passed to `scripts/gate`.

## Run Reports to T3 (`fullsend_run_report`)

When `fullsend start` sees a non-empty `T3CODE_THREAD_ID`, it persists that value as the run's `originThreadId` (never changed on resume, and never set on split child runs) and reports run lifecycle state to T3 via the headless MCP tool `fullsend_run_report`:

- **`started`**: sent synchronously by `fullsend start` before returning (detached) or before `runPipeline` runs (foreground), and again by `fullsend resume` when the resume actually proceeds to run the pipeline (using the recorded `originThreadId`, never the resuming shell's thread id). Resumes that stay stopped or find the run already completed send nothing; the detached `_run` worker does not re-send `started`.
- **`heartbeat`**: sent every 10 minutes while `runPipeline` is running (both detached and foreground), with an unref'd timer that is cleared on every exit path.
- **`stopped`**: sent when `runPipeline` stops (carrying the owner question) or exits with an unhandled error (carrying the error message and the `fullsend resume <run-id>` command).
- **`completed`**: sent when the run completes.
- **`refused`**: sent before any run exists (with a question and no `runId`) when a pre-run check refuses and `T3CODE_THREAD_ID` is set.

Every report call has a 10-second timeout. A failed or timed-out report (including unknown tool or unreachable T3) is recorded as a warning (deduplicated to at most one journal entry per distinct failure reason per worker process, or written to stderr for pre-run `refused`) and never fails, stops, or delays the run. Runs started without `T3CODE_THREAD_ID` and split child runs send no reports and open no MCP connection for reporting.
- **`scripts/gate check --locked`:** accepts `mergeStateStatus == BLOCKED` only when `mergeable == MERGEABLE`, `reviewDecision` is neither `REVIEW_REQUIRED` nor `CHANGES_REQUESTED`, and every other gate check passes (still rejecting `BEHIND`, `DIRTY`, `DRAFT`, and `UNKNOWN`, retrying `mergeable == UNKNOWN` 3 times before failing).
- **Unlocked repos:** any repo not in `lockedRepos` keeps the standard `scripts/gate merge` path unchanged.

## Builder Rules During a Driven Run

If you are acting as the **builder** inside a driver-managed run:

- Work on a dedicated feature branch (never commit directly to `main`, `master`, or the target base branch), commit clean minimal fixes, and submit structured output matching the schema requested via `t3_submit_output`.
- Label your claims accurately; checkers treat builder claims as unverified and verify them against the verbatim request and repository diff.
- When answering review findings via `t3_submit_output`:
  - Cover **every** finding ID exactly once.
  - For `blocker` findings: `action` **must** be `"fix"` or `"dispute"` (with a non-empty `reason`). Declining a blocker is rejected by schema validation.
  - For `should` and `nit` findings: `action` may be `"fix"`, `"dispute"`, or `"decline"` (`dispute`/`decline` require a non-empty `reason`).
  - Never close a blocker yourself, never re-dispute a blocker already upheld by the arbiter on the same head commit, never ask to skip a required stage, and never record gate receipts directly during a driven run (except `gate record bugfix-test` on your final commit when mechanically verifying a bug-fix test outside the feature budget).

## Stop Semantics & Recovery

The driver stops cleanly (`status: "stopped"`, exit code `2`), leaves any opened PR unmerged, records a structured `run_stopped` entry in `journal.jsonl`, and surfaces the exact owner question in `fullsend status` and `fullsend report`.

**Every Stop is resumable** through `fullsend resume <run-id>` (each resumption records a durable `stop_resumed` journal entry tied to the stop's sequence number without re-running completed stages or duplicating side effects):

- **Transient / external stops (resume bare with `fullsend resume <run-id>`):**
  - `stalled_on_approval`: approve or answer the pending prompt in T3 Code, then run `fullsend resume <run-id>`.
  - `wait_timeout`: per-wait timeouts act as polling intervals and **automatically re-wait** while the thread is still working (with `pendingRequestCount === 0`), while preserving a resumable `wait_timeout` stop if a run completes without submitting required structured output and the thread is idle.
  - `checker_runaway`: checkers enforce two runaway caps from `lock.json` (`checkerCaps.noProgressTimeoutMs`: 15 minutes with no new timeline items; `checkerCaps.wallTimeoutMs`: 60 minutes wall time). On the first cap hit, the driver interrupts that checker's thread by its own `threadId` only (`t3_thread_interrupt`), cleans up its temp project/checkout, records `checker_capped`, and retries once on a fresh thread. A second cap hit interrupts and cleans up the retry thread and stops cleanly with `checker_runaway`; inspect and run `fullsend resume <run-id>`.
  - `checker_no_output`: trusts T3's own `t3_thread_wait` / `outputSchema` output receipt as the source of truth for submission. When any checker ends its turn without valid accepted output, the driver journals the last assistant message (~2 KB), sends one fixed repair turn in the same thread (including any verbatim schema validation error), and if still missing/invalid keeps the failed checker's project for inspection and runs a single fresh-thread retry. If the retry also ends without valid output, the driver keeps the project, journals the failure and last assistant message, and stops cleanly with `checker_no_output`; inspect and run `fullsend resume <run-id>`.
  - `approval_required`: approve the PR on GitHub, then run `fullsend resume <run-id>`.
  - `token_expired`: re-authenticate headless T3 credentials, then run `fullsend resume <run-id>`.
  - `ci_wait_timeout` / `github_api_error`: retry CI polling and merge via `fullsend resume <run-id>`.
- **Ambiguity / owner-decision stops (resume with `--answer "<decision>"` or `--answer-file <path>`):**
  - `key_spec_ambiguous` (and legacy `key_writer_disagreement`): re-runs the `key` stage with the owner's authoritative clarification appended after the brief separator (leaving `request.txt` unchanged).
  - `ambiguous_requires_owner`, `no_fixes_for_changes_verdict`: records the owner's ruling, applies it via a durable builder fix, re-verifies, and runs follow-up review with the owner's ruling in context.
- **Missing configuration stops (resume with the missing config flags):**
  - `proof_command_required`: resume with `--proof-cmd "<command>"`.
  - `sweep_adapter_required`: resume with `--sweep-dir <dir> --sweep-new-cmd "<cmd>"`.
- **Round or fix limit stops (resume with `--extend-limit <N>` and/or `--answer "<guidance>"`):**
  - `review_round_limit_reached`, `proof_fix_limit_reached`, `grade_fix_limit_reached`, `sweep_fix_limit_reached`, `integrity_fix_limit_reached`, `ci_fix_limit_reached`, and `fix_proof_failed`: extends the stage's budget by `N` (or applies the owner's `--answer` and grants at least 1 follow-up round) and continues from the stopped head without double-counting prior failures.
- Calling bare `fullsend resume <run-id>` without the required `--answer`, `--extend-limit`, or config flag leaves the run `stopped` (exit `2`) with the exact owner question intact.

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
   - `--rounds` is tracked per PR (`gate check` uses the highest one recorded). Past round 3 a plain `APPROVE` no longer counts: `gate check` fails the review until an arbiter receipt is recorded on the current head.
   - `gate record review --arbiter --rulings <file|-> --model <reviewer> --author-model <you> --rounds <n> --reviewed-base <base-sha> --reviewed-head <head-sha>` takes a third-family arbiter's JSON (`{"model": M, "findings": [{"id", "ruling": "in_scope"|"out_of_scope", "reason"}]}`, one entry per open finding) and stores the rulings.
   - The arbiter receipt passes only when zero findings are ruled `in_scope`; otherwise it records `CHANGES` and exits 1. Pick the arbiter from the remaining family, one that is neither the author's nor any reviewer's (for a Claude author with a Sol reviewer: `gemini-4-neon`).
   - A driven run's receipt carries `--run-dir <run>` instead (the driver passes it): its ceiling is the run journal's review `hardCapRounds`, and each round past 3 must have had strictly fewer in-scope blockers than the round before.
6. `gate record bugfix-test --test <path::name|name> [--base <branch>] -- <command...>` — optional: exempts an added bug-fix test from the feature test budget (`S` 1–3 rules: `1 journey + 1 test`; `M` 4–7: `1 + 2`; `L` 8+: `1 + 4`) by mechanically verifying that it **fails on base** (with only the test overlaid onto base production code) and **passes on head**. `gate check` fails when added journeys or non-bugfix tests exceed the budget.
7. `gate record canary` — required on PRs touching `skills/full-send/driver/`, `skills/full-send/scripts/`, `skills/answer-key/`, or `skills/test-integrity/`. Runs the deterministic Tier 1 replay canary (`skills/full-send/scripts/replay-canary`: fixture repo + local bare remote + real `keytool.py`, `scan.py`, and `scripts/gate` + replayed model turns on recorded T3 capabilities, in both `standard` and `moving_base` variants) and requires both variants to reach `merge_recorded`.

## Shared Enforcement Hook & Harness Installer (L5)

`skills/full-send/scripts/fullsend-hook` is a single self-contained POSIX `/bin/sh` + Python 3 stdlib hook script shared across Claude Code, Grok, Codex, and Antigravity (`fullsend-hook --harness <claude|codex|antigravity>`, reading the harness JSON event payload on stdin). It acts as an early redirect to `scripts/fullsend start` rather than a global lock on normal work:

- **What it blocks and where:** enforces **only in marked or tagged threads/sessions** (never blocking in unmarked threads). When enforced, `PreToolUse` blocks shell calls that invoke:
  - `gh pr create` or `gh pr merge`
  - `gh api` write calls (non-`GET`/`HEAD`/`OPTIONS` methods, mutation flags/fields, or GraphQL mutations) targeting `/pulls` (`repos/<owner>/<repo>/pulls`) or `/merge` (`repos/<owner>/<repo>/pulls/<n>/merge`)
  - `git push` targeting the repository's default branch (including implicit current-branch pushes when `HEAD` is on the default branch, matching `:` / `+:`, `--all`, `--mirror`, and default-branch refspecs)
- **State lookup inside T3 (`T3CODE_MANAGED=1`):**
  - `UserPromptSubmit` is ignored when `T3CODE_MANAGED=1` (prompt marking is server-owned inside T3).
  - State is read exclusively from `~/.t3/fullsend/<threadId>.json` (`{ "fullSend": boolean, "role": string|null, "runId": string|null, "status": string|null }`), checking `~/.t3/fullsend/<T3CODE_THREAD_ID>.json` first when `T3CODE_THREAD_ID` is set, then falling back to `~/.t3/fullsend/by-session/<nativeId>.json` using the hook payload's session/conversation ID.
  - A thread is enforced when `fullSend` is `true` or `role` is a non-blank string. A **missing** file means **unmarked** (allow); an **unreadable or contract-invalid** file means **block** (fail closed).
- **Session marking outside T3 (`T3CODE_MANAGED` unset / not `"1"`):**
  - Sessions with a non-blank `FULLSEND_RUN_ID` environment variable are skipped (treated as unmarked) so driver-spawned child runs are not double-marked as standalone sessions.
  - On `UserPromptSubmit` (Claude, Grok, Codex), a prompt containing `"full send"` as its own sentence or line writes an owner-only (`0600`) session mark under `<state dir>/hook-sessions/` (`0700` directories, where `<state dir>` is `$FULLSEND_STATE_DIR` if set, else `~/.local/state/tstack-fullsend`).
  - A prompt containing `"cancel full send"` as its own sentence or line removes the session mark.
  - An active mark also clears automatically when a standalone root driver run (`<state dir>/runs/*/journal.jsonl` without `originThreadId` or `splitParent`) created at or after the mark's `markedAt` timestamp records `run_completed`.
- **Fail-closed rule:**
  - Any internal error, malformed stdin/command syntax failure in an enforced thread/session, or unreadable/corrupt state or session-mark file fails closed (blocks). Unmarked threads/sessions never block.
  - For `--harness antigravity` (where user `hooks.json` hooks fail open on non-zero exit codes), the hook always exits `0` and emits an explicit JSON decision on stdout (`{"decision":"deny","reason":"..."}` on policy blocks and fail-closed errors; `{"decision":"allow"}` when allowing). For `--harness claude` and `--harness codex`, blocks emit `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}`.

### Installing and Updating Harness Hooks (`scripts/fullsend-install-hooks`)

Run the standalone POSIX `/bin/sh` + Python 3 stdlib installer (safe with `PATH=/usr/bin:/bin`; requires no `bun`, `node`, or `jq`):

```sh
skills/full-send/scripts/fullsend-install-hooks \
  [--home <dir>] \
  [--codex-shadow-home <dir>] \
  [--antigravity-profile <dir>]...
```

- **Flags:**
  - `--home <dir>` — base home directory used to resolve every path read or written (defaults to `$HOME`; never reads or writes the real account home when pointed elsewhere).
  - `--codex-shadow-home <dir>` — explicit path to the separate Codex home T3 Code runs Codex with, overriding default T3 discovery.
  - `--antigravity-profile <dir>` (repeatable) — explicit Antigravity profile directory to wire in addition to discovered profiles; an existing directory passed explicitly is always written even if `config/` has neither `hooks.json` nor `mcp_config.json`.
- **What it writes per harness (in place, atomic, idempotent):**
  - Registers the resolved absolute path of `skills/full-send/scripts/fullsend-hook` beside the installer (`<resolved_hook> --harness <name>`) in place without copying or symlinking the script, while preserving every unrelated setting and existing hook:
  - **Claude & Grok (`<home>/.claude/settings.json`):** creates the file if absent and writes one shared registration (`--harness claude`) with `UserPromptSubmit` and `PreToolUse` (`matcher: "Bash|run_terminal_command"`, `onFailure: "block"`). Grok uses this registration through its `~/.claude/settings.json` compatibility; nothing is written to `~/.grok` so the hook never fires twice.
  - **Codex (`$CODEX_HOME` if set, else `<home>/.codex`):** skipped with a printed note if the target Codex home directory does not exist. Otherwise writes `UserPromptSubmit` and `PreToolUse` (`matcher: "Bash"`, `--harness codex`) into `<codex_home>/hooks.json` and writes the matching `[hooks.state."<canonical_codex_home>/hooks.json:<event>:<group>:<hook>"]` `trusted_hash = "sha256:..."` entries into `<codex_home>/config.toml` so Codex runs them without a trust prompt. It then performs a **read-only** check of the T3 Codex shadow home (`--codex-shadow-home <dir>`, or discovered at `<home>/.t3/userdata/providers/codex/<instanceId>/shadow` and from enabled `driver: "codex"` entries in `<home>/.t3/userdata/settings.json`): if no shadow home exists it reports that and succeeds; if one exists and carries the same registration and trust entries (via symlink or equal content) it passes; otherwise it finishes the rest of the wiring, prints which shadow-home file is missing or stale, and exits non-zero without modifying the T3-owned shadow home.
  - **Antigravity (`<profile>/config/hooks.json`):** registers `PreToolUse` only (`matcher: "run_command"`, `--harness antigravity`) under `"full-send"` in `config/hooks.json`. Discovers the standalone profile at `<home>/.gemini` and T3-managed profiles at `<home>/.t3/userdata/providers/antigravity/<id>`, writing among discovered profiles **only** those whose `config/` already contains `hooks.json` or `mcp_config.json` so T3's text-generation helper profile (neither file) is left untouched; absent directories are skipped rather than created.
- **Checkout moves:** because harness configs reference `<resolved_hook>` in place inside the checkout, **re-run `skills/full-send/scripts/fullsend-install-hooks` if the checkout moves**. Re-running updates existing full-send commands and Codex `trusted_hash` entries in place without adding duplicates.

## Time-Boxed Runs

`owner decision 2026-12-06`

When the owner gives a full send a time limit, set recurring check-in timers at the start, without being asked:

- A limit of 1 hour or less: a check-in every 15 minutes.
- A limit over 1 hour: a check-in every 30 minutes.

Each check-in is the agent's own pace check first and a report second:

1. Compare the work left against the time left. Estimate from past runs of the same stages, not from hope.
2. If the work won't make the limit, act at that check-in. Start independent work in parallel, add agents for independent parts, pre-stage the next step, or move optional work to a follow-up. Never defer a requirement of the request to meet a limit. Say which one and why.
3. If a fixed serial wait (such as the real e2e run a driver PR needs) makes the limit impossible, say so at the first check-in where that is clear, with the expected finish time.

Then give the owner a short status: the stage, what is blocking, the pace decision, and the expected finish. At the limit, give the final report whether or not the PR merged. Reaching the limit does not stop a running job. Cancel the remaining timers when the work finishes early.

## Current Scope vs. Deferred Items

`owner decision 2026-12-03: isolation and anti-tamper deferred`

- **Built and active today:** Local code-controlled driver (`scripts/fullsend`), headless T3 MCP client and stall detection, `fullsend_run_report` lifecycle and 10-minute heartbeat reporting to T3 (`L4(b)`), pre-MCP token-expiry refusal and warnings, separate local detached git checkouts (with remotes removed and temporary T3 projects) for checkers and `test-integrity/scan.py`, third-family arbiter, local `KeytoolGrader` (`keytool.py`), local `gh` login for issue and PR filing, `ShellGateRecorder` + unlocked `scripts/gate merge --method merge` and locked-repo `scripts/gate check --locked` + `fullsend-gate` GitHub App installation-token merge path (`L2`, never `--admin`), shared POSIX enforcement hook (`scripts/fullsend-hook`) and per-harness hook installer (`scripts/fullsend-install-hooks`) for Claude Code, Grok, Codex, and Antigravity (`L5`), automatic post-merge outer `correction-loop` detection and handoff (`REVERT` rulings and `>= 3` recurring same-category findings across runs), and 100% journal-built reports.
- **Deferred / separate layers not yet built here:** Up-front `L3` repository ruleset/bypass lock check and `fullsend lock-repo`, the T3 server-side `L4` enforcement patch, the live throwaway-repo `L2`/`L3` canary, OS/container/process isolation and anti-tamper sandboxing, and GitHub Actions CI referee grading workflow.
