# Charter, Negative-Control Batteries, Rosetta Stone & Supreme Court Rubrics

Use these templates to keep any Congress—regardless of domain—grounded, falsifiable, and immune to hand-waving or score inflation.

## 1. Constitutional Charter Template (`CHARTER.md`)

```markdown
# Congress Charter: <Title>

## Target & Scope
- **Core question / objective:** <Exact problem to decide, design, debug, or solve>
- **Tier:** Engineering Mini-Congress / Standard Mini-Congress / Full Bicameral Congress
- **Mode:** Advisory / Research / Spec / Implementation-authorized
- **Completion standard:** <What counts as a winning result vs. an honest obstruction>
- **Models & setup:** <Exact models used per caucus; workspace path>

## Protected Requirements (Non-Negotiable)
1. <Invariant, budget, latency, safety, legal, or correctness constraint>
2. <Invariant ...>

## Universal Claim Taxonomy
Every headline claim across all sessions MUST carry one exact tag:
- `[VERIFIED]` — Reproducibly demonstrated by executable check, exact derivation, or verified primary evidence within stated bounds.
- `[CONDITIONAL]` — Valid only if explicit named assumption(s) hold; list exact assumptions.
- `[HYPOTHESIS]` — Plausible mechanism, sketch, or conjecture with named unfilled obligations.
- `[EMPIRICAL]` — Supported by finite benchmark, sample, simulation, or bounded-tolerance numerical run (never promoted to universal proof).
- `[OBSTRUCTION/DISPROVED]` — Concrete counterexample, failure mode, or impossibility within stated assumptions.

## Negative-Control Battery (Counterexample Checks)
Any serious proposal MUST address and distinguish these cases:
- **NC-1:** <Concrete negative control where the claimed property/advantage MUST fail or break>
- **NC-2:** <Concrete edge case, boundary/stress workload, or perverse incentive>
- **NC-3:** <Strongest boring baseline that any novel proposal must measurably beat>

## Rosetta Stone Seed (Shared Contract)
- **Canonical baseline:** <Exact reference system, status quo, or comparator>
- **Canonical metrics & units:** <Exact units, denominators, signs, timeframes, conventions>
- **Out-of-scope / non-goals:** <Explicit exclusions>
```

## 2. Designing Domain-Adapted Negative-Control Batteries

A good **Negative Control** is a nearby, realistic scenario where a superficial or over-broad argument fails (or "proves too much"). Pick 2–5 matched to the domain:

