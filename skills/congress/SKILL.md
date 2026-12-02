---
name: congress
description: Convene an explicit multi-agent Congress when the user says "congress", invokes $congress, or asks for a Congress. Runs distinct caucuses, two-phase atomic floor debate, domain-adapted negative controls, shared-contract verification, and a fresh-context Supreme Court audit across any domain.
---

# Congress

Run a rigorous, multi-session multi-agent assembly that turns an open-ended, high-stakes, or contested problem into a verified decision, design, strategy, investigation, or research manuscript. Every proposal must survive independent derivation, live cross-examination on a shared floor, concrete negative controls, shared-contract unification, and a fresh-context Supreme Court audit.

## 1. Size the assembly and verify delegation

Match Congress size to the task's stakes, complexity, and time/token budget:

| Tier | Delegates | Sessions | Best for |
| --- | --- | --- | --- |
| **Engineering Mini-Congress** | 5–7 | 2 short + 1-pass audit | Bounded engineering, systems, or firmware patches and technical trade-offs (concise ≤ 15-line floor notes; preserves blind caucuses, Rosetta check, negative controls, compact `MC_LEDGER`, and fresh post-patch review) |
| **Standard Mini-Congress** | 6–10 | 2–3 | Architecture RFCs, product/pricing strategy, multi-hypothesis debugging, design or policy tradeoffs |
| **Full Bicameral Congress** | 12–30+ | 4–5 | Deep research or invention, major multi-subsystem specs, high-stakes stress-tests, long time budgets |

Use the session's live delegation tools (`delegate_task` in T3 Code, or native subagent tools such as `Agent` in Claude Code, `spawn_agent` in Codex, or `invoke_subagent` in Antigravity). If delegation is unavailable, report the limitation instead of presenting a solo answer as a Congress.

- **Cross-model diversity when exposed:** Check available models and their exact live option schemas once per thread (e.g., `orchestrator_capabilities` in T3 Code, where option names vary by provider such as `reasoningEffort` on Codex vs. thinking/effort options on other harnesses). Discover current flagship models dynamically rather than hardcoding model IDs, and pair complementary strengths—for example, high-breadth architectural synthesizers (such as Claude Opus or Gemini Pro) alongside terse, high-rigor falsifiers and builders (such as GPT Sol). When only one model is exposed, run distinct caucuses honestly on that model; identify actual models used and never imply role labels are different models.
- **Disjoint workspaces:** Create a dedicated workspace (default `./.congress` or `<work-dir>/congress`) and assign each delegate its own subdirectory (`session_<N>/<seat>/`) so parallel writers never collide. Share cross-agent debate strictly through the bundled atomic floor CLI (`scripts/floor_cli.py`).
- **Scope discipline:** Distinguish advisory/research/design Congresses (read-only on target repos; produce a sealed deliverable) from implementation-authorized Congresses (carry the winning verified design into code and final checks after deliberation).
- **Neutral verification terminology (classifier hygiene):** Write delegate briefs, floor prompts, and code comments in neutral formal-verification and reliability-engineering language—especially on embedded/systems firmware, control loops, network or hardware protocols, failsafes, or authentication paths. Prefer *independent falsification*, *negative-control battery*, *counterexample search*, *boundary & stress verification*, *unintended override*, *stale-state carryover*, *guard circumvention*, and *malformed-input rejection* rather than offensive-security or combat metaphors so deep high-reasoning delegated runs are not interrupted mid-output by false-positive safety classifiers without reducing rigor.

## 2. Phase 0 — Constitutional Charter, Negative-Control Battery & Floor Init

Before dispatching any delegate, initialize the shared floor and write `<congress-dir>/CHARTER.md` (templates in [charter and rubrics](references/charter-and-rubrics.md)):

```sh
python3 <skill-dir>/scripts/floor_cli.py --dir <congress-dir> init \
  --title "<Short Congress Title>" --topic "<Core question or objective>"
```

Include five mandatory sections in `CHARTER.md`:

