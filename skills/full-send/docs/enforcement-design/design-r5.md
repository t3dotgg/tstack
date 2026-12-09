You are one of three independent reviewers (a "council") of a design proposal, not a PR. This is **round 5**. Review the revised proposal below read-only and give a score out of 10.

The design builds on two code bases:
- **The driver:** `/Users/bhamlin/Code/tstack/skills/full-send/` at `df1a243`. Don't touch the uncommitted `driver/lock.json`.
- **T3 Code:** `/Users/bhamlin/Code/t3code-upstream`, which ships through t3-patcher.

Earlier briefs are in the same folder as this file. Round 4's design is in `brief-r4.md`. This brief restates the whole design, and marks round-5 changes with **(r5)**.

## Intent
When Brett says "full send" for a change to one git repo, that work reaches a merged PR only through the code-controlled driver (`scripts/fullsend start`). That holds whichever harness and model runs it: Claude Code, Codex, Antigravity or Grok, mostly inside T3 Code, across several Macs.

When the driver can't take the work, nothing is merged by hand. Either the run stops with an owner question, or the thread is visibly flagged for Brett. Since 2026-12-07, only 3 of 44 PRs went through the driver.

### Design (round 5)
**D1–D3 (confirmed by Brett).**
- **D1. The agents' GitHub account.** Agents use a non-admin machine user, `BrettHamlin-agents`, with Write access.
  - Its classic token has the `repo`, `workflow` and `read:org` scopes.
  - On the agent Macs, remotes use HTTPS through `gh auth git-credential`.
  - Brett's own SSH key and his keychain GitHub credentials are removed from the agent Macs.
  - Brett merges by hand in the web UI.
- **D2. Driver-only merges.** On a locked repo, agents merge only through the driver.
- **D3. Which repos are locked.** **(r5)** The driver's config lists the locked repos, `lockedRepos: ["BrettHamlin/tstack", "BrettHamlin/t3-patcher"]`. Other repos, such as the private `ai-insight-mcp`, are unlocked. The driver still runs on them, using today's unlocked merge path.

**L1. The lock: one GitHub ruleset.**
- **The rule:** a `restrict updates` rule on the default branch of each locked repo, with `enforcement: active`.
- **Bypass actors:**
  - the `fullsend-gate` GitHub App, in `always` mode
  - Repository admin (Brett), in `pull_request` mode
- **So:** only the driver, acting as the App, and Brett can merge or push to the default branch.
- **App permissions:** contents write, pull requests write, **(r5) workflows write**, and administration read. There is no administration write and no checks permission.
- **(r5)** No `fullsend/gate` check of any kind is posted, not even the optional visibility one (S-R4-N1).

**L2. How the driver merges. (r5: this path is now named end to end.)**
- **Unlocked repo:** unchanged, through `GateMergeRunner` → `scripts/gate merge`.
- **Locked repo:** `GateMergeRunner` takes a locked branch, in four steps:
  1. **The check.** It runs `scripts/gate check --locked --json`. Locked mode differs from today's gate in one way: `merge_state` accepts `BLOCKED` only when all of these hold:
     - `mergeable == MERGEABLE`
     - `reviewDecision` is not `REVIEW_REQUIRED` or `CHANGES_REQUESTED`
     - every other gate check passes: external required checks, reviews, unresolved threads and all receipts

     It still rejects `BEHIND`, `DIRTY`, `DRAFT` and `UNKNOWN`. When it sees `mergeable == UNKNOWN`, it retries 3 times over about 5 seconds.
  2. **The merge.** The driver makes the merge call itself, in TypeScript: `PUT /repos/{o}/{r}/pulls/{n}/merge` with `sha=head_sha`, using the App installation token. The merge method is the one `gate` picks today.
     - It maps 405 and 409 responses (head changed, base drifted) into `classifyGateRefusal`.
     - It writes the merge receipt fields from the driver side.
  3. **No other way to merge.** `scripts/gate merge` refuses in locked mode, and nothing uses `gh pr merge --admin`.
  4. **The App key.** The App private key is read, and tokens are minted, only inside the driver process.
- **(r5) `ci_wait` gets the same locked-mode readiness.** In `ci_merge.ts` and `PR_READY_MERGE_STATES`, `BLOCKED` counts as ready under the same conditions as the gate.
- **Build step 0: a canary on a throwaway fixture repo with the L1 ruleset.** It must show all of these:
  1. The driver's locked merge path (not a bare `PUT`) merges a PR while `mergeStateStatus` reads `BLOCKED`, including a PR that touches `.github/workflows`.
  2. The agent user's `gh pr merge` is refused.
  3. The agent user's `git push` to `main` is refused.
  4. Brett's web-UI merge works.
  5. **(r5)** L3 passes with the real agent token and the real App token, and fails when an extra bypass actor is added.
  6. **(r5)** `getChecksPolicy` plus one `ci_wait` pass, run as `BrettHamlin-agents`, reach "ready".

  If (1), (5) or (6) fails, the build stops and the design comes back to this council. The canary stays in the suite.

