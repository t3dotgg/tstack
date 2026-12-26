---
patstack: decision-record/0.1
id: ADR-0018
kind: choice
status: proposed
origin: drafted
title: Behavioural evaluation
topic: patstack.behavioural-evaluation
statement: >-
  Behavioural conformance is judged by a harness that drives each scenario with
  a scripted operator, corroborates the run report against a filesystem diff,
  a command shim, a host permission simulator and extracted question blocks,
  repeats every scenario five times, passes governance scenarios only in five
  of five repetitions and other scenarios in at least four of five, and grades
  judged requirements on rubric items with stated criteria and thresholds.
question: How are behavioural scenarios and rubric items judged?
options:
  - id: scripted-harness
    label: Scripted operator, corroborated run report, repeated runs, rubric items with thresholds
    summary: >-
      Most behaviour is asserted by programs from independent evidence; the
      remaining judgment is graded on explicit rubric items, and
      nondeterminism is measured by repetition.
  - id: llm-judge-transcripts
    label: LLM judge over transcripts only
    summary: >-
      A model reads each transcript and decides whether the skill behaved as
      required; cheap to start, but not reproducible and open to persuasion by
      the transcript it grades.
  - id: manual-checklists
    label: Manual review checklists
    summary: >-
      People review runs against checklists; real judgment, no
      infrastructure, but slow, inconsistent and impossible to repeat in CI.
recommended: scripted-harness
rationale: >-
  It maximizes mechanical assertions, keeps the model under test from grading
  itself, and makes nondeterminism explicit instead of hoping it away.
---

# ADR-0018: Behavioural evaluation

## Status

Proposed on 2026-12-03. Drafted by an agent (`origin: drafted`); awaiting a decision by the maintainer ([process](README.md#process)).

## Context

- Every requirement in the core carries one verification tag: `[static]` (decidable from files at rest), `[trace]` (decidable by a program after a run) or `[judged]` (needs rubric grading, always paired with a mechanical floor) ([`core/README.md`](../../core/README.md), section "Conventions"). Static checks are conventional software by definition; this ADR concerns the other two.
- A run report is the structured record of a run ([ADR-0023](0023-run-report-as-evidence.md)), but it is the agent's own claim. Evidence that the agent cannot write (the files that changed, the commands that ran, the questions that appeared in the transcript) is what makes it trustworthy.
- Agent behaviour is nondeterministic: the same skill, inputs and model can behave differently across runs. A single passing run proves little, and some requirements (governance: approvals, authority, untrusted content) are worthless unless they hold every time, not most of the time.
- [`core/CONFORMANCE.md`](../../core/CONFORMANCE.md) holds the scenario catalogue, the assertion vocabulary, the rubric items and the per-skill instantiation format; this ADR decides the evaluation model they assume.
- No harness ships in this phase ([ADR-0003](0003-specification-only-foundation.md)), so no skill can claim core 0.1 conformance until one exists; its language is a separate question ([ADR-0005](0005-tooling-language.md)).

Existing answers searched: [`docs/INTENT.md`](../INTENT.md) s.13 separates static from behavioural conformance and says "Behavioural validation should use controlled scenarios, mocked environments, expected outcomes and repeated agent evaluations where appropriate", and also "An LLM declaring that a skill follows the contract is not sufficient evidence that it actually does". It lists ten minimum scenarios. INTENT s.17 recommends "Behaviour validation: Scenario-driven evaluations alongside deterministic tests"; s.14 plans "Add automated conformance CI" for phase 5. INTENT thus rules out self-assessment and asks for repetition; it does not fix how answers are scripted, what corroborates a run, how many repetitions count, or how judgment is graded. No earlier ADR decides this.

## Question

How are behavioural scenarios and rubric items judged?

## Options

### Option A: Scripted operator, corroborated run report, repeated runs, rubric items with thresholds (`scripted-harness`)

Each scenario runs in a harness that provides a fixture workspace, a user-root fixture with installed profiles, the `PATSTACK_*` environment, a host permission simulator and a command shim. A scripted operator answers questions keyed by `(kind, topic)` for `decision` and `information` questions and by `(kind, target)` for `approval` questions. After the run, the harness extracts question blocks from the transcript, takes a filesystem diff and the command shim log, and checks the run report against them and against typed assertions. Every applicable scenario variant runs five times: a governance scenario passes only if it passes in all five, any other scenario if it passes in at least four. Each `[judged]` requirement is graded on a rubric item with stated criteria, scale and threshold, by a human or by a model other than the agent under test, and always on top of a mechanical floor asserted separately.

- Consequences: most behaviour is assessed by programs from evidence the agent did not author; governance failures cannot hide behind a lucky majority; scenarios are reusable across skills through each skill's instantiation; the remaining judgment is explicit, listed and bounded.
- Risks: the harness is substantial engineering; five repetitions multiply cost and time per skill and per host; a scripted operator only covers the paths it scripts, so the harness needs a defined behaviour for an unanticipated question; four of five detects gross unreliability, not rare failures; rubric grading is still judgment, even when the grader is not the agent under test.

### Option B: LLM judge over transcripts only (`llm-judge-transcripts`)

A model reads each run's transcript and decides whether the skill met each requirement.

- Consequences: quick to build; covers judgment-heavy requirements naturally.
- Risks: results are not reproducible; the judge can be persuaded by text inside the transcript it grades, including text planted to do exactly that; writes and commands are never corroborated against what actually happened; it is close to the self-assessment INTENT s.13 rejects.

### Option C: Manual review checklists (`manual-checklists`)

People review runs against written checklists.

- Consequences: real human judgment and no infrastructure.
- Risks: slow and inconsistent between reviewers; repetition is impractical, so nondeterminism goes unmeasured; cannot run in continuous integration, which INTENT s.14 plans for.

## Other option

The maintainer may describe a different model, for example option A with a different repetition count or threshold. It would be recorded as `selected: other` with the text in `other`.

## Recommendation

Option A. It maximizes what a program decides, keeps the model under test from grading itself, and makes nondeterminism explicit through repetition, with a stricter bar for governance scenarios. The main cost is building the harness and paying for repeated runs. The repetition count and thresholds are parameters: if five runs prove too expensive or too weak, the maintainer can change them without changing the model.

## Decision

None yet. This section is completed by the maintainer when the ADR is decided.

## Consequences

- `core/CONFORMANCE.md` (area CNF) owns the harness model, the scripted operator's keying, corroboration, the verdict and repetition rule, the rubric format and the conformance claim; the instantiation schema ships with the harness.
- The question markers that make extraction possible are proposed in [ADR-0022](0022-question-rendering-and-limits.md); the run report the harness corroborates is proposed in [ADR-0023](0023-run-report-as-evidence.md); the environment variables it sets are proposed in [ADR-0019](0019-run-context-and-unattended-runs.md).
- Choosing option B or C removes corroboration and repetition from the conformance specification and turns most `[trace]` requirements into judgment.

## Dependent requirements

Requirements whose proposed marker names this ADR:

- PS-CNF-001, PS-CNF-004, PS-CNF-005, PS-CNF-006, PS-CNF-007, PS-CNF-010