1. **Target & Scope:** Exact objective, deliverables, edit permissions, and what counts as success vs. honest obstruction.
2. **Protected Requirements:** Non-negotiable invariants, constraints, latency/budget/safety/correctness/legal boundaries that no proposal may silently drop.
3. **Universal Claim Taxonomy:** Every claim in every artifact and speech must carry an explicit status tag: `[VERIFIED]`, `[CONDITIONAL]`, `[HYPOTHESIS]`, `[EMPIRICAL]`, or `[OBSTRUCTION/DISPROVED]`.
4. **Negative-Control Battery (Counterexample Checks):** 2–5 concrete failure scenarios, counterexamples, or "proves-too-much" traps from the task's domain where a flawed proposal must fail or change regime. Any candidate that passes on the happy path but ignores a negative control is disqualified or downgraded.
5. **Rosetta Stone Seed:** Initial canonical units, terminology, baseline comparator, and success metrics so parallel caucuses share one vocabulary from minute one.

Post `Floor #001` (`--kind PROCLAMATION`) opening the Congress and summarizing the Charter, Negative-Control Battery, and session schedule.

## 3. Session 1 — Two-Phase Caucus Discovery & Mandatory Peer Debate

Assemble 3–5 caucuses (or 3–4 seats in a Mini-Congress) with genuinely different methodologies, worldviews, and customized search moves. Read [personas and caucuses](references/personas-and-caucuses.md) to match seats and search moves to the domain (engineering/architecture, product/strategy, science/math, reliability/safety, policy/governance, or creative/UX).

Run Session 1 in **two coordinator-gated phases** so no delegate exits without seeing or answering peer challenges:

1. **Phase 1A — Locked Independent Positions:** Launch all Session 1 seats in parallel with self-contained briefs. Each seat MUST write its initial derivation, architecture, counter-analysis, and reproducible local probe (explicitly testing at least one Charter Negative Control) in its own workspace **before** reading the floor, then post its opening `SPEECH` via `floor_cli.py post --post-id <seat>-s1a`. Close Phase 1A when every seat has either posted its opening position or been explicitly recorded as `incomplete`.
2. **Phase 1B — Mandatory Peer Cross-Examination:** Phase 1B requires a quorum of at least **two** completed Phase 1A openings; if fewer than two seats posted openings, retry failed seats or halt and report a quorum failure rather than running a solo debate. Once Phase 1A closes with quorum, launch a peer-response pass over all available Phase 1A openings (continuing each active seat or dispatching paired response turns). Each active seat reads the closed Phase 1A floor (`floor_cli.py read --session 1 --tail 0`), critiques the weakest assumption in at least one named peer's Phase 1A opening, and posts its `REBUTTAL`, `QUESTION`, `COALITION`, or `CONCESSION` (`--post-id <seat>-s1b`). Close Phase 1B when every active seat has responded or been explicitly recorded as `incomplete`. If Phase 1B raises a new blocking challenge targeting a seat that already posted, either run one bounded reply turn for the addressed seat or explicitly route that open challenge into Session 2's committee/watchdog docket (recorded in the Session 1 synthesis).

## 4. Session 2 — Joint Committees & Independent Watchdogs

After Session 1 lands, synthesize outcomes: prune disproved ideas (preserving their negative findings in the record) and form **Joint Bipartisan Committees** around the strongest 2–3 surviving approaches or unified syntheses.

Simultaneously deploy **Fresh-Context Independent Watchdogs** (zero prior involvement, falsification mandate):

- **Falsification Verifier:** Systematically stress-tests every surviving committee proposal using the Charter's Negative-Control Battery and constructs new boundary cases, perverse incentives, or on-shell/real-constraint trivializations.
- **Rosetta Stone & Contract Auditor:** Locks one canonical contract across all committees—reconciling units, definitions, baselines, interfaces, and stale cross-branch references, and auditing comparison tables or test suites for non-degeneracy (no always-true dummy checks; exact witness scope).
- **Prior-Art & Reality Check Auditor:** Strips novelty adjectives, compares plain-operations mechanics against the strongest real-world baseline, and audits implementation, adoption, operational, or resource costs.

Committees and Watchdogs debate live on the floor (`REBUTTAL`, `POINT_OF_ORDER`, `AMENDMENT`, `CONCESSION`).

## 5. Session 3 — Bottleneck Surge & Independent Verification Referee (Full Congress)

Skip or fold into Session 2 for an Engineering or Standard Mini-Congress. For a Full Congress:

