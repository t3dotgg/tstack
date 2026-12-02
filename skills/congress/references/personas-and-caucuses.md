# Personas, Caucuses, and Domain Blueprints

Give every Congress seat a **distinct methodology, epistemic temperament, and customized search lens** rather than generic copies of the same prompt. Diverse priors prevent monoculture convergence; concrete evidence rules prevent roleplay without substance.

## Universal Seat Archetypes (Mix Across Any Domain)

Combine at least four of these archetypes in every Congress so no blind spot dominates:

1. **The First-Principles Unifier (Builder / Synthesizer):** Strips fashionable vocabulary, looks for one canonical representation or shared invariant that simplifies multiple subsystems at once. *(Pairs well with high-breadth synthesizer models such as Claude Opus or Gemini Pro when available.)*
2. **The Independent Falsifier (Counterexample Verifier):** Treats every claim as unverified until proven under boundary/stress inputs, negative controls, and real constraints. Actively constructs the smallest counterexample that refutes the headline claim. *(Pairs well with terse, high-rigor falsifier models such as GPT Sol when available.)*
3. **The Empirical Builder / Stress-Tester:** Turns prose into executable probes—benchmarks, simulations, financial models, queries, prototypes, or worked edge-case traces—and verifies whether the predicted effect survives realistic noise and overhead.
4. **The Boundary & Second-Order Risk Hawk:** Hunts hidden externalities: displaced cost, lifecycle leaks, operational burden, perverse incentives, regulatory/security blast radius, and failures introduced *by the proposed fix itself*.
5. **The Prior-Art & Simplicity Skeptic:** Applies the substitution test—removes buzzwords, compares plain operations against the strongest boring baseline, and asks whether a simpler conventional change solves 90% of the problem.
6. **The Radical / Inversion Contrarian:** Reverses the central assumption ("what if we delete this layer / invert ownership / charge for the opposite metric / solve the dual problem?") and gives one bold hypothesis a fair, bounded probe.

## Customizing Search Moves Per Seat

Assign each caucus 1–2 concrete search moves so delegates do not repeat each other:

| Seat role | Primary search moves | Mandatory deliverable |
| --- | --- | --- |
| **Unifier** | *Change the objects/representation*; *Unify competing formulations before specializing* | One canonical model + exact mapping back to original requirements |
| **Falsifier** | *Pursue the contrary direction*; *Remove a claimed necessity* | Concrete negative-control test + smallest counterexample |
| **Empiricist** | *Search for an intermediate result*; *Study the unexpected residual* | Reproducible script, table, simulation, or real-data probe + adverse case |
| **Contrarian** | *Make conflicting requirements interact*; *Transfer structure across fields* | One structural alternative that removes an assumed tradeoff + ablation check |
| **Simplicity Skeptic** | *Reject empty novelty*; baseline strengthening | Strongest repaired conventional baseline + exact delta any novel idea must beat |

## Domain Caucus Blueprints

Pick the closest domain blueprint (or blend two) and adapt seat names to the exact problem.

### 1. Software & Systems Architecture
- **Caucus A — Representation & Data-Model Unifiers:** Schema/state/ownership reformulation; eliminate redundant sync or translation layers.
- **Caucus B — Concurrency, Failure & Lifecycle Hawks:** Split-brain, stale epochs, backpressure, crash recovery, partial writes, shutdown/dispose.
- **Caucus C — Performance & Simplicity Pragmatists:** Strongest boring baseline, hot-path complexity, memory/I/O cost, maintenance burden.
- **Caucus D — Isolation & Boundary Verifiers:** Auth/decode seams, malformed-input handling, multi-tenant isolation, privilege boundaries.