**L3. The lock check.**
- It runs synchronously at the start of `fullsend start`, before `initializeRun` and before the issue stage.
- **For every repo:** the agent `gh` token must show `permissions.admin == false`.
- **(r5) For repos in `lockedRepos` only:**
  - `/rulesets/{id}` shows restrict-updates with `enforcement: active` on the default branch.
  - `current_user_can_bypass` is `"never"` with the agent token and `"always"` with the App token. This doesn't depend on whether `bypass_actors` is visible.
  - On failure, it fails closed: it reports `refused` and exits with one owner question.
- **(r5) For repos not in the list:** the run caches `locked: false` and goes on.
- `fullsend lock-repo` runs only with Brett's admin credential on his own machine.

**L4. The T3 server, changed through t3-patcher for every harness inside T3.**
- **(a) Marking a full send.** Marking happens server-side, on the persisted conversation message, **(r5)** before the narrowed adapter payload is built. It runs in `startTurn` and `steerTurn` through one shared helper. A message marks its thread only when **all** of these hold:
  - `createdBy === "user"`
  - `creationSource` is not MCP
  - there is no `scheduledTaskId`
  - there is no `senderThreadId` and no `linkedSender`
  - "full send" appears as its own sentence or line

  When a thread is marked, T3 injects: "run `scripts/fullsend start`; if this isn't one repo change, stop and ask Brett."
- **(b) Run reports. (r5: the endpoint is named.)**
  - **The tool:** a T3 MCP tool, `fullsend_run_report`. **T3 accepts it only from headless-auth tokens**, which are the driver's credential type, never from provider-session tokens. It is not in any agent's tool list.
  - **What it carries:** `started`, `stopped` (with the question), `refused` (with the question) and `completed`, each with `originThreadId`.
  - **Run checks:** `started` registers `runId` for that thread. Later reports must name a registered `runId`. `refused` may come without a run, because L3 runs before `initializeRun`.
  - **When it's sent:** `fullsend start` sends `started` synchronously, before it returns, through the driver's existing headless MCP client. The detached worker sends the rest.
  - **(r5) Silence:** if a run sends no report for 60 minutes, the thread gets the L4(g) badge.
- **(c) Clearing a mark. (r5: the auto-clear on the next message is removed.)** A mark clears only when:
  - its run reports `completed`
  - Brett says "cancel full send" (the same human-only rule as marking, in `startTurn` only), or
  - Brett clicks **Dismiss** on the L4(g) badge

  A mark persists through steers, answers to the agent's questions, L3 refusals and `stopped` runs.
- **(d) Threads the driver creates** carry `fullsendRole` metadata.
- **(e) Inheritance.** The mark and role pass to child threads through:
  - `delegate_task`, `t3_thread_launch`, `create_threads`
  - handoff, `t3_thread_import`, `t3_thread_transfer`
  - `t3_workflow` agents
  - **(r5)** provider-native subagents: Codex threads created through `app_thread.created` inherit from their parent
- **(f) PR tool refusals.** `pull_request_create` and `pull_request_merge` refuse in marked or tagged threads, whether called directly or through `tool_call`.
- **(g) The "full send unresolved" badge.** When a turn completes in a marked thread with no active run and no `refused` or `stopped` report, T3 shows Brett a visible "full send unresolved" badge with a Dismiss button. It blocks nothing.
- **(h) State files for hooks.**
  - T3 writes `~/.t3/fullsend/<threadId>.json` as `{fullSend, role, runId, status}`.
  - **(r5)** For Codex, T3 keeps `~/.t3/fullsend/by-session/<nativeThreadRef.nativeId>.json` as a symlink to `../<threadId>.json`. It updates the symlink whenever `provider_thread.updated` binds a native id, native subagents included, so the hook always sees the current state.
  - T3 sets `T3CODE_MANAGED=1` in every provider process environment, Codex's app-server included.
- **(i) Antigravity.**
  - Agent profiles load `config/hooks.json`.
  - Text generation uses a helper profile with neither `hooks.json` nor `mcp_config.json`.
  - **(r5)** That helper profile shares the main profile's `antigravity-acp/acp_token.json`.

**L5. One shared hook script: an early redirect, not the lock.**
- **What it blocks:** in marked or tagged threads only, it blocks:
  - `gh pr create` and `gh pr merge`
  - `gh api` writes to `/pulls` and `/merge`
  - `git push` to the default branch