1. **Bottleneck Surge:** Focus a tight joint strike team on the single sharpest unresolved obstacle exposed by Session 2. Require a concrete mechanism, worked test, or explicit structural obstruction.
2. **Fresh Verification Referee:** Dispatch an independent auditor to replay every executable probe, verify stdout/stderr hygiene, audit every headline claim against the Claim Taxonomy, and issue a binding list of seat-qualified Mandatory Corrections (`REF-MC-1`, `REF-MC-2`, ...), downgrades, and withdrawals.

## 6. Session 4 — Supreme Court Audit, Non-Mutating Seal & Confirmation

Convene a fresh-context **Supreme Court (`En Banc`)** of 3–5 Justices (or 2–3 in an Engineering Mini-Congress) covering complementary domain lenses (for example: Core Feasibility/Correctness, System/Edge-Case Risk, Evidence/Verification Discipline, and Prior-Art/Anti-Hype Integrity). Rubrics live in [charter and rubrics](references/charter-and-rubrics.md).

1. **Round 1 En Banc (Anti-Anchoring):** Each Justice audits the Charter, artifacts, and probes independently, **locks its written opinion (`OPINION_R1.md`), 4-axis `/10` scorecard, and seat-qualified Mandatory Corrections (`J<n>-MC-1`, `J<n>-MC-2`, ...) BEFORE reading other Justices' Session 4 floor speeches**, then joins the floor to debate peers (`RULING`). After Round 1 closes, the coordinator compiles one unified, deduplicated `<congress-dir>/final_seal/MC_LEDGER.md` containing **every** open mandatory correction from both Session 3 Verification Referee (`REF-MC-<k>`) and Session 4 Round 1 Justices (`J<n>-MC-<k>`).
2. **Non-Mutating Seal & Repair Pass:** If `MC_LEDGER.md` contains fixable defects, dispatch Seal workers to fix code/probes, repair tables, tighten claim tags, and build an integrated archive inside `<congress-dir>/final_seal/` **without mutating historical `session_1..N` files**. Every Seal worker must run a **second-order self-audit**—stress-testing its own repair against the sharpest negative control and real-system constraint before declaring it closed.
3. **Round 2 En Banc Confirmation & Closing Rule (Full Congress or high-stakes runs):** Dispatch fresh-context Justices to verify exact compliance against **every** `REF-MC-<k>` and `J<n>-MC-<k>` entry in `final_seal/MC_LEDGER.md` (`PASS` / `PARTIAL` / `FAIL`), audit the repairs themselves for second-order defects or scope inflation, and lock Round 2 scores before reading Round 2 peer speeches. Retain both Round 1 and Round 2 actual scores verbatim; never invent or average away individual dissents. If any `REF-MC-<k>` or `J<n>-MC-<k>` entry remains `PARTIAL` or `FAIL` after Round 2, do **not** claim clean certification or loop indefinitely: close with an explicit **Conditional / Uncertified / Blocked Verdict** listing every open correction ID in the Final Manuscript (or run at most one bounded extra repair cycle only if time/budget remains and the user explicitly requested certification).

## 7. Deliver the Sealed Verdict

Write `<congress-dir>/FINAL_MANUSCRIPT.md` (or the user's requested deliverable) and report concisely:

1. **Executive Verdict & Status:** Clear answer, decision, or honest obstruction—matching evidence to the Claim Taxonomy.
2. **Winning Synthesis & Rosetta Contract:** Core mechanism or recommendation, shared definitions/invariants, and how it compares to the strongest baseline.
3. **Eliminated Ideas & Preserved Obstructions:** Rejected paths and exact counterexamples so future work never repeats dead ends.
4. **Verification & Supreme Court Scorecard:** Exact probes/commands replayed, Round 1 → Round 2 per-Justice scorecard table, unified `MC_LEDGER.md` (`REF-MC-<k>` and `J<n>-MC-<k>`) compliance summary (with explicit Conditional/Uncertified/Blocked status if any mandatory correction remains open), and residual risks or unresolved questions.

If the user authorized implementation, implement the winning verified design, run the repository's final verification gates, and close with a fresh-context independent falsification review over the final diff. If the task is advisory, strategic, or research-only, stop cleanly at the sealed deliverable.
