You are one of three independent reviewers (a "council") of a design proposal, not a PR. This is **round 6**, the last round in Brett's budget. Review the design read-only and give a score out of 10.

**The design is `brief-r5.md` (in the same folder as this file) with the round-6 changes below applied.** Read `brief-r5.md` for the full text of each layer, then read these changes, which replace the parts they name.

The code is the same as before:
- tstack, at `/Users/bhamlin/Code/tstack/skills/full-send/` on `df1a243`. Don't touch the uncommitted `driver/lock.json`.
- T3, at `/Users/bhamlin/Code/t3code-upstream`.

## Intent
When Brett says "full send" for a change to one git repo, that work reaches a merged PR only through the code-controlled driver (`scripts/fullsend start`). This holds whichever harness and model runs it: Claude Code, Codex, Antigravity or Grok. Most runs happen inside T3 Code, across several Macs.

When the driver can't take the work, nothing gets merged by hand. Instead, the run stops with an owner question, or the thread is visibly flagged for Brett.

### Round-6 changes (each replaces the named part of brief-r5)
**C1. L3 lock check (S-R5-S1, G-R5-S2, O-R5-N1, O-R5-N2).** For repos in `lockedRepos`, L3:
1. Reads `GET /repos/{o}/{r}/rules/branches/{default}` and finds the `update` rule. Its `ruleset_id` gives the `{id}`, and its presence confirms the rule covers the default branch.
2. Reads `GET /repos/{o}/{r}/rulesets/{id}` with the **App token**, which has `administration: read`, and checks all of these:
   - `enforcement == "active"`
   - `bypass_actors` is exactly the `fullsend-gate` App in `always` mode, plus Repository admin in `pull_request` mode
   - it **fails closed** if `bypass_actors` is missing from the response
3. Checks `current_user_can_bypass`: it must be `"never"` with the agent token and `"always"` with the App token.

Canary step 5 keeps its wording, "fails when an extra bypass actor is added". The allowlist in point 2 is what makes that true.

**For repos *not* in `lockedRepos`:** if `rules/branches/{default}` shows an `update` rule, L3 refuses up front with the owner question "this repo is locked on GitHub; add it to `lockedRepos`". `fullsend lock-repo` also adds the repo to `lockedRepos`.

**C2. L4(b) and L4(c): heartbeat, silence and Dismiss (O-R5-S1, S-R5-N1, G-R5-N2).**
- **Heartbeat.** The detached worker sends `fullsend_run_report(heartbeat)` every 10 minutes while its process is alive.
- **Silence.** It is measured from the last report of any kind, heartbeats included. The 60-minute silence rule applies only while the status is `started`, never after `stopped` or `refused`.
- **Dismiss.** On a thread whose run is still `started`, Dismiss **hides the badge only** and leaves the mark in place. Dismiss clears the mark only when no run is active.
- **Who can report.** `fullsend_run_report` is accepted only when the invocation comes from a headless client that has no thread, is not a linked environment, and is not read-only.
- **Hidden from agents.** It is excluded from provider tool lists and from `tool_search`.

**C3. L2 locked readiness in `ci_wait` (O-R5-S2, G-R5-N1).** `PR_READY_MERGE_STATES` stays as it is. Instead:
- **Policy lookup.** In locked mode, `getChecksPolicy` runs with the **App token**, so `requiredPolicyResolved` is true and `ci_wait` waits on the resolved required checks.
- **Readiness helper.** A new helper, `isPrMergeStateReady(snap, { locked })`, replaces all three uses of `PR_READY_MERGE_STATES.has(...)`: `pr.ts:856`, `ci_merge.ts:311` and `ci_merge.ts:603`. In locked mode it accepts `BLOCKED` only when all of these hold:
  - `mergeable == MERGEABLE`
  - `reviewDecision` is not `REVIEW_REQUIRED` or `CHANGES_REQUESTED`
  - every required check is green

  Receipts, reviews and threads are left to the `gate check --locked` call in the merge stage.
- **Snapshot fields.** `GhPrClient.getCheckRuns` adds `mergeable` and `reviewDecision` to `PrChecksSnapshot`.

**C4. L4(h) Codex symlink (G-R5-S1).** T3 maintains the `by-session/<nativeId>` symlink from the **domain event `provider-thread.updated`**, where `ProjectionStore` projects it. That event carries root, resumed and recovered thread bindings from `ProviderTurnStartService`, so the symlink exists before `startRootRun`. It also carries native subagents through `ProviderEventIngestor`.

**C5. L4(i) Antigravity helper profile (G-R5-S3).** The text-generation helper profile shares the main profile's whole `antigravity-acp/` directory, including `antigravity-oauth-token` and `cache/`. Only its own `config/` stays separate, with no `hooks.json` and no `mcp_config.json`.

**C6. L2 merge details (O-R5-N3, G-R5-N3, O-R5-N5).** In the locked branch of `GateMergeRunner`, these stay as they are today:
- `onBeforeGateInvoke` (`recordDispatch`) fires before the App `PUT`, so on resume the driver can still tell its own merge apart from Brett's web-UI merge.
- The local HEAD check and `fetchBase` stay.
- The result returns as `MergePrResult`, and `ci_merge.ts` appends `merge_recorded` as today, with no new gate receipt file.
- The merge method is `input.method`, falling back to the repo's single allowed method, as in `gate:4035-4041`.

