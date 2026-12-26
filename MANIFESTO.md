# The Pat Stack Manifesto

Pat Stack exists because agentic engineering keeps relearning the same project, asking the same questions, and forgetting the answers. Every session starts from a blank page, every agent improvises its own procedure, and every organization that wants its standards respected has to repeat them by hand. We think the fix is not a better prompt or a bigger catalogue of skills. It is a framework that makes knowledge, procedure and judgment each live where they belong, so that the work itself keeps them current.

This manifesto states what Pat Stack aims for. How the core proposes to achieve each aim is linked beside it. Those mechanisms belong to core 0.1, which is a draft: apart from the document representation, the skill manifest format and the handling of invalid organization baselines, every one of them is a proposal, and the open design choices behind them are laid out as architecture decision records (ADRs) awaiting the maintainer's decision ([README, Status](README.md#status)).

## Principles

### Policy lives with the work, procedure lives with the worker

What a project has decided (its review criteria, its technology choices, its exceptions) belongs in the project, in documents people can read and change. How an activity is performed belongs in a skill that a team maintains once and uses everywhere, without copying it into every repository. *Operationalized in:* [SKILL-CONTRACT](core/SKILL-CONTRACT.md) (the skill and information contract counterpart), [INFORMATION-CONTRACTS](core/INFORMATION-CONTRACTS.md) and [SKILL-PACKAGE](core/SKILL-PACKAGE.md).

### Deterministic execution, semantic orchestration

Intelligence chooses, interprets and coordinates; conventional software executes whatever can be executed reliably. If a program can decide whether a file exists, whether a schema validates or whether tests passed, a model does not guess. *Operationalized in:* [EXECUTION-PRINCIPLES](core/EXECUTION-PRINCIPLES.md).

### Governance as a by-product of doing work

A project should not need mature documentation before an agent can help it. Each ordinary run can propose the missing contract, record a decision the operator chose to keep, or report where practice and policy have drifted apart, so governance accumulates through use. *Operationalized in:* [BOOTSTRAP-PROTOCOL](core/BOOTSTRAP-PROTOCOL.md) and [GOVERNANCE-DRIFT](core/GOVERNANCE-DRIFT.md).

### Never ask what you already know, never waste an answer

Before asking, a skill searches everything that already applies; only a genuinely open or contradictory decision reaches a human. When a human does answer, the skill offers to keep that answer at the scope it belongs to, so the same question is not asked twice. *Operationalized in:* [INTERACTION-PROTOCOL](core/INTERACTION-PROTOCOL.md) and [KNOWLEDGE-RESOLUTION](core/KNOWLEDGE-RESOLUTION.md).

### Replaceable standards, surviving methodology

Engineering standards change, and organizations disagree about them. An organization can swap one standards profile for another, or replace the defaults a skill ships with, without rewriting the skill's procedure. *Operationalized in:* [INFORMATION-CONTRACTS](core/INFORMATION-CONTRACTS.md) (baselines and standards profiles) and [AUTHORITY](core/AUTHORITY.md).

### Human, AI and software are complementary

The three participants are not interchangeable, and collaboration does not mean pretending they are. Each does what it is best at, and the boundaries between them are explicit enough to test. *Operationalized in:* [SKILL-CONTRACT](core/SKILL-CONTRACT.md), [EXECUTION-PRINCIPLES](core/EXECUTION-PRINCIPLES.md) and [CONFORMANCE](core/CONFORMANCE.md).

> If you don't want your documentation to become stale, make sure that your execution layer is your documentation.

An information contract is not a record of what someone once intended. It is an input the skill reads every time it runs, so a contract that stops matching reality shows up as a question, a conflict or a drift finding, not as a page nobody opens.

## The three participants

**The human** establishes objectives, makes authoritative decisions, approves exceptions and accepts accountability.

**The AI agent** interprets requirements, discovers knowledge, proposes alternatives, resolves ambiguity and orchestrates execution. It proposes; it never approves.

**Deterministic software** executes well-defined operations, validates schemas, runs tests and enforces mechanical constraints.

Pat Stack never asks a language model to do what a conventional program can do more reliably without giving up the flexibility the task needs.

## Governance commitments

Five aims shape every governance mechanism in the core:

1. **Observed is not approved.** What a repository currently does is evidence, not policy, so a bootstrap can never quietly turn technical debt into an official standard. Proposed in [BOOTSTRAP-PROTOCOL](core/BOOTSTRAP-PROTOCOL.md) and in the authority model of [ADR-0010](docs/adr/0010-authority-and-precedence.md).
2. **Recommendations are not mandates.** A default shipped with a skill, or a team's preference, advises; it never binds the way an organization's mandatory requirements or a project's own approved decisions do. Proposed in [AUTHORITY](core/AUTHORITY.md) and [ADR-0010](docs/adr/0010-authority-and-precedence.md).
3. **Exceptions are explicit and, as proposed in [ADR-0012](docs/adr/0012-exceptions.md), expire.** A waiver of a mandatory requirement names what it waives, where, why and until when; an expired waiver stops waiving.
4. **Temporary stays temporary.** An answer given for one task is used for that task and forgotten, unless the operator explicitly chooses to keep it, and nothing moves to a broader scope without a separate, explicit choice. Proposed in [INTERACTION-PROTOCOL](core/INTERACTION-PROTOCOL.md) and [DECISION-RECORDS](core/DECISION-RECORDS.md).
5. **Conflicts are surfaced.** When two authoritative sources disagree in a way precedence cannot settle, a human sees the conflict; an agent never interprets it away. Proposed in [AUTHORITY](core/AUTHORITY.md).

## What Pat Stack is not

**Not a skill catalogue.** The framework is the product. Skills prove that it works, and the first ones are deliberately few.

**Not tied to a vendor.** Agent hosts are execution environments reached through thin adapters, never dependencies of the core. A skill written against Pat Stack is meant to behave the same in any host that can run it.

**Not tied to AOE or to any one organization.** AOE may become Pat Stack's first substantial consumer and testing ground, but nothing in the framework requires AOE's infrastructure or conventions.

**Not a security boundary against its own operator.** Pat Stack keeps untrusted content from acting as policy, stops unreviewed changes from acquiring authority and keeps a decision's scope from widening silently. It does not protect a machine from the person who controls it, and it never expands what the agent host already permits ([AUTHORITY](core/AUTHORITY.md), threat model).

**Not a finished standard.** Core 0.1 is a draft written to be argued with. Its open choices are laid out as ADRs, each with alternatives and a recommendation, waiting for a human decision.

---

Policy lives with the work. Procedure lives with the worker.

Intelligence where judgment is required. Determinism everywhere else.