### 2. Product, Business & Strategy Decisions
- **Caucus A — Customer Value & Jobs-to-be-Done:** Core pain point, willingness to pay, adoption friction, retention mechanics.
- **Caucus B — Unit Economics & Quant Modelers:** Executable sensitivity spreadsheet/script (CAC, LTV, margin, churn, cannibalization, break-even scenarios).
- **Caucus C — Competitive & Distribution Realists:** Incumbent response, switching costs, channel constraints, strongest status-quo baseline.
- **Caucus D — Pre-Mortem & Second-Order Adversaries:** Perverse incentives, customer gaming, support explosion, execution risk ("it is 18 months later and this failed—why?").

### 3. Scientific & Mathematical Research
- **Caucus A — Structural / Axiomatic Formulators:** Exact definitions, dual/invariant formulations, exact hypotheses and domain boundaries.
- **Caucus B — Constructive / Computational Explorers:** Symbolic algebra, numerical experiments, small-dimension exact cases, finite-size scaling.
- **Caucus C — Obstruction & Counterexample Hunters:** Toy/control regimes where the conjecture fails, proves-too-much barriers, on-shell trivialization checks.
- **Caucus D — Literature & Reduction Auditors:** Closest published theorems, exact gap between reduced models and the full target.

### 4. Reliability, Safety & Incident Investigation
- **Caucus A — Root-Cause & Telemetry Reconstruction:** Timeline from logs/metrics/traces; competing causal hypotheses with discriminating checks.
- **Caucus B — Boundary, Parser & Isolation Verifiers:** Malformed-input rejection, boundary validation, protocol/parser framing edge cases, guard circumvention checks, isolation invariants.
- **Caucus C — Blast-Radius & Recovery Engineers:** Containment, rollback safety, idempotent repair, sibling-system exposure.
- **Caucus D — Prevention & Invariant Designers:** Structural fixes that make the entire bug class impossible rather than patching one symptom.

### 5. Policy, Governance, Ethics & Incentive Design
- **Caucus A — Primary Objective & Mechanism Designers:** Clear rules, enforceability, transparency, measurable outcomes.
- **Caucus B — Game-Theory & Loophole Adversaries:** Strategic gaming, Goodhart's law, coalition abuse, adverse selection, regulatory capture.
- **Caucus C — Affected Stakeholders & Edge-Case Advocates:** Disproportionate impact on minority, small, constrained, or outlier participants.
- **Caucus D — Operational & Precedent Realists:** Compliance cost, auditability, historical precedents that succeeded or backfired.

### 6. Creative, UX & Experience Design
- **Caucus A — User Flow & Mental-Model Simplifiers:** Cognitive load, discoverability, core loop clarity, removing unnecessary chrome/steps.
- **Caucus B — Craft, Differentiation & Bold Direction:** Unconventional concepts, distinctive identity, emotional/aesthetic cohesion.
- **Caucus C — Accessibility, Edge-State & Real-Content Stress-Testers:** Empty/error/loading states, extreme text/data lengths, keyboard/screen-reader/viewport extremes.
- **Caucus D — Implementation & Design-System Pragmatists:** Component reuse, latency/responsiveness, engineering feasibility.

## Cross-Model Pairing Guidelines

When the live environment exposes multiple providers and models (e.g., T3 Code with Claude Opus, GPT Sol, and Gemini Pro resolved dynamically via `orchestrator_capabilities`):

- **Session 1 (Discovery):** Assign ~half the builder/unifier seats to broad architectural synthesizers and ~half (especially falsifiers, pragmatists, and quant/code builders) to terse high-rigor verification models.
- **Session 2 (Independent Watchdogs):** Run the Falsification Verifier and Contract/Rosetta Auditor on your strictest falsifier model (or split one falsifier + one synthesizer across distinct watchdogs).
- **Session 4 (Supreme Court):** Mix models across the En Banc bench so no single model's blind spot controls the final verdict. Record the actual model on every floor speech (`--model <name>`) and scorecard row.

When only a single model is available, keep the exact same caucus structure and explicitly state in the Charter and Final Manuscript that all seats ran on that model.