| Domain | Example Negative Controls ("Must Fail / Must Distinguish") |
| --- | --- |
| **Software / Systems / Firmware** | Stale-epoch or out-of-order replay; crash mid-write; 10x skewed/empty/degenerate input; saturation or rate-limit boundary; reconnect to same endpoint; drop-in comparison against the boring baseline |
| **Product / Business** | Adjacent market or segment where the exact same pitch fails; aggressive customer gaming of the incentive/pricing metric; zero-growth / high-churn downside sensitivity; incumbent copies the feature in 60 days |
| **Science / Math** | Control regime where the target theorem is *false* (proves-too-much trap); degenerate zero-mode or boundary/excision term; on-shell trivialization (witness vanishes once full equations/constraints are enforced); finite-grid tolerance vs. exact proof |
| **Reliability & Isolation** | Malformed/prefixed/batched wire input circumventing the parser-vs-validation boundary; fail-open on missing/corrupt config; silent half-open stream stall; stale-state carryover or unintended override across mode transitions |
| **Policy / Governance** | Bad-faith actor optimizing strictly for the letter of the rule (Goodhart's law); high-volume/low-resource outlier harmed by uniform rule; enforcement bottleneck under realistic audit capacity |
| **Creative / UX** | Extreme content (0 items, 10,000 items, 200-char strings, RTL/localization); keyboard-only & narrow/ultrawide viewports; slow/offline/error states; first-time user with zero prior context |

## 3. Canonical Rosetta Stone Lock (Session 2 Audit)

Parallel delegates inevitably drift in definitions, denominators, units, frames, or baseline assumptions. Have one Independent Watchdog publish `<congress-dir>/session_2/ROSETTA_STONE.md` locking:

1. **Canonical definitions, frames & units:** One exact name, formula, coordinate frame, unit, and sign convention for every contested quantity or term.
2. **Baseline parity:** Confirm every committee compared against the *same* strongest repaired baseline (never a strawman or broken legacy variant).
3. **Table & suite non-degeneracy audit:** For any comparison matrix, rubric, or automated check suite, verify:
   - Every column/predicate actually discriminates at least one case (zero always-true dummy checks).
   - Every witness/counterexample is credited only for the exact predicate(s) it genuinely separates.
   - Zero stale cross-references after late-arriving peer updates.

## 4. Two-Phase Worker Brief Templates (Self-Contained, Zero Parent History)

Every delegated seat starts with zero parent history. Use two coordinator-gated phases: close Phase A when every seat has either posted its independent opening or been recorded as `incomplete`, and enter Phase B only when at least **two** Phase A openings exist (otherwise retry failed seats or halt with an explicit quorum failure). In Phase B, every active seat cross-examines the available Phase A openings, and any late blocking challenge is either answered in one bounded reply turn or routed into the next session's docket. Keep all briefs in neutral formal-verification / reliability-engineering wording (avoiding security-offense terms on firmware, protocol, control, or auth tasks):

### Phase A — Independent Opening Brief
```markdown
Seat: <Name, Caucus, Archetype>
Phase: Session <N> Phase A (Independent Opening — DO NOT read Session <N> floor yet)
Workspace (owned — write ONLY here): <congress-dir>/session_<N>/<seat>/
Charter & shared inputs (read-only): <congress-dir>/CHARTER.md [and prior synthesis paths]
Floor CLI: python3 <skill-dir>/scripts/floor_cli.py --dir <congress-dir>

Rules:
1. INDEPENDENT FIRST: Complete your own analysis/design/code and save <artifact>.md
   (plus any executable probe script) in your owned workspace BEFORE reading Session <N> floor.
2. EVIDENCE & NEGATIVE CONTROLS: Tag every headline claim with the Charter Claim Taxonomy.
   Run at least one concrete executable probe, worked example, or primary-source check,
   and explicitly test your proposal against the Charter's Negative-Control Battery.
3. SECOND-ORDER SELF-AUDIT: If you revise or patch a flaw, stress-test your own repair on its
   sharpest negative control and real-system constraint before declaring it closed.
4. POST OPENING SPEECH (idempotent): After saving your artifact, post once:
     python3 <skill-dir>/scripts/floor_cli.py --dir <congress-dir> post \
       --session <N> --speaker "<Seat>" --to "ALL" --kind SPEECH \
       --model "<Actual Model>" --post-id "<seat>-s<N>a" \
       --topic "<Short topic>" --message "<Concise opening position + probe results>"
```

### Phase B — Mandatory Peer Cross-Examination Brief (After Phase A Closes)
```markdown
Seat: <Name, Caucus, Archetype>
Phase: Session <N> Phase B (Peer Cross-Examination over closed Phase A openings)
Workspace (owned): <congress-dir>/session_<N>/<seat>/
Floor CLI: python3 <skill-dir>/scripts/floor_cli.py --dir <congress-dir>

Rules:
1. READ CLOSED PHASE A FLOOR (and any earlier Phase B posts):
     python3 <skill-dir>/scripts/floor_cli.py --dir <congress-dir> read --session <N> --tail 0
2. CROSS-EXAMINE & RESPOND: Challenge the weakest assumption in at least one named peer's
   Phase A opening (or propose a concrete coalition/concession if peer evidence disproved
   your position), and answer any challenge already posted against your Phase A opening.
   Note any new blocking question that requires a follow-up reply in the reply turn or Session <N+1>.
3. POST RESPONSE (idempotent):
     python3 <skill-dir>/scripts/floor_cli.py --dir <congress-dir> post \
       --session <N> --speaker "<Seat>" --to "<Named Peer(s)>" --kind <REBUTTAL|QUESTION|COALITION|CONCESSION> \
       --model "<Actual Model>" --post-id "<seat>-s<N>b" \
       --topic "<Short topic>" --message "<Direct evidence-backed reply>"
```

## 5. Engineering Mini-Congress Preset (Lean Bounded-Patch Cadence)

Use this preset for bounded engineering, systems, or firmware changes where full 5-session bureaucracy adds latency without adding rigor, while preserving every high-value invariant:

1. **Session 1 (3–4 blind seats + compact ≤ 15-line floor notes):** Pair 1–2 structural/math unifiers with 1–2 falsifier/code-level engineers. Run Phase 1A (independent derivation + small executable sim/probe testing Charter Negative Controls) → Phase 1B (one concise peer rebuttal pass).
2. **Session 2 (1 Rosetta + Falsification Auditor, 1 Joint Spec):** Lock exact frames, units, parameter scoping, mode-parity invariants, and edge cases into `ROSETTA_STONE.md` + `PATCH_SPEC.md`.
3. **1-Pass En Banc Audit (2–3 fresh Justices) + Compact `MC_LEDGER.md`:** Gate implementation behind a clean verdict (`APPROVE` or `WITHHOLD` with concrete `J<n>-MC-<k>` items). Implement only after every blocking `MC` item has a verified design/test plan, then close with fresh-context post-implementation falsification review passes + real unit, integration, or simulation tests.

## 6. Two-Round Supreme Court (`En Banc`) Rubrics

Convene 3–5 fresh-context Justices (2–3 in an Engineering Mini-Congress) with complementary scopes (for example: *Core Feasibility & Correctness*, *Edge-Case & Systemic Risk*, *Verification & Negative-Control Rigor*, *Prior-Art, Simplicity & Anti-Hype Integrity*).

### Anti-Anchoring Lock
Every Justice MUST write and save `OPINION_R1.md` (or `OPINION_R2.md`) **with all scores finalized BEFORE reading other Justices' floor rulings for that round**. After locking its file, each Justice posts its `RULING` to the floor and engages live with peer Justices.

### Universal 4-Axis `/10` Scorecard
Adapt axis labels to the domain while keeping the same four strict standards:

| Axis | What `0–3` means | What `4–7` means | What `8–10` means |
| --- | --- | --- | --- |
| **1. Target Achievement / Decision Readiness** | Core objective unmet or blocked; honest `0` when a binary proof/gate is genuinely unmet | Partial solution, conditional path, or clear decision with open gaps | Complete, actionable, verified solution or decisive resolution of the target |
| **2. Rigor of Core Mechanics & Tradeoffs** | Hand-waving, broken logic, hidden assumptions, or unexamined displaced costs | Solid core mechanism with localized flaws or incomplete boundary coverage | Tight structural logic, explicit assumptions, unified contract, full tradeoff accounting |
| **3. Verification & Negative-Control Discipline** | Unchecked claims, vacuous checks, broken replays, or ignored negative controls | Reproducible probes with minor gaps, residual tolerances, or incomplete edge cases | Clean reproducible probes, passing negative controls, non-degenerate suites, zero stderr drift |
| **4. Epistemic Honesty & Anti-Hype Integrity** | Overclaimed status, hidden failures, strawman baseline, or disguised rediscovery | Mostly accurate tags with mild scope inflation or incomplete prior-art credit | Exact claim taxonomy, transparent failures, honest baseline & prior-art attribution |

### Mandatory Corrections (`REF-MC-<k>` & `J<n>-MC-<k>`), Non-Mutating Seal & Closing Rule
- The Session 3 Verification Referee assigns `REF-MC-1`, `REF-MC-2`, ..., and each Round 1 Justice assigns seat-qualified IDs (`J1-MC-1`, `J1-MC-2`, `J2-MC-1`, ...) naming exact files, claims, or probes that must be repaired, downgraded, or withdrawn. Between Round 1 and Seal, the coordinator compiles **every** open `REF-MC-<k>` and `J<n>-MC-<k>` into one canonical `<congress-dir>/final_seal/MC_LEDGER.md` (linking cross-source duplicates without renumbering or dropping open referee items).
- Seal workers place all repairs, reruns, and reconciled tables in `<congress-dir>/final_seal/` without editing `session_1..N`, run a second-order self-audit on their own fixes, and record exact commands and exit codes.
- In Round 2 Confirmation, Justices grade **every** ledger entry (`REF-MC-<k>` and `J<n>-MC-<k>`) as `PASS`, `PARTIAL`, or `FAIL`, audit the repairs themselves for new second-order defects, and publish a side-by-side Round 1 vs. Round 2 table retaining every individual Justice's actual scores (use `no score` or `incomplete` if omitted—never fabricate or smooth away dissent).
- **Closing Rule when `PARTIAL` or `FAIL` items remain:** Do not declare clean certification or loop indefinitely. Close with an explicit **Conditional / Uncertified / Blocked Verdict** that preserves every open `REF-MC-<k>` and `J<n>-MC-<k>` item and its residual risk in `FINAL_MANUSCRIPT.md` (authorize at most one bounded extra repair cycle only when budget remains and the user explicitly requested full certification).