The canary fixture repo is created under the user account, not an org.

**Declined:**
- **O-R5-N4** (classic branch protection invisible to the agent token): neither locked repo has classic protection (`protected: false`). If any is added later, GitHub still enforces it on the App's merge call.

## Threat model
The checks stop a well-meaning agent from taking a shortcut, for example:
- filing or merging by hand because the driver is slow, failed or stopped
- passing "full send" to a child as plain words

Deliberate evasion is outside the threat model, and finding it is a nit. That includes:
- using a credential the agent wasn't given
- reading the App key
- editing hook, gate or T3 code
- writing state files by hand
- forging a headless token

## Out of scope
- Driver pipeline changes other than L2 and L3.
- An ops trigger.
- OS sandboxing.
- The workflow cost of D2, which Brett has accepted.

## Severity
Classify every finding by intent:
- **blocker:** the intended case is wrong. For example, a common harness where a hand-rolled full send still merges on a locked repo, or the driver can't merge its own run (subject to the canary).
- **should:** a real problem that Brett or his agents will hit, within the intent, or a step left undefined that the build needs.
- **nit:** everything else, including other paths, rare cases, small performance costs, extra compatibility, and deliberate evasion nobody would write by accident.

## The bar
Brett's bar is **8/10**. 8 or higher means you'd approve building this design as written. Score on blockers and shoulds only. If your remaining findings are all nits, score at the bar or above and list them as nits.

## Ledger
Scores by round:

| round | Opus | Sol | Gemini Neon |
| --- | --- | --- | --- |
| 1 | 5 | 7 | 4 |
| 2 | 6 | 7 | 6 |
| 3 | 6 | 7 | 7 |
| 4 | 7 | 8 | 7 |
| 5 | 7 | 7 | 7 |

Round-5 outcomes:

| id | severity | outcome | round |
| --- | --- | --- | --- |
| S-R5-S1, G-R5-S2: L3 can't satisfy canary step 5 | should | fixed: bypass allowlist read with the App token, failing closed (C1) | 5 |
| O-R5-S1, S-R5-N1: silence badge fires on healthy runs; Dismiss clears a live mark | should | fixed: 10-minute heartbeat, timer only while `started`, Dismiss hides the badge only on active runs (C2) | 5 |
| O-R5-S2, G-R5-N1: `ci_wait` locked readiness includes receipts; third call site | should | fixed: App-token policy lookup, a locked-aware helper at all 3 sites, snapshot fields (C3) | 5 |
| G-R5-S1: symlink hooked to the adapter event, missing root Codex threads | should | fixed: domain event `provider-thread.updated` (C4) | 5 |
| G-R5-S3: helper profile shares the wrong credential file | should | fixed: shares the whole `antigravity-acp/` (C5) | 5 |
| O-R5-N1, O-R5-N2: `lockedRepos` drift; ruleset id source | nit | fixed (C1) | 5 |
| O-R5-N3, G-R5-N3: resume bookkeeping; receipt wording; method | nit | fixed (C6) | 5 |
| G-R5-N2: report-tool access narrowing; timer scope | nit | fixed (C2) | 5 |
| O-R5-N5: fixture under the user account | nit | fixed (C6) | 5 |
| O-R5-N4: classic protection invisible to agent token | nit | declined: none exists; GitHub enforces it on the App merge | 5 |

Check the round-6 changes. Don't re-raise fixed or declined items unless the fix itself is wrong.

## Proof
Nothing has been built. Canary step 0 (in brief-r5 L2, with C1) checks GitHub's real behaviour before any other build work.

## Constraints
- Read-only. Do not edit, commit, push or comment, and don't change GitHub settings.
- File reads, `gh api` GETs and `--help` are fine. Don't run the driver or the test suites.
- Keep it to about 20 minutes.

## Reply with
- **Score: N/10**
- **Findings**, most severe first. For each: an id, a severity (blocker / should / nit), the layer, the file:line or harness, the concrete scenario, and a fix.
- What, if anything, keeps it below 8. Count blockers and shoulds only.

---
## Post-council amendments (applied after round 6, not re-reviewed)
- **C7 (O-R6-S1, fix a).** L3 treats `current_user_can_bypass` as authoritative: it must be `"never"` with the agent token and `"always"` with the App token. The `bypass_actors` allowlist check runs only when the field is present in the App-token response, and does not fail closed when it is missing. Canary step 5 now reads "L3 fails when a bypass actor covering the agent user is added." Canary step 0 records, as its first observation, whether the App-token GET returns `bypass_actors`.
- **Nits folded in for the build:**
  - `pr.ts:856` keeps `PR_READY_MERGE_STATES`. The locked-aware helper is used only at `ci_merge.ts:311` and `:603`, and accepts BLOCKED only when `requiredPolicyResolved === true` and `requiredWorkflowCount === 0`.
  - `fullsend resume` reports `started` again, and heartbeats run inside `runPipeline`, so foreground runs send them too.
  - Antigravity cleanup uses the main profile directory, and the availability check uses the helper profile directory.
  - The `rules/branches` lookup pages through results, and the App must be able to bypass every active `update` ruleset.
  - The Dismiss text tells Brett that the mark stays while a run is active.
  - The unused merge-method fallback text is removed.