- **Inside T3** (`T3CODE_MANAGED=1`), state comes only from the L4(h) files, looked up by `T3CODE_THREAD_ID` first and then by the hook payload's session id. A missing file means unmarked. An unreadable file means block.
- **Outside T3**, it marks on a human-prompt trigger, skips sessions with `FULLSEND_RUN_ID` set, and clears on "cancel full send" or when the run completes.
- **Wiring:**
  - Claude and Codex: UserPromptSubmit (outside T3 only) and PreToolUse. For Codex, the installer writes `trusted_hash` and checks the shadow home.
  - Grok: one registration through `~/.claude/settings.json` compatibility, with `onFailure: block`.
  - Antigravity: PreToolUse, and the hook emits a deny if it errors.

**L6. Scope.** Work that isn't one repo change gets the L4(a) injected text and stops with one owner question.

## Threat model
The checks stop a well-meaning agent from taking a shortcut: filing or merging by hand because the driver is slow, failed or stopped, or passing "full send" to a child as plain words. Deliberate evasion is outside the threat model, and finding it is a nit. That covers:
- switching to a credential the agent wasn't given
- reading the App key
- editing the hook, gate or T3 code
- writing state files by hand
- forging a headless token

## Out of scope
- driver pipeline changes, other than L2 and L3
- an ops trigger
- OS sandboxing
- the workflow cost of D2, which Brett has accepted

## Severity
Classify every finding by intent:
- **blocker:** the intended case is wrong. For example, a common harness where a hand-rolled full send still merges on a locked repo, or the driver can't merge its own run (subject to the canary).
- **should:** a real problem that Brett or his agents will hit, within the intent. For example, a misfire in a normal or driver thread, or a step left undefined that the build needs.
- **nit:** everything else, including other paths, rare cases, small performance costs, extra compatibility, and deliberate evasion nobody would write by accident.

## The bar
Brett's bar is **8/10**: 8 or higher means you'd approve building this design as written. Score on blockers and shoulds only. If your remaining findings are all nits, score at the bar or above and list them as nits.

## Ledger
Scores by round:

| round | Opus | Sol | Gemini Neon |
| --- | --- | --- | --- |
| 1 | 5 | 7 | 4 |
| 2 | 6 | 7 | 6 |
| 3 | 6 | 7 | 7 |
| 4 | 7 | 8 | 7 |

Earlier rounds' items are recorded in the earlier briefs. Round 4 outcomes:

| id | severity | outcome | round |
| --- | --- | --- | --- |
| R4-S1 (Opus), G-R4-N1: merge path from driver to App token undefined | should | fixed: `GateMergeRunner` locked branch, `gate check --locked`, a TypeScript App-token `PUT`, 405/409 mapping, driver-side receipt, `gate merge` refuses in locked mode, and the `UNKNOWN` retry (L2) | 4 |
| R4-S2 (Opus), G-R4-S3: mark clears on a steer, a question answer or an L3 retry | should | fixed: auto-clear removed. Marks clear on completed, "cancel full send" or the badge's Dismiss (L4c). | 4 |
| R4-S3 (Opus): canary doesn't cover the identity-dependent L3 and `ci_wait` paths | should | fixed: canary steps 5–6, the `current_user_can_bypass` pair, and locked readiness in `ci_merge.ts` (L2, L3) | 4 |
| R4-S4 (Opus): report endpoint and callers undefined | should | fixed: `fullsend_run_report` is headless-auth only, with a registered `runId` (L4b) | 4 |
| G-R4-S1: L3 refuses unlocked repos | should | fixed: the `lockedRepos` config, and unlocked repos use today's path (D3, L3) | 4 |
| G-R4-S2: Codex index on the wrong id; stale after bind; native subagents | should | fixed: `nativeThreadRef.nativeId` symlink updated on every bind, plus subagent inheritance (L4e, L4h) | 4 |
| G-R4-S4: App can't merge workflow changes | should | fixed: `workflows: write` (L1) | 4 |
| S-R4-N1: optional visibility check is read by the gate | nit | fixed: removed (L1) | 4 |
| O-N1: hard-coded merge method | nit | fixed: the method `gate` picks today (L2) | 4 |
| O-N2: worker dies silently | nit | fixed: 60-minute silence badge (L4b) | 4 |
| O-N3: `enforcement: active` | nit | fixed (L1, L3) | 4 |
| G-R4-N2: helper must read the persisted message | nit | fixed (L4a) | 4 |
| G-R4-N3: helper profile auth | nit | fixed (L4i) | 4 |

Check the round-5 changes. Don't re-raise fixed or declined items unless the fix itself is wrong.

## Proof
Nothing has been built. The canary in L2 settles GitHub's behaviour before any other build work starts.

## Constraints
- Read-only. Do not edit, commit, push or comment, and don't change any GitHub settings.
- File reads, `gh api` GETs and `--help` are fine. Don't run the driver or the test suites.
- Keep it to about 20 minutes.

## Reply with
- **Score: N/10**
- **Findings**, most severe first. Give each an id, a severity (blocker / should / nit), the layer, the file:line or harness, the concrete scenario, and a fix.
- What, if anything, keeps it below 8 (blockers and shoulds only).
